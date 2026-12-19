import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
const outcome = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../lib/cloud-suggestions/daemon", async (importOriginal) => ({ ...(await importOriginal<object>()), reportRequestOutcome: outcome }));
const signIn = vi.hoisted(() => vi.fn(async () => undefined));
// "this Mac" on macOS, "this computer" elsewhere.
const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("../../../lib/platform", async (importOriginal) => ({ ...(await importOriginal<object>()), isMacPlatform: () => platform.mac }));
vi.mock("../../../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<{ aoBridge: Record<string, unknown> }>();
	return { aoBridge: { ...actual.aoBridge, cloud: { ...(actual.aoBridge.cloud as object), signIn } } };
});

import { CloudSuggestionChatCard } from "../CloudSuggestionCard";
import { CloudSuggestionLidRow } from "../CloudSuggestionLidRow";
import { CloudSuggestionSessionBanner } from "../CloudSuggestionSessionBanner";
import { CloudSuggestionSidebarBanner } from "../CloudSuggestionSidebarBanner";
import { CloudSuggestionsSettingRow } from "../CloudSuggestionsSettingRow";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../../../lib/cloud-suggestions/store";
import { config, session } from "../../../lib/cloud-suggestions/__tests__/fixtures";
import type { CloudSuggestion, FitnessFinding, SignalSnapshot } from "../../../lib/cloud-suggestions/types";
import { useUiStore } from "../../../stores/ui-store";
import { renderWithApp, workerSession } from "./helpers";

const workers = ["w1", "w2", "w3", "w4", "w5", "w6"];
const planCard: CloudSuggestion = {
	ruleId: "plan_workers_strain",
	surface: "orchestrator_chat",
	priority: 50,
	subjectSessionId: "o1",
	projectId: "p1",
	targetSessionIds: workers,
	workers: 6,
	reason: { memoryUsedPct: 86, onBattery: true },
};
const signedIn: SignalSnapshot = {
	config: config(),
	cloudAccount: { cloudEnabled: true, signedIn: true },
	entitlement: { entitled: false, freeCloud: { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 5 }, planOffer: { name: "starter", unitAmount: 2000, currency: "usd", interval: "month" } },
	memory: { usedPct: 86 },
	power: { onBattery: true },
};

const envFile: FitnessFinding[] = [{ code: "secret_env_file", severity: "warn", summary: "", remedy: "", evidence: [{ source: "worktree", sample: ".env" }] }];

function calls(event: string) {
	return (capture.mock.calls as unknown as [string, Record<string, unknown>][]).filter(([name]) => name === event).map(([, properties]) => properties);
}

function show(suggestion: CloudSuggestion, signals: SignalSnapshot = signedIn) {
	act(() => useCloudSuggestionsStore.getState().publish({ visible: [suggestion], signals, now: Date.now() }));
}

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
	capture.mockClear();
	outcome.mockClear();
	signIn.mockClear();
	platform.mac = true;
	useUiStore.setState({ moveSessionTarget: null, moveSessionSuggested: false });
});

