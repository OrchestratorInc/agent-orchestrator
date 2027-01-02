import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { markAgentSwitched } from "../lib/agent-switch-coachmark";
import { agentSwitchTarget, useCloudAgentSwitch } from "./useCloudAgentSwitch";

const mocks = vi.hoisted(() => ({
	agentSwitchHarnesses: [] as string[],
	chatHarnesses: ["claude-code", "codex", "cursor"] as string[],
	allValid: false,
	agyValidation: undefined as string | undefined,
	start: vi.fn(),
	transition: undefined as unknown,
	starting: false,
	latest: { activityState: "idle", status: "idle" } as { activityState: string; status: string },
	meUserId: "user-1" as string | undefined,
}));

vi.mock("../lib/agent-switch-coachmark", () => ({ markAgentSwitched: vi.fn() }));

vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { getSession: vi.fn(async () => ({ session: mocks.latest })) } }),
}));

vi.mock("./useCloudMeUserId", () => ({ useCloudMeUserId: () => mocks.meUserId }));
vi.mock("./useCloudOffering", () => ({
	useCloudOffering: () => ({ agentSwitchHarnesses: mocks.agentSwitchHarnesses, chatHarnesses: mocks.chatHarnesses }),
}));
vi.mock("./useProviderConnections", () => ({
	useProviderConnections: () => ({ data: mocks.allValid ? mocks.agentSwitchHarnesses.map((provider) => ({ provider, label: "default", validationState: "valid" })) : [
		{ provider: "claude-code", label: "default", validationState: "valid" },
		{ provider: "opencode", label: "default", validationState: "valid" },
		{ provider: "cursor", label: "default", validationState: "invalid" },
		...(mocks.agyValidation ? [{ provider: "agy", label: "default", validationState: mocks.agyValidation }] : []),
	] }),
}));
vi.mock("./useSessionInterfaceTransition", async (original) => ({
	...await original<typeof import("./useSessionInterfaceTransition")>(),
	useSessionInterfaceTransition: () => ({ transition: mocks.transition, starting: mocks.starting, start: mocks.start }),
}));

const session: WorkspaceSession = {
	id: "session-1", workspaceId: "project-1", workspaceName: "Project", title: "Agent", provider: "codex",
	kind: "worker", mode: "chat", status: "idle", updatedAt: "2026-10-01T00:00:00Z", prs: [], cloud: { orgId: "org-1", createdByUserId: "user-1" },
};

