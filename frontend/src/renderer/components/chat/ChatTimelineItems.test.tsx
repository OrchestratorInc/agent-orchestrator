import { act, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ReactElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	ActivityRow,
	AdaptiveStreamPacingContext,
	ApprovalCard,
	AssistantMessage,
	ChatHostId,
	formatMessageTimestamp,
	formatTime,
	HumanMessage,
	BubbleReplies,
	classifyTurnError,
	LiveResponseStatus,
	SteerMessage,
	liveTaskLabel,
	markdownPreview,
	ProviderSwitchMarker,
	TurnActions,
	TurnActionsCopyOnly,
	TurnOutcome,
	updateStreamGraphemes,
} from "./ChatTimelineItems";
import claudeCodeLogo from "../../assets/agents/claude-code.svg";
import codexLogo from "../../assets/agents/codex.svg";
import { agentModelsQueryKey } from "../../hooks/useAgentModelsQuery";
import { groupScriptRuns } from "../../lib/cloud-script-runs";
import { orchestratorTellText, type ConversationActivity, type ConversationMessage } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";
import { formatArtifactBatchesWithMessage } from "../../../shared/artifact-comment-batch";

function render(ui: ReactElement) {
	const result = rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
	return {
		...result,
		rerender: (nextUi: ReactElement) => result.rerender(<TooltipProvider>{nextUi}</TooltipProvider>),
	};
}

let nextFrame = 1;
let frameTime = 0;
let frames = new Map<number, FrameRequestCallback>();

function message(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
	return {
		kind: "message",
		id: "assistant-1",
		sequence: 1,
		revision: 1,
		role: "assistant",
		origin: "provider",
		text: "a",
		streaming: true,
		createdAt: "2026-08-24T00:00:00Z",
		...overrides,
	};
}

function Cloud({ children }: { children: ReactNode }) {
	return <AdaptiveStreamPacingContext.Provider value>{children}</AdaptiveStreamPacingContext.Provider>;
}

function runFrame(now: number) {
	const [id, callback] = frames.entries().next().value ?? [];
	if (id === undefined || callback === undefined) throw new Error("No animation frame scheduled");
	frames.delete(id);
	frameTime = now;
	act(() => callback(now));
}

beforeEach(() => {
	nextFrame = 1;
	frameTime = 0;
	frames = new Map();
	vi.spyOn(performance, "now").mockImplementation(() => frameTime);
	vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
		const id = nextFrame++;
		frames.set(id, callback);
		return id;
	});
	vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
		frames.delete(id);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Run frames at ~60 Hz until the drain finishes; returns the time it took. */
function drain(from = 0, limitMs = 5000) {
	let now = from;
	while (frames.size && now - from < limitMs) runFrame((now += 16));
	return now - from;
}

describe("A bot's reply while it streams", () => {
	it("marks only the bubble still being written, so it wraps plainly until it lands", () => {
		const text = "Run this first.\n\n```sh\nnpm test\n```\n\nThen tell me what fails";
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const bubbles = (ui: ReactNode) => <QueryClientProvider client={client}><BubbleReplies.Provider value>{ui}</BubbleReplies.Provider></QueryClientProvider>;
		const view = render(bubbles(<AssistantMessage message={message({ text, streaming: false })} />));
		expect(document.querySelector("[data-bubble-streaming]")).toBeNull();
		view.rerender(bubbles(<AssistantMessage message={message({ text, streaming: true, revision: 2 })} />));
		const parts = [...document.querySelectorAll("[data-bubble-part]")];
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.map((part) => part.hasAttribute("data-bubble-streaming"))).toEqual([...parts.slice(1).map(() => false), true]);
	});
});

describe("SteerMessage in a bubbles chat", () => {
	const steer = (createdAt: string) => ({
		kind: "activity" as const, id: "steer-1", turnId: "t", sequence: 2, revision: 0,
		activityKind: "system" as const, status: "completed" as const, summary: "go left", detail: { event: "steer" as const, text: "go left" }, createdAt,
	});

	it("shows no Steered mark and no Delivered or Read, just sent or not", () => {
		render(<BubbleReplies.Provider value><SteerMessage activity={steer(new Date().toISOString())} sessionId="s" apiBaseUrl={null} /></BubbleReplies.Provider>);
		expect(screen.getByText("go left")).toBeInTheDocument();
		expect(screen.queryByText("Steered")).toBeNull();
		expect(screen.queryByText("Delivered")).toBeNull();
		expect(screen.queryByText("Read")).toBeNull();
	});

	it("offers Copy on right-click, as the other bubbles do", async () => {
		render(<BubbleReplies.Provider value><SteerMessage activity={steer(new Date().toISOString())} sessionId="s" apiBaseUrl={null} /></BubbleReplies.Provider>);
		fireEvent.contextMenu(screen.getByText("go left"));
		expect(await screen.findByRole("menuitem", { name: "Copy" })).toBeInTheDocument();
	});

	it("keeps Steered in any other chat", () => {
		render(<SteerMessage activity={steer(new Date().toISOString())} sessionId="s" apiBaseUrl={null} />);
		expect(screen.getByText("Steered")).toBeInTheDocument();
	});
});

describe("Slack in the chat", () => {
	const base = { turnId: "t", sequence: 1, revision: 1, createdAt: "2026-12-28T10:00:00Z" };

	it("says where a message was sent, with its text", () => {
		const row = (to: string) => ({ ...base, kind: "activity", id: to, activityKind: "system", status: "completed", summary: "x", detail: { event: "slack_sent", slackSent: { to, text: "It **works**" } } }) as const;
		render(<><ActivityRow activity={row("#dev")} /><ActivityRow activity={row("me")} /></>);
		expect(screen.getByText("Sent to #dev in Slack")).toBeInTheDocument();
		expect(screen.getByText("Sent to you in Slack")).toBeInTheDocument();
		expect(screen.getAllByText("works")).toHaveLength(2);
	});

	it("labels only what the user wrote in Slack, with where", () => {
		const said = (id: string, clientMessageId: string, slackPlace?: string): ConversationMessage => ({ ...base, slackPlace, kind: "message", id, role: "user", origin: "human", text: id, streaming: false, delivery: "accepted", clientMessageId });
		const steer = { ...base, kind: "activity", id: "steer", activityKind: "system", status: "completed", summary: "x", detail: { event: "steer", text: "and now?", clientMessageId: "slack-message:b:D1:2" } } as const;
		render(<><HumanMessage message={said("slack", "slack-message:b:C1:1", "#dev")} sessionId="s" /><HumanMessage message={said("typed", "typed-1")} sessionId="s" /><SteerMessage activity={steer} sessionId="s" apiBaseUrl={null} /></>);
		expect(screen.getAllByText(/answers go there too/).map((label) => label.textContent)).toEqual(["From #dev in Slack · answers go there too", "From a Slack direct message · answers go there too"]);
	});
});

