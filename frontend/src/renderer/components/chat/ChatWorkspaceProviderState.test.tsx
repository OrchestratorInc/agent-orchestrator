import userEvent from "@testing-library/user-event";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import {
	chatFixture,
	chatFixtureMcpFailed,
	chatFixtureReauth,
	chatFixtureRerouted,
	chatFixtureThreadError,
} from "../../lib/chat-fixture";
import type { ConversationSnapshot } from "../../types/conversation";
import { renderChat as render } from "../../test/render-chat";

// The surface-level wiring: which snapshot fields produce which chrome, and — the part
// that is easy to get wrong — which combinations stay quiet.

const MODELS = [
	{ id: "gpt-5.6-terra", displayName: "gpt-5.6-terra", default: true },
	{ id: "gpt-5.6-terra-mini", displayName: "gpt-5.6-terra-mini", default: false },
];

function withoutPendingApproval(snapshot: ConversationSnapshot): ConversationSnapshot {
	return {
		...snapshot,
		items: snapshot.items.filter(
			(item) =>
				!(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"),
		),
	};
}

describe("reasoning", () => {
	it("keeps provider reasoning out of the conversation chrome", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(screen.queryByText(/Reading the worktree first/)).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Reasoning/ })).not.toBeInTheDocument();
	});
});

