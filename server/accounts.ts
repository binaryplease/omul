/**
 * User accounts — Better Auth (email + password) plus per-user API keys.
 *
 * Better Auth over MongoDB (replica set) is the auth stack this project would
 * otherwise reach for. omul deliberately deviates to **bun:sqlite**: the whole
 * app is a single Bun binary whose domain data already lives in SQLite
 * (zodstore), so it is inherently single-node. Putting auth in MongoDB would
 * mean running a second storage system for an app that can never be truly
 * multi-instance anyway — exactly the "two stores for one app" cost that
 * default exists to avoid, in the other direction. Better Auth runs the same
 * library on SQLite, so we keep the single-binary model and gain nothing
 * operational from Mongo here.
 *
 * The instance is built with a factory function rather than a class, like every
 * other service module here. It exposes the standard Better Auth surface
 * (`auth.handler`, `auth.api`, `auth.options`) plus
 * two helpers this app needs: `ensureAuthSchema` (idempotent runtime migration,
 * so a fresh DB self-provisions without a separate CLI step in the single-binary
 * deploy) and `resolveUserId` (the authenticated user behind a request — cookie
 * session OR personal API key).
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { jwt } from "better-auth/plugins/jwt";
import { OAUTH_CONSENT_PATH, OAUTH_SIGN_IN_PATH } from "./app-paths";
import { resolveAuthSecret } from "./auth-secret";
import { signUpDisabled } from "./instance-access";
import { siblingDbPath } from "./sibling-db-path";
import {
	buildChangeEmailConfirmationEmail,
	buildChangeEmailVerifyEmail,
	buildPasswordResetEmail,
	buildVerificationEmail,
	emailer,
} from "./email";
import { removeAccountFromFolders } from "./services/folders";

// The domain data lives at DATABASE_PATH (zodstore); the auth DB is kept
// separate so Better Auth's migrations only ever touch its own tables. Defaults
// to an `auth.sqlite` sibling of the docstore file (same writable state dir),
// or `:memory:` when the docstore is ephemeral (integration tests). Override
// with OMUL_AUTH_DB, which may itself be `:memory:`.
export function authDbPath(): string {
	return siblingDbPath(process.env.OMUL_AUTH_DB, "auth.sqlite");
}

const AUTH_DB_PATH = authDbPath();

// The canonical public origin. Explicit BETTER_AUTH_URL wins; otherwise derive
// it from the public host (OMUL_BASE_HOST) in prod. Left undefined in plain
// dev, where Better Auth infers it per-request (correct behind the Vite proxy).
function resolveBaseURL(): string | undefined {
	const explicit = (process.env.BETTER_AUTH_URL || "").trim();
	if (explicit) return explicit;
	const baseHost = (process.env.OMUL_BASE_HOST || "").trim().toLowerCase();
	return baseHost ? `https://${baseHost}` : undefined;
}

// Origins allowed to drive auth (CSRF/Origin check on state-changing requests).
// The app UI is the only legitimate caller: dev Vite (5173) + a directly-hit
// server (3000), plus the public host when OMUL_BASE_HOST is set. Extra
// origins can be added via OMUL_TRUSTED_ORIGINS (comma-separated).
function resolveTrustedOrigins(): string[] {
	const origins = new Set<string>([
		"http://localhost:5173",
		"http://localhost:3000",
	]);
	const baseHost = (process.env.OMUL_BASE_HOST || "").trim().toLowerCase();
	if (baseHost) origins.add(`https://${baseHost}`);
	for (const candidate of (process.env.OMUL_TRUSTED_ORIGINS || "").split(",")) {
		const trimmed = candidate.trim();
		if (trimmed) origins.add(trimmed);
	}
	return [...origins];
}

/** Where Better Auth is mounted, and so the path of the OAuth issuer (REQ257). */
export const AUTH_BASE_PATH = "/api/auth";

/** The MCP endpoint (REQ257): the one resource an OAuth access token is for. */
export const MCP_RESOURCE_PATH = "/mcp";

