// The authorization request an MCP client's sign-in started (REQ257), as the
// sign-in and consent pages read it from their own address.
//
// The authorization server sends the browser to those pages with a signed copy
// of the request in the query (`client_id`, `redirect_uri`, …, `sig`). The page
// never trusts it: the auth client hands the whole signed query back with the
// person's sign-in or decision, and the server checks the signature. What the
// page reads here is only what it shows — which client is asking, and where the
// browser returns to.

/** What the sign-in and consent pages show of the request in progress. */
export type OAuthRequestSummary = {
	clientId: string;
	/** The host the browser returns to after the decision, or `null` when unreadable. */
	returnHost: string | null;
};

/**
 * The request in `search`, or `null` when the address carries none: no
 * signature or no client id means nobody started a sign-in that lands here.
 */
export function readOAuthRequest(search: string): OAuthRequestSummary | null {
	const query = new URLSearchParams(search);
	const clientId = query.get("client_id") ?? "";
	if (!clientId || !query.get("sig")) return null;
	let returnHost: string | null = null;
	try {
		returnHost = new URL(query.get("redirect_uri") ?? "").host || null;
	} catch {
		returnHost = null;
	}
	return { clientId, returnHost };
}