describe("orchestrator chat card", () => {
	it("renders nothing without a suggestion for this session", () => {
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		expect(screen.queryByTestId("cloud-suggestion-card")).not.toBeInTheDocument();
		show({ ...planCard, subjectSessionId: "o2" });
		expect(screen.queryByTestId("cloud-suggestion-card")).not.toBeInTheDocument();
	});

	it("shows the plan, the reason from the signals, the free hour and two choices", () => {
		show(planCard);
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		const card = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(card).toHaveAttribute("data-cloud-suggestion", "plan_workers_strain");
		expect(within(card).getByText("Run these 6 workers in the cloud?")).toBeInTheDocument();
		expect(within(card).getByText("This Mac is at 86% memory and on battery. In the cloud they keep working when you close the lid.")).toBeInTheDocument();
		expect(within(card).getByTestId("cloud-suggestion-price")).toHaveTextContent("First hour free, then Starter, $20 a month");
		expect(within(card).getByRole("button", { name: "Run in cloud" })).toBeEnabled();
		expect(within(card).getByRole("button", { name: "Run on this Mac" })).toBeEnabled();
		// Two buttons: snoozing is the session list banner's Not now and the settings switch.
		expect(within(card).getAllByRole("button").map((button) => button.textContent)).toEqual(["Run on this Mac", "Run in cloud"]);
	});

	it("names the workers it would move and says what stays on this computer", () => {
		show(planCard);
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />, [workerSession("o1", { kind: "orchestrator" }), ...workers.map((id) => workerSession(id))]);
		const card = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(card).getByTestId("cloud-suggestion-targets")).toHaveTextContent("Moves: billing: w1, billing: w2, billing: w3 and 3 more");
		expect(within(card).getByTestId("cloud-suggestion-stays")).toHaveTextContent("Files outside the repo, .env files, local keys and services stay here.");
	});

	it("counts itself shown once, with coarse telemetry", () => {
		show(planCard);
		const { rerender } = renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		rerender(<CloudSuggestionChatCard sessionId="o1" />);
		expect(capture).toHaveBeenCalledTimes(1);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_shown", expect.objectContaining({ rule: "plan_workers_strain", surface: "orchestrator_chat", workers: "6_10", memory: "85_94", power: "battery" }));
		expect(useCloudSuggestionsStore.getState().history.shown).toEqual({ "session:o1": 1 });
	});

	it("Run on this Mac dismisses it for this session", async () => {
		show(planCard);
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		await userEvent.click(screen.getByRole("button", { name: "Run on this Mac" }));
		expect(screen.queryByTestId("cloud-suggestion-card")).not.toBeInTheDocument();
		expect(capture).toHaveBeenLastCalledWith("ao.renderer.cloud_suggestion_dismissed", expect.objectContaining({ rule: "plan_workers_strain" }));
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
	});

	it("Run on this Mac answers an agent's request without snoozing", async () => {
		show({ ...planCard, ruleId: "agent_requested", requestId: "r1", reason: { agentText: "Six heavy builds." } });
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		await userEvent.click(screen.getByRole("button", { name: "Run on this Mac" }));
		expect(capture).toHaveBeenLastCalledWith("ao.renderer.cloud_suggestion_dismissed", expect.objectContaining({ rule: "agent_requested" }));
		// The agent hears the answer too.
		expect(outcome).toHaveBeenCalledWith("r1", "shown");
		expect(outcome).toHaveBeenLastCalledWith("r1", "dismissed");
		expect(useCloudSuggestionsStore.getState().history.handledRequests).toEqual(["r1"]);
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
	});

	it("Run in cloud opens the batch move for the sessions that can move", async () => {
		show(planCard);
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />, [workerSession("o1", { kind: "orchestrator" }), ...workers.map((id) => workerSession(id)), workerSession("x", { cloud: { orgId: "o" } })]);
		await userEvent.click(screen.getByRole("button", { name: "Run in cloud" }));
		expect(useCloudSuggestionsStore.getState().batchMove).toEqual({ sessionIds: workers, suggestion: planCard, surface: "orchestrator_chat" });
		// Accepted only once a move succeeds.
		expect(capture).not.toHaveBeenCalledWith("ao.renderer.cloud_suggestion_accepted", expect.anything());
	});

	it("names only the fit workers of an agent's request, and records each one with something to keep here that it held back", () => {
		const held = { verdict: "warn" as const, touches: 0, findings: envFile };
		show(
			{ ...planCard, ruleId: "agent_requested", requestId: "r2", targetSessionIds: ["w1"], workers: 1, heldSessionIds: ["w2", "w3"], reason: { agentText: "Three builds." } },
			{ ...signedIn, sessions: [session({ id: "w1" }), session({ id: "w2", fitness: held }), session({ id: "w3", fitness: { verdict: "block", touches: 2 } })] },
		);
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />, [workerSession("o1", { kind: "orchestrator" }), ...["w1", "w2", "w3"].map((id) => workerSession(id))]);
		const card = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(card).getByTestId("cloud-suggestion-targets")).toHaveTextContent("Moves: billing: w1");
		expect(card).not.toHaveTextContent(/billing: w[23]/);
		expect(within(card).queryByTestId("cloud-suggestion-review")).not.toBeInTheDocument();
		expect(calls("ao.renderer.cloud_suggestion_held")).toEqual([{ rule: "agent_requested", verdict: "warn", reason: "secret_env_file", outcome: "shown" }]);
		expect(calls("ao.renderer.cloud_suggestion_shown")).toEqual([expect.objectContaining({ rule: "agent_requested", fit_ok: "1", fit_warn: "1", fit_block: "1" })]);
	});

	it("signs in first when signed out, and says so", async () => {
		show(planCard, { ...signedIn, cloudAccount: { cloudEnabled: true, signedIn: false } });
		renderWithApp(<CloudSuggestionChatCard sessionId="o1" />);
		await userEvent.click(screen.getByRole("button", { name: "Run in cloud" }));
		expect(signIn).toHaveBeenCalledTimes(1);
		expect(useCloudSuggestionsStore.getState().batchMove).toBeUndefined();
		expect(screen.getByRole("status")).toHaveTextContent("Finish signing in in your browser");
		expect(screen.getByRole("button", { name: "Run in cloud" })).toBeDisabled();
	});
});