/**
 * The origins this server's OAuth issuer can answer on (REQ257): the configured
 * public origin when there is one, and otherwise the origins Better Auth already
 * trusts, because without a configured base URL Better Auth names its issuer
 * after the origin each request arrived on.
 */
function authOrigins(): string[] {
	const configured = resolveBaseURL();
	if (configured) return [new URL(configured).origin];
	return resolveTrustedOrigins();
}

/**
 * The origin a request to this server's OAuth or MCP surface is answered for:
 * the configured public origin, or the request's own when none is configured —
 * the same rule Better Auth uses to name its issuer.
 */
export function authOriginFor(request: Request): string {
	const configured = resolveBaseURL();
	return configured
		? new URL(configured).origin
		: new URL(request.url).origin;
}

/**
 * Every value an access token's `aud` may name (RFC 8707): `/mcp` on each origin
 * of {@link authOrigins}. The token endpoint refuses a `resource` outside this
 * list, and `/mcp` accepts only the one for the origin it was asked on.
 */
export function mcpResourceAudiences(): string[] {
	return authOrigins().map((origin) => `${origin}${MCP_RESOURCE_PATH}`);
}

/**
 * The OAuth issuer (REQ257): the `iss` of every token this server signs, and
 * the `issuer` its metadata names. It has to be fixed when the server starts —
 * the `oauthProvider` plugin refuses to start on a base URL Better Auth only
 * learns per request — so without a configured public origin it is the local
 * server's own, `http://localhost:<PORT>`, which is the only origin such a
 * server signs anyone in on (its trusted origins are the two localhost ones).
 */
export function oauthIssuer(): string {
	const configured = resolveBaseURL();
	const origin = configured
		? new URL(configured).origin
		: `http://localhost:${process.env.PORT || 3000}`;
	return `${origin}${AUTH_BASE_PATH}`;
}

// Better Auth reuses one `emailVerification.sendVerificationEmail` hook for both
// a first-time sign-up verification and the *new-address* verification of an
// email change. They're distinguished only by the verification token's payload:
// a change-email token carries `requestType: "change-email-verification"` and the
// target address in `updateTo` (see Better Auth's createEmailVerificationToken),
// whereas a sign-up token carries neither. The token is a JWT, so we read its
// (base64url) payload segment to route the send to the right template. No
// signature check is needed here — Better Auth still verifies the token when the
// link is followed; we only peek at it to pick copy. Never throws: any decode
// failure (or a future token-format change) falls back to the sign-up template.
function changeEmailTargetFromToken(token: string): string | null {
	try {
		const payloadSegment = token.split(".")[1];
		if (!payloadSegment) return null;
		const payload = JSON.parse(
			Buffer.from(payloadSegment, "base64url").toString("utf8"),
		) as {
			requestType?: unknown;
			updateTo?: unknown;
		};
		if (
			payload.requestType === "change-email-verification" &&
			typeof payload.updateTo === "string"
		) {
			return payload.updateTo;
		}
		return null;
	} catch {
		return null;
	}
}

// A handle to the very Database instance Better Auth writes through, captured in
// `createAuth`. Read helpers (`findUserByEmail`) query the SAME connection rather
// than opening a second one, so they work even when AUTH_DB_PATH is `:memory:`
// (a second `:memory:` connection would be a separate, empty database).
let authDatabase: Database | null = null;

