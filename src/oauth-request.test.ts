import { describe, expect, test } from "bun:test";
import { readOAuthRequest } from "./oauth-request";

describe("the authorization request the OAuth pages read (REQ257)", () => {
	test("a signed request names its client and where the browser returns to", () => {
		const search = new URLSearchParams({
			client_id: "abc",
			redirect_uri: "http://127.0.0.1:33418/callback",
			scope: "openid offline_access",
			exp: "1",
			sig: "signature",
		}).toString();
		expect(readOAuthRequest(`?${search}`)).toEqual({
			clientId: "abc",
			returnHost: "127.0.0.1:33418",
		});
	});

	test("an address without a signature or a client carries no request", () => {
		expect(readOAuthRequest("")).toBeNull();
		expect(readOAuthRequest("?client_id=abc")).toBeNull();
		expect(readOAuthRequest("?sig=x")).toBeNull();
	});

	test("an unreadable return address is shown as none", () => {
		expect(readOAuthRequest("?client_id=abc&sig=x&redirect_uri=not-a-url")).toEqual({
			clientId: "abc",
			returnHost: null,
		});
	});
});
