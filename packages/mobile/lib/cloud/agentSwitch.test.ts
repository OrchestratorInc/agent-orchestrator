import { describe, expect, it } from "vitest";
import type { SessionInterfaceTransition } from "../chat/api";
import type { ConversationSnapshot } from "../chat/types";
import { agentSwitchDropped, agentSwitchNotice, agentSwitchSettled, agentSwitchTargetOf, cloudAgentSwitchAllowed, cloudAgentSwitchTargets, cloudSwitchSettings, runningAgentSwitch, switchModelLabel, withRunningAgentSwitch, withSwitchEffort } from "./agentSwitch";
import { cloudConversationSnapshot } from "./conversation";
import { cloudTransitionInput } from "./interfaceTransition";
import type { CloudClientEvent, CloudProviderConnection, CloudSession } from "./types";

const connected = (provider: string, validationState = "valid"): CloudProviderConnection =>
	({ provider, label: "default", validationState } as CloudProviderConnection);

const transition = (overrides: Partial<SessionInterfaceTransition> = {}): SessionInterfaceTransition => ({
	id: "tr1", sessionId: "s1", sourceMode: "chat", targetMode: "chat", policy: "drain", phase: "draining",
	sourceHarness: "claude-code", targetHarness: "codex", targetModel: "gpt-5.5",
	createdAt: "2026-12-06T10:00:00Z", updatedAt: "2026-12-06T10:00:00Z", ...overrides,
});

const snapshot = (items: ConversationSnapshot["items"] = []): ConversationSnapshot => ({
	conversationId: "cloud:s1", sessionId: "s1", harness: "claude-code", mode: "chat", controller: { state: "ready" },
	turns: [], items, latestSequence: 4, oldestSequence: 1, hasMoreBefore: false, settings: {}, capabilities: [],
});

describe("cloud agent switch targets", () => {
	it("offers the switchable agents that run in Chat and are signed in, never the running one", () => {
		expect(cloudAgentSwitchTargets({
			switchable: ["claude-code", "codex", "cursor", "opencode", "codex"],
			chatHarnesses: ["claude-code", "codex", "opencode"],
			connections: [connected("claude-code"), connected("codex"), connected("cursor"), connected("opencode", "invalid")],
			current: "claude-code",
		})).toEqual([{ id: "codex", label: "Codex" }]);
	});

	it("offers nothing on a control plane that can't switch agents", () => {
		expect(cloudAgentSwitchTargets({ switchable: undefined, chatHarnesses: ["codex"], connections: [connected("codex")], current: "claude-code" })).toEqual([]);
		expect(cloudAgentSwitchTargets({ switchable: ["codex"], chatHarnesses: ["codex"], connections: [connected("codex")], current: "" })).toEqual([]);
	});

	it("lets only the session's creator switch, in a live Chat session that isn't shared", () => {
		const base = { createdByUserId: "u1", meUserId: "u1", shared: false, terminated: false, chat: true };
		expect(cloudAgentSwitchAllowed(base)).toBe(true);
		expect(cloudAgentSwitchAllowed({ ...base, meUserId: "u2" })).toBe(false);
		expect(cloudAgentSwitchAllowed({ ...base, createdByUserId: undefined })).toBe(false);
		expect(cloudAgentSwitchAllowed({ ...base, meUserId: undefined, createdByUserId: undefined })).toBe(false);
		expect(cloudAgentSwitchAllowed({ ...base, shared: true })).toBe(false);
		expect(cloudAgentSwitchAllowed({ ...base, terminated: true })).toBe(false);
		expect(cloudAgentSwitchAllowed({ ...base, chat: false })).toBe(false);
	});
});

