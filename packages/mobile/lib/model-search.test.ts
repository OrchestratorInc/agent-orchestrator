import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
	Modal: "Modal", Pressable: "Pressable", SectionList: "SectionList", Text: "Text", TextInput: "TextInput", View: "View",
	Platform: { OS: "ios" }, StyleSheet: { create: (styles: object) => styles },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("lucide-react-native/icons/star", () => ({ default: "Star" }));
vi.mock("./AgentLogo", () => ({ AgentLogo: "AgentLogo" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./haptics", () => ({ haptics: { select: () => {} } }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "light" }), useThemedStyles: () => ({}) }));
vi.mock("./useKeysWithPickers", () => ({ showKeys: () => {} }));

import type { WheelAgent } from "./chat/useChatModelWheel";
import { firstPickable, matchModels, ModelSearchSheet } from "./model-search";

const agents: WheelAgent[] = [
	{ id: "claude-code", label: "Claude", models: [{ key: "opus", label: "Opus 4.7", starred: true, modelId: "claude-opus-4-7" }, { key: "sonnet", label: "Sonnet 4.6" }] },
	{ id: "codex", label: "Codex", models: [{ key: "gpt-5.5", label: "GPT-5.5" }, { key: "gpt-5.5-mini", label: "GPT-5.5 mini" }] },
];

const keys = (query: string, locked = false) => matchModels(agents, query, "claude-code", locked).map((section) => [section.agent.id, section.data.map((model) => model.key)]);

const decomposed = "Vendor/Cafe\u0301-v1";
const composed = "Vendor/Café-v1";

describe("model search", () => {
	it("lists every agent's models when nothing is typed", () => {
		expect(keys("")).toEqual([["claude-code", ["opus", "sonnet"]], ["codex", ["gpt-5.5", "gpt-5.5-mini"]]]);
	});

	it("matches any case, by name or id, every word typed", () => {
		expect(keys("SONNET")).toEqual([["claude-code", ["sonnet"]]]);
		expect(keys("claude-opus-4-7")).toEqual([["claude-code", ["opus"]]]);
		expect(keys("gpt mini")).toEqual([["codex", ["gpt-5.5-mini"]]]);
		expect(keys("codex")).toEqual([["codex", ["gpt-5.5", "gpt-5.5-mini"]]]);
		expect(keys("nothing like it")).toEqual([]);
	});

	it("matches equivalent accents without merging or rewriting the model keys", () => {
		const catalog = [{ id: "codex", label: "Codex", models: [
			{ key: decomposed, label: "Ame\u0301lie" },
			{ key: composed, label: "Résumé" },
			{ key: "Vendor/Cafè-v1", label: "Other" },
			{ key: "Vendor/Cafe-v1", label: "Plain" },
		] }];
		const search = (query: string) => matchModels(catalog, query, "claude-code", false);
		expect(search("CAFÉ")[0].data.map((model) => model.key)).toEqual([decomposed, composed]);
		expect(firstPickable(search(" codex   AMÉLIE "))).toEqual({ agent: "codex", model: decomposed });
		expect(firstPickable(search("re\u0301sume\u0301"))).toEqual({ agent: "codex", model: composed });
	});

	it.each([
		[composed, decomposed],
		[decomposed, composed],
	])("Go prefers the exact typed ID after %s, while tapping still picks that first row", (first, typed) => {
		const onPick = vi.fn();
		const models = [first, typed].map((key) => ({ key, label: key }));
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		let tree!: ReactTestRenderer;
		try {
			act(() => {
				tree = create(createElement(ModelSearchSheet, {
					visible: true, agents: [{ id: "codex", label: "Codex", models }], chosenAgent: "codex",
					agentsLocked: false, onPick, onClose: vi.fn(),
				}));
			});
			const field = tree.root.findByProps({ testID: "model-search-field" });
			act(() => field.props.onChangeText("no match"));
			act(() => field.props.onSubmitEditing({ nativeEvent: { text: typed } }));
			expect(onPick.mock.calls).toEqual([["codex", typed]]);
			onPick.mockClear();

			act(() => field.props.onChangeText(typed));
			const list = tree.root.findByType("SectionList" as never);
			const section = list.props.sections[0];
			expect(section.data).toEqual(models);
			act(() => field.props.onSubmitEditing({ nativeEvent: { text: typed } }));
			act(() => list.props.renderItem({ item: section.data[0], section }).props.onPress());
			expect(onPick.mock.calls).toEqual([["codex", typed], ["codex", first]]);
		} finally {
			act(() => tree?.unmount());
			vi.unstubAllGlobals();
		}
	});

	it("does not substitute an equivalent ID when the typed model is unavailable or locked", () => {
		const other = { id: "codex", label: "Codex", models: [{ key: composed, label: "Other" }] };
		const exact = { id: "cursor", label: "Cursor", models: [{ key: decomposed, label: "Exact" }] };
		const results = matchModels([other, exact], decomposed, "codex", true);
		expect(firstPickable(results, decomposed)).toBeUndefined();
		const unavailable = { ...exact, models: [{ ...exact.models[0], unavailableReason: "Unavailable" }] };
		expect(firstPickable(matchModels([other, unavailable], decomposed, "codex", false), decomposed)).toBeUndefined();
		expect(firstPickable(matchModels([other, exact], decomposed, "codex", false), decomposed)).toEqual({ agent: "cursor", model: decomposed });
	});

	it.each([[composed, decomposed], [decomposed, composed]])("matches an exact default ID after %s without bypassing a locked agent", (first, typed) => {
		const catalog = [
			{ id: "codex", label: "Codex", models: [{ key: first, label: "Other" }] },
			{ id: "cursor", label: "Cursor", models: [{ key: "__auto__", label: "Default", modelId: typed }] },
		];
		expect(firstPickable(matchModels(catalog, typed, "codex", false), typed)).toEqual({ agent: "cursor", model: "__auto__" });
		expect(firstPickable(matchModels(catalog, typed, "codex", true), typed)).toBeUndefined();
	});

	it("finds the default by its accented model ID and keeps its automatic selection", () => {
		const model = { key: "__auto__", label: "Default", modelId: "vendor/Éclair" };
		const sections = matchModels([{ id: "codex", label: "Codex", models: [model] }], "e\u0301clair", "codex", false);
		expect(firstPickable(sections)).toEqual({ agent: "codex", model: "__auto__" });
	});

	it("goes to the first match an agent can switch to", () => {
		expect(firstPickable(matchModels(agents, "5", "claude-code", false))).toEqual({ agent: "codex", model: "gpt-5.5" });
		expect(firstPickable(matchModels(agents, "gpt", "claude-code", true))).toBeUndefined();
		expect(firstPickable(matchModels(agents, "", "codex", true))).toEqual({ agent: "codex", model: "gpt-5.5" });
	});
});