export function createAuth() {
	if (AUTH_DB_PATH !== ":memory:") {
		mkdirSync(dirname(AUTH_DB_PATH), { recursive: true });
	}
	const database = new Database(AUTH_DB_PATH, { create: true });
	authDatabase = database;
	// WAL so a read (session lookup on every gated request) never blocks a write
	// (sign-up / key creation). Not applicable to an in-memory database.
	if (AUTH_DB_PATH !== ":memory:") {
		database.exec("PRAGMA journal_mode = WAL");
		database.exec("PRAGMA busy_timeout = 5000");
	}

	return betterAuth({
		database,
		// Throws when the operator supplied no usable secret and this process was
		// not explicitly told it may use the development one, which makes it a
		// boot crash: this module is imported from `server/index.ts`, so the
		// process never reaches `listen`. See `server/auth-secret.ts`.
		secret: resolveAuthSecret(),
		// Mount under /api/* alongside the rest of the HTTP surface. This
		// matches the Better Auth client default, so the client needs no path config.
		basePath: AUTH_BASE_PATH,
		// Explicit base URL when provided (prod behind Caddy); otherwise Better Auth
		// infers it from the request, which is correct for the dev Vite proxy.
		baseURL: resolveBaseURL(),
		trustedOrigins: resolveTrustedOrigins(),
		emailAndPassword: {
			// The requested method: self-serve email + password sign-up and sign-in.
			// autoSignIn (Better Auth default) issues a session right after sign-up.
			enabled: true,
			// The operator's switch that closes sign-up (REQ251,
			// `OMUL_SIGNUP_DISABLED`, `server/instance-access.ts`), read once here
			// at boot; a malformed value throws, so the process never listens. With
			// it set, Better Auth (1.6.23) answers `POST /sign-up/email` with `400
			// EMAIL_PASSWORD_SIGN_UP_DISABLED` and its sign-in route does not read
			// the option, so existing accounts keep signing in, resetting their
			// password and changing their email. This is the only way an account
			// is created here: no social provider, no magic link, and the `apiKey`
			// plugin creates no users.
			disableSignUp: signUpDisabled(),
			// Password reset over email (Brevo). Better Auth mints a one-time token,
			// builds the callback `url` (which lands the user back on the app with
			// `?token=…`), and hands both here; we email the link. The send is awaited
			// so a hard Brevo failure surfaces to the caller rather than silently
			// dropping the reset. With email sending disabled (local dev) the emailer
			// logs the URL instead — see server/email.ts.
			sendResetPassword: async ({ user, url }) => {
				const { subject, htmlContent, textContent } =
					await buildPasswordResetEmail(url);
				await emailer.sendEmail({
					to: user.email,
					toName: user.name,
					subject,
					htmlContent,
					textContent,
				});
			},
			// One hour to use the reset link (Better Auth default), stated explicitly.
			resetPasswordTokenExpiresIn: 60 * 60,
			// Soft email verification, NOT a hard gate. `requireEmailVerification` is
			// deliberately left off (its default): a fresh sign-up is still signed in
			// immediately (autoSignIn) and can use every feature — we send a
			// verification email and nudge with a UI banner instead of locking the
			// account out until it's confirmed. Hard-gating sign-in would make local
			// dev (where SEND_EMAILS is off and the link only appears in the server
			// log) painful and could strand a user who mistypes their address. Flip
			// this to `true` if a future feature needs a verified address.
			requireEmailVerification: false,
		},
		// Email verification over the same Brevo emailer as password reset. Better
		// Auth mints a one-time token, builds the callback `url` (a GET that verifies
		// the address server-side then redirects the browser back to the app's
		// callbackURL), and hands both here; we email the link. The send is awaited so
		// a hard Brevo failure surfaces rather than silently dropping. With sending
		// disabled (local dev) the emailer logs the URL instead — see server/email.ts.
		emailVerification: {
			// Email the verification link automatically on every new sign-up.
			sendOnSignUp: true,
			// Once the link is clicked, sign the user in on the verifying device — the
			// signup may have happened in a different tab/device, and this lands them
			// straight into a usable, verified session.
			autoSignInAfterVerification: true,
			// One hour to use the verification link, matching the reset-token window.
			expiresIn: 60 * 60,
			sendVerificationEmail: async ({ user, url, token }) => {
				// This one hook serves both sign-up verification and the change-email
				// flow's new-address verification; the token tells them apart so each
				// gets copy written for its context. In the change case `user.email` is
				// already the new address (Better Auth passes it through), matching the
				// decoded target — we send there either way.
				const changeTarget = changeEmailTargetFromToken(token);
				const { subject, htmlContent, textContent } = changeTarget
					? await buildChangeEmailVerifyEmail(url, changeTarget)
					: await buildVerificationEmail(url);
				await emailer.sendEmail({
					to: user.email,
					toName: user.name,
					subject,
					htmlContent,
					textContent,
				});
			},
		},
		user: {
			// Let a signed-in user change their account email. Better Auth guards this
			// as a double opt-in when the current address is verified: it emails a
			// *confirmation* link to the CURRENT address (so only whoever controls the
			// existing inbox can start a change), and only once that's approved does it
			// email a *verification* link to the NEW address to prove control of it
			// before the switch takes effect. An unverified account skips straight to
			// verifying the new address. The confirmation runs through this app's
			// dedicated template; the new-address verification flows through
			// `emailVerification.sendVerificationEmail` above (routed to
			// `buildChangeEmailVerifyEmail` by the token). The send is awaited so a
			// hard Brevo failure surfaces rather than silently dropping.
			changeEmail: {
				enabled: true,
				sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
					const { subject, htmlContent, textContent } =
						await buildChangeEmailConfirmationEmail(url, newEmail);
					await emailer.sendEmail({
						to: user.email,
						toName: user.name,
						subject,
						htmlContent,
						textContent,
					});
				},
			},
			// Self-serve account deletion. `enabled: true` mounts `POST
			// /api/auth/delete-user`. The server requires (REQ246) the account **password** on
			// every request, whatever the session's age: `requireDeletionPassword`
			// (the `hooks.before` below) refuses a body without a non-empty password
			// with `400 PASSWORD_REQUIRED`, and Better Auth then verifies the one it
			// carries (`400 INVALID_PASSWORD` when wrong). Without that hook Better
			// Auth (`better-auth@1.6.23`) verifies a password only when the body
			// carries one and otherwise accepts a session under `session.freshAge`
			// old (24 hours by default). Do not reach for `freshAge: 0` instead,
			// because Better Auth then skips that check and a session of any age
			// deletes without a password. The hook also refuses `GET
			// /delete-user/callback`, which carries no password. The account screen
			// sends the password and also requires typing a confirmation phrase as an
			// accident guard. No `sendDeleteAccountVerification` is set, so an
			// accepted request deletes immediately rather than emailing a second
			// confirmation.
			//
			// The docstore rows naming the account go in two sweeps, both after the
			// password check. `beforeDelete` runs before Better Auth removes any auth row, so a
			// failed sweep aborts the deletion and the person can retry. If the sweep
			// succeeds and the auth write then throws, nothing restores the swept
			// rows, and the account survives without them.
			// `afterDelete` removes what a request already in flight wrote between
			// the first sweep and the `user` row going. REQ126 records why these two
			// hooks and not `databaseHooks.user.delete`: by the time that hook runs,
			// the session and credential rows are already gone.
			deleteUser: {
				enabled: true,
				beforeDelete: async (user) => {
					await removeAccountFromFolders(user.id);
				},
				afterDelete: async (user) => {
					await removeAccountFromFolders(user.id);
				},
			},
		},
		// Per-user API keys: a logged-in user mints a key and presents it as the
		// `x-api-key` header to authenticate programmatic requests without a cookie
		// session. `enableSessionForAPIKeys` (off by default) is what makes
		// getSession honour that header, so resolveUserId covers both a cookie
		// session and an API key with one call.
		//
		// `rateLimit.enabled: false` disables the plugin's built-in per-key request
		// cap (a default 10 requests / rolling 24h). Once exceeded, every subsequent
		// getSession throws TOO_MANY_REQUESTS — which resolveUserId swallows to
		// `null`, so an over-budget key silently degrades to a misleading 401 rather
		// than a 429. These are *personal* programmatic keys (CLIs, daemons); a
		// 10/day cap is nonsensical for that and the sliding window never resets
		// while a daemon keeps polling. Turning it off here also unblocks keys
		// already minted with the cap baked in.
		//
		// The other two plugins are the OAuth authorization server behind `/mcp`
		// (REQ257). `oauthProvider` lets an MCP client register itself and sign a
		// person in with the authorization code flow; PKCE with `S256` is required
		// of every client (the plugin's default, and the only method it offers).
		// `jwt` signs the access token it issues for a `resource`, which is what
		// carries the audience (RFC 8707): an opaque token records none, so `/mcp`
		// could not tell a token meant for it from any other. Only the
		// authorization code and refresh grants are on: `client_credentials` would
		// issue a token with no account behind it. `disableSettingJwtHeader` keeps
		// `get-session` from handing every cookie session a JWT it never asked for.
		// Nothing here makes an access token a credential on `/api/*`: neither
		// plugin teaches `getSession` to read one, so `resolveUserId` refuses it
		// like any unknown Bearer value (see `server/routes/mcp.ts`).
		plugins: [
			apiKey({ enableSessionForAPIKeys: true, rateLimit: { enabled: false } }),
			jwt({ disableSettingJwtHeader: true, jwt: { issuer: oauthIssuer() } }),
			oauthProvider({
				loginPage: OAUTH_SIGN_IN_PATH,
				consentPage: OAUTH_CONSENT_PATH,
				// `openid` because MCP clients that try OpenID Connect discovery ask
				// for it, `offline_access` for a refresh token. No `profile` or
				// `email`: a client the person approved learns their account id and
				// nothing else about them.
				scopes: ["openid", "offline_access"],
				grantTypes: ["authorization_code", "refresh_token"],
				// A client that knows only the `/mcp` URL registers itself (RFC 7591)
				// as a public client. The consent page and the person's own sign-in
				// stand between a registered client and an account's decks.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				validAudiences: mcpResourceAudiences(),
				// The root `/.well-known/*` names are served by `server/routes/mcp.ts`.
				silenceWarnings: { oauthAuthServerConfig: true, openidConfig: true },
			}),
		],
		hooks: {
			before: createAuthMiddleware(async (context) => {
				requireDeletionPassword(context.path, context.body);
				refuseUserInfo(context.path);
			}),
		},
	});
}

