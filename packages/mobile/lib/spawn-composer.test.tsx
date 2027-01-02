import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	dismiss: vi.fn(),
	platform: "ios",
	fontScale: 1,
	listeners: new Map<string, (event: { data: { closing: boolean } }) => void>(),
	pasteLayout: vi.fn(),
	useImagePaste: vi.fn(),
	focused: true,
	tap: vi.fn(),
}));

vi.mock("react-native", () => ({
	Platform: { get OS() { return fixtures.platform; } },
	ActivityIndicator: "ActivityIndicator", Keyboard: { dismiss: fixtures.dismiss, addListener: () => ({ remove: () => {} }) }, Pressable: "Pressable", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
	useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: fixtures.fontScale }),
}));
vi.mock("react-native-reanimated", () => ({
	default: { View: "AnimatedView" },
	interpolate: () => 0, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withSpring: (value: unknown) => value, withTiming: (value: unknown) => value,
}));
vi.mock("expo-router", () => ({
	useIsFocused: () => fixtures.focused,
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
vi.mock("./chat/ComposerEditor", () => ({ ComposerEditorHost: "ComposerEditorHost" }));
vi.mock("./WindowOverlay", () => ({ WindowOverlay: ({ children }: { children?: unknown }) => children }));
vi.mock("./haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { isVisible: () => true, setFocusTo: () => {} } }));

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
	fixtures.pasteLayout.mockReset();
	fixtures.useImagePaste.mockReset().mockReturnValue(fixtures.pasteLayout);
	fixtures.focused = true;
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

const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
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
		// The field's place: on iOS its padding is the frame's around it.
		const place = (root: ReactTestInstance) => {
			const field = root.findByType("TextInput" as never);
			const frame = flat(field.parent!.props.style);
			return Number(flat(field.props.style).minHeight) + 2 * Number(frame.paddingVertical ?? 0);
		};
		const root = await render(baseProps());
		expect(root.findByType("TextInput" as never).props.maxFontSizeMultiplier).toBe(1.6);
		expect(place(root)).toBe(44);
		fixtures.fontScale = 3.1;
		// Capped at 1.6, as the text is: 44pt grows to 70pt.
		expect(place(await render(baseProps()))).toBe(70);
	});

	// As the chat's (see composerStyles): iOS scrolls a field's padding with its
	// text, so there the padding is a frame's and the field scrolls whole lines.
	it("frames the field on iOS and lets its cap follow the window, as the chat's", async () => {
		const root = await render(baseProps());
		const field = root.findByType("TextInput" as never);
		const style = flat(field.props.style);
		expect(style).toMatchObject({ paddingTop: 0, paddingBottom: 0 });
		expect(field.parent!.props.accessible).toBe(false);
		// An 844pt window gives the field nine lines and its padding, past the six-line floor.
		expect(Number(style.maxHeight) + 2 * Number(flat(field.parent!.props.style).paddingVertical)).toBeGreaterThan(150);
	});

	describe("full-screen editor", () => {
		const expand = (root: ReactTestInstance) => root.findAll((node) => hostType(node) === "Pressable" && node.props.accessibilityLabel === "Expand editor");
		const grow = (root: ReactTestInstance, height: number) => act(async () => root.findByType("TextInput" as never).props.onLayout({ nativeEvent: { layout: { height } } }));
		const editorHost = (root: ReactTestInstance) => root.findAllByType("ComposerEditorHost" as never)[0];
		const update = (props: SpawnComposerProps) => act(async () => renderer!.update(<SpawnComposer {...props} />));

		it("is offered once the prompt runs to three lines, and not while dictating", async () => {
			const root = await render(baseProps({ prompt: "" }));
			const rowInset = () => Number(flat(root.findByType("TextInput" as never).parent!.parent!.props.style).paddingRight ?? flat(root.findByType("TextInput" as never).parent!.parent!.props.style).paddingHorizontal);
			const empty = rowInset();
			// The column is clear from the first word, so the button showing moves no word.
			await update(baseProps());
			const column = rowInset();
			expect(column).toBeGreaterThan(empty + 30);
			expect(expand(root)).toHaveLength(0);
			await grow(root, 80);
			expect(expand(root)).toHaveLength(1);
			expect(rowInset()).toBe(column);
			await update(baseProps({ voice: { state: "recording", partial: "", subscribeLevel: () => () => {}, onToggleLatched: vi.fn() } }));
			expect(expand(root)).toHaveLength(0);
			await update(baseProps({ prompt: "  " }));
			expect(expand(root)).toHaveLength(0);
			expect(rowInset()).toBe(empty);
		});

		it("opens on the prompt and starts the task from it as the page has it then", async () => {
			const props = baseProps({ prompt: "One\nTwo\nThree" });
			const root = await render(props);
			await grow(root, 80);
			await act(async () => expand(root)[0].props.onPress());
			expect(fixtures.tap).toHaveBeenCalledOnce();
			const host = editorHost(root);
			expect(host.props).toMatchObject({ text: "One\nTwo\nThree", sendBlocked: false, canSendEmpty: false });
			expect(host.props.editor).toMatchObject({ initialText: "One\nTwo\nThree", placeholder: "Ask Codex", fieldLabel: "Task prompt", sendLabel: "Start task", origin: null, typing: false });
			host.props.editor.onChange("One\nTwo\nThree\nFour");
			expect(props.onChangePrompt).toHaveBeenCalledWith("One\nTwo\nThree\nFour");
			// The page hands a new start each render; the editor's Start takes the latest.
			const later = baseProps({ prompt: "One\nTwo\nThree\nFour", disabled: true });
			await update(later);
			expect(editorHost(root).props).toMatchObject({ text: "One\nTwo\nThree\nFour", sendBlocked: true });
			editorHost(root).props.editor.onSend();
			expect(later.onSpawn).not.toHaveBeenCalled();
			await update({ ...later, disabled: false });
			// The editor's last change can land just before its Start, ahead of the page's render.
			editorHost(root).props.editor.onChange("One\nTwo");
			editorHost(root).props.editor.onSend();
			expect(later.onSpawn).toHaveBeenCalledExactlyOnceWith("One\nTwo");
			expect(props.onSpawn).not.toHaveBeenCalled();
			await act(async () => editorHost(root).props.onDismissed());
			expect(editorHost(root)).toBeUndefined();
		});

		it("closes when a sheet covers the page", async () => {
			const root = await render(baseProps());
			await grow(root, 80);
			await act(async () => expand(root)[0].props.onPress());
			expect(editorHost(root)).toBeDefined();
			fixtures.focused = false;
			await update(baseProps());
			expect(editorHost(root)).toBeUndefined();
		});
	});

	it("takes pasted images into the field, and stops while they can't be attached", async () => {
		const onPasteImages = vi.fn();
		const root = await render(baseProps({ onPasteImages }));
		expect(fixtures.useImagePaste).toHaveBeenLastCalledWith(onPasteImages);
		const layout = { nativeEvent: { layout: { height: 20 } } };
		root.findByType("TextInput" as never).props.onLayout(layout);
		expect(fixtures.pasteLayout).toHaveBeenCalledWith(layout);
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

	it("starts with what was typed, not the iOS inline prediction the field drops as it blurs", async () => {
		const props = baseProps({ prompt: "Is there a way for it to" });
		const field = () => renderer!.root.findByType("TextInput" as never).props;
		const native = { isFocused: () => true, blur: () => setTimeout(() => act(() => { field().onChangeText("Is there a way for it "); field().onBlur(); }), 0) };
		await act(async () => { renderer = create(<SpawnComposer {...props} />, { createNodeMock: (element) => element.type === "TextInput" ? native : null }); });
		await act(async () => primary(renderer!.root).props.onPress());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
		expect(props.onSpawn).toHaveBeenCalledExactlyOnceWith("Is there a way for it ");
	});

	it("cancels Start if the page disables it before the iOS field blurs", async () => {
		const props = baseProps();
		const native = { isFocused: () => true, blur: vi.fn() };
		await act(async () => { renderer = create(<SpawnComposer {...props} />, { createNodeMock: (element) => element.type === "TextInput" ? native : null }); });
		act(() => primary(renderer!.root).props.onPress());
		act(() => renderer!.update(<SpawnComposer {...props} disabled />));
		act(() => renderer!.root.findByType("TextInput" as never).props.onBlur());
		expect(props.onSpawn).not.toHaveBeenCalled();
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
			await act(async () => panel(root).props.onSelect({ value: "review" }));
			expect(onChangePrompt).toHaveBeenLastCalledWith("/review ");
		});

		it("reads the caret the full-screen editor hands back, not the one the field last reported", async () => {
			const prompt = "/re\nTwo\nThree";
			const props = baseProps({ prompt, onLoadSkills: async () => skills });
			const root = await render(props);
			const field = () => root.findByType("TextInput" as never);
			await act(async () => field().props.onFocus());
			await act(async () => field().props.onSelectionChange({ nativeEvent: { selection: { start: 3, end: 3 } } }));
			expect(panel(root).props.kind).toBe("skills");

			await act(async () => field().props.onLayout({ nativeEvent: { layout: { height: 80 } } }));
			const expand = root.findAll((node) => hostType(node) === "Pressable" && node.props.accessibilityLabel === "Expand editor")[0];
			await act(async () => expand.props.onPress());
			await act(async () => field().props.onBlur());
			const editor = () => root.findAllByType("ComposerEditorHost" as never)[0].props.editor;
			// The hidden field's caret, while the editor types, is not the draft's.
			await act(async () => field().props.onSelectionChange({ nativeEvent: { selection: { start: 3, end: 3 } } }));
			// Typing carries on in the field with the editor's caret, at the end:
			// placed natively, it reports no selection of its own.
			await act(async () => editor().focusComposer(prompt.length));
			await act(async () => field().props.onFocus());
			expect(panel(root)).toBeUndefined();
			// Back in the command, it lists the skills again.
			await act(async () => editor().focusComposer(3));
			expect(panel(root).props.kind).toBe("skills");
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