describe("a running cloud agent switch", () => {
	it("tells an agent switch from a switch of interface", () => {
		expect(agentSwitchTargetOf(transition())).toBe("codex");
		expect(agentSwitchTargetOf(transition({ targetHarness: undefined }))).toBeUndefined();
		expect(runningAgentSwitch(transition())).toBeDefined();
		expect(runningAgentSwitch(transition({ targetHarness: undefined }))).toBeUndefined();
		expect(runningAgentSwitch(transition({ phase: "failed" }))).toBeUndefined();
	});

	it("ends the transcript with a Switching line until Cloud's Switched line arrives", () => {
		const shown = withRunningAgentSwitch(snapshot(), transition());
		expect(shown.items.at(-1)).toMatchObject({
			kind: "activity", status: "running",
			detail: { event: "provider_switch", switching: true, sourceHarness: "claude-code", targetHarness: "codex", targetModel: "gpt-5.5" },
		});
		const switched = snapshot([{
			kind: "activity", id: "x", sequence: 5, revision: 1, activityKind: "system", status: "completed", summary: "Switched",
			detail: { event: "provider_switch", sourceHarness: "claude-code", targetHarness: "codex" }, createdAt: "2026-12-06T10:00:05Z",
		}]);
		expect(withRunningAgentSwitch(switched, transition())).toBe(switched);
		const plain = snapshot();
		expect(withRunningAgentSwitch(plain, undefined)).toBe(plain);
	});

	// Cloud dropped the finished switch before the session was read again, and a
	// message sent then carried the old agent's model and effort to the new one.
	it("holds a started switch until the session reads as the new agent, or the switch ends without it", () => {
		expect(agentSwitchSettled("codex", "claude-code", undefined)).toBe(false);
		expect(agentSwitchSettled("codex", "claude-code", transition())).toBe(false);
		expect(agentSwitchSettled("codex", "claude-code", transition({ phase: "completed" }))).toBe(false);
		expect(agentSwitchSettled("codex", "codex", undefined)).toBe(true);
		expect(agentSwitchSettled("codex", "claude-code", transition({ phase: "failed" }))).toBe(true);
		expect(agentSwitchSettled("codex", "claude-code", transition({ phase: "failed", targetHarness: "opencode" }))).toBe(false);
	});

	it("counts a switch as dropped only once it failed or was cancelled", () => {
		expect(agentSwitchDropped(transition({ phase: "failed" }))).toEqual({ id: "tr1", harness: "codex" });
		expect(agentSwitchDropped(transition({ phase: "cancelled" }))).toEqual({ id: "tr1", harness: "codex" });
		for (const phase of ["draining", "completed", "recovery_required"] as const) expect(agentSwitchDropped(transition({ phase }))).toBeUndefined();
		expect(agentSwitchDropped(transition({ phase: "failed", targetHarness: undefined }))).toBeUndefined();
	});

	it("words a failed switch by its agents until it is dismissed", () => {
		expect(agentSwitchNotice(transition({ phase: "failed" }))).toBe("Couldn't switch to Codex. Claude Code keeps the session.");
		expect(agentSwitchNotice(transition({ phase: "failed", errorDetail: "Codex isn't signed in." }))).toBe("Couldn't switch to Codex. Codex isn't signed in.");
		expect(agentSwitchNotice(transition({ phase: "failed", noticeAcknowledgedAt: "2026-12-06T10:01:00Z" }))).toBeUndefined();
		expect(agentSwitchNotice(transition())).toBeUndefined();
		expect(agentSwitchNotice(transition({ phase: "failed", targetHarness: undefined }))).toBeUndefined();
	});
});

describe("asking Cloud for a switch", () => {
	it("sends the new agent and its model with an agent switch, in either mode", () => {
		expect(cloudTransitionInput("chat", "drain", { targetHarness: "codex", model: "gpt-5.5" }))
			.toEqual({ targetMode: "chat", policy: "drain", targetHarness: "codex", model: "gpt-5.5" });
	});

	it("keeps the chat's model off a switch to Chat, as Cloud refuses it there", () => {
		expect(cloudTransitionInput("chat", "interrupt", { model: "opus" })).toEqual({ targetMode: "chat", policy: "interrupt" });
		expect(cloudTransitionInput("tui", "drain", { model: "opus", reasoningEffort: "high" }))
			.toEqual({ targetMode: "tui", policy: "drain", model: "opus", reasoningEffort: "high" });
	});
});

