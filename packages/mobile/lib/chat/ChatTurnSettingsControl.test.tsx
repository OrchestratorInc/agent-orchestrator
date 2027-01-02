import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConfigOption, ChatModel, ConversationSnapshot } from "./types";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	select: vi.fn(),
	tap: vi.fn(),
	back: new Set<() => boolean>(),
}));
vi.mock("@expo/ui/jetpack-compose", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Box: host("Box"),
		Button: host("Button"),
		DropdownMenu: Object.assign(host("DropdownMenu"), { Trigger: host("DropdownMenuTrigger"), Items: host("DropdownMenuItems") }),
		DropdownMenuItem: Object.assign(host("DropdownMenuItem"), { Text: host("DropdownMenuItemText"), LeadingIcon: host("DropdownMenuItemLeading"), TrailingIcon: host("DropdownMenuItemTrailing") }),
		Host: host("ComposeHost"),
		HorizontalDivider: host("HorizontalDivider"),
		Icon: host("Icon"),
		IconButton: host("IconButton"),
		RNHostView: host("RNHostView"),
		Row: host("Row"),
		Spacer: host("Spacer"),
		Text: host("ComposeText"),
	};
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => {
	const record = (name: string) => (...args: unknown[]) => ({ modifier: name, args });
	return { fillMaxWidth: record("fillMaxWidth"), height: record("height"), padding: record("padding"), semantics: record("semantics"), testID: record("testID"), weight: record("weight"), width: record("width") };
});
vi.mock("../composeMenu.android", async (importOriginal) => {
	const React = await import("react");
	const { useMenuTriggers } = await importOriginal<typeof import("../composeMenu.android")>();
	const h = React.createElement;
	// The shared row and capsule, drawn by their contract: composeMenu's own
	// test covers how they lay out.
	type Capsule = { expanded: boolean; onDismiss(): void; children?: React.ReactNode; harness?: string; title: string; onClick(): void; enabled: boolean; testTag: string; contentDescription: string };
	return {
		ComposerControlsRow: ({ capsule, effort, end }: { capsule: React.ReactNode; effort?: React.ReactElement | null; end?: React.ReactNode }) =>
			h("ComposeHost", null, h("Row", null, capsule, effort ? h("RNHostView", null, effort) : null, end)),
		ModelCapsuleMenu: ({ expanded, onDismiss, children, harness, title, onClick, enabled, testTag, contentDescription }: Capsule) =>
			h("DropdownMenu", { expanded, onDismissRequest: onDismiss },
				h("DropdownMenuTrigger", null, h("Button", { onClick, enabled, modifiers: [{ modifier: "testID", args: [testTag] }, { modifier: "semantics", args: [{ contentDescription }] }] },
					harness ? h("HarnessMark", { harness }) : null, h("ComposeText", null, title))),
				h("DropdownMenuItems", null, children)),
		KEEP_KEYBOARD: { focusable: false },
		SUBMENU: { focusable: false, dismissOnClickOutside: false },
		HarnessMark: (props: object) => React.createElement("HarnessMark", props),
		MenuRow: (props: object) => React.createElement("MenuRow", props),
		PermissionMenuRow: (props: object) => React.createElement("PermissionMenuRow", props),
		useMenuTriggers,
		useCloseMenuOnBack: (open: boolean, close: () => void) => {
			React.useEffect(() => {
				if (!open) return;
				const handler = () => { close(); return true; };
				fixtures.back.add(handler);
				return () => { fixtures.back.delete(handler); };
			}, [open]);
		},
	};
});
vi.mock("react-native", () => ({
	Platform: { OS: "android" },
	StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
}));
vi.mock("../harnessLogoAssets", () => ({ logoFor: () => undefined }));
vi.mock("../toolbarIcon.android", () => ({ materialDrawable: (name: string) => `drawable:${name}` }));
vi.mock("../effort-gauge", () => ({ EffortGaugeButton: "EffortGaugeButton" }));
vi.mock("../effort-slider", () => ({ EffortSliderOverlay: "EffortSliderOverlay" }));
vi.mock("../permission-picker", () => ({ PermissionPickerHost: "PermissionPickerHost", PermissionPickerButton: "PermissionPickerButton" }));
vi.mock("../haptics", () => ({ haptics: { select: fixtures.select, tap: fixtures.tap } }));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemeState: () => ({ scheme: "dark" }),
}));

