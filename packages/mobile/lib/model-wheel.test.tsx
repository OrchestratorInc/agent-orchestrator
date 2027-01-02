import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }), focused: { current: null as { focus: () => void } | null }, os: "ios", dismiss: vi.fn() }));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		BackHandler: { addEventListener: () => ({ remove: () => {} }) },
		Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: fixtures.dismiss },
		Platform: { get OS() { return fixtures.os; } },
		TextInput: { State: { currentlyFocusedInput: () => fixtures.focused.current } },
		ScrollView: host("ScrollView"),
		StyleSheet: { create: (styles: object) => styles },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	return { Pressable: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("Pressable", props, children) };
});
vi.mock("./composer-overlay", async () => {
	const React = await import("react");
	return { COMPOSER_CONTROL_RISE: 37, ComposerOverlay: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("ComposerOverlay", props, children) };
});
vi.mock("./AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./api", () => ({ ApiError: class ApiError extends Error {}, apiRequest: vi.fn(), SESSION_SWITCH_TIMEOUT_MS: 1 }));
vi.mock("./AccountUsageAvatar", () => ({ AccountUsageAvatar: "AccountUsageAvatar" }));
vi.mock("./model-search", () => ({ ModelSearchSheet: "ModelSearchSheet" }));
vi.mock("./effort-slider-host", () => ({ useWarmAfterIdle: () => true }));
vi.mock("./haptics", () => ({ haptics: { select: () => {} } }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (make: (theme: object) => object) => make(fixtures.theme) }));
vi.mock("./model-list", () => ({ ModelList: "ModelList", LIST_ROW: 46, LIST_ROWS: 6 }));

import type { AgentAccount } from "./agentAccounts";
import { useChatModelWheel, type WheelAgent } from "./chat/useChatModelWheel";
import { agentLogin } from "./agentLogins";
import { wheelAccounts, wheelLogins, type WheelAccounts, type WheelLogins } from "./model-wheel-accounts";
import { ModelWheelHost, SEARCH_PAGE_GONE_MS } from "./model-wheel";
import { createEffortSliderSwitch } from "./useEffortSlider";

const agents: WheelAgent[] = [
	{ id: "claude-code", label: "Claude", models: [{ key: "opus", label: "Opus", starred: true }, { key: "sonnet", label: "Sonnet" }, { key: "haiku", label: "Haiku" }] },
	{ id: "codex", label: "Codex", models: [{ key: "gpt-old", label: "GPT old" }, { key: "gpt", label: "GPT", starred: true }] },
];

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

const hostType = (node: ReactTestInstance): string => (typeof node.type === "string" ? node.type : "");

function render(over: { chosenAgent?: string; chosenModel?: string; agentsLocked?: boolean; accounts?: WheelAccounts } = {}) {
	const slider = createEffortSliderSwitch();
	const choose = vi.fn();
	const browse = vi.fn();
	const element = (props: { chosenAgent?: string; chosenModel?: string; agentsLocked?: boolean; agents?: WheelAgent[]; settingsLocked?: boolean; active?: boolean; accounts?: WheelAccounts; logins?: WheelLogins }) => (
		<ModelWheelHost
			slider={slider}
			busy={false}
			settingsLocked={props.settingsLocked}
			active={props.active}
			agents={props.agents ?? agents}
			chosenAgent={props.chosenAgent ?? "claude-code"}
			chosenModel={props.chosenModel ?? "opus"}
			runningAgent="claude-code"
			runningModel="opus"
			settings={[]}
			agentsLocked={props.agentsLocked ?? false}
			choose={choose}
			toggleSetting={() => {}}
			onBrowse={browse}
			accounts={props.accounts}
			logins={props.logins}
		/>
	);
	act(() => { renderer = create(element(over)); });
	act(() => slider.setOpen(true));
	const pressable = (testID: string) => renderer!.root.findAll((node) => hostType(node) === "Pressable" && node.props.testID === testID)[0];
	const wheel = (testID: string) => renderer!.root.findAll((node) => hostType(node) === "ModelList" && node.props.testID === testID)[0];
	return {
		slider,
		choose,
		browse,
		agentButton: (id: string) => renderer!.root.findAll((node) => hostType(node) === "Pressable" && node.props.testID === `model-wheel-agent-${id}`)[0],
		pickAgent: (id: string) => act(() => renderer!.root.findAll((node) => hostType(node) === "Pressable" && node.props.testID === `model-wheel-agent-${id}`)[0].props.onPress()),
		modelsWheel: () => wheel("model-wheel-models"),
		pick: (index: number) => act(() => wheel("model-wheel-models").props.onPick(index)),
		rerender: (props: { chosenAgent?: string; chosenModel?: string; agentsLocked?: boolean; agents?: WheelAgent[]; settingsLocked?: boolean; active?: boolean; accounts?: WheelAccounts; logins?: WheelLogins }) => act(() => renderer!.update(element(props))),
		openSearch: () => act(() => renderer!.root.findAll((node) => hostType(node) === "Pressable" && node.props.testID === "model-wheel-search")[0].props.onPress()),
		accountButton: () => pressable("model-wheel-account"),
		openAccounts: () => act(() => pressable("model-wheel-account").props.onPress()),
		accountRow: (id: string) => pressable(`model-wheel-account-${id}`),
		search: () => renderer!.root.findAll((node) => hostType(node) === "ModelSearchSheet")[0],
	};
}

