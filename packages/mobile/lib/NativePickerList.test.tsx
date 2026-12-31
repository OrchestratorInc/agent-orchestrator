import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "android" }));

vi.mock("@expo/ui", async () => {
	const { createElement } = await import("react");
	const host = (name: string) => (props: { children?: ReactNode }) => createElement(name, props, props.children);
	return { FieldGroup: Object.assign(host("FieldGroup"), { Section: host("FieldGroupSection") }), Host: "Host", ListItem: "ListItem" };
});
vi.mock("@expo/ui/jetpack-compose", async () => {
	const { createElement } = await import("react");
	const host = (name: string) => (props: { children?: ReactNode }) => createElement(name, props, props.children);
	return {
		ListItem: Object.assign(host("ComposeListItem"), {
			LeadingContent: host("LeadingContent"),
			HeadlineContent: host("HeadlineContent"),
			SupportingContent: host("SupportingContent"),
			TrailingContent: host("TrailingContent"),
		}),
		RadioButton: "RadioButton",
		RNHostView: "RNHostView",
		Surface: host("Surface"),
		Text: "ComposeText",
	};
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
	alpha: (value: number) => ({ alpha: value }),
	fillMaxWidth: () => ({ fillMaxWidth: true }),
	selectable: (selected: boolean, handler: () => void, role: string) => ({ selectable: { selected, handler, role } }),
}));
vi.mock("@expo/ui/swift-ui", () => ({ Text: "SwiftUIText" }));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
	accessibilityAddTraits: (traits: string[]) => ({ traits }),
	disabled: (value: boolean) => ({ disabled: value }),
	font: (params: object) => ({ font: params }),
	foregroundStyle: (style: unknown) => ({ foregroundStyle: style }),
	refreshable: (handler: () => Promise<void>) => ({ refreshable: handler }),
	scrollContentBackground: (visible: string) => ({ scrollContentBackground: visible }),
	scrollIndicators: (visible: string) => ({ scrollIndicators: visible }),
}));
vi.mock("react-native", async () => {
	const { createElement } = await import("react");
	// Draws every row, with the header, empty state and footer around them.
	function FlatList(props: { data: unknown[]; renderItem(info: { item: unknown; index: number }): ReactElement; ListHeaderComponent?: ReactElement; ListEmptyComponent?: ReactElement; ListFooterComponent?: ReactElement }) {
		return createElement("FlatList", props, props.ListHeaderComponent, ...props.data.map((item, index) => props.renderItem({ item, index })), props.data.length ? null : props.ListEmptyComponent, props.ListFooterComponent);
	}
	return {
		FlatList,
		Platform: { get OS() { return platform.OS; } },
		RefreshControl: "RefreshControl",
		StyleSheet: { create: <T,>(styles: T) => styles },
		Text: "Text",
		View: "View",
	};
});
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./refreshControlColors", () => ({ refreshControlColors: () => ({ tintColor: "accent" }) }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => ({ accent: "accent", amber: "amber" }),
	useThemedStyles: (factory: (theme: object) => object) => factory({}),
	useThemeState: () => ({ scheme: "dark" }),
}));

