import { describe, expect, it } from "vitest";
import { commandLines, replyBubbleParts, shortCodeLines } from "./replyBubbleParts";

const kinds = (text: string) => replyBubbleParts(text).map((part) => part.kind);

describe("replyBubbleParts", () => {
	it("keeps a short reply whole", () => {
		expect(replyBubbleParts("Done. It works.\n\nNothing else changed.")).toEqual([{ kind: "text", text: "Done. It works.\n\nNothing else changed." }]);
	});

	it("gives a table a part of its own, between the text around it", () => {
		const parts = replyBubbleParts("It also rewrote the main lines.\n\n| Where | Now |\n| --- | --- |\n| Hero | Ship |\n\nI can apply it now.");
		expect(parts.map((part) => part.kind)).toEqual(["text", "table", "text"]);
		expect(parts[1]!.text).toBe("| Where | Now |\n| --- | --- |\n| Hero | Ship |");
	});

	it("cuts a table that starts right under a paragraph", () => {
		const parts = replyBubbleParts("The changes:\n| A | B |\n|---|---|\n| 1 | 2 |");
		expect(parts).toEqual([{ kind: "text", text: "The changes:" }, { kind: "table", text: "| A | B |\n|---|---|\n| 1 | 2 |" }]);
	});

	it("opens a part at a heading or a bold line, and keeps its list with it", () => {
		const parts = replyBubbleParts("It reviewed the wording.\n\n**Top issues:**\n\n1. One\n\n2. Two\n\n## Next\n\nShip it.");
		expect(parts.map((part) => part.text)).toEqual(["It reviewed the wording.", "**Top issues:**\n\n1. One\n\n2. Two", "## Next\n\nShip it."]);
	});

	it("ends a long part at the next plain paragraph, never inside a list", () => {
		const long = "word ".repeat(160).trim();
		expect(kinds(`${long}\n\nSecond paragraph.`)).toEqual(["text", "text"]);
		expect(kinds(`${long}\n\n- still\n\n  the same list`)).toEqual(["text"]);
	});

	it("gives a code block a part of its own, and never cuts inside it", () => {
		const code = "```md\n| A | B |\n|---|---|\n\n**Not a lead**\n```";
		expect(replyBubbleParts(`Run this:\n\n${code}`)).toEqual([{ kind: "text", text: "Run this:" }, { kind: "code", text: code }]);
		expect(shortCodeLines(code)).toEqual([]);
		expect(shortCodeLines("```text\n/tmp/review.html\n```")).toEqual(["/tmp/review.html"]);
	});

	it("leaves a table indented under a list item in its list", () => {
		expect(kinds("- Item\n\n  | A | B |\n  |---|---|\n  | 1 | 2 |")).toEqual(["text"]);
	});

	it("keeps a reply with link definitions whole", () => {
		const text = "See [the docs][1].\n\n| A | B |\n|---|---|\n\n[1]: https://example.com";
		expect(replyBubbleParts(text)).toEqual([{ kind: "text", text }]);
	});

	it("joins back to the reply", () => {
		const text = "Intro.\n\n**Lead:**\n\n- a\n- b\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nEnd.";
		expect(replyBubbleParts(text).map((part) => part.text).join("\n\n")).toBe(text);
	});

	it("gives a short shell block a part of its own", () => {
		const parts = replyBubbleParts("Run it with:\n\n```bash\nnpm run build\n```\n\nThat's all.");
		expect(parts.map((part) => part.kind)).toEqual(["text", "command", "text"]);
		expect(commandLines(parts[1]!.text)).toEqual(["npm run build"]);
	});

	it("reads each line of a shell block as a command, without its prompt", () => {
		expect(commandLines("```sh\n$ npm ci\nnpm test\n```")).toEqual(["npm ci", "npm test"]);
	});

	it("reads other code, and scripts, as code and not as commands", () => {
		expect(kinds("```ts\nconst a = 1;\n```")).toEqual(["code"]);
		expect(kinds("```\nnpm run build\n```")).toEqual(["code"]);
		expect(kinds("```bash\n# build first\nnpm run build\n```")).toEqual(["code"]);
		expect(kinds("```bash\ncurl -s x \\\n  | jq .\n```")).toEqual(["code"]);
		expect(kinds("```bash\na\nb\nc\nd\ne\n```")).toEqual(["code"]);
	});
});
