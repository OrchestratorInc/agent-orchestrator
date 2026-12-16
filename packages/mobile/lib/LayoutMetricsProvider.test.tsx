import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentSideInsets, deriveDeviceType, isDuo, type LayoutMetrics } from "./layoutMetrics";

const fixtures = vi.hoisted(() => ({ nativeModule: true as boolean, isPad: false, window: { width: 466, height: 678 } }));

vi.mock("react-native", async () => {
	const React = await import("react");
	return {
		Platform: { OS: "ios", get isPad() { return fixtures.isPad; } },
		StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } },
		View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("View", props, children),
		useWindowDimensions: () => fixtures.window,
	};
});
vi.mock("expo", async () => {
	const React = await import("react");
	return {
		requireOptionalNativeModule: (name: string) => (fixtures.nativeModule && name === "AOLayoutMetrics" ? {} : null),
		requireNativeView: () => (props: object) => React.createElement("AOLayoutMetrics", props),
	};
});

function source(relativePath: string): string {
	return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

// Poses the iOS 27.1 iPhone Duo simulator reports.
const duoFolded: LayoutMetrics = { width: 466, height: 678, hasHinge: true, horizontalSizeClass: "compact", safeArea: { left: 0, right: 84 }, divisions: [] };
const duoUnfolded: LayoutMetrics = { width: 669, height: 951, hasHinge: true, horizontalSizeClass: "regular", safeArea: { left: 0, right: 0 }, divisions: [] };
const duoBook: LayoutMetrics = { width: 960, height: 560, hasHinge: true, horizontalSizeClass: "regular", safeArea: { left: 8, right: 72 }, divisions: [] };
const phone: LayoutMetrics = { width: 393, height: 852, hasHinge: false, horizontalSizeClass: "compact", safeArea: { left: 0, right: 0 }, divisions: [] };

let renderer: ReactTestRenderer | undefined;
const seen: { deviceType?: string; contentWidth?: number; windowInsets?: { left: number; right: number } | null } = {};

async function mount() {
	vi.resetModules();
	const { DuoScreen, LayoutMetricsProvider, useContentWidth, useDeviceType, useDuoWindowInsets } = await import("./LayoutMetricsProvider");
	function Probe() {
		seen.deviceType = useDeviceType();
		seen.contentWidth = useContentWidth();
		seen.windowInsets = useDuoWindowInsets();
		return null;
	}
	act(() => {
		renderer = create(<LayoutMetricsProvider><DuoScreen><Probe /></DuoScreen></LayoutMetricsProvider>);
	});
}

const observers = () => renderer!.root.findAllByType("AOLayoutMetrics" as never);
// The window's observer comes after the page it wraps.
const windowObserver = () => observers().at(-1)!;
const report = (observer: ReactTestInstance, metrics: LayoutMetrics) => act(() => observer.props.onMetricsChange({ nativeEvent: metrics }));
// The page sits in the inner view; its observer measures the outer one, bar and all.
const pageView = () => renderer!.root.findAllByType("View" as never)[1];
const screenMargins = () => {
	const { marginLeft, marginRight } = Object.assign({}, ...pageView().props.style);
	return { marginLeft, marginRight };
};

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.nativeModule = true;
	fixtures.isPad = false;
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

describe("DuoScreen", () => {
	it("leaves an ordinary iPhone's pages as they were, with one observer for the window", async () => {
		await mount();
		report(windowObserver(), phone);
		expect(seen.deviceType).toBe("phone");
		expect(observers()).toHaveLength(1);
		expect(screenMargins()).toEqual({ marginLeft: 0, marginRight: 0 });
		expect(seen.contentWidth).toBe(466);
		expect(seen.windowInsets).toBeNull();
	});

	it("keeps a folded Duo's page clear of the vertical bar, then follows what the page itself measures", async () => {
		await mount();
		report(windowObserver(), duoFolded);
		expect(seen.deviceType).toBe("duo-folded");
		expect(screenMargins()).toEqual({ marginLeft: 0, marginRight: 84 });
		expect(seen.contentWidth).toBe(382);
		// A sheet beside the bar has none of it inside.
		expect(observers()).toHaveLength(2);
		expect(pageView().findAllByType("AOLayoutMetrics" as never)).toHaveLength(0);
		const page = observers()[0]!;
		report(page, { ...duoFolded, safeArea: { left: 0, right: 0 } });
		expect(screenMargins()).toEqual({ marginLeft: 0, marginRight: 0 });
		report(page, { ...duoFolded, width: 960, height: 560, horizontalSizeClass: "regular", safeArea: { left: 8, right: 72 }, divisions: [{ x: 456, y: 0, width: 48, height: 560 }] });
		expect(screenMargins()).toEqual({ marginLeft: 8, marginRight: 504 });
	});

	// The draft editor is drawn over the window, outside any page's inset.
	it("keeps a window overlay on the page's side of a crease", async () => {
		await mount();
		report(windowObserver(), { ...duoBook, divisions: [{ x: 456, y: 0, width: 48, height: 560 }] });
		expect(seen.windowInsets).toEqual({ left: 8, right: 504 });
		expect(screenMargins()).toEqual({ marginLeft: 8, marginRight: 504 });
	});

	it("tracks the Duo unfolding", async () => {
		await mount();
		report(windowObserver(), duoFolded);
		report(windowObserver(), { ...duoFolded, width: 669, height: 951, horizontalSizeClass: "regular", safeArea: { left: 0, right: 0 } });
		expect(seen.deviceType).toBe("duo-unfolded");
	});

	it("observes nothing in a build without the module, or on Android", async () => {
		fixtures.nativeModule = false;
		await mount();
		expect(observers()).toHaveLength(0);
		expect(seen.deviceType).toBe("phone");
		expect(screenMargins()).toEqual({ marginLeft: 0, marginRight: 0 });
	});

	it("reads an iPad as an iPad and leaves its pages alone", async () => {
		fixtures.isPad = true;
		await mount();
		report(windowObserver(), { ...duoFolded, hasHinge: false, horizontalSizeClass: "regular" });
		expect(seen.deviceType).toBe("pad");
		expect(screenMargins()).toEqual({ marginLeft: 0, marginRight: 0 });
	});
});

describe("deriveDeviceType", () => {
	it("follows the Duo between its displays", () => {
		expect(deriveDeviceType(false, duoFolded)).toBe("duo-folded");
		expect(deriveDeviceType(false, duoUnfolded)).toBe("duo-unfolded");
		expect(deriveDeviceType(false, { ...duoUnfolded, width: 951, height: 669, safeArea: { left: 0, right: 70 } })).toBe("duo-unfolded");
	});

	it("reads a Duo as a phone until its hinge reports, and an iPad as an iPad in any window", () => {
		expect(deriveDeviceType(false, null)).toBe("phone");
		expect(deriveDeviceType(false, { ...duoFolded, hasHinge: false })).toBe("phone");
		expect(deriveDeviceType(false, phone)).toBe("phone");
		expect(deriveDeviceType(true, null)).toBe("pad");
		expect(deriveDeviceType(true, { ...phone, width: 320, height: 1024 })).toBe("pad");
	});

	it("counts only the Duo types as Duo", () => {
		expect((["phone", "duo-folded", "duo-unfolded", "pad"] as const).filter(isDuo)).toEqual(["duo-folded", "duo-unfolded"]);
	});
});

describe("contentSideInsets", () => {
	it("keeps content clear of the vertical bar on whichever side it is", () => {
		expect(contentSideInsets(duoFolded)).toEqual({ left: 0, right: 84 });
		expect(contentSideInsets({ ...duoFolded, safeArea: { left: 84, right: 0 } })).toEqual({ left: 84, right: 0 });
	});

	it("leaves a phone and a missing report alone", () => {
		expect(contentSideInsets(phone)).toEqual({ left: 0, right: 0 });
		expect(contentSideInsets(null)).toEqual({ left: 0, right: 0 });
	});

	it("keeps content on the wider side of a crease that runs down the screen", () => {
		expect(contentSideInsets({ ...duoBook, divisions: [{ x: 456, y: 0, width: 48, height: 560 }] })).toEqual({ left: 8, right: 504 });
		expect(contentSideInsets({ ...duoBook, width: 800, divisions: [{ x: 240, y: 0, width: 40, height: 560 }] })).toEqual({ left: 280, right: 72 });
	});

	it("ignores a crease across the screen and one outside the content", () => {
		expect(contentSideInsets({ ...duoUnfolded, divisions: [{ x: 0, y: 452, width: 669, height: 48 }] })).toEqual({ left: 0, right: 0 });
		expect(contentSideInsets({ ...duoBook, divisions: [{ x: 900, y: 0, width: 40, height: 560 }] })).toEqual({ left: 8, right: 72 });
	});
});

describe("iPhone Duo build configuration", () => {
	// The Expo config feeds both platforms' fingerprints, so the Duo's landscape comes from the subscriber alone.
	it("turns the iPhone Duo from the app delegate, leaving app.json's orientation alone", () => {
		const expo = JSON.parse(source("../app.json")).expo;
		expect(expo.orientation).toBe("portrait");
		expect(expo.ios.infoPlist?.UISupportedInterfaceOrientations).toBeUndefined();
		expect(expo.ios.infoPlist?.["UISupportedInterfaceOrientations~ipad"]).toBeUndefined();
		const module = JSON.parse(source("../modules/layout-metrics/expo-module.config.json"));
		expect(module.apple.appDelegateSubscribers).toEqual(["LayoutOrientationSubscriber"]);
	});

	// Xcode 27.0 and earlier have no such APIs, so an ungated use breaks every local build on them.
	it("compiles the iOS 27.1 APIs only against the iOS 27.1 SDK", () => {
		const swift = source("../modules/layout-metrics/ios/LayoutMetricsModule.swift");
		const outsideGate = swift.replace(/#if canImport\(UIKit, _version: 9127\.0\.85\)[\s\S]*?#endif/g, "");
		expect(swift).toContain("UIHingeInteraction");
		expect(outsideGate).not.toMatch(/UIHingeInteraction|reservedRegions|ReservedRegion/);
	});
});