describe("plan", () => {
	it("renders the turn's plan as one checklist", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(screen.getByRole("region", { name: "Agent plan" })).toBeInTheDocument();
		expect(screen.getByText("Run the backend tests")).toBeInTheDocument();
	});

	// The daemon writes the plan twice — on the turn and as a row — from one event. Both
	// rendered would be the same list twice in the same turn.
	it("does not also render the plan row the turn already carries", () => {
		const withPlanRow: ConversationSnapshot = {
			...chatFixture,
			items: [
				...chatFixture.items,
				{
					kind: "activity",
					id: "plan-row",
					turnId: "turn-2",
					sequence: 20,
					revision: 0,
					activityKind: "plan",
					status: "running",
					summary: "Updated plan",
					detail: {
						event: "plan",
						steps: [{ text: "Run the backend tests", status: "in_progress" }],
					},
					createdAt: new Date().toISOString(),
				},
			],
			latestSequence: 20,
		};
		render(<ChatWorkspace snapshot={withPlanRow} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(1);
	});

	// The group's identity is reused across polls to keep the memo boundary from
	// re-rendering finished history. A plan and a diff are current state the daemon
	// overwrites while the turn's items stay put, so they have to take part in that
	// comparison — otherwise a checklist stops ticking until something else changes.
	it("ticks a step off on the next poll even though the items did not change", () => {
		const before = chatFixture;
		const { rerender } = render(<ChatWorkspace snapshot={before} />);
		expect(screen.getByLabelText("Run the backend tests — in progress")).toBeInTheDocument();

		const after: ConversationSnapshot = structuredClone(before);
		after.turns = after.turns.map((turn) =>
			turn.plan
				? {
						...turn,
						plan: {
							...turn.plan,
							steps: turn.plan.steps.map((step) =>
								step.text === "Run the backend tests"
									? { ...step, status: "completed" as const }
									: step,
							),
						},
					}
				: turn,
		);
		rerender(<ChatWorkspace snapshot={after} />);

		expect(screen.getByLabelText("Run the backend tests — done")).toBeInTheDocument();
	});

	// Claude keeps one task list for the session and re-sends it into every later turn.
	// Each prompt keeps its own copy where it ran, so a finished plan stays with the
	// prompt that made it. A later turn's copy leaves out the steps an earlier turn
	// already finished: those are the earlier turn's work, not this turn's plan.
	it("keeps each turn's copy of a list that spans turns, without steps an earlier turn finished", () => {
		const current = chatFixture.turns[1]!.plan!;
		const spanning: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				plan:
					turn.id === "turn-1"
						? {
								spansTurns: true,
								superseded: true,
								steps: [
									{ text: "Sketch the schema", status: "completed" as const },
									{ text: current.steps[0]!.text, status: "completed" as const },
								],
							}
						: { ...current, spansTurns: true },
			})),
		};
		render(<ChatWorkspace snapshot={spanning} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
		// The first turn finished its plan, so it folds to its count.
		expect(screen.getByText("2/2")).toBeInTheDocument();
		// The second turn shows only the three steps it still had to do.
		expect(screen.getByText("0/3")).toBeInTheDocument();
		expect(screen.getByLabelText("Run the backend tests — in progress")).toBeInTheDocument();
		expect(screen.queryByLabelText(`${current.steps[0]!.text} — done`)).not.toBeInTheDocument();
	});

	// Prompts reuse step names. A step the earlier turn finished hides one copy only,
	// so the later turn's own step of the same name still shows.
	it("keeps a later turn's own step that shares a name with one an earlier turn finished", () => {
		const done = (text: string) => ({ text, status: "completed" as const });
		const repeated: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan:
					turn.id === "turn-1"
						? { spansTurns: true, superseded: true, steps: [done("Add apples"), done("Print the file")] }
						: { spansTurns: true, steps: [done("Add apples"), done("Print the file"), done("Add pears"), done("Print the file")] },
			})),
		};
		render(<ChatWorkspace snapshot={repeated} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
		expect(screen.getAllByText("2/2")).toHaveLength(2);
	});

	// Every Claude list spans turns, so with older history unloaded a settled turn's
	// list may be the first one or may carry earlier steps. It shows in full until
	// the older page loads rather than vanishing once its turn ends.
	it("shows the oldest loaded turn's list in full while older history is unloaded", () => {
		const current = chatFixture.turns[1]!.plan!;
		const truncated: ConversationSnapshot = {
			...chatFixture,
			hasMoreBefore: true,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan: turn.id === "turn-1" ? undefined : { ...current, spansTurns: true },
			})),
		};
		render(<ChatWorkspace snapshot={truncated} />);
		expect(screen.getByRole("region", { name: "Agent plan" })).toBeInTheDocument();
		expect(screen.getByText(`1/${current.steps.length}`)).toBeInTheDocument();
	});

	// Claude can keep working after its turn ends (a background job finishing). That
	// work belongs to no turn, so its task list arrives as a row, one per run of such
	// work. Only the newest copy is current: neither the turn's older copy nor an
	// earlier run's may show.
	it("shows a list revised after its turn ended once, at its newest state", () => {
		const current = chatFixture.turns[1]!.plan!;
		const planRow = (id: string, sequence: number, done: number, superseded: boolean) => ({
			kind: "activity" as const,
			id,
			sequence,
			revision: 0,
			activityKind: "plan" as const,
			status: "completed" as const,
			summary: "",
			detail: {
				event: "plan" as const,
				spansTurns: true,
				superseded,
				steps: current.steps.map((step, index) => ({
					text: step.text,
					status: index < done ? ("completed" as const) : ("pending" as const),
				})),
			},
			createdAt: new Date().toISOString(),
		});
		const afterTurn: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) =>
				turn.id === "turn-2"
					? { ...turn, state: "completed", plan: { ...current, spansTurns: true, superseded: true } }
					: turn,
			),
			items: [...chatFixture.items, planRow("plan-late-1", 21, 3, true), planRow("plan-late-2", 22, 4, false)],
			latestSequence: 22,
		};
		render(<ChatWorkspace snapshot={afterTurn} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(1);
		expect(screen.getByText("4/4")).toBeInTheDocument();
	});

	// Work after the last turn ended arrives as a row carrying the whole list. Steps an
	// earlier turn's own card already shows are not repeated in it.
	it("leaves an earlier turn's finished steps out of a list revised after the turns ended", () => {
		const done = (text: string) => ({ text, status: "completed" as const });
		const late: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan:
					turn.id === "turn-1"
						? { spansTurns: true, superseded: true, steps: [done("Read the logs")] }
						: { spansTurns: true, superseded: true, steps: [done("Read the logs"), done("Fix the build")] },
			})),
			items: [
				...chatFixture.items,
				{
					kind: "activity" as const,
					id: "plan-late",
					sequence: 21,
					revision: 0,
					activityKind: "plan" as const,
					status: "completed" as const,
					summary: "",
					detail: { event: "plan" as const, spansTurns: true, steps: [done("Read the logs"), done("Fix the build"), done("Ship it")] },
					createdAt: new Date().toISOString(),
				},
			],
			latestSequence: 21,
		};
		render(<ChatWorkspace snapshot={late} />);
		// turn-1's own card, and the late row without the step that card shows. turn-2's
		// copy is superseded by the row, so the row keeps the step turn-2 finished.
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
		expect(screen.getByText("1/1")).toBeInTheDocument();
		expect(screen.getByText("2/2")).toBeInTheDocument();
	});

	// The daemon marks a step a turn saw unfinished. A step the earlier turn finished
	// that this turn reopened and finished again is this turn's work too.
	it("keeps a step the later turn reopened and finished again", () => {
		const done = (text: string, worked?: boolean) => ({ text, status: "completed" as const, ...(worked ? { worked } : {}) });
		const reopened: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan:
					turn.id === "turn-1"
						? { spansTurns: true, superseded: true, steps: [done("Read the logs"), done("Run the tests")] }
						: { spansTurns: true, steps: [done("Read the logs"), done("Run the tests", true), done("Fix lint", true)] },
			})),
		};
		render(<ChatWorkspace snapshot={reopened} />);
		// turn-1 shows its two steps; turn-2 its reopened run of the tests and the lint fix.
		expect(screen.getAllByText("2/2")).toHaveLength(2);
	});

	// A run between two turns finished a step, and the next turn superseded its copy.
	// The run keeps its own card, and the next turn does not claim that step.
	it("keeps a run's part of the list between turns, and leaves it out of the next turn", () => {
		const done = (text: string) => ({ text, status: "completed" as const });
		const between: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan:
					turn.id === "turn-1"
						? { spansTurns: true, superseded: true, steps: [done("Read the logs")] }
						: { spansTurns: true, steps: [done("Read the logs"), done("Fix the build"), done("Ship it")] },
			})),
			// Snapshots arrive in sequence order; the row sits between the two turns.
			items: [
				...chatFixture.items,
				{
					kind: "activity" as const,
					id: "plan-between",
					sequence: 6.5,
					revision: 0,
					activityKind: "plan" as const,
					status: "completed" as const,
					summary: "",
					detail: { event: "plan" as const, spansTurns: true, superseded: true, steps: [done("Read the logs"), done("Fix the build")] },
					createdAt: new Date().toISOString(),
				},
			].sort((a, b) => a.sequence - b.sequence),
		};
		render(<ChatWorkspace snapshot={between} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(3);
		expect(screen.getAllByText("1/1")).toHaveLength(3);
	});

	// A run between turns that only re-sent the previous turn's finished steps has
	// nothing of its own; its now-empty group must not reach the transcript.
	it("draws nothing for a run between turns that only repeated finished steps", () => {
		const done = (text: string) => ({ text, status: "completed" as const });
		const repeated: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				state: "completed" as const,
				plan:
					turn.id === "turn-1"
						? { spansTurns: true, superseded: true, steps: [done("Read the logs")] }
						: { spansTurns: true, steps: [done("Read the logs"), done("Ship it")] },
			})),
			items: [
				...chatFixture.items,
				{
					kind: "activity" as const,
					id: "plan-repeat",
					sequence: 6.5,
					revision: 0,
					activityKind: "plan" as const,
					status: "completed" as const,
					summary: "",
					detail: { event: "plan" as const, spansTurns: true, superseded: true, steps: [done("Read the logs")] },
					createdAt: new Date().toISOString(),
				},
			].sort((a, b) => a.sequence - b.sequence),
		};
		render(<ChatWorkspace snapshot={repeated} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
	});

	// Provider turns AO never correlated each carry their own plan row. Without the
	// cross-turn flag those are separate plans, not revisions of one, so each shows.
	it("keeps each plan row that is not a copy of a cross-turn list", () => {
		const orphanRow = (id: string, sequence: number, text: string) => ({
			kind: "activity" as const,
			id,
			sequence,
			revision: 0,
			activityKind: "plan" as const,
			status: "completed" as const,
			summary: "Updated plan",
			detail: { event: "plan" as const, steps: [{ text, status: "completed" as const }] },
			createdAt: new Date().toISOString(),
		});
		const separate: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({ ...turn, plan: undefined })),
			items: [...chatFixture.items, orphanRow("orphan-1", 21, "Read the logs"), orphanRow("orphan-2", 22, "Fix the build")],
			latestSequence: 22,
		};
		render(<ChatWorkspace snapshot={separate} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
	});

	// A turn that failed or was stopped is not working on anything, so the step it
	// left unfinished must not look busy.
	it.each(["failed", "interrupted", "completed"] as const)(
		"stops the step spinner once the turn has %s",
		(state) => {
			const ended: ConversationSnapshot = {
				...chatFixture,
				turns: chatFixture.turns.map((turn) => (turn.id === "turn-2" ? { ...turn, state } : turn)),
			};
			const { container } = render(<ChatWorkspace snapshot={ended} />);
			expect(screen.getByLabelText("Run the backend tests — in progress")).toBeInTheDocument();
			const arc = container.querySelector("[data-turn-plan] .animate-spin");
			expect(arc).toHaveClass("opacity-0");
			expect(arc).not.toHaveAttribute("data-turning");
		},
	);

	it("keeps the step spinner while the turn runs", () => {
		const { container } = render(<ChatWorkspace snapshot={chatFixture} />);
		expect(container.querySelector("[data-turn-plan] .animate-spin")).not.toHaveClass("opacity-0");
	});

	it("keeps a separate plan on each turn when the plans are per turn", () => {
		const current = chatFixture.turns[1]!.plan!;
		const perTurn: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({
				...turn,
				plan: turn.id === "turn-1" ? { steps: [{ text: "Read the store", status: "completed" }] } : current,
			})),
		};
		render(<ChatWorkspace snapshot={perTurn} />);
		expect(screen.getAllByRole("region", { name: "Agent plan" })).toHaveLength(2);
	});

	// A plan whose turn AO never correlated — one from before this controller started.
	it("still renders a plan row whose turn carries none", () => {
		const orphan: ConversationSnapshot = {
			...chatFixture,
			turns: chatFixture.turns.map((turn) => ({ ...turn, plan: undefined })),
			items: [
				...chatFixture.items,
				{
					kind: "activity",
					id: "plan-orphan",
					sequence: 21,
					revision: 0,
					activityKind: "plan",
					status: "running",
					summary: "Updated plan",
					detail: { event: "plan", steps: [{ text: "Resumed plan step", status: "pending" }] },
					createdAt: new Date().toISOString(),
				},
			],
			latestSequence: 21,
		};
		render(<ChatWorkspace snapshot={orphan} />);
		expect(screen.getByText("Resumed plan step")).toBeInTheDocument();
	});
});