import { ChatTurnSettingsControl } from "./ChatTurnSettingsControl";
import { createEffortSliderSwitch, type EffortSliderSwitch } from "../useEffortSlider";
import type { PermissionChoice } from "../permission-picker";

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
const models: ChatModel[] = [
	{ id: "opus", displayName: "Opus", efforts: ["low", "high"], defaultEffort: "low" },
	{ id: "haiku", displayName: "Haiku" },
] as ChatModel[];
const fast: ChatConfigOption = { id: "fast", name: "Fast mode", type: "boolean", currentBoolean: false, choices: [] };

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.select.mockClear();
	fixtures.back.clear();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const levels = [{ value: "low", label: "Low", selected: true }, { value: "high", label: "High", selected: false }];
const modes: PermissionChoice[] = [
	{ value: "accept-edits", label: "Accept edits", selected: false, look: "accept-edits" },
	{ value: "auto", label: "Auto-approve", selected: true, look: "auto" },
];

type OtherAgents = NonNullable<Parameters<typeof ChatTurnSettingsControl>[0]["otherAgents"]>;

function render(over: { snapshot?: ConversationSnapshot; models?: ChatModel[]; options?: ChatConfigOption[]; disabled?: boolean; effort?: { choices: typeof levels; slider: EffortSliderSwitch; toggles?: { fast?: boolean; ultracode?: boolean } } | null; permissions?: { choices: PermissionChoice[]; slider: EffortSliderSwitch } | null; otherAgents?: OtherAgents } = {}) {
	const handlers = {
		onSettings: vi.fn(() => Promise.resolve()),
		onOption: vi.fn(() => Promise.resolve([] as ChatConfigOption[])),
		slider: createEffortSliderSwitch(),
		permissions: { choices: modes, slider: createEffortSliderSwitch() },
	};
	const effort = over.effort === null ? undefined : over.effort ?? { choices: levels, slider: handlers.slider };
	const permissions = over.permissions === null ? undefined : over.permissions ?? handlers.permissions;
	act(() => {
		renderer = create(<ChatTurnSettingsControl snapshot={over.snapshot ?? snapshot()} models={over.models ?? models} options={over.options ?? [fast]} disabled={over.disabled} onSettings={handlers.onSettings} onOption={handlers.onOption} effort={effort} permissions={permissions} otherAgents={over.otherAgents} />);
	});
	return handlers;
}
const gauge = () => renderer!.root.findAll((node) => node.type === ("EffortGaugeButton" as never) && node.props.testID === "chat-effort")[0];
const hasTestID = (node: { props: { modifiers?: Array<{ modifier: string; args: unknown[] }> } }, id: string) =>
	node.props.modifiers?.some((modifier) => modifier.modifier === "testID" && modifier.args[0] === id) ?? false;
const trigger = (id: string) => renderer!.root.find((node) => (node.type === ("Button" as never) || node.type === ("IconButton" as never)) && hasTestID(node, id));
const menu = (id: string) => renderer!.root.findAll((node) => node.type === ("DropdownMenu" as never)).find((node) => node.findAll((child) => hasTestID(child, id)).length)!;
const rows = (id: string) => menu(id).findAll((node) => node.type === ("MenuRow" as never) || node.type === ("PermissionMenuRow" as never));
const titles = (id: string) => rows(id).map((row) => [row.props.label ?? row.props.title, row.props.selected ? "on" : "off"]);
const open = (id: string) => act(() => trigger(id).props.onClick());
const pick = (id: string, index: number) => act(() => rows(id)[index].props.onClick());

