/**
 * The tools the MCP server at `/mcp` offers (REQ257), for one account.
 *
 * Each tool runs the logic of the HTTP route its REQ180 command-line verb
 * calls, in this process, through the functions that route itself calls
 * (`server/routes/presentations.ts`, `server/routes/deck-generation.ts`). The
 * account is handed to that logic as {@link headersActingAs}: an empty header
 * set `resolveUserId` resolves to the account, and nothing else. So a tool
 * applies exactly the route's rules to the account, returns no more than the
 * route returns to it, and never sees the access token the `/mcp` handler
 * verified, an edit token or an API key.
 *
 * Kept apart from the HTTP side (`server/routes/mcp.ts`) because nothing here
 * knows about OAuth or the transport: it takes an account id and returns an
 * MCP server.
 *
 * The tool set is closed. Anything REQ257 excludes — the admin surface, the
 * participant routes, live control, and every mutation beyond creating a deck —
 * has no tool, and a client registered by anybody reaches only these.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { headersActingAs } from "./accounts";
import type { DeckGenerator } from "./deck-generator";
import type { GuardContext } from "./rate-limit";
import { generateDeckAs } from "./routes/deck-generation";
import {
	createPresentationAs,
	type RouteCaller,
	type RouteOutcome,
	readOwnPresentations,
	readPresentationAs,
	readResultsAs,
} from "./routes/presentations";
import {
	CreatePresentationSchema,
	McpCreatedPresentationOutputSchema,
	McpCreatePresentationInputSchema,
	McpGenerateDeckInputSchema,
	McpListTemplatesInputSchema,
	McpListTemplatesOutputSchema,
	McpPresentationIdInputSchema,
	McpPresentationListOutputSchema,
	McpResultsOutputSchema,
	McpShownPresentationOutputSchema,
} from "./schemas";
import { listDeckTemplates } from "./templates";

/** The six tool names REQ257 lists, and no others. */
export const MCP_TOOL_NAMES = [
	"list_templates",
	"create_presentation",
	"list_my_presentations",
	"show_presentation",
	"get_results",
	"generate_deck",
] as const;

/** What one MCP request's tools run with. */
export interface McpToolContext {
	/** The account the `/mcp` handler resolved from the access token. */
	userId: string;
	/** The HTTP request that arrived, which the abuse limits key by (REQ145). */
	client: GuardContext;
	/** The deck generator `generate_deck` drafts with (REQ007). */
	generator: DeckGenerator;
}

/**
 * A tool's successful answer: the structured value, and the same as text.
 *
 * The value is parsed through the tool's output schema first. The SDK lists that
 * schema through Zod 4's JSON Schema conversion, which marks every field with a
 * default as required, so a field the route leaves out (`withheld` on a tally
 * that is not withheld) is filled here rather than refused by the client. A
 * value the schema refuses is passed on as it is, for the SDK to refuse.
 */
function toolResult(
	outputSchema: z.ZodType,
	structured: Record<string, unknown>,
): CallToolResult {
	const parsed = outputSchema.safeParse(structured);
	const value = parsed.success
		? (parsed.data as Record<string, unknown>)
		: structured;
	return {
		structuredContent: value,
		content: [{ type: "text", text: JSON.stringify(value) }],
	};
}

/** A tool's refusal. The message is the route's own `error`, never a credential. */
function toolError(message: string): CallToolResult {
	return { isError: true, content: [{ type: "text", text: message }] };
}

/** A route's outcome as a status and a parsed body. */
async function readOutcome(
	outcome: RouteOutcome,
): Promise<{ status: number; body: unknown }> {
	if (!(outcome instanceof Response)) return outcome;
	let body: unknown = null;
	try {
		body = await outcome.json();
	} catch {
		body = null;
	}
	return { status: outcome.status, body };
}

/**
 * The refusal a route answered with, as one line: its `error`, and the wait a
 * rate limit names. Only those two fields are read, so nothing else a refusal
 * body might carry reaches the model.
 */
function refusalMessage(status: number, body: unknown): string {
	const fields =
		body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	const error =
		typeof fields.error === "string" && fields.error
			? fields.error
			: `Refused with status ${status}`;
	return typeof fields.retryAfterSeconds === "number"
		? `${error} (retry after ${fields.retryAfterSeconds} seconds)`
		: error;
}

/**
 * A created deck as a tool returns it. A create through a tool is owned by the
 * account and minted no edit token (REQ257); were one ever minted, the tool
 * refuses to hand it to the model rather than pass it on.
 */
function createdPresentation(body: unknown): CallToolResult {
	const presentation = (body ?? {}) as Record<string, unknown>;
	if (presentation.creatorToken !== null) {
		return toolError("The presentation was created, but could not be returned");
	}
	return toolResult(McpCreatedPresentationOutputSchema, { presentation });
}

/** Run a tool, answering an unexpected failure without its message. */
async function guarded(
	run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
	try {
		return await run();
	} catch {
		return toolError("The tool failed on the server");
	}
}

