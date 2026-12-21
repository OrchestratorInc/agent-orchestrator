import { fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { ActivityRow } from "./ChatTimelineItems";
import { chatDiff, fileCardPath, readFileLines } from "./ChatFileCard";
import { ChatImageSourceProvider } from "./chat-image-source";
import type { ConversationActivity } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

const root = "/Users/me/.ao/data/worktrees/shop/shop-2";

function activity(overrides: Partial<ConversationActivity>): ConversationActivity {
	return {
		kind: "activity",
		id: "a1",
		sequence: 1,
		revision: 1,
		activityKind: "command",
		status: "completed",
		summary: "",
		createdAt: "2026-11-24T10:00:00Z",
		...overrides,
	} as ConversationActivity;
}

describe("chatDiff", () => {
	const lines = (rows: ReturnType<typeof chatDiff>["rows"]) => rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.text]);

	it("keeps a Codex file's own leading + or - without a patch header", () => {
		expect(lines(chatDiff("+value\n", "added").rows)).toEqual([["add", "+value"]]);
		expect(lines(chatDiff("-item\n", "deleted").rows)).toEqual([["del", "-item"]]);
	});

	it("reads an editor's deletion as removed lines", () => {
		expect(lines(chatDiff("--- x\n+++ x\n-gone", "deleted").rows)).toEqual([["del", "gone"]]);
	});

	it("shows a file its producer sent whole as written, even one that opens as a patch", () => {
		const { rows, numbered } = chatDiff("diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\n", "added", true);
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.newNo, row.text])).toEqual([
			["add", 1, "diff --git a/x b/x"],
			["add", 2, "@@ -1 +1 @@"],
			["add", 3, "-a"],
			["add", 4, "+b"],
		]);
	});

	it("keeps header-like lines inside a hunk with no range", () => {
		expect(lines(chatDiff("@@ first\n--- old\n+++ new\n@@ second\n-x\n+y").rows)).toEqual([
			["del", "-- old"],
			["add", "++ new"],
			["del", "x"],
			["add", "y"],
		]);
	});

	it("keeps a removed line that reads like a header after the real one", () => {
		// An old first line `-- note` arrives as `--- note` under the editor's header pair.
		expect(lines(chatDiff("--- src/a.sql\n+++ src/a.sql\n--- note\n+-- new note").rows)).toEqual([
			["del", "-- note"],
			["add", "-- new note"],
		]);
	});

	it("shows a Codex new file whole, even when its text looks like a patch", () => {
		const text = "--- notes\n+++ more\nSome prose about diffs:\n@@ here @@\nlast line\n";
		const { rows, numbered } = chatDiff(text, "added");
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.newNo, row.text])).toEqual([
			["add", 1, "--- notes"],
			["add", 2, "+++ more"],
			["add", 3, "Some prose about diffs:"],
			["add", 4, "@@ here @@"],
			["add", 5, "last line"],
		]);
	});

	it("shows a Codex new file whole when a hunk header only appears inside it", () => {
		const { rows, numbered } = chatDiff("Notes on the fix:\n@@ -1,2 +1,2 @@\n-old\n+new\n", "added");
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.newNo, row.text])).toEqual([
			["add", 1, "Notes on the fix:"],
			["add", 2, "@@ -1,2 +1,2 @@"],
			["add", 3, "-old"],
			["add", 4, "+new"],
		]);
	});

	it("keeps the blank lines of a capped patch, which are the file's own", () => {
		expect(lines(chatDiff("--- x\n+++ x\n-a\n-\n+b\n+").rows)).toEqual([
			["del", "a"],
			["del", ""],
			["add", "b"],
			["add", ""],
		]);
	});

	it("keeps a hunk's own line numbers", () => {
		const { rows, numbered } = chatDiff("--- a/x.ts\n+++ b/x.ts\n@@ -38,3 +38,4 @@\n a\n-b\n+c\n+d\n e");
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.oldNo, row.newNo])).toEqual([
			["context", 38, 38],
			["del", 39, null],
			["add", null, 39],
			["add", null, 40],
			["context", 40, 41],
		]);
	});

	it("leaves an edit without a hunk range unnumbered", () => {
		const { rows, numbered } = chatDiff(`--- ${root}/a.yaml\n+++ ${root}/a.yaml\n-replicas: 1\n+replicas: 3`);
		expect(numbered).toBe(false);
		expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.text, row.oldNo, row.newNo])).toEqual([
			["del", "replicas: 1", null, null],
			["add", "replicas: 3", null, null],
		]);
	});

	it("keeps every character of a new or deleted file sent whole, with no markers (Codex)", () => {
		const added = chatDiff("This is a note.\n- a bullet\n+ not a marker\n", "added");
		expect(added.numbered).toBe(true);
		expect(added.rows.filter((row) => row.kind === "add").map((row) => [row.newNo, row.text])).toEqual([
			[1, "This is a note."],
			[2, "- a bullet"],
			[3, "+ not a marker"],
		]);
		const deleted = chatDiff("gone\nfor good", "deleted");
		expect(deleted.rows.filter((row) => row.kind === "del").map((row) => [row.oldNo, row.text])).toEqual([[1, "gone"], [2, "for good"]]);
	});

	it("numbers a new file from 1", () => {
		const { rows, numbered } = chatDiff(`--- ${root}/a.sh\n+++ ${root}/a.sh\n+#!/bin/sh\n+echo hi`, "added");
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind === "add").map((row) => [row.newNo, row.text])).toEqual([
			[1, "#!/bin/sh"],
			[2, "echo hi"],
		]);
	});
});

