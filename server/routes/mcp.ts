/**
 * The MCP server at `/mcp` and the discovery documents an MCP client reads to
 * sign in to it (REQ257).
 *
 * **Transport.** Streamable HTTP, stateless: every `POST /mcp` builds a fresh
 * MCP server for the account behind its access token (`server/mcp-tools.ts`)
 * and answers that one JSON-RPC message. There is no session to resume, so
 * `GET` and `DELETE` answer `405`.
 *
 * **The access token.** `/mcp` accepts only a JWT access token this server's
 * own authorization server (the `oauthProvider` plugin in
 * `server/accounts.ts`) signed for the resource `<origin>/mcp` (RFC 8707). Its
 * signature is checked against this server's own key set, its `aud` must name
 * this origin's `/mcp`, its `iss` this server's issuer, and the client
 * it was issued to (`azp`) and the account it names (`sub`) must both still
 * exist. Anything else — an opaque token, a token for another audience, an API
 * key, an edit token, a session JWT — answers `401` with the
 * `WWW-Authenticate: Bearer` challenge that names the protected-resource
 * metadata. The token is read here and nowhere else: the tools receive the
 * account id, and every `/api/*` route still resolves accounts through
 * `resolveUserId`, which has no reading of an access token.
 *
 * **Discovery.** The four root prefixes REQ257 names, each answered here:
 * `/mcp`, and three `/.well-known/` names in both the bare and the
 * path-suffixed form. The authorization server itself (registration,
 * authorization, token, key set) lives under `/api/auth/*`, and its sign-in
 * and consent pages under `/app`.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { verifyJwsAccessToken } from "better-auth/oauth2";
import { Elysia } from "elysia";
import {
	AUTH_BASE_PATH,
	auth,
	authOriginFor,
	findUserById,
	MCP_RESOURCE_PATH,
	oauthIssuer,
} from "../accounts";
import {
	type DeckGenerator,
	deckGenerator as defaultDeckGenerator,
} from "../deck-generator";
import { createMcpToolServer } from "../mcp-tools";
import type { GuardContext } from "../rate-limit";

/** RFC 9728 metadata, bare and suffixed with the resource's path (§3.1). */
export const PROTECTED_RESOURCE_METADATA_PATH =
	"/.well-known/oauth-protected-resource";
/** RFC 8414 metadata, bare and with the issuer's path appended (§3.1). */
export const AUTHORIZATION_SERVER_METADATA_PATH =
	"/.well-known/oauth-authorization-server";
/** OpenID Connect discovery, for clients that try it. */
export const OPENID_CONFIGURATION_PATH = "/.well-known/openid-configuration";

/** The scopes this server's clients may ask for (`server/accounts.ts`). */
const SCOPES_SUPPORTED = ["openid", "offline_access"];

/**
 * Answer a root discovery name with the document the authorization server
 * serves under its own base path. Handed to Better Auth's handler rather than
 * read through `auth.api`, because without a configured public origin Better
 * Auth learns its base URL from the request, and only the handler has one.
 */
function authServerDocument(
	request: Request,
	documentPath: string,
): Promise<Response> {
	const origin = new URL(request.url).origin;
	return auth.handler(
		new Request(`${origin}${AUTH_BASE_PATH}${documentPath}`, {
			method: "GET",
			headers: request.headers,
		}),
	);
}

/** The resource identifier `/mcp` answers as on this request's origin. */
function mcpResourceFor(request: Request): string {
	return `${authOriginFor(request)}${MCP_RESOURCE_PATH}`;
}

/** Where this request's origin publishes the metadata for `/mcp`. */
function resourceMetadataUrlFor(request: Request): string {
	return `${authOriginFor(request)}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_RESOURCE_PATH}`;
}

/** The protected-resource metadata for `/mcp` (RFC 9728). */
export function protectedResourceMetadata(request: Request) {
	return {
		resource: mcpResourceFor(request),
		authorization_servers: [`${authOriginFor(request)}${AUTH_BASE_PATH}`],
		bearer_methods_supported: ["header"],
		scopes_supported: SCOPES_SUPPORTED,
		resource_name: "omul",
	};
}