describe("session list banner", () => {
	const banner: CloudSuggestion = { ruleId: "parallel_sessions", surface: "session_list", priority: 30, targetSessionIds: ["w1", "w2", "w3"], reason: { runningSessions: 6 } };

	it("offers to move some of the running agents", () => {
		show(banner);
		renderWithApp(<CloudSuggestionSidebarBanner />);
		const region = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(region).getByText("6 agents running on this Mac")).toBeInTheDocument();
		expect(within(region).getByText("Move 3 to the cloud so they keep working when you close the lid.")).toBeInTheDocument();
		expect(within(region).getByRole("button", { name: "Move" })).toBeInTheDocument();
	});

	it("names the workers it would move", () => {
		show(banner);
		renderWithApp(<CloudSuggestionSidebarBanner />, ["w1", "w2", "w3", "w4"].map((id) => workerSession(id)));
		const region = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(region).getByTestId("cloud-suggestion-targets")).toHaveTextContent("Moves: billing: w1, billing: w2, billing: w3");
		expect(within(region).queryByText(/billing: w4/)).not.toBeInTheDocument();
	});

	it("names the workers it ticks apart from the ones left to check, and opens them with the ones that stay here", async () => {
		const mixed: CloudSuggestion = { ...banner, targetSessionIds: ["w1", "w2"], reviewSessionIds: ["w2"], keptSessionIds: ["w3"] };
		show(mixed);
		renderWithApp(<CloudSuggestionSidebarBanner />, ["w1", "w2", "w3"].map((id) => workerSession(id)));
		const region = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(region).getByText("Move 1 to the cloud so it keeps working when you close the lid.")).toBeInTheDocument();
		expect(within(region).getByTestId("cloud-suggestion-targets")).toHaveTextContent("Moves: billing: w1");
		expect(within(region).getByTestId("cloud-suggestion-review")).toHaveTextContent("Check first: billing: w2");
		expect(region).not.toHaveTextContent("billing: w3");
		await userEvent.click(within(region).getByRole("button", { name: "Move" }));
		expect(useCloudSuggestionsStore.getState().batchMove).toEqual({ sessionIds: ["w1", "w2", "w3"], suggestion: mixed, surface: "session_list" });
	});

	it("shows with only workers left to check, without promising to move them", () => {
		show({ ...banner, targetSessionIds: ["w1", "w2"], reviewSessionIds: ["w1", "w2"] });
		renderWithApp(<CloudSuggestionSidebarBanner />, ["w1", "w2"].map((id) => workerSession(id)));
		const region = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(region).getByText("Some could keep working in the cloud when you close the lid. Check what each one needs first.")).toBeInTheDocument();
		expect(within(region).queryByTestId("cloud-suggestion-targets")).not.toBeInTheDocument();
		expect(within(region).getByTestId("cloud-suggestion-review")).toHaveTextContent("Check first: billing: w1, billing: w2");
		expect(within(region).getByRole("button", { name: "Review" })).toBeInTheDocument();
		expect(calls("ao.renderer.cloud_suggestion_shown")).toEqual([expect.objectContaining({ rule: "parallel_sessions", workers: "0", fit_ok: "0", fit_warn: "2_3", fit_block: "0" })]);
	});

	it("Not now snoozes", async () => {
		show(banner);
		renderWithApp(<CloudSuggestionSidebarBanner />);
		// A filled surface, not muted text at rest that reads as plain text.
		expect(screen.getByRole("button", { name: "Not now" })).toHaveClass("button-raised");
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeGreaterThan(Date.now());
		expect(screen.queryByTestId("cloud-suggestion-sidebar")).not.toBeInTheDocument();
	});

	it("Not now only dismisses when snoozing is off", async () => {
		show(banner, { ...signedIn, config: config({ snoozeDays: 0 }) });
		renderWithApp(<CloudSuggestionSidebarBanner />);
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
		expect(capture).toHaveBeenLastCalledWith("ao.renderer.cloud_suggestion_dismissed", expect.anything());
	});

	it("keeps its buttons out of tab order while the sidebar is collapsed", () => {
		show(banner);
		renderWithApp(<CloudSuggestionSidebarBanner tabIndex={-1} />);
		expect(screen.getByRole("button", { name: "Move" })).toHaveAttribute("tabindex", "-1");
	});
});