/**
 * Refuse the OAuth provider's userinfo route (REQ257). It is the one route
 * under `/api/*` that reads an OAuth access token, and REQ257 keeps that token
 * a credential at `/mcp` alone. A client learns the account id it was granted
 * from the ID token, so nothing it needs is lost. Runs as a `hooks.before`,
 * before the plugin reads the token.
 */
function refuseUserInfo(path: string): void {
	if (path !== "/oauth2/userinfo") return;
	throw APIError.from("NOT_FOUND", {
		code: "USERINFO_NOT_OFFERED",
		message: "This server does not offer the userinfo endpoint",
	});
}

const DELETION_PASSWORD_REQUIRED = {
	code: "PASSWORD_REQUIRED",
	message: "Enter your password to delete your account",
};

/**
 * Refuse an account-deletion request that does not carry a non-empty password.
 * `/delete-user` is let through only with one, which Better Auth then verifies;
 * `/delete-user/callback` (the emailed-token route, a GET with no body) is
 * refused outright, because it can carry no password. Every other path passes.
 * Runs as a `hooks.before`, so a refusal happens before `beforeDelete` and
 * removes nothing.
 */
function requireDeletionPassword(path: string, body: unknown): void {
	if (path === "/delete-user/callback") {
		throw APIError.from("BAD_REQUEST", DELETION_PASSWORD_REQUIRED);
	}
	if (path !== "/delete-user") return;
	const password =
		body && typeof body === "object"
			? (body as { password?: unknown }).password
			: undefined;
	if (typeof password !== "string" || password.length === 0) {
		throw APIError.from("BAD_REQUEST", DELETION_PASSWORD_REQUIRED);
	}
}

