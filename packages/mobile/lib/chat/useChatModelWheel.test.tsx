import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentFastModels, PendingAgentSwitch } from "../agentSwitch";
import type { SpawnAgentModels } from "../spawn-composer-controls.types";
import type { ChatConfigOption, ChatModel, ConversationSnapshot } from "./types";

vi.mock("react-native", () => ({ BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { addListener: () => ({ remove: () => {} }) } }));

import { useChatModelWheel } from "./useChatModelWheel";

const snapshot = (over: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
	conversationId: "c",
	sessionId: "s",
	harness: "claude-code",
	mode: "chat",
	controller: { state: "ready" },
	latestSequence: 0,
	oldestSequence: 0,
	hasMoreBefore: false,
	turns: [],
	items: [],
	settings: { model: "opus", approvalMode: "auto" },
	capabilities: [],
	...over,
});
const models = [
	{ id: "opus", displayName: "Opus", efforts: ["low", "high"], defaultEffort: "low" },
	{ id: "haiku", displayName: "Haiku" },
] as ChatModel[];
const codex = { id: "codex", label: "Codex" };

let renderer: ReactTestRenderer | undefined;
let wheel: ReturnType<typeof useChatModelWheel>;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

function render(pending?: PendingAgentSwitch, over: { fastOnEffort?: boolean; fast?: Record<string, AgentFastModels>; models?: ChatModel[]; codexModels?: SpawnAgentModels } = {}) {
	const onSettings = vi.fn(() => Promise.resolve());
	const onOption = vi.fn(() => Promise.resolve([] as ChatConfigOption[]));
	const onPick = vi.fn();
	function Harness() {
		wheel = useChatModelWheel({
			snapshot: snapshot(),
			models: over.models ?? (over.fastOnEffort === undefined ? models : [{ ...models[0], supportsFast: true }, models[1]]),
			fastOnEffort: over.fastOnEffort,
			options: [],
			onSettings,
			onOption,
			otherAgents: { agents: [codex], models: { codex: over.codexModels ?? { models: [{ id: "fable-5-1", label: "Fable 5.1" }], older: [{ id: "fable-5", label: "Fable 5" }], total: 2, defaultLabel: "Fable 5.1" } }, fast: over.fast, pending, onPick },
		});
		return null;
	}
	act(() => { renderer = create(<Harness />); });
	return { onSettings, onPick };
}

