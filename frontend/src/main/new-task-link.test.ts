// @vitest-environment node
import { describe, expect, it } from "vitest";
import { classifyNewTaskLink } from "./new-task-link";

const link = (params: Record<string, string>, path = "") => `ao-app://new-task${path}?${new URLSearchParams(params).toString()}`;
const prompt = (raw: string) => {
	const verdict = classifyNewTaskLink(raw);
	return verdict?.ok ? verdict.link.prompt : verdict;
};

describe("classifyNewTaskLink", () => {
	it("reads the prompt, project and agent, and ignores anything else", () => {
		expect(classifyNewTaskLink(link({ prompt: "Fix it", project: "web-app", agent: "codex", send: "true", approvalMode: "bypass-permissions" }))).toEqual({
			ok: true,
			link: { prompt: "Fix it", projectId: "web-app", agent: "codex" },
		});
	});

	it("decodes text once and keeps tabs and newlines", () => {
		expect(prompt("ao-app://new-task?prompt=a%20b+c%0A%09100%2525")).toBe("a b c\n\t100%25");
		expect(prompt(link({ prompt: "a\r\nb" }, "/"))).toBe("a\nb");
	});

	it.each(["Corrige l\u2019app", "修复登录", "أصلح", "ship it 🚀👍🏽🇮🇳 ⚠️ ❤️ 👩‍💻"])("keeps the ordinary prompt %s", (text) => {
		expect(prompt(link({ prompt: text }))).toBe(text);
	});

	it("takes a prompt of 8 KB, counted in bytes", () => {
		expect(prompt(link({ prompt: "é".repeat(4096) }))).toBe("é".repeat(4096));
		expect(classifyNewTaskLink(link({ prompt: "é".repeat(4097) }))).toEqual({ ok: false });
	});

	it.each([
		["no prompt", "ao-app://new-task"],
		["a blank prompt", link({ prompt: " \n " })],
		["a path", link({ prompt: "x" }, "/send")],
		["an oversized link", link({ prompt: "x", pad: "p".repeat(33_000) })],
		["a null byte", link({ prompt: "a\u0000b" })],
		["an escape", link({ prompt: "a\u001b[2Jb" })],
		["a lone carriage return", link({ prompt: "a\rb" })],
		["a C1 control", link({ prompt: "a\u0085b" })],
		["a zero-width space", link({ prompt: "a\u200bb" })],
		["a joiner outside an emoji", link({ prompt: "a\u200db" })],
		["a direction override", link({ prompt: "a\u202eb" })],
		["a line separator", link({ prompt: "a\u2028b" })],
		["hidden tag characters", link({ prompt: "a\u{e0041}b" })],
		["a stray variation selector", link({ prompt: "👍\ufe01\ufe02" })],
	])("refuses a link with %s", (_case, raw) => {
		expect(classifyNewTaskLink(raw)).toEqual({ ok: false });
	});

	it("drops a project or agent it cannot trust and keeps the prompt", () => {
		expect(classifyNewTaskLink(link({ prompt: "x", project: "a\u202eb", agent: "a".repeat(201) }))).toEqual({
			ok: true,
			link: { prompt: "x", projectId: undefined, agent: undefined },
		});
	});

	it("leaves other links to their own handlers", () => {
		for (const raw of ["ao-app://callback?code=x", "ao-app://whatever?prompt=x", "ao://new-task?prompt=x", "https://new-task/?prompt=x", "ao-app://new-task:abc/?prompt=x", "not a url"]) {
			expect(classifyNewTaskLink(raw)).toBeNull();
		}
	});
});
