import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

const fixture = vi.hoisted(() => ({
	getAgentModels: vi.fn(),
	signals: [] as AbortSignal[],
	reads: [] as string[],
}));
const pickerFlag = vi.hoisted(() => ({ on: false, listeners: new Set<() => void>(), set(on: boolean) { this.on = on; this.listeners.forEach((listener) => listener()); } }));
vi.mock("../experiments/store", async () => {
	const React = await import("react");
	const subscribe = (listener: () => void) => { pickerFlag.listeners.add(listener); return () => { pickerFlag.listeners.delete(listener); }; };
	return { useExperiment: (id: string) => React.useSyncExternalStore(subscribe, () => id === "model-picker" && pickerFlag.on) };
});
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
import { useAgentSwitchMenu, type AgentSwitchMenu } from "./useAgentSwitchMenu";

const config = {} as ServerConfig;
let renderer: ReactTestRenderer | undefined;
let menu: AgentSwitchMenu | undefined;
function Harness() { menu = useAgentSwitchMenu({ cfg: config, current: "claude-code", enabled: true }); return null; }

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
	pickerFlag.on = false;
	vi.unstubAllGlobals();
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
	function Switching() { menu = useAgentSwitchMenu({ cfg, current: "claude-code", enabled: true }); return null; }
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
	function Switching() { menu = useAgentSwitchMenu({ cfg, current: "claude-code", enabled: true }); return null; }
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
	function Switching() { menu = useAgentSwitchMenu({ cfg, current, enabled: true }); return null; }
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
	function Switching() { menu = useAgentSwitchMenu({ cfg: config, current, enabled: true }); return null; }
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
	function Switching() { menu = useAgentSwitchMenu({ cfg: config, current, enabled: true }); return null; }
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
	function Switching() { menu = useAgentSwitchMenu({ cfg, current: "claude-code", enabled: true }); return null; }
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

it("builds each agent's full model list only while the model picker is on", async () => {
	await act(async () => { renderer = create(<Harness />); });
	expect(menu?.models.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
	expect(menu?.allModels?.codex).toBeUndefined();
	await act(async () => pickerFlag.set(true));
	expect(menu?.allModels?.codex?.models.map((model) => model.label)).toEqual(["GPT-6-Sol"]);
});