describe("useCloudAgentSwitch", () => {
	beforeEach(() => {
		mocks.agentSwitchHarnesses = ["claude-code", "codex", "cursor", "opencode"];
		mocks.chatHarnesses = ["claude-code", "codex", "cursor"];
		mocks.allValid = false;
		mocks.agyValidation = undefined;
		mocks.start.mockReset().mockResolvedValue({});
		mocks.transition = undefined;
		mocks.starting = false;
		mocks.latest = { activityState: "idle", status: "idle" };
		mocks.meUserId = "user-1";
	});

	const terminalAgents = ["claude-code", "codex", "cursor", "agy", "opencode", "grok"] as const;
	it.each(terminalAgents.flatMap((source) => terminalAgents.filter((target) => source !== target).map((target) => ({ source, target }))))(
		"switches idle terminals from $source to $target with only the requested options", async ({ source, target }) => {
			mocks.agentSwitchHarnesses = [...terminalAgents];
			mocks.allValid = true;
			const current = renderHook(() => useCloudAgentSwitch({ ...session, mode: "tui", provider: source })).result.current;
			expect(current.agents.map((agent) => agent.id)).toContain(target);
			const model = target === "opencode" ? "custom/model" : target === "agy" ? "gemini-3-pro-high" : undefined;
			await current.start({ harness: target, model, shownEffort: target === "agy" ? "high" : undefined });
			expect(mocks.start.mock.calls[0][0]).toStrictEqual({ targetMode: "tui", targetHarness: target, policy: "interrupt", ...(model ? { model } : {}) });
		},
	);

	it("records a switch once it commits, even one made while nothing watched the session", async () => {
		const id = "session-switch-signal";
		const first = renderHook(() => useCloudAgentSwitch({ ...session, id, mode: "tui" }));
		await first.result.current.start({ harness: "claude-code" });
		// Starting a switch only asks for it.
		expect(markAgentSwitched).not.toHaveBeenCalled();
		first.unmount();
		renderHook(() => useCloudAgentSwitch({ ...session, id, mode: "tui", provider: "claude-code" }));
		expect(markAgentSwitched).toHaveBeenCalledWith(id);
		vi.mocked(markAgentSwitched).mockClear();
		renderHook(() => useCloudAgentSwitch({ ...session, id: "another-session", provider: "opencode" }));
		expect(markAgentSwitched).not.toHaveBeenCalled();
	});

	it("offers agents the control plane can switch to and the person is signed in to, with a Chat in Chat", () => {
		const chat = renderHook(() => useCloudAgentSwitch(session)).result.current;
		expect(chat.agents.map((agent) => agent.id)).toEqual(["claude-code", "codex"]);
		expect(chat.available).toBe(true);
		const terminal = renderHook(() => useCloudAgentSwitch({ ...session, mode: "tui" })).result.current;
		expect(terminal.agents.map((agent) => agent.id)).toEqual(["claude-code", "codex", "opencode"]);
	});

	it.each(["chat", "tui"] as const)("offers and switches to and from Agy in %s using the connected account", async (mode) => {
		mocks.agentSwitchHarnesses = ["claude-code", "codex", "agy"];
		mocks.chatHarnesses = ["claude-code", "codex", "agy"];
		mocks.agyValidation = "valid";
		const toAgy = renderHook(() => useCloudAgentSwitch({ ...session, mode })).result.current;
		expect(toAgy.agents.map((agent) => agent.id)).toEqual(["claude-code", "codex", "agy"]);
		expect(toAgy.available).toBe(true);
		// agy lists model variants: the effort is part of the model id, so a shown effort is not sent.
		await toAgy.start({ harness: "agy", model: "gemini-3-pro-high", shownEffort: "high" });
		expect(mocks.start).toHaveBeenLastCalledWith({ targetMode: mode, policy: mode === "chat" ? "drain" : "interrupt", targetHarness: "agy", model: "gemini-3-pro-high" });
		const fromAgy = renderHook(() => useCloudAgentSwitch({ ...session, provider: "agy", mode })).result.current;
		expect(fromAgy.available).toBe(true);
		await fromAgy.start({ harness: "claude-code" });
		expect(mocks.start).toHaveBeenLastCalledWith({ targetMode: mode, policy: mode === "chat" ? "drain" : "interrupt", targetHarness: "claude-code" });
	});

	it.each([
		{ missing: "switch capability", switches: ["codex"], chat: ["codex", "agy"], account: "valid" },
		{ missing: "Chat capability", switches: ["codex", "agy"], chat: ["codex"], account: "valid" },
		{ missing: "account", switches: ["codex", "agy"], chat: ["codex", "agy"], account: undefined },
		{ missing: "valid account", switches: ["codex", "agy"], chat: ["codex", "agy"], account: "invalid" },
	])("hides Agy without $missing", ({ switches, chat, account }) => {
		mocks.agentSwitchHarnesses = switches;
		mocks.chatHarnesses = chat;
		mocks.agyValidation = account;
		const current = renderHook(() => useCloudAgentSwitch(session)).result.current;
		expect(current.agents.map((agent) => agent.id)).toEqual(["codex"]);
		expect(current.available).toBe(false);
	});

	it("preserves creator-only switching for an Agy session", () => {
		mocks.agentSwitchHarnesses = ["claude-code", "agy"];
		mocks.chatHarnesses = ["claude-code", "agy"];
		mocks.agyValidation = "valid";
		mocks.meUserId = "another-user";
		expect(renderHook(() => useCloudAgentSwitch({ ...session, provider: "agy" })).result.current.available).toBe(false);
	});

	it("offers nothing where the control plane cannot switch, or the session is deleted", () => {
		mocks.agentSwitchHarnesses = [];
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current.available).toBe(false);
		mocks.agentSwitchHarnesses = ["claude-code", "codex"];
		expect(renderHook(() => useCloudAgentSwitch({ ...session, isTerminated: true })).result.current.available).toBe(false);
		expect(renderHook(() => useCloudAgentSwitch(undefined)).result.current.available).toBe(false);
	});

	// The new agent runs on the creator's login for it: the control plane
	// refuses anyone else (403), an org admin included, so nobody else is offered it.
	it("offers the switch only to the session's creator", () => {
		mocks.meUserId = "user-2";
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current.available).toBe(false);
		mocks.meUserId = undefined;
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current.available).toBe(false);
		mocks.meUserId = "user-1";
		expect(renderHook(() => useCloudAgentSwitch({ ...session, cloud: { orgId: "org-1" } })).result.current.available).toBe(false);
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current.available).toBe(true);
	});

	it("starts the switch in the session's interface with the picked model and effort, draining Chat", async () => {
		const { result } = renderHook(() => useCloudAgentSwitch(session));
		await result.current.start({ harness: "claude-code", model: "claude-opus-4-5", shownEffort: "high" });
		expect(mocks.start).toHaveBeenCalledWith({ targetMode: "chat", policy: "drain", targetHarness: "claude-code", model: "claude-opus-4-5", reasoningEffort: "high" });
	});

	it("stops an idle terminal directly, which cannot prove it is idle, and refuses while its agent works", async () => {
		const { result } = renderHook(() => useCloudAgentSwitch({ ...session, mode: "tui" }));
		await result.current.start({ harness: "claude-code" });
		expect(mocks.start).toHaveBeenCalledWith({ targetMode: "tui", policy: "interrupt", targetHarness: "claude-code" });
		mocks.start.mockClear();
		mocks.latest = { activityState: "active", status: "working" };
		await expect(result.current.start({ harness: "claude-code" })).rejects.toThrow("The agent is working");
		expect(mocks.start).not.toHaveBeenCalled();
	});

	it("reports a running agent switch, not an interface switch", () => {
		mocks.transition = { id: "t", phase: "draining", sourceMode: "chat", targetMode: "chat", targetHarness: "claude-code" };
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current).toMatchObject({ switching: true, running: { targetHarness: "claude-code" } });
		mocks.transition = { id: "t", phase: "draining", sourceMode: "chat", targetMode: "tui" };
		expect(renderHook(() => useCloudAgentSwitch(session)).result.current.switching).toBe(false);
		expect(agentSwitchTarget({ targetHarness: "" })).toBeUndefined();
	});
});
