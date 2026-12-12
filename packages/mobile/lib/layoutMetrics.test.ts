// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contentSideInsets, deriveDeviceType, isDuo, type LayoutMetrics } from "./layoutMetrics";

function source(relativePath: string): string {
	return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

// Poses the iOS 27.1 iPhone Duo simulator reports.
const duoFolded: LayoutMetrics = { width: 466, height: 678, hasHinge: true, horizontalSizeClass: "compact", safeArea: { left: 0, right: 84 }, divisions: [] };
const duoUnfolded: LayoutMetrics = { width: 669, height: 951, hasHinge: true, horizontalSizeClass: "regular", safeArea: { left: 0, right: 0 }, divisions: [] };
const duoBook: LayoutMetrics = { width: 960, height: 560, hasHinge: true, horizontalSizeClass: "regular", safeArea: { left: 8, right: 72 }, divisions: [] };
const phone: LayoutMetrics = { width: 393, height: 852, hasHinge: false, horizontalSizeClass: "compact", safeArea: { left: 0, right: 0 }, divisions: [] };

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

	// The hinge and reserved-region APIs exist only in the iOS 27.1 SDK.
	it("builds every iOS profile with Xcode 27.1 or later", () => {
		const profiles = JSON.parse(source("../eas.json")).build as Record<string, { ios?: { image?: string } }>;
		for (const [name, profile] of Object.entries(profiles)) {
			const xcode = /xcode-(\d+)\.(\d+)$/.exec(profile.ios?.image ?? "");
			expect(xcode, name).not.toBeNull();
			expect(Number(xcode![1]) * 100 + Number(xcode![2]), name).toBeGreaterThanOrEqual(2701);
		}
	});

	// Xcode 27.0 and earlier have no such APIs, so an ungated use breaks every local build on them.
	it("compiles the iOS 27.1 APIs only against the iOS 27.1 SDK", () => {
		const swift = source("../modules/layout-metrics/ios/LayoutMetricsModule.swift");
		const outsideGate = swift.replace(/#if canImport\(UIKit, _version: 9127\.0\.85\)[\s\S]*?#endif/g, "");
		expect(swift).toContain("UIHingeInteraction");
		expect(outsideGate).not.toMatch(/UIHingeInteraction|reservedRegions|ReservedRegion/);
	});
});
