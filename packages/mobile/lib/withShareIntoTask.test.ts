// @vitest-environment node
import { createRequire } from "node:module";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { dropReplayedShare } = require("../plugins/withShareIntoTask") as { dropReplayedShare(contents: string): string };

const MAIN_ACTIVITY = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    SplashScreenManager.registerOnActivity(this)
    super.onCreate(null)
  }
}
`;

// Reopened from Recents after Android ended the app, the task's first intent
// comes back; a share that started the app must not attach its files twice.
it("turns a share reopened from Recents into a plain launch before the app starts", () => {
	const patched = dropReplayedShare(MAIN_ACTIVITY);
	const check = patched.indexOf("FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY");
	expect(check).toBeGreaterThan(patched.indexOf("override fun onCreate"));
	expect(check).toBeLessThan(patched.indexOf("super.onCreate(null)"));
	expect(patched).toContain("setIntent(android.content.Intent(android.content.Intent.ACTION_MAIN)");
	expect(dropReplayedShare(patched)).toBe(patched);
});

it("refuses a MainActivity it can't safely change", () => {
	expect(() => dropReplayedShare("class MainActivity : ReactActivity() {}\n")).toThrow(/onCreate not found/);
});
