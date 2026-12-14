import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const container = readFileSync(
	new URL("../node_modules/react-native-screens/android/src/main/java/com/swmansion/rnscreens/gamma/tabs/container/TabsContainer.kt", import.meta.url),
	"utf8",
);

// An unpaired Android launch crashed here with "No selected tab present" (about 1 in 3).
it("skips styling the Android tab bar while no tab is selected, and keeps it due", () => {
	const start = container.indexOf("private fun updateBottomNavigationViewAppearanceIfNeeded()");
	const body = container.slice(start, container.indexOf("\n    }\n", start));
	const guard = body.indexOf("if (getFragmentForScreenKey(navState.selectedScreenKey) == null) return");
	expect(guard).toBeGreaterThan(0);
	expect(guard).toBeLessThan(body.indexOf("isNavigationMenuAppearanceInvalidated = false"));
});