vi.mock("./haptics", () => ({ haptics: { select() {} } }));
vi.mock("./ui", () => ({ SheetHeader: "SheetHeader" }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./chat/ComposerSearchField", () => ({ ComposerSearchField: "ComposerSearchField" }));

import { ModelPickerSheet } from "./ModelPickerSheet";
import { NativePickerList, pickerSections, type PickerOption } from "./NativePickerList";

import { cloudModelCatalog } from "./cloud/spawnSource";
import { availableSpawnModel, defaultRowModelToSend, menuModels, modelOverride, modelVariantAtEffort, variantEffortModel } from "./spawnModel";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	platform.OS = "android";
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

const Logo = "Logo" as unknown as () => ReactElement;
const options: PickerOption[] = [
	{ id: "claude-code", title: "Claude Code", mark: <Logo /> },
	{ id: "codex", title: "Codex", detail: "Needs auth", warn: true },
	{ id: "aider", title: "Aider", detail: "Needs install", disabled: true },
];

function render(over: Partial<Parameters<typeof NativePickerList>[0]> = {}) {
	const handlers = { onSelect: vi.fn(), onRefresh: vi.fn(() => Promise.resolve()) };
	act(() => {
		renderer = create(<NativePickerList header={<Logo />} options={options} selected="claude-code" refreshing={false} {...handlers} {...over} />);
	});
	return handlers;
}
const byType = (type: string) => renderer!.root.findAll((node) => (node.type as unknown) === type);

describe("Android picker list", () => {
	it("draws each choice as a Material list item led by a radio button", () => {
		const { onSelect } = render();
		expect(byType("RadioButton").map((node) => node.props.selected)).toEqual([true, false, false]);
		const [, second, third] = byType("ComposeListItem");
		expect(second.props.modifiers[0].selectable).toMatchObject({ selected: false, role: "radioButton" });
		act(() => second.props.modifiers[0].selectable.handler());
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("codex");
		// Not choosable: dimmed, not selectable, and inside a disabled click
		// target, which TalkBack reads as one node that is disabled.
		const surfaces = byType("Surface");
		expect(surfaces).toHaveLength(1);
		expect(surfaces[0].props.enabled).toBe(false);
		expect(surfaces[0].findByType("ComposeListItem" as never)).toBe(third);
		// Its handler never picks the row: Codex, above, is still the only choice made.
		surfaces[0].props.onClick();
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("codex");
	});

	it("refreshes from a pull, keeps taps while the keyboard is up, and says why it is empty", () => {
		const { onRefresh } = render({ options: [], empty: "No agents reported." });
		const list = renderer!.root.findByType("FlatList" as never);
		expect(list.props.keyboardShouldPersistTaps).toBe("handled");
		list.props.refreshControl.props.onRefresh();
		expect(onRefresh).toHaveBeenCalledOnce();
		expect(renderer!.root.findAll((node) => node.props.children === "No agents reported.")).toHaveLength(1);
	});
});

describe("iOS picker list", () => {
	it("draws a Form whose current row is ticked and announced as selected", () => {
		platform.OS = "ios";
		const { onSelect } = render();
		const rows = byType("ListItem");
		expect(rows.map((row) => row.props.children)).toEqual(["Claude Code", "Codex", "Aider"]);
		expect(rows[0].props.modifiers).toEqual([{ traits: ["isSelected"] }]);
		act(() => rows[1].props.onPress());
		expect(onSelect).toHaveBeenCalledExactlyOnceWith("codex");
		expect(rows[2].props.onPress).toBeUndefined();
		expect(rows[2].props.modifiers).toEqual([{ disabled: true }]);
		// Every detail at footnote size; a plain one in the secondary label colour.
		expect(rows[2].props.supportingText.props.children).toBe("Needs install");
		expect(rows[2].props.supportingText.props.modifiers).toEqual([{ font: { textStyle: "footnote" } }, { foregroundStyle: { type: "color", color: "secondaryLabel" } }]);
	});

	it("refreshes when the Form is pulled down", async () => {
		platform.OS = "ios";
		const { onRefresh } = render();
		const form = renderer!.root.find((node) => (node.type as unknown) === "FieldGroup");
		const refresh = form.props.modifiers.find((modifier: { refreshable?: () => Promise<void> }) => modifier.refreshable).refreshable;
		await refresh();
		expect(onRefresh).toHaveBeenCalledOnce();
	});
});

describe("picker sections", () => {
	const grouped: PickerOption[] = [
		{ id: "all", title: "All changes", section: "Working tree" },
		{ id: "staged", title: "Staged", section: "Working tree" },
		{ id: "commits", title: "All commits", section: "Commits" },
		{ id: "c1", title: "Fix", section: "Commits" },
	];

	it("groups consecutive options that share a title", () => {
		expect(pickerSections(grouped).map((section) => [section.title, section.options.map((option) => option.id)])).toEqual([
			["Working tree", ["all", "staged"]],
			["Commits", ["commits", "c1"]],
		]);
		expect(pickerSections(options)).toEqual([{ title: undefined, options }]);
	});

	it("titles each group as a Form section on iOS", () => {
		platform.OS = "ios";
		render({ options: grouped, selected: "all" });
		expect(byType("FieldGroupSection").map((section) => section.props.title)).toEqual(["Working tree", "Commits"]);
	});

	it("heads each group on Android with a title its first row carries", () => {
		render({ options: grouped, selected: "all" });
		const headers = renderer!.root.findAll((node) => (node.type as unknown) === "Text" && node.props.accessibilityRole === "header");
		expect(headers.map((node) => node.props.children)).toEqual(["Working tree", "Commits"]);
	});
});

it("keeps the chosen effort and shows why locked Cloud models cannot be picked", () => {
	const reason = "Needs Google AI Pro or Ultra";
	const selected = "gemini-4-hydrogen-low";
	const catalog = cloudModelCatalog("agy", {
		models: [{ id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", default: true },
			{ id: selected, displayName: "Gemini 4 Hydrogen (Low)", default: false },
			{ id: "gemini-4-carbon-low", displayName: "Gemini 4 Carbon (Low)", default: false }],
		unavailableModels: [{ id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", default: false, description: reason },
			{ id: "gemini-4-neon-low", displayName: "Gemini 4 Neon (Low)", default: false, description: reason },
			{ id: "gemini-4-carbon-high", displayName: "Gemini 4 Carbon (High)", default: false, description: reason }],
	});
	const menu = menuModels(catalog.models, "", Infinity, "agy");
	expect(menu.models.map((model) => model.label)).toEqual(["Gemini 4 Carbon", "Gemini 4 Neon"]);
	const locked = menu.models.find((model) => model.unavailableReason)!;
	for (const os of ["ios", "android"]) {
		platform.OS = os;
		const onSelect = vi.fn();
		act(() => { renderer = create(<ModelPickerSheet catalog={catalog} selected={selected} onSelect={onSelect} onClose={() => {}} onRefresh={async () => {}} />); });
		if (os === "ios") {
			const row = byType("ListItem").find((node) => node.props.children === locked.label)!;
			expect(row.props.supportingText.props.children).toBe(reason);
			expect(row.props.onPress).toBeUndefined();
		} else {
			expect(byType("ComposeText").some((node) => node.props.children === reason)).toBe(true);
			byType("Surface")[0].props.onClick();
		}
		act(() => renderer!.root.findByType(NativePickerList).props.onSelect(locked.id));
		expect(onSelect).not.toHaveBeenCalled();
		if (os === "ios") {
			const row = byType("ListItem").find((node) => node.props.children === "Gemini 4 Hydrogen")!;
			expect(row.props.trailing?.props.name).toBe("checkmark");
			act(() => row.props.onPress());
		} else {
			const row = byType("ComposeListItem").find((node) => node.props.modifiers[0].selectable?.selected);
			expect(row).toBeDefined();
			act(() => row!.props.modifiers[0].selectable.handler());
		}
		expect(onSelect).toHaveBeenCalledExactlyOnceWith(selected);
		act(() => renderer?.unmount());
		renderer = undefined;
	}
	for (const model of catalog.models.filter((model) => model.unavailableReason)) {
		const available = availableSpawnModel(model.id, catalog.models);
		const fallback = defaultRowModelToSend({ catalog, projectPin: available });
		expect(modelOverride(available, true, fallback)).toBe("gemini-4-hydrogen-high");
		expect(modelOverride(available, false, fallback)).toBe("gemini-4-hydrogen-high");
		expect(modelVariantAtEffort(catalog.models, model.id, "high")).toBeUndefined();
		expect(variantEffortModel("agy", catalog.models, model.id)).toBeUndefined();
	}
	expect(modelVariantAtEffort(catalog.models, "gemini-4-carbon-low", "high")).toBe("gemini-4-carbon-low");
});
