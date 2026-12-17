import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
const View = "View" as unknown as (props: { children?: ReactNode }) => ReactNode;
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	backHandlers: [] as Array<() => boolean>,
	dismissKeyboard: vi.fn(),
	tap: vi.fn(),
}));
vi.mock("react-native", () => ({
	BackHandler: {
		addEventListener: (_event: string, handler: () => boolean) => {
			fixtures.backHandlers.push(handler);
			return { remove: () => { fixtures.backHandlers = fixtures.backHandlers.filter((item) => item !== handler); } };
		},
	},
	Keyboard: { dismiss: fixtures.dismissKeyboard },
	PixelRatio: { getFontScale: () => 1 },
	Platform: { OS: "android" },
	Pressable: "Pressable",
	StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
	View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { dismiss: fixtures.dismissKeyboard } }));
vi.mock("@expo/ui/community/menu", async () => {
	const { createElement } = await import("react");
	return { MenuView: (props: { children?: ReactNode }) => createElement("MenuView", props, props.children) };
});
vi.mock("@expo/ui/jetpack-compose", async () => {
	const { createElement } = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: ReactNode }) => createElement(name, props, children);
	return {
		Box: host("Box"),
		Button: host("Button"),
		DropdownMenu: Object.assign(host("DropdownMenu"), { Trigger: host("MenuTrigger"), Items: host("MenuItems") }),
		DropdownMenuItem: Object.assign(host("DropdownMenuItem"), { Text: host("ItemText"), LeadingIcon: host("ItemLeadingIcon"), TrailingIcon: host("ItemTrailingIcon") }),
		Host: host("ComposeHost"),
		Icon: host("Icon"),
		RNHostView: host("RNHostView"),
		Row: host("Row"),
		Text: host("ComposeText"),
	};
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({ fillMaxSize: () => "fillMaxSize" }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("../harnessLogoAssets", () => ({ logoFor: () => undefined }));
vi.mock("../toolbarIcon.android", () => ({ materialDrawable: (name: string) => `drawable:${name}` }));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => ({ bgElevated: "card", textPrimary: "ink", textSecondary: "label", accent: "accent" }),
	useThemeState: () => ({ scheme: "dark" }),
}));

import { KEEP_KEYBOARD, TAP_MS } from "../composeMenu.android";
import { ChatAttachmentMenu, COMPOSER_MENU_GAP, ComposerMenuAnchor } from "./ChatAttachmentMenu";
import { ChatAttachmentMenu as IOSChatAttachmentMenu } from "./ChatAttachmentMenu.ios";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.backHandlers = [];
	fixtures.dismissKeyboard.mockClear();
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

type Props = Parameters<typeof ChatAttachmentMenu>[0];
function render(Menu: (props: Props) => ReactNode, props: Partial<Props> = {}) {
	const handlers = { onTakePhoto: vi.fn(), onChoosePhoto: vi.fn(), onChooseFile: vi.fn() };
	act(() => { renderer = create(<Menu disabled={false} canAttachFile {...handlers} {...props} />); });
	return handlers;
}

