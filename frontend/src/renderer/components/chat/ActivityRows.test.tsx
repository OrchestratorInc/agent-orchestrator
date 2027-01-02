import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render as rtlRender, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { ActivityRow, FileChangeList } from "./ChatTimelineItems";
import { ActivityRun } from "./ActivityRun";
import type { ConversationActivity, FileChangeFile } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";
import { aoBridge } from "../../lib/bridge";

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

describe("step rows and their threads", () => {
	it("hangs a row's opened details under its own icon, wherever the row puts it", () => {
		// A bordered row's icon sits after 11px of padding; a compact one at 7px.
		const bordered = render(<ActivityRow activity={activity({ activityKind: "system", summary: "Sync", detail: { reason: "Synced." } })} />);
		expect(bordered.container.querySelector<HTMLElement>("[data-chat-activity-id]")!.style.getPropertyValue("--step-icon-x")).toBe("18.5px");
		bordered.unmount();
		const compact = render(<ActivityRow activity={activity({ summary: "npm", detail: { command: "npm test", output: "ok", exitCode: 0 } })} />);
		expect(compact.container.querySelector<HTMLElement>("[data-chat-activity-id]")!.style.getPropertyValue("--step-icon-x")).toBe("7px");
	});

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
		const issueTool = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "list_issues", detail: { toolName: "list_issues", server: "linear", arguments: {} } } as Partial<ConversationActivity>)} />);
		expect(issueTool.container.querySelector(".icon-circle-dot")).not.toBeNull();
		issueTool.unmount();
		const other = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "ping", detail: { toolName: "ping", server: "custom", arguments: {} } } as Partial<ConversationActivity>)} />);
		expect(other.container.querySelector(".icon-wrench")).not.toBeNull();
		other.unmount();
		const question = render(<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "Where?", detail: { protocol: "acp", toolKind: "other", input: { questions: [{ question: "Where?" }] } } } as Partial<ConversationActivity>)} />);
		expect(question.container.querySelector(".icon-tool-question")).not.toBeNull();
	});

	it("names one read file in a chip with its icon, and leaves other targets plain", () => {
		const { unmount } = render(
			<ActivityRow activity={activity({ summary: "cat", detail: { command: "cat -n src/app.ts", output: "     1\ta", exitCode: 0 } })} />,
		);
		const chip = document.querySelector("[data-step-file-chip]");
		expect(chip).toHaveTextContent("app.ts");
		expect(chip?.querySelector("[data-file-icon]")).not.toBeNull();
		unmount();

		render(<ActivityRow activity={activity({ summary: "rg", detail: { command: "rg TODO src", output: "", exitCode: 1 } })} />);
		expect(document.querySelector("[data-step-file-chip]")).toBeNull();
		expect(document.querySelector('[data-step-chip="target"]')).toHaveTextContent("TODO");
	});

	it("renders clean human labels and compact chips for chained commands and operator-heavy web searches", () => {
		const chained = `git grep -n 'always()' .github/workflows/ && echo "---" && git status -s && git fetch origin main`;
		const cmd = render(<ActivityRow activity={activity({ summary: chained, detail: { command: chained, exitCode: 0 } })} />);
		const cmdToggle = cmd.container.querySelector(".activity-row-toggle")!;
		expect(cmdToggle).toHaveTextContent("Fetched updates");
		expect(cmdToggle.textContent).not.toContain("&&");
		fireEvent.click(cmdToggle);
		expect(cmd.container.querySelector("[data-command-line]")).toHaveTextContent(chained);
		cmd.unmount();

		// A chained shell summary with no detail.command stays expandable onto the full command.
		const bareChained = render(<ActivityRow activity={activity({ summary: chained, detail: {} })} />);
		const bareToggle = bareChained.container.querySelector(".activity-row-toggle")!;
		expect(bareToggle).toHaveTextContent("Fetched updates");
		expect(bareToggle).not.toBeDisabled();
		fireEvent.click(bareToggle);
		expect(bareChained.container.querySelector("[data-command-line]")).toHaveTextContent(chained);
		bareChained.unmount();

		const rawQuery = 'site:docs.github.com "if: ${{ !cancelled() }}" OR "always()"';
		const search = render(<ActivityRow activity={activity({ summary: `Searched the web for ${rawQuery}` })} />);
		const searchToggle = search.container.querySelector(".activity-row-toggle")!;
		expect(searchToggle.querySelector('[data-step-chip="site"]')).toHaveTextContent("docs.github.com");
		expect(searchToggle.querySelector('[data-step-chip="query"]')).toHaveTextContent("if: ${{ !cancelled() }}, always()");
		expect(searchToggle.textContent).not.toContain("site:");
		expect(searchToggle.textContent).not.toContain(" OR ");
		fireEvent.click(searchToggle);
		expect(search.container.textContent).toContain(rawQuery);
		search.unmount();

		// A rawCommand-only row stays expandable onto the unwrapped command.
		const rawOnly = render(<ActivityRow activity={activity({ summary: "npm", detail: { rawCommand: "bash -lc 'npm test'" } })} />);
		const rawToggle = rawOnly.container.querySelector(".activity-row-toggle")!;
		expect(rawToggle).not.toBeDisabled();
		fireEvent.click(rawToggle);
		expect(rawOnly.container.querySelector("[data-command-line]")).toHaveTextContent("$ npm test");
		rawOnly.unmount();

		// Non-command auto-review prose is kept intact rather than parsed as a shell command.
		const netReview = render(
			<ActivityRow
				activity={activity({
					activityKind: "auto_review",
					summary: "Auto-approved network access to api.production.example.com (low risk)",
					detail: { status: "approved", host: "api.production.example.com", riskLevel: "low" },
				})}
			/>,
		);
		expect(netReview.container.querySelector('[data-step-chip="target"]')).toHaveTextContent(
			"Auto-approved network access to api.production.example.com (low risk)",
		);
	});

	it("hangs a run's steps on one thread and keeps it while an opened step draws its own line inside it", () => {
		const { container } = render(
			<ActivityRun
				activities={[
					activity({ id: "a", sequence: 1, summary: "rg", detail: { command: "rg TODO src", output: "src/a.ts:1: TODO", exitCode: 0 } }),
					activity({ id: "b", sequence: 2, summary: "npm", detail: { command: "npm test", output: "ok", exitCode: 0 } }),
				]}
			/>,
		);
		fireEvent.click(container.querySelector(".activity-run-toggle")!);
		expect(container.querySelectorAll("[data-activity-rail]")).toHaveLength(1);
		fireEvent.click(container.querySelector('.activity-row-toggle[aria-expanded="false"]')!);
		const rails = container.querySelectorAll("[data-activity-rail]");
		expect(rails).toHaveLength(2);
		expect(rails[0]).toHaveClass("activity-thread");
		expect(rails[1]).toHaveClass("activity-step-line");
		expect(rails[0]!.contains(rails[1]!)).toBe(true);
		const line = container.querySelector("[data-command-line]");
		expect(line).not.toBeNull();
		expect(line?.closest(".activity-step-line")).toBe(rails[1]);
		expect(container.querySelectorAll("[data-step-open]")).toHaveLength(1);
	});

	it("keeps an opened step's $ command to one line, cut at its end, with a copy button", async () => {
		const command = "while true; do\n  curl -s http://localhost:3000/health || break\n  sleep 1\ndone && echo done-with-a-long-tail-of-arguments --verbose --retries 5";
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const { container } = render(
			<ActivityRow activity={activity({ summary: "Ran a health loop", detail: { command, output: "ok", exitCode: 0 } })} />,
		);
		fireEvent.click(container.querySelector(".activity-row-toggle")!);
		const line = container.querySelector("[data-command-line]")!;
		// One line, cut with an ellipsis rather than wrapped to the whole command.
		const pre = line.querySelector("pre")!;
		expect(pre).toHaveClass("truncate");
		expect(pre.className).not.toMatch(/whitespace-pre-wrap|break-words/);
		// The copy button sits on the line and takes the whole command.
		const copy = within(line as HTMLElement).getByRole("button", { name: "Copy command" });
		fireEvent.click(copy);
		await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
		writeText.mockRestore();
	});

	it("draws a rail under a step opened on its own", () => {
		const { container } = render(
			<ActivityRow activity={activity({ summary: "npm", detail: { command: "npm test", output: "ok", exitCode: 0 } })} />,
		);
		expect(container.querySelector("[data-activity-rail]")).toBeNull();
		fireEvent.click(container.querySelector(".activity-row-toggle")!);
		// Collapsed row shows the human label; opening reveals the $ command line and Shell card.
		expect(container.querySelector("[data-activity-rail] [data-command-shell]")).not.toBeNull();
		expect(container.querySelector("[data-command-line]")).toHaveTextContent("$ npm test");
		// The row starts that line under its icon (styles.css), marked rather than found by `:has()`.
		expect(container.querySelector(".activity-row-toggle")).toHaveAttribute("data-step-open");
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

	it("opens a failed edit without a patch onto the provider's error", () => {
		const output = "Replacement failed: the old text was not found in title.js.";
		const { container } = render(
			<ActivityRow activity={activity({
				activityKind: "file_change",
				status: "failed",
				summary: "Edit title.js",
				detail: { output },
			})} />,
		);
		const row = container.querySelector(".activity-row-toggle")!;
		expect(row).toHaveAttribute("aria-expanded", "false");
		fireEvent.click(row);
		expect(container.querySelector("pre")).toHaveTextContent(output);
	});

	it("hangs an edit's list of files on its own rail inside a run", () => {
		const { container } = render(
			<ActivityRun
				activities={[
					activity({ id: "a", sequence: 1, summary: "npm", detail: { command: "npm test", output: "ok", exitCode: 0 } }),
					activity({
						id: "b",
						sequence: 2,
						activityKind: "file_change",
						summary: "Edit demo/math.js",
						detail: {
							files: [
								{ path: "demo/math.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
								{ path: "demo/math.test.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-c\n+d" },
							],
						},
					}),
				]}
			/>,
		);
		fireEvent.click(container.querySelector(".activity-run-toggle")!);
		const edit = [...container.querySelectorAll(".activity-row-toggle")].find((row) => /Edit/.test(row.textContent ?? ""))!;
		fireEvent.click(edit);
		const rails = container.querySelectorAll("[data-activity-rail]");
		expect(rails).toHaveLength(2);
		expect(rails[1]!.querySelectorAll("li")).toHaveLength(2);
	});

	it("starts a nested edit's diff where its file row's text starts", () => {
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edit demo/math.js",
					detail: {
						files: [
							{ path: "demo/math.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
							{ path: "demo/math.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -5 +5 @@\n-c\n+d" },
						],
					},
				})}
			/>,
		);
		fireEvent.click(container.querySelector(".activity-row-toggle")!);
		fireEvent.click(container.querySelectorAll("li button")[0]!);
		expect(container.querySelectorAll("li button")[0]).toHaveClass("activity-file-inset");
		// Its patch sits under the row's text too.
		const patch = container.querySelector("[data-tool-diff-row]")!;
		expect(patch.closest(".activity-file-inset:not(button)")).not.toBeNull();
	});

	it("branches straight into a middle step and curves only into the last", () => {
		const { container } = render(
			<ActivityRun
				activities={[
					activity({ id: "a", sequence: 1, summary: "rg", detail: { command: "rg TODO src", output: "x", exitCode: 0 } }),
					activity({ id: "b", sequence: 2, summary: "npm", detail: { command: "npm test", output: "ok", exitCode: 0 } }),
					activity({ id: "c", sequence: 3, summary: "ls", detail: { command: "ls -la", output: "y", exitCode: 0 } }),
				]}
			/>,
		);
		fireEvent.click(container.querySelector(".activity-run-toggle")!);
		const steps = [...container.querySelector(".activity-thread")!.children];
		// jsdom does not lay out pseudo-elements; the rule keys on being the last child.
		expect(steps).toHaveLength(3);
		expect(steps.at(-1)!.matches(":last-child")).toBe(true);
		expect(steps.slice(0, -1).every((step) => !step.matches(":last-child"))).toBe(true);
	});

	it("threads an edit's files only when it is one call, and keeps a step's own details when it carries files", () => {
		const files: FileChangeFile[] = [
			{ path: "demo/math.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
			{ path: "demo/math.test.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-c\n+d" },
		];
		const edit = (id: string) => activity({ id, activityKind: "file_change", summary: "Edit demo/math.js", detail: { files } });
		// Folded repeats: each call's list stays in its own body, on the plain step line.
		const folded = render(<ActivityRow activity={edit("b")} repeats={[edit("a")]} />);
		fireEvent.click(folded.container.querySelector(".activity-row-toggle")!);
		expect(folded.container.querySelector("[data-thread-parent]")).toBeNull();
		expect(folded.container.querySelector(".activity-thread")).toBeNull();
		expect(folded.container.querySelector(".activity-step-line")).not.toBeNull();
		expect(folded.container.querySelectorAll("li")).toHaveLength(4);
		folded.unmount();

		// A step that is not an edit keeps its reason beside the files it names.
		const other = render(
			<ActivityRow activity={activity({ activityKind: "system", summary: "Sync", detail: { reason: "Synced the demo files.", files } })} />,
		);
		fireEvent.click(other.container.querySelector(".activity-row-toggle")!);
		expect(other.container).toHaveTextContent("Synced the demo files.");
		expect(other.container.querySelector(".activity-thread")).toBeNull();
	});

	it("lights run, subgroup, file-edit, and auto-review text alongside the caret without color transitions", () => {
		const run = render(
			<ActivityRun
				activities={[
					activity({ id: "a1", sequence: 1, activityKind: "mcp_tool", status: "completed", summary: "first" }),
					activity({ id: "a2", sequence: 2, activityKind: "mcp_tool", status: "failed", summary: "second" }),
					activity({ id: "a3", sequence: 3, activityKind: "command", status: "completed", summary: "node", detail: { command: "node -v", exitCode: 0 } }),
					activity({ id: "a4", sequence: 4, activityKind: "command", status: "completed", summary: "uname", detail: { command: "uname -a", exitCode: 0 } }),
				]}
			/>,
		);
		const runButton = run.container.querySelector("button.activity-run-toggle")!;
		expect(runButton.querySelector(".activity-row-icon")).not.toBeNull();
		expect(runButton.querySelector(".activity-summary-label")).not.toBeNull();
		expect(runButton.querySelector(".activity-row-target")?.textContent).toBe("1 failed");
		const runChevron = runButton.querySelector("svg.icon-chevron-right");
		expect(runChevron?.getAttribute("class")).toContain("group-hover/run:text-muted-foreground");
		expect(runChevron?.getAttribute("class")).toContain("group-hover/cmdrow:text-muted-foreground");
		expect(runChevron?.getAttribute("class")).not.toContain("transition-colors");
		expect(runChevron?.getAttribute("class")).not.toContain("transition-all");

		fireEvent.click(runButton);
		const subButton = run.container.querySelector("button.activity-subgroup-toggle")!;
		const subChevron = subButton.querySelector("svg.icon-chevron-right");
		expect(subButton.querySelector(".activity-row-icon")).not.toBeNull();
		expect(subButton.querySelector(".activity-summary-label")).not.toBeNull();
		expect(subChevron?.getAttribute("class")).toContain("text-passive");
		expect(subChevron?.getAttribute("class")).toContain("group-hover/run:text-muted-foreground");
		run.unmount();

		const edit = render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edited src/app.ts",
					detail: { files: [{ path: "src/app.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }] },
				})}
			/>,
		);
		const editButton = edit.container.querySelector("button.activity-row-toggle")!;
		expect(editButton.querySelector(".activity-row-icon")).not.toBeNull();
		expect(editButton.querySelector(".activity-row-label")?.textContent).toBe("Edited");
		expect(editButton.querySelector(".activity-row-target")?.textContent).toBe("app.ts");
		edit.unmount();

		const fileList = render(
			<FileChangeList files={[{ path: "src/app.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" }]} />,
		);
		const fileButton = fileList.container.querySelector("button.activity-row-toggle")!;
		expect(fileButton.className).toContain("group/run");
		expect(fileButton.querySelector(".activity-row-label")?.textContent).toBe("Edited");
		expect(fileButton.querySelector(".activity-row-target")?.textContent).toBe("app.ts");
		expect(fileButton.querySelector("svg.icon-chevron-right")?.getAttribute("class")).toContain("group-hover/run:text-muted-foreground");
		fileList.unmount();

		const autoReview = render(
			<ActivityRow
				activity={activity({
					activityKind: "auto_review",
					summary: "git status",
					detail: { decision: "approve", riskLevel: "low", command: "git status" },
				})}
			/>,
		);
		const reviewButton = autoReview.container.querySelector("button.activity-row-toggle")!;
		expect(reviewButton.querySelector(".activity-row-icon")).not.toBeNull();
		const reviewTargets = [...reviewButton.querySelectorAll(".activity-row-target")].map((node) => node.textContent);
		expect(reviewTargets).toEqual(["git status", "low risk"]);
		expect(reviewButton.querySelector("svg.icon-chevron-right")?.getAttribute("class")).toContain("group-hover/run:text-muted-foreground");
		autoReview.unmount();

		const longAutoReview = render(
			<ActivityRow
				activity={activity({
					activityKind: "auto_review",
					summary: "rg 'ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow' frontend",
					detail: { decision: "approve", command: "rg 'ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow' frontend" },
				})}
			/>,
		);
		expect(longAutoReview.container.querySelector("[data-step-chip='target']")?.textContent).toBe("Searched for ActivityRow +3");
		longAutoReview.unmount();

		const styles = readFileSync(resolve(import.meta.dirname, "../../styles.css"), "utf8");
		expect(styles).toMatch(/\.activity-summary-label,\s*\.activity-row-label,\s*\.activity-row-target,\s*\.activity-row-icon\s*\{\s*transition:\s*none;/);
		expect(styles).toContain(".activity-summary-button:hover .activity-summary-label");
		expect(styles).toContain(".activity-summary-button:hover :is(.activity-row-target, .activity-row-icon)");
		expect(styles).toContain(".group\\/cmdrow:hover :is(.activity-summary-label, .activity-row-label, .activity-row-target, .activity-row-icon)");
	});

	it("keeps a row's file chip neutral: it opens nothing, so it takes no file tint", () => {
		const { container } = render(
			<ActivityRow activity={activity({ summary: "cat", detail: { command: "cat -n src/app.ts", output: "     1\ta", exitCode: 0 } })} />,
		);
		const chip = container.querySelector("[data-step-file-chip]")!;
		expect(chip.className).not.toMatch(/chat-file/);
	});

	it("chips both names of a renamed file", () => {
		const { container } = render(
			<ActivityRow
				activity={activity({ activityKind: "file_change", summary: "Rename", detail: { files: [{ path: "/w/src/new.ts", oldPath: "/w/src/old.ts", status: "renamed", additions: 0, deletions: 0 }] } } as Partial<ConversationActivity>)}
			/>,
		);
		const chips = [...container.querySelectorAll("[data-step-file-chip]")].map((chip) => chip.textContent);
		expect(chips).toEqual(["old.ts", "new.ts"]);
	});

	it("chips the files an auto-approval allowed", async () => {
		const { container, getByRole } = render(
			<ActivityRow activity={activity({ activityKind: "auto_review", summary: "Edit files", detail: { status: "approved", files: ["/w/src/a.ts", "/w/docs/"] } } as Partial<ConversationActivity>)} />,
		);
		getByRole("button", { name: /Auto-approved/ }).click();
		await new Promise((resolve) => setTimeout(resolve, 50));
		const chips = [...container.querySelectorAll("[data-step-file-chip]")].map((chip) => `${chip.getAttribute("data-step-file-chip")}:${chip.textContent}`);
		expect(chips).toEqual(["file:/w/src/a.ts", "dir:/w/docs/"]);
		// A chip cut short still shows its whole path, in a tooltip.
		for (const chip of container.querySelectorAll("[data-step-file-chip]")) {
			expect(chip.getAttribute("data-slot")).toBe("tooltip-trigger");
		}
	});

	it("chips every file and folder a step names", () => {
		const chips = (command: string) => {
			const view = render(<ActivityRow activity={activity({ summary: "run", detail: { command, output: "", exitCode: 0 } })} />);
			const found = [...document.querySelectorAll("[data-step-file-chip]")].map((chip) => `${chip.getAttribute("data-step-file-chip")}:${chip.textContent}`);
			view.unmount();
			return found;
		};
		expect(chips("cat src/a.ts src/b.ts")).toEqual(["file:a.ts", "file:b.ts"]);
		expect(chips("ls src/components")).toEqual(["dir:src/components"]);
		expect(chips("echo done > notes.md")).toEqual(["file:notes.md"]);
		expect(chips("git status")).toEqual([]);
		// A listed file is a file; a glob or a name with no folder or extension stays text.
		expect(chips("ls package.json")).toEqual(["file:package.json"]);
		expect(chips("ls src/*.ts")).toEqual([]);
		// A listing names one folder, ", " and all.
		expect(chips("ls 'notes, old'")).toEqual(["dir:notes, old"]);
	});

	it("shows two edited files of one name with their folders", () => {
		const { container } = render(
			<FileChangeList
				files={[
					{ path: "src/a/index.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" },
					{ path: "src/b/index.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" },
					{ path: "src/c/app.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" },
				]}
			/>,
		);
		const chips = [...container.querySelectorAll("[data-step-file-chip]")].map((chip) => chip.textContent);
		expect(chips).toEqual(["a/index.ts", "b/index.ts", "app.ts"]);
	});

	it("renders web search query and source URLs from rawOutput.action when content is absent", () => {
		const output = JSON.stringify({
			action: {
				type: "search",
				query: "Go slices",
				sources: [{ url: "https://go.dev/blog/slices-intro" }, { url: "https://pkg.go.dev/slices" }],
			},
		});
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "Web search:",
					detail: {
						providerToolName: "WebSearch",
						toolKind: "fetch",
						input: { backend: true, variant: "WebSearch" },
						output,
					},
				})}
			/>,
		);
		const toggle = container.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
		expect(toggle).not.toBeNull();
		expect(toggle!.textContent).toContain("Go slices");
		fireEvent.click(toggle!);
		expect(container.textContent).toContain("https://go.dev/blog/slices-intro");
		expect(container.textContent).toContain("https://pkg.go.dev/slices");
	});

	it("does not render raw fetch output or repeat sources already represented by a result", () => {
		const output = JSON.stringify({
			action: {
				type: "search",
				query: "Go slices",
				sources: [{ url: "https://go.dev/blog/slices-intro" }],
			},
		});
		const { container, unmount } = render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "Web search:",
					detail: {
						providerToolName: "WebSearch",
						toolKind: "fetch",
						input: { query: "Go slices" },
						output,
						result: { answer: "Found the documentation." },
					},
				})}
			/>,
		);
		const toggle = container.querySelector("button[aria-expanded]") as HTMLButtonElement | null;
		expect(toggle).not.toBeNull();
		fireEvent.click(toggle!);
		expect(container.textContent).toContain("Result");
		expect(container.textContent).not.toContain("https://go.dev/blog/slices-intro");
		expect(container.textContent).not.toContain('"action"');
		unmount();

		const plainOutput = render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					summary: "Web search:",
					detail: {
						providerToolName: "WebSearch",
						toolKind: "fetch",
						input: { query: "Go slices" },
						output: "plain text that should not be shown",
					},
				})}
			/>,
		);
		fireEvent.click(plainOutput.container.querySelector("button[aria-expanded]")!);
		expect(plainOutput.container.textContent).not.toContain("plain text that should not be shown");
		expect(plainOutput.container.textContent).not.toContain("Output");
	});
});