describe("TurnOutcome", () => {
	it("keeps a recovered historical turn distinct from success", () => {
		render(<TurnOutcome state="recovered" />);
		expect(screen.getByText("This turn was recovered from an earlier session")).toBeInTheDocument();
		expect(screen.queryByText("Done")).not.toBeInTheDocument();
	});

	it("shows the failed outcome and the provider's explanation", () => {
		render(<TurnOutcome state="failed" error="Provider error" />);

		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
		expect(screen.getByText("Provider error")).toBeInTheDocument();
	});

	it("shows missing-key recovery while keeping retry and technical details", () => {
		const onRetry = vi.fn();
		const onConfigure = vi.fn();
		render(<TurnOutcome state="failed" failureCode="provider_key_missing" error="ACP internal detail" retry={{ onRetry }} onConfigure={onConfigure} />);
		expect(screen.getByText("DeepSeek needs an API key for this model route")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Set up DeepSeek" }));
		expect(onConfigure).toHaveBeenCalledOnce();
		fireEvent.click(screen.getByRole("button", { name: "Retry this turn" }));
		expect(onRetry).toHaveBeenCalledOnce();
		expect(screen.getByText("ACP internal detail")).toBeInTheDocument();
		expect(screen.getByText("ACP internal detail").closest("details")).toBeInTheDocument();
	});

	it("ends a refused login on one quiet line under the message, and never the CLI's advice", () => {
		render(<TurnOutcome state="failed" failureCode="auth_required" error="Not logged in · Please run /login" retry={{ onRetry: vi.fn() }}
			onRollback={vi.fn()} login={{ status: "queued", align: "end" }} />);

		expect(screen.getByTestId("login-status")).toHaveTextContent("Queued");
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
		expect(screen.queryByText(/Please run \/login/)).not.toBeInTheDocument();
		// The login is offered on the chat box, so the turn has no action of its own.
		expect(screen.queryAllByRole("button")).toHaveLength(0);
		expect(document.querySelector("[data-turn-actions]")).toBeNull();
	});

	it("ends a refused turn that did work on its own last line, keeping copy and undo", () => {
		const onRollback = vi.fn();
		render(<TurnOutcome state="failed" failureCode="auth_required" error="Not logged in · Please run /login" login={{ status: "resend", align: "start" }}
			retry={{ onRetry: vi.fn() }} copyText="Edited the file" onRollback={onRollback} />);
		expect(screen.getByTestId("login-status").closest("[data-turn-outcome]")).toBeInTheDocument();
		expect(screen.getByText("Stopped · send it again once you’re in")).toBeInTheDocument();
		// Its answer hands copy and undo down to this row, as any stopped turn's does.
		expect(screen.getByRole("button", { name: "Copy message as markdown" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Roll back to here" }));
		expect(onRollback).toHaveBeenCalledOnce();
		// Sending it again is the band's, so the row has no Retry.
		expect(screen.queryByTestId("retry-turn")).toBeNull();
	});

	it("keeps Retry on an earlier refusal the band no longer offers", () => {
		const onRetry = vi.fn();
		const { unmount } = render(<TurnOutcome state="failed" failureCode="auth_required" login={{ status: "stopped", align: "start", ownRetry: true }}
			retry={{ onRetry }} copyText="Edited the file" onRollback={vi.fn()} />);
		// A turn that did work: Retry leads its shared row.
		fireEvent.click(screen.getByTestId("retry-turn"));
		expect(onRetry).toHaveBeenCalledOnce();
		unmount();

		// One that did nothing else: on the line, which sits in the message's row.
		render(<TurnOutcome state="failed" failureCode="auth_required" login={{ status: "stopped", align: "end", ownRetry: true }}
			retry={{ onRetry, error: "Stop the current turn before retrying this one" }} />);
		expect(screen.getByTestId("login-status")).toHaveTextContent(/^Stopped$/);
		fireEvent.click(screen.getByTestId("retry-turn"));
		expect(onRetry).toHaveBeenCalledTimes(2);
		expect(screen.getByRole("alert")).toHaveTextContent("Stop the current turn before retrying this one");
	});

	it("gives a failed turn a labelled Retry in its notice, and keeps copy and undo on its row", () => {
		render(<TurnOutcome state="failed" retry={{ onRetry: vi.fn() }} copyText="Edited the file" onRollback={vi.fn()} />);
		const retry = screen.getByTestId("retry-turn");
		expect(retry).toHaveTextContent("Retry");
		expect(retry).toHaveAccessibleName("Retry this turn");
		expect(retry.closest("[data-testid=turn-error]")).toBeInTheDocument();
		expect(retry.closest("[data-turn-actions]")).toBeNull();
		const row = screen.getByRole("button", { name: "Copy message as markdown" }).closest("[data-turn-actions]");
		expect(row).toContainElement(screen.getByRole("button", { name: "Roll back to here" }));
	});

	it("shows a refused login with no way to log in as an auth failure", () => {
		render(<TurnOutcome state="failed" failureCode="auth_required" error="Not logged in · Please run /login" />);
		expect(screen.getByText("The AI service refused the agent's login")).toBeInTheDocument();
		expect(screen.getByText("Not logged in · Please run /login").closest("details")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
	});

	it("titles the common failures in plain words and keeps the provider's text as a detail", () => {
		const raw = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
		const onRetry = vi.fn();
		render(<TurnOutcome state="failed" error={raw} retry={{ onRetry }} />);
		expect(screen.getByTestId("turn-error")).toHaveAttribute("data-turn-error", "network");
		expect(screen.getByText("Couldn't reach the AI service")).toBeInTheDocument();
		expect(screen.getByText("Check your internet connection, then retry.")).toBeInTheDocument();
		expect(screen.getByText(raw).closest("details")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Retry this turn" }));
		expect(onRetry).toHaveBeenCalledOnce();
	});

	it("classifies network, rate limit, auth and overload errors from any agent", () => {
		const cases = [
			["API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", "network"],
			["stream disconnected before completion: error sending request for url (https://api.openai.com/v1/responses)", "network"],
			["fetch failed", "network"],
			['API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}', "rate_limit"],
			["exceeded retry limit, last status: 429 Too Many Requests", "rate_limit"],
			['API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}', "auth"],
			["Invalid API key · Please run /login", "auth"],
			['API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "overloaded"],
			["stream disconnected before completion: 503 Service Unavailable", "overloaded"],
			["stream disconnected before completion: 429 Too Many Requests", "rate_limit"],
			["stream disconnected before completion: 401 Unauthorized", "auth"],
			["429 insufficient_quota: You exceeded your current quota, please check your plan and billing details", "other"],
			["The model is not supported.", "other"],
			[undefined, "other"],
		] as const;
		for (const [error, kind] of cases) expect(classifyTurnError(error), String(error)).toBe(kind);
		expect(classifyTurnError("Something else", "auth_required")).toBe("auth");
	});

	it("draws a bubbles chat's failed turn as the same notice, not a bubble of the bot's", () => {
		render(
			<BubbleReplies.Provider value>
				<TurnOutcome state="failed" error="API Error: 529 Overloaded" retry={{ onRetry: vi.fn() }} />
			</BubbleReplies.Provider>,
		);
		const notice = screen.getByTestId("turn-error");
		expect(notice).toHaveAttribute("data-turn-error", "overloaded");
		expect(screen.getByText("The AI service is overloaded")).toBeInTheDocument();
		expect(notice.closest(".chat-reply-bubble")).toBeNull();
		expect(screen.getByRole("button", { name: "Retry this turn" })).toHaveTextContent("Retry");
	});

	it("leaves generic ACP failures without configuration guidance", () => {
		render(<TurnOutcome state="failed" error="ACP internal detail" />);
		expect(screen.getByText("ACP internal detail")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Set up DeepSeek" })).not.toBeInTheDocument();
	});

	it("presents a non-retryable usage limit as a historical notice without controls", () => {
		render(
			<TurnOutcome
				state="failed"
				error="Manage your limit at https://example.com/billing."
				usageLimit={{ resetsAt: "2026-10-14T16:50:00Z", autoResume: false }}
			/>,
		);

		expect(screen.getByText("Usage limit reached")).toBeInTheDocument();
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "https://example.com/billing" })).toHaveAttribute("href", "https://example.com/billing");
	});

	it("resumes an eligible limited prompt when its reset is unknown", () => {
		const onRetry = vi.fn();
		render(<TurnOutcome state="failed" usageLimit={{ autoResume: false }} retry={{ onRetry }} />);

		fireEvent.click(screen.getByRole("button", { name: "Resume" }));

		expect(onRetry).toHaveBeenCalledOnce();
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
	});

	it("offers no manual recovery before or after a known reset", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-14T15:00:00Z"));
		const onRetry = vi.fn();
		render(<TurnOutcome state="failed" usageLimit={{ resetsAt: "2026-10-14T15:01:00Z", autoResume: false }} retry={{ onRetry }} />);

		expect(screen.queryByRole("button")).not.toBeInTheDocument();
		act(() => vi.advanceTimersByTime(60_000));

		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	it.each([["Working", { pending: true }], ["Resume", { disabled: true }]] as const)("keeps limited-prompt retry errors visible while recovery is unavailable: %s", (name, control) => {
		const onRetry = vi.fn();
		render(<TurnOutcome state="failed" usageLimit={{ autoResume: false }} retry={{ onRetry, error: "Stop the current turn before retrying this one", ...control }} />);

		expect(screen.getByRole("alert")).toHaveTextContent("Stop the current turn before retrying this one");
		expect(screen.getByRole("button", { name })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name }));
		expect(onRetry).not.toHaveBeenCalled();
	});

	it("preserves multiline provider text and links without interpreting its structure", () => {
		render(
			<TurnOutcome
				state="failed"
				error={"Usage limit reached\n\nManage billing at https://example.com/billing."}
			/>,
		);

		expect(screen.getByText(/Usage limit reached/)).toBeInTheDocument();
		expect(screen.getByText(/Manage billing at/)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "https://example.com/billing" })).toHaveAttribute(
			"href",
			"https://example.com/billing",
		);
	});

	it("closes a failed turn with Retry in its notice, then copy and undo on one row", () => {
		const onRetry = vi.fn();
		const onRollback = vi.fn();
		render(
			<TurnOutcome
				state="failed"
				error="unexpected status 401 Unauthorized"
				retry={{ onRetry }}
				copyText="The partial answer"
				onRollback={onRollback}
			/>,
		);

		expect(screen.getByText("The AI service refused the agent's login")).toBeInTheDocument();
		const retry = screen.getByRole("button", { name: "Retry this turn" });
		expect(retry.closest("[data-testid=turn-error]")).toBeInTheDocument();
		const actions = [
			screen.getByRole("button", { name: "Copy message as markdown" }),
			screen.getByRole("button", { name: "Roll back to here" }),
		];
		const rows = new Set(actions.map((action) => action.closest("[data-turn-actions]")));
		expect(rows.size).toBe(1);
		expect(rows.has(null)).toBe(false);

		fireEvent.click(retry);
		fireEvent.click(actions[1]!);
		expect(onRetry).toHaveBeenCalledOnce();
		expect(onRollback).toHaveBeenCalledOnce();
	});

	it("says why a retry was refused, under the row it came from", () => {
		render(<TurnOutcome state="failed" retry={{ onRetry: vi.fn(), error: "Stop the agent first" }} />);
		expect(screen.getByRole("alert")).toHaveTextContent("Stop the agent first");
	});

	it("says who ended the session for a turn its end cut off, and keeps a Stop's line", () => {
		const cases = [
			[undefined, "The agent was interrupted by you"],
			[{ kind: "orchestrator" }, "The orchestrator ended this session"],
			[{ kind: "automation" }, "An automation ended this session"],
			[{ kind: "you" }, "You ended this session"],
			[{ kind: "user", name: "Ada Lovelace" }, "Ada Lovelace ended this session"],
			[{ kind: "user" }, "Someone else ended this session"],
			[{ kind: "unknown" }, "Stopped when the session ended"],
		] as const;
		for (const [sessionEnded, label] of cases) {
			const view = render(<TurnOutcome state="interrupted" sessionEnded={sessionEnded} />);
			expect(screen.getByText(label)).toBeInTheDocument();
			view.unmount();
		}
		// Only an interrupted turn reads so: a failure keeps its own line.
		render(<TurnOutcome state="failed" sessionEnded={{ kind: "orchestrator" }} />);
		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
	});

	it("says who stopped the agent when the control plane names them, and keeps today's line when not", () => {
		const cases = [
			[undefined, "The agent was interrupted by you"],
			[{ kind: "you" }, "You stopped the agent"],
			[{ kind: "user", name: "Ada Lovelace" }, "Ada Lovelace stopped the agent"],
			[{ kind: "user" }, "Someone else stopped the agent"],
		] as const;
		for (const [stoppedBy, label] of cases) {
			const view = render(<TurnOutcome state="interrupted" stoppedBy={stoppedBy} />);
			expect(screen.getByText(label)).toBeInTheDocument();
			view.unmount();
		}
		// The session's end, when it says so, is how the turn ended.
		let view = render(<TurnOutcome state="interrupted" sessionEnded={{ kind: "automation" }} stoppedBy={{ kind: "you" }} />);
		expect(screen.getByText("An automation ended this session")).toBeInTheDocument();
		view.unmount();
		// Only an interrupted turn reads so.
		view = render(<TurnOutcome state="failed" stoppedBy={{ kind: "you" }} />);
		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
		view.unmount();
	});

	it("draws no action row when a stopped turn has nothing to act on", () => {
		render(<TurnOutcome state="interrupted" />);
		expect(screen.getByText("The agent was interrupted by you")).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	it("presents a cancelled ACP request as a calm stop instead of a raw JSON error", () => {
		const onRetry = vi.fn();
		const raw = 'ACP session/prompt: {"code":-32800,"message":"Request cancelled","data":{"error":"context canceled"}}';
		render(<TurnOutcome state="failed" error={raw} retry={{ onRetry }} />);

		expect(screen.getByText("Stopped before finishing")).toBeInTheDocument();
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
		expect(screen.queryByText(raw)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Retry this turn" }));
		expect(onRetry).toHaveBeenCalledOnce();
	});

	it("presents a controller-ended turn as a calm stop instead of internal jargon", () => {
		render(<TurnOutcome state="failed" error="controller ended before the turn completed" />);

		expect(screen.getByText("The agent stopped before this turn finished")).toBeInTheDocument();
		expect(screen.queryByText("The agent ran into a problem")).not.toBeInTheDocument();
		expect(screen.queryByText(/controller ended/)).not.toBeInTheDocument();
	});

	it("extracts a readable summary from ACP JSON-RPC errors and tucks raw details behind a disclosure", () => {
		const raw = 'ACP session/prompt: {"code":-32603,"message":"Internal error: Model returned an invalid tool call","data":{"error":"invalid_tool_call"}}';
		render(<TurnOutcome state="failed" error={raw} />);

		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
		expect(screen.getByText("Model returned an invalid tool call")).toBeInTheDocument();
		expect(screen.getByText(raw).closest("details")).toBeInTheDocument();
	});

	it("keeps non-SDK -32603 errors with extra data fields as failed even if data.error mentions context canceled", () => {
		const raw = 'ACP session/prompt: {"code":-32603,"message":"Upstream call failed","data":{"error":"context canceled","details":"proxy timeout"}}';
		render(<TurnOutcome state="failed" error={raw} />);

		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
		expect(screen.getByText("Upstream call failed")).toBeInTheDocument();
		expect(screen.getByText(raw).closest("details")).toBeInTheDocument();
	});
});

describe("LiveResponseStatus", () => {
	// The provider re-saves its retry on every attempt. The chip has to update its
	// count in place; remounting it would replay its entrance several times a turn.
	it("keeps the same retry chip while the attempt count climbs", () => {
		const view = render(
			<LiveResponseStatus startedAt={new Date().toISOString()} reconnect={{ label: "Reconnecting… 1/5", detail: "401 Unauthorized" }} />,
		);
		const chip = screen.getByTestId("live-working-task");
		expect(chip).toHaveTextContent("Reconnecting… 1/5");

		view.rerender(
			<LiveResponseStatus startedAt={new Date().toISOString()} reconnect={{ label: "Reconnecting… 2/5", detail: "401 Unauthorized, again" }} />,
		);
		expect(screen.getByTestId("live-working-task")).toBe(chip);
		expect(chip).toHaveTextContent("Reconnecting… 2/5");
		expect(screen.getByTestId("live-turn-status")).toHaveTextContent("401 Unauthorized, again");
	});

	it("updates the step label in place as the step changes, without replaying its entrance", () => {
		const view = render(<LiveResponseStatus startedAt={new Date().toISOString()} task="Search" />);
		const label = screen.getByTestId("live-working-task");

		view.rerender(<LiveResponseStatus startedAt={new Date().toISOString()} task="Read file" />);
		expect(screen.getByTestId("live-working-task")).toBe(label);
		expect(label).toHaveTextContent("Read file");
	});

	it("names the current step beside the timer, and only the timer between steps", async () => {
		const view = render(<LiveResponseStatus startedAt={new Date().toISOString()} task="Search" />);
		expect(screen.getByTestId("live-working-task")).toHaveTextContent("Search");
		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^\d+[smh]/);

		view.rerender(<LiveResponseStatus startedAt={new Date().toISOString()} />);
		// The old label fades out before it leaves.
		await waitFor(() => expect(screen.queryByTestId("live-working-task")).not.toBeInTheDocument());
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();
	});
});

describe("AssistantMessage streaming", () => {
	it("shows completed messages without a duplicate animation segmentation pass", () => {
		const segment = vi.spyOn(Intl.Segmenter.prototype, "segment");
		const text = "Completed 👨‍👩‍👧‍👦 é answer";
		render(<AssistantMessage message={message({ text, streaming: false })} />);
		expect(document.querySelector("p")?.textContent).toBe(text);
		// Markdown may segment for emoji typography; settled text needs no
		// additional pass for the streaming animation.
		expect(segment.mock.calls.filter(([input]) => input === text).length).toBeLessThanOrEqual(1);
	});

	it("resumes a completed message without repeating its visible prefix", () => {
		const prefix = "Hello 👨‍👩‍👧‍👦 é";
		const text = prefix + " continued".repeat(20);
		const view = render(<AssistantMessage message={message({ text: prefix, streaming: false })} />);
		view.rerender(<AssistantMessage message={message({ text, streaming: true, revision: 2 })} />);

		runFrame(0);
		runFrame(100);
		const visible = document.querySelector("p")?.textContent ?? "";
		expect(visible.startsWith(prefix)).toBe(true);
		expect(text.startsWith(visible)).toBe(true);

		drain(100);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);
	});

	it("shows the first durable snapshot and a replacement message immediately", () => {
		const text = "A first snapshot 👨‍👩‍👧‍👦";
		const view = render(<AssistantMessage message={message({ text })} />);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);

		view.rerender(<AssistantMessage message={message({ text: text + " buffered" })} />);
		runFrame(0);
		view.rerender(<AssistantMessage message={message({ id: "assistant-2", text: "New message" })} />);
		expect(document.querySelector("p")?.textContent).toBe("New message");
		expect(frames.size).toBe(0);
	});

	it("renders opening whitespace and first words immediately without waiting for animation frames", () => {
		const view = render(<AssistantMessage message={message({ text: "\n" })} />);
		view.rerender(<AssistantMessage message={message({ text: "\nHello" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Hello");
		expect(frames.size).toBe(0);

		view.rerender(<AssistantMessage message={message({ text: "\nHello world, here is the start" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Hello world, here is the start");
		expect(frames.size).toBe(0);

		const full = "\nHello world, here is the start of a much longer assistant response that smoothly streams after the opening burst.";
		view.rerender(<AssistantMessage message={message({ text: full })} />);
		const partial = document.querySelector("p")?.textContent ?? "";
		expect(partial.startsWith("Hello world, here is the start")).toBe(true);
		expect(partial.length).toBeLessThan(full.trim().length);
		expect(frames.size).toBeGreaterThan(0);

		drain();
		expect(document.querySelector("p")?.textContent).toBe(full.trim());
		expect(frames.size).toBe(0);
	});

	it("does not truncate an already visible opening snapshot with combining marks on spaces", () => {
		const initial = "a".repeat(28) + " \u0301 \u0301X";
		const full = initial + "Y and more streaming text";
		const view = render(<AssistantMessage message={message({ text: initial })} />);
		expect(document.querySelector("p")?.textContent).toBe(initial);

		view.rerender(<AssistantMessage message={message({ text: full })} />);
		const partial = document.querySelector("p")?.textContent ?? "";
		expect(partial.startsWith(initial)).toBe(true);
		expect(partial).toBe(initial + "Y");
		expect(frames.size).toBeGreaterThan(0);

		drain();
		expect(document.querySelector("p")?.textContent).toBe(full);
		expect(frames.size).toBe(0);
	});

	it("preserves opening completion across a short provider rollback and resets on a new message id", () => {
		const view = render(<AssistantMessage message={message({ text: "Hi" })} />);
		view.rerender(<AssistantMessage message={message({ text: "Hey" })} />);
		view.rerender(<AssistantMessage message={message({ text: "Hey there" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Hey there");
		expect(frames.size).toBe(0);

		const opening = "Hey there, this reaches the opening burst threshold and keeps streaming.";
		view.rerender(<AssistantMessage message={message({ text: opening })} />);
		expect(frames.size).toBeGreaterThan(0);

		view.rerender(<AssistantMessage message={message({ text: "Short" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Short");
		expect(frames.size).toBe(0);

		view.rerender(<AssistantMessage message={message({ text: "Short continuation" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Short");
		expect(frames.size).toBeGreaterThan(0);
		drain();
		expect(document.querySelector("p")?.textContent).toBe("Short continuation");
		expect(frames.size).toBe(0);

		view.rerender(<AssistantMessage message={message({ id: "assistant-2", text: "\n" })} />);
		view.rerender(<AssistantMessage message={message({ id: "assistant-2", text: "\nFresh opening" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Fresh opening");
		expect(frames.size).toBe(0);
	});

	it("shows a provider correction immediately and starts a fresh drain afterward", () => {
		const view = render(<AssistantMessage message={message()} />);
		view.rerender(<AssistantMessage message={message({ text: "a".padEnd(2000, "x") })} />);
		runFrame(0);
		runFrame(50);
		view.rerender(<AssistantMessage message={message({ text: "Corrected" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Corrected");
		expect(frames.size).toBe(0);

		view.rerender(<AssistantMessage message={message({ text: "Corrected text" })} />);
		runFrame(190);
		expect(document.querySelector("p")?.textContent).not.toBe("Corrected text");
		drain(230);
		expect(document.querySelector("p")?.textContent).toBe("Corrected text");
	});

	it("cancels a pending drain when a streaming correction matches the already visible text", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening, streaming: true })} />);
		expect(document.querySelector("p")?.textContent).toBe(opening);

		view.rerender(<AssistantMessage message={message({ text: opening + "bcd", streaming: true, revision: 2 })} />);
		expect(frames.size).toBeGreaterThan(0);
		expect(document.querySelector("p")?.textContent).toBe(opening);

		view.rerender(<AssistantMessage message={message({ text: opening, streaming: true, revision: 3 })} />);
		expect(frames.size).toBe(0);
		drain();
		expect(document.querySelector("p")?.textContent).toBe(opening);

		view.rerender(<AssistantMessage message={message({ text: opening + "XYZ", streaming: true, revision: 4 })} />);
		drain();
		expect(document.querySelector("p")?.textContent).toBe(opening + "XYZ");
	});

	it("does not force a character on high-refresh frames", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening })} />);
		view.rerender(<AssistantMessage message={message({ text: opening + "bcdefghij" })} />);

		runFrame(0);
		runFrame(8);

		expect(screen.getByText(opening)).toBeInTheDocument();
		expect(screen.queryByText(opening + "b")).not.toBeInTheDocument();
	});

	it("shows the current snapshot immediately when an occluded tab resumes", () => {
		const view = render(<AssistantMessage message={message()} />);
		view.rerender(<AssistantMessage message={message({ text: "a".padEnd(2000, "x") })} />);

		runFrame(0);
		runFrame(5 * 60 * 1000);
		const rendered = document.querySelector("p");

		expect(rendered?.textContent).toBe("a".padEnd(2000, "x"));
	});

	it("flushes on resume when a hidden tab received no initial animation frame", () => {
		const view = render(<AssistantMessage message={message()} />);
		const text = "a".padEnd(2000, "x");
		view.rerender(<AssistantMessage message={message({ text })} />);

		runFrame(5 * 60 * 1000);

		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);
	});

	it("smooths received bursts up to 4,000 characters", () => {
		const view = render(<AssistantMessage message={message()} />);
		const text = "a".padEnd(4000, "x");
		view.rerender(<AssistantMessage message={message({ text })} />);

		runFrame(0);
		runFrame(48);
		const partial = document.querySelector("p")?.textContent ?? "";
		expect(partial.length).toBeGreaterThan(1);
		expect(partial.length).toBeLessThan(text.length);

		drain(48);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);
	});

	it("coalesces long snapshots without extra segmentation after flushing pending smoothing", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const segment = vi.spyOn(Intl.Segmenter.prototype, "segment");
		const view = render(<AssistantMessage message={message()} />);
		const prefix = "a".padEnd(4000, "x");
		view.rerender(<AssistantMessage message={message({ text: prefix })} />);
		runFrame(0);
		expect(frames.size).toBeGreaterThan(0);

		const text = prefix + "👨‍👩‍👧‍👦e\u0301";
		view.rerender(<AssistantMessage message={message({ text })} />);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);
		// Markdown still segments emoji for typography; smoothing must not add
		// another pass over the entire long snapshot.
		expect(segment.mock.calls.filter(([input]) => input === text).length).toBeLessThanOrEqual(1);

		const latest = text + " latest";
		view.rerender(<AssistantMessage message={message({ text: latest })} />);
		view.rerender(<AssistantMessage message={message({ text: latest + " snapshot" })} />);
		act(() => vi.advanceTimersByTime(99));
		expect(document.querySelector("p")?.textContent).toBe(text);
		act(() => vi.advanceTimersByTime(1));
		expect(document.querySelector("p")?.textContent).toBe(latest + " snapshot");
		expect(frames.size).toBe(0);
		expect(segment.mock.calls.filter(([input]) => input === latest + " snapshot").length).toBeLessThanOrEqual(1);

		const final = latest + " snapshot completed";
		view.rerender(<AssistantMessage message={message({ text: final })} />);
		expect(document.querySelector("p")?.textContent).not.toBe(final);
		view.rerender(<AssistantMessage message={message({ text: final, streaming: false })} />);
		expect(document.querySelector("p")?.textContent).toBe(final);
		act(() => vi.advanceTimersByTime(200));
		expect(document.querySelector("p")?.textContent).toBe(final);
	});

	it("cancels a queued long snapshot when the message is replaced", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const text = "x".repeat(4001);
		const view = render(<AssistantMessage message={message({ text })} />);
		view.rerender(<AssistantMessage message={message({ text: text + " pending" })} />);
		view.rerender(<AssistantMessage message={message({ id: "assistant-2", text: "New message" })} />);
		act(() => vi.advanceTimersByTime(200));
		expect(document.querySelector("p")?.textContent).toBe("New message");
	});

	it("cancels a queued long snapshot on unmount", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const text = "x".repeat(4001);
		const view = render(<AssistantMessage message={message({ text })} />);
		view.rerender(<AssistantMessage message={message({ text: text + " pending" })} />);
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		view.unmount();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("resumes smoothing after a long message is corrected to a short snapshot", () => {
		const view = render(<AssistantMessage message={message({ text: "x".repeat(4001) })} />);
		view.rerender(<AssistantMessage message={message({ text: "Corrected" })} />);
		expect(document.querySelector("p")?.textContent).toBe("Corrected");

		view.rerender(<AssistantMessage message={message({ text: "Corrected text" })} />);
		expect(frames.size).toBeGreaterThan(0);
		drain();
		expect(document.querySelector("p")?.textContent).toBe("Corrected text");
		expect(frames.size).toBe(0);
	});

	it("segments each snapshot once and reuses it across animation frames", () => {
		const segment = vi.spyOn(Intl.Segmenter.prototype, "segment");
		const view = render(<AssistantMessage message={message()} />);
		const text = "a".padEnd(2000, "x");
		view.rerender(<AssistantMessage message={message({ text })} />);
		runFrame(0);
		runFrame(16);
		runFrame(32);

		expect(segment.mock.calls.filter(([input]) => input === text)).toHaveLength(1);
	});

	it("keeps emoji and combining sequences intact while streaming", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening })} />);
		view.rerender(<AssistantMessage message={message({ text: opening + "👨‍👩‍👧‍👦e\u0301" })} />);

		runFrame(0);
		runFrame(1000);

		expect(document.querySelector("p")?.textContent).toBe(opening + "👨‍👩‍👧‍👦e\u0301");
	});

	it("reconciles a grapheme when a later snapshot adds a ZWJ", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening })} />);
		view.rerender(<AssistantMessage message={message({ text: opening + "👨" })} />);
		drain();
		expect(document.querySelector("p")?.textContent).toBe(opening + "👨");

		view.rerender(<AssistantMessage message={message({ text: opening + "👨‍👩" })} />);
		expect(document.querySelector("p")?.textContent).toBe(opening);
		drain();

		expect(document.querySelector("p")?.textContent).toBe(opening + "👨‍👩");
	});

	it("reconciles a later combining mark without skipping the following grapheme", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening + "e" })} />);
		view.rerender(<AssistantMessage message={message({ text: opening + "e\u0301z" })} />);
		expect(document.querySelector("p")?.textContent).toBe(opening);
		runFrame(0);
		runFrame(20);
		expect(document.querySelector("p")?.textContent).toBe(opening + "e\u0301");
		runFrame(40);
		expect(document.querySelector("p")?.textContent).toBe(opening + "e\u0301z");
	});

	it("shows the latest snapshot immediately when reduced motion is requested", () => {
		vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
			matches: query === "(prefers-reduced-motion: reduce)",
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(() => false),
		}));
		const view = render(<AssistantMessage message={message()} />);
		view.rerender(<AssistantMessage message={message({ text: "The complete snapshot" })} />);

		expect(screen.getByText("The complete snapshot")).toBeInTheDocument();
		expect(frames.size).toBe(0);
	});

	it("flushes buffered text when streaming completes and restores actions", () => {
		const opening = "a".repeat(32);
		const view = render(<AssistantMessage message={message({ text: opening })} showCopy />);
		view.rerender(<AssistantMessage message={message({ text: opening + "The complete answer", streaming: true })} showCopy />);
		runFrame(0);
		view.rerender(
			<AssistantMessage message={message({ text: opening + "The complete answer", streaming: false })} showCopy />,
		);

		// The fade spans linger briefly after the stream settles, so match the paragraph.
		expect(document.querySelector("p")?.textContent).toBe(opening + "The complete answer");
		expect(screen.getByRole("button", { name: "Copy message as markdown" })).toBeInTheDocument();
	});

	it("in Cloud chat, plays out a finished reply's buffered text quickly", () => {
		const opening = "a".repeat(32);
		const view = render(<Cloud><AssistantMessage message={message({ text: opening })} showCopy /></Cloud>);
		view.rerender(<Cloud><AssistantMessage message={message({ text: opening + "The complete answer", streaming: true })} showCopy /></Cloud>);
		runFrame(0);
		view.rerender(<Cloud><AssistantMessage message={message({ text: opening + "The complete answer", streaming: false })} showCopy /></Cloud>);
		// The remainder plays out over a few frames rather than landing at once.
		expect(document.querySelector("p")?.textContent).not.toBe(opening + "The complete answer");
		drain(32);
		expect(document.querySelector("p")?.textContent).toBe(opening + "The complete answer");
		expect(screen.getByRole("button", { name: "Copy message as markdown" })).toBeInTheDocument();
	});

	it("in Cloud chat, shows a finished reply whole when its unrevealed remainder is too long to play out", () => {
		const view = render(<Cloud><AssistantMessage message={message()} /></Cloud>);
		// Long enough to leave more than a playout's worth after one frame, short
		// enough to be smoothed at all.
		const text = "a".padEnd(4_000, "x");
		view.rerender(<Cloud><AssistantMessage message={message({ text, streaming: true })} /></Cloud>);
		runFrame(0);
		expect(document.querySelector("p")?.textContent).not.toBe(text);
		view.rerender(<Cloud><AssistantMessage message={message({ text, streaming: false })} /></Cloud>);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(frames.size).toBe(0);
	});

	it("in Cloud chat, shows a finished long reply whole instead of waiting on its queued snapshot", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const text = "x".repeat(4001);
		const view = render(<Cloud><AssistantMessage message={message({ text })} /></Cloud>);
		view.rerender(<Cloud><AssistantMessage message={message({ text: text + " pending" })} /></Cloud>);
		expect(document.querySelector("p")?.textContent).toBe(text);
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		view.rerender(<Cloud><AssistantMessage message={message({ text: text + " pending", streaming: false })} /></Cloud>);
		expect(document.querySelector("p")?.textContent).toBe(text + " pending");
		expect(frames.size).toBe(0);
		act(() => vi.advanceTimersByTime(200));
		expect(document.querySelector("p")?.textContent).toBe(text + " pending");
		expect(frames.size).toBe(0);
	});

	it("in Cloud chat, spreads bursts that arrive far apart over most of the gap between them", () => {
		const view = render(<Cloud><AssistantMessage message={message()} /></Cloud>);
		view.rerender(<Cloud><AssistantMessage message={message({ text: "a".padEnd(200, "x") })} /></Cloud>);
		drain(0);
		frameTime = 3_000;
		const text = "a".padEnd(400, "x");
		view.rerender(<Cloud><AssistantMessage message={message({ text })} /></Cloud>);
		runFrame(3_000);
		runFrame(3_032);
		// A 140ms settle would reveal about a fifth of the burst in one frame; a
		// second-apart stream reveals only a few percent.
		const shown = document.querySelector("p")?.textContent?.length ?? 0;
		expect(shown - 200).toBeLessThan(20);
		drain(3_032);
		expect(document.querySelector("p")?.textContent).toBe(text);
	});

	it("hides message actions while text is still buffered", () => {
		const view = render(<AssistantMessage message={message()} showCopy />);
		view.rerender(<AssistantMessage message={message({ text: "a buffered answer" })} showCopy />);

		expect(screen.queryByRole("button", { name: "Copy message as markdown" })).not.toBeInTheDocument();
	});

	it("shows the message timestamp on hover", () => {
		render(
			<AssistantMessage
				message={message({ createdAt: new Date().toISOString(), text: "Timestamped answer", streaming: false })}
				showCopy
			/>,
		);

		expect(screen.getByLabelText(/^Sent \d{2}:\d{2}$/)).toBeInTheDocument();
	});

	it("labels yesterday and older messages by date", () => {
		const now = new Date();
		const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString();
		const older = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 12).toISOString();
		const view = render(
			<AssistantMessage message={message({ createdAt: yesterday, streaming: false })} showCopy />,
		);

		expect(screen.getByLabelText(`Sent Yesterday · ${formatTime(yesterday)}`)).toBeInTheDocument();
		view.rerender(<AssistantMessage message={message({ createdAt: older, streaming: false })} showCopy />);
		expect(screen.queryByLabelText(/^Sent Yesterday ·/)).toBeNull();
		expect(screen.getByLabelText(`Sent ${formatMessageTimestamp(older)}`)).toBeInTheDocument();
	});

	it("formats message times with the date on any day but today", () => {
		const now = new Date(2026, 11, 2, 15, 0);
		const at = (year: number, month: number, day: number) => new Date(year, month, day, 9, 30);
		// The runtime locale picks the order and separators, so build each expected label with it.
		const expected = (date: Date, parts: Intl.DateTimeFormatOptions) =>
			new Intl.DateTimeFormat(undefined, { ...parts, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
		const shown = (date: Date) => formatMessageTimestamp(date.toISOString(), now);

		expect(shown(at(2026, 11, 2))).toBe(expected(at(2026, 11, 2), {}));
		expect(formatMessageTimestamp(at(2026, 11, 1).toISOString(), now, "de")).toMatch(/^Gestern · /);
		expect(shown(at(2026, 10, 28))).toBe(expected(at(2026, 10, 28), { month: "short", day: "numeric" }));
		expect(shown(at(2025, 10, 28))).toBe(expected(at(2025, 10, 28), { year: "numeric", month: "short", day: "numeric" }));
	});

	it("survives StrictMode effect cleanup and keeps draining", () => {
		const view = render(
			<StrictMode>
				<AssistantMessage message={message()} />
			</StrictMode>,
		);
		view.rerender(
			<StrictMode>
				<AssistantMessage message={message({ text: "abcdefghij" })} />
			</StrictMode>,
		);
		drain();

		expect(document.querySelector("p")?.textContent).toBe("abcdefghij");
	});
});