describe("Android chat controls row", () => {
	// The new task's row: the model's capsule, the effort's speedometer and the
	// approval mode's shield, each opening the new task's Material 3 dropdown.
	it("names the model on its capsule, for TalkBack too, and lists the agent's models, then its other settings", () => {
		render();
		expect(trigger("chat-model").findByType("ComposeText" as never).props.children).toBe("Opus");
		expect(trigger("chat-model").props.modifiers).toContainEqual({ modifier: "semantics", args: [{ contentDescription: "Model, Opus" }] });
		expect(menu("chat-model").props.expanded).toBe(false);
		expect(titles("chat-model")).toEqual([["Opus", "on"], ["Haiku", "off"], ["Fast mode", "off"]]);
		open("chat-model");
		expect(menu("chat-model").props.expanded).toBe(true);
	});

	it("uses only the wheel when available and restores the provider menu when it goes away", () => {
		const onOption = vi.fn(async () => []);
		const props = { snapshot: snapshot(), models, options: [fast], onSettings: vi.fn(), onOption };
		const slider = createEffortSliderSwitch();
		act(() => { renderer = create(<ChatTurnSettingsControl {...props} modelWheel={{ slider }} />); });
		expect(rows("chat-model")).toHaveLength(0);
		open("chat-model");
		expect(slider.isOpen()).toBe(true);
		open("chat-model");
		expect(slider.isOpen()).toBe(false);
		act(() => renderer!.update(<ChatTurnSettingsControl {...props} />));
		open("chat-model");
		expect(menu("chat-model").props.expanded).toBe(true);
		act(() => rows("chat-model").find((row) => row.props.label === "Fast mode")!.props.onClick());
		expect(onOption).toHaveBeenCalledWith("fast", { enabled: true });
	});

	// The speedometer lit to the level, which opens the composer's slider.
	it("draws the effort's speedometer, which opens the composer's slider", () => {
		const { slider } = render();
		expect(gauge().props.disabled).toBe(false);
		expect(gauge().props.open).toBe(false);
		act(() => gauge().props.onPress());
		expect(slider.isOpen()).toBe(true);
		expect(gauge().props.open).toBe(true);
		act(() => gauge().props.onPress());
		expect(slider.isOpen()).toBe(false);
	});

	it("draws no speedometer for a model that takes no effort", () => {
		render({ effort: null });
		expect(gauge()).toBeUndefined();
		render({ effort: { choices: [], slider: createEffortSliderSwitch() } });
		expect(gauge()).toBeUndefined();
	});

	// Claude Haiku takes no effort, but its Ultracode (or a Fast mode) is on the slider.
	it("draws the speedometer with no levels while the slider carries a switch, and opens it", () => {
		const slider = createEffortSliderSwitch();
		render({ effort: { choices: [], slider, toggles: { ultracode: false } } });
		act(() => gauge().props.onPress());
		expect(slider.isOpen()).toBe(true);
		expect(gauge().props.open).toBe(true);
	});

	// The permission mode opens its picker over the composer, as the effort's
	// slider does, and opening either puts the other away.
	it("shows the permission button, which opens its picker and puts the effort slider away", () => {
		const { slider, permissions } = render();
		const button = () => renderer!.root.findAll((node) => node.type === ("PermissionPickerButton" as never) && node.props.testID === "chat-approval")[0];
		expect(button().props.choices).toBe(permissions.choices);
		expect(button().props.slider).toBe(permissions.slider);
		expect(button().props.disabled).toBe(false);
		act(() => slider.setOpen(true));
		act(() => button().props.onPress());
		expect(slider.isOpen()).toBe(false);
		act(() => permissions.slider.setOpen(true));
		act(() => gauge().props.onPress());
		expect(permissions.slider.isOpen()).toBe(false);
	});

	// A host sized only by its content had no width until React Native
	// measured the button, and the capsule, measured then, hid the model's name.
	it("keeps the permission button in a slot of its own size, so the capsule has its room from the start", () => {
		render();
		const button = renderer!.root.findAll((node) => node.type === ("PermissionPickerButton" as never))[0];
		const slot = renderer!.root.findAll((node) => node.type === ("Box" as never) && node.findAll((child) => child === button).length > 0)[0];
		expect(slot.props.modifiers).toEqual([{ modifier: "width", args: [44] }, { modifier: "height", args: [44] }]);
	});

	it("shows no permission button for a chat with no permission setting", () => {
		render({ permissions: null });
		expect(renderer!.root.findAll((node) => node.type === ("PermissionPickerButton" as never))).toHaveLength(0);
	});

	// The M3 menu once listed models only, and with the settings sheet gone
	// Android had no way to reach Fast mode or a provider's other settings.
	it("toggles Fast mode from the model menu, ticked while it is on", () => {
		const { onOption } = render({ options: [{ ...fast, currentBoolean: true }] });
		const fastRow = () => rows("chat-model").find((row) => row.props.label === "Fast mode")!;
		expect(fastRow().props.selected).toBe(true);
		open("chat-model");
		act(() => fastRow().props.onClick());
		expect(onOption).toHaveBeenLastCalledWith("fast", { enabled: false });
		expect(menu("chat-model").props.expanded).toBe(false);
	});

	it("opens a provider's choice setting onto its choices, titled with the current one", () => {
		const verbosity: ChatConfigOption = { id: "verbosity", name: "Verbosity", type: "select", currentValue: "low", choices: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] };
		const { onOption } = render({ options: [fast, verbosity] });
		open("chat-model");
		const setting = rows("chat-model").find((row) => row.props.label === "Verbosity: Low")!;
		act(() => setting.props.onClick());
		const submenu = renderer!.root.findAll((node) => node.type === ("DropdownMenu" as never)).find((node) => node.props.expanded && node.findAll((row) => row.type === ("MenuRow" as never) && row.props.label === "High").length && !node.findAll((row) => row.props.label === "Opus").length)!;
		const choices = submenu.findAll((node) => node.type === ("MenuRow" as never)).filter((row) => row !== setting);
		expect(choices.map((row) => [row.props.label, row.props.selected ? "on" : "off"])).toEqual([["Low", "on"], ["High", "off"]]);
		act(() => choices[1].props.onClick());
		expect(onOption).toHaveBeenLastCalledWith("verbosity", { value: "high" });
	});

	it("saves each choice to the setting it belongs to and closes its menu", () => {
		const { onSettings, onOption } = render();
		open("chat-model");
		pick("chat-model", 1);
		expect(onSettings).toHaveBeenLastCalledWith({ model: "haiku", approvalMode: "auto", reasoningEffort: undefined });
		expect(menu("chat-model").props.expanded).toBe(false);
		expect(onOption).not.toHaveBeenCalled();
		expect(fixtures.select).toHaveBeenCalledTimes(1);
	});

	// A long catalog keeps the newest of each family on top and its older
	// versions one level down.
	it("tucks older versions under Older models", () => {
		const claude = ["Opus 5.5", "Fable 5.1", "Sonnet 5.5", "Haiku 5.5", "Haiku 4.5", "Sonnet 5", "Opus 4.8"]
			.map((displayName, index) => ({ id: `m${index}`, displayName })) as ChatModel[];
		const { onSettings } = render({ models: claude, snapshot: snapshot({ settings: { model: "m0", approvalMode: "auto" } }) });
		const older = () => menu("chat-model").findAll((node) => node.type === ("DropdownMenu" as never))[1];
		const olderRows = () => older().findByType("DropdownMenuItems" as never).findAll((node) => node.type === ("MenuRow" as never));
		const olderTrigger = () => older().findByType("DropdownMenuTrigger" as never).findByType("MenuRow" as never);
		const top = rows("chat-model").filter((row) => !older().findAll((node) => node === row).length);
		expect(top.map((row) => row.props.label)).toEqual(["Opus 5.5", "Fable 5.1", "Sonnet 5.5", "Haiku 5.5", "Fast mode"]);
		expect(olderTrigger().props.label).toBe("Older models");
		expect(olderRows().map((row) => row.props.label)).toEqual(["Haiku 4.5", "Sonnet 5", "Opus 4.8"]);
		open("chat-model");
		act(() => olderTrigger().props.onClick());
		expect(older().props.expanded).toBe(true);
		expect(menu("chat-model").props.expanded).toBe(true);
		act(() => olderRows()[2].props.onClick());
		expect(onSettings).toHaveBeenLastCalledWith({ model: "m6", approvalMode: "auto", reasoningEffort: undefined });
		expect(menu("chat-model").props.expanded).toBe(false);
	});

	// The new task's "Other agents": each agent opens onto its models. A model
	// chosen there only records the pick; the switch runs with the next message.
	const codex = { models: [{ id: "gpt-5.5", label: "GPT-5.5" }], older: [{ id: "gpt-5", label: "GPT-5" }], total: 2, defaultLabel: "GPT-5.5" };
	const agentMenu = () => renderer!.root.findAll((node) => node.type === ("DropdownMenu" as never) && node.findAll((child) => child.type === ("DropdownMenuItem" as never) && hasTestID(child, "chat-agent-codex")).length > 0).at(-1)!;
	const agentItem = () => agentMenu().findByType("DropdownMenuItem" as never);
	const agentRows = () => agentMenu().findByType("DropdownMenuItems" as never).findAll((node) => node.type === ("MenuRow" as never));

	it("lists the other agents under the models and records the model picked there", () => {
		const onPick = vi.fn();
		const { onSettings } = render({ otherAgents: { agents: [{ id: "codex", label: "Codex" }], models: { codex }, onPick } });
		expect(agentItem().findByType("DropdownMenuItemText" as never).findByType("ComposeText" as never).props.children).toBe("Codex");
		expect(agentRows().map((row) => row.props.label)).toEqual(["GPT-5.5 · Default", "GPT-5.5", "Older models", "GPT-5"]);
		open("chat-model");
		act(() => agentItem().props.onClick());
		expect(agentMenu().props.expanded).toBe(true);
		expect(menu("chat-model").props.expanded).toBe(true);
		act(() => agentRows()[0].props.onClick());
		expect(onPick).toHaveBeenCalledWith({ harness: "codex", model: undefined, modelLabel: "GPT-5.5" });
		expect(onSettings).not.toHaveBeenCalled();
		expect(menu("chat-model").props.expanded).toBe(false);
	});

	it("shows a pending pick on the capsule, and the running agent's model chosen again drops it", () => {
		const onPick = vi.fn();
		const { onSettings } = render({ otherAgents: { agents: [{ id: "codex", label: "Codex" }], models: { codex }, pending: { harness: "codex", model: "gpt-5.5", modelLabel: "GPT-5.5" }, onPick } });
		expect(trigger("chat-model").findByType("HarnessMark" as never).props.harness).toBe("codex");
		expect(trigger("chat-model").findByType("ComposeText" as never).props.children).toBe("GPT-5.5");
		expect(agentRows().find((row) => row.props.label === "GPT-5.5")?.props.selected).toBe(true);
		expect(titles("chat-model")[0]).toEqual(["Opus", "off"]);
		pick("chat-model", 0);
		expect(onPick).toHaveBeenCalledWith(undefined);
		expect(onSettings).not.toHaveBeenCalled();
	});

	it("holds the other agents while the agent is working", () => {
		render({ otherAgents: { agents: [{ id: "codex", label: "Codex" }], models: { codex }, disabled: true, onPick: vi.fn() } });
		expect(agentItem().props.enabled).toBe(false);
	});

	it("closes an open menu as a switch starts, and takes nothing more from it", () => {
		const onPick = vi.fn();
		const otherAgents = { agents: [{ id: "codex", label: "Codex" }], models: { codex }, onPick };
		const { onSettings, onOption } = render({ otherAgents });
		open("chat-model");
		act(() => renderer!.update(<ChatTurnSettingsControl snapshot={snapshot()} models={models} options={[fast]} onSettings={onSettings} onOption={onOption} otherAgents={{ ...otherAgents, started: { harness: "codex", modelLabel: "GPT-5.5" } }} />));
		expect(menu("chat-model").props.expanded).toBe(false);
		for (const row of rows("chat-model")) act(() => row.props.onClick());
		expect(onPick).not.toHaveBeenCalled();
		expect(onSettings).not.toHaveBeenCalled();
		expect(onOption).not.toHaveBeenCalled();
	});

	it("writes nothing when the current choice is picked again", () => {
		const { onSettings } = render();
		pick("chat-model", 0);
		expect(onSettings).not.toHaveBeenCalled();
		expect(fixtures.select).not.toHaveBeenCalled();
	});

	it("closes an open menu on back, since it does not take focus", () => {
		render();
		open("chat-model");
		act(() => { for (const handler of [...fixtures.back]) handler(); });
		expect(menu("chat-model").props.expanded).toBe(false);
	});

	// The capsule tapped again flickered its menu, closed by the popup as the
	// finger landed and opened by the capsule's click as it lifted.
	it("closes the model menu on a second tap of the capsule", () => {
		render();
		fixtures.tap.mockClear();
		open("chat-model");
		expect(menu("chat-model").props.expanded).toBe(true);
		expect(fixtures.tap).toHaveBeenCalledOnce();
		act(() => {
			menu("chat-model").props.onDismissRequest();
			trigger("chat-model").props.onClick();
		});
		expect(menu("chat-model").props.expanded).toBe(false);
		open("chat-model");
		expect(menu("chat-model").props.expanded).toBe(true);
		// Pressed without a touch, as TalkBack does, it closes too.
		open("chat-model");
		expect(menu("chat-model").props.expanded).toBe(false);
		expect(fixtures.tap).toHaveBeenCalledTimes(2);
	});

	it("disables every control while the conversation cannot take a change", () => {
		render({ disabled: true });
		expect(gauge().props.disabled).toBe(true);
		expect(trigger("chat-model").props.enabled).toBe(false);
		expect(renderer!.root.findAll((node) => node.type === ("PermissionPickerButton" as never))[0].props.disabled).toBe(true);
	});
});
