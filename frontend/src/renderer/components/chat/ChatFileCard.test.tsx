import { fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ReactElement } from "react";
import { ActivityRow } from "./ChatTimelineItems";
import { chatDiff, fileCardPath, readFileLines } from "./ChatFileCard";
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

	it("numbers a new file from 1 and drops its trailing newline", () => {
		const { rows, numbered } = chatDiff(`--- ${root}/a.sh\n+++ ${root}/a.sh\n+#!/bin/sh\n+echo hi\n+`, "added");
		expect(numbered).toBe(true);
		expect(rows.filter((row) => row.kind === "add").map((row) => [row.newNo, row.text])).toEqual([
			[1, "#!/bin/sh"],
			[2, "echo hi"],
		]);
	});
});

describe("readFileLines", () => {
	it("takes Read's and cat -n's numbers and drops a reminder", () => {
		expect(readFileLines("1\tone\n2\t\n     3\tthree\n<system-reminder>x</system-reminder>\n", { numbered: true })?.lines).toEqual([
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

	it("opens another agent's read, known by its kind, onto the same file card", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "ReadFile src/lib/money.ts",
					detail: { protocol: "acp", toolKind: "read", input: { absolute_path: `${root}/src/lib/money.ts` }, output: "export const one = 1;\nexport const two = 2;" },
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

	it("keeps the tool card for a cut read and for a read of several paths", () => {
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
		expect(open({ outputTruncated: true })).toBeNull();
		expect(open({ locations: [{ path: `${root}/a.ts` }, { path: `${root}/b.ts` }] })).toBeNull();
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
		// The command is one $ line; the output sits in a Shell card.
		expect(document.querySelector("[data-command-line]")).toHaveTextContent("$ cat src/app.ts | head");
		expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
		expect(document.querySelector("[data-command-shell]")).toHaveTextContent("Shell");
		expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
	});

});
