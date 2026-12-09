import { describe, expect, it } from "vitest";
import { CloudError } from "./errors";
import { parseShareLink, SHARE_LINK_COPY, shareAppLink, shareLinkErrorMessage, shareLinkInPath } from "./shareLinks";

const CODE = "Ab3dEf6hIj9kLm2nOp5qRs";
const ORG = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("parseShareLink", () => {
	it("reads every link the desktop reads", () => {
		expect(parseShareLink(`ao-app://share/${CODE}`)).toEqual({ code: CODE });
		expect(parseShareLink(`https://cp.example/s/${CODE}`)).toEqual({ code: CODE });
		expect(parseShareLink(`ao-app://share/${ORG}/tok%2Fen`)).toEqual({ orgId: ORG, token: "tok/en" });
		expect(parseShareLink(`https://cp.example/app/share#${ORG}/token`)).toEqual({ orgId: ORG, token: "token" });
		expect(parseShareLink(`https://old.example/share/${ORG}/token`)).toEqual({ orgId: ORG, token: "token" });
	});

	it("reads the phone's own scheme", () => {
		expect(parseShareLink(`aomobile://share/${CODE}`)).toEqual({ code: CODE });
	});

	it("keeps a short link whose chat app added punctuation, but not a token link", () => {
		expect(parseShareLink(`  https://cp.example/s/${CODE}).  `)).toEqual({ code: CODE });
		expect(parseShareLink(`ao-app://share/${CODE}/`)).toEqual({ code: CODE });
		expect(parseShareLink(`https://cp.example/app/share#${ORG}/token).`)).toEqual({ orgId: ORG, token: "token)." });
	});

	it("refuses anything else", () => {
		expect(parseShareLink("hello")).toBeUndefined();
		expect(parseShareLink(`ao-app://share/${CODE}x`)).toBeUndefined();
		expect(parseShareLink(`ao-app://callback/${CODE}`)).toBeUndefined();
		expect(parseShareLink("ao-app://share/not-a-uuid/token")).toBeUndefined();
		expect(parseShareLink(`https://cp.example/other/${CODE}`)).toBeUndefined();
		expect(parseShareLink(`ftp://cp.example/s/${CODE}`)).toBeUndefined();
	});
});

describe("opened links", () => {
	it("finds a share in what the system hands the app, whole or as a path", () => {
		expect(shareLinkInPath(`ao-app://share/${CODE}`)).toEqual({ code: CODE });
		expect(shareLinkInPath(`/share/${CODE}`)).toEqual({ code: CODE });
		expect(shareLinkInPath(`share/${ORG}/token`)).toEqual({ orgId: ORG, token: "token" });
		// Web links reach the browser, not the app; only its own scheme routes here.
		expect(shareLinkInPath(`https://cp.example/s/${CODE}`)).toBeUndefined();
		expect(shareLinkInPath("/session/s1")).toBeUndefined();
	});

	it("names a share with the app's own link, which reads back as the same share", () => {
		for (const target of [{ code: CODE }, { orgId: ORG, token: "a/b c" }]) {
			expect(parseShareLink(shareAppLink(target))).toEqual(target);
		}
	});
});

describe("shareLinkErrorMessage", () => {
	const refused = (status: number) => new CloudError("server words", { status });
	it("says what the person can do about a link that no longer works or isn't theirs", () => {
		expect(shareLinkErrorMessage(refused(404), { code: CODE })).toBe(SHARE_LINK_COPY.expired);
		expect(shareLinkErrorMessage(refused(403), { code: CODE })).toBe(SHARE_LINK_COPY.notForYou);
		expect(shareLinkErrorMessage(refused(400), { code: CODE })).toBe(SHARE_LINK_COPY.unavailable);
		expect(shareLinkErrorMessage(refused(400), { orgId: ORG, token: "t" })).toBe("server words");
	});
});