describe("chat model wheel", () => {
	// Two wheels, as iOS's date picker: the agent, then its models.
	it("lists the running agent first with its models, then the others with a default first and older last", () => {
		render();
		expect(wheel.agents.map((agent) => agent.label)).toEqual(["Claude", "Codex"]);
		expect(wheel.agents[0].models.map((model) => model.label)).toEqual(["Opus", "Haiku"]);
		// Another agent's default is starred where it is listed, not listed twice.
		expect(wheel.agents[1].models.map((model) => [model.label, Boolean(model.starred)])).toEqual([["Fable 5.1", true], ["Fable 5", false]]);
		expect(wheel.chosenAgent).toBe("claude-code");
		expect(wheel.chosenModel).toBe("opus");
	});

	it("stars the provider's own default choice when the models come from its options", () => {
		const option = { id: "model", name: "Model", category: "model", type: "select", currentValue: "default", choices: [{ value: "default", name: "Opus 5.5" }, { value: "sonnet", name: "Sonnet 5.5" }] } as ChatConfigOption;
		function Harness() {
			wheel = useChatModelWheel({ snapshot: snapshot({ settings: { approvalMode: "auto" } }), models: [], options: [option], onSettings: vi.fn(() => Promise.resolve()), onOption: vi.fn(() => Promise.resolve([] as ChatConfigOption[])) });
			return null;
		}
		act(() => { renderer = create(<Harness />); });
		expect(wheel.agents[0].models.map((model) => [model.label, Boolean(model.starred)])).toEqual([["Opus 5.5", true], ["Sonnet 5.5", false]]);
	});

	it("stars another agent's default by its id when two of its models share a label", () => {
		render(undefined, { codexModels: { models: [{ id: "gpt-a", label: "GPT" }, { id: "gpt-b", label: "GPT" }], total: 2, defaultLabel: "GPT", defaultId: "gpt-b" } });
		expect(wheel.agents[1].models.map((model) => [model.key, Boolean(model.starred)])).toEqual([["gpt-a", false], ["gpt-b", true]]);
	});

	it("says when the running agent is not among the agents listed, so the composer keeps its menu", () => {
		render();
		expect(wheel.listsRunning).toBe(true);
		act(() => renderer?.unmount());
		render(undefined, { models: [] });
		expect(wheel.agents.map((agent) => agent.id)).toEqual(["codex"]);
		expect(wheel.listsRunning).toBe(false);
	});

	it("ignores a wheel resting on a model no longer listed without cancelling the pending switch", () => {
		const { onSettings, onPick } = render({ harness: "codex", modelLabel: "Default" });
		act(() => wheel.choose("claude-code", "removed"));
		expect(onSettings).not.toHaveBeenCalled();
		expect(onPick).not.toHaveBeenCalled();
	});

	it("saves the running agent's model where the wheel rests, and nothing for the one already in effect", () => {
		const { onSettings, onPick } = render();
		act(() => wheel.choose("claude-code", "opus"));
		expect(onSettings).not.toHaveBeenCalled();
		act(() => wheel.choose("claude-code", "haiku"));
		expect(onSettings).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "haiku" }));
		expect(onPick).not.toHaveBeenCalled();
	});

	// Another agent's model only records the switch, which runs with the next message.
	it("records a switch to another agent's model", () => {
		const { onSettings, onPick } = render();
		act(() => wheel.choose("codex", "fable-5"));
		expect(onPick).toHaveBeenLastCalledWith({ harness: "codex", model: "fable-5", modelLabel: "Fable 5" });
		act(() => wheel.choose("codex", wheel.agents[1].models[0].key));
		expect(onPick).toHaveBeenLastCalledWith({ harness: "codex", model: "fable-5-1", modelLabel: "Fable 5.1" });
		expect(onSettings).not.toHaveBeenCalled();
	});

	// Desktop's otherAgentSource keeps Fast mode on another model that has it,
	// and Ultracode on every Claude Code model.
	it("keeps what was turned on for the switch when the wheel moves to another model of the same agent", () => {
		const fast = { codex: { models: ["fable-5-1"], byDefault: true } };
		const { onPick } = render({ harness: "codex", model: "fable-5", modelLabel: "Fable 5", fastMode: true, ultracode: true }, { fast });
		act(() => wheel.choose("codex", "fable-5-1"));
		expect(onPick).toHaveBeenLastCalledWith({ harness: "codex", model: "fable-5-1", modelLabel: "Fable 5.1", fastMode: true, ultracode: true });
		const { onPick: again } = render({ harness: "codex", model: "fable-5-1", modelLabel: "Fable 5.1", fastMode: true }, { fast: { codex: { models: ["fable-5-1"], byDefault: false } } });
		act(() => wheel.choose("codex", "fable-5"));
		expect(again.mock.calls.at(-1)?.[0]).toStrictEqual({ harness: "codex", model: "fable-5", modelLabel: "Fable 5" });
	});

	it("stands on the switch picked, and drops it when the running agent is chosen again", () => {
		const { onPick } = render({ harness: "codex", model: "fable-5", modelLabel: "Fable 5" });
		expect(wheel.chosenAgent).toBe("codex");
		expect(wheel.chosenModel).toBe("fable-5");
		// What the chat runs now, for the wheels to return to.
		expect(wheel.runningAgent).toBe("claude-code");
		expect(wheel.runningModel).toBe("opus");
		act(() => wheel.choose("codex", "fable-5"));
		expect(onPick).not.toHaveBeenCalled();
		act(() => wheel.choose("claude-code", "opus"));
		expect(onPick).toHaveBeenCalledExactlyOnceWith(undefined);
	});

	it("stands a switch to an agent's own default on its starred model", () => {
		render({ harness: "codex", modelLabel: "Fable 5.1" });
		expect(wheel.chosenAgent).toBe("codex");
		expect(wheel.chosenModel).toBe("fable-5-1");
	});

	// Rolled away and back, the wheels close on the starred model the switch
	// stands on: saving it would pin the model and stop following the default.
	it("keeps a switch to an agent's own default when the wheels close on its starred model", () => {
		const { onPick } = render({ harness: "codex", modelLabel: "Fable 5.1" });
		act(() => wheel.choose("codex", "fable-5-1"));
		expect(onPick).not.toHaveBeenCalled();
		// Another of its models is still a change.
		act(() => wheel.choose("codex", "fable-5"));
		expect(onPick).toHaveBeenCalledExactlyOnceWith({ harness: "codex", model: "fable-5", modelLabel: "Fable 5" });
	});

	// Where the effort slider shows, Fast mode is its bolt and not a row here.
	it("lists Fast mode under the wheels only while the effort slider does not carry it", () => {
		render(undefined, { fastOnEffort: false });
		expect(wheel.settings.map((setting) => setting.label)).toEqual(["Fast mode"]);
		render(undefined, { fastOnEffort: true });
		expect(wheel.settings).toEqual([]);
	});

	// The next message goes to the picked agent, so the running one's Fast mode is not offered.
	it("leaves the running agent's Fast mode out while a switch to another agent is picked", () => {
		render({ harness: "codex", modelLabel: "Fable 5.1" }, { fastOnEffort: false });
		expect(wheel.settings).toEqual([]);
	});
});
