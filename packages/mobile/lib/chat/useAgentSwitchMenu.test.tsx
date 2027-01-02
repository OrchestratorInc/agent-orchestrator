import { useEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetCloudAccountCaches } from "../cloud/accountCaches";
import { useCloudAgentSwitchMenu } from "../cloud/useCloudAgentSwitchMenu";
import type { CloudChatModels } from "../cloud/types";
import type { ServerConfig } from "../config";

const fixture = vi.hoisted(() => ({
	getAgentModels: vi.fn(),
	signals: [] as AbortSignal[],
	reads: [] as string[],
}));
vi.mock("../api", () => ({
	getAgents: async () => {
		fixture.reads.push("agents");
		const agent = (id: string, label: string) => ({ id, label, authStatus: "authorized" });
		const all = [agent("claude-code", "Claude Code"), agent("codex", "Codex"), agent("cursor", "Cursor")];
		return { supported: all, installed: all, authorized: all };
	},
	getSettings: async () => { fixture.reads.push("settings"); return { defaultSessionMode: "chat", chatHarnesses: ["claude-code", "codex", "cursor"] }; },
	getAgentModels: fixture.getAgentModels,
}));
vi.mock("react-native", () => ({ BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { addListener: () => ({ remove: () => {} }) } }));
import { useAgentSwitchMenu, type AgentSwitchMenu } from "./useAgentSwitchMenu";
import { useChatModelWheel } from "./useChatModelWheel";

const config = {} as ServerConfig;
let renderer: ReactTestRenderer | undefined;
let menu: AgentSwitchMenu | undefined;
function useOpenMenu(input: Parameters<typeof useAgentSwitchMenu>[0]) {
	const value = useAgentSwitchMenu(input);
	const request = value?.requestModels;
	useEffect(() => { request?.(); }, [request]);
	return value;
}
function Harness() { menu = useOpenMenu({ cfg: config, current: "claude-code", enabled: true }); return null; }

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.signals = [];
	fixture.reads = [];
	// Codex answers at once; Cursor is still discovering and only stops when told to.
	fixture.getAgentModels.mockReset().mockImplementation((_cfg: ServerConfig, id: string, _project: unknown, signal: AbortSignal) => {
		fixture.signals.push(signal);
		if (id === "codex") return Promise.resolve({ models: [{ id: "gpt-6-sol", label: "GPT-6-Sol" }] });
		return new Promise(() => {});
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	forgetCloudAccountCaches();
	vi.unstubAllGlobals();
});

