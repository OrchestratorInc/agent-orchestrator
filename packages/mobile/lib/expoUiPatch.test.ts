// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Metro bundles the package's compiled build/, so a patch to src/ alone does nothing.
const built = (path: string) =>
	readFileSync(new URL(`../node_modules/@expo/ui/build/jetpack-compose/${path}/index.js`, import.meta.url), "utf8").replace(/\s+/g, " ");

describe("the @expo/ui patch in the code the app bundles", () => {
	it("passes weight's fill option on", () => {
		expect(built("modifiers")).toContain("weight = (weight, options)=>createModifier('weight', { weight, ...options })");
	});

	it("keeps hosts out of the keyboard's animation unless they measure the viewport", () => {
		expect(built("Host")).toContain("ignoreSafeAreaKeyboardInsets: restProps.ignoreSafeAreaKeyboardInsets ?? !restProps.useViewportSizeMeasurement");
	});
});