describe("model wheel", () => {
	it("keeps a tap on Default when the other agent names its default as the wheel closes", () => {
		const onPick = vi.fn();
		let slider: ReturnType<typeof createEffortSliderSwitch>;
		function Chat({ ready }: { ready: boolean }) {
			const wheel = useChatModelWheel({
				snapshot: {
					conversationId: "c", sessionId: "s", harness: "claude-code", mode: "chat", controller: { state: "ready" },
					latestSequence: 0, oldestSequence: 0, hasMoreBefore: false, items: [], turns: [], settings: {}, capabilities: [],
				},
				models: [{ id: "opus", displayName: "Opus", default: true }],
				options: [], onSettings: async () => {}, onOption: async () => [],
				otherAgents: {
					agents: [{ id: "codex", label: "Codex" }], onPick,
					models: ready ? { codex: { models: [{ id: "gpt", label: "GPT" }], older: [], total: 1, defaultLabel: "GPT" } } : {},
				},
			});
			slider = wheel.slider;
			return <ModelWheelHost {...wheel} />;
		}
		act(() => { renderer = create(<Chat ready={false} />); });
		act(() => slider.setOpen(true));
		act(() => renderer!.root.findByProps({ testID: "model-wheel-agent-codex" }).props.onPress());
		act(() => {
			renderer!.root.findByProps({ testID: "model-wheel-models" }).props.onPick(0);
			renderer!.update(<Chat ready />);
		});
		expect(onPick).toHaveBeenCalledExactlyOnceWith({ harness: "codex", model: undefined, modelLabel: "GPT" });
	});

	it("chooses the model tapped, once, and puts the list away", () => {
		const { slider, choose, pick } = render();
		pick(2);
		expect(slider.isOpen()).toBe(false);
		expect(choose).toHaveBeenCalledExactlyOnceWith("claude-code", "haiku");
	});

	it("looks at another agent without switching to it, even when the list closes on it", () => {
		const { slider, choose, pickAgent, modelsWheel } = render();
		pickAgent("codex");
		expect(modelsWheel().props.items[modelsWheel().props.index].key).toBe("gpt");
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
		act(() => slider.setOpen(true));
		expect(modelsWheel().props.items[modelsWheel().props.index].key).toBe("opus");
	});

	it("switches to another agent only when one of its models is tapped", () => {
		const { slider, choose, pickAgent, pick } = render();
		pickAgent("codex");
		pick(0);
		expect(slider.isOpen()).toBe(false);
		expect(choose).toHaveBeenCalledExactlyOnceWith("codex", "gpt-old");
	});

	it("chooses nothing when the list closes untouched, and opens where the chat stands next time", () => {
		const { slider, choose, pick, modelsWheel } = render();
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
		act(() => slider.setOpen(true));
		pick(1);
		act(() => slider.setOpen(true));
		expect(modelsWheel().props.index).toBe(0);
	});

	it("drops a pick that lands after the list closes", () => {
		const { slider, choose, pick, modelsWheel } = render();
		act(() => slider.setOpen(false));
		pick(1);
		expect(modelsWheel().props.index).toBe(0);
		act(() => slider.setOpen(true));
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
	});

	it("returns the running agent to its own model while a switch is picked", () => {
		const { slider, choose, pickAgent, modelsWheel } = render({ chosenAgent: "codex", chosenModel: "gpt-old" });
		expect(modelsWheel().props.items[modelsWheel().props.index].key).toBe("gpt-old");
		pickAgent("claude-code");
		expect(modelsWheel().props.items[modelsWheel().props.index].key).toBe("opus");
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
	});

	it("closes its switch, and chooses nothing for an agent only looked at, when the host goes away", () => {
		const { slider, choose, pickAgent } = render();
		pickAgent("codex");
		act(() => renderer!.update(<></>));
		expect(slider.isOpen()).toBe(false);
		expect(choose).not.toHaveBeenCalled();
	});

	it("rebuilds the model list for each agent", () => {
		const { pickAgent, modelsWheel } = render();
		const before = modelsWheel();
		pickAgent("codex");
		expect(modelsWheel()).not.toBe(before);
		expect(modelsWheel().props.accessibilityLabel).toBe("Model");
	});

	it("lists the agents as buttons, the one the wheel shows selected", () => {
		const { agentButton, pickAgent } = render();
		expect(agentButton("claude-code").props.accessibilityState).toEqual({ selected: true, disabled: false });
		expect(agentButton("codex").props.accessibilityState).toEqual({ selected: false, disabled: false });
		pickAgent("codex");
		expect(agentButton("codex").props.accessibilityState).toEqual({ selected: true, disabled: false });
		expect(agentButton("claude-code").props.accessibilityState).toEqual({ selected: false, disabled: false });
	});

	it("holds the other agents' buttons while the agent is working", () => {
		const { agentButton } = render({ agentsLocked: true });
		expect(agentButton("codex").props.disabled).toBe(true);
		expect(agentButton("claude-code").props.disabled).toBe(false);
	});

	it("keeps the running agent's button while a switch is picked and the agent works", () => {
		const { agentButton } = render({ chosenAgent: "codex", chosenModel: "gpt", agentsLocked: true });
		expect(agentButton("claude-code").props.disabled).toBe(false);
	});

	it("chooses no agent looked at once the agent starts working, and goes back to the pair in force", () => {
		const { slider, choose, pickAgent, rerender, modelsWheel } = render();
		pickAgent("codex");
		rerender({ agentsLocked: true });
		expect(modelsWheel().props.items[modelsWheel().props.index].key).toBe("opus");
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
	});

	it("opens the search in place of the panel, and drops an agent only looked at", () => {
		const { slider, choose, pickAgent, openSearch, search } = render();
		expect(search().props.visible).toBe(false);
		pickAgent("codex");
		openSearch();
		expect(slider.isOpen()).toBe(false);
		expect(search().props.visible).toBe(true);
		expect(choose).not.toHaveBeenCalled();
	});

	it("chooses what the search picks and gives the field the keys back once it has gone", () => {
		const field = { focus: vi.fn() };
		fixtures.focused.current = field;
		const { choose, openSearch, search } = render();
		openSearch();
		act(() => search().props.onPick("codex", "gpt-old"));
		expect(choose).toHaveBeenCalledExactlyOnceWith("codex", "gpt-old");
		expect(search().props.visible).toBe(false);
		expect(field.focus).not.toHaveBeenCalled();
		act(() => search().props.onDismissed());
		expect(field.focus).toHaveBeenCalledOnce();
		fixtures.focused.current = null;
	});

	// Android's search page is a dialog window that owns the keys, so they must re-show after it goes.
	it("on Android, puts the keys down with the search and gives them back once the page has gone", () => {
		vi.useFakeTimers();
		fixtures.os = "android";
		fixtures.dismiss.mockClear();
		const field = { focus: vi.fn() };
		fixtures.focused.current = field;
		try {
			const { choose, openSearch, search } = render();
			openSearch();
			act(() => search().props.onPick("codex", "gpt-old"));
			expect(choose).toHaveBeenCalledExactlyOnceWith("codex", "gpt-old");
			expect(fixtures.dismiss).toHaveBeenCalledOnce();
			expect(field.focus).not.toHaveBeenCalled();
			act(() => { vi.advanceTimersByTime(SEARCH_PAGE_GONE_MS); });
			expect(field.focus).toHaveBeenCalledOnce();
		} finally {
			fixtures.os = "ios";
			fixtures.focused.current = null;
			vi.useRealTimers();
		}
	});

	it("chooses no agent looked at once it is no longer offered", () => {
		const { slider, choose, pickAgent, rerender } = render();
		pickAgent("codex");
		rerender({ agents: [agents[0]] });
		act(() => slider.setOpen(false));
		expect(choose).not.toHaveBeenCalled();
	});

	it("puts the wheels and the search away when settings become read-only, choosing nothing", () => {
		const { slider, choose, pickAgent, rerender, openSearch, search } = render();
		pickAgent("codex");
		rerender({ settingsLocked: true });
		expect(slider.isOpen()).toBe(false);
		rerender({});
		openSearch();
		rerender({ settingsLocked: true });
		expect(search().props.visible).toBe(false);
		act(() => search().props.onPick("codex", "gpt-old"));
		expect(choose).not.toHaveBeenCalled();
	});

	it("opens an agent's whole catalog from the search once the search has gone, leaving the keys down", () => {
		const field = { focus: vi.fn() };
		fixtures.focused.current = field;
		const { choose, browse, openSearch, search } = render();
		openSearch();
		act(() => search().props.onBrowse("codex"));
		expect(search().props.visible).toBe(false);
		expect(browse).not.toHaveBeenCalled();
		act(() => search().props.onDismissed());
		expect(browse).toHaveBeenCalledExactlyOnceWith("codex");
		expect(field.focus).not.toHaveBeenCalled();
		expect(choose).not.toHaveBeenCalled();
		fixtures.focused.current = null;
	});

	// A page pushed over the screen (a notification, a shared item) leaves no search page above it.
	it("puts the search away when its screen loses focus, without giving the hidden field the keys back", () => {
		const field = { focus: vi.fn() };
		fixtures.focused.current = field;
		const { choose, openSearch, search, rerender } = render();
		openSearch();
		rerender({ active: false });
		expect(search().props.visible).toBe(false);
		act(() => search().props.onDismissed());
		expect(field.focus).not.toHaveBeenCalled();
		expect(choose).not.toHaveBeenCalled();
		fixtures.focused.current = null;
	});

	it("gives the hidden field no keys when its screen loses focus while a closed search is still going away", () => {
		const field = { focus: vi.fn() };
		fixtures.focused.current = field;
		const { openSearch, search, rerender } = render();
		openSearch();
		act(() => search().props.onClose());
		rerender({ active: false });
		act(() => search().props.onDismissed());
		expect(field.focus).not.toHaveBeenCalled();
		fixtures.focused.current = null;
	});

	it("chooses nothing when the search is cancelled", () => {
		const { choose, openSearch, search } = render();
		openSearch();
		act(() => search().props.onClose());
		expect(search().props.visible).toBe(false);
		expect(choose).not.toHaveBeenCalled();
	});
});