describe("ChatAttachmentMenu on Android", () => {
	const dropdown = () => renderer!.root.findByType("DropdownMenu" as never);
	const rows = () => renderer!.root.findAllByType("DropdownMenuItem" as never);
	const labels = () => renderer!.root.findAllByType("ComposeText" as never).map((text) => text.props.children);
	const icons = () => renderer!.root.findAllByType("Icon" as never).map((icon) => icon.props.source);
	const open = () => act(() => renderer!.root.findByProps({ accessibilityLabel: "Attach" }).props.onPress());

	// A focusable popup takes the window's focus from the prompt, and Android put
	// the keyboard away: the menu opened at the bottom of the screen and the
	// composer folded under it, where Grok's stays above the keyboard.
	it("opens a popup that leaves the keyboard up", () => {
		render(ChatAttachmentMenu);
		expect(dropdown().props.properties).toBe(KEEP_KEYBOARD);
		expect(dropdown().props.expanded).toBe(false);
		open();
		expect(dropdown().props.expanded).toBe(true);
		expect(fixtures.dismissKeyboard).not.toHaveBeenCalled();
	});

	// The menu opening answers the tap; a ripple spreading out of the disc under
	// it read as a stray click effect.
	it("draws no ripple on the plus", () => {
		render(ChatAttachmentMenu);
		expect(renderer!.root.findByProps({ accessibilityLabel: "Attach" }).props.android_ripple).toBeUndefined();
	});

	it("offers a new photo, a saved one and, when supported, a file", () => {
		render(ChatAttachmentMenu);
		open();
		expect(labels()).toEqual(["Take Photo", "Choose Photo", "Choose File"]);
		expect(icons()).toEqual(["drawable:photo_camera", "drawable:photo", "drawable:draft"]);
		act(() => renderer!.unmount());
		render(ChatAttachmentMenu, { canAttachFile: false });
		open();
		expect(labels()).toEqual(["Take Photo", "Choose Photo"]);
	});

	// Anchored to the plus, which sits inside the panel, the menu opened over
	// the composer's top edge (keyboard down) or its field (keyboard up).
	it("opens from the composer's panel, a gap above its top edge", () => {
		const handlers = { onTakePhoto: vi.fn(), onChoosePhoto: vi.fn(), onChooseFile: vi.fn() };
		act(() => { renderer = create(<View><ComposerMenuAnchor><View><ChatAttachmentMenu disabled={false} canAttachFile {...handlers} /></View></ComposerMenuAnchor></View>); });
		// One anchor: the panel's, not a second one of the plus's own.
		expect(renderer!.root.findAllByType("DropdownMenu" as never)).toHaveLength(1);
		const anchor = renderer!.root.findByProps({ testID: "composer-menu-anchor" });
		expect(anchor.props.pointerEvents).toBe("none");
		expect(anchor.props.style).toMatchObject({ position: "absolute", top: -COMPOSER_MENU_GAP, left: 0, right: 0, bottom: 0 });
		expect(COMPOSER_MENU_GAP).toBeGreaterThan(0);
		open();
		expect(dropdown().props.expanded).toBe(true);
		expect(rows()).toHaveLength(3);
	});

	it("closes the menu and opens the chosen picker", () => {
		const { onTakePhoto, onChoosePhoto, onChooseFile } = render(ChatAttachmentMenu);
		open();
		act(() => rows()[2].props.onClick());
		expect(onChooseFile).toHaveBeenCalledOnce();
		expect(onChoosePhoto).not.toHaveBeenCalled();
		expect(onTakePhoto).not.toHaveBeenCalled();
		expect(dropdown().props.expanded).toBe(false);
		open();
		act(() => rows()[0].props.onClick());
		expect(onTakePhoto).toHaveBeenCalledOnce();
		expect(onChoosePhoto).not.toHaveBeenCalled();
		expect(dropdown().props.expanded).toBe(false);
	});

	// The rows are built when the menu opens; the composer's attachment key, and
	// with it its pickers, can change while they are up.
	it("calls the latest pickers when a row is chosen", () => {
		const first = render(ChatAttachmentMenu);
		open();
		const latest = { onTakePhoto: vi.fn(), onChoosePhoto: vi.fn(), onChooseFile: vi.fn() };
		act(() => renderer!.update(<ChatAttachmentMenu disabled={false} canAttachFile {...latest} />));
		act(() => rows()[1].props.onClick());
		expect(latest.onChoosePhoto).toHaveBeenCalledOnce();
		expect(first.onChoosePhoto).not.toHaveBeenCalled();
	});

	// A reviewer that stops turns attachments off with the menu possibly up.
	it("closes when attachments turn off, and its fading rows open nothing", () => {
		const { onTakePhoto, onChoosePhoto, onChooseFile } = render(ChatAttachmentMenu);
		open();
		act(() => renderer!.update(<ChatAttachmentMenu disabled canAttachFile onTakePhoto={onTakePhoto} onChoosePhoto={onChoosePhoto} onChooseFile={onChooseFile} />));
		expect(dropdown().props.expanded).toBe(false);
		act(() => rows()[0].props.onClick());
		act(() => rows()[1].props.onClick());
		act(() => rows()[2].props.onClick());
		expect(onTakePhoto).not.toHaveBeenCalled();
		expect(onChoosePhoto).not.toHaveBeenCalled();
		expect(onChooseFile).not.toHaveBeenCalled();
	});

	// The agent's capabilities can withdraw files with the menu up.
	it("closes when files can no longer be attached, and its fading file row opens nothing", () => {
		const { onTakePhoto, onChoosePhoto, onChooseFile } = render(ChatAttachmentMenu);
		open();
		act(() => renderer!.update(<ChatAttachmentMenu disabled={false} canAttachFile={false} onTakePhoto={onTakePhoto} onChoosePhoto={onChoosePhoto} onChooseFile={onChooseFile} />));
		expect(dropdown().props.expanded).toBe(false);
		act(() => rows()[2].props.onClick());
		expect(onChooseFile).not.toHaveBeenCalled();
	});

	// A popup without focus never hears back, so the screen closes it.
	it("closes on back while open, and leaves back to the screen otherwise", () => {
		render(ChatAttachmentMenu);
		expect(fixtures.backHandlers).toHaveLength(0);
		open();
		let handled = false;
		act(() => { handled = fixtures.backHandlers[0](); });
		expect(handled).toBe(true);
		expect(dropdown().props.expanded).toBe(false);
		expect(fixtures.backHandlers).toHaveLength(0);
	});

	describe("as a toggle", () => {
		const now = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
		const plus = () => renderer!.root.findByProps({ accessibilityLabel: "Attach" });
		// A finger on the plus: it lands at `landAt` and lifts at `liftAt`.
		const tapPlus = (landAt: number, liftAt: number) => {
			now(landAt);
			act(() => plus().props.onTouchStart());
			now(liftAt);
			act(() => plus().props.onPress());
		};
		// The popup does not take focus, so it hears a tap on the plus too: it
		// asks to close as the finger lands, before the plus's press as it lifts
		// (10 ms and 160 ms later on the emulator).
		const tapPlusWhileOpen = (at: number, liftAfter = 160) => {
			now(at);
			act(() => dropdown().props.onDismissRequest());
			tapPlus(at + 10, at + liftAfter);
		};
		beforeEach(() => fixtures.tap.mockClear());

		// The plus tapped again flickered the menu, closed then opened at once,
		// and left it up.
		it("closes on a second tap of the plus and stays closed", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			tapPlusWhileOpen(2_000);
			expect(dropdown().props.expanded).toBe(false);
			// The next tap opens it again, however soon it comes.
			tapPlus(2_250, 2_350);
			expect(dropdown().props.expanded).toBe(true);
		});

		// The press is matched to the popup closing by where its touch began,
		// however long the finger stays on the plus.
		it("stays closed on a second tap held long on the plus", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			tapPlusWhileOpen(2_000, 900);
			expect(dropdown().props.expanded).toBe(false);
		});

		// A finger that slides off the plus and back on presses in again; the
		// press still belongs to the touch that closed the menu as it landed.
		it("stays closed on a second tap that slides off the plus and back", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			now(2_000);
			act(() => dropdown().props.onDismissRequest());
			now(2_010);
			act(() => plus().props.onTouchStart());
			now(2_200);
			act(() => plus().props.onPressIn?.());
			now(2_250);
			act(() => plus().props.onPress());
			expect(dropdown().props.expanded).toBe(false);
		});

		// TalkBack presses with no touch; a touch that slid away earlier must not
		// lend it a time that matches the popup closing.
		it("opens on a TalkBack press after a cancelled touch", () => {
			vi.useFakeTimers({ toFake: ["setTimeout"] });
			try {
				render(ChatAttachmentMenu);
				now(1_000);
				open();
				now(2_000);
				act(() => dropdown().props.onDismissRequest());
				now(2_010);
				act(() => plus().props.onTouchStart());
				act(() => plus().props.onTouchCancel());
				act(() => { vi.runAllTimers(); });
				now(5_000);
				open();
				expect(dropdown().props.expanded).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		// A tap on the keyboard or the transcript closes the menu; a quick tap on
		// the plus right after is a new tap and opens it again.
		it("opens on a tap of the plus just after a tap elsewhere closed the menu", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			now(2_000);
			act(() => dropdown().props.onDismissRequest());
			tapPlus(2_150, 2_250);
			expect(dropdown().props.expanded).toBe(true);
		});

		// A long press on the plus while the menu is up is no longer that tap.
		it("opens again on a press that lifts a while after the popup closed", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			now(2_000);
			act(() => dropdown().props.onDismissRequest());
			now(2_000 + TAP_MS);
			open();
			expect(dropdown().props.expanded).toBe(true);
		});

		// TalkBack and a keyboard press the plus without a touch the popup hears.
		it("closes on a press of the plus while open", () => {
			render(ChatAttachmentMenu);
			open();
			open();
			expect(dropdown().props.expanded).toBe(false);
		});

		it("ticks a light haptic as the menu opens, and none as it closes", () => {
			render(ChatAttachmentMenu);
			now(1_000);
			open();
			expect(fixtures.tap).toHaveBeenCalledOnce();
			tapPlusWhileOpen(2_000);
			tapPlus(3_000, 3_100);
			tapPlus(4_000, 4_100);
			expect(fixtures.tap).toHaveBeenCalledTimes(2);
		});
	});

	it("shows a disabled button that opens nothing while attachments are off", () => {
		render(ChatAttachmentMenu, { disabled: true });
		expect(renderer!.root.findByProps({ accessibilityLabel: "Attach" }).props.onPress).toBeUndefined();
		expect(renderer!.root.findByProps({ accessibilityLabel: "Attach" }).props.accessibilityState).toEqual({ disabled: true });
	});
});