describe("Cloud's Switched line", () => {
	const session = { id: "s1", orgId: "o", projectId: "p", kind: "worker", harness: "codex", displayName: "Task", branch: "b",
		mode: "trusted", interfaceMode: "chat", activityState: "idle", status: "idle", runtimeConnected: true, isTerminated: false,
		createdAt: "2026-12-06T10:00:00Z", updatedAt: "2026-12-06T10:00:00Z" } as CloudSession;
	const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudClientEvent =>
		({ sessionId: "s1", sequence, type, payload, createdAt: `2026-12-06T10:00:0${sequence}Z` });

	it("goes above the message held for the new agent", () => {
		const projected = cloudConversationSnapshot(session, [
			event(1, "chat.user_message", { turnId: "t1", text: "Hi" }),
			event(2, "chat.turn_started", { turnId: "t1" }),
			event(3, "chat.turn_completed", { turnId: "t1" }),
			event(4, "chat.user_message", { turnId: "t2", text: "Now in Codex" }),
			event(5, "chat.agent_switched", { sourceHarness: "claude-code", targetHarness: "codex", targetModel: "gpt-5.5" }),
		]);
		expect(projected.items.map((item) => item.kind === "message" ? item.text : item.summary)).toEqual([
			"Hi", "Switched from Claude Code to Codex", "Now in Codex",
		]);
		expect(projected.items[1]).toMatchObject({ detail: { event: "provider_switch", targetModel: "gpt-5.5" } });
	});

	it("ends the transcript when no message waits, and is skipped without both agents", () => {
		const projected = cloudConversationSnapshot(session, [
			event(1, "chat.agent_switched", { sourceHarness: "claude-code", targetHarness: "codex" }),
			event(2, "chat.agent_switched", { targetHarness: "codex" }),
		]);
		expect(projected.items).toHaveLength(1);
		expect(projected.items[0]).toMatchObject({ kind: "activity", summary: "Switched from Claude Code to Codex" });
	});
});

describe("what a picked cloud agent starts on", () => {
	const models = [
		{ id: "gpt", displayName: "GPT", default: true, efforts: ["low", "medium"], defaultEffort: "low" },
		{ id: "gpt-old", displayName: "GPT Old", default: false, efforts: ["high"], defaultEffort: "high" },
	];
	const agy = [
		{ id: "gemini-3-low", displayName: "Gemini 3 (Low)", default: false },
		{ id: "gemini-3-high", displayName: "Gemini 3 (High)", default: true },
	];

	it("drops a level the model doesn't offer for the model's own", () => {
		expect(cloudSwitchSettings({ harness: "codex", modelLabel: "", model: "gpt-old", effort: "low" }, models, "medium")).toEqual({ model: "gpt-old", reasoningEffort: "high" });
		expect(cloudSwitchSettings({ harness: "codex", modelLabel: "" }, [])).toEqual({});
	});

	it("carries an AGY effort in its model's id", () => {
		const pick = withSwitchEffort({ harness: "agy", modelLabel: "Gemini 3", model: "gemini-3-high" }, agy, { model: "gemini-3-low" });
		expect(pick).toEqual({ harness: "agy", modelLabel: "Gemini 3", model: "gemini-3-low", effort: "low" });
		expect(cloudSwitchSettings(pick, agy, "gemini-3-high")).toEqual({ model: "gemini-3-low" });
	});

	it("restores an AGY level remembered from the model's id, until another is picked", () => {
		const family = { harness: "agy", modelLabel: "Gemini 3", model: "gemini-3-high" };
		expect(cloudSwitchSettings(family, agy, "gemini-3-low")).toEqual({ model: "gemini-3-low" });
		expect(cloudSwitchSettings({ harness: "agy", modelLabel: "" }, agy, "gemini-3-low")).toEqual({ model: "gemini-3-low" });
		expect(cloudSwitchSettings({ harness: "agy", modelLabel: "" }, agy)).toEqual({});
		const high = withSwitchEffort(family, agy, { model: "gemini-3-high" });
		expect(cloudSwitchSettings(high, agy, "gemini-3-low")).toEqual({ model: "gemini-3-high" });
	});

	it("keeps the level of an AGY model listed without one in its id", () => {
		const plain = [{ id: "gemini-3", displayName: "Gemini 3", default: true }, agy[0], agy[1]];
		const low = { harness: "agy", modelLabel: "Gemini 3", model: "gemini-3-low" };
		const medium = withSwitchEffort(low, plain, { model: "gemini-3" });
		expect(cloudSwitchSettings(medium, plain, "gemini-3-low")).toEqual({ model: "gemini-3" });
		expect(cloudSwitchSettings(low, plain, "gemini-3")).toEqual({ model: "gemini-3" });
	});

	it("names the model of a switch read from Cloud", () => {
		const menu = { models: { codex: { models: [], total: 0, defaultLabel: "GPT" } }, chatModels: { codex: models } };
		expect(switchModelLabel({ harness: "codex", modelLabel: "", model: "gpt-old" }, menu)).toBe("GPT Old");
		expect(switchModelLabel({ harness: "codex", modelLabel: "" }, menu)).toBe("GPT");
	});
});
