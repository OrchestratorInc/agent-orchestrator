/**
 * Subagents in the chat timeline.
 *
 * The rows below are the shape Claude's ACP adapter records: the launch is filed as
 * reasoning, its result is a note to the model, and each child step points back at
 * the launch. What is asserted is what a reader sees: one team where the parent
 * fanned out, the children's steps under it instead of loose in the parent's turn,
 * and none of the provider's internal notes.
 */

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChatWorkspace } from "./ChatWorkspace";
import { BubbleReplies } from "./ChatTimelineItems";
import type { SubagentSession } from "./subagent-team";
import { SubagentSourceContext, type SubagentSource } from "../../hooks/subagent-source";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import claudeCodeLogo from "../../assets/agents/claude-code.svg";
import { chatFixtureEmpty } from "../../lib/chat-fixture";
import type { ConversationActivity, ConversationItem, ConversationSnapshot } from "../../types/conversation";
import { renderChat as render } from "../../test/render-chat";

const turnId = "turn-subagents";
const at = (seconds: number) => new Date(Date.UTC(2026, 9, 24, 10, 0, seconds)).toISOString();

function launch(id: string, sequence: number, description: string): ConversationActivity {
	return {
		kind: "activity", id, turnId, sequence, revision: 0,
		providerItemId: `tool-${id}`,
		activityKind: "reasoning",
		status: "completed",
		summary: description,
		detail: {
			providerToolName: "Agent",
			nestedAgent: true,
			input: { description, prompt: `Read-only. ${description}.`, subagent_type: "Explore" },
			output: JSON.stringify([{ text: "Async agent launched successfully.\nagentId: a82259 (internal ID - do not mention to user.)", type: "text" }]),
		} as ConversationActivity["detail"],
		createdAt: at(1),
	};
}

function child(id: string, sequence: number, parent: string, command: string): ConversationActivity {
	return {
		kind: "activity", id, turnId, sequence, revision: 0,
		providerItemId: `tool-${id}`,
		activityKind: "command",
		status: "completed",
		summary: command,
		detail: { parentProviderItemId: parent, command },
		createdAt: at(sequence),
	};
}

function handback(id: string, sequence: number, parent: string, message: string): ConversationActivity {
	return {
		kind: "activity", id, turnId, sequence, revision: 0,
		providerItemId: `tool-${id}`,
		activityKind: "mcp_tool",
		status: "completed",
		summary: "SubagentHandback",
		detail: { parentProviderItemId: parent, providerToolName: "SubagentHandback", input: { message } } as ConversationActivity["detail"],
		createdAt: at(sequence),
	};
}

function text(id: string, sequence: number, role: "user" | "assistant", body: string): ConversationItem {
	return {
		kind: "message", id, turnId, sequence, revision: 0,
		role, origin: role === "user" ? "human" : "provider",
		text: body, streaming: false, createdAt: at(sequence),
	};
}

function steer(id: string, sequence: number, body: string): ConversationActivity {
	return {
		kind: "activity", id, turnId, sequence, revision: 0,
		activityKind: "system",
		status: "completed",
		summary: body,
		detail: { event: "steer", text: body, origin: "human" },
		createdAt: at(sequence),
	};
}

/** The same record filed under another AO turn, or under none. */
function inTurn<T extends ConversationItem>(item: T, turn: string | undefined): T {
	const { turnId: _turnId, ...rest } = item;
	return (turn === undefined ? rest : { ...rest, turnId: turn }) as T;
}

function snapshot(state: "running" | "completed", later: ConversationItem[] = []): ConversationSnapshot {
	const items: ConversationItem[] = [
		text("prompt", 1, "user", "Audit the storefront with subagents"),
		text("plan", 2, "assistant", "Launching two read-only agents."),
		launch("pages", 3, "Audit: info pages"),
		launch("tests", 4, "Audit: testing gaps"),
		child("p1", 5, "tool-pages", "cd /repo; grep -rn shipping src/app"),
		child("t1", 6, "tool-tests", "cd /repo; git ls-files"),
		text("progress", 7, "assistant", "One agent reported back."),
		handback("t2", 8, "tool-tests", "Ranked 5 tests to write first."),
		child("p2", 9, "tool-pages", "cd /repo; cat src/app/faq/page.tsx"),
		...later,
		...(state === "completed" ? [text("final", 20, "assistant", "Both audits are summarized above.")] : []),
	];
	return {
		...chatFixtureEmpty,
		harness: "claude-code",
		controller: { state: state === "running" ? "busy" : "ready" },
		latestSequence: items.length,
		turns: [{
			id: turnId,
			state,
			requestedAt: at(0),
			startedAt: at(0),
			...(state === "completed" ? { completedAt: at(20) } : {}),
		}],
		items,
	};
}

