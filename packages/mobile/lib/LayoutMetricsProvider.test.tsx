import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutMetrics } from "./layoutMetrics";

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

const duoFolded: LayoutMetrics = { width: 466, height: 678, hasHinge: true, horizontalSizeClass: "compact", safeArea: { left: 0, right: 84 }, divisions: [] };
const phone: LayoutMetrics = { ...duoFolded, hasHinge: false, safeArea: { left: 0, right: 0 } };

let renderer: ReactTestRenderer | undefined;
const seen: { deviceType?: string; contentWidth?: number } = {};

async function mount() {
	vi.resetModules();
	const { DuoScreen, LayoutMetricsProvider, useContentWidth, useDeviceType } = await import("./LayoutMetricsProvider");
	function Probe() {
		seen.deviceType = useDeviceType();
		seen.contentWidth = useContentWidth();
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
const screenPadding = () => {
	const { paddingLeft, paddingRight } = Object.assign({}, ...renderer!.root.findByType("View" as never).props.style);
	return { paddingLeft, paddingRight };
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
		expect(screenPadding()).toEqual({ paddingLeft: 0, paddingRight: 0 });
		expect(seen.contentWidth).toBe(466);
	});

	it("keeps a folded Duo's page clear of the vertical bar, then follows what the page itself measures", async () => {
		await mount();
		report(windowObserver(), duoFolded);
		expect(seen.deviceType).toBe("duo-folded");
		expect(screenPadding()).toEqual({ paddingLeft: 0, paddingRight: 84 });
		expect(seen.contentWidth).toBe(382);
		// A sheet beside the bar has none of it inside.
		expect(observers()).toHaveLength(2);
		const page = observers()[0]!;
		report(page, { ...duoFolded, safeArea: { left: 0, right: 0 } });
		expect(screenPadding()).toEqual({ paddingLeft: 0, paddingRight: 0 });
		report(page, { ...duoFolded, width: 960, height: 560, horizontalSizeClass: "regular", safeArea: { left: 8, right: 72 }, divisions: [{ x: 456, y: 0, width: 48, height: 560 }] });
		expect(screenPadding()).toEqual({ paddingLeft: 8, paddingRight: 504 });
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
		expect(screenPadding()).toEqual({ paddingLeft: 0, paddingRight: 0 });
	});

	it("reads an iPad as an iPad and leaves its pages alone", async () => {
		fixtures.isPad = true;
		await mount();
		report(windowObserver(), { ...duoFolded, hasHinge: false, horizontalSizeClass: "regular" });
		expect(seen.deviceType).toBe("pad");
		expect(screenPadding()).toEqual({ paddingLeft: 0, paddingRight: 0 });
	});
});
