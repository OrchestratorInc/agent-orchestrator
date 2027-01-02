/**
 * The per-turn retry control for a failed turn.
 *
 * Retry is the inverse of rollback: it re-dispatches a failed turn's durable
 * prompt as a NEW turn instead of discarding the exchange. What is asserted is
 * behaviour a user would notice: the control appears only on an eligible failed
 * turn, and the turn id that reaches the daemon is the one that was clicked.
 */

import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import { BubbleReplies } from "./ChatTimelineItems";
import { chatFixture } from "../../lib/chat-fixture";
import type { ConversationItem, ConversationSnapshot } from "../../types/conversation";
import { renderChat as render } from "../../test/render-chat";
import { useUiStore } from "../../stores/ui-store";

/** A conversation with one failed turn and nothing in flight. */
function failedSnapshot(): ConversationSnapshot {
	return {
		...chatFixture,
		controller: { state: "ready" },
		turns: chatFixture.turns.map((turn) =>
			turn.id === "turn-1"
				? {
						...turn,
						state: "failed" as const,
						completedAt: turn.requestedAt,
						errorMessage: "stream disconnected before completion",
					}
				: turn.state === "running"
					? { ...turn, state: "completed" as const, completedAt: turn.requestedAt }
					: turn,
		),
	};
}

function limitedSnapshot(autoResume = false): ConversationSnapshot {
	const snapshot = failedSnapshot();
	snapshot.turns = snapshot.turns.filter((turn) => turn.id === "turn-1").map((turn) => ({
		...turn,
		errorMessage: "You've hit your session limit",
		hasHumanPrompt: true,
		usageLimit: { resetsAt: new Date(Date.now() + 60_000).toISOString(), autoResume },
	}));
	snapshot.items = snapshot.items.filter((item) => item.turnId === "turn-1");
	return snapshot;
}