describe("provider state chrome", () => {
	// The notice never repeats the provider's error; the timeline already shows it once.
	const expiredNotice = "Your Codex login has expired. Log in again to keep using this chat.";

	it.each(["completion", "notification", "both"])("keeps the %s failure in chat while preserving sign-in guidance", (source) => {
		const reason = "Provider access denied.\n\nContact your administrator.";
		const snapshot: ConversationSnapshot = {
			...chatFixtureReauth,
			account: { ...chatFixtureReauth.account, reauthReason: reason },
			turns: chatFixtureReauth.turns.map((turn) =>
				turn.id === "turn-2" ? { ...turn, state: "failed", errorMessage: source === "notification" ? undefined : reason } : turn,
			),
			items: [
				...chatFixtureReauth.items.filter(
					(item) => !(item.kind === "activity" && item.detail?.event === "auth.reauth_required"),
				),
				{
					kind: "activity",
					id: "transient-provider-failure",
					turnId: "turn-2",
					sequence: chatFixtureReauth.latestSequence + 1,
					revision: 1,
					activityKind: "system",
					status: "failed",
					summary: "Provider access denied.",
					detail: { event: "provider.failure", text: "Contact your administrator." },
					createdAt: "2026-08-03T00:00:00Z",
				},
				{
					kind: "activity",
					id: "earlier-recovered-warning",
					turnId: "turn-2",
					sequence: chatFixtureReauth.latestSequence + 2,
					revision: 1,
					activityKind: "system",
					status: "completed",
					summary: "Earlier recovered warning",
					detail: { event: "provider.failure" },
					createdAt: "2026-08-03T00:00:00Z",
				},
			],
			latestSequence: chatFixtureReauth.latestSequence + 2,
		};
		if (source !== "completion") {
			snapshot.items.push({
				kind: "activity", id: "terminal-error", turnId: "turn-2",
				sequence: ++snapshot.latestSequence, revision: 1,
				activityKind: "error", status: "failed", summary: reason,
				createdAt: "2026-08-03T00:00:00Z",
			});
		}
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		for (const trigger of screen.getAllByRole("button", { name: /Worked for/ })) {
			fireEvent.click(trigger);
		}
		expect(screen.getByText(expiredNotice)).toBeInTheDocument();
		expect(screen.getAllByText(/Provider access denied/)).toHaveLength(1);
		expect(screen.getByText(/Contact your administrator/)).toBeInTheDocument();
		expect(screen.getByText("Earlier recovered warning")).toBeInTheDocument();

		rerender(<ChatWorkspace snapshot={structuredClone(snapshot)} />);
		expect(screen.getByText(expiredNotice)).toBeInTheDocument();
		expect(screen.getAllByText(/Provider access denied/)).toHaveLength(1);

		rerender(
			<ChatWorkspace
				snapshot={{ ...snapshot, account: { ...snapshot.account, reauthReason: "Session expired." } }}
			/>,
		);
		expect(screen.getAllByText(/Provider access denied/)).toHaveLength(1);
		expect(screen.getByText(expiredNotice)).toBeInTheDocument();
	});

	it("keeps credential recovery available when the failure is not in loaded history", () => {
		render(<ChatWorkspace snapshot={chatFixtureReauth} />);
		expect(screen.getByText(expiredNotice)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Log in again" })).toBeInTheDocument();
	});

	it("reports a provider-side thread fault while the controller is healthy", () => {
		render(<ChatWorkspace snapshot={chatFixtureThreadError} />);
		expect(screen.getByText(/thread hit an internal error/i)).toBeInTheDocument();
		// The controller banner is a separate claim and must not appear for this.
		expect(screen.queryByText(/agent controller stopped/i)).not.toBeInTheDocument();
	});

	it("notes tool servers that did not start, without a reload control", () => {
		render(<ChatWorkspace snapshot={chatFixtureMcpFailed} />);
		expect(screen.getByText("Playwright, Postgres didn’t start. Continuing without them.").closest("[role=status]")).not.toBeNull();
		expect(screen.queryByRole("button", { name: /Reload/ })).not.toBeInTheDocument();
	});

	it("says nothing about tool servers when they all started", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(screen.queryByText(/didn’t start/)).not.toBeInTheDocument();
	});

	it("does not use up the note while the chat panel is behind another tab", () => {
		const snapshot = { ...chatFixtureMcpFailed, sessionId: "ao-mcp-hidden" };
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} workspaceActiveTabKey="file:README.md" />);
		expect(screen.queryByText(/didn’t start/)).not.toBeInTheDocument();
		rerender(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByText("Playwright, Postgres didn’t start. Continuing without them.")).toBeInTheDocument();
	});
});