export const auth = createAuth();

export type AuthInstance = typeof auth;

/**
 * Create/upgrade the Better Auth tables (user, session, account, verification,
 * apikey) to match the current config. Idempotent — safe to run on every boot.
 * This is what the `@better-auth/cli migrate` command does under the hood; doing
 * it in-process keeps the single-binary deploy free of a separate migrate step.
 */
export async function ensureAuthSchema(): Promise<void> {
	const { runMigrations } = await getMigrations(auth.options);
	await runMigrations();
}

// One getSession attempt with the given headers, mapping every failure mode
// (invalid key, malformed/expired token, plugin error) to "not signed in" —
// never crash the route that called us.
async function sessionUserId(headers: Headers): Promise<string | null> {
	try {
		const session = await auth.api.getSession({ headers });
		return session?.user?.id ?? null;
	} catch {
		return null;
	}
}

/**
 * Header sets built in this process for one account (REQ257), keyed by the
 * object itself. Nothing that arrives over the wire is ever in it: an entry is
 * made only by {@link headersActingAs}, and a `Headers` object a request
 * carries is a different object from every one made there.
 */
const boundAccounts = new WeakMap<Headers, string>();

/**
 * An empty header set that {@link resolveUserId} resolves to `userId`.
 *
 * This is how an MCP tool runs a route's logic for the account the `/mcp`
 * handler resolved from its access token: the route reads the account from
 * these headers exactly as it reads a cookie session or an API key, and the
 * access token itself never reaches it. The set carries no `Authorization`
 * value, so no edit token, results token or API key rides along, and the
 * cookie-only admin gate ({@link resolveSessionAccount}) does not read it.
 */
