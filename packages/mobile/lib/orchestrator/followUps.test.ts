// @vitest-environment node
import { describe, expect, it } from "vitest";
import { type FollowUp, followUpLine, followUpRow, followUpTime } from "./followUps";

const now = new Date(2026, 11, 26, 15, 0);
const at = (day: number, month = 11) => new Date(2026, month, day, 9, 0).toISOString();
const followUp = (extra: Partial<FollowUp>): FollowUp => ({ id: "f", kind: "event_watch", target: "pr", instruction: "Check the release", status: "open", ...extra });

describe("follow-up words", () => {
	it("names the day the way the desktop does, without the Intl parts Hermes lacks", () => {
		expect([at(26), at(27), at(29), at(26, 10)].map((iso) => followUpTime(iso, now, "en-US"))).toEqual(["Today 9:00 AM", "Tomorrow 9:00 AM", "Tue 9:00 AM", "Nov 26, 9:00 AM"]);
		expect(followUpTime("soon", now)).toBe("");
	});
	it("says what each one waits for", () => {
		expect(followUpLine(followUp({ pr: "acme/web#412", event: "needs_user" }))).toBe("Watching #412 until it needs you");
		const watch = followUp({ pr: "acme/web#412", event: "ci_finished", dueAt: at(27) });
		expect(followUpLine(watch)).toBe("Watching #412 until CI finishes");
		expect(followUpRow(watch, undefined, now)).toMatchObject({ name: "acme/web#412", detail: expect.stringMatching(/^PR watch · until CI finishes · stops Tomorrow 9:00/) });
		expect(followUpLine(followUp({ target: "worker", event: "done" }), "Fix login")).toBe("Watching Fix login until it finishes");
		expect(followUpLine(followUp({ target: "worker", event: "someday" }))).toBe("Watching a worker");
		expect(followUpLine(followUp({ target: "user", event: "user_replied" }))).toBe("Waiting for your reply");
		expect(followUpLine(followUp({ kind: "timer", target: "user", dueAt: at(27) }), undefined, now)).toMatch(/^Reminder set · Tomorrow 9:00/);
	});
});