const claudeAccounts: AgentAccount[] = [
	{ id: "a", provider: "claude", email: "alex@example.com", signedIn: true, default: true, limits: { windows: [{ id: "s", label: "Session (5h)", usedPercent: 82 }] } },
	{ id: "w", provider: "claude", email: "work@example.com", signedIn: true, default: false },
	{ id: "o", provider: "claude", email: "old@example.com", signedIn: false, default: false },
];

describe("model wheel accounts", () => {
	const setup = (over: { chosenAgent?: string; chosenModel?: string } = {}) => {
		const onPick = vi.fn();
		const onOpen = vi.fn();
		const accounts = wheelAccounts({ agent: "claude-code", accounts: claudeAccounts, selected: "a", onPick, onOpen });
		return { onPick, onOpen, ...render({ ...over, accounts }) };
	};

	it("offers a single login, listed once, unless it is signed out", () => {
		const twin: AgentAccount = { id: "device-claude", provider: "claude", email: "alex@example.com", device: true, sameLoginAs: "a", signedIn: true, default: false };
		const of = (accounts: AgentAccount[]) => wheelAccounts({ agent: "claude-code", accounts, selected: "a", onPick: () => {} });
		expect(of([claudeAccounts[0]])?.options.map((option) => option.id)).toEqual(["a"]);
		expect(of([claudeAccounts[0], twin])?.options.map((option) => option.id)).toEqual(["a"]);
		expect(of([claudeAccounts[2]])).toBeUndefined();
		expect(of([])).toBeUndefined();
		expect(of(claudeAccounts)?.options.map((option) => option.id)).toEqual(["a", "w", "o"]);
	});

	it("draws no avatar without accounts", () => {
		expect(render().accountButton()).toBeUndefined();
	});

	it("swaps the models for the accounts and back from the avatar, reading usage again as they show", () => {
		const { accountButton, openAccounts, accountRow, modelsWheel, onOpen } = setup();
		expect(accountButton().props.accessibilityLabel).toBe("Account, alex@example.com, 82% of usage limit used");
		openAccounts();
		expect(onOpen).toHaveBeenCalledOnce();
		expect(modelsWheel()).toBeUndefined();
		expect(accountRow("a").props.accessibilityState).toEqual({ checked: true, disabled: false });
		expect(accountRow("w").props.accessibilityState).toEqual({ checked: false, disabled: false });
		openAccounts();
		expect(modelsWheel()).toBeDefined();
		expect(onOpen).toHaveBeenCalledOnce();
	});

	it("picks another account once and puts the picker away, choosing no model", () => {
		const { slider, choose, onPick, openAccounts, accountRow, modelsWheel } = setup();
		openAccounts();
		act(() => accountRow("w").props.onPress());
		expect(onPick).toHaveBeenCalledExactlyOnceWith("w");
		expect(slider.isOpen()).toBe(false);
		expect(choose).not.toHaveBeenCalled();
		act(() => slider.setOpen(true));
		expect(modelsWheel()).toBeDefined();
	});

	it("puts the picker away without a switch when the account in force is tapped", () => {
		const { slider, onPick, openAccounts, accountRow } = setup();
		openAccounts();
		act(() => accountRow("a").props.onPress());
		expect(slider.isOpen()).toBe(false);
		expect(onPick).not.toHaveBeenCalled();
	});

	it("shows a signed-out account that cannot be picked", () => {
		const { onPick, openAccounts, accountRow } = setup();
		openAccounts();
		expect(accountRow("o").props.disabled).toBe(true);
		act(() => accountRow("o").props.onPress());
		expect(onPick).not.toHaveBeenCalled();
	});

	it("goes to an agent's models from the accounts, and hides the avatar for an agent the accounts are not for", () => {
		const { openAccounts, pickAgent, modelsWheel, accountButton } = setup();
		openAccounts();
		pickAgent("claude-code");
		expect(modelsWheel().props.items[0].key).toBe("opus");
		openAccounts();
		pickAgent("codex");
		expect(modelsWheel().props.items[0].key).toBe("gpt-old");
		expect(accountButton()).toBeUndefined();
	});

	it("shows who another agent is signed in as, with nothing to pick, and leaves several accounts to the agent in use", () => {
		const login = agentLogin({ id: "codex", authentication: { state: "authorized", account: { email: "sam@example.com", plan: "pro", method: "account" } } });
		const read = vi.fn();
		const one = wheelLogins({ accountsOf: () => [], loginOf: (agent) => agent === "codex" ? login : undefined, read });
		const { slider, choose, onPick, rerender, pickAgent, openAccounts, accountButton, accountRow } = setup();
		rerender({ logins: one });
		pickAgent("codex");
		expect(accountButton().props.accessibilityLabel).toBe("Account, sam@example.com");
		openAccounts();
		expect(read).toHaveBeenLastCalledWith(true);
		expect(accountRow("login:codex").props).toMatchObject({ accessibilityState: { checked: true }, accessibilityLabel: "sam@example.com, Pro" });
		act(() => accountRow("login:codex").props.onPress());
		expect(slider.isOpen()).toBe(false);
		expect(onPick).not.toHaveBeenCalled();
		expect(choose).not.toHaveBeenCalled();
		expect(wheelLogins({ accountsOf: () => claudeAccounts, loginOf: () => undefined, read }).of("codex")).toBeUndefined();
		const signedOut = ["x", "y"].map((id): AgentAccount => ({ id, provider: "codex", signedIn: false, default: id === "x" }));
		rerender({ logins: one, accounts: wheelAccounts({ agent: "codex", accounts: signedOut, onPick }) });
		act(() => slider.setOpen(true));
		pickAgent("codex");
		expect(accountButton().props.accessibilityLabel).toBe("Account, sam@example.com");
	});

	it("returns to the models when the accounts go away while they show", () => {
		const { openAccounts, rerender, modelsWheel, accountButton } = setup();
		openAccounts();
		rerender({ accounts: undefined });
		expect(modelsWheel()).toBeDefined();
		expect(accountButton()).toBeUndefined();
	});
});