describe("ChatAttachmentMenu on iOS", () => {
	const menu = () => renderer!.root.findByType("MenuView" as never);

	it("offers only native camera, photo and supported file actions", () => {
		render(IOSChatAttachmentMenu);
		expect(menu().props.actions).toEqual([
			{ id: "camera", title: "Take Photo", image: "camera" },
			{ id: "photo", title: "Choose Photo", image: "photo" },
			{ id: "file", title: "Choose File", image: "doc" },
		]);
		act(() => renderer!.update(<IOSChatAttachmentMenu disabled={false} canAttachFile={false} onTakePhoto={vi.fn()} onChoosePhoto={vi.fn()} onChooseFile={vi.fn()} />));
		expect(menu().props.actions.map((action: { id: string }) => action.id)).toEqual(["camera", "photo"]);
	});

	it("routes the selected native action to its picker", () => {
		const { onTakePhoto, onChoosePhoto, onChooseFile } = render(IOSChatAttachmentMenu);
		act(() => menu().props.onPressAction({ nativeEvent: { event: "file" } }));
		expect(onChooseFile).toHaveBeenCalledOnce();
		expect(onChoosePhoto).not.toHaveBeenCalled();
		act(() => menu().props.onPressAction({ nativeEvent: { event: "camera" } }));
		expect(onTakePhoto).toHaveBeenCalledOnce();
		expect(onChoosePhoto).not.toHaveBeenCalled();
	});

	it("shows a disabled button and no menu while attachments are off", () => {
		render(IOSChatAttachmentMenu, { disabled: true });
		expect(renderer!.root.findAllByType("MenuView" as never)).toHaveLength(0);
		expect(renderer!.root.findByProps({ accessibilityLabel: "Attach" }).props.accessibilityState).toEqual({ disabled: true });
	});
});
