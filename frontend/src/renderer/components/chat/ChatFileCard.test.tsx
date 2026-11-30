import { fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ReactElement } from "react";
import { ActivityRow } from "./ChatTimelineItems";
import { fileCardPath, readFileLines } from "./ChatFileCard";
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

describe("readFileLines", () => {
	it("takes Read's and cat -n's numbers and drops a reminder", () => {
		expect(readFileLines("1\tone\n2\t\n     3\tthree\n<system-reminder>x</system-reminder>\n")?.lines).toEqual([
			{ no: 1, text: "one" },
			{ no: 2, text: "" },
			{ no: 3, text: "three" },
		]);
	});

	it("counts a plain copy from its first line", () => {
		expect(readFileLines("a\nb", 10)?.lines).toEqual([{ no: 10, text: "a" }, { no: 11, text: "b" }]);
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