describe("ActivityRow", () => {
	it("does not print a null tool payload as the row's body", () => {
		render(
			<ActivityRow activity={{
				kind: "activity", id: "delegate", sequence: 1, revision: 1, createdAt: "2026-11-04T00:00:00Z",
				activityKind: "mcp_tool", status: "completed", summary: "Agent tool",
				// As the daemon sends it: JSON null for each payload the provider left out.
				detail: JSON.parse('{"protocol":"acp","arguments":null,"result":null,"content":null}'),
			}} />,
		);

		const row = screen.getByRole("button", { name: /Agent tool/ });
		expect(row).toBeDisabled();
		fireEvent.click(row);
		expect(screen.queryByText("null")).not.toBeInTheDocument();
		expect(screen.queryByText("Arguments")).not.toBeInTheDocument();
	});

	it("opens a tool row onto its real payload and skips the null ones", () => {
		render(
			<ActivityRow activity={{
				kind: "activity", id: "search", sequence: 1, revision: 1, createdAt: "2026-11-04T00:00:00Z",
				activityKind: "mcp_tool", status: "completed", summary: "Search files",
				detail: JSON.parse('{"protocol":"acp","arguments":null,"result":{"matches":2},"content":null}'),
			}} />,
		);

		fireEvent.click(screen.getByRole("button", { name: /Search files/ }));
		expect(screen.getByText("Result")).toBeInTheDocument();
		expect(document.querySelector("pre code")?.textContent).toContain('"matches": 2');
		expect(screen.queryByText("Arguments")).not.toBeInTheDocument();
		expect(screen.queryByText("null")).not.toBeInTheDocument();
	});

	it("renders inline code in provider activity titles without literal backticks", () => {
		const path = "/Users/sachin/.ao/worktrees/murdock/docs/system-design.html";
		const { container } = render(
			<ActivityRow activity={{
				kind: "activity", id: "edit-title", sequence: 1, revision: 0,
				createdAt: "2026-08-23T00:00:00Z", activityKind: "file_change",
				status: "completed", summary: `Edit \`${path}\``,
			}} />,
		);
		expect(screen.getByRole("button")).toHaveTextContent(`Edit ${path}`);
		expect(container.querySelector("code")).toHaveTextContent(path);
		expect(screen.getByRole("button").textContent).not.toContain("`");
	});

	it("shows a finished project setup with its duration and expandable output", () => {
		render(
			<ActivityRow activity={{
				kind: "activity", id: "startup", sequence: 1, revision: 1, createdAt: "2026-10-13T00:00:00Z",
				activityKind: "system", status: "completed", summary: "Setup passed",
				detail: { event: "workspace.setup", setupStatus: "succeeded", exitCode: 0, durationMs: 12_400, output: "compose up\nready" },
			}} />,
		);
		expect(screen.getByText("Setup passed in 12s")).toBeInTheDocument();
		expect(screen.queryByText(/compose up/)).toBeNull();
		act(() => screen.getByRole("button", { name: "Show output" }).click());
		expect(screen.getByRole("button", { name: "Hide output" })).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText(/compose up/)).toBeInTheDocument();
	});

	it("draws a script run as the step log panel", () => {
		const run = groupScriptRuns([{
			sessionId: "s1", sequence: 1, type: "workspace.script.step", createdAt: "2026-10-13T00:00:00Z",
			payload: { phase: "setup", runId: "r", step: 1, total: 1, command: "make", repository: "", status: "failed", exitCode: 2, durationMs: 1000, output: "boom" },
		}])[0];
		render(
			<ActivityRow activity={{
				kind: "activity", id: "run", sequence: 1, revision: 1, createdAt: "2026-10-13T00:00:00Z",
				activityKind: "system", status: "failed", summary: "Setup failed",
				detail: { event: "workspace.script.run", scriptRun: run },
			}} />,
		);
		expect(screen.getByTestId("script-run-panel")).toHaveAttribute("data-run-status", "failed");
		expect(screen.getByText("Failed at step 1")).toBeInTheDocument();
		expect(screen.getByText("boom")).toBeInTheDocument();
		expect(screen.queryByTestId("project-setup-row")).toBeNull();
	});

	it("shows the failed setup step with its exit code", () => {
		render(
			<ActivityRow activity={{
				kind: "activity", id: "startup", sequence: 1, revision: 1, createdAt: "2026-10-13T00:00:00Z",
				activityKind: "system", status: "failed", summary: "Setup failed",
				detail: { event: "workspace.setup", setupStatus: "failed", setupStep: 2, exitCode: 2, durationMs: 65_000 },
			}} />,
		);
		expect(screen.getByText("Setup step 2 failed (exit 2)")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Show output" })).toBeNull();
	});

	it("shows why a setup step failed and, expanded, who ran it and where its full log is", () => {
		render(
			<ActivityRow activity={{
				kind: "activity", id: "startup", sequence: 1, revision: 1, createdAt: "2026-10-13T00:00:00Z",
				activityKind: "system", status: "failed", summary: "Setup failed",
				detail: {
					event: "workspace.setup", setupStatus: "failed", setupStep: 1, exitCode: 1, output: "permission denied: docker.sock",
					setupHint: "This step ran as ao-worker, which cannot use Docker.",
					setupFailure: {
						command: "docker compose up -d", user: "ao-worker", groups: ["ao-worker"],
						dir: "/home/coder/app", logPath: "/x/setup-logs/step-1.log",
					},
				},
			}} />,
		);
		expect(screen.getByText("This step ran as ao-worker, which cannot use Docker.")).toBeInTheDocument();
		act(() => screen.getByRole("button", { name: "Show output" }).click());
		const output = screen.getByText(/Ran as ao-worker \(groups: ao-worker\)/);
		expect(output).toHaveTextContent("Step 1: docker compose up -d");
		expect(output).toHaveTextContent("Ran in /home/coder/app");
		expect(output).toHaveTextContent("Full output: /x/setup-logs/step-1.log");
		expect(output).toHaveTextContent("permission denied: docker.sock");
	});

	it("does not present a recovered historical activity as failed", () => {
		render(
			<ActivityRow
				activity={{
					kind: "activity",
					id: "activity-1",
					sequence: 1,
					revision: 0,
					createdAt: "2026-08-23T00:00:00Z",
					activityKind: "command",
					status: "recovered",
					summary: "Run tests",
				}}
			/>,
		);
		expect(screen.getByText("outcome unknown")).toBeInTheDocument();
		expect(screen.queryByText("failed")).not.toBeInTheDocument();
	});
});

