// @vitest-environment node
import { describe, expect, it } from "vitest";
import { classifyRemoteHostLink } from "./remote-host-link";

const link = (params: Record<string, string>, path = "/add") =>
	`ao-app://remote-hosts${path}?${new URLSearchParams(params).toString()}`;

describe("classifyRemoteHostLink", () => {
	it("reads the name, address and code of an add link", () => {
		expect(classifyRemoteHostLink(link({ name: "dev-box", address: "https://3011-m1.example.dev", code: "ABCD-1234" }))).toEqual({
			ok: true,
			link: { label: "dev-box", url: "https://3011-m1.example.dev", code: "ABCD-1234" },
		});
	});

	it("names the host after its address when the link gives no name, and takes no code", () => {
		expect(classifyRemoteHostLink(link({ address: "http://10.0.0.5:3011" }))).toEqual({
			ok: true,
			link: { label: "10.0.0.5", url: "http://10.0.0.5:3011", code: "" },
		});
	});

	it("takes a trailing slash and trims the fields", () => {
		expect(classifyRemoteHostLink(link({ name: "  box ", address: " https://h.example ", code: " 42 " }, "/add/"))).toEqual({
			ok: true,
			link: { label: "box", url: "https://h.example", code: "42" },
		});
	});

	it("returns the address it checked, so the app connects to that host", () => {
		const url = (address: string) => {
			const verdict = classifyRemoteHostLink(link({ address }));
			return verdict?.ok ? verdict.link.url : verdict;
		};
		expect(url("https:\\\\h.example")).toBe("https://h.example");
		expect(url("https://h.example/base/")).toBe("https://h.example/base");
		expect(url("https://\u0440aypal.example")).toBe("https://xn--aypal-uye.example");
	});

	it("leaves other links to their own handlers", () => {
		expect(classifyRemoteHostLink("ao-app://billing")).toBeNull();
		expect(classifyRemoteHostLink("ao-app://callback?code=x")).toBeNull();
		expect(classifyRemoteHostLink("ao://remote-hosts/add?address=https://h.example")).toBeNull();
		expect(classifyRemoteHostLink("not a url")).toBeNull();
		expect(classifyRemoteHostLink("ao-app://callback:abc/?next=remote-hosts")).toBeNull();
	});

	it.each([
		["no address", link({ name: "x" })],
		["another path", link({ address: "https://h.example" }, "/remove")],
		["no path", "ao-app://remote-hosts?address=https://h.example"],
		["a port that is not a number", "ao-app://remote-hosts:abc/add?address=https%3A%2F%2Fh.example&code=C"],
		["a login and a bad port", "ao-app://x@remote-hosts:abc/add?code=C"],
		["a file address", link({ address: "file:///etc/passwd" })],
		["a javascript address", link({ address: "javascript:alert(1)" })],
		["an address that is not a URL", link({ address: "h.example:3011" })],
		["a login in the address", link({ address: "https://user:pw@h.example" })],
		["a fragment in the address", link({ address: "https://h.example/#x" })],
		["a query in the address", link({ address: "https://h.example/?next=" })],
		["a direction override in the name", link({ address: "https://h.example", name: "a\u202eb" })],
		["a name past the form's limit", link({ address: "https://h.example", name: "n".repeat(65) })],
		["a control character in the name", link({ address: "https://h.example", name: "a\nb" })],
		["a code past its limit", link({ address: "https://h.example", code: "c".repeat(257) })],
		["a control character in the code", link({ address: "https://h.example", code: "1\u00002" })],
		["an address past its limit", link({ address: `https://h.example/${"a".repeat(2100)}` })],
		["a link past its limit", link({ address: "https://h.example", name: "x", pad: "p".repeat(5000) })],
	])("refuses a remote-hosts link with %s", (_case, raw) => {
		expect(classifyRemoteHostLink(raw)).toEqual({ ok: false });
	});

	it.each([
		["a soft hyphen", 0x00ad],
		["a Hangul filler", 0x3164],
		["a zero-width non-joiner", 0x200c],
		["a zero-width joiner", 0x200d],
		["a bidi isolate", 0x2066],
		["a blank Braille cell", 0x2800],
		["a variation selector", 0xfe0f],
		["an interlinear annotation mark", 0xfff9],
		["an object placeholder", 0xfffc],
		["a blank hieroglyph", 0x13441],
		["a Khitan filler", 0x16fe4],
		["a blank notehead", 0x1d159],
		["a tag character", 0xe0041],
	])("refuses %s in the name", (_case, code) => {
		expect(classifyRemoteHostLink(link({ address: "https://h.example", name: `a${String.fromCodePoint(code)}b` }))).toEqual({ ok: false });
	});

	it.each(["Sam’s Mac mini (2)", "Cafe\u0301", "開発用　サーバー", "개발 서버", "خادم التطوير", "विकास सर्वर", "dev 🚀👍🏽🇮🇳"])(
		"keeps the ordinary name %s",
		(name) => {
			expect(classifyRemoteHostLink(link({ address: "https://h.example", name }))).toMatchObject({ ok: true, link: { label: name } });
		},
	);
});
