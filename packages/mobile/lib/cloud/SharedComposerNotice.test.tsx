import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudSessionLive } from "./types";
import type { ComposerLeaseState } from "./useComposerLease";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });
vi.mock("react-native", () => ({
	Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default }, PixelRatio: { get: () => 3, roundToNearestPixel: (value: number) => value },
	Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888" });
	return { useTheme: () => theme, useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});

const { SETTINGS_NOT_SHARED, SharedComposerNotice } = await import("./SharedComposerNotice");

const live: CloudSessionLive = {
	type: "session.live",
	viewers: [{ userId: "me", name: "Me", role: "editor" }, { userId: "ann", name: "Ann", role: "editor" }],
	composer: { holder: null, epoch: 0, waitlist: [] },
	canTakeOver: false, you: "me", chatSettings: {}, canConfigure: true,
} as CloudSessionLive;
const idleLease = { shared: true, holding: false, locked: false, canTakeOver: false } as ComposerLeaseState;

let renderer: ReactTestRenderer | undefined;
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; });
const text = () => renderer!.root.findAllByType("Text" as never).map((node) => [node.props.children as unknown].flat(2).filter((part) => typeof part === "string").join("")).join("|");

// Two people here and nobody writing: the lease has nothing to say, which hid
// the failed write of the owner's settings, though owners change the model without typing.
it("says the owner's settings didn't reach the session while nobody holds the composer", () => {
	act(() => { renderer = create(<SharedComposerNotice live={live} lease={idleLease} me="me" settingsError="Network request failed" />); });
	expect(renderer!.root.findAllByProps({ testID: "shared-composer-notice" })).toHaveLength(1);
	expect(text()).toContain(SETTINGS_NOT_SHARED);
	expect(text()).toContain("Network request failed");
	expect(renderer!.root.findAllByType("Pressable" as never)).toHaveLength(0);
});

it("stays hidden with nothing to say", () => {
	act(() => { renderer = create(<SharedComposerNotice live={live} lease={idleLease} me="me" />); });
	expect(renderer!.toJSON()).toBeNull();
});
