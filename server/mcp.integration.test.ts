/**
 * Integration tests for the MCP server at `/mcp` and its OAuth sign-in (REQ257).
 *
 * Walks the path a client that holds only `<origin>/mcp` takes: `401` with
 * `resource_metadata` → protected-resource metadata → authorization-server
 * metadata → dynamic client registration → sign-in and consent → authorization
 * code with PKCE `S256` and a resource indicator → access token → the MCP SDK's
 * own client running `initialize`, `tools/list` and `tools/call`. Then the
 * refusals: the access token on `/api/*`, an API key or an edit token on
 * `/mcp`, and a token issued for no resource.
 *
 * Every request goes through `app.handle` on the origin `http://localhost:3000`,
 * one of the origins this server trusts when no public origin is configured,
 * so the issuer and the resource are named after it. `generate_deck` drafts
 * through a stub model: no provider key is read and no network call is made.
 */

process.env.DATABASE_PATH = ":memory:";
process.env.NODE_ENV = "test";

import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import type { DeckDraftModel } from "./deck-generator";

const ORIGIN = "http://localhost:3000";
const REDIRECT_URI = "http://127.0.0.1:33418/callback";

// The handle of the app under test, filled in `beforeAll`.
let handle: (request: Request) => Promise<Response>;

/** One request to the app on the test origin. */
function call(path: string, init: RequestInit = {}): Promise<Response> {
	const url = path.startsWith("http") ? path : `${ORIGIN}${path}`;
	return handle(new Request(url, init));
}

/** The `name=value` pairs of every `Set-Cookie` on a response, as a `Cookie` header. */
function cookiesFrom(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

function base64Url(bytes: Buffer): string {
	return bytes.toString("base64url");
}

const stubModel: DeckDraftModel = async () => ({
	title: "Generated retro",
	slides: [
		{ type: "instruction", question: "Welcome", body: "Answers are anonymous." },
		{ type: "open-text", question: "What went well?" },
		{ type: "open-text", question: "What should change?" },
	],
});

type SignedIn = { cookie: string; email: string };

async function signUp(label: string): Promise<SignedIn> {
	const email = `${label}-${crypto.randomUUID()}@example.test`;
	const response = await call("/api/auth/sign-up/email", {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: ORIGIN },
		body: JSON.stringify({ email, password: "correct horse battery", name: label }),
	});
	expect(response.status).toBe(200);
	const cookie = cookiesFrom(response);
	expect(cookie).toContain("session_token");
	return { cookie, email };
}

async function registerClient(): Promise<string> {
	const response = await call("/api/auth/oauth2/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: "Test MCP client",
			redirect_uris: [REDIRECT_URI],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		}),
	});
	expect(response.status).toBeLessThan(300);
	const registered = (await response.json()) as { client_id: string };
	expect(registered.client_id).toBeTruthy();
	return registered.client_id;
}

/**
 * Sign in through the authorization code flow and return the token response.
 * `resource` is the RFC 8707 indicator sent to the token endpoint, or `null`
 * to send none.
 */
async function obtainTokens(
	user: SignedIn,
	clientId: string,
	resource: string | null,
): Promise<{ access_token: string; refresh_token?: string }> {
	const verifier = base64Url(randomBytes(32));
	const challenge = base64Url(createHash("sha256").update(verifier).digest());
	const state = base64Url(randomBytes(8));
	const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
	authorize.search = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		scope: "openid offline_access",
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		...(resource ? { resource } : {}),
	}).toString();

	// Signed in: the authorization server sends the browser to the consent page
	// under /app with a signed copy of the request, or — once this account has
	// approved this client — straight back to the client with a code.
	const authorized = await call(authorize.toString(), {
		headers: { Cookie: user.cookie },
		redirect: "manual",
	});
	expect(authorized.status).toBe(302);
	const location = new URL(authorized.headers.get("location") ?? "", ORIGIN);
	let callback = location;
	if (location.pathname === "/app/oauth/consent") {
		// The consent page posts the person's approval with that signed query.
		const approved = await call("/api/auth/oauth2/consent", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: ORIGIN,
				Cookie: user.cookie,
			},
			body: JSON.stringify({
				accept: true,
				oauth_query: location.search.slice(1),
			}),
		});
		expect(approved.status).toBe(200);
		callback = new URL(((await approved.json()) as { url: string }).url);
	}
	expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
	expect(callback.searchParams.get("state")).toBe(state);
	expect(callback.searchParams.get("iss")).toBe(`${ORIGIN}/api/auth`);
	const code = callback.searchParams.get("code") ?? "";
	expect(code).toBeTruthy();

	const tokenResponse = await call("/api/auth/oauth2/token", {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT_URI,
			client_id: clientId,
			code_verifier: verifier,
			...(resource ? { resource } : {}),
		}).toString(),
	});
	expect(tokenResponse.status).toBe(200);
	return (await tokenResponse.json()) as {
		access_token: string;
		refresh_token?: string;
	};
}

