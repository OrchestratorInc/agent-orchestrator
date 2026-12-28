import { beforeEach, describe, expect, it } from "vitest";
import { mayShow, resetNudgeLedgerForTest, SHOWING_MS, useNudgeLedger } from "../ledger";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-04T12:00:00Z");

describe("nudge ledger", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetNudgeLedgerForTest();
	});

	it("counts a showing once, however often the surface draws it", () => {
		const ledger = useNudgeLedger.getState();
		expect(ledger.markShown("try_cloud", NOW)).toBe(true);
		expect(useNudgeLedger.getState().markShown("try_cloud", NOW + 60_000)).toBe(false);
		expect(useNudgeLedger.getState().entries.try_cloud?.shows).toBe(1);
		expect(useNudgeLedger.getState().markShown("try_cloud", NOW + SHOWING_MS + 1)).toBe(true);
		expect(useNudgeLedger.getState().entries.try_cloud?.shows).toBe(2);
	});

	it("caps showings and spaces them apart, but keeps the current one up", () => {
		const caps = { maxShows: 2, gapDays: 7 };
		expect(mayShow(undefined, caps, NOW)).toBe(true);
		const shown = { shows: 1, shownAt: NOW };
		expect(mayShow(shown, caps, NOW + 60_000)).toBe(true);
		expect(mayShow(shown, caps, NOW + 2 * DAY)).toBe(false);
		expect(mayShow(shown, caps, NOW + 8 * DAY)).toBe(true);
		expect(mayShow({ shows: 2, shownAt: NOW }, caps, NOW + 30 * DAY)).toBe(false);
	});

	it("holds a snooze, then a dismissal for good after neverAfter", () => {
		const ledger = useNudgeLedger.getState();
		ledger.dismiss("upgrade:org:starter:pro", { snoozeDays: 14, neverAfter: 2 }, NOW);
		let entry = useNudgeLedger.getState().entries["upgrade:org:starter:pro"];
		expect(mayShow(entry, {}, NOW + 13 * DAY)).toBe(false);
		expect(mayShow(entry, {}, NOW + 15 * DAY)).toBe(true);
		useNudgeLedger.getState().dismiss("upgrade:org:starter:pro", { snoozeDays: 14, neverAfter: 2 }, NOW + 15 * DAY);
		entry = useNudgeLedger.getState().entries["upgrade:org:starter:pro"];
		expect(entry?.never).toBe(true);
		expect(mayShow(entry, {}, NOW + 400 * DAY)).toBe(false);
	});

	it("keeps dismissals and the tips switch across a restart", () => {
		useNudgeLedger.getState().dismiss("try_cloud", {}, NOW);
		useNudgeLedger.getState().setTipsEnabled(false);
		resetNudgeLedgerForTest();
		expect(useNudgeLedger.getState().entries.try_cloud?.never).toBe(true);
		expect(useNudgeLedger.getState().tipsEnabled).toBe(false);
	});

	it("reads unreadable storage as nothing seen", () => {
		window.localStorage.setItem("ao.nudges.v1", "{nope");
		resetNudgeLedgerForTest();
		expect(useNudgeLedger.getState()).toMatchObject({ tipsEnabled: true, entries: {} });
	});

	it("never writes over another window's change", () => {
		useNudgeLedger.getState().markShown("try_cloud", NOW);
		// Another window turned tips off and dismissed Try Cloud for good.
		window.localStorage.setItem("ao.nudges.v1", JSON.stringify({ tipsEnabled: false, entries: { try_cloud: { shows: 1, never: true } } }));
		useNudgeLedger.getState().dismiss("upgrade:org:starter:pro", { snoozeDays: 14 }, NOW);
		const stored = JSON.parse(window.localStorage.getItem("ao.nudges.v1") ?? "{}");
		expect(stored.tipsEnabled).toBe(false);
		expect(stored.entries.try_cloud.never).toBe(true);
		expect(stored.entries["upgrade:org:starter:pro"].snoozedUntil).toBe(NOW + 14 * DAY);
		expect(useNudgeLedger.getState().tipsEnabled).toBe(false);
	});

	it("forgets a dismissed window's warning once that window is long gone", () => {
		useNudgeLedger.getState().dismiss("near_limit:org:window:warn:2026-01-01T00:00:00Z", {}, NOW - 61 * DAY);
		useNudgeLedger.getState().dismiss("try_cloud", {}, NOW - 61 * DAY);
		resetNudgeLedgerForTest();
		const entries = useNudgeLedger.getState().entries;
		expect(entries["near_limit:org:window:warn:2026-01-01T00:00:00Z"]).toBeUndefined();
		expect(entries.try_cloud?.never).toBe(true);
	});
});