describe("session banner", () => {
	const longTask: CloudSuggestion = { ruleId: "long_task_low_battery", surface: "session_banner", priority: 40, subjectSessionId: "w1", targetSessionIds: ["w1"], reason: { batteryPct: 18, runMinutes: 42 } };

	it("offers to continue a long task before the battery cuts it off", async () => {
		show(longTask);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="w1" />, [workerSession("w1")]);
		expect(screen.getByText("Battery at 18% and this task has run 42 min. Continue it in the cloud so it isn't cut off.")).toBeInTheDocument();
		// Both buttons look like buttons: Not now has a filled surface, not muted text at rest.
		expect(screen.getByRole("button", { name: "Not now" })).toHaveClass("button-raised");
		await userEvent.click(screen.getByRole("button", { name: "Continue in cloud" }));
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1");
		expect(useCloudSuggestionsStore.getState().pendingMove).toMatchObject({ sessionIds: ["w1"], surface: "session_banner" });
	});

	it("says what a long task with something to keep here leaves behind, and asks before moving it", async () => {
		show({ ...longTask, reviewSessionIds: ["w1"] }, { ...signedIn, sessions: [session({ id: "w1", fitness: { verdict: "warn", touches: 0, findings: envFile } })] });
		renderWithApp(<CloudSuggestionSessionBanner sessionId="w1" />, [workerSession("w1")]);
		expect(screen.getByRole("region", { name: "Stays on this computer" })).toHaveTextContent("Secret environment files: .env");
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1");
		// The move dialog then waits for an explicit Move anyway.
		expect(useUiStore.getState().moveSessionSuggested).toBe(true);
	});

	it("is not drawn in another session", () => {
		show(longTask);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="w2" />);
		expect(screen.queryByTestId("cloud-suggestion-session")).not.toBeInTheDocument();
	});
});

