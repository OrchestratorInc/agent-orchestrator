// @vitest-environment node
import { describe, expect, it } from "vitest";
import { commandLines, commandToRun, replyBubbleParts, shortCodeLines } from "./replyBubbleParts";

const kinds = (text: string) => replyBubbleParts(text).map((part) => part.kind);
/** The parts without where each starts, which most cases don't care about. */
const cut = (text: string) => replyBubbleParts(text).map(({ kind, text: part }) => ({ kind, text: part }));

describe("replyBubbleParts", () => {
	it("keeps a short reply whole", () => {
		expect(cut("Done. It works.\n\nNothing else changed.")).toEqual([{ kind: "text", text: "Done. It works.\n\nNothing else changed." }]);
	});

	it("ends a part at a message break, and draws no line for it", () => {
		const text = "Hey there!\n\n---\n\nHope your day's going well.\n\n***\n\nReady when you are.";
		const parts = replyBubbleParts(text);
		expect(parts.map((part) => part.text)).toEqual(["Hey there!", "Hope your day's going well.", "Ready when you are."]);
		for (const part of parts) expect(text.slice(part.start, part.start + part.text.length)).toBe(part.text);
		// A line of dashes straight under text is that text's heading underline, not a break.
		expect(kinds("Title\n---\n\nBody.")).toEqual(["text"]);
	});

	it("takes a message break with text straight under it, trailing whitespace or CRLF", () => {
		const text = "Hey\n\n---\nThere";
		const parts = replyBubbleParts(text);
		expect(parts.map((part) => part.text)).toEqual(["Hey", "There"]);
		for (const part of parts) expect(text.slice(part.start, part.start + part.text.length)).toBe(part.text);
		expect(cut("Hey\n\n---\t\n\nThere").map((part) => part.text)).toEqual(["Hey", "There"]);
		const crlf = replyBubbleParts("Hey\r\n\r\n---\r\n\r\nThere");
		expect(crlf).toHaveLength(2);
		expect(crlf.some((part) => part.text.includes("---"))).toBe(false);
	});

	it("leaves a break indented under a list item in its list", () => {
		expect(kinds("1. one\n\n   ---\n\n   rest")).toEqual(["text"]);
	});

	it("holds back the start of a message break while the reply streams in", () => {
		expect(replyBubbleParts("Hey there!\n\n--", true).map((part) => part.text)).toEqual(["Hey there!"]);
		expect(replyBubbleParts("Hey there!\n\n*", true).map((part) => part.text)).toEqual(["Hey there!"]);
		// Once the reply is all there, the dashes are its own text.
		expect(replyBubbleParts("Hey there!\n\n--").map((part) => part.text)).toEqual(["Hey there!\n\n--"]);
	});

	it("gives a table a part of its own, between the text around it", () => {
		const parts = replyBubbleParts("It also rewrote the main lines.\n\n| Where | Now |\n| --- | --- |\n| Hero | Ship |\n\nI can apply it now.");
		expect(parts.map((part) => part.kind)).toEqual(["text", "table", "text"]);
		expect(parts[1]!.text).toBe("| Where | Now |\n| --- | --- |\n| Hero | Ship |");
	});

	it("cuts a table that starts right under a paragraph", () => {
		const parts = cut("The changes:\n| A | B |\n|---|---|\n| 1 | 2 |");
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
		expect(cut(`Run this:\n\n${code}`)).toEqual([{ kind: "text", text: "Run this:" }, { kind: "code", text: code }]);
		expect(shortCodeLines(code)).toEqual([]);
		expect(shortCodeLines("```text\n/tmp/review.html\n```")).toEqual(["/tmp/review.html"]);
	});

	it("leaves a table indented under a list item in its list", () => {
		expect(kinds("- Item\n\n  | A | B |\n  |---|---|\n  | 1 | 2 |")).toEqual(["text"]);
	});

	it("keeps a reply with link definitions whole", () => {
		const text = "See [the docs][1].\n\n| A | B |\n|---|---|\n\n[1]: https://example.com";
		expect(cut(text)).toEqual([{ kind: "text", text }]);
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

	it.each([
		["as it was written", "printf '%s\\n' 'first\n  $ second'", "printf '%s\\n' 'first\n  $ second'"],
		["without its prompts", "# Install\n$ npm ci\n\n$ npm test -- \\\n  --run", "# Install\nnpm ci\n\nnpm test -- \\\n  --run"],
		["with a quoted # before a continuation", "$ printf '%s\\n' 'issue #42' \\\n  'done'", "printf '%s\\n' 'issue #42' \\\n  'done'"],
		["with a prompt inside a quoted value", "$ printf '%s\\n' 'first\n  $ second'\n$ ls", "printf '%s\\n' 'first\n  $ second'\nls"],
		["with a continuation after a substitution", "$ echo \"$(printf '\"')\" \\\n  done", "echo \"$(printf '\"')\" \\\n  done"],
		["not at all when it may hold output", "$ ls\nREADME.md", ""],
		["not at all when a comment's backslash precedes output", "$ printf 'echo a' # \\\necho a", ""],
		["not at all when an escaped backslash precedes output", "$ echo \\\\\n\\", ""],
		["not at all when a comment after a substitution precedes output", "$ printf 'echo a' \"$(printf '\"')\" # \\\necho a", ""],
		["not at all when a comment after an escaped dollar precedes output", "$ printf 'echo a' \\$'foo\\' # \\\necho a", ""],
		["not at all when a hash touches a substitution before another prompt", "$ echo $(pwd)#\n$ ls", ""],
		["not at all when a hash follows an escaped space before another prompt", "$ echo \\ #\n$ ls", ""],
		["not at all when a terminal's continuation prompt would write a file", "$ echo a \\\n> b", ""],
		["not at all when a prompt comes after a line without one", "cd app\n$ npm test", ""],
		["not at all when output follows a prompt after a line without one", "cd app\n$ npm test\n> vitest", ""],
		["not at all when output follows a blank line after what can't be told apart", "$ echo \"Node: `node -v`\"\n\nNode: v22.1.0", ""],
		["not at all when output follows a comment after what can't be told apart", "$ echo \"${OUT:-$PWD}\"\n# prints:\ntouch some-file", ""],
		["not at all when a prompt comes after what can't be told apart", "echo `date`\n$ npm test", ""],
	])("runs a shell block %s", (_name, body, command) => {
		expect(commandToRun(body)).toBe(command);
	});

	it("reads other code, and scripts, as code and not as commands", () => {
		expect(kinds("```ts\nconst a = 1;\n```")).toEqual(["code"]);
		expect(kinds("```\nnpm run build\n```")).toEqual(["code"]);
		expect(kinds("```bash\n# build first\nnpm run build\n```")).toEqual(["code"]);
		expect(kinds("```bash\ncurl -s x \\\n  | jq .\n```")).toEqual(["code"]);
		expect(kinds("```bash\na\nb\nc\nd\ne\n```")).toEqual(["code"]);
	});

	it("ends a code block at its closing fence, so the line under it is not lost", () => {
		const text = "```bash\nnpm test\n```\nThen restart the app.";
		expect(cut(text)).toEqual([{ kind: "command", text: "```bash\nnpm test\n```" }, { kind: "text", text: "Then restart the app." }]);
		expect(commandLines(replyBubbleParts(text)[0]!.text)).toEqual(["npm test"]);
	});

	it("starts a code block at a fence straight under a paragraph, and never cuts inside it", () => {
		const code = "```md\n| A | B |\n|---|---|\n| 1 | 2 |\n```";
		expect(cut(`Example:\n${code}\nDone.`)).toEqual([{ kind: "text", text: "Example:" }, { kind: "code", text: code }, { kind: "text", text: "Done." }]);
	});

	it("keeps a code block that never closes whole, in its code box", () => {
		const text = "Run:\n\n```bash\nnpm ci\nnpm test";
		expect(cut(text)).toEqual([{ kind: "text", text: "Run:" }, { kind: "code", text: "```bash\nnpm ci\nnpm test" }]);
		expect(shortCodeLines("```bash\nnpm ci\nnpm test")).toEqual([]);
	});

	it("keeps each line's indentation in a short code block", () => {
		expect(shortCodeLines("```yaml\na:\n  b: 1\n```")).toEqual(["a:", "  b: 1"]);
	});

	it("leaves a code block indented under a list item in its list", () => {
		expect(kinds("- Run:\n  ```bash\n  npm test\n  ```\n- Then ship")).toEqual(["text"]);
	});

	it("says where each part starts in the reply", () => {
		const text = "Intro.\n\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```\nEnd.";
		for (const part of replyBubbleParts(text)) expect(text.slice(part.start, part.start + part.text.length)).toBe(part.text);
		expect(kinds(text)).toEqual(["text", "table", "code", "text"]);
	});
});
