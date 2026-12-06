import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	dismiss: vi.fn(),
	platform: "ios",
	fontScale: 1,
	listeners: new Map<string, (event: { data: { closing: boolean } }) => void>(),
	pasteLayout: () => {},
	useImagePaste: vi.fn(),
}));

vi.mock("react-native", () => ({
	Platform: { get OS() { return fixtures.platform; } },
	ActivityIndicator: "ActivityIndicator", Keyboard: { dismiss: fixtures.dismiss }, Pressable: "Pressable", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
	useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: fixtures.fontScale }),
}));
vi.mock("react-native-reanimated", () => ({
	default: { View: "AnimatedView" },
	interpolate: () => 0, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withSpring: (value: unknown) => value, withTiming: (value: unknown) => value,
}));
vi.mock("expo-router", () => ({
	useNavigation: () => ({
		addListener: (name: string, listener: (event: { data: { closing: boolean } }) => void) => {
			fixtures.listeners.set(name, listener);
			return () => fixtures.listeners.delete(name);
		},
	}),
}));
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (make: (theme: object) => unknown) => make(fixtures.theme) }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./chat/ChatAttachmentMenu", () => ({ ChatAttachmentMenu: "ChatAttachmentMenu", ComposerMenuAnchor: ({ children }: { children?: unknown }) => children }));
vi.mock("./voice/DictationField", () => ({ DictationField: "DictationField" }));
vi.mock("./chat/useImagePaste", () => ({ useImagePaste: fixtures.useImagePaste }));
vi.mock("./chat/composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("./chat/ComposerSuggestionPanel", () => ({ ComposerSuggestionPanel: "ComposerSuggestionPanel" }));

import { SpawnComposer, SpawnSuggestionHost, type SpawnComposerProps, type SpawnSuggestionOverlay } from "./spawn-composer";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
	fixtures.dismiss.mockClear();
	fixtures.platform = "ios";
	fixtures.listeners.clear();
	fixtures.useImagePaste.mockReset().mockReturnValue(fixtures.pasteLayout);
});