/** The team's list starts closed; its header opens it. */
function openTeam() {
	fireEvent.click(screen.getByRole("button", { name: /^\d+ subagents?/ }));
}

describe("ChatWorkspace subagents", () => {
	it("draws the launches as one team and keeps the children's steps out of the parent's turn", () => {
		render(<ChatWorkspace snapshot={snapshot("running")} />);

		const header = screen.getByRole("button", { name: /2 subagents/ });
		// Closed until opened; the header counts what has ended, not who is still working.
		expect(header).toHaveAttribute("aria-expanded", "false");
		expect(within(header).queryByText(/working/)).not.toBeInTheDocument();
		expect(within(header).getByText("1 done")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Audit: info pages/ })).not.toBeInTheDocument();
		openTeam();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Audit: testing gaps/ })).toBeInTheDocument();

		// The parent's own prose stays in order around the team.
		expect(screen.getByText("Launching two read-only agents.")).toBeInTheDocument();
		expect(screen.getByText("One agent reported back.")).toBeInTheDocument();

		// The children's calls are not loose rows in the parent's turn any more.
		expect(screen.queryByText(/tool calls$/)).not.toBeInTheDocument();
		expect(screen.queryByText("SubagentHandback")).not.toBeInTheDocument();
		expect(screen.queryByText(/Async agent launched/)).not.toBeInTheDocument();
	});

	it("shows a child's own steps when its row is opened", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace snapshot={snapshot("running")} />);
		openTeam();

		await user.click(screen.getByRole("button", { name: /Audit: info pages/ }));
		// Two commands with no prose between them: one run, folded until the reader opens it.
		expect(await screen.findByRole("button", { name: /Searched for 1 pattern · Read 1 file/ })).toHaveAttribute("aria-expanded", "false");
	});

	it("keeps a finished team in view, closed, under Worked for", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace snapshot={snapshot("completed")} />);

		expect(screen.getByText("Both audits are summarized above.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Worked for/ })).toHaveAttribute("aria-expanded", "false");
		const header = screen.getByRole("button", { name: /2 subagents/ });
		// The background child never handed back, so its outcome is unknown, not done,
		// and the header's counts still add up to the team.
		expect(within(header).getByText("1 done")).toBeInTheDocument();
		expect(within(header).getByText("1 no report")).toBeInTheDocument();
		// The team starts closed; its header opens it.
		expect(header).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByRole("button", { name: /Audit: info pages/ })).not.toBeInTheDocument();
		await user.click(header);
		expect(within(await screen.findByRole("button", { name: /Audit: info pages/ })).getByText("No report")).toBeInTheDocument();
	});

	it("keeps a report the reader opened still open once the team settles", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running")} />);
		openTeam();

		await user.click(screen.getByRole("button", { name: /Audit: testing gaps/ }));
		// Open, the report shows in full under the row's one-line preview of it.
		expect(await screen.findByText("Report")).toBeInTheDocument();
		expect(screen.getAllByText("Ranked 5 tests to write first.")).toHaveLength(2);

		rerender(<ChatWorkspace snapshot={snapshot("completed")} />);

		await waitFor(() => expect(screen.getAllByTestId("subagent-team")).toHaveLength(1));
		expect(await screen.findByRole("button", { name: /Audit: testing gaps/ })).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText("Report")).toBeInTheDocument();
		expect(screen.getAllByText("Ranked 5 tests to write first.")).toHaveLength(2);
		await waitFor(() =>
			expect(within(screen.getByRole("button", { name: /Audit: info pages/ })).getByText("No report")).toBeInTheDocument(),
		);
	});

	it("keeps a child's steps and report with its launch when the user steers mid-run", () => {
		// The steer opens a new visual turn, but the child keeps going in the same AO
		// turn, so its first command and its hand-back land after the steer.
		const steered = (items: ConversationItem[]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			harness: "claude-code",
			controller: { state: "busy" },
			latestSequence: 3 + items.length,
			turns: [{ id: turnId, state: "running", requestedAt: at(0), startedAt: at(0) }],
			items: [
				text("prompt", 1, "user", "Audit the storefront with a subagent"),
				launch("pages", 2, "Audit: info pages"),
				steer("steer", 3, "Check the FAQ too"),
				...items,
			],
		});
		const firstCommand = child("p1", 4, "tool-pages", "cd /repo; cat src/app/faq/page.tsx");
		const { rerender } = render(<ChatWorkspace snapshot={steered([])} />);

		// No step yet, but the real turn is still running: the child is working, not
		// "No report", and its team stays in view above the steer.
		openTeam();
		expect(within(screen.getByRole("button", { name: /Audit: info pages/ })).getByLabelText("Working")).toBeInTheDocument();
		expect(screen.queryByText("No report")).not.toBeInTheDocument();

		rerender(<ChatWorkspace snapshot={steered([firstCommand])} />);

		// Its first command hangs under it, not loose in the steer's part of the turn.
		expect(within(screen.getByRole("button", { name: /Audit: info pages/ })).getByLabelText("Working")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveTextContent("cat src/app/faq/page.tsx");
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();

		rerender(<ChatWorkspace snapshot={steered([firstCommand, handback("p2", 5, "tool-pages", "The FAQ never mentions shipping.")])} />);

		// Done: the report reaches the launch before the steer.
		expect(within(screen.getByRole("button", { name: /1 subagent/ })).getByText("1 done")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveTextContent("The FAQ never mentions shipping.");
		expect(screen.queryByText("SubagentHandback")).not.toBeInTheDocument();
	});

	it("keeps a child's steps and report with its launch when they land in a later turn or in none", () => {
		// The launch's turn has ended, and the parent picked the child up again in the
		// next one: the child's records land there, and its report after every turn.
		const later = "turn-later";
		const pickedUp = (laterState: "running" | "completed", items: ConversationItem[]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			harness: "claude-code",
			controller: { state: laterState === "running" ? "busy" : "ready" },
			latestSequence: 5 + items.length,
			turns: [
				{ id: turnId, state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(3) },
				{
					id: later, state: laterState, requestedAt: at(4), startedAt: at(4),
					...(laterState === "completed" ? { completedAt: at(9) } : {}),
				},
			],
			items: [
				text("prompt", 1, "user", "Audit the storefront in the background"),
				launch("pages", 2, "Audit: info pages"),
				text("started", 3, "assistant", "Started one background agent."),
				inTurn(text("again", 4, "user", "Keep going with that agent"), later),
				...items,
			],
		});
		const command = inTurn(child("p1", 5, "tool-pages", "cd /repo; cat src/app/faq/page.tsx"), later);
		const { rerender } = render(<ChatWorkspace snapshot={pickedUp("running", [command])} />);

		// Working: the turn holding its step still runs, though its launch's turn ended.
		openTeam();
		expect(within(screen.getByRole("button", { name: /Audit: info pages/ })).getByLabelText("Working")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveTextContent("cat src/app/faq/page.tsx");
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();

		const report = inTurn(handback("p2", 10, "tool-pages", "The FAQ never mentions shipping."), undefined);
		rerender(<ChatWorkspace snapshot={pickedUp("completed", [command, report])} />);

		// Done, with the report that arrived outside any turn, and nothing loose left behind.
		expect(within(screen.getByRole("button", { name: /1 subagent/ })).getByText("1 done")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveTextContent("The FAQ never mentions shipping.");
		expect(screen.queryByText("No report")).not.toBeInTheDocument();
		expect(screen.queryByText("SubagentHandback")).not.toBeInTheDocument();
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();
	});

	it("keeps a later turn's failure in view when that turn held only a child's steps", () => {
		// The child's steps move under its launch, so the later turn has nothing else to
		// draw, but how it ended still belongs on the timeline.
		const later = "turn-later";
		render(<ChatWorkspace snapshot={{
			...chatFixtureEmpty,
			harness: "claude-code",
			controller: { state: "ready" },
			latestSequence: 4,
			turns: [
				{ id: turnId, state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(3) },
				{ id: later, state: "failed", requestedAt: at(4), startedAt: at(4), completedAt: at(9), errorMessage: "The provider stopped responding." },
			],
			items: [
				text("prompt", 1, "user", "Audit the storefront in the background"),
				launch("pages", 2, "Audit: info pages"),
				text("started", 3, "assistant", "Started one background agent."),
				inTurn(child("p1", 5, "tool-pages", "cd /repo; cat src/app/faq/page.tsx"), later),
			],
		}} />);

		expect(screen.getAllByText(/The provider stopped responding/).length).toBeGreaterThan(0);
		// The step itself still hangs under its launch, not loose in the failed turn.
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();
	});

	it("shows a Codex child's own turn on its subagent, not as a turn of the parent's", () => {
		// Codex leaves a child's steps on the child's own provider turn, so that turn's
		// end settles them. The turn is the child's: whether it is still going, and how
		// it ended, show on its subagent.
		const childTurn = "turn-child";
		const spawn: ConversationActivity = {
			kind: "activity", id: "spawn", turnId, sequence: 2, revision: 0,
			providerItemId: "call-spawn",
			activityKind: "mcp_tool",
			status: "completed",
			summary: "Check the build",
			detail: { providerToolName: "spawnAgent", background: true, input: { prompt: "Check the build" } } as ConversationActivity["detail"],
			createdAt: at(2),
		};
		const ownTurn = (item: ConversationActivity, status: ConversationActivity["status"] = item.status): ConversationActivity =>
			({ ...inTurn(item, childTurn), status, detail: { ...item.detail, childTurn: true } });
		const codex = (state: "running" | "failed", items: ConversationActivity[]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			harness: "codex",
			controller: { state: "ready" },
			latestSequence: 3 + items.length,
			turns: [
				{ id: turnId, state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(3) },
				{
					id: childTurn, state, requestedAt: at(3), startedAt: at(3),
					...(state === "failed" ? { completedAt: at(9), errorMessage: "stream disconnected" } : {}),
				},
			],
			items: [text("prompt", 1, "user", "Check the build with a subagent"), spawn, text("started", 3, "assistant", "Started one agent."), ...items],
		});
		const command = child("c1", 4, "call-spawn", "go build ./...");
		const { rerender } = render(<ChatWorkspace snapshot={codex("running", [ownTurn(command, "running")])} />);

		// The parent's turn has ended and the child works on: the child says so, with
		// its running command under it rather than loose in a turn of its own.
		openTeam();
		expect(within(screen.getByRole("button", { name: /Check the build/ })).getByLabelText("Working")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Check the build/ })).toHaveTextContent("go build ./...");
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();

		// Codex reports the fatal error on its own before the failed turn ends.
		const fatal: ConversationActivity = {
			kind: "activity", id: "err", turnId: childTurn, sequence: 5, revision: 0,
			activityKind: "error",
			status: "failed",
			summary: "stream disconnected",
			detail: { error: "stream disconnected", parentProviderItemId: "call-spawn", childTurn: true } as ConversationActivity["detail"],
			createdAt: at(5),
		};
		rerender(<ChatWorkspace snapshot={codex("failed", [ownTurn(command, "failed"), fatal, ownTurn(handback("hb", 6, "call-spawn", "stream disconnected"), "failed")])} />);

		// The failure is the child's: its subagent says so, and the parent's turn does not
		// read as failing.
		expect(within(screen.getByRole("button", { name: /1 subagent/ })).getByText("1 failed")).toBeInTheDocument();
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
		expect(screen.queryByText(/Ran \d+ tool call/)).not.toBeInTheDocument();
	});

	describe("a Codex child's own turn", () => {
		const childTurn = "turn-child";
		const spawn: ConversationActivity = {
			kind: "activity", id: "spawn", turnId, sequence: 2, revision: 0,
			providerItemId: "call-spawn",
			activityKind: "mcp_tool",
			status: "completed",
			summary: "Fix the build",
			detail: { providerToolName: "spawnAgent", background: true, input: { prompt: "Fix the build" } } as ConversationActivity["detail"],
			createdAt: at(2),
		};
		const ownTurn = (item: ConversationActivity, status: ConversationActivity["status"] = item.status): ConversationActivity =>
			({ ...inTurn(item, childTurn), status, detail: { ...item.detail, childTurn: true } });
		const codex = (child: ConversationSnapshot["turns"][number], items: ConversationItem[]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			harness: "codex",
			controller: { state: "ready" },
			latestSequence: 3 + items.length,
			turns: [
				{
					id: turnId, state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(3),
					diff: { files: [{ path: "README.md", additions: 1, deletions: 0, status: "modified" }] },
				},
				child,
			],
			items: [text("prompt", 1, "user", "Fix the build with a subagent"), spawn, text("started", 3, "assistant", "Started one agent."), ...items],
		});

		it("keeps a running parent in one part while its child's turn runs beside it", () => {
			// A child's turn starts inside its parent's with no prompt of its own, so it
			// would read as a turn running beside the parent and cut it there.
			const beside = (parentState: "running" | "completed", childState: "running" | "completed"): ConversationSnapshot => ({
				...chatFixtureEmpty,
				harness: "codex",
				controller: { state: "ready" },
				latestSequence: 6,
				turns: [
					{
						id: turnId, state: parentState, requestedAt: at(0), startedAt: at(0),
						...(parentState === "completed" ? { completedAt: at(9) } : {}),
					},
					{
						id: childTurn, state: childState, requestedAt: at(3), startedAt: at(3),
						...(childState === "completed" ? { completedAt: at(8) } : {}),
					},
				],
				items: [
					text("prompt", 1, "user", "Fix the build with a subagent"),
					spawn,
					text("started", 3, "assistant", "Started one agent."),
					ownTurn(child("c1", 4, "call-spawn", "go build ./..."), childState === "running" ? "running" : "completed"),
					{ ...text("later", 5, "assistant", "Still checking the docs."), createdAt: at(6) },
					...(childState === "completed" ? [ownTurn(handback("hb", 6, "call-spawn", "Build fixed."))] : []),
				],
			});
			const { rerender } = render(<ChatWorkspace snapshot={beside("running", "running")} />);
			// Still running: nothing of the parent folds into Worked for.
			expect(screen.queryAllByText(/Worked for/)).toHaveLength(0);
			expect(screen.getByText("Still checking the docs.")).toBeInTheDocument();

			rerender(<ChatWorkspace snapshot={beside("completed", "completed")} />);
			// Settled: one Worked for for the whole turn, not one more per child.
			expect(screen.queryAllByText(/Worked for/)).toHaveLength(1);
		});

		it("counts the files the child changed on the turn that launched it", async () => {
			// Codex tracks each thread's diff on its own turn, and that turn is left out of
			// the timeline, so its edits are counted where the launch is.
			render(<ChatWorkspace snapshot={codex(
				{
					id: childTurn, state: "completed", requestedAt: at(3), startedAt: at(3), completedAt: at(9),
					diff: { files: [{ path: "main.go", additions: 4, deletions: 1, status: "modified" }] },
				},
				[ownTurn(child("c1", 4, "call-spawn", "go build ./...")), ownTurn(handback("hb", 5, "call-spawn", "Build fixed."))],
			)} onOpenFiles={vi.fn()} />);

			expect(await screen.findByText("2 Files Changed")).toBeInTheDocument();
		});

		it("shows an approval the child asks for without bringing back its turn", () => {
			// The driver cannot file an approval under the launch. It still shows, but the
			// child's turn keeps no Working row of its own: its subagent already says so.
			render(<ChatWorkspace snapshot={codex(
				{ id: childTurn, state: "running", requestedAt: at(3), startedAt: at(3) },
				[
					ownTurn(child("c1", 4, "call-spawn", "go test ./..."), "running"),
					{
						kind: "activity", id: "approve", turnId: childTurn, sequence: 5, revision: 0,
						activityKind: "approval", status: "pending", summary: "Run go test?",
						requestId: "child-approval",
						decisions: [{ id: "allow_once", label: "Allow Once", kind: "allow_once" }],
						detail: { command: "go test ./..." }, createdAt: at(5),
					},
				],
			)} onDecide={vi.fn()} />);

			expect(screen.getByRole("group", { name: "Do you want to run this command?" })).toBeInTheDocument();
			expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument();
			openTeam();
			expect(within(screen.getByRole("button", { name: /Fix the build/ })).getByLabelText("Working")).toBeInTheDocument();
		});
	});

	it("does not stop the parent turn when Escape is pressed in the Subagents panel", async () => {
		const user = userEvent.setup();
		const tabBody = document.createElement("div");
		document.body.append(tabBody);
		const onInterrupt = vi.fn();
		render(
			<ChatWorkspace
				snapshot={snapshot("running")}
				onInterrupt={onInterrupt}
				subagentPanel={{ container: tabBody, reveal: vi.fn(), onAvailableChange: vi.fn() }}
			/>,
		);

		openTeam();
		await user.click(within(screen.getByTestId("subagent-team")).getByRole("button", { name: /Audit: info pages/ }));
		// Toggling a command run leaves focus on its button, inside the portaled panel.
		await user.click(within(tabBody).getByRole("button", { name: /Searched for 1 pattern · Read 1 file/ }));
		expect(tabBody).toContainElement(document.activeElement as HTMLElement);
		await user.keyboard("{Escape}");
		expect(onInterrupt).not.toHaveBeenCalled();

		// Escape in the chat itself still stops the turn.
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Escape" });
		expect(onInterrupt).toHaveBeenCalledOnce();
		tabBody.remove();
	});

	it("opens an orchestrator's subagent in a tab of its own, with background ones listed but not in the chat", async () => {
		const user = userEvent.setup();
		const tabBody = document.createElement("div");
		document.body.append(tabBody);
		const open = vi.fn();
		const onChange = vi.fn();
		const onAvailableChange = vi.fn();
		const base = snapshot("completed");
		const background = "turn-background";
		const value = {
			...base,
			turns: [...base.turns, { id: background, state: "completed" as const, requestedAt: at(30), startedAt: at(30), completedAt: at(40) }],
			items: [
				...base.items,
				{ ...inTurn(text("wake", 30, "user", "Reports since your previous turn:"), background), origin: "automation" as const } as ConversationItem,
				inTurn(launch("bg", 31, "Look at CI"), background),
			],
		};
		const chat = (openId?: string) => (
			<BubbleReplies.Provider value>
				<ChatWorkspace
					snapshot={value}
					sessionRole="orchestrator"
					orchestratorV2
					wakeTurnIds={new Set([background])}
					subagentPanel={{ container: openId ? tabBody : null, reveal: vi.fn(), onAvailableChange, tabs: { openId, open, onChange } }}
				/>
			</BubbleReplies.Provider>
		);
		const { container, rerender, unmount } = render(chat());
		expect(within(container).getByText(/I started 2 subagents/)).toBeInTheDocument();
		expect(within(container).queryByText(/Look at CI/)).not.toBeInTheDocument();
		expect(onAvailableChange).toHaveBeenLastCalledWith(false);
		expect(onChange.mock.lastCall![0].map((entry: { id: string; title: string }) => [entry.id, entry.title])).toEqual([
			["pages", "Audit: info pages"], ["tests", "Audit: testing gaps"], ["bg", "Look at CI"],
		]);

		await user.click(within(container).getByRole("button", { name: "Audit: testing gaps" }));
		expect(open).toHaveBeenCalledWith("tests");
		rerender(chat("tests"));
		const tab = within(tabBody);
		expect(tab.getByRole("heading", { name: "Audit: testing gaps" })).toBeInTheDocument();
		expect(tab.getByText("Ranked 5 tests to write first.")).toBeInTheDocument();
		expect(tab.queryByRole("button", { name: "All subagents" })).not.toBeInTheDocument();
		rerender(chat("bg"));
		expect(tab.getByRole("heading", { name: "Look at CI" })).toBeInTheDocument();

		unmount();
		expect(onChange).toHaveBeenLastCalledWith(undefined);
		tabBody.remove();
	});

	it("keeps an open subagent tab undecided until the chat's subagents are read", async () => {
		const onChange = vi.fn();
		const tabs = { openId: "older", open: vi.fn(), onChange };
		const panel = { container: null, reveal: vi.fn(), onAvailableChange: vi.fn(), tabs };
		let read: ReadonlyMap<string, SubagentSession> | undefined;
		const source = { useSessions: () => read } as unknown as SubagentSource;
		const chat = () => (
			<SubagentSourceContext.Provider value={{ ...source }}>
				<ChatWorkspace snapshot={snapshot("completed")} sessionRole="orchestrator" orchestratorV2 hasOlder subagentPanel={panel} />
			</SubagentSourceContext.Provider>
		);
		const { rerender } = render(chat());
		expect(onChange.mock.calls.every(([entries]) => entries === undefined)).toBe(true);

		read = new Map();
		rerender(chat());
		await waitFor(() => expect(onChange.mock.lastCall![0].map((entry: { id: string }) => entry.id)).toEqual(["pages", "tests"]));
	});

	it("opens a child in the Subagents panel and keeps it current as the child works", async () => {
		const user = userEvent.setup();
		const tabBody = document.createElement("div");
		document.body.append(tabBody);
		const reveal = vi.fn();
		const onAvailableChange = vi.fn();
		const host = (container: HTMLElement | null) => ({ container, reveal, onAvailableChange });
		const { rerender, unmount } = render(<ChatWorkspace snapshot={snapshot("running")} subagentPanel={host(null)} />);

		// The chat says it has subagents, so the inspector can offer the tab.
		expect(onAvailableChange).toHaveBeenLastCalledWith(true);

		openTeam();
		const row = screen.getByRole("button", { name: /Audit: info pages/ });
		expect(row).not.toHaveAttribute("aria-expanded");
		await user.click(row);
		expect(reveal).toHaveBeenCalledTimes(1);
		// Nothing opens inline: the conversation belongs to the panel.
		expect(screen.queryByText("Sent by the parent agent")).not.toBeInTheDocument();

		// The inspector mounts the tab body, and the panel opens on the child clicked.
		rerender(<ChatWorkspace snapshot={snapshot("running")} subagentPanel={host(tabBody)} />);
		const panel = within(tabBody);
		expect(panel.getByRole("heading", { name: "Audit: info pages" })).toBeInTheDocument();
		expect(panel.getByTestId("subagent-prompt")).toHaveTextContent("Read-only. Audit: info pages.");
		expect(panel.getByRole("button", { name: /Searched for 1 pattern · Read 1 file/ })).toBeInTheDocument();
		expect(panel.queryByRole("textbox")).not.toBeInTheDocument();

		// A step that lands later, after other rows, shows up in the open conversation.
		rerender(
			<ChatWorkspace
				snapshot={snapshot("running", [child("p3", 10, "tool-pages", "cd /repo; cat src/app/shipping/page.tsx")])}
				subagentPanel={host(tabBody)}
			/>,
		);
		expect(panel.getByRole("button", { name: /Searched for 1 pattern · Read 2 files/ })).toBeInTheDocument();

		await user.click(panel.getByRole("button", { name: "All subagents" }));
		expect(panel.getByRole("group", { name: "Working" })).toHaveTextContent("Audit: info pages");
		expect(panel.getByRole("group", { name: "Finished" })).toHaveTextContent("Audit: testing gaps");

		unmount();
		expect(onAvailableChange).toHaveBeenLastCalledWith(undefined);
		tabBody.remove();
	});

	it("does not name a child's running step as the parent's own in the turn's live row", () => {
		const childStep = { ...child("p3", 10, "tool-pages", "cd /repo; grep -rn returns src/app"), status: "running" as const };
		render(<ChatWorkspace snapshot={snapshot("running", [childStep])} />);

		// The child's row says what it is running; the parent is only waiting on it.
		openTeam();
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveTextContent("grep -rn returns src/app");
		expect(screen.getByTestId("live-working-label")).toBeInTheDocument();
		expect(screen.queryByTestId("live-working-task")).not.toBeInTheDocument();
	});

	// #6064: with the controller gone, a child's step left running is not work in progress.
	it("settles a child with a running step once the controller stops", async () => {
		const user = userEvent.setup();
		const childStep = { ...child("p3", 10, "tool-pages", "cd /repo; grep -rn returns src/app"), status: "running" as const };
		render(<ChatWorkspace snapshot={{ ...snapshot("running", [childStep]), controller: { state: "stopped" } }} />);

		expect(screen.getByText("The agent stopped before this turn finished")).toBeInTheDocument();
		expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument();
		const header = await screen.findByRole("button", { name: /2 subagents/ });
		expect(within(header).getByText("1 no report")).toBeInTheDocument();
		await user.click(header);
		const row = await screen.findByRole("button", { name: /Audit: info pages/ });
		expect(within(row).getByText("No report")).toBeInTheDocument();
		expect(screen.queryByRole("img", { name: "Working" })).not.toBeInTheDocument();
	});

	// Review on #7176: the group kept from the previous snapshot still read the controller as live.
	it("settles a settled turn's working child when only the controller changes to stopped", async () => {
		const childStep = { ...child("p3", 10, "tool-pages", "cd /repo; grep -rn returns src/app"), status: "running" as const };
		const settled = snapshot("completed", [childStep]);
		const { rerender } = render(<ChatWorkspace snapshot={settled} />);
		openTeam();
		expect(screen.getAllByRole("img", { name: "Working" }).length).toBeGreaterThan(0);

		rerender(<ChatWorkspace snapshot={{ ...settled, controller: { state: "stopped" } }} />);
		await waitFor(() => expect(screen.queryByRole("img", { name: "Working" })).not.toBeInTheDocument());
	});

	// Review on #7176: a search match in a child's step opened only the turn's Worked
	// for, so the row never mounted and the search fell back to the parent's turn.
	it("opens the owning child inline when search lands on one of its steps", async () => {
		const settled = snapshot("completed");
		const { rerender } = render(<ChatWorkspace snapshot={settled} />);
		rerender(<ChatWorkspace snapshot={settled} annotationNavigationRequest={{ id: "search:child", text: "faq", messageId: "prompt", activitySequence: 9 }} />);

		const log = screen.getByRole("log", { name: "Conversation" });
		await waitFor(() => expect(log.querySelector('[data-chat-activity-id="p2"]')).toHaveClass("chat-annotation-target"));
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveAttribute("aria-expanded", "true");
		expect(screen.queryByText("The referenced message could not be brought into view.")).not.toBeInTheDocument();
	});

	it("opens the owning child in the Subagents panel when search lands on one of its steps", async () => {
		const tabBody = document.createElement("div");
		document.body.append(tabBody);
		const reveal = vi.fn();
		const panelHost = { container: tabBody, reveal, onAvailableChange: vi.fn() };
		const settled = snapshot("completed");
		const { rerender, unmount } = render(<ChatWorkspace snapshot={settled} subagentPanel={panelHost} />);
		rerender(
			<ChatWorkspace
				snapshot={settled}
				subagentPanel={panelHost}
				annotationNavigationRequest={{ id: "search:panel", text: "faq", messageId: "prompt", activitySequence: 9 }}
			/>,
		);

		await waitFor(() => expect(tabBody.querySelector('[data-chat-activity-id="p2"]')).toHaveClass("chat-annotation-target"));
		expect(reveal).toHaveBeenCalledTimes(1);
		expect(within(tabBody).getByRole("heading", { name: "Audit: info pages" })).toBeInTheDocument();
		expect(screen.queryByText("The referenced message could not be brought into view.")).not.toBeInTheDocument();

		unmount();
		tabBody.remove();
	});

	it("keeps a subagent's logo on the harness that launched it after the session switches harness", () => {
		const switched: ConversationActivity = {
			kind: "activity", id: "switch", sequence: 30, revision: 0,
			activityKind: "system",
			status: "completed",
			summary: "Switched provider from claude-code to opencode",
			detail: { event: "provider_switch", sourceHarness: "claude-code", targetHarness: "opencode" },
			createdAt: at(30),
		};
		render(<ChatWorkspace snapshot={{ ...snapshot("completed", [switched]), harness: "opencode" }} />);

		openTeam();
		const logo = screen.getByRole("button", { name: /Audit: info pages/ }).querySelector("img");
		expect(logo).toHaveAttribute("src", claudeCodeLogo);
	});

	it("does not offer the panel when the chat has no subagents", () => {
		const onAvailableChange = vi.fn();
		const items: ConversationItem[] = [text("prompt", 1, "user", "Hi"), text("reply", 2, "assistant", "Hello.")];
		render(
			<ChatWorkspace
				snapshot={{ ...snapshot("completed"), items, latestSequence: items.length }}
				subagentPanel={{ container: null, reveal: vi.fn(), onAvailableChange }}
			/>,
		);
		expect(onAvailableChange).toHaveBeenLastCalledWith(false);
	});

	it("lists a subagent whose start is in older history", async () => {
		const items: ConversationItem[] = [text("prompt", 1, "user", "Hi"), text("reply", 2, "assistant", "Hello.")];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		queryClient.setQueryData([...workspaceQueryKeyForHost(), "subagents", chatFixtureEmpty.sessionId], [{
			id: "ao-9", kind: "subagent", displayName: "Review the cart", harness: "codex", status: "needs_input", displayStatus: "Needs input",
			isTerminated: false, createdAt: at(0), activity: { state: "waiting_input", lastActivityAt: at(1) },
		}]);
		const tabBody = document.createElement("div");
		document.body.append(tabBody);
		render(
			<QueryClientProvider client={queryClient}>
				<ChatWorkspace
					snapshot={{ ...snapshot("completed"), items, latestSequence: items.length }}
					hasOlder
					subagentPanel={{ container: tabBody, reveal: vi.fn(), onAvailableChange: vi.fn() }}
				/>
			</QueryClientProvider>,
		);
		expect(await within(tabBody).findByRole("button", { name: /Review the cart/ })).toBeInTheDocument();
		tabBody.remove();
	});
});
