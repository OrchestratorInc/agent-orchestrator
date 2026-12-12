import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../../types/conversation";
import { turnStanding } from "./background-turns";

const createdAt = "2026-10-22T03:59:00Z";

function message(overrides: Partial<ConversationMessage>): ConversationMessage {
	return { kind: "message", id: "m1", sequence: 1, revision: 0, role: "user", origin: "automation", text: "", streaming: false, createdAt, ...overrides };
}

const report = message({ text: "Reports since your previous turn:\n\n[done] [Menus](ao://sessions/proj/proj-285)\nMenus render." });

const standing = (reply: string) =>
	turnStanding([report, message({ id: "m2", sequence: 2, role: "assistant", origin: "provider", text: reply })], { state: "completed" }, null, new Map());

const longNote = [
	"The worker checked every export from the last week and found that two of them stopped after the schema change on Monday.",
	"It rewrote the mapping, reran both exports and compared the row counts with the previous run, and they match now.",
	"The fix is on its branch and waits for review.",
].join(" ");

const linkedNote = [
	"Merged [#5051](https://github.com/example/project/pull/5051), [#5052](https://github.com/example/project/pull/5052),",
	"[#5053](https://github.com/example/project/pull/5053) and [#5054](https://github.com/example/project/pull/5054)",
	"after CI went green; [Fix the flaky upload test](ao://sessions/proj/proj-286) can stop.",
].join(" ");

describe("the standing of a turn a worker's report started", () => {
	it("measures the long notes past the note length", () => {
		expect(longNote.length).toBeGreaterThan(280);
		expect(linkedNote.length).toBeGreaterThan(280);
	});

	it.each([
		["ends in a question", "Should I close the PR?"],
		["asks mid-reply and closes on a statement", "Found the cause.\nShould I open a PR with the fix? Nothing is pushed yet."],
		["asks in CJK mid-reply, with no space after the question mark", "原因が見つかりました。PRを出しますか？まだ何も送っていません。"],
		["asks in a link's text", "Merged #5051. [Close #5050 too?](https://github.com/example/project/pull/5050)"],
		["asks the user to act over several paragraphs, with no question mark", "**Found:** the repo has no config for the exporter.\n\n**Next:** tell me where that config lives, so I can wire it in."],
		["is longer than a note", longNote],
	])("keeps a reply in view that %s", (_, reply) => {
		expect(standing(reply)).toBe("up");
	});

	it.each([
		["a one-line note", "Merged the rebased #5051 after CI went green."],
		["a note with a question mark inside code", "Ran `git log --grep=fix?` and merged it:\n```sh\n[ -n \"$ok\" ] && echo done?\n```"],
		["a note whose link has a query string", "Opened [the run](https://ci.example.com/runs?id=42&retry=1) and it passed."],
		["a note that is only long because of its link targets", linkedNote],
	])("folds %s", (_, reply) => {
		expect(standing(reply)).toBe("background");
	});
});