describe("HumanMessage", () => {
	function human(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
		return message({ id: "human-1", role: "user", origin: "human", text: "hi", streaming: false, ...overrides });
	}

	// Light theme cannot separate a sent bubble from the canvas by fill alone, so it
	// paints an enclosure keyed off this attribute's absence. Losing it makes the
	// message read as unenclosed text again.
	it("marks a queued bubble and leaves a sent one unmarked", () => {
		const { container, rerender } = render(<HumanMessage message={human()} sessionId="s1" />);
		const sent = container.querySelector(".cursor-chat-human-message");
		expect(sent).not.toBeNull();
		expect(sent).not.toHaveAttribute("data-queued");

		rerender(<HumanMessage message={human()} sessionId="s1" queued />);
		expect(container.querySelector(".cursor-chat-human-message")).toHaveAttribute("data-queued");
	});

	it("draws the notes a message carried on two files as one line per file, above what was typed", () => {
		const formatted = formatArtifactBatchesWithMessage([
			{ path: "docs/rca-template.html", name: "rca-template.html", comments: [{ place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." }] },
			{ path: "notes.md", name: "notes.md", comments: [{ place: { kind: "line", line: 4 }, feedback: "Add the recovery time." }] },
		], "Fix both, please", 100_000);
		render(<HumanMessage message={human({ text: formatted!.message })} sessionId="s1" />);
		const lines = screen.getAllByTestId("artifact-comments-line");
		expect(lines.map((line) => line.textContent)).toEqual([expect.stringContaining("1 comment on rca-template.html"), expect.stringContaining("1 comment on notes.md")]);
		expect(screen.getByText("Fix both, please")).toBeInTheDocument();
		expect(screen.queryByText(/The user left/)).toBeNull();
	});

	describe("attachments", () => {
		const attached = (paths: string[], body = "") =>
			`${body ? `${body}\n\n` : ""}Attached files (read these files in the workspace):\n${paths.map((path) => `- ${path}`).join("\n")}`;
		const apiBaseUrl = "http://127.0.0.1:3002";

		// jsdom has no layout: every element reports a height far over the fold.
		beforeEach(() => {
			vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(900);
		});

		// A normal screenshot is taller than the fold, so inside it every image was cut off.
		it("keeps them above the bubble and outside a long message's fold", () => {
			const { container } = render(
				<HumanMessage message={human({ text: attached([".ao/attachments/attachment-ab12.png"], "a long folded message") })} sessionId="s1" apiBaseUrl={apiBaseUrl} />,
			);
			const toggle = screen.getByRole("button", { name: "Show more" });
			const fold = document.getElementById(toggle.getAttribute("aria-controls")!)!;
			const list = screen.getByRole("list", { name: "Attached files" });
			const bubble = container.querySelector(".cursor-chat-human-message")!;
			expect(fold).toContainElement(screen.getByText("a long folded message"));
			expect(fold).not.toContainElement(list);
			expect(bubble).not.toContainElement(list);
			expect(list.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		});

		it("draws no bubble or fold for a message that is only attachments, and keeps its actions", () => {
			const { container } = render(
				<HumanMessage message={human({ text: attached([".ao/attachments/attachment-only.png"]) })} sessionId="s1" apiBaseUrl={apiBaseUrl} />,
			);
			expect(screen.getByRole("img", { name: "Image 1" })).toBeInTheDocument();
			expect(container.querySelector(".cursor-chat-human-message")).toBeNull();
			expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Copy user message" })).toBeInTheDocument();
			expect(screen.getByLabelText(/^Sent /)).toBeInTheDocument();
		});

		it("shows every image and file at the one tile height", () => {
			render(
				<HumanMessage message={human({ text: attached([".ao/attachments/attachment-a.png", ".ao/attachments/attachment-b.pdf"]) })} sessionId="s1" apiBaseUrl={apiBaseUrl} />,
			);
			expect(screen.getByRole("img", { name: "Image 1" })).toHaveClass("h-16");
			expect(screen.getByText("attachment-b.pdf").closest("li")).toHaveClass("h-16");
		});
	});

	describe("branch navigation", () => {
		const branchPoint = {
			turnId: "turn-1",
			position: 2,
			total: 3,
			previousBranchId: "branch-prev",
			nextBranchId: "branch-next",
		};

		it("disables branch navigation when activateBranchDisabled is true", () => {
			render(
				<HumanMessage
					message={human({ turnId: "turn-1" })}
					sessionId="s1"
					branchPoint={branchPoint}
					onActivateBranch={vi.fn()}
					activateBranchDisabled
				/>,
			);
			expect(screen.getByRole("button", { name: "Previous conversation branch" })).toBeDisabled();
			expect(screen.getByRole("button", { name: "Next conversation branch" })).toBeDisabled();
		});

		it("disables branch navigation globally while activateBranchPending is true regardless of activateBranchTarget", () => {
			render(
				<HumanMessage
					message={human({ turnId: "turn-1" })}
					sessionId="s1"
					branchPoint={branchPoint}
					onActivateBranch={vi.fn()}
					activateBranchPending
					activateBranchTarget="unrelated-branch"
				/>,
			);
			expect(screen.getByRole("button", { name: "Previous conversation branch" })).toBeDisabled();
			expect(screen.getByRole("button", { name: "Next conversation branch" })).toBeDisabled();
		});

		it("shows activateBranchError only when branch matches activateBranchTarget", () => {
			const { rerender } = render(
				<HumanMessage
					message={human({ turnId: "turn-1" })}
					sessionId="s1"
					branchPoint={branchPoint}
					onActivateBranch={vi.fn()}
					activateBranchTarget="unrelated-branch"
					activateBranchError="stop the current turn before switching conversation branches"
				/>,
			);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();

			rerender(
				<HumanMessage
					message={human({ turnId: "turn-1" })}
					sessionId="s1"
					branchPoint={branchPoint}
					onActivateBranch={vi.fn()}
					activateBranchTarget="branch-prev"
					activateBranchError="stop the current turn before switching conversation branches"
				/>,
			);
			expect(screen.getByRole("alert")).toHaveTextContent("stop the current turn before switching conversation branches");
		});
	});
});

describe("ProviderSwitchMarker", () => {
	it("names a remote session's models from its host's catalog", () => {
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
		client.setQueryData(agentModelsQueryKey("codex", "", "host-1"), { models: [{ id: "gpt-6", label: "GPT Six" }] });
		client.setQueryData(agentModelsQueryKey("codex", ""), { models: [{ id: "gpt-6", label: "Local name" }] });
		render(
			<QueryClientProvider client={client}>
				<ChatHostId.Provider value="host-1">
					<ProviderSwitchMarker activity={{
						kind: "activity", id: "switch", sequence: 1, revision: 1, activityKind: "system", status: "completed",
						summary: "Switched provider", createdAt: "2026-01-01T00:00:00Z",
						detail: { event: "provider_switch", sourceHarness: "claude-code", targetHarness: "codex", targetModel: "gpt-6" },
					}} />
				</ChatHostId.Provider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("GPT Six")).toBeInTheDocument();
	});

	const switched = (sourceHarness: string, targetHarness: string, extra: Record<string, string> = {}) => {
		// A seeded catalog keeps the recorded-model case off the network.
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
		client.setQueryData(agentModelsQueryKey("codex", ""), { models: [{ id: "gpt-6", label: "GPT Six" }] });
		return (
			<QueryClientProvider client={client}>
				<ProviderSwitchMarker activity={{
					kind: "activity", id: "switch", sequence: 1, revision: 1, activityKind: "system", status: "completed",
					summary: "Switched provider", createdAt: "2026-01-01T00:00:00Z",
					detail: { event: "provider_switch", sourceHarness, targetHarness, ...extra },
				}} />
			</QueryClientProvider>
		);
	};
	// The decorative mark drawn just before a side's name.
	const markBefore = (name: string) => screen.getByText(name).previousElementSibling;

	it("draws each side's agent mark before its name", () => {
		const { container } = render(switched("claude-code", "codex"));
		const from = markBefore("Claude Code");
		const to = markBefore("Codex");
		expect(from).toHaveAttribute("aria-hidden", "true");
		expect(to).toHaveAttribute("aria-hidden", "true");
		expect(from?.tagName).toBe("IMG");
		expect(from).toHaveAttribute("src", claudeCodeLogo);
		expect(to).toHaveAttribute("src", codexLogo);
		// Marks are decorative: the separator still names the switch in words.
		expect(screen.getByRole("separator", { name: "Switched from Claude Code to Codex" })).toBeInTheDocument();
		expect(container.querySelectorAll('[role="separator"] [aria-hidden="true"].size-icon-md')).toHaveLength(2);
	});

	it("keeps the mark beside a recorded model's name", () => {
		const { container } = render(switched("claude-code", "codex", { targetModel: "gpt-6", targetEffort: "high" }));
		const marks = container.querySelectorAll('[role="separator"] [aria-hidden="true"].size-icon-md');
		expect(marks).toHaveLength(2);
		expect(marks[1]).toHaveAttribute("src", codexLogo);
		expect(marks[1]?.nextElementSibling).toHaveTextContent("GPT Six");
	});

	it("gives an agent with no logo the app's lettered mark", () => {
		render(switched("claude-code", "zeta-agent"));
		const mark = markBefore("zeta-agent");
		expect(mark).toHaveAttribute("aria-hidden", "true");
		expect(mark?.tagName).toBe("SPAN");
		expect(mark).toHaveTextContent("Z");
	});
});

describe("MCP tool rows", () => {
	const base = { kind: "activity", sequence: 1, revision: 1, createdAt: "2026-11-08T00:00:00Z", activityKind: "mcp_tool" } as const;
	const content = (text: string) => [{ type: "content", content: { type: "text", text } }];

	it("keeps image bytes out of expanded MCP output and preserves accompanying text", () => {
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const image = { type: "image", mimeType: "image/png", data };
		const tiff = btoa("II\x2a\x00" + "\x00".repeat(119));
		const blocks = [
			image,
			{ ...image, data: `data:image/png;base64,${data}` },
			{ type: "content", content: { ...image, text: "Legend" } },
			{ type: "image", mimeType: "image/jpeg", bytes: 2048 },
			...content("Summary"),
		];
		const { container } = render(
			<ActivityRow activity={{
				...base, id: "chart", status: "completed", summary: "Chart",
				detail: {
					content: blocks,
					result: {
						content: [
							{ source: { media_type: "image/png", data } },
							{ type: "image", mimeType: "image/tiff", data: tiff, bytes: 123, source: { type: "base64", media_type: "image/png", data } },
							{ ...image, source: { type: "base64", media_type: "image/tiff", data: tiff, truncated: true } },
						],
						page: 2,
					},
				},
			}} />,
		);
		fireEvent.click(screen.getByRole("button", { name: /Chart/ }));
		expect(container.textContent).not.toContain("iVBOR");
		expect(container.textContent).toContain('"page": 2');
		expect(screen.getByText("image/jpeg (2 KB)")).toBeInTheDocument();
		expect(container.querySelector('[data-tool-box="output"] pre')?.textContent).toBe("Legend\nSummary");
		const images = screen.getAllByRole("img");
		expect(container.textContent).not.toContain(tiff);
		expect(images).toHaveLength(6);
		for (const image of images) {
			expect(image).toHaveAttribute("src", `data:image/png;base64,${data}`);
			expect(image).toHaveAttribute("alt", "image/png (68 B)");
		}
		fireEvent.error(images[0]!);
		expect(screen.getByText("image/png (68 B)")).toBeInTheDocument();
		expect(container.textContent).not.toContain("iVBOR");
	});

	it("removes inline bytes from structured results without losing metadata or inventing a missing size", () => {
		const data = "iVBORw0KGgo=";
		const chart = { uri: "file:///chart.png", mimeType: "image/png" };
		const other = { type: "resource", resource: { uri: "file:///note.txt", mimeType: "text/plain", blob: "YWJj" } };
		const result = {
			truncated: true, bytes: 16384,
			content: [{ type: "image", mimeType: "image/jpeg" }, { type: "resource", resource: { ...chart, blob: data } }, other],
			structuredContent: {
				preview: { type: "image", mimeType: "image/png", data, _meta: { page: 2 } },
				source: { media_type: "image/png", uri: "file:///input.png" },
				output: "Detected invoice", confidence: 0.97,
			},
		};
		const { container } = render(
			<ActivityRow activity={{ ...base, id: "invoice", status: "completed", summary: "Invoice", detail: { result } }} />,
		);
		fireEvent.click(screen.getByRole("button", { name: /Invoice/ }));
		expect(screen.getAllByRole("img").map((image) => image.getAttribute("src"))).toEqual(Array(2).fill(`data:image/png;base64,${data}`));
		expect(screen.getByText("image/jpeg")).toBeInTheDocument();
		expect(container.textContent).toContain("16 KB");
		expect(container.textContent).not.toContain(data);
		expect(JSON.parse(container.querySelector("pre code")!.textContent!)).toEqual({
			content: [{ type: "resource", resource: chart }, other],
			structuredContent: { ...result.structuredContent, preview: { _meta: { page: 2 } } },
		});
	});

	it("recognizes a JSON text copy of structured images without discarding unrelated asset data", () => {
		const data = "iVBORw0KGgo=";
		const source = { type: "sensor", data: "camera" };
		const asset = { type: "image", data: { width: 1024, height: 768, caption: "sample" } };
		const references = [
			{ type: "image", data: "https://cdn.example.com/photo.jpg" },
			{ type: "image", uri: "file:///input.png", mimeType: "image/png", bytes: 1087 },
			{ type: "image", mimeType: "image/png", data: "/api/images/42?size=small" },
			{ type: "image", mimeType: "image/png", data: "/api/images/1234" },
			{ type: "image", mimeType: "image/png", data: "assets/chart" },
			{ type: "image", mimeType: "image/png", data: "logo" },
			{ type: "image", mimeType: "image/png", data: "/api/images/" },
			{ type: "image", mimeType: "image/png", data: "//server/share" },
			{ type: "image", mimeType: "image/png", data: "screenshots/chart.png" },
		];
		const deep = JSON.parse("[".repeat(510) + "0" + "]".repeat(510));
		const structuredContent = { preview: { type: "image", mimeType: "image/png", data, source }, asset, references, deep };
		const mirror = { type: "text", text: JSON.stringify(structuredContent) };
		const result = { structuredContent, content: [mirror, { type: "content", content: mirror }, { type: "text", text: "Summary" }] };
		const { container } = render(
			<ActivityRow activity={{ ...base, id: "capture", status: "completed", summary: "Capture", detail: { result } }} />,
		);
		fireEvent.click(screen.getByRole("button", { name: /Capture/ }));
		expect(screen.getByRole("img")).toHaveAttribute("src", `data:image/png;base64,${data}`);
		expect(container.textContent).not.toContain(data);
		const kept = JSON.parse(container.querySelector("pre code")!.textContent!);
		expect(JSON.stringify(kept.structuredContent)).toBe(JSON.stringify({ preview: { source }, asset, references, deep }));
		expect(kept.content[0].text).toBe(JSON.stringify(kept.structuredContent));
		expect(kept.content[1].content.text).toBe(JSON.stringify(kept.structuredContent));
		expect(kept.content[2]).toEqual({ type: "text", text: "Summary" });
	});

	it("preserves deeply nested fields and omits unsupported image bytes", () => {
		const tiff = btoa("II\x2a\x00" + "\x00".repeat(119));
		const svg = btoa("<svg></svg>");
		const deep = JSON.parse("[".repeat(1500) + '"retained"' + "]".repeat(1500));
		const result = {
			content: [
				{ type: "image", mimeType: "image/svg+xml", data: svg },
				{ type: "image", mimeType: "image/png", data: "/wAAAA==" },
				{ source: { type: "base64", media_type: "image/tiff", data: "////" } },
				{ type: "image", mimeType: "image/png", data: "/api/images/1234" },
			],
			structuredContent: { deep, preview: { type: "image", mimeType: "image/tiff", data: tiff } },
		};
		const { container } = render(
			<ActivityRow activity={{ ...base, id: "archive", status: "completed", summary: "Archive", detail: { result } }} />,
		);
		fireEvent.click(screen.getByRole("button", { name: /Archive/ }));
		expect(screen.queryByRole("img")).toBeNull();
		expect(screen.getByText("image/tiff (3 B)")).toBeInTheDocument();
		expect(container.textContent).not.toContain("////");
		expect(screen.getByText("image/tiff (123 B)")).toBeInTheDocument();
		expect(screen.getByText("image/svg+xml (11 B)")).toBeInTheDocument();
		expect(container.textContent).toContain("/api/images/1234");
		expect(container.textContent).toContain("retained");
		expect(container.textContent).not.toContain("/wAAAA==");
		expect(container.textContent).not.toContain(tiff);
		expect(container.textContent).not.toContain(svg);
	});

	it("keeps text and unified diffs in their respective output views", () => {
		const { container } = render(
			<>
				<ActivityRow activity={{ ...base, id: "text", status: "completed", summary: "Summary", detail: { content: content("Done") } }} />
				<ActivityRow activity={{ ...base, id: "diff", status: "completed", summary: "Patch", detail: { content: content("@@ -1 +1 @@\n-old\n+new") } }} />
			</>,
		);
		fireEvent.click(screen.getByRole("button", { name: /Summary/ }));
		fireEvent.click(screen.getByRole("button", { name: /Patch/ }));
		expect(container.querySelector("pre code")?.textContent).toBe("Done");
		expect([...container.querySelectorAll("[data-tool-diff-row]")].map((row) => row.textContent?.trim())).toEqual(["@@ -1 +1 @@", "-old", "+new"]);
	});

	it("names a Claude Code page preview in plain words and opens onto its console errors", () => {
		const report = JSON.stringify({ width: 720, contentHeight: 87, consoleMessages: [{ level: "error", text: "test error" }] });
		render(
			<ActivityRow activity={{
				...base, id: "preview", status: "completed", summary: "mcp__ao__html_preview",
				detail: { providerToolName: "mcp__ao__html_preview", input: { html: "<p>x</p>" }, content: content(report) },
			}} />,
		);
		const row = screen.getByRole("button", { name: /Previewed the page/ });
		expect(row).toHaveTextContent("1 console error");
		expect(screen.queryByText(/mcp__ao__/)).toBeNull();
		fireEvent.click(row);
		expect(screen.getByText("test error")).toBeInTheDocument();
		expect(screen.queryByText(/720/)).toBeNull();
	});

	it("draws nothing for a shown page and keeps a failed one", () => {
		const { container } = render(
			<ActivityRow activity={{
				...base, id: "render", status: "completed", summary: "Called ao/html_render",
				detail: { server: "ao", toolName: "html_render", result: { content: [{ type: "text", text: "Shown above your reply (render r1)." }] } },
			}} />,
		);
		expect(container.textContent).toBe("");

		render(
			<ActivityRow activity={{
				...base, id: "render-failed", status: "completed", summary: "Called ao/html_render",
				detail: {
					server: "ao", toolName: "html_render",
					result: { content: [{ type: "text", text: "invalid render: the page is empty (RENDER_INVALID) [request h/x-1]" }] },
				},
			}} />,
		);
		fireEvent.click(screen.getByRole("button", { name: "Couldn't show the page" }));
		expect(screen.getByText("Invalid render: the page is empty")).toBeInTheDocument();
	});

	it("humanizes another server's tool and server chip and shows Claude Code's arguments", () => {
		render(
			<ActivityRow activity={{
				...base, id: "guide", status: "completed", summary: "mcp__claude_ai_Claude_Docs__guide",
				detail: { providerToolName: "mcp__claude_ai_Claude_Docs__guide", input: { items: ["topic.index"] }, content: content("index") },
			}} />,
		);
		const row = screen.getByRole("button", { name: /Guide/ });
		expect(row).toHaveTextContent("Guide Claude Docs");
		expect(row.querySelector('[data-step-chip="server"]')).toHaveTextContent("Claude Docs");
		fireEvent.click(row);
		expect(screen.getByText("Arguments")).toBeInTheDocument();
		expect(screen.getByText(/topic\.index/)).toBeInTheDocument();
	});

	it("says what a running AO or external MCP call is doing on the live line", () => {
		expect(liveTaskLabel({ ...base, id: "p", status: "running", summary: "mcp__ao__html_preview", detail: { providerToolName: "mcp__ao__html_preview" } })).toBe("Previewing the page");
		expect(liveTaskLabel({ ...base, id: "g", status: "running", summary: "Called linear/create_issue", detail: { arguments: { title: "Fix login" } } })).toBe("Create issue Fix login");
		expect(liveTaskLabel({
			...base, id: "alt", activityKind: "command", status: "running", summary: "rg",
			detail: { command: "rg 'ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow' frontend" },
		})).toBe("Searching for ActivityRow +3");
	});

	it("classifies camelCase MCP tools semantically and ignores inherited prototype keys on server names", () => {
		const { container, unmount } = render(
			<ActivityRow activity={{
				...base, id: "camel", status: "completed", summary: "Called __proto__/getPullRequest",
				detail: { server: "__proto__", toolName: "getPullRequest", arguments: { pullNumber: 42 } },
			}} />,
		);
		expect(container.querySelector(".icon-git-pull-request")).not.toBeNull();
		expect(container.querySelector('[data-step-chip="server"]')).toHaveTextContent("Proto");
		unmount();
	});
});

describe("TurnActions", () => {
	it("draws no row in a copy-only chat for a turn that offers only Roll back", () => {
		const { container } = rtlRender(
			<TooltipProvider>
				<TurnActionsCopyOnly.Provider value>
					<TurnActions onRollback={() => undefined} />
				</TurnActionsCopyOnly.Provider>
			</TooltipProvider>,
		);
		expect(container.querySelector("[data-turn-actions]")).toBeNull();
	});
});

describe("orchestratorTellText", () => {
	const target = "ao://sessions/orchestrators-issue-triage/orchestrators-issue-triage-13/artifacts/pr-12322-before-after.png";
	it("rejoins a tell that was cut inside a link's text", () => {
		expect(orchestratorTellText("Nothing merged: [before and…", `after](${target}).\n\nThe V2 pickers changed.`))
			.toBe(`Nothing merged: [before and after](${target}).\n\nThe V2 pickers changed.`);
	});
	it("rejoins a tell that ended on a line break inside a link's text", () => {
		expect(orchestratorTellText("Nothing merged: [before and", `after](${target}).`)).toBe(`Nothing merged: [before and\nafter](${target}).`);
	});
	it("rejoins a tell that was cut inside a link's target", () => {
		const head = `${"a".repeat(204)} [shot](ao://sessions/orchestrators-`;
		expect([...head]).toHaveLength(240);
		expect(orchestratorTellText(`${head}…`, "issue-triage/s/artifacts/a.png) is up.")).toBe(`${head}issue-triage/s/artifacts/a.png) is up.`);
	});
	it("keeps a whole tell and its detail as two paragraphs", () => {
		expect(orchestratorTellText(`See [the shot](${target}).`, "More [here](https://example.com).")).toBe(`See [the shot](${target}).\n\nMore [here](https://example.com).`);
		expect(orchestratorTellText("A long sentence that was cut…", "short] (not a link)")).toBe("A long sentence that was cut…\n\nshort] (not a link)");
		expect(orchestratorTellText("Only a tell.")).toBe("Only a tell.");
	});
});

describe("markdownPreview", () => {
	it("closes a code fence the cut leaves open, so the rest is not read as code", () => {
		const text = `Ran it:\n\n\`\`\`\n${"x".repeat(400)}\n\`\`\`\nAll done.`;
		const preview = markdownPreview(text);
		expect(preview.match(/^\`\`\`/gm)).toHaveLength(2);
		expect(preview.endsWith("\n\`\`\`")).toBe(true);
	});

	it("leaves a preview with no open fence as it was cut", () => {
		expect(markdownPreview("a".repeat(500))).toBe(`${"a".repeat(240)}…`);
	});

	it("closes only on a matching fence, and with the opener's own marker", () => {
		const text = `~~~~\n\`\`\`\n~~~ not a closer\n${"x".repeat(400)}`;
		expect(markdownPreview(text).endsWith("\n~~~~")).toBe(true);
		expect(markdownPreview("```js\na\n```\n``` ok\n" + "y".repeat(400)).endsWith("\n```")).toBe(true);
		expect(markdownPreview("```inline``` code\n" + "z".repeat(400))).toBe(`${"```inline``` code\n" + "z".repeat(240 - 18)}…`);
	});

	it("keeps the ellipsis off a fence the cut ends on", () => {
		// The first 240 characters end on the block's closing fence.
		const head = `Ran it:\n\`\`\`\n${"x".repeat(223)}\n\`\`\`\n`;
		expect(head).toHaveLength(240);
		expect(markdownPreview(`${head}${"y".repeat(400)}`)).toBe(`${head}…`);
	});
});

describe("ApprovalCard outside the composer", () => {
	it("shows a plan exit's plan, not the request's title as a command", () => {
		render(
			<ApprovalCard
				activity={{
					kind: "activity",
					id: "approval-plan",
					turnId: "turn-1",
					sequence: 1,
					revision: 0,
					activityKind: "approval",
					status: "pending",
					summary: "Ready to code?",
					requestId: "plan-request",
					decisions: [
						{ id: "default", label: "Yes, and manually approve edits", kind: "allow_once" },
						{ id: "plan", label: "No, keep planning", kind: "reject_once" },
					],
					detail: { toolKind: "switch_mode", input: { plan: "1. Update the approval card" } },
					createdAt: "2026-08-08T00:00:00Z",
				}}
			/>,
		);
		expect(screen.getByText("Ready to code?")).toBeInTheDocument();
		expect(screen.getByText("Plan")).toBeInTheDocument();
		expect(screen.getByText("Update the approval card")).toBeInTheDocument();
		expect(screen.queryByText("Command")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Copy plan" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /No, keep planning/ })).toBeInTheDocument();
	});

	const commandApproval = (detail: ConversationActivity["detail"]): ConversationActivity => ({
		kind: "activity",
		id: "approval-command",
		turnId: "turn-1",
		sequence: 1,
		revision: 0,
		activityKind: "approval",
		status: "pending",
		summary: "cd build\nrm -rf out/*",
		requestId: "command-request",
		decisions: [
			{ id: "allow-once", label: "Yes", kind: "allow_once" },
			{ id: "reject", label: "No", kind: "reject_once" },
		],
		detail: { protocol: "acp", subjectKind: "command", ...detail },
		createdAt: "2026-08-08T00:00:00Z",
	});

	it("shows an ACP agent's reason as plain text beside the question", () => {
		const reason = "Dangerous rm on 'out/*' and [a link](https://example.com) *here*";
		const { rerender } = render(<ApprovalCard embedded activity={commandApproval({ reason })} />);
		const card = screen.getByRole("group", { name: "Do you want to run this command?" });
		expect(within(card).getByText(reason)).toBeInTheDocument();
		expect(within(card).queryByRole("link")).not.toBeInTheDocument();
		expect(card).toHaveAccessibleDescription(expect.stringContaining(reason));

		rerender(<ApprovalCard embedded activity={commandApproval({})} />);
		expect(screen.queryByText(reason)).not.toBeInTheDocument();
		expect(screen.getByRole("group", { name: "Do you want to run this command?" })).toHaveAccessibleDescription(expect.stringMatching(/^cd build\s+rm -rf out/));
	});

	it.each([true, false])("says when a command continues past the card (embedded: %s)", async (embedded) => {
		const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(300);
		const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
		try {
			const onDecide = vi.fn();
			render(<ApprovalCard embedded={embedded} activity={commandApproval({})} onDecide={onDecide} />);
			const toggle = screen.getByRole("button", { name: "Show more" });
			expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")).toHaveTextContent("rm -rf out/*");
			await userEvent.click(toggle);
			expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
			await userEvent.keyboard("{Enter}");
			expect(screen.getByRole("button", { name: "Show more" })).toBeInTheDocument();
			expect(onDecide).not.toHaveBeenCalled();
			await userEvent.keyboard("{Escape}");
			expect(onDecide).toHaveBeenCalledWith("command-request", "reject");
		} finally {
			scrollHeight.mockRestore();
			clientHeight.mockRestore();
		}
	});
});

describe("updateStreamGraphemes", () => {
	const fullGraphemes = (text: string) =>
		Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);

	it("segments only the seam and appended suffix on strict growth", () => {
		const cache = { text: "", graphemes: [] as string[] };
		const base = "a".repeat(500);
		expect(updateStreamGraphemes(cache, base)).toEqual(fullGraphemes(base));

		const segmentSpy = vi.spyOn(Intl.Segmenter.prototype, "segment");
		const next = `${base}bc`;
		let actual: string[];
		try {
			actual = updateStreamGraphemes(cache, next);
			expect(segmentSpy).toHaveBeenCalledTimes(1);
			expect(segmentSpy).toHaveBeenCalledWith("abc");
		} finally {
			segmentSpy.mockRestore();
		}
		expect(actual).toEqual(fullGraphemes(next));
	});

	it("preserves grapheme clusters across combining marks, ZWJ emojis, flags, surrogates, and rollbacks", () => {
		const cache = { text: "", graphemes: [] as string[] };
		const steps = [
			"Cafe",
			"Cafe\u0301",
			"Cafe\u0301 👨",
			"Cafe\u0301 👨‍👩‍👧",
			"Cafe\u0301 👨‍👩‍👧 🇺",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 \uD83D",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 \uD83D\uDE00",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺\uD83C",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺\uD83C\uDDF8",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺🇸 👋\uD83C",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺🇸 👋\uD83C\uDFFD",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺🇸 👋🏽 👩\u200D\uD83D",
			"Cafe\u0301 👨‍👩‍👧 🇺🇸🇺🇸 😀 🇺🇸 👋🏽 👩\u200D\uD83D\uDCBB",
			"Rolled back",
		];
		for (const step of steps) {
			expect(updateStreamGraphemes(cache, step)).toEqual(fullGraphemes(step));
		}
	});
});