it("keeps reading and typing local to the running agent, then loads alternatives on opening the wheel or showing a fallback menu", async () => {
	let wheel: ReturnType<typeof useChatModelWheel>;
	function Picker({ expanded, fallback = false }: { expanded: boolean; fallback?: boolean }) {
		menu = useAgentSwitchMenu({ cfg: config, current: "claude-code", enabled: true });
		wheel = useChatModelWheel({
			snapshot: {
				conversationId: "c", sessionId: "s", harness: "claude-code", mode: "chat", controller: { state: "ready" },
				latestSequence: 0, oldestSequence: 0, hasMoreBefore: false, items: [], turns: [], settings: {}, capabilities: [],
			},
			models: fallback ? [] : [{ id: "opus", displayName: "Opus", default: true }],
			options: [], expanded, onSettings: async () => {}, onOption: async () => [],
			otherAgents: menu && { ...menu, onPick: () => {} },
		});
		return null;
	}
	await act(async () => { renderer = create(<Picker expanded={false} />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	expect(fixture.signals).toHaveLength(0);
	await act(async () => renderer!.update(<Picker expanded />));
	expect(wheel!.listsRunning).toBe(true);
	expect(fixture.signals).toHaveLength(0);
	await act(async () => wheel!.slider.setOpen(true));
	expect(wheel!.agents.find((agent) => agent.id === "codex")?.models.map((item) => item.label)).toContain("GPT-6-Sol");
	await act(async () => { wheel!.slider.setOpen(false); wheel!.slider.setOpen(true); });
	expect(fixture.signals).toHaveLength(2);
	await act(async () => renderer!.update(<Picker key="fallback" expanded={false} fallback />));
	expect(fixture.signals.every((signal) => signal.aborted)).toBe(true);
	expect(wheel!.listsRunning).toBe(false);
	await act(async () => renderer!.update(<Picker key="fallback" expanded fallback />));
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
});

it("shows each agent's models as they arrive, without waiting on one still discovering", async () => {
	await act(async () => { renderer = create(<Harness />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
	expect(menu?.models.cursor).toBeUndefined();
});

it("stops discovery when the chat closes", async () => {
	await act(async () => { renderer = create(<Harness />); });
	expect(fixture.signals).toHaveLength(2);
	expect(fixture.signals.every((signal) => !signal.aborted)).toBe(true);
	act(() => renderer?.unmount());
	renderer = undefined;
	expect(fixture.signals.every((signal) => signal.aborted)).toBe(true);
});

// The app drops its verified connection on every app switch. The menu cleared
// its agents and their models then, and loaded them again on return.
it("keeps the agents and their models while the connection is away, and lists them again once it is back", async () => {
	let cfg: ServerConfig | null = config;
	function Switching() { menu = useOpenMenu({ cfg, current: "claude-code", enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	const listed = menu;
	expect(listed?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
	cfg = null;
	await act(async () => { renderer!.update(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
	// Verified again a moment later: what was read is still good, so the return
	// does not read it again (on a slow link the menu's 2 + one-per-agent reads
	// held up everything the screen needed); only the model list that never
	// arrived, its read cut off by the app leaving, is read again.
	cfg = { ...config };
	fixture.getAgentModels.mockClear();
	fixture.reads.length = 0;
	await act(async () => { renderer!.update(<Switching />); });
	expect(fixture.reads).toEqual([]);
	expect(fixture.getAgentModels.mock.calls.map((call) => call[1])).toEqual(["cursor"]);
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
});

it("reads the menu again on a return once what it read is old", async () => {
	vi.useFakeTimers();
	let cfg: ServerConfig | null = config;
	function Switching() { menu = useOpenMenu({ cfg, current: "claude-code", enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	cfg = null;
	await act(async () => { renderer!.update(<Switching />); });
	await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
	cfg = { ...config };
	fixture.getAgentModels.mockClear();
	fixture.reads.length = 0;
	await act(async () => { renderer!.update(<Switching />); });
	expect(fixture.reads).toEqual(["agents", "settings"]);
	expect(fixture.getAgentModels.mock.calls.map((call) => call[1]).sort()).toEqual(["codex", "cursor"]);
	vi.useRealTimers();
});

// The chat moved to another agent while the connection was away: the list kept
// from before must not offer the agent the chat now runs.
it("never offers the running agent from a list kept while the connection is away", async () => {
	let cfg: ServerConfig | null = config;
	let current = "claude-code";
	function Switching() { menu = useOpenMenu({ cfg, current, enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	cfg = null;
	current = "codex";
	await act(async () => { renderer!.update(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["cursor"]);
});

// A switch can start in Fast mode only on a model with a fast tier: the menu
// reads which from each agent's catalog, and whether its default has one (the
// pick that names no model).
it("reads each agent's models with a Fast mode, and whether its default has one", async () => {
	fixture.getAgentModels.mockImplementation((_cfg: ServerConfig, id: string) => Promise.resolve(id === "codex"
		? { models: [{ id: "gpt-5.5", label: "GPT-5.5", isDefault: true, supportsFast: true }, { id: "gpt-5.5-codex", label: "GPT-5.5 Codex", supportsFast: true }, { id: "gpt-5.1-mini", label: "mini" }] }
		: { models: [{ id: "auto", label: "Auto", isDefault: true }, { id: "fast-one", label: "Fast one", supportsFast: true }] }));
	await act(async () => { renderer = create(<Harness />); });
	expect(menu?.fast).toEqual({
		codex: { models: ["gpt-5.5", "gpt-5.5-codex"], byDefault: true },
		cursor: { models: ["fast-one"], byDefault: false },
	});
});

// Reuse is per agent: switching away and back within the reuse window must
// list the agents read for the agent now running, not the last one's list.
it("lists the right agents after switching away and back", async () => {
	let current = "claude-code";
	function Switching() { menu = useOpenMenu({ cfg: config, current, enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	current = "codex";
	await act(async () => { renderer!.update(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["claude-code", "cursor"]);
	current = "claude-code";
	fixture.reads.length = 0;
	await act(async () => { renderer!.update(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["codex", "cursor"]);
	expect(fixture.reads).toEqual([]);
});

// Another set of agents starts the model lists over; one read a moment ago is
// shown again rather than left out.
it("keeps an agent's models listed when the other agents change", async () => {
	fixture.getAgentModels.mockImplementation((_cfg: ServerConfig, id: string) => Promise.resolve({ models: [{ id: `${id}-1`, label: `${id} model` }] }));
	let current = "claude-code";
	function Switching() { menu = useOpenMenu({ cfg: config, current, enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	expect(menu?.models.cursor?.models.map((model) => model.label)).toEqual(["cursor model"]);
	current = "codex";
	await act(async () => { renderer!.update(<Switching />); });
	expect(menu?.agents.map((agent) => agent.id)).toEqual(["claude-code", "cursor"]);
	expect(menu?.models["claude-code"]?.models.map((model) => model.label)).toEqual(["claude-code model"]);
	expect(menu?.models.cursor?.models.map((model) => model.label)).toEqual(["cursor model"]);
});

// A catalog read that failed (or found nothing) is not something to show for
// five minutes: the next return reads it again.
it("reads an agent's models again on return when the last read failed", async () => {
	let cfg: ServerConfig | null = config;
	fixture.getAgentModels.mockImplementation((_cfg: ServerConfig, id: string) => Promise.resolve(id === "codex"
		? { models: [], refreshState: "error" }
		: { models: [{ id: `${id}-1`, label: `${id} model` }] }));
	function Switching() { menu = useOpenMenu({ cfg, current: "claude-code", enabled: true }); return null; }
	await act(async () => { renderer = create(<Switching />); });
	cfg = null;
	await act(async () => { renderer!.update(<Switching />); });
	cfg = { ...config };
	fixture.getAgentModels.mockClear();
	await act(async () => { renderer!.update(<Switching />); });
	expect(fixture.getAgentModels.mock.calls.map((call) => call[1])).toEqual(["codex"]);
});

// An empty answer from one agent's catalog leaves it on "Automatic", as before.
it("lists Automatic for an agent whose catalog came back empty", async () => {
	fixture.getAgentModels.mockImplementation((_cfg: ServerConfig, id: string) => Promise.resolve(id === "codex" ? null : { models: [] }));
	await act(async () => { renderer = create(<Harness />); });
	expect(menu?.models.codex).toBeDefined();
});

it("builds each agent's full model list for the model picker beside the menu's", async () => {
	await act(async () => { renderer = create(<Harness />); });
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
	expect(menu?.allModels?.codex?.().models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
});

it("drops a machine's models and Fast choices together, including when the next machine fails", async () => {
	const old = { ...config, hostId: "old" };
	const next = { ...config, hostId: "new" };
	const failed = Promise.withResolvers<never>();
	fixture.getAgentModels.mockImplementation(async (cfg, id) => cfg === old
		? { models: [{ id, label: "Local", supportsFast: true }] }
		: failed.promise);
	const seen: (AgentSwitchMenu | undefined)[] = [];
	function Local({ cfg }: { cfg: ServerConfig }) {
		menu = useOpenMenu({ cfg, current: "claude-code", enabled: true });
		seen.push(menu);
		return null;
	}
	await act(async () => { renderer = create(<Local cfg={old} />); });
	expect(menu?.fast?.codex.models).toEqual(["codex"]);
	seen.length = 0;
	await act(async () => { renderer!.update(<Local cfg={next} />); });
	expect(seen.every((entry) => !entry?.models.codex && !entry?.allModels?.codex && !entry?.fast?.codex)).toBe(true);
	await act(async () => failed.reject(new Error("offline")));
	expect(menu?.models.codex.total).toBe(0);
	expect(menu?.allModels?.codex?.().total ?? 0).toBe(0);
	expect(menu?.fast?.codex?.models ?? []).toEqual([]);
});

it("isolates cloud models across organizations, account changes and late responses", async () => {
	const catalog = (id: string) => ({ models: [{ id, displayName: id, default: false }] });
	const late = Promise.withResolvers<CloudChatModels>();
	const current = Promise.withResolvers<CloudChatModels>();
	const client = { listAgentModels: vi.fn().mockResolvedValueOnce(catalog("one")).mockReturnValueOnce(late.promise).mockReturnValueOnce(current.promise) };
	const agents = [{ id: "codex", label: "Codex" }];
	function Cloud({ orgId }: { orgId: string }) {
		menu = useCloudAgentSwitchMenu({ client, orgId, agents });
		return null;
	}
	await act(async () => { renderer = create(<Cloud orgId="a" />); });
	expect(menu?.models.codex.models[0].id).toBe("one");
	await act(async () => { renderer!.update(<Cloud orgId="b" />); });
	expect(menu?.allModels?.codex).toBeUndefined();
	forgetCloudAccountCaches();
	await act(async () => { renderer!.update(<Cloud orgId="b" />); });
	await act(async () => current.resolve(catalog("three")));
	await act(async () => late.resolve(catalog("two")));
	expect(menu?.models.codex.models[0].id).toBe("three");
	expect(menu?.allModels?.codex?.().models[0].id).toBe("three");
});