/** The `Bearer` value of an `Authorization` header, or `null`. */
function bearerToken(request: Request): string | null {
	const header = request.headers.get("authorization") ?? "";
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
	return match ? match[1] : null;
}

/**
 * The account an access token presented to `/mcp` acts for, or `null` when the
 * token is not one this server issued for this origin's `/mcp`, has expired,
 * or names a client or an account that no longer exists. Never throws, and
 * never writes the token anywhere.
 */
export async function verifyMcpAccessToken(
	request: Request,
): Promise<string | null> {
	const token = bearerToken(request);
	if (!token) return null;
	try {
		const payload = await verifyJwsAccessToken(token, {
			jwksFetch: () => auth.api.getJwks(),
			// The key set is cached under this object for a few minutes; a key
			// the cache does not hold is fetched again.
			jwksCacheKey: auth,
			verifyOptions: {
				audience: mcpResourceFor(request),
				issuer: oauthIssuer(),
			},
		});
		const userId = typeof payload.sub === "string" ? payload.sub : "";
		const clientId = typeof payload.azp === "string" ? payload.azp : "";
		// A session JWT from `/api/auth/token` carries no `azp`; an access token
		// the authorization server issued always does.
		if (!userId || !clientId) return null;
		if (!findUserById(userId)) return null;
		const authContext = await auth.$context;
		const client = await authContext.adapter.findOne<{ disabled?: boolean }>({
			model: "oauthClient",
			where: [{ field: "clientId", value: clientId }],
		});
		if (!client || client.disabled) return null;
		return userId;
	} catch {
		return null;
	}
}

/**
 * The `401` every refused `/mcp` request gets: a `Bearer` challenge naming the
 * protected-resource metadata (RFC 9728 §5.1), plus `error="invalid_token"`
 * when a token was presented (RFC 6750 §3.1). The body names no token.
 */
function unauthorized(request: Request): Response {
	const parameters = [
		...(bearerToken(request) ? ['error="invalid_token"'] : []),
		`resource_metadata="${resourceMetadataUrlFor(request)}"`,
	];
	return new Response(
		JSON.stringify({
			error: "invalid_token",
			error_description:
				"Sign in through this server's OAuth authorization server to use /mcp",
		}),
		{
			status: 401,
			headers: {
				"Content-Type": "application/json",
				"WWW-Authenticate": `Bearer ${parameters.join(", ")}`,
				"Cache-Control": "no-store",
			},
		},
	);
}

/** Answer one Streamable HTTP request for the account behind its token. */
async function handleMcpRequest(
	request: Request,
	client: GuardContext,
	generator: DeckGenerator,
	parsedBody: unknown,
): Promise<Response> {
	const userId = await verifyMcpAccessToken(request);
	if (!userId) return unauthorized(request);
	if (request.method !== "POST") {
		return new Response(
			JSON.stringify({ error: "This MCP endpoint is stateless; use POST" }),
			{
				status: 405,
				headers: { Allow: "POST", "Content-Type": "application/json" },
			},
		);
	}
	const server = createMcpToolServer({ userId, client, generator });
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	await server.connect(transport);
	try {
		return await transport.handleRequest(request, { parsedBody });
	} finally {
		await server.close();
	}
}

const MCP_DESCRIPTION =
	"The Model Context Protocol endpoint (REQ257), Streamable HTTP, stateless. Requires `Authorization: Bearer <access token>` issued by this server's OAuth authorization server for the resource `<origin>/mcp`; without one it answers `401` with `WWW-Authenticate: Bearer resource_metadata=\"<origin>/.well-known/oauth-protected-resource/mcp\"`. An API key, an edit token or a cookie session is refused here. Tools: `list_templates`, `create_presentation`, `list_my_presentations`, `show_presentation`, `get_results`, and `generate_deck` while deck generation is available.";

/**
 * The `/mcp` and discovery routes over a given deck generator. A factory, like
 * `createDeckGenerationRoutes`, so a test can hand `generate_deck` a stub and
 * `bun test` needs no provider key.
 */