describe("readFileLines", () => {
	it("takes Read's and cat -n's numbers", () => {
		expect(readFileLines("1\tone\n2\t\n     3\tthree\n", { numbered: true })?.lines).toEqual([
			{ no: 1, text: "one" },
			{ no: 2, text: "" },
			{ no: 3, text: "three" },
		]);
	});

	it("counts a plain copy from its first line", () => {
		expect(readFileLines("a\nb", { start: 10 })?.lines).toEqual([{ no: 10, text: "a" }, { no: 11, text: "b" }]);
	});

	it("keeps a plain copy's leading numbers as its text", () => {
		expect(readFileLines("1\talice\n2\tbob", { start: 1 })?.lines).toEqual([
			{ no: 1, text: "1\talice" },
			{ no: 2, text: "2\tbob" },
		]);
	});
});

describe("fileCardPath", () => {
	it("shows the path from the workspace root", () => {
		expect(fileCardPath(`${root}/src/lib/money.ts`, { cwd: root })).toBe("src/lib/money.ts");
		expect(fileCardPath(`${root}/src/lib/money.ts`, { summary: "Read src/lib/money.ts" })).toBe("src/lib/money.ts");
		expect(fileCardPath(`${root}/README.md`, { summary: "Read README.md (1 - 40)" })).toBe("README.md");
		expect(fileCardPath(`${root}/src/a.ts`)).toBe("src/a.ts");
		expect(fileCardPath("./src/a.ts")).toBe("src/a.ts");
		expect(fileCardPath("/Users/me/notes/a.md")).toBe("~/notes/a.md");
	});
});

