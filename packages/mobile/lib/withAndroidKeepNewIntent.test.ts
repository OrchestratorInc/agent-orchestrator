import { createRequire } from "node:module";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { addKeepNewIntent } = require("../plugins/withAndroidKeepNewIntent") as { addKeepNewIntent(contents: string): string };

// The generated MainActivity, as `expo prebuild` writes it (trimmed).
const MAIN_ACTIVITY = `package aoagents.dev

import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun getMainComponentName(): String = "main"
}
`;

// A sign-in callback that brings back a reclaimed app arrives as a new intent;
// keeping it as the activity's intent is what lets the app read it at startup.
it("keeps the newest intent as MainActivity's own", () => {
	const patched = addKeepNewIntent(MAIN_ACTIVITY);
	expect(patched).toMatch(/override fun onNewIntent\(intent: android\.content\.Intent\) \{\n\s+super\.onNewIntent\(intent\)\n\s+setIntent\(intent\)\n\s+\}/);
	expect(patched).toContain('override fun getMainComponentName(): String = "main"');
});

it("adds it once, however often prebuild runs", () => {
	const once = addKeepNewIntent(MAIN_ACTIVITY);
	expect(addKeepNewIntent(once)).toBe(once);
});

it("refuses a MainActivity it can't safely change", () => {
	expect(() => addKeepNewIntent("class Other {}\n")).toThrow(/MainActivity class not found/);
	expect(() => addKeepNewIntent(MAIN_ACTIVITY.replace("{\n", "{\n  override fun onNewIntent(intent: Intent) {}\n"))).toThrow(/already overrides/);
});
