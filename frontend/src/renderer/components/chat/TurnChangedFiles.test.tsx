import { fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isMacPlatform } from "../../lib/platform";
import { ActivityRow, TurnChangedFiles, TurnResults } from "./ChatTimelineItems";
import { ChatImageSourceProvider } from "./chat-image-source";
import { ActivityRun } from "./ActivityRun";
import type { ConversationActivity, TurnDiff } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

function expectCardPath(path: string) {
	expect(screen.getAllByRole("listitem").some((row) => row.textContent?.includes(path))).toBe(true);
}

// These cover the two signal rules this surface exists to keep: a changed-file
// list never claims to be complete when it was cut, and command output only adds
// a warning when AO actually stopped storing it.

function diff(overrides: Partial<TurnDiff> = {}): TurnDiff {
	return {
		files: [
			{ path: "src/a.ts", additions: 12, deletions: 3, status: "modified" },
			{ path: "src/new.ts", additions: 40, deletions: 0, status: "added" },
		],
		...overrides,
	};
}

function commandActivity(
	detail: ConversationActivity["detail"],
	status: ConversationActivity["status"] = "completed",
): ConversationActivity {
	return {
		kind: "activity",
		id: "act-1",
		sequence: 1,
		revision: 1,
		activityKind: "command",
		status,
		summary: "go test ./...",
		detail,
		createdAt: new Date().toISOString(),
	};
}

