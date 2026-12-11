import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ tap: vi.fn() }));
vi.mock("@expo/ui/jetpack-compose", () => ({}));
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({}));
vi.mock("react-native", () => ({ BackHandler: {}, PixelRatio: {}, Platform: { OS: "android", select: (o: Record<string, unknown>) => o.android ?? o.default }, StyleSheet: { create: <T,>(styles: T) => styles } }));
vi.mock("./haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("./harnessLogoAssets", () => ({ logoFor: () => undefined }));
vi.mock("./toolbarIcon.android", () => ({ materialDrawable: (name: string) => name }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "dark" }) }));

import { TAP_MS, useMenuTriggers } from "./composeMenu.android";

type Menu = { open: boolean; dismiss(): void; trigger(): void };
const menus: Record<string, Menu> = {};

/** One trigger and its menu, with triggers of its own, as the chat's plus and model capsule each have. */
function Trigger({ name }: { name: string }) {
	const [open, setOpen] = useState(false);
	const triggers = useMenuTriggers();
	const close = () => setOpen(false);
	menus[name] = { open, dismiss: triggers.onDismiss(name, close), trigger: triggers.onTrigger(name, open, () => setOpen(true), close) };
	return null;
}

let renderer: ReactTestRenderer | undefined;
let now = 0;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(Date, "now").mockImplementation(() => now);
	now = 1_000;
	fixtures.tap.mockClear();
	act(() => { renderer = create(<><Trigger name="attach" /><Trigger name="model" /></>); });
});
afterEach(() => {
	act(() => renderer?.unmount());
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

// One tap on another trigger: the open menu's popup hears it land outside
// and closes, then the trigger's click opens its own menu as it lifts.
const tapOther = (closing: string, opening: string) => act(() => {
	menus[closing].dismiss();
	menus[opening].trigger();
});

describe("useMenuTriggers", () => {
	it("leaves a menu shut on the click of the tap that closed it, and opens on the next", () => {
		act(() => menus.attach.trigger());
		now += 1_000;
		act(() => {
			menus.attach.dismiss();
			menus.attach.trigger();
		});
		expect(menus.attach.open).toBe(false);
		now += 100;
		act(() => menus.attach.trigger());
		expect(menus.attach.open).toBe(true);
		expect(fixtures.tap).toHaveBeenCalledTimes(2);
	});

	it("opens a menu whose trigger lifts a tap's length after its menu closed", () => {
		act(() => menus.attach.trigger());
		now += 1_000;
		act(() => menus.attach.dismiss());
		now += TAP_MS;
		act(() => menus.attach.trigger());
		expect(menus.attach.open).toBe(true);
	});

	// A trigger that hears only its click: a tap elsewhere closed the menu,
	// and a quick tap on the trigger just past a tap's length opens it again.
	it("keeps a click-only trigger's window to a tap's length", () => {
		act(() => menus.attach.trigger());
		now += 1_000;
		act(() => menus.attach.dismiss());
		now += TAP_MS - 1;
		act(() => menus.attach.trigger());
		expect(menus.attach.open).toBe(false);
		act(() => menus.attach.dismiss());
		now += TAP_MS;
		act(() => menus.attach.trigger());
		expect(menus.attach.open).toBe(true);
		expect(TAP_MS).toBeLessThanOrEqual(300);
	});

	// Open the plus's menu, switch to the capsule's, then tap the plus at once:
	// the plus's own record of its menu closing must not swallow that tap.
	it("opens a menu at once after another trigger's tap closed it", () => {
		act(() => menus.attach.trigger());
		now += 1_000;
		tapOther("attach", "model");
		expect(menus.attach.open).toBe(false);
		expect(menus.model.open).toBe(true);
		now += 200;
		tapOther("model", "attach");
		expect(menus.model.open).toBe(false);
		expect(menus.attach.open).toBe(true);
	});

	it("does not take another trigger's menu closing for its own", () => {
		act(() => menus.model.trigger());
		now += 1_000;
		tapOther("model", "attach");
		expect(menus.attach.open).toBe(true);
	});
});
