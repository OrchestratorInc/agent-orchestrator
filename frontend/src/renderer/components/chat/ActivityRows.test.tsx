import { fireEvent, render as rtlRender } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ReactElement } from "react";
import { ActivityRow } from "./ChatTimelineItems";
import { ActivityRun } from "./ActivityRun";
import type { ConversationActivity } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";

/** Rows carry copy buttons, whose tooltips need the app's provider. */
function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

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

describe("step rows", () => {
	it("opens a folded row when an earlier call in it has output, even if the last has none", () => {
		const first = activity({ id: "a1", summary: "npm test", detail: { command: "npm test", output: "2 passed", exitCode: 0 } });
		const last = activity({ id: "a2", sequence: 2, summary: "npm test", detail: { command: "npm test", exitCode: 0 } });
		const { container } = render(<ActivityRow activity={last} repeats={[first]} />);
		const row = container.querySelector("button[aria-expanded]");
		expect(row).not.toBeNull();
		expect(row).not.toBeDisabled();
	});

	it("opens a command known only from its backticked title onto the whole command", () => {
		const command = "npm run build -- --filter=@ao/frontend --filter=@ao/shared --verbose --no-cache";
		const { container } = render(<ActivityRow activity={activity({ summary: `\`${command}\``, detail: {} })} />);
		const row = container.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
		expect(row).not.toBeNull();
		expect(row).not.toBeDisabled();
		fireEvent.click(row!);
		expect(row).toHaveAttribute("aria-expanded", "true");
		expect(container.textContent).toContain(command);
	});

	// #9636: a loop's `$s` is not a session the row can name.
	it("titles a looped session lookup by its description or verb, never by the unexpanded variable", () => {
		const loop = "for s in 13 14 15; do ao session get agent-orchestrator-$s --json; done";
		const toggle = (detail: ConversationActivity["detail"]) => {
			const { container, unmount } = render(<ActivityRow activity={activity({ summary: `\`${String(detail?.command)}\``, detail })} />);
			const element = container.querySelector(".activity-row-toggle");
			const shown = { text: element?.textContent ?? "", html: element?.innerHTML ?? "" };
			unmount();
			return shown;
		};
		const described = toggle({ command: loop, input: { command: loop, description: "Check sessions 13 to 15" } });
		expect(described.text).toContain("Check sessions 13 to 15");
		expect(described.html).not.toContain("$s");
		const bare = toggle({ command: loop });
		expect(bare.text).toContain("Checked session");
		expect(bare.html).not.toContain("$s");
		// A session named literally is still shown.
		expect(toggle({ command: "ao session get agent-orchestrator-13" }).text).toMatch(/Checked session\s*agent-orchestrator-13/);
	});

	it("marks another agent's tool by its kind, and keeps the question mark for questions", () => {
		const edit = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "Edit a.ts", detail: { protocol: "acp", toolKind: "edit", input: {} } } as Partial<ConversationActivity>)} />);
		expect(edit.container.querySelector(".icon-file-pen")).not.toBeNull();
		edit.unmount();
		const other = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "list_issues", detail: { toolName: "list_issues", server: "linear", arguments: {} } } as Partial<ConversationActivity>)} />);
		expect(other.container.querySelector(".icon-wrench")).not.toBeNull();
		other.unmount();
		const question = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "Where?", detail: { protocol: "acp", toolKind: "other", input: { questions: [{ question: "Where?" }] } } } as Partial<ConversationActivity>)} />);
		expect(question.container.querySelector(".icon-tool-question")).not.toBeNull();
	});

	it("marks a run with the kind of step it holds most of", () => {
		const { container, unmount } = render(
			<ActivityRun
				activities={[
					activity({ id: "a", sequence: 1, summary: "node", detail: { command: "node --version", output: "v22", exitCode: 0 } }),
					activity({ id: "b", sequence: 2, summary: "uname", detail: { command: "uname -a", output: "Darwin", exitCode: 0 } }),
					activity({ id: "c", sequence: 3, summary: "cat", detail: { command: "cat a.ts", output: "x", exitCode: 0 } }),
				]}
			/>,
		);
		expect(container.querySelector("[data-run-kind]")).toHaveAttribute("data-run-kind", "execute");
		unmount();

		const reads = render(
			<ActivityRun
				activities={[
					activity({ id: "d", sequence: 4, summary: "cat", detail: { command: "cat a.ts", output: "x", exitCode: 0 } }),
					activity({ id: "e", sequence: 5, summary: "cat", detail: { command: "cat b.ts", output: "y", exitCode: 0 } }),
				]}
			/>,
		);
		expect(reads.container.querySelector("[data-run-kind]")).toHaveAttribute("data-run-kind", "read");
	});

});