describe("file cards in the timeline", () => {
	it("counts the gap after an insert-only hunk from its start", () => {
		// Hunks at -1, -10,0 and -20: lines 2 to 10 are unchanged before the insertion, and
		// lines 11 to 19 after it (not 18, as counted from line 1).
		const patch = "@@ -1 +1 @@\n-a\n+b\n@@ -10,0 +11,1 @@\n+inserted\n@@ -20 +21 @@\n-c\n+d";
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit src/y.ts",
					detail: { files: [{ path: `${root}/src/y.ts`, status: "modified", additions: 3, deletions: 2, patch }] },
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /y\.ts/ }));
		expect([...document.querySelectorAll("[data-chat-diff-gap]")].map((gap) => gap.textContent?.replace("⋯", "").trim())).toEqual(["9 unchanged lines", "9 unchanged lines"]);
	});

	it("names added and removed lines for a screen reader", () => {
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit src/z.ts",
					detail: { files: [{ path: `${root}/src/z.ts`, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }] },
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /z\.ts/ }));
		const rows = [...container.querySelectorAll("[data-tool-diff-row]")].map((row) => row.querySelector(".sr-only")?.textContent?.trim());
		expect(rows).toEqual(["Removed", "Added"]);
	});

	it("counts the unchanged lines before an insert-only hunk from after its start", () => {
		// `-10,0` means "after old line 10": lines 3 to 10 are unchanged, eight of them.
		const patch = "@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -10,0 +11,1 @@\n+inserted";
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit src/x.ts",
					detail: { files: [{ path: `${root}/src/x.ts`, status: "modified", additions: 2, deletions: 1, patch }] },
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /x\.ts/ }));
		expect(screen.getByText("8 unchanged lines")).toBeInTheDocument();
	});

	it("opens each file of a multi-file edit onto its own card", () => {
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit 2 files",
					detail: {
						files: [
							{ path: `${root}/src/a.ts`, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
							{ path: `${root}/src/b.ts`, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-c\n+d" },
						],
					},
				})}
			/>,
		);
		fireEvent.click(container.querySelector(".activity-row-toggle")!);
		fireEvent.click(screen.getByRole("button", { name: /b\.ts/ }));
		const card = container.querySelector("[data-chat-file-card=\"edit\"]");
		expect(card).toHaveTextContent("b.ts");
		expect([...card!.querySelectorAll("[data-tool-diff-row]")].map((row) => row.getAttribute("data-kind"))).toEqual(["del", "add"]);
	});

	it("shows a 2,000-line edit as the part the daemon stores, inside the card's scroll box", () => {
		// Codex's adapter keeps the first 16 KB of a patch and cuts it mid-line.
		const whole = ["@@ -0,0 +1,2000 @@", ...Array.from({ length: 2000 }, (_, index) => `+export const value${index} = ${index};`)].join("\n");
		const patch = whole.slice(0, 16 * 1024);
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Add src/values.ts",
					detail: { files: [{ path: `${root}/src/values.ts`, status: "added", additions: 2000, deletions: 0, patch, patchTruncated: true }] },
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /values\.ts/ }));
		const rows = container.querySelectorAll("[data-tool-diff-row]");
		// Only what was stored is drawn, the last line as far as it was kept.
		expect(rows.length).toBe(patch.split("\n").length - 1);
		expect(rows.length).toBeLessThan(600);
		expect(rows[0]).toHaveTextContent("export const value0 = 0;");
		expect(rows[rows.length - 1]!.getAttribute("data-kind")).toBe("add");
		// The header keeps the whole change's count, and the card says where the rest is.
		expect(container.querySelector("[data-chat-file-card]")).toHaveTextContent("+2000");
		expect(screen.getByText(/longer than Orchestrator stores/)).toBeInTheDocument();
		// A fixed-height box the reader scrolls inside, not 2,000 lines down the chat.
		expect(container.querySelector("[data-chat-file-card] .max-h-80.overflow-auto")).not.toBeNull();
	});

	it("opens an edit onto the file's diff, named by its workspace path", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit scratch/a.yaml",
					detail: {
						files: [{
							path: `${root}/scratch/a.yaml`,
							status: "modified",
							additions: 1,
							deletions: 1,
							patch: `--- ${root}/scratch/a.yaml\n+++ ${root}/scratch/a.yaml\n-replicas: 1\n+replicas: 3`,
						}],
					},
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /a\.yaml/ }));
		const card = document.querySelector('[data-chat-file-card="edit"]');
		expect(card).toHaveTextContent("scratch/a.yaml");
		expect(card?.querySelectorAll('[data-kind="del"]')).toHaveLength(1);
		expect(card?.querySelectorAll('[data-kind="add"]')).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Copy diff" })).toBeInTheDocument();
	});

	it("builds an edit from its old and new text, each text's own newline not a line", () => {
		const card = (oldText: string, newText: string) => {
			const view = render(
				<ActivityRow
					activity={activity({
						activityKind: "file_change",
						summary: "Edit a.txt",
						// The texts win over the patch made from them, which cannot say where each ended.
						detail: { files: [{ path: `${root}/a.txt`, status: "modified", additions: 1, deletions: 1, patch: "--- x\n+++ x\n-stale", oldText, newText }] },
					})}
				/>,
			);
			fireEvent.click(screen.getByRole("button", { name: /a\.txt/ }));
			const rows = [...document.querySelectorAll("[data-tool-diff-row]")].map((row) => [row.getAttribute("data-kind"), row.textContent?.replace(/^(Added|Removed) /, "").trim()]);
			view.unmount();
			return rows;
		};
		expect(card("foo\n", "bar\n")).toEqual([["del", "foo"], ["add", "bar"]]);
		expect(card("gone\n", "")).toEqual([["del", "gone"]]);
		expect(card("foo\n", "bar")).toEqual([["del", "foo"], ["add", "bar"]]);
		// A real blank line stays.
		expect(card("a\n\n", "a\n")).toEqual([["del", "a"], ["del", ""], ["add", "a"]]);
	});

	it("opens Claude Code's Read onto the file it returned", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "Read src/lib/money.ts",
					detail: {
						protocol: "acp",
						providerToolName: "Read",
						toolKind: "read",
						input: { file_path: `${root}/src/lib/money.ts` },
						output: "1\texport const one = 1;\n2\texport const two = 2;",
					},
				} as Partial<ConversationActivity>)}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /money\.ts/ }));
		const card = document.querySelector('[data-chat-file-card="read"]');
		expect(card).toHaveTextContent("src/lib/money.ts");
		expect(card).toHaveTextContent("export const two = 2;");
		expect(screen.queryByText("Arguments")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Copy file" })).toBeInTheDocument();
	});

	it.each([
		["ReadFile src/lib/money.ts", { absolute_path: `${root}/src/lib/money.ts` }],
		// Antigravity capitalizes the key and sends no location.
		[`File ${root}/src/lib/money.ts`, { Path: `${root}/src/lib/money.ts` }],
	])("opens another agent's read, known by its kind, onto the same file card (%s)", (summary, input) => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary,
					detail: { protocol: "acp", toolKind: "read", input, output: "export const one = 1;\nexport const two = 2;" },
				} as Partial<ConversationActivity>)}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { expanded: false }));
		const card = document.querySelector('[data-chat-file-card="read"]');
		expect(card).toHaveTextContent("src/lib/money.ts");
		expect(card).toHaveTextContent("export const two = 2;");
		expect(screen.queryByText("Arguments")).not.toBeInTheDocument();
	});

	it("draws the first 400 lines of a long read, and the rest on Show all", () => {
		const output = Array.from({ length: 2000 }, (_, index) => `${index + 1}\tconst line${index + 1} = ${index};`).join("\n");
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "Read src/big.ts",
					detail: { protocol: "acp", providerToolName: "Read", toolKind: "read", input: { file_path: `${root}/src/big.ts` }, output },
				} as Partial<ConversationActivity>)}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /big\.ts/ }));
		const card = document.querySelector('[data-chat-file-card="read"]')!;
		expect(card).toHaveTextContent("const line400 = 399;");
		expect(card).not.toHaveTextContent("const line401 = 400;");
		fireEvent.click(screen.getByRole("button", { name: "Show all 2,000 lines" }));
		expect(card).toHaveTextContent("const line2000 = 1999;");
		expect(screen.queryByRole("button", { name: /Show all/ })).not.toBeInTheDocument();
	});

	it("keeps the tool card for a cut read without content and for a read of several paths", () => {
		const open = (detail: Record<string, unknown>) => {
			const view = render(
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						summary: "ReadFile",
						detail: { protocol: "acp", toolKind: "read", input: { path: `${root}/a.ts` }, output: "one\ntwo", ...detail },
					} as Partial<ConversationActivity>)}
				/>,
			);
			fireEvent.click(screen.getByRole("button", { expanded: false }));
			const card = document.querySelector('[data-chat-file-card="read"]');
			view.unmount();
			return card;
		};
		expect(open({})).not.toBeNull();
		expect(open({ outputBytes: 900_000 })).toBeNull();
		expect(open({ output: "o\n…\no", outputBytes: 900_000, content: [{ type: "content", content: { type: "text", text: "one\ntwo" } }] })).toHaveTextContent("two");
		expect(open({ outputTruncated: true })).toBeNull();
		expect(open({ locations: [{ path: `${root}/a.ts` }, { path: `${root}/b.ts` }] })).toBeNull();
	});

	it("reads a tool read's path from Hermes's arguments", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "read_file",
					detail: { protocol: "acp", toolKind: "read", arguments: { file_path: `${root}/src/a.ts` }, output: "one\ntwo" },
				} as Partial<ConversationActivity>)}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { expanded: false }));
		expect(document.querySelector('[data-chat-file-card="read"]')).toHaveTextContent("src/a.ts");
	});

	it("takes off only a read's own notes and envelope, and its numbers only when it numbers lines", () => {
		const card = (detail: Record<string, unknown>) => {
			const view = render(
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						summary: "ReadFile",
						detail: { protocol: "acp", toolKind: "read", input: { path: `${root}/a.ts` }, ...detail },
					} as Partial<ConversationActivity>)}
				/>,
			);
			fireEvent.click(screen.getByRole("button", { expanded: false }));
			const text = document.querySelector('[data-chat-file-card="read"]')?.textContent;
			view.unmount();
			return text;
		};
		// Claude's Read: its reminder goes.
		const claude = card({ providerToolName: "Read", output: "1\tone\n<system-reminder>note</system-reminder>\n" });
		expect(claude).toContain("one");
		expect(claude).not.toContain("note");
		// A reminder on the file's own numbered lines is its text: only Claude's note after them goes.
		const own = card({ providerToolName: "Read", output: "1→<system-reminder>\n2→Keep me\n3→</system-reminder>\n4→<tail />\n\n<system-reminder>\nnote\n</system-reminder>\n" });
		expect(own).toContain("1<system-reminder>2Keep me3</system-reminder>4<tail />");
		expect(own).not.toContain("note");
		// OpenCode's envelope: numbered lines, a closing note after it, a </file> inside it.
		const enveloped = card({ output: "<file>\n00001| const end = \"</file>\";\n00002| done();\n</file>\n(End of file)" });
		expect(enveloped).toContain('const end = "</file>";');
		expect(enveloped).toContain("done();");
		expect(enveloped).not.toContain("End of file");
		// Any other read is the file as it is: a literal </file> and a TSV's numbers stay.
		const plain = card({ output: 'const end = "</file>";\nmore();' });
		expect(plain).toContain("more();");
		expect(card({ output: "1\talice\n2\tbob" })).toContain("1\talice");
	});

	it("gives a command's read a card only when its harness reported a clean exit", () => {
		const read = (exitCode?: number) => activity({
			activityKind: "command",
			summary: "cat",
			detail: { command: "cat missing.ts", output: "cat: missing.ts: No such file or directory", ...(exitCode === undefined ? {} : { exitCode }) },
		} as Partial<ConversationActivity>);
		const { unmount } = render(<ActivityRow activity={read()} />);
		fireEvent.click(screen.getByRole("button", { expanded: false }));
		expect(document.querySelector('[data-chat-file-card="read"]')).toBeNull();
		unmount();
		render(<ActivityRow activity={read(0)} />);
		fireEvent.click(screen.getByRole("button", { expanded: false }));
		expect(document.querySelector('[data-chat-file-card="read"]')).not.toBeNull();
	});

	it("keeps the Shell card for output that may be partial, a glob or a brace", () => {
		const card = (command: string, extra: Record<string, unknown> = {}) => {
			const view = render(<ActivityRow activity={activity({ summary: "cat", detail: { command, output: "one\n", exitCode: 0, ...extra } })} />);
			fireEvent.click(screen.getAllByRole("button")[0]!);
			const found = document.querySelector('[data-chat-file-card="read"]');
			view.unmount();
			return found;
		};
		expect(card("cat src/a.ts")).not.toBeNull();
		expect(card("cat src/a.ts", { outputMayBePartial: true })).toBeNull();
		// A page cut the output to its head and tail: the file comes from content, or the Shell card stays.
		expect(card("cat src/a.ts", { output: "o\n…\ne", outputBytes: 900_000, content: [{ type: "content", content: { type: "text", text: "one\n" } }] })).toHaveTextContent("one");
		expect(card("cat src/a.ts", { output: "o\n…\ne", outputBytes: 900_000 })).toBeNull();
		expect(card("cat src/*.ts")).toBeNull();
		expect(card("cat src/a.{ts,js}")).toBeNull();
	});

	it("takes nl's numbers only when it numbered every line", () => {
		const open = (command: string, output: string) => {
			const view = render(<ActivityRow activity={activity({ summary: "nl", detail: { command, output, exitCode: 0 } })} />);
			fireEvent.click(screen.getAllByRole("button")[0]!);
			const text = document.querySelector('[data-chat-file-card="read"]')?.textContent;
			view.unmount();
			return text;
		};
		// notes.txt is "alpha", a blank line, then "beta". A bare nl skips the blank line,
		// so its 2 is the file's line 3: the Shell card stays.
		expect(open("nl notes.txt", "     1\talpha\n       \n     2\tbeta\n")).toBeUndefined();
		// nl -ba numbers the blank line too, so its numbers are the file's.
		const numbered = "     1\talpha\n     2\t\n     3\tbeta\n";
		expect(open("nl -ba notes.txt", numbered)).toContain("1alpha2 3beta");
		expect(open("nl -b a notes.txt", numbered)).toContain("1alpha2 3beta");
		// A `\:\:` section delimiter restarts nl's numbering and drops that line: the Shell card stays.
		expect(open("nl -ba notes.txt", "     1\talpha\n\n     1\tbeta\n")).toBeUndefined();
	});

	it("shows a plain cat unnumbered, since its leading blank lines may have been trimmed", () => {
		// notes.txt is a blank line, then "alpha"; the harness trimmed the blank line.
		render(<ActivityRow activity={activity({ summary: "cat", detail: { command: "cat notes.txt", output: "alpha\nbeta\n", exitCode: 0 } })} />);
		fireEvent.click(screen.getAllByRole("button")[0]!);
		const card = document.querySelector('[data-chat-file-card="read"]');
		expect(card).toHaveTextContent("alpha");
		// No line numbers: "1alpha" would claim the file's first line.
		expect(card?.textContent).not.toMatch(/1alpha/);
	});

	it("keeps a literal system-reminder a command printed", () => {
		render(<ActivityRow activity={activity({ summary: "cat", detail: { command: "cat docs/example.md", output: "<system-reminder>example</system-reminder>\n", exitCode: 0 } })} />);
		fireEvent.click(screen.getAllByRole("button")[0]!);
		expect(document.querySelector('[data-chat-file-card="read"]')).toHaveTextContent("<system-reminder>example</system-reminder>");
	});

	it("leaves a range's lines unnumbered when the output came back short of the range", () => {
		const open = (command: string, output: string) => {
			const view = render(<ActivityRow activity={activity({ summary: "read", detail: { command, output, exitCode: 0 } })} />);
			fireEvent.click(screen.getAllByRole("button")[0]!);
			const text = document.querySelector('[data-chat-file-card="read"]')?.textContent;
			view.unmount();
			return text;
		};
		// docs/PLAN.md is "# Plan", a blank line, then this one. The harness trimmed the
		// blank line 2 off the front, so numbering this line 2 would be wrong.
		const trimmed = open("sed -n '2,3p' docs/PLAN.md", "Shipping rules for the demo shop.");
		expect(trimmed).toContain("Shipping rules for the demo shop.");
		expect(trimmed).not.toMatch(/\dShipping/);
		// A range that came back whole keeps its numbers.
		expect(open("sed -n '2,3p' docs/PLAN.md", "\nShipping rules for the demo shop.\n")).toMatch(/2\s*3Shipping rules/);
		expect(open("head -3 README.md", "# Demo\nA shop.\nShipping rules.\n")).toContain("1# Demo2A shop.3Shipping rules.");
		// Short of its count: unnumbered, not counted from 1.
		const short = open("head -n 3 README.md", "A shop.\nShipping rules.\n");
		expect(short).toContain("A shop.");
		expect(short).not.toMatch(/\dA shop/);
	});

	it("shows sed -n's lines numbered from where it started, and a piped read as a command", () => {
		const { unmount } = render(
			<ActivityRow
				activity={activity({
					summary: "sed",
					detail: { command: "/bin/zsh -lc \"sed -n '20,21p' src/app.ts\"", output: "const a = 1;\nconst b = 2;\n", exitCode: 0 },
				})}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: /app\.ts/ }));
		const card = document.querySelector('[data-chat-file-card="read"]');
		expect(card).toHaveTextContent("20const a = 1;21const b = 2;");
		unmount();

		render(
			<ActivityRow
				activity={activity({
					summary: "cat",
					detail: { command: "cat src/app.ts | head", output: "const a = 1;\n", exitCode: 0 },
				})}
			/>,
		);
		fireEvent.click(screen.getAllByRole("button")[0]!);
		expect(document.querySelector("[data-chat-file-card]")).toBeNull();
		// The command is one $ line with its own copy; the output sits in a Shell card.
		expect(document.querySelector("[data-command-line]")).toHaveTextContent("$ cat src/app.ts | head");
		expect(within(document.querySelector<HTMLElement>("[data-command-line]")!).getByRole("button", { name: "Copy command" })).toBeInTheDocument();
		expect(document.querySelector("[data-command-shell]")).toHaveTextContent("Shell");
		expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
	});

	it("shows an actual image card when expanding an image read, including literal # paths and outside-workspace desktop files", async () => {
		const imageContent = [{ type: "content", content: { type: "image", mimeType: "image/png", bytes: 42_318 } }] as unknown as ConversationActivity["detail"];
		const { container, unmount } = render(
			<ChatImageSourceProvider sessionId="shop-2" assetBaseUrl="http://daemon.test">
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						summary: "Read docs/logo#dark.png",
						detail: {
							toolKind: "read",
							providerToolName: "Read",
							input: { file_path: `${root}/docs/logo#dark.png` },
							content: imageContent as never,
						},
					})}
				/>
			</ChatImageSourceProvider>,
		);
		fireEvent.click(container.querySelector(".activity-row-toggle")!);
		const card = container.querySelector<HTMLElement>("[data-chat-image-read]");
		expect(card).not.toBeNull();
		expect(card).toHaveTextContent("logo#dark.png");
		expect(card).toHaveTextContent("41.3 KB");
		expect(new URL(card!.querySelector("img")!.getAttribute("src")!).searchParams.get("path")).toBe("docs/logo#dark.png");
		expect(container.querySelector("[data-tool-box]")).toBeNull();
		unmount();

		const inspect = vi.spyOn(window.ao!.localFile, "inspect").mockResolvedValue({
			kind: "media",
			path: "/tmp/shot.png",
			mediaKind: "image",
			mediaUrl: "ao-local-file://media/tok123456789012345/shot.png",
			size: 2048,
			mtimeMs: 1,
		});
		try {
			const outside = render(
				<ChatImageSourceProvider sessionId="shop-2" assetBaseUrl="http://daemon.test">
					<ActivityRow
						activity={activity({
							activityKind: "mcp_tool",
							summary: "Read /tmp/shot.png",
							detail: {
								toolKind: "read",
								providerToolName: "Read",
								input: { file_path: "/tmp/shot.png" },
								content: imageContent as never,
							},
						})}
					/>
				</ChatImageSourceProvider>,
			);
			fireEvent.click(outside.container.querySelector(".activity-row-toggle")!);
			await vi.waitFor(() => {
				expect(outside.container.querySelector("[data-chat-image-read] img")).toHaveAttribute(
					"src",
					"ao-local-file://media/tok123456789012345/shot.png",
				);
			});
			outside.unmount();
		} finally {
			inspect.mockRestore();
		}

		const failed = render(
			<ChatImageSourceProvider sessionId="shop-2" assetBaseUrl="http://daemon.test">
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						status: "failed",
						summary: "Read missing.png",
						detail: {
							toolKind: "read",
							providerToolName: "Read",
							input: { file_path: `${root}/missing.png` },
							error: "ENOENT: missing.png",
						},
					})}
				/>
			</ChatImageSourceProvider>,
		);
		fireEvent.click(failed.container.querySelector(".activity-row-toggle")!);
		expect(failed.container.querySelector("[data-chat-image-read]")).toBeNull();
		expect(failed.container).toHaveTextContent("ENOENT: missing.png");
		failed.unmount();

		const nonRead = render(
			<ChatImageSourceProvider sessionId="shop-2" assetBaseUrl="http://daemon.test">
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						summary: "Capture screenshot",
						detail: {
							providerToolName: "mcp__browser__screenshot",
							input: { path: `${root}/docs/shot.png` },
							content: imageContent as never,
						},
					})}
				/>
			</ChatImageSourceProvider>,
		);
		fireEvent.click(nonRead.container.querySelector(".activity-row-toggle")!);
		expect(nonRead.container.querySelector("[data-chat-image-read]")).toBeNull();
		expect(nonRead.container.querySelector("[data-tool-box]")).not.toBeNull();
		expect(nonRead.container).toHaveTextContent("Output");
	});
});