describe("orchestrator in the terminal", () => {
	const fleet = () => [workerSession("o1", { kind: "orchestrator", mode: "tui" }), ...workers.map((id) => workerSession(id))];

	it("shows its worker plan under the top bar with the card's words and buttons", () => {
		show(planCard);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" terminal />, fleet());
		const banner = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(banner).toHaveAttribute("data-cloud-suggestion", "plan_workers_strain");
		expect(within(banner).getByText("Run these 6 workers in the cloud?")).toBeInTheDocument();
		expect(within(banner).getByText("This Mac is at 86% memory and on battery. In the cloud they keep working when you close the lid.")).toBeInTheDocument();
		expect(within(banner).getByTestId("cloud-suggestion-price")).toHaveTextContent("First hour free, then Starter, $20 a month");
		// The same two buttons as the chat card.
		expect(within(banner).getAllByRole("button").map((button) => button.textContent)).toEqual(["Run on this Mac", "Run in cloud"]);
		// Counted as shown once, on the session banner surface.
		expect(capture).toHaveBeenCalledTimes(1);
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_shown", expect.objectContaining({ rule: "plan_workers_strain", surface: "session_banner" }));
	});

	it("leaves the plan to the chat card when the orchestrator is in Chat", () => {
		show(planCard);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" />, fleet());
		expect(screen.queryByTestId("cloud-suggestion-session")).not.toBeInTheDocument();
		expect(capture).not.toHaveBeenCalled();
	});

	it("shows an agent's own request, in its words", () => {
		show({ ...planCard, ruleId: "agent_requested", requestId: "r1", reason: { agentText: "Six heavy builds." } });
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" terminal />, fleet());
		const banner = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(banner).toHaveAttribute("data-cloud-suggestion", "agent_requested");
		expect(within(banner).getByText("Six heavy builds. In the cloud they keep working when you close the lid.")).toBeInTheDocument();
		expect(outcome).toHaveBeenCalledWith("r1", "shown");
	});

	it("moves the plan's workers, recorded against the session banner", async () => {
		show(planCard);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" terminal />, fleet());
		await userEvent.click(screen.getByRole("button", { name: "Run in cloud" }));
		expect(useCloudSuggestionsStore.getState().batchMove).toEqual({ sessionIds: workers, suggestion: planCard, surface: "session_banner" });
	});

	it("Run on this Mac dismisses it like the card, without snoozing", async () => {
		show(planCard);
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" terminal />, fleet());
		await userEvent.click(screen.getByRole("button", { name: "Run on this Mac" }));
		expect(screen.queryByTestId("cloud-suggestion-session")).not.toBeInTheDocument();
		expect(capture).toHaveBeenLastCalledWith("ao.renderer.cloud_suggestion_dismissed", expect.objectContaining({ rule: "plan_workers_strain", surface: "session_banner" }));
		expect(useCloudSuggestionsStore.getState().history.snoozedUntil).toBeUndefined();
	});

	it("signs in first when signed out, and says so", async () => {
		show(planCard, { ...signedIn, cloudAccount: { cloudEnabled: true, signedIn: false } });
		renderWithApp(<CloudSuggestionSessionBanner sessionId="o1" terminal />, fleet());
		await userEvent.click(screen.getByRole("button", { name: "Run in cloud" }));
		expect(signIn).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("status")).toHaveTextContent("Finish signing in in your browser");
		expect(screen.getByRole("button", { name: "Run in cloud" })).toBeDisabled();
	});
});

describe("lid-closed row", () => {
	it("offers the cloud as the alternative to keeping the Mac awake", () => {
		show({ ruleId: "lid_closed", surface: "lid_setting", priority: 10, targetSessionIds: ["w1"], reason: { runningSessions: 1 } });
		renderWithApp(<CloudSuggestionLidRow />, [workerSession("w1")]);
		expect(screen.getByTestId("cloud-suggestion-lid")).toHaveTextContent("Or move running agents to the cloud");
		expect(screen.getByTestId("cloud-suggestion-lid")).toHaveTextContent("They keep working while this Mac sleeps, without the battery cost.");
		expect(screen.getByRole("button", { name: "Move to cloud" })).toBeInTheDocument();
	});
});

describe("settings switch", () => {
	it("turns suggestions off and remembers it", async () => {
		renderWithApp(<CloudSuggestionsSettingRow />);
		const toggle = screen.getByRole("switch", { name: "Suggest Orchestrator Cloud when this Mac is busy" });
		expect(toggle).toBeChecked();
		await userEvent.click(toggle);
		expect(toggle).not.toBeChecked();
		expect(window.localStorage.getItem("ao.cloudSuggestions.enabled.v1")).toBe("false");
	});
});

describe("off macOS", () => {
	it("says this computer, not this Mac", () => {
		platform.mac = false;
		show(planCard);
		renderWithApp(
			<>
				<CloudSuggestionChatCard sessionId="o1" />
				<CloudSuggestionsSettingRow />
			</>,
		);
		const card = screen.getByRole("region", { name: "Cloud suggestion" });
		expect(within(card).getByText("This computer is at 86% memory and on battery. In the cloud they keep working when you close the lid.")).toBeInTheDocument();
		expect(within(card).getByRole("button", { name: "Run on this computer" })).toBeEnabled();
		expect(screen.getByRole("switch", { name: "Suggest Orchestrator Cloud when this computer is busy" })).toBeChecked();
		expect(document.body.textContent).not.toMatch(/this Mac/);
	});

	it("titles the session list banner with this computer", () => {
		platform.mac = false;
		show({ ruleId: "parallel_sessions", surface: "session_list", priority: 30, targetSessionIds: ["w1", "w2", "w3"], reason: { runningSessions: 6 } });
		renderWithApp(<CloudSuggestionSidebarBanner />);
		expect(screen.getByText("6 agents running on this computer")).toBeInTheDocument();
	});
});