describe("TurnChangedFiles", () => {
	it("shows the bordered summary with files visible", () => {
		render(<TurnChangedFiles diff={diff()} />);
		expect(screen.getByText("2 Files Changed")).toBeInTheDocument();
		expectCardPath("src/a.ts");
		expectCardPath("src/new.ts");
		expect(screen.getByText("+12")).toBeInTheDocument();
		expect(screen.getByText("+40")).toBeInTheDocument();
		expect(screen.getByText("−3")).toBeInTheDocument();
	});

	it.each([true, false])("shows distinct repository paths for changed, created, and renamed files (openable: %s)", async (openable) => {
		const onOpenFile = vi.fn();
		render(<TurnChangedFiles diff={{ files: [
			{ path: "alpha/workspace-test.txt", additions: 1, deletions: 1, status: "modified" },
			{ path: "beta/workspace-test.txt", additions: 1, deletions: 0, status: "added" },
			{ path: "alpha/new-name.txt", oldPath: "alpha/old-name.txt", additions: 0, deletions: 0, status: "renamed" },
		] }} onOpenFile={openable ? onOpenFile : undefined} />);
		for (const path of ["alpha/workspace-test.txt", "beta/workspace-test.txt", "alpha/new-name.txt"]) {
			expectCardPath(path);
			if (openable) {
				await userEvent.click(screen.getByRole("button", { name: `Open ${path} in Files` }));
				expect(onOpenFile).toHaveBeenLastCalledWith(path);
			}
		}
	});

	it.each([true, false])("keeps the repository and filename visible around long directories (openable: %s)", async (openable) => {
		const path = "packages/product-ui/src/components/forms/Button.tsx";
		render(<TurnChangedFiles diff={{ files: [{ path, additions: 1, deletions: 0, status: "added" }] }} onOpenFile={openable ? vi.fn() : undefined} />);
		const row = within(screen.getByRole("listitem"));
		expectCardPath(path);
		expect(row.getByText("packages/")).toHaveClass("shrink-0");
		expect(row.getByText("product-ui/src/components/forms/")).toHaveClass("shrink-[100]", "truncate");
		expect(row.getByText("Button.tsx")).toHaveClass("flex-auto", "truncate");
		await userEvent.hover(row.getByText("Button.tsx"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent(path);
	});

	it("shows the repository from the turn's file change when the diff reports only a basename", async () => {
		const cwd = "/Users/me/.ao/data/worktrees/demo/demo-1";
		const path = `${cwd}/alpha/workspace-test.txt`;
		const onOpenFile = vi.fn();
		render(<TurnChangedFiles
			diff={{ files: [{ path: "workspace-test.txt", additions: 1, deletions: 0, status: "added" }] }}
			items={[
				commandActivity({ cwd, command: "ls" }),
				{ ...commandActivity({ files: [{ path, status: "added", additions: 1, deletions: 0 }] }), id: "act-2", activityKind: "file_change" },
			]}
			onOpenFile={onOpenFile}
		/>);
		expectCardPath("alpha/workspace-test.txt");
		await userEvent.click(screen.getByRole("button", { name: "Open alpha/workspace-test.txt in Files" }));
		expect(onOpenFile).toHaveBeenCalledWith(path);
	});

	it("offers Review when a handler is provided", async () => {
		const onReview = vi.fn();
		render(<TurnChangedFiles diff={diff()} onReview={onReview} />);
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(onReview).toHaveBeenCalledTimes(1);
	});

	it("opens a file in the Files panel when clicked", async () => {
		const onOpenFile = vi.fn();
		render(<TurnChangedFiles diff={diff()} onOpenFile={onOpenFile} />);
		await userEvent.click(screen.getByRole("button", { name: /Open src\/a\.ts in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith("src/a.ts");
	});

	it("opens a cwd-relative path from a turn diff basename", async () => {
		const onOpenFile = vi.fn();
		render(
			<TurnChangedFiles
				diff={{
					files: [{ path: "notes.txt", additions: 1, deletions: 0, status: "added" }],
				}}
				items={[
					{
						kind: "activity",
						id: "a-1",
						sequence: 1,
						revision: 0,
						activityKind: "command",
						status: "completed",
						summary: "Ran command",
						detail: { cwd: "/Users/me/.ao/dev/data/worktrees/demo/demo-1", command: "ls" },
						createdAt: new Date().toISOString(),
					},
				]}
				onOpenFile={onOpenFile}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /Open notes\.txt in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith("/Users/me/.ao/dev/data/worktrees/demo/demo-1/notes.txt");
	});

	it("preserves duplicate-disambiguating suffixes for absolute turn diff paths", async () => {
		const cwd = "/Users/me/.ao/dev/data/worktrees/demo/demo-1";
		const onOpenFile = vi.fn();
		render(
			<TurnChangedFiles
				diff={{
					files: [
						{ path: `${cwd}/frontend/index.ts`, additions: 1, deletions: 0, status: "modified" },
						{ path: `${cwd}/backend/index.ts`, additions: 2, deletions: 0, status: "modified" },
					],
				}}
				items={[
					{
						kind: "activity",
						id: "a-1",
						sequence: 1,
						revision: 0,
						activityKind: "command",
						status: "completed",
						summary: "Ran command",
						detail: { cwd, command: "ls" },
						createdAt: new Date().toISOString(),
					},
				]}
				onOpenFile={onOpenFile}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /Open frontend\/index\.ts in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith(`${cwd}/frontend/index.ts`);
		await userEvent.click(screen.getByRole("button", { name: /Open backend\/index\.ts in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith(`${cwd}/backend/index.ts`);
	});

	it("preserves an absolute turn diff path when no cwd activity was reported", async () => {
		const onOpenFile = vi.fn();
		const path = "/home/ao/.ao/data/worktrees/demo/demo-1/src/index.ts";
		render(<TurnChangedFiles diff={diff({ files: [{ path, additions: 1, deletions: 0, status: "added" }] })} onOpenFile={onOpenFile} />);
		await userEvent.click(screen.getByRole("button", { name: /Open src\/index\.ts in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith(path);
	});

	it("lists a file outside the workspace without offering to open it", async () => {
		const onOpenFile = vi.fn();
		const memory = "/Users/me/.claude/projects/demo/memory/rate-limiting-deferred.md";
		render(
			<TurnChangedFiles
				diff={diff({
					files: [
						{ path: "src/a.ts", additions: 1, deletions: 0, status: "modified" },
						{ path: memory, additions: 11, deletions: 0, status: "added", outsideWorkspace: true },
					],
				})}
				onOpenFile={onOpenFile}
			/>,
		);
		expect(screen.getByText("rate-limiting-deferred.md")).toBeInTheDocument();
		expect(screen.getByText("Outside workspace")).toBeInTheDocument();
		expect(screen.getByText("+11")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /rate-limiting-deferred\.md/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByText("rate-limiting-deferred.md"));
		expect(onOpenFile).not.toHaveBeenCalled();
		// The workspace file beside it still opens.
		await userEvent.click(screen.getByRole("button", { name: /Open src\/a\.ts in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith("src/a.ts");
	});

	it("opens an allowed memory file while keeping an unrelated outside file passive", async () => {
		const onOpenFile = vi.fn();
		const memory = "/Users/me/.claude/projects/demo/memory/MEMORY.md";
		const unrelated = "/Users/me/other/notes.md";
		render(
			<TurnChangedFiles
				diff={diff({
					files: [
						{ path: memory, additions: 3, deletions: 0, status: "modified", outsideWorkspace: false },
						{ path: unrelated, additions: 1, deletions: 0, status: "added", outsideWorkspace: true },
					],
				})}
				onOpenFile={onOpenFile}
			/>,
		);
		expect(screen.getAllByText("Outside workspace")).toHaveLength(1);
		expect(screen.queryByRole("button", { name: /notes\.md/ })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /Open .*MEMORY\.md in Files/ }));
		expect(onOpenFile).toHaveBeenCalledWith(memory);
		await userEvent.click(screen.getByText("notes.md"));
		expect(onOpenFile).toHaveBeenCalledTimes(1);
	});

	it("lets a keyboard user reach an outside file's path", async () => {
		const memory = "/Users/me/.claude/projects/demo/memory/rate-limiting-deferred.md";
		render(
			<TurnChangedFiles
				diff={diff({ files: [{ path: memory, additions: 11, deletions: 0, status: "added", outsideWorkspace: true }] })}
				onOpenFile={vi.fn()}
			/>,
		);
		await userEvent.tab();
		// The label shows the path as segments, so focus lands on the label around them.
		expect(document.activeElement).toContainElement(screen.getByText("rate-limiting-deferred.md"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent("~/.claude/projects/demo/memory/rate-limiting-deferred.md");
	});

	it("adds no tab stop to a file label that is not outside the workspace", () => {
		render(<TurnChangedFiles diff={diff()} />);
		// The tab stop would sit on the label's wrapper (the span around the path segments).
		const label = screen.getByText("a.ts").closest("[title]");
		expect(label).not.toBeNull();
		expect(label).not.toHaveAttribute("tabindex");
	});

	it("shows the full path on card label hover", async () => {
		const user = userEvent.setup();
		render(<TurnChangedFiles diff={diff()} />);
		await user.hover(screen.getByText("a.ts"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent("src/a.ts");
	});

	it("resolves a turn-diff basename against the turn's Edited path for the tooltip", async () => {
		const user = userEvent.setup();
		render(
			<TurnChangedFiles
				diff={{
					files: [{ path: "random_words_1.txt", additions: 50, deletions: 0, status: "added" }],
				}}
				items={[
					{
						kind: "activity",
						id: "a-1",
						sequence: 1,
						revision: 0,
						activityKind: "file_change",
						status: "completed",
						summary: "Edited 1 file",
						detail: {
							files: [
								{
									path: "/Users/vaanyagoel/.ao/dev/data/worktrees/wexaai/wexaai-21/random_words_1.txt",
									status: "added",
									additions: 50,
									deletions: 0,
								},
							],
						},
						createdAt: new Date().toISOString(),
					},
				]}
			/>,
		);
		await user.hover(screen.getByText("random_words_1.txt"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent(
			"~/.ao/dev/data/worktrees/wexaai/wexaai-21/random_words_1.txt",
		);
	});

	it("joins a command cwd when the turn diff only has a relative path", async () => {
		const user = userEvent.setup();
		render(
			<TurnChangedFiles
				diff={{
					files: [{ path: "notes.txt", additions: 1, deletions: 0, status: "added" }],
				}}
				items={[
					{
						kind: "activity",
						id: "a-1",
						sequence: 1,
						revision: 0,
						activityKind: "command",
						status: "completed",
						summary: "Ran command",
						detail: { cwd: "/Users/me/.ao/dev/data/worktrees/demo/demo-1", command: "ls" },
						createdAt: new Date().toISOString(),
					},
				]}
			/>,
		);
		await user.hover(screen.getByText("notes.txt"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent(
			"~/.ao/dev/data/worktrees/demo/demo-1/notes.txt",
		);
	});

	it("shows both ends of a rename in the path tooltip", async () => {
		const user = userEvent.setup();
		render(
			<TurnChangedFiles
				diff={{
					files: [
						{ path: "src/new.ts", oldPath: "src/old.ts", additions: 1, deletions: 1, status: "renamed" },
					],
				}}
			/>,
		);
		expect(screen.getByText("1 File Changed")).toBeInTheDocument();
		expectCardPath("src/new.ts");
		await user.hover(screen.getByText("new.ts"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent("src/old.ts → src/new.ts");
	});

	it("says the list was cut rather than presenting it as the whole change", () => {
		render(<TurnChangedFiles diff={diff({ truncated: true })} onReview={() => {}} />);
		expect(screen.getByText("Preview shortened. Open Review for the full diff.")).toBeInTheDocument();
	});

	it("points at the Files tab when there is no Review to open", () => {
		render(<TurnChangedFiles diff={diff({ truncated: true })} />);
		expect(screen.getByText("Preview shortened. Open the Files tab for the full diff.")).toBeInTheDocument();
	});

	it("words the shortened preview as information, not a warning", () => {
		render(<TurnChangedFiles diff={diff({ truncated: true })} onReview={() => {}} />);
		const note = screen.getByText(/^Preview shortened\./);
		expect(note).toHaveClass("text-muted-foreground");
		expect(note).not.toHaveClass("text-warning");
	});

	it("says nothing about a shortened preview when the diff is whole", () => {
		for (const whole of [diff(), diff({ truncated: false })]) {
			const { unmount } = render(<TurnChangedFiles diff={whole} onReview={() => {}} />);
			expect(screen.getByText("2 Files Changed")).toBeInTheDocument();
			expect(screen.queryByText(/Preview shortened/)).not.toBeInTheDocument();
			unmount();
		}
		render(<TurnChangedFiles diff={diff({ truncated: false })} />);
		expect(screen.queryByText(/Preview shortened/)).not.toBeInTheDocument();
	});

	it("expands beyond the preview with Show N more", async () => {
		const many: TurnDiff = {
			files: Array.from({ length: 6 }, (_, i) => ({
				path: `src/file-${i}.ts`,
				additions: i + 1,
				deletions: 0,
				status: "modified" as const,
			})),
		};
		render(<TurnChangedFiles diff={many} />);
		expectCardPath("src/file-0.ts");
		expect(screen.queryByText("file-5.ts")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
		expectCardPath("src/file-5.ts");
	});

	it("marks each row with its file type's icon, like the Files panel", () => {
		render(
			<TurnChangedFiles
				diff={diff({
					files: [
						{ path: "src/Button.tsx", additions: 1, deletions: 0, status: "modified" },
						{ path: "notes.md", additions: 1, deletions: 0, status: "modified" },
					],
				})}
			/>,
		);
		const [tsx, markdown] = screen.getAllByRole("listitem").map((row) => row.querySelector("svg"));
		expect(tsx).not.toBeNull();
		expect(markdown).not.toBeNull();
		expect(tsx!.innerHTML).not.toBe(markdown!.innerHTML);
	});

	it("marks a running turn's diff as still growing", () => {
		render(<TurnChangedFiles diff={diff()} live />);
		expect(screen.getByLabelText("still changing")).toBeInTheDocument();
	});

	// An agent that reports no diff must not get an empty panel implying it changed
	// nothing.
	it("renders nothing when the turn changed no files", () => {
		const { container } = render(<TurnChangedFiles diff={{ files: [] }} />);
		expect(container).toBeEmptyDOMElement();
	});
});

describe("ActivityRow command output", () => {
	it("bounds a multi-megabyte log preview while preserving its latest output", async () => {
		const output = "BEGIN_OVERSIZE\n" + "Oversized output integrity check.\n".repeat(160_000) + "END_OVERSIZE";
		const { container } = render(<ActivityRow activity={commandActivity({ output }, "running")} />);
		await userEvent.click(screen.getByRole("button"));
		const shown = container.querySelector("pre")!.textContent!;
		expect(shown.split("\n").length).toBeLessThanOrEqual(400);
		expect(shown.length).toBeLessThanOrEqual(64 * 1024);
		expect(shown).toContain("END_OVERSIZE");
		expect(shown).not.toContain("BEGIN_OVERSIZE");
		expect(screen.getByText("Showing the end of this large output.")).toBeInTheDocument();
		expect(screen.queryByText(/printed more than Orchestrator stores/i)).not.toBeInTheDocument();
	});

	it("bounds single-line output without splitting a surrogate pair", async () => {
		const output = "head" + "😀" + "x".repeat(64 * 1024 - 1);
		const { container } = render(<ActivityRow activity={commandActivity({ output }, "running")} />);
		await userEvent.click(screen.getByRole("button"));
		expect(container.querySelector("pre")?.textContent).toBe("x".repeat(64 * 1024 - 1));
	});

	it("updates the bounded preview as a running command prints more", async () => {
		const output = "start\n".repeat(1_000);
		const { container, rerender } = render(<ActivityRow activity={commandActivity({ output }, "running")} />);
		await userEvent.click(screen.getByRole("button"));
		rerender(<TooltipProvider><ActivityRow activity={commandActivity({ output: output + "latest failure" }, "running")} /></TooltipProvider>);
		expect(container.querySelector("pre")?.textContent).toMatch(/latest failure$/);
		expect(container.querySelector("pre")!.textContent!.split("\n").length).toBeLessThanOrEqual(400);
	});

	it("stays one line while a command is still printing, until the reader opens it", async () => {
		const { container } = render(
			<ActivityRow
				activity={commandActivity(
					{ output: "ok  pkg/a\n", outputSource: "stream", outputMayBePartial: true },
					"running",
				)}
			/>,
		);
		const row = container.querySelector(".activity-row-toggle")!;
		expect(row).toHaveAttribute("aria-expanded", "false");
		expect(container.querySelector("pre")).toBeNull();

		await userEvent.click(row);
		expect(row).toHaveAttribute("aria-expanded", "true");
		// Read off the Shell card's <pre> rather than via getByText, which normalizes
		// the runs of whitespace that real command output is full of.
		expect(container.querySelector("[data-command-shell] pre")?.textContent).toBe("ok  pkg/a\n");
	});

	it("does not add provider provenance below streamed output", async () => {
		render(
			<ActivityRow
				activity={commandActivity(
					{ output: "tick-2\n", outputSource: "stream", outputMayBePartial: true },
					"running",
				)}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("tick-2")).toBeInTheDocument();
		expect(screen.queryByText(/Streamed live as the command runs/i)).not.toBeInTheDocument();
	});

	it("does not add provider provenance below aggregate output", async () => {
		render(
			<ActivityRow
				activity={commandActivity({
					output: "done\n",
					outputSource: "aggregate",
					outputMayBePartial: true,
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("done")).toBeInTheDocument();
		expect(screen.queryByText(/Rolled up by the provider after the command finished/i)).not.toBeInTheDocument();
	});

	it("warns when output hit the storage cap", async () => {
		render(
			<ActivityRow
				activity={commandActivity({
					output: "x".repeat(64),
					outputSource: "stream",
					outputMayBePartial: true,
					outputTruncated: true,
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText(/printed more than Orchestrator stores/i)).toBeInTheDocument();
	});

	it("keeps a finished command collapsed so the timeline stays readable", () => {
		render(
			<ActivityRow
				activity={commandActivity({ output: "ok\n", outputSource: "aggregate" }, "completed")}
			/>,
		);
		expect(screen.queryByText("ok")).not.toBeInTheDocument();
	});

	it("renders structured ACP output from conversations written by older builds", async () => {
		const structuredOutput = {
			metadata: { exit: 0, output: "metadata copy" },
			output: "command output\n",
		};
		const activity = commandActivity({ output: structuredOutput as unknown as string });
		render(<ActivityRow activity={activity} />);

		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("command output")).toBeInTheDocument();
	});
});

// A run collapses consecutive tool calls to one line, and a command printing
// inside it does not open it: the reader decides.
describe("ActivityRun with a streaming command", () => {
	function plan(id: string): ConversationActivity {
		return {
			kind: "activity",
			id,
			sequence: 2,
			revision: 0,
			activityKind: "plan",
			status: "completed",
			summary: "Updated plan",
			createdAt: new Date().toISOString(),
		};
	}

	it("stays folded while a command inside it prints", () => {
		render(
			<ActivityRun
				activities={[
					commandActivity(
						{ output: "compiling…\n", outputSource: "stream", outputMayBePartial: true },
						"running",
					),
					plan("act-2"),
				]}
			/>,
		);
		expect(screen.queryByText("compiling…")).not.toBeInTheDocument();
	});

	it("keeps the subgroup of a streaming command folded when the reader opens the run", async () => {
		const completedCommand = commandActivity({ command: "pwd" }, "completed");
		completedCommand.id = "act-2";
		completedCommand.sequence = 2;

		render(
			<ActivityRun
				activities={[
					commandActivity(
						{ command: "npm run build", output: "compiling…\n", outputSource: "stream", outputMayBePartial: true },
						"running",
					),
					completedCommand,
					plan("act-3"),
				]}
			/>,
		);

		await userEvent.click(screen.getAllByRole("button")[0]!);
		expect(screen.getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true");
		expect(screen.queryByText("compiling…")).not.toBeInTheDocument();
	});

	it("stays collapsed when nothing inside it is printing", () => {
		const { container } = render(
			<ActivityRun
				activities={[
					commandActivity({ output: "done\n", outputSource: "aggregate" }, "completed"),
					plan("act-2"),
				]}
			/>,
		);
		expect(container.querySelector("pre")).toBeNull();
	});

	it("summarizes grouped non-zero command exits without destructive styling", () => {
		const secondCommand = commandActivity(
			{ command: "npm run typecheck", exitCode: 2 },
			"failed",
		);
		secondCommand.id = "act-2";
		secondCommand.sequence = 2;

		render(
			<ActivityRun
				activities={[
					commandActivity({ command: "npm test", exitCode: 1 }, "failed"),
					secondCommand,
				]}
			/>,
		);

		expect(screen.getByText("2 exited")).toHaveClass("text-passive");
		expect(screen.getByText("2 exited")).not.toHaveClass("text-destructive");
		expect(screen.queryByText("2 failed")).not.toBeInTheDocument();
	});

	it("counts real grouped failures beside a command exit, in the summary's color", () => {
		const failedPlan = plan("act-2");
		failedPlan.status = "failed";

		render(
			<ActivityRun
				activities={[
					commandActivity({ command: "npm test", exitCode: 1 }, "failed"),
					failedPlan,
				]}
			/>,
		);

		expect(screen.getByText("1 exited")).toHaveClass("text-passive");
		expect(screen.getByText("1 failed")).toHaveClass("text-muted-foreground");
		expect(screen.getByText("1 failed")).not.toHaveClass("text-destructive");
	});
});

describe("ActivityRow command labels", () => {
	it("describes read-only shell inspection as file exploration", () => {
		render(
			<ActivityRow
				activity={commandActivity(
					{
						command:
							"sed -n '1,240p' ~/.ao/dev/data/skills/using-ao/SKILL.md && sed -n '1,240p' ~/.ao/dev/data/skills/other/SKILL.md",
						output: "skill contents",
					},
					"completed",
				)}
			/>,
		);
		expect(screen.getByText("Read 2 files")).toBeInTheDocument();
		// Each file the step read is its own chip.
		expect(screen.getAllByText("SKILL.md")).toHaveLength(2);
		expect(screen.queryByText(/sed -n/)).not.toBeInTheDocument();
	});

	it("summarizes a command with its human label and reveals the full command on expand", async () => {
		const user = userEvent.setup();
		const { container } = render(
			<ActivityRow
				activity={commandActivity({ command: "/bin/zsh -lc 'go test ./...'", output: "ok" }, "completed")}
			/>,
		);
		expect(screen.getByText("Ran tests")).toBeInTheDocument();
		expect(container.querySelector("[data-command-title]")).toBeNull();

		await user.click(container.querySelector(".activity-row-toggle")!);
		expect(container.querySelector("[data-command-line]")).toHaveTextContent("$ go test ./...");
		expect(screen.getByText("ok")).toBeInTheDocument();
	});

	it("opens a command row onto its full command even when it printed no output", async () => {
		const user = userEvent.setup();
		render(
			<ActivityRow
				activity={commandActivity({ command: `printf "%s" "hello world"` }, "completed")}
			/>,
		);

		const row = screen.getByRole("button", { name: /Ran printf/ });
		expect(row).not.toBeDisabled();
		expect(row).toHaveAttribute("aria-expanded", "false");
		await user.click(row);
		expect(screen.getByText(/printf "%s" "hello world"/)).toBeInTheDocument();
	});

	it("uses the same compact treatment as a grouped command summary", () => {
		const { container } = render(
			<ActivityRow
				activity={commandActivity(
					{ command: "git status --short", output: "fatal: not a repository", exitCode: 1 },
					"failed",
				)}
			/>,
		);
		const row = screen.getByRole("button", { expanded: false });
		expect(row).toHaveClass("py-0.5", "gap-2", "select-none");
		expect(screen.getByText("Checked git status")).toHaveClass("text-control", "truncate", "text-muted-foreground");
		expect(screen.getByText("exit 1")).toHaveClass("text-passive");
		expect(screen.getByText("exit 1")).not.toHaveClass("text-destructive");
		// Semantic git icon rather than a generic terminal mark.
		expect(container.querySelector(".icon-git-branch")).toHaveClass("size-icon-sm", "text-passive");
		expect(row.querySelector(".flex-1")).toBeNull();
		expect(row.textContent).toMatch(/^Checked git statusexit 1/);
		// A command row has no copy button of its own.
		expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
	});

	it("does not claim the result of a step that failed", () => {
		const { unmount } = render(
			<ActivityRow activity={commandActivity({ command: "git push", output: "rejected", exitCode: 1 }, "failed")} />,
		);
		// Present tense on failure so a rejected push never claims "Pushed changes".
		expect(screen.getByRole("button", { expanded: false }).textContent).toMatch(/^Pushing changesexit 1/);
		unmount();

		render(<ActivityRow activity={commandActivity({ command: "npm test", output: "1 failed", exitCode: 1 }, "failed")} />);
		expect(screen.getByRole("button", { expanded: false }).textContent).toMatch(/^Ran testsexit 1/);
	});

	it("renders command failures without exit metadata in the row's muted tone", () => {
		render(
			<ActivityRow
				activity={commandActivity({ command: "search the web", reason: "provider error" }, "failed")}
			/>,
		);

		expect(screen.getByText("failed")).toHaveClass("text-muted-foreground");
		expect(screen.getByText("failed")).not.toHaveClass("text-destructive");
	});

	it("shows an interrupted command as stopped instead of leaving a live spinner", () => {
		render(
			<ActivityRow
				activity={commandActivity({ command: "sleep 60", output: "started\n" }, "cancelled")}
			/>,
		);
		expect(screen.getByText("stopped")).toBeInTheDocument();
		expect(screen.queryByLabelText("running")).not.toBeInTheDocument();
	});
});

describe("TurnResults", () => {
	beforeEach(() => {
		// Thumbnails stay unloaded until seen, so nothing here fetches file bytes.
		vi.stubGlobal("IntersectionObserver", class {
			observe() {}
			disconnect() {}
		});
		vi.stubGlobal("ResizeObserver", class {
			observe() {}
			unobserve() {}
			disconnect() {}
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const root = "/Users/me/.ao/data/artifacts/session-1";
	const artifacts = [
		{ kind: "markdown" as const, name: "guide.md", path: "guide.md", size: 10, updatedAt: "2026-11-10T10:00:00Z" },
	];
	const resultsDiff: TurnDiff = {
		files: [
			{ path: `${root}/guide.md`, additions: 26, deletions: 0, status: "added" },
			{ path: "src/a.ts", additions: 1, deletions: 0, status: "modified" },
		],
	};

	function renderResults(onOpenArtifact = vi.fn(), onOpenFile = vi.fn()) {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatImageSourceProvider sessionId="session-1" artifacts={artifacts}>
					<TurnResults diff={resultsDiff} onOpenArtifact={onOpenArtifact} onOpenFile={onOpenFile} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		return { onOpenArtifact, onOpenFile };
	}

	it("shows a created artifact as a card instead of a changed file", async () => {
		const { onOpenArtifact, onOpenFile } = renderResults();
		expect(screen.getByText("1 Artifact")).toBeInTheDocument();
		expect(screen.getByText("Document · Created")).toBeInTheDocument();
		expect(screen.getByText("1 File Changed")).toBeInTheDocument();
		expectCardPath("src/a.ts");
		await userEvent.click(screen.getByRole("button", { name: "Open Guide, created in this turn" }));
		// By artifact path, never through the workspace-file opener.
		expect(onOpenArtifact).toHaveBeenCalledWith({ path: "guide.md" });
		expect(onOpenFile).not.toHaveBeenCalled();
	});

	it("asks for full screen on the platform's modifier with a click or Enter, and never on the other one", () => {
		const { onOpenArtifact } = renderResults();
		const card = screen.getByRole("button", { name: "Open Guide, created in this turn" });
		const [primary, other] = isMacPlatform() ? [{ metaKey: true }, { ctrlKey: true }] : [{ ctrlKey: true }, { metaKey: true }];
		fireEvent.click(card, primary);
		expect(onOpenArtifact).toHaveBeenLastCalledWith({ fullscreen: true, path: "guide.md" });
		fireEvent.click(card, other);
		expect(onOpenArtifact).toHaveBeenLastCalledWith({ path: "guide.md" });
		onOpenArtifact.mockClear();
		expect(fireEvent.keyDown(card, { key: "Enter", ...primary })).toBe(false);
		expect(onOpenArtifact).toHaveBeenCalledExactlyOnceWith({ fullscreen: true, path: "guide.md" });
		fireEvent.keyDown(card, { key: "Enter", ...other });
		fireEvent.keyDown(card, { key: "Enter" });
		expect(onOpenArtifact).toHaveBeenCalledOnce();
	});

	it("shows cards for artifacts a shell command wrote, with no turn diff", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatImageSourceProvider sessionId="session-1" artifacts={artifacts}>
					<TurnResults reportedArtifacts={[{ path: "guide.md", status: "added" }]} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("1 Artifact")).toBeInTheDocument();
		expect(screen.getByText("Guide")).toBeInTheDocument();
		expect(screen.getByText("Document · Created")).toBeInTheDocument();
		expect(screen.queryByText(/Files? Changed/)).not.toBeInTheDocument();
	});

	it("drops the changed-files card when the turn only made artifacts", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatImageSourceProvider sessionId="session-1" artifacts={artifacts}>
					<TurnResults diff={{ files: [resultsDiff.files[0]!] }} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("Guide")).toBeInTheDocument();
		expect(screen.queryByText(/Files? Changed/)).not.toBeInTheDocument();
	});
});