afterEach(async () => {
	fixtures.fontScale = 1;
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const baseProps = (overrides: Partial<SpawnComposerProps> = {}): SpawnComposerProps => ({
	prompt: "Fix the flaky test",
	onChangePrompt: vi.fn(),
	placeholder: "Ask Codex",
	settings: "Settings",
	onChoosePhoto: vi.fn(),
	onChooseFile: vi.fn(),
	voice: { state: "idle", partial: "", subscribeLevel: () => () => {}, onToggleLatched: vi.fn() },
	onSpawn: vi.fn(),
	busy: false,
	disabled: false,
	...overrides,
});

async function render(props: SpawnComposerProps) {
	if (renderer) await act(async () => renderer?.unmount());
	await act(async () => { renderer = create(<SpawnComposer {...props} />); });
	return renderer!.root;
}

const hostType = (node: ReactTestInstance): string => (typeof node.type === "string" ? node.type : "");
const primary = (root: ReactTestInstance) => root.findAll((node) => hostType(node) === "Pressable" && ["spawn-submit", "spawn-dictate"].includes(node.props.testID))[0];

describe("SpawnComposer", () => {
	it("edits the prompt, shows the settings and attaches from the chat's menu", async () => {
		const props = baseProps();
		const root = await render(props);
		const field = root.findByType("TextInput" as never);
		expect(field.props).toMatchObject({ value: "Fix the flaky test", placeholder: "Ask Codex", multiline: true, autoFocus: true });
		await act(async () => field.props.onChangeText("Fix it"));
		expect(props.onChangePrompt).toHaveBeenCalledWith("Fix it");
		expect(root.findAll((node) => node.props.children === "Settings").length).toBeGreaterThan(0);
		const attach = root.findByType("ChatAttachmentMenu" as never);
		expect(attach.props).toMatchObject({ disabled: false, canAttachFile: true });
		attach.props.onChoosePhoto();
		expect(props.onChoosePhoto).toHaveBeenCalledOnce();
	});

	it("turns attaching off where the task's target can't take files", async () => {
		const root = await render(baseProps({ attachDisabled: true }));
		expect(root.findByType("ChatAttachmentMenu" as never).props.disabled).toBe(true);
	});

	// Pasting an image is a way to attach, as in a conversation's composer.
	it("grows the field with the text size up to the composer's cap, so the placeholder is never cut", async () => {
		const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
		const field = (await render(baseProps())).findByType("TextInput" as never);
		expect(field.props.maxFontSizeMultiplier).toBe(1.6);
		expect(flat(field.props.style).minHeight).toBe(44);
		fixtures.fontScale = 3.1;
		const large = (await render(baseProps())).findByType("TextInput" as never);
		// Capped at 1.6, as the text is: 44pt grows to 70pt.
		expect(flat(large.props.style).minHeight).toBe(70);
	});

	it("takes pasted images into the field, and stops while they can't be attached", async () => {
		const onPasteImages = vi.fn();
		const root = await render(baseProps({ onPasteImages }));
		expect(fixtures.useImagePaste).toHaveBeenLastCalledWith(onPasteImages);
		expect(root.findByType("TextInput" as never).props.onLayout).toBe(fixtures.pasteLayout);
		await render(baseProps({ onPasteImages: null }));
		expect(fixtures.useImagePaste).toHaveBeenLastCalledWith(null);
		await render(baseProps());
		expect(fixtures.useImagePaste).toHaveBeenLastCalledWith(null);
	});

	it("starts the task once there is text", async () => {
		const props = baseProps();
		const button = primary(await render(props));
		expect(button.props.testID).toBe("spawn-submit");
		expect(button.props.accessibilityLabel).toBe("Start task");
		await act(async () => button.props.onPress());
		expect(props.onSpawn).toHaveBeenCalledOnce();
	});

	it("holds the disc with a spinner while the task starts", async () => {
		const button = primary(await render(baseProps({ busy: true, disabled: true })));
		expect(button.props.accessibilityLabel).toBe("Starting task");
		expect(button.props.disabled).toBe(true);
		expect(button.findAllByType("ActivityIndicator" as never)).toHaveLength(1);
		expect(renderer!.root.findByType("ChatAttachmentMenu" as never).props.disabled).toBe(true);
	});

	// As the chat's round button: it dictates while nothing is written, stops
	// while the mic is open, and a device that cannot dictate keeps Start.
	it("dictates with an empty prompt and stops while listening", async () => {
		let props = baseProps({ prompt: "" });
		let button = primary(await render(props));
		expect(button.props.testID).toBe("spawn-dictate");
		expect(button.props.accessibilityLabel).toBe("Dictate the task");
		await act(async () => button.props.onPress());
		expect(fixtures.dismiss).toHaveBeenCalledOnce();
		expect(props.voice.onToggleLatched).toHaveBeenCalledOnce();
		expect(props.onSpawn).not.toHaveBeenCalled();

		props = baseProps({ voice: { ...baseProps().voice, state: "recording", partial: "add a test" } });
		button = primary(await render(props));
		expect(button.props.accessibilityLabel).toBe("Stop dictating");
		// The dictation takes the field's place while the mic is open.
		expect(renderer!.root.findByType("DictationField" as never).props).toMatchObject({ state: "recording", partial: "add a test" });

		button = primary(await render(baseProps({ prompt: "", voice: { ...baseProps().voice, state: "unavailable" } })));
		expect(button.props.testID).toBe("spawn-submit");
	});

	// Access being off is not a missing recogniser: the mic stays, crossed out,
	// and its tap is the way to Settings.
	it("keeps a crossed-out mic that goes to Settings while access is off", async () => {
		const props = baseProps({ prompt: "", voice: { ...baseProps().voice, state: "denied" } });
		const button = primary(await render(props));
		expect(button.props.testID).toBe("spawn-dictate");
		expect(button.props.accessibilityLabel).toBe("Turn on microphone access in Settings");
		expect(button.props.disabled).toBe(false);
		expect(button.findByProps({ name: "micOff" })).toBeTruthy();
		await act(async () => button.props.onPress());
		expect(props.voice.onToggleLatched).toHaveBeenCalledOnce();
	});

	// iOS focuses with the page; Android's focus is lost mid-transition, so it
	// focuses once the push ends, and not again on coming back from a sheet.
	it("opens onto the keyboard on Android once the push has finished, and only once", async () => {
		fixtures.platform = "android";
		const focus = vi.fn();
		await act(async () => {
			renderer = create(<SpawnComposer {...baseProps({ prompt: "" })} />, {
				createNodeMock: (element) => (element.type === "TextInput" ? { focus } : null),
			});
		});
		const field = renderer!.root.findByType("TextInput" as never);
		expect(field.props.autoFocus).toBe(false);
		const transitionEnd = fixtures.listeners.get("transitionEnd")!;
		transitionEnd({ data: { closing: true } });
		expect(focus).not.toHaveBeenCalled();
		transitionEnd({ data: { closing: false } });
		transitionEnd({ data: { closing: false } });
		expect(focus).toHaveBeenCalledOnce();
	});

	describe("/ skills", () => {
		const skills = [
			{ name: "review", displayName: "review", description: "Review the diff" },
			{ name: "plan", displayName: "plan", description: "Write a plan" },
		];
		const panel = (root: ReactTestInstance) => root.findAll((node) => hostType(node) === "ComposerSuggestionPanel")[0];
		async function typed(props: SpawnComposerProps, prompt: string) {
			const next = { ...props, prompt };
			await act(async () => renderer!.update(<SpawnComposer {...next} />));
			const field = renderer!.root.findByType("TextInput" as never);
			await act(async () => field.props.onSelectionChange({ nativeEvent: { selection: { start: prompt.length, end: prompt.length } } }));
			return next;
		}

		it("lists the agent's skills for a / at the start while the field has focus, and filters them", async () => {
			const onLoadSkills = vi.fn(async () => skills);
			const props = baseProps({ prompt: "", onLoadSkills });
			const root = await render(props);
			await typed(props, "/");
			expect(panel(root)).toBeUndefined();
			expect(onLoadSkills).not.toHaveBeenCalled();

			await act(async () => root.findByType("TextInput" as never).props.onFocus());
			expect(onLoadSkills).toHaveBeenCalledOnce();
			expect(panel(root).props.kind).toBe("skills");
			expect(panel(root).props.items.map((item: { value: string }) => item.value)).toEqual(["plan", "review"]);

			await typed(props, "/rev");
			expect(panel(root).props.items.map((item: { value: string }) => item.value)).toEqual(["review"]);
			// Filtering reads the list already loaded rather than the machine again.
			expect(onLoadSkills).toHaveBeenCalledOnce();
		});

		it("replaces the typed command with the chosen skill", async () => {
			const onChangePrompt = vi.fn();
			const props = baseProps({ prompt: "", onChangePrompt, onLoadSkills: async () => skills });
			const root = await render(props);
			await act(async () => root.findByType("TextInput" as never).props.onFocus());
			await typed(props, "/re");
			await act(async () => panel(root).props.onSelect("review"));
			expect(onChangePrompt).toHaveBeenLastCalledWith("/review ");
		});

		it("lists nothing for an @, a / after text, an unknown command, or without skills to offer", async () => {
			const props = baseProps({ prompt: "", onLoadSkills: async () => skills });
			const root = await render(props);
			await act(async () => root.findByType("TextInput" as never).props.onFocus());
			await typed(props, "@src");
			expect(panel(root)).toBeUndefined();
			await typed(props, "fix /re");
			expect(panel(root)).toBeUndefined();
			await typed(props, "/usr/bin");
			expect(panel(root)).toBeUndefined();

			const cloud = baseProps({ prompt: "" });
			const cloudRoot = await render(cloud);
			await act(async () => cloudRoot.findByType("TextInput" as never).props.onFocus());
			await typed(cloud, "/");
			expect(panel(cloudRoot)).toBeUndefined();
		});

		it("hands the list to the page's host, with the composer's height, instead of drawing it in its column", async () => {
			const overlays: (SpawnSuggestionOverlay | null)[] = [];
			const host = (overlay: SpawnSuggestionOverlay | null) => { overlays.push(overlay); };
			let props = baseProps({ prompt: "", onLoadSkills: async () => skills });
			const hosted = (next: SpawnComposerProps) => <SpawnSuggestionHost.Provider value={host}><SpawnComposer {...next} /></SpawnSuggestionHost.Provider>;
			await act(async () => { renderer = create(hosted(props)); });
			const root = renderer!.root;
			const pill = root.findAll((node) => hostType(node) === "View" && typeof node.props.onLayout === "function")[0];
			await act(async () => pill.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 370, height: 112 } } }));
			await act(async () => root.findByType("TextInput" as never).props.onFocus());
			props = { ...props, prompt: "/" };
			await act(async () => renderer!.update(hosted(props)));
			await act(async () => root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: 1, end: 1 } } }));
			expect(panel(root)).toBeUndefined();
			const shown = overlays.at(-1);
			expect(shown?.composerHeight).toBe(112);
			expect((shown?.panel as { props: { kind: string } }).props.kind).toBe("skills");

			props = { ...props, prompt: "/plan now" };
			await act(async () => renderer!.update(hosted(props)));
			await act(async () => root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: 9, end: 9 } } }));
			expect(overlays.at(-1)).toBeNull();
		});

		// The page keeps the panel in its state and hands a new onChangePrompt on
		// every render (spawn.tsx: edited(setPrompt)), so a panel that changed with
		// it rendered the page again without end.
		it("settles with a page that stores the panel and hands a new onChangePrompt each render", async () => {
			let pageRenders = 0;
			function Page({ prompt }: { prompt: string }) {
				pageRenders += 1;
				const [overlay, setOverlay] = useState<SpawnSuggestionOverlay | null>(null);
				// A loop past this cap would otherwise hang the test.
				const host = useCallback((next: SpawnSuggestionOverlay | null) => { if (pageRenders < 40) setOverlay(next); }, []);
				return <SpawnSuggestionHost.Provider value={host}>
					<SpawnComposer {...baseProps({ prompt, onChangePrompt: (value: string) => void value, onLoadSkills: stableLoader })} />
					{overlay?.panel}
				</SpawnSuggestionHost.Provider>;
			}
			const stableLoader = async () => skills;
			await act(async () => { renderer = create(<Page prompt="" />); });
			const field = renderer!.root.findByType("TextInput" as never);
			await act(async () => field.props.onFocus());
			pageRenders = 0;
			await act(async () => renderer!.update(<Page prompt="/" />));
			await act(async () => renderer!.root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: 1, end: 1 } } }));
			expect(panel(renderer!.root)).toBeDefined();
			expect(pageRenders).toBeLessThan(10);
		});

		// Android measured the pill again after each page render that drew the
		// list, a fraction of a point off each time, and each height went to the
		// page as a new overlay: "Maximum update depth exceeded" at the overlay
		// effect while typing a task on a Pixel 7.
		it("settles when the pill's height wobbles by a fraction of a point as the page draws the list", async () => {
			let hosted = 0;
			let pill: ReactTestInstance | undefined;
			function Page({ prompt }: { prompt: string }) {
				const [overlay, setOverlay] = useState<SpawnSuggestionOverlay | null>(null);
				const host = useCallback((next: SpawnSuggestionOverlay | null) => {
					hosted += 1;
					// A loop past this cap would otherwise hang the test.
					if (hosted > 40) return;
					setOverlay(next);
					if (next && pill) {
						const height = next.composerHeight === 112 ? 112.3 : 112;
						void Promise.resolve().then(() => pill!.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 370, height } } }));
					}
				}, []);
				return <SpawnSuggestionHost.Provider value={host}>
					<SpawnComposer {...baseProps({ prompt, onLoadSkills: stableLoader })} />
					{overlay?.panel}
				</SpawnSuggestionHost.Provider>;
			}
			const stableLoader = async () => skills;
			await act(async () => { renderer = create(<Page prompt="" />); });
			pill = renderer!.root.findAll((node) => hostType(node) === "View" && typeof node.props.onLayout === "function")[0];
			await act(async () => pill!.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 370, height: 112 } } }));
			await act(async () => renderer!.root.findByType("TextInput" as never).props.onFocus());
			await act(async () => renderer!.update(<Page prompt="/" />));
			await act(async () => renderer!.root.findByType("TextInput" as never).props.onSelectionChange({ nativeEvent: { selection: { start: 1, end: 1 } } }));
			for (let i = 0; i < 10; i += 1) await act(async () => { await Promise.resolve(); });
			expect(panel(renderer!.root)).toBeDefined();
			expect(hosted).toBeLessThan(10);
		});

		it("says when the machine offers none, and closes when the field loses focus", async () => {
			const props = baseProps({ prompt: "", onLoadSkills: async () => [] });
			const root = await render(props);
			const field = root.findByType("TextInput" as never);
			await act(async () => field.props.onFocus());
			await typed(props, "/");
			expect(panel(root).props.items).toEqual([]);
			await act(async () => field.props.onBlur());
			expect(panel(root)).toBeUndefined();
		});
	});
});