export function headersActingAs(userId: string): Headers {
	const headers = new Headers();
	boundAccounts.set(headers, userId);
	return headers;
}

/** Whether `headers` was made by {@link headersActingAs}. */
export function isBoundAccountRequest(headers: Headers): boolean {
	return boundAccounts.has(headers);
}

/**
 * Resolve the authenticated user id behind a request, or `null` when there is
 * no valid session. Honours both a Better Auth cookie session and a personal
 * API key (the apiKey plugin reads the `x-api-key` header), so a single call
 * covers the browser UI and key-based programmatic clients alike.
 *
 * omul assigns no account meaning to the `Authorization` header (agents keep
 * stuffing arbitrary keys into it), so it is stripped before Better Auth ever
 * sees the headers — a wrong/foreign Bearer value can never break an otherwise
 * valid `x-api-key` or cookie session. As a defensive fallback, when NO
 * `x-api-key` is present and the request carries `Authorization: Bearer
 * <token>`, the token is retried in the `x-api-key` slot: a personal API key
 * sent in the Bearer slot by mistake still resolves its account instead of
 * silently downgrading the request to anonymous.
 */
export async function resolveUserId(headers: Headers): Promise<string | null> {
	const bound = boundAccounts.get(headers);
	if (bound) return bound;
	const primary = new Headers(headers);
	primary.delete("authorization");
	const direct = await sessionUserId(primary);
	if (direct) return direct;

	// The defensive Bearer fallback. Deliberately skipped when an `x-api-key`
	// is present — that slot is authoritative, and an invalid value there must
	// not be rescued by whatever happens to sit in `Authorization`.
	if (!headers.has("x-api-key")) {
		const authHeader = headers.get("authorization") ?? "";
		if (authHeader.startsWith("Bearer ")) {
			const bearerToken = authHeader.slice(7).trim();
			if (bearerToken) {
				const fallback = new Headers(headers);
				fallback.delete("authorization");
				fallback.set("x-api-key", bearerToken);
				return sessionUserId(fallback);
			}
		}
	}
	return null;
}

/**
 * Whether a request presents a personal API-key credential rather than a cookie
 * session. True when the `x-api-key` header is set, or — mirroring
 * `resolveUserId`'s defensive fallback — a token rides in the `Authorization:
 * Bearer` slot with no `x-api-key`. A browser (cookie-session) request carries
 * neither, so this cleanly separates programmatic key callers from the web UI.
 *
 * It reports only the *shape* of the credential, not that it resolved an
 * account: pair it with a non-null `resolveUserId` before acting.
 */
