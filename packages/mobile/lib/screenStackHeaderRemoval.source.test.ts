import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The installed react-native-screens, as patches/react-native-screens+4.31.0.patch
// leaves it (postinstall runs patch-package).
const installed = (path: string) =>
	readFileSync(new URL(`../node_modules/react-native-screens/android/src/main/java/com/swmansion/rnscreens/${path}.kt`, import.meta.url), "utf8");
const headerConfig = installed("ScreenStackHeaderConfig");
const tabsContainer = installed("gamma/tabs/container/TabsContainer");

function body(signature: string, source = headerConfig): string {
	const start = source.indexOf(signature);
	expect(start, `${signature} not found`).toBeGreaterThanOrEqual(0);
	// Up to the next member at the class's indentation.
	const end = source.indexOf("\n    }\n", start);
	return source.slice(start, end);
}

describe("Android header of a screen inside a leaving screen", () => {
	// A screen leaving a stack holds every view under it for its exit animation,
	// the toolbars of nested stacks included, so a header subview taken off such a
	// toolbar keeps its parent and adding it back throws "The specified child
	// already has a parent". The leaving screen can be an ancestor of the header's
	// own screen: on a first launch onboarding replaces the whole board, whose tabs
	// each hold a stack with a header. The nested screen's own removal is posted
	// separately and can land after Fabric starts removing the header's subviews,
	// so checking only the header's own screen let the board crash (2.5.0, about
	// 1 in 12 fresh launches while an OTA downloads).
	it("knows when any screen around it is leaving", () => {
		const check = body("private val isInRemovedSubtree: Boolean");
		expect(check).toContain("if (view is Screen && view.isBeingRemoved) return true");
		expect(check).toContain("view = view.parent");
	});

	it("leaves the toolbar alone while a subview is removed or added there", () => {
		const maybeUpdate = body("private fun maybeUpdate()");
		expect(maybeUpdate).toContain("!isInRemovedSubtree");
		expect(maybeUpdate).not.toContain("screen?.isBeingRemoved == false");
	});

	it("leaves the toolbar alone on prop, container and attach updates too", () => {
		const onUpdate = body("fun onUpdate()");
		expect(onUpdate).toContain("if (!isAttachedToWindow || !isTop || isDestroyed || isInRemovedSubtree) {");
	});
});

describe("Android tab bar before a tab is selected", () => {
	// An unpaired launch crashed here with "No selected tab present".
	it("skips the posted styling and keeps it due", () => {
		const update = body("private fun updateBottomNavigationViewAppearanceIfNeeded()", tabsContainer);
		const guard = update.indexOf("if (getFragmentForScreenKey(navState.selectedScreenKey) == null) return");
		expect(guard).toBeGreaterThan(0);
		expect(guard).toBeLessThan(update.indexOf("isNavigationMenuAppearanceInvalidated = false"));
	});
});