/**
 * An MCP server whose tools act for `context.userId`. Built per request: the
 * endpoint is stateless, and whether `generate_deck` is listed follows the
 * deployment's generation availability at the moment of the request.
 */
export function createMcpToolServer(context: McpToolContext): McpServer {
	const caller: RouteCaller = {
		headers: headersActingAs(context.userId),
		client: context.client,
	};
	const server = new McpServer({ name: "omul", version: "1.0.0" });

	server.registerTool(
		"list_templates",
		{
			title: "List deck templates",
			description:
				"Lists the prebuilt deck templates (REQ005), optionally narrowed by `category` and by a case-insensitive `search` over title, description, category and tags. An entry's `id` is what `create_presentation` takes as `templateId`.",
			inputSchema: McpListTemplatesInputSchema,
			outputSchema: McpListTemplatesOutputSchema,
			annotations: { readOnlyHint: true },
		},
		async (input) =>
			guarded(async () =>
				toolResult(McpListTemplatesOutputSchema, {
					templates: listDeckTemplates({
						category: input.category,
						search: input.search,
					}),
				}),
			),
	);

	server.registerTool(
		"create_presentation",
		{
			title: "Create a presentation",
			description:
				"Creates a presentation in `draft` status, owned by the signed-in account: from a catalog template (`templateId`, from `list_templates`; `title` optional), or from a `title` and at least one slide. Slides are copied from the template under fresh ids. Rate-limited like `POST /api/presentations`.",
			inputSchema: McpCreatePresentationInputSchema,
			outputSchema: McpCreatedPresentationOutputSchema,
		},
		async (input) =>
			guarded(async () => {
				const parsed = CreatePresentationSchema.safeParse({
					...input,
					workspaceId: "",
					workspaceTemplateId: "",
				});
				if (!parsed.success) {
					return toolError(
						parsed.error.issues.map((issue) => issue.message).join("; "),
					);
				}
				const { status, body } = await readOutcome(
					await createPresentationAs(parsed.data, caller),
				);
				if (status !== 201) return toolError(refusalMessage(status, body));
				return createdPresentation(body);
			}),
	);

	server.registerTool(
		"list_my_presentations",
		{
			title: "List my presentations",
			description:
				"Lists the presentations the signed-in account owns, newest first, as their author reads them.",
			outputSchema: McpPresentationListOutputSchema,
			annotations: { readOnlyHint: true },
		},
		async () =>
			guarded(async () =>
				toolResult(McpPresentationListOutputSchema, {
					presentations: await readOwnPresentations(context.userId),
				}),
			),
	);

	server.registerTool(
		"show_presentation",
		{
			title: "Show a presentation",
			description:
				"Returns one presentation by id, as `GET /api/presentations/:id` returns it to the signed-in account: authored content for a deck the account owns or was shared, the audience's view of anyone else's, and the account's `accessLevel` on it.",
			inputSchema: McpPresentationIdInputSchema,
			outputSchema: McpShownPresentationOutputSchema,
			annotations: { readOnlyHint: true },
		},
		async (input) =>
			guarded(async () => {
				const { status, body } = await readOutcome(
					await readPresentationAs(input.presentationId, caller),
				);
				if (status !== 200) return toolError(refusalMessage(status, body));
				return toolResult(McpShownPresentationOutputSchema, {
					presentation: body,
				});
			}),
	);

	server.registerTool(
		"get_results",
		{
			title: "Get a presentation's results",
			description:
				"Returns every slide's results for one presentation, as `GET /api/presentations/:id/results` returns them to the signed-in account. A slide whose tally the deck's reveal mode keeps from this account carries `withheld: true` and no numbers.",
			inputSchema: McpPresentationIdInputSchema,
			outputSchema: McpResultsOutputSchema,
			annotations: { readOnlyHint: true },
		},
		async (input) =>
			guarded(async () => {
				const { status, body } = await readOutcome(
					await readResultsAs(input.presentationId, caller),
				);
				if (status !== 200) return toolError(refusalMessage(status, body));
				return toolResult(McpResultsOutputSchema, { results: body });
			}),
	);

	// Listed only while this deployment can generate (REQ007): off unless the
	// operator configured a provider key, and then the five tools above are
	// the whole set. The generator is the one in `server/deck-generator.ts`;
	// this module imports no model provider.
	if (context.generator.availability().available) {
		server.registerTool(
			"generate_deck",
			{
				title: "Generate a draft deck from a prompt",
				description:
					"Drafts a deck from a short prompt into the signed-in account (REQ007). Only the prompt is sent to the model provider. The deck is a draft: no answer is marked correct. Spends the same rate-limit budget as `POST /api/deck-generation`.",
				inputSchema: McpGenerateDeckInputSchema,
				outputSchema: McpCreatedPresentationOutputSchema,
			},
			async (input) =>
				guarded(async () => {
					const { status, body } = await readOutcome(
						await generateDeckAs(context.generator, input, caller),
					);
					if (status !== 201) return toolError(refusalMessage(status, body));
					return createdPresentation(body);
				}),
		);
	}

	return server;
}