export function isApiKeyRequest(headers: Headers): boolean {
	if (headers.has("x-api-key")) return true;
	return (headers.get("authorization") ?? "").startsWith("Bearer ");
}

/**
 * Whether a create on this request is owned by its account alone, with no edit
 * token minted: a personal API key, or an MCP tool call (REQ257). Either way
 * the account already edits the deck as its owner, and for an MCP call a token
 * would hand the model a credential for the deck. Pair it with a non-null
 * `resolveUserId`, as {@link isApiKeyRequest} says.
 */
export function isAccountCredentialRequest(headers: Headers): boolean {
	return isApiKeyRequest(headers) || isBoundAccountRequest(headers);
}

/** A registered account resolved by email — its id plus contact identity. */
export interface UserAccount {
	id: string;
	email: string;
	name: string | null;
}

/**
 * Resolve a registered account (id + contact) by its login email, or `null` when
 * no such user exists. Used by the admin surface to turn a target email into the
 * user id a presentation is reassigned to. Reads Better Auth's own `user` table
 * through the same connection Better Auth writes on (a deliberate, single-node,
 * same-process coupling); `COLLATE NOCASE` matches regardless of casing. Never
 * crashes the caller on a malformed input or a not-yet-migrated table.
 */
export function findUserByEmail(email: string): UserAccount | null {
	const normalized = email.trim();
	if (!normalized || !authDatabase) return null;
	try {
		const row = authDatabase
			.query<
				{ id: string; email: string; name: string | null },
				{ $email: string }
			>("SELECT id, email, name FROM user WHERE email = $email COLLATE NOCASE")
			.get({ $email: normalized });
		if (!row || !row.id || !row.email) return null;
		return { id: row.id, email: row.email, name: row.name ?? null };
	} catch {
		return null;
	}
}

/**
 * Resolve a registered account by its id, or `null` when no such user exists.
 * The reverse of {@link findUserByEmail} and read on the same connection, for
 * the one place a server-side account id has to be turned back into a contact:
 * a deck's collaborator list (REQ075), which stores the id and shows the email.
 *
 * The direction matters. An id is never accepted *from* a caller — it is never
 * sent to one either — so this only ever resolves an id the server itself wrote.
 * Never crashes the caller on a not-yet-migrated table or a stale id.
 */
export function findUserById(userId: string): UserAccount | null {
	const normalized = userId.trim();
	if (!normalized || !authDatabase) return null;
	try {
		const row = authDatabase
			.query<
				{ id: string; email: string; name: string | null },
				{ $id: string }
			>("SELECT id, email, name FROM user WHERE id = $id")
			.get({ $id: normalized });
		if (!row || !row.id || !row.email) return null;
		return { id: row.id, email: row.email, name: row.name ?? null };
	} catch {
		return null;
	}
}

/**
 * Resolve the signed-in account behind a request as `{ userId, email }`, or
 * `null` when there is no cookie session. Unlike {@link resolveUserId} this does
 * NOT honour API keys — the admin surface is deliberately a **cookie-session**
 * gate (a privileged operator at a browser), not something a programmatic key
 * should ever unlock. Returns the login email so the caller can check it against
 * the admin allowlist. Never throws.
 */
export async function resolveSessionAccount(
	headers: Headers,
): Promise<{ userId: string; email: string } | null> {
	try {
		// Strip Authorization/x-api-key so only a genuine cookie session resolves.
		const cookieOnly = new Headers(headers);
		cookieOnly.delete("authorization");
		cookieOnly.delete("x-api-key");
		const session = await auth.api.getSession({ headers: cookieOnly });
		if (!session?.user?.id || !session.user.email) return null;
		return { userId: session.user.id, email: session.user.email };
	} catch {
		return null;
	}
}