describe("ChatWorkspace retry", () => {
	it("offers opt-in auto-resume next to the composer for the latest limited prompt", async () => {
		const setAutoResume = vi.fn();
		render(<ChatWorkspace snapshot={limitedSnapshot()} retryControl={{ retry: vi.fn(), setAutoResume }} />);
		expect(screen.queryByText("The agent ran into a problem")).toBeNull();
		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(setAutoResume).toHaveBeenCalledWith("turn-1", true);
	});

	it("cancels durable auto-resume for that same source turn", async () => {
		const setAutoResume = vi.fn();
		render(<ChatWorkspace snapshot={limitedSnapshot(true)} retryControl={{ retry: vi.fn(), setAutoResume }} />);
		await userEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(setAutoResume).toHaveBeenCalledWith("turn-1", false);
	});

	it.each([
		{ autoResume: false, action: "Resume" },
		{ autoResume: true, action: "Cancel auto-resume" },
	])("keeps $action available when pagination omits the prompt", async ({ autoResume, action }) => {
		const snapshot = limitedSnapshot(autoResume);
		snapshot.turns[0]!.usageLimit!.resetsAt = autoResume ? new Date(Date.now() - 1_000).toISOString() : undefined;
		snapshot.items = snapshot.items.filter((item) => item.kind !== "message" || item.role !== "user");
		snapshot.hasMoreBefore = true;
		snapshot.oldestSequence = 2;
		const retry = vi.fn();
		const setAutoResume = vi.fn();
		const loadOlder = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry, setAutoResume }} hasOlder onLoadOlder={loadOlder} />);

		expect(screen.getByRole("button", { name: action })).toBeEnabled();
		await userEvent.click(screen.getByRole("button", { name: action }));
		if (autoResume) expect(setAutoResume).toHaveBeenCalledWith("turn-1", false);
		else expect(retry).toHaveBeenCalledWith("turn-1");
		expect(loadOlder).not.toHaveBeenCalled();
	});

	function limitedEventSnapshot(): ConversationSnapshot {
		const snapshot = limitedSnapshot();
		snapshot.turns[0] = { ...snapshot.turns[0]!, hasHumanPrompt: false, hasEventPrompt: true };
		snapshot.items = snapshot.items.map((item): ConversationItem => item.kind === "message" && item.role === "user"
			? { ...item, origin: "automation" } : item);
		return snapshot;
	}

	it("offers auto-resume for the latest limited turn an event started", async () => {
		const setAutoResume = vi.fn();
		render(<ChatWorkspace snapshot={limitedEventSnapshot()} retryControl={{ retry: vi.fn(), setAutoResume }} />);
		await userEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(setAutoResume).toHaveBeenCalledWith("turn-1", true);
	});

	it("says the limit in a bot's chat when the limited turn holds nothing it shows", () => {
		const snapshot = limitedEventSnapshot();
		snapshot.items = [];
		const { unmount } = render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />);
		expect(screen.getByText("Usage limit reached")).toBeInTheDocument();
		unmount();
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />
			</BubbleReplies.Provider>,
		);
		expect(screen.getByText("I've reached my usage limit, so I can't reply right now.")).toBeInTheDocument();
		expect(screen.getByText("You've hit your session limit")).toBeInTheDocument();
	});

	it("resumes a limited turn an event started when the reset is unknown", async () => {
		const snapshot = limitedEventSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		const retry = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry }} />);
		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(retry).toHaveBeenCalledWith("turn-1");
	});

	it("resumes on the agent picked in the composer instead of replaying on the limited one", async () => {
		const snapshot = limitedEventSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		const retry = vi.fn();
		const resumeOnPick = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry, resumeOnPick }} />);
		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(resumeOnPick).toHaveBeenCalledWith("turn-1");
		expect(retry).not.toHaveBeenCalled();
	});

	it("resumes a limited turn while follow-ups wait in the queue", async () => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		snapshot.turns.push({ id: "queued", state: "queued", requestedAt: new Date().toISOString() });
		const retry = vi.fn();
		const { unmount } = render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry }} />);
		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(retry).toHaveBeenCalledWith("turn-1");
		unmount();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), resumeOnPick: vi.fn() }} />);
		expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
	});

	it("hands off the held request while the limited agent's settings are unconfirmed", async () => {
		const snapshot = { ...limitedSnapshot(), settingsUnconfirmed: true };
		snapshot.turns.push({ id: "queued", state: "queued", requestedAt: new Date().toISOString() });
		const retryControl = { retry: vi.fn(), resumeOn: "Claude Code", resumeOnPick: vi.fn(), setAutoResume: vi.fn() };
		render(<ChatWorkspace snapshot={snapshot} retryControl={retryControl} />);
		await userEvent.click(screen.getByRole("button", { name: "Resume on Claude Code" }));
		expect(retryControl.resumeOnPick).toHaveBeenCalledWith("turn-1");
		expect(retryControl.retry).not.toHaveBeenCalled();
		expect(retryControl.setAutoResume).not.toHaveBeenCalled();
	});

	it("blocks retry on an unconfirmed model without blocking cancellation", () => {
		const snapshot = limitedSnapshot(true);
		const retryControl = { retry: vi.fn(), resumeOn: "Mini", setAutoResume: vi.fn() };
		const view = render(<ChatWorkspace snapshot={{ ...snapshot, settingsUnconfirmed: true }} retryControl={retryControl} />);
		expect(screen.getByRole("button", { name: "Resume on Mini" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		const model = { id: "model", name: "Model", type: "select" as const, currentValue: "mini", choices: [] };
		view.rerender(<ChatWorkspace snapshot={snapshot} configOptions={[{ ...model, unconfirmed: true }]} retryControl={retryControl} />);
		expect(screen.getByRole("button", { name: "Resume on Mini" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		view.rerender(<ChatWorkspace snapshot={snapshot} configOptions={[model]} retryControl={retryControl} />);
		expect(screen.getByRole("button", { name: "Resume on Mini" })).toBeEnabled();
	});

	it.each([true, false])("can opt in at reset while manual retry waits for settings (pending %s)", async (pending) => {
		const snapshot = { ...limitedSnapshot(), settingsUnconfirmed: !pending };
		const retryControl = { retry: vi.fn(), resumeOn: "Mini", setAutoResume: vi.fn() };
		render(<ChatWorkspace snapshot={snapshot} retryControl={retryControl} configOptionPending={pending} />);
		expect(screen.getByRole("button", { name: "Resume on Mini" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(retryControl.setAutoResume).toHaveBeenCalledWith("turn-1", true);
		expect(retryControl.retry).not.toHaveBeenCalled();
	});

	it("can schedule recovery at reset while follow-ups wait in the queue", async () => {
		const snapshot = limitedSnapshot();
		snapshot.turns.push({ id: "queued", state: "queued", requestedAt: new Date().toISOString() });
		const setAutoResume = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume }} />);
		await userEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(setAutoResume).toHaveBeenCalledWith("turn-1", true);
	});

	it("offers nothing on an event's limited turn once a newer turn ran", () => {
		const snapshot = limitedEventSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		snapshot.turns.push({ id: "later", state: "completed", requestedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />);
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Auto-resume at reset" })).toBeNull();
	});

	it("does not offer usage-limit recovery without a durable human or event prompt", () => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.hasHumanPrompt = false;
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		snapshot.items = snapshot.items.map((item): ConversationItem => item.kind === "message" && item.role === "user"
			? { ...item, origin: "automation" } : item);
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />);

		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Auto-resume at reset" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel auto-resume" })).toBeNull();
	});

	it("keeps an earlier limited turn resumable when pagination omits its prompt", async () => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		snapshot.items = snapshot.items.filter((item) => item.kind !== "message" || item.role !== "user");
		snapshot.hasMoreBefore = true;
		snapshot.oldestSequence = 2;
		snapshot.turns.push({ id: "later", state: "completed", requestedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
		const retry = vi.fn();
		const loadOlder = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry }} hasOlder onLoadOlder={loadOlder} />);

		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(retry).toHaveBeenCalledWith("turn-1");
		expect(loadOlder).not.toHaveBeenCalled();
	});

	it.each([
		{ agentResuming: true },
		{ controllerTransitioning: true },
		{ busy: true },
		{ agentInputDisabled: true },
		{ newWorkDisabled: true },
	])("keeps overdue cancellation available while new work is unavailable: %j", async (props) => {
		const snapshot = limitedSnapshot(true);
		snapshot.turns[0]!.usageLimit!.resetsAt = new Date(Date.now() - 1_000).toISOString();
		const setAutoResume = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume }} {...props} />);

		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		expect(screen.getByText("Auto-resume is waiting to retry.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(setAutoResume).toHaveBeenCalledWith("turn-1", false);
	});

	it("leaves a chat whose limit has reset to its composer", () => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = new Date(Date.now() - 1_000).toISOString();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />);
		expect(screen.queryByTestId("usage-limit-notice")).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
	});

	it("resumes the original prompt when the reset is unknown", async () => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = undefined;
		const retry = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry, error: "The previous resume request failed", turnId: "turn-1" }} />);
		expect(screen.getByRole("alert")).toHaveTextContent("The previous resume request failed");
		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(retry).toHaveBeenCalledWith("turn-1");
	});

	it.each([
		{ resetInMs: -1_000, resumable: false },
		{ resetInMs: 60_000, resumable: false },
		{ resetInMs: undefined, resumable: true },
	])("preserves older limited-prompt recovery and refusal after later work: %j", async ({ resetInMs, resumable }) => {
		const snapshot = limitedSnapshot();
		snapshot.turns[0]!.usageLimit!.resetsAt = resetInMs === undefined ? undefined : new Date(Date.now() + resetInMs).toISOString();
		snapshot.turns.push({ id: "later", state: "completed", requestedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
		const retry = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry, error: "Could not retry the earlier prompt", turnId: "turn-1" }} />);

		expect(screen.getByRole("alert")).toHaveTextContent("Could not retry the earlier prompt");
		expect(screen.queryByRole("button", { name: "Auto-resume at reset" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Cancel auto-resume" })).toBeNull();
		if (resumable) {
			await userEvent.click(screen.getByRole("button", { name: "Resume" }));
			expect(retry).toHaveBeenCalledWith("turn-1");
		} else {
			expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
		}
	});

	it("keeps limit history but hides resume actions after a later turn continues", () => {
		const snapshot = limitedSnapshot();
		snapshot.turns.push({ id: "continued", state: "running", requestedAt: new Date().toISOString() });
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn(), setAutoResume: vi.fn() }} />);
		expect(screen.queryByRole("button", { name: "Auto-resume at reset" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
	});

	it("asks the other owner to close it before retrying", async () => {
		const retry = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixture, controller: { state: "stopped" } }}
				onResumeAgent={retry}
				resumeError="Reworded by the daemon"
				resumeOpenElsewhere
			/>,
		);
		expect(screen.getByText("This is open elsewhere")).toBeVisible();
		expect(screen.getByText("Close it there to continue here. Codex can keep a closed chat for a while. Orchestrator checks again every 30 seconds.")).toBeVisible();
		const button = screen.getByRole("button", { name: /^Retry$/ });
		expect(button).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
		await userEvent.click(button);
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("reads open elsewhere from the flag, not the message text", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixture, controller: { state: "stopped" } }}
				onResumeAgent={vi.fn()}
				resumeError="this is open elsewhere; close it there to continue here"
				resumeOpenElsewhere={false}
			/>,
		);
		expect(screen.queryByText("This is open elsewhere")).not.toBeInTheDocument();
		expect(screen.getByText("this is open elsewhere; close it there to continue here")).toBeVisible();
	});

	it("stops checking once the agent is running again", () => {
		vi.useFakeTimers();
		try {
			const retry = vi.fn();
			render(
				<ChatWorkspace
					snapshot={{ ...chatFixture, controller: { state: "ready" } }}
					onResumeAgent={retry}
					resumeError="this is open elsewhere; close it there to continue here"
					resumeOpenElsewhere
				/>,
			);
			act(() => vi.advanceTimersByTime(60_000));
			expect(retry).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps checking while another app holds the chat", () => {
		vi.useFakeTimers();
		try {
			const retry = vi.fn();
			render(
				<ChatWorkspace
					snapshot={{ ...chatFixture, harness: "claude-code", controller: { state: "stopped" } }}
					onResumeAgent={retry}
					resumeError="this is open elsewhere; close it there to continue here"
					resumeOpenElsewhere
				/>,
			);
			expect(screen.getByText("Close it there to continue here. Orchestrator checks again every 30 seconds.")).toBeVisible();
			act(() => vi.advanceTimersByTime(29_000));
			expect(retry).not.toHaveBeenCalled();
			act(() => vi.advanceTimersByTime(1_000));
			return Promise.resolve().then(() => expect(retry).toHaveBeenCalledTimes(1));
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops checking once the notice is hidden", () => {
		vi.useFakeTimers();
		try {
			const retry = vi.fn();
			const props = {
				snapshot: { ...chatFixture, harness: "claude-code", controller: { state: "stopped" as const } },
				onResumeAgent: retry,
				resumeError: "this is open elsewhere; close it there to continue here",
				resumeOpenElsewhere: true,
			};
			const { rerender } = render(<ChatWorkspace {...props} />);
			act(() => vi.advanceTimersByTime(10_000));
			// Archived mid-wait: only sending restores it, never the timer.
			rerender(<ChatWorkspace {...props} savedCopy />);
			act(() => vi.advanceTimersByTime(60_000));
			return Promise.resolve().then(() => expect(retry).not.toHaveBeenCalled());
		} finally {
			vi.useRealTimers();
		}
	});

	it("offers a retry on the failed turn and reports the clicked turn", async () => {
		const onRetryTurn = vi.fn();
		render(<ChatWorkspace snapshot={failedSnapshot()} retryControl={{ retry: onRetryTurn }} />);

		const retry = screen.getByRole("button", { name: "Retry this turn" });
		expect(retry).toBeDefined();

		await userEvent.click(retry);

		// The failed turn in the fixture is turn-1; the daemon must be given AO's
		// own turn id, which is what the snapshot exposes.
		expect(onRetryTurn).toHaveBeenCalledWith("turn-1");
	});

	it("opens DeepSeek setup on the session host for a typed missing-key failure", async () => {
		const snapshot = failedSnapshot();
		snapshot.harness = "deepseek-harness";
		snapshot.turns[0]!.failureCode = "provider_key_missing";
		render(<ChatWorkspace snapshot={snapshot} remoteHostId="host-a" retryControl={{ retry: vi.fn() }} />);

		await userEvent.click(screen.getByRole("button", { name: "Set up DeepSeek" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({
			scope: "global", section: "harness", focusAgentId: "deepseek-harness",
			hostId: "host-a", harnessView: "local", startLogin: true,
		});
		useUiStore.getState().closeSettings();
	});

	it.each([1, 2])("keeps one retry for a failed turn after %i steers", async (steerCount) => {
		const snapshot = failedSnapshot();
		const createdAt = snapshot.turns[0]!.requestedAt;
		snapshot.items = [...snapshot.items];
		for (let index = 0; index < steerCount; index += 1) {
			snapshot.items.push({
				kind: "activity",
				id: `steer-${index}`,
				turnId: "turn-1",
				sequence: ++snapshot.latestSequence,
				revision: 0,
				activityKind: "system",
				status: "completed",
				summary: "Only run the unit tests",
				detail: { event: "steer", text: "Only run the unit tests", origin: "human" },
				createdAt,
			});
		}
		const onRetryTurn = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: onRetryTurn }} />);

		const retries = screen.getAllByRole("button", { name: "Retry this turn" });
		expect(retries).toHaveLength(1);
		await userEvent.click(retries[0]!);
		expect(onRetryTurn).toHaveBeenCalledWith("turn-1");
	});

	it("draws no retry control for a turn that succeeded", () => {
		// The idle fixture has only completed turns, so retry must be absent.
		const completed = {
			...chatFixture,
			controller: { state: "ready" as const },
			turns: chatFixture.turns.map((turn) =>
				turn.state === "running"
					? { ...turn, state: "completed" as const, completedAt: turn.requestedAt }
					: turn,
			),
		};
		render(<ChatWorkspace snapshot={completed} retryControl={{ retry: vi.fn() }} />);
		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});

	it("draws no retry control when the daemon offers none", () => {
		render(<ChatWorkspace snapshot={failedSnapshot()} />);
		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});

	it("disables retry while another turn is running", () => {
		const snapshot = failedSnapshot();
		snapshot.controller = { state: "busy" };
		snapshot.turns = snapshot.turns.map((turn) =>
			turn.id === "turn-2"
				? { ...turn, state: "running" as const, completedAt: undefined }
				: turn,
		);

		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn() }} />);

		// aria-disabled, so it still takes focus and its "Wait for the current turn" tooltip can show.
		const retry = screen.getByRole("button", { name: "Retry this turn" });
		expect(retry).toHaveAttribute("aria-disabled", "true");
		retry.focus();
		expect(retry).toHaveFocus();
		// A blocked click sends no retry, so telemetry doesn't count one.
		expect(retry).not.toHaveAttribute("data-telemetry-id");
	});

	it("shows a retry refusal next to the affected turn", () => {
		render(
			<ChatWorkspace
				snapshot={failedSnapshot()}
				retryControl={{
					retry: vi.fn(),
					error: "Stop the current turn before retrying this one",
					turnId: "turn-1",
				}}
			/>,
		);

		expect(screen.getByRole("alert")).toHaveTextContent(
			"Stop the current turn before retrying this one",
		);
	});

	it("shows and disables the pending retry on the affected turn", () => {
		const onRetry = vi.fn();
		render(
			<ChatWorkspace
				snapshot={failedSnapshot()}
				retryControl={{ retry: onRetry, pending: true, turnId: "turn-1" }}
			/>,
		);

		// The label itself says so while it runs, and a second press does nothing.
		const retry = screen.getByRole("button", { name: "Retrying…" });
		expect(retry).toHaveAttribute("aria-disabled", "true");
		expect(retry).not.toHaveAttribute("data-telemetry-id");
		retry.click();
		expect(onRetry).not.toHaveBeenCalled();
	});

	/** turn-1 as an event started it: a review comment relayed by Orchestrator. */
	function eventFailedSnapshot(hasEventPrompt: boolean): ConversationSnapshot {
		const snapshot = failedSnapshot();
		snapshot.turns = snapshot.turns.map((turn) => turn.id === "turn-1"
			? { ...turn, hasEventPrompt, errorMessage: "Request timed out. If the API is slow to answer, set API_TIMEOUT_MS." }
			: turn);
		snapshot.items = snapshot.items.map((item): ConversationItem => item.kind === "message" && item.role === "user" && item.turnId === "turn-1"
			? { ...item, origin: "automation" } : item);
		return snapshot;
	}

	it("offers a retry on a timed-out turn an event started", async () => {
		const onRetryTurn = vi.fn();
		render(<ChatWorkspace snapshot={eventFailedSnapshot(true)} retryControl={{ retry: onRetryTurn }} />);

		await userEvent.click(screen.getByRole("button", { name: "Retry this turn" }));
		expect(onRetryTurn).toHaveBeenCalledWith("turn-1");
	});

	it("keeps an event turn's retry when its prompt is paged out", async () => {
		const snapshot = eventFailedSnapshot(true);
		snapshot.items = snapshot.items.filter((item) => !(item.kind === "message" && item.role === "user" && item.turnId === "turn-1"));
		snapshot.hasMoreBefore = true;
		const onRetryTurn = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: onRetryTurn }} hasOlder onLoadOlder={vi.fn()} />);

		await userEvent.click(screen.getByRole("button", { name: "Retry this turn" }));
		expect(onRetryTurn).toHaveBeenCalledWith("turn-1");
	});

	it("offers no retry on an event turn the daemon does not confirm a prompt for", () => {
		render(<ChatWorkspace snapshot={eventFailedSnapshot(false)} retryControl={{ retry: vi.fn() }} />);

		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});

	it("hides retry when delivery was never provider-confirmed", () => {
		const snapshot = failedSnapshot();
		snapshot.turns = snapshot.turns.map((turn) =>
			turn.id === "turn-1" ? { ...turn, providerTurnId: undefined } : turn,
		);

		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn() }} />);

		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});

	it("hides a source retry after its attempt is rolled back out of the timeline", () => {
		const snapshot = failedSnapshot();
		snapshot.turns = [
			...snapshot.turns,
			{
				id: "turn-retry",
				state: "completed",
				providerTurnId: "provider-retry",
				retryOfTurnId: "turn-1",
				rolledBack: true,
				requestedAt: snapshot.turns[0]!.requestedAt,
				completedAt: snapshot.turns[0]!.requestedAt,
			},
		];

		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn() }} />);

		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});

	it("hides a source retry when its attempt is outside the active branch", () => {
		const snapshot = failedSnapshot();
		snapshot.turns = snapshot.turns.map((turn) =>
			turn.id === "turn-1" ? { ...turn, hasRetryAttempt: true } : turn,
		);

		render(<ChatWorkspace snapshot={snapshot} retryControl={{ retry: vi.fn() }} />);

		expect(screen.queryByRole("button", { name: "Retry this turn" })).toBeNull();
	});
});