describe("model reroute", () => {
	it("names what answered rather than what was asked for", () => {
		render(
			<ChatWorkspace
				snapshot={withoutPendingApproval(chatFixtureRerouted)}
				models={MODELS}
				onChooseSettings={vi.fn()}
			/>,
		);
		// The control the user reads to know which model is in play now names the model
		// that replied, and says whose place it took.
		const trigger = screen.getByRole("button", {
			name: "Model and reasoning effort for the next turn",
		});
		expect(trigger.getAttribute("title")).toMatch(
			/answered with gpt-5\.6-terra-mini instead of gpt-5\.6-terra/,
		);
		expect(screen.queryByLabelText(/Substituted for/)).not.toBeInTheDocument();
	});

	it("leaves the reroute out of the timeline", () => {
		render(
			<ChatWorkspace
				snapshot={chatFixtureRerouted}
				models={MODELS}
				onChooseSettings={vi.fn()}
			/>,
		);
		for (const trigger of screen.getAllByRole("button", { name: /Worked for/ })) {
			fireEvent.click(trigger);
		}
		expect(
			screen.queryByText(/The requested model is at capacity for this account tier/),
		).not.toBeInTheDocument();
		expect(screen.queryByText(/Answered by/)).not.toBeInTheDocument();
	});

	it("keeps naming the chosen model when nothing was substituted", () => {
		render(
			<ChatWorkspace
				snapshot={withoutPendingApproval(chatFixture)}
				models={MODELS}
				onChooseSettings={vi.fn()}
			/>,
		);
		expect(screen.getByText(/gpt-5\.6-terra/)).toBeInTheDocument();
		expect(screen.queryByLabelText(/Substituted for/)).not.toBeInTheDocument();
	});
});


describe("empty project session permissions", () => {
	it.each(["orchestrator", "worker"] as const)("exposes permissions and project remembering for an empty %s", async (role) => {
		const user = userEvent.setup();
		const remember = vi.fn();
		render(<ChatWorkspace sessionRole={role} snapshot={{ ...chatFixture, items: [], turns: [],
			controller: { state: "ready" }, settings: { approvalMode: "default" } }}
			onChooseSettings={vi.fn()} onRememberPermissions={remember} />);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(picker).toBeEnabled();
		await user.click(picker);
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("default");
	});
});