export function createMcpRoutes(generator: DeckGenerator = defaultDeckGenerator) {
	const authServerMetadata = (request: Request) =>
		authServerDocument(request, AUTHORIZATION_SERVER_METADATA_PATH);
	const openIdConfiguration = (request: Request) =>
		authServerDocument(request, OPENID_CONFIGURATION_PATH);
	const discoveryDetail = (summary: string, description: string) => ({
		detail: { tags: ["MCP"], summary, description },
	});
	return (
		new Elysia({ name: "mcp" })
			// ── Protected-resource metadata (RFC 9728) ────────────
			.get(
				PROTECTED_RESOURCE_METADATA_PATH,
				({ request }) => protectedResourceMetadata(request),
				discoveryDetail(
					"MCP protected-resource metadata",
					"RFC 9728 metadata for `/mcp`: the resource `<origin>/mcp` and this server's authorization server `<origin>/api/auth`.",
				),
			)
			.get(
				`${PROTECTED_RESOURCE_METADATA_PATH}${MCP_RESOURCE_PATH}`,
				({ request }) => protectedResourceMetadata(request),
				discoveryDetail(
					"MCP protected-resource metadata (path form)",
					"The same document at the name RFC 9728 §3.1 derives for the resource `<origin>/mcp`. The `WWW-Authenticate` challenge of `/mcp` names this URL.",
				),
			)
			// ── Authorization-server metadata (RFC 8414) ──────────
			.get(
				AUTHORIZATION_SERVER_METADATA_PATH,
				({ request }) => authServerMetadata(request),
				discoveryDetail(
					"OAuth authorization-server metadata",
					"RFC 8414 metadata for the issuer `<origin>/api/auth`: authorization, token, registration and key-set endpoints, PKCE `S256`.",
				),
			)
			.get(
				`${AUTHORIZATION_SERVER_METADATA_PATH}${AUTH_BASE_PATH}`,
				({ request }) => authServerMetadata(request),
				discoveryDetail(
					"OAuth authorization-server metadata (issuer-path form)",
					"The same document with the issuer's path appended (RFC 8414 §3.1).",
				),
			)
			.get(
				OPENID_CONFIGURATION_PATH,
				({ request }) => openIdConfiguration(request),
				discoveryDetail(
					"OpenID Connect discovery",
					"OpenID Connect discovery for the same issuer, for MCP clients that try it.",
				),
			)
			.get(
				`${OPENID_CONFIGURATION_PATH}${AUTH_BASE_PATH}`,
				({ request }) => openIdConfiguration(request),
				discoveryDetail(
					"OpenID Connect discovery (issuer-path form)",
					"The same document with the issuer's path appended.",
				),
			)
			// ── The MCP endpoint ──────────────────────────────────
			.post(
				MCP_RESOURCE_PATH,
				({ request, server, body }) =>
					handleMcpRequest(request, { request, server }, generator, body),
				{
					detail: {
						tags: ["MCP"],
						summary: "MCP endpoint (Streamable HTTP)",
						description: MCP_DESCRIPTION,
					},
				},
			)
			.get(
				MCP_RESOURCE_PATH,
				({ request, server }) =>
					handleMcpRequest(request, { request, server }, generator, undefined),
				{
					detail: {
						tags: ["MCP"],
						summary: "MCP endpoint — no server-sent stream",
						description:
							"Answers `401` without a valid access token and `405` with one: the endpoint is stateless and opens no stream.",
					},
				},
			)
			.delete(
				MCP_RESOURCE_PATH,
				({ request, server }) =>
					handleMcpRequest(request, { request, server }, generator, undefined),
				{
					detail: {
						tags: ["MCP"],
						summary: "MCP endpoint — no session to end",
						description:
							"Answers `401` without a valid access token and `405` with one: the endpoint keeps no session.",
					},
				},
			)
	);
}

/** The `/mcp` routes the server mounts, on the environment's generator. */
export const mcpRoutes = createMcpRoutes();