/** A JSON-RPC request to `/mcp`, as a client sends it. */
function mcpPost(token: string | null, message: unknown): Promise<Response> {
	return call("/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(message),
	});
}

const INITIALIZE = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "probe", version: "0" },
	},
};

describe("MCP server at /mcp with OAuth sign-in (REQ257)", () => {
	let owner: SignedIn;
	let clientId = "";
	let accessToken = "";

	beforeAll(async () => {
		const { connectDb } = await import("./db");
		const { auth, ensureAuthSchema } = await import("./accounts");
		const { createDeckGenerator } = await import("./deck-generator");
		const { createMcpRoutes } = await import("./routes/mcp");
		const { presentationRoutes } = await import("./routes/presentations");
		const { adminRoutes } = await import("./routes/admin");
		const { Elysia } = await import("elysia");
		await connectDb();
		await ensureAuthSchema();
		const app = new Elysia()
			.get("/api/auth/*", ({ request }) => auth.handler(request))
			.post("/api/auth/*", ({ request }) => auth.handler(request))
			.use(createMcpRoutes(createDeckGenerator({ model: stubModel })))
			.use(presentationRoutes)
			.use(adminRoutes);
		handle = (request) => app.handle(request);
		owner = await signUp("owner");
	});

	test("a request without a token answers 401 with a Bearer challenge naming resource_metadata", async () => {
		const response = await mcpPost(null, INITIALIZE);
		expect(response.status).toBe(401);
		const challenge = response.headers.get("www-authenticate") ?? "";
		expect(challenge.startsWith("Bearer ")).toBe(true);
		expect(challenge).toContain(
			`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	test("the discovery documents lead from /mcp to registration, authorization and token", async () => {
		for (const path of [
			"/.well-known/oauth-protected-resource/mcp",
			"/.well-known/oauth-protected-resource",
		]) {
			const response = await call(path);
			expect(response.status).toBe(200);
			const metadata = await response.json();
			expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
			expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
		}
		for (const path of [
			"/.well-known/oauth-authorization-server/api/auth",
			"/.well-known/oauth-authorization-server",
			"/.well-known/openid-configuration/api/auth",
			"/.well-known/openid-configuration",
		]) {
			const response = await call(path);
			expect(response.status).toBe(200);
			const metadata = await response.json();
			expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
			expect(metadata.authorization_endpoint).toBe(
				`${ORIGIN}/api/auth/oauth2/authorize`,
			);
			expect(metadata.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
			expect(metadata.registration_endpoint).toBe(
				`${ORIGIN}/api/auth/oauth2/register`,
			);
			expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
			expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
		}
	});

	test("a self-registered client signs in with PKCE and a resource indicator for /mcp", async () => {
		clientId = await registerClient();
		const tokens = await obtainTokens(owner, clientId, `${ORIGIN}/mcp`);
		accessToken = tokens.access_token;
		expect(accessToken.split(".")).toHaveLength(3);
		expect(tokens.refresh_token).toBeTruthy();
	});

	test("the token endpoint refuses a resource other than /mcp", async () => {
		const response = await call("/api/auth/oauth2/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: "not-a-code",
				redirect_uri: REDIRECT_URI,
				client_id: clientId,
				code_verifier: "x".repeat(43),
				resource: "https://elsewhere.example/api",
			}).toString(),
		});
		expect(response.status).toBeGreaterThanOrEqual(400);
	});

	test("initialize, tools/list and tools/call run through the MCP SDK client", async () => {
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { StreamableHTTPClientTransport } = await import(
			"@modelcontextprotocol/sdk/client/streamableHttp.js"
		);
		const { MCP_TOOL_NAMES } = await import("./mcp-tools");
		const client = new Client({ name: "omul-test", version: "1.0.0" });
		const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
			requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
			fetch: (input, init) =>
				handle(new Request(input instanceof URL ? input.toString() : input, init)),
		});
		await client.connect(transport);
		expect(client.getServerVersion()?.name).toBe("omul");

		const { tools } = await client.listTools();
		expect(tools.map((tool) => tool.name).sort()).toEqual(
			[...MCP_TOOL_NAMES].sort(),
		);
		for (const tool of tools) {
			expect(tool.inputSchema.type).toBe("object");
			expect(tool.outputSchema?.type).toBe("object");
		}

		const templates = await client.callTool({
			name: "list_templates",
			arguments: {},
		});
		expect(templates.isError).toBeFalsy();
		const catalog = (templates.structuredContent as { templates: { id: string }[] })
			.templates;
		expect(catalog.length).toBeGreaterThan(0);

		const created = await client.callTool({
			name: "create_presentation",
			arguments: { templateId: catalog[0].id },
		});
		expect(created.isError).toBeFalsy();
		const presentation = (
			created.structuredContent as { presentation: Record<string, unknown> }
		).presentation;
		expect(presentation.status).toBe("draft");
		// The account owns the deck; no edit token reaches the model.
		expect(presentation.creatorToken).toBeNull();
		const createdText = JSON.stringify(created);
		for (const secret of ["creatorTokenHash", "creatorId", "resultsTokenHash"]) {
			expect(createdText).not.toContain(secret);
		}
		expect(createdText).not.toContain(accessToken);

		// The deck is the account's: the HTTP API lists it for the cookie session.
		const mine = await call("/api/presentations/mine", {
			headers: { Cookie: owner.cookie },
		});
		expect(mine.status).toBe(200);
		const owned = (await mine.json()) as { id: string; creatorToken?: unknown }[];
		expect(owned.map((deck) => deck.id)).toContain(presentation.id as string);

		const listed = await client.callTool({
			name: "list_my_presentations",
			arguments: {},
		});
		const listedIds = (
			listed.structuredContent as { presentations: { id: string }[] }
		).presentations.map((deck) => deck.id);
		expect(listedIds).toContain(presentation.id as string);

		const shown = await client.callTool({
			name: "show_presentation",
			arguments: { presentationId: presentation.id },
		});
		expect(shown.isError).toBeFalsy();
		expect(
			(shown.structuredContent as { presentation: { accessLevel: string } })
				.presentation.accessLevel,
		).toBe("edit");

		const results = await client.callTool({
			name: "get_results",
			arguments: { presentationId: presentation.id },
		});
		expect(results.isError).toBeFalsy();
		const entries = (
			results.structuredContent as { results: { slideId: string; withheld: boolean }[] }
		).results;
		expect(entries.length).toBeGreaterThan(0);
		// The owner reads every tally, so nothing is marked withheld.
		for (const entry of entries) expect(entry.withheld).not.toBe(true);

		const generated = await client.callTool({
			name: "generate_deck",
			arguments: { prompt: "A short retro" },
		});
		expect(generated.isError).toBeFalsy();
		const draft = (
			generated.structuredContent as { presentation: Record<string, unknown> }
		).presentation;
		expect(draft.title).toBe("Generated retro");
		expect(draft.creatorToken).toBeNull();

		await client.close();
	});

	test("a tool reads another account's deck only as the route would", async () => {
		const stranger = await signUp("stranger");
		const strangerClient = await registerClient();
		const strangerToken = (
			await obtainTokens(stranger, strangerClient, `${ORIGIN}/mcp`)
		).access_token;
		const created = await call("/api/presentations", {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: owner.cookie },
			body: JSON.stringify({
				title: "Private results",
				resultsVisibility: "private",
				slides: [
					{
						id: "s1",
						type: "multiple-choice",
						question: "Pick one",
						options: [
							{ id: "a", text: "A" },
							{ id: "b", text: "B" },
						],
					},
				],
			}),
		});
		expect(created.status).toBe(201);
		const deck = (await created.json()) as { id: string };
		const response = await mcpPost(strangerToken, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "get_results", arguments: { presentationId: deck.id } },
		});
		expect(response.status).toBe(200);
		const reply = (await response.json()) as {
			result: { structuredContent: { results: { withheld: boolean }[] } };
		};
		expect(reply.result.structuredContent.results.every((entry) => entry.withheld)).toBe(
			true,
		);
	});

	test("generate_deck is not listed while generation is unavailable", async () => {
		const { Elysia } = await import("elysia");
		const { createMcpRoutes } = await import("./routes/mcp");
		const { createDeckGenerator } = await import("./deck-generator");
		const keyBefore = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
		delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
		try {
			const bare = new Elysia({ name: "bare-mcp" }).use(
				createMcpRoutes(createDeckGenerator()),
			);
			const response = await bare.handle(
				new Request(`${ORIGIN}/mcp`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						Authorization: `Bearer ${accessToken}`,
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 3,
						method: "tools/list",
						params: {},
					}),
				}),
			);
			expect(response.status).toBe(200);
			const reply = (await response.json()) as {
				result: { tools: { name: string }[] };
			};
			const names = reply.result.tools.map((tool) => tool.name);
			expect(names).not.toContain("generate_deck");
			expect(names).toHaveLength(5);
		} finally {
			if (keyBefore !== undefined) {
				process.env.GOOGLE_GENERATIVE_AI_API_KEY = keyBefore;
			}
		}
	});

	test("the access token resolves no account on /api/*, the admin surface included", async () => {
		for (const path of [
			"/api/presentations/mine",
			"/api/presentations",
			"/api/admin/events",
		]) {
			const response = await call(path, {
				headers: { Authorization: `Bearer ${accessToken}` },
			});
			expect(response.status).toBe(401);
		}
		// The provider's own userinfo route would read it too; it is closed.
		for (const method of ["GET", "POST"]) {
			const userInfo = await call("/api/auth/oauth2/userinfo", {
				method,
				headers: { Authorization: `Bearer ${accessToken}` },
			});
			expect(userInfo.status).toBe(404);
		}
		const { resolveUserId } = await import("./accounts");
		expect(
			await resolveUserId(new Headers({ Authorization: `Bearer ${accessToken}` })),
		).toBeNull();
		expect(
			await resolveUserId(new Headers({ "x-api-key": accessToken })),
		).toBeNull();
	});

	test("a create on /api/* with the access token in the Bearer slot is anonymous", async () => {
		const response = await call("/api/presentations", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${accessToken}`,
			},
			body: JSON.stringify({
				title: "Not owned",
				slides: [{ id: "s1", type: "open-text", question: "Anything?" }],
			}),
		});
		expect(response.status).toBe(201);
		const deck = (await response.json()) as { id: string };
		const mine = await call("/api/presentations/mine", {
			headers: { Cookie: owner.cookie },
		});
		const owned = (await mine.json()) as { id: string }[];
		expect(owned.map((entry) => entry.id)).not.toContain(deck.id);
	});

	test("an API key, an edit token and a token for no resource are refused at /mcp", async () => {
		const { auth } = await import("./accounts");
		const key = await auth.api.createApiKey({
			body: { name: "probe" },
			headers: new Headers({ Cookie: owner.cookie }),
		});
		const created = await call("/api/presentations", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Anonymous",
				slides: [{ id: "s1", type: "open-text", question: "Anything?" }],
			}),
		});
		const { creatorToken } = (await created.json()) as { creatorToken: string };
		expect(creatorToken).toBeTruthy();

		const opaque = (await obtainTokens(owner, clientId, null)).access_token;
		expect(opaque.split(".")).not.toHaveLength(3);

		for (const token of [key.key, creatorToken, opaque, `${accessToken}x`]) {
			const response = await mcpPost(token, INITIALIZE);
			expect(response.status).toBe(401);
			const challenge = response.headers.get("www-authenticate") ?? "";
			expect(challenge).toContain('error="invalid_token"');
			expect(challenge).toContain("resource_metadata=");
			expect(await response.text()).not.toContain(token);
		}
	});

	test("a token for /mcp on another origin is refused", async () => {
		const response = await handle(
			new Request("http://localhost:5173/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Authorization: `Bearer ${accessToken}`,
				},
				body: JSON.stringify(INITIALIZE),
			}),
		);
		expect(response.status).toBe(401);
	});
});
