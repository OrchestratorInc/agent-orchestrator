import { describe, expect, it } from "vitest";
import { createSentRoomLift } from "./sentRoomLift";
import { atTail, awaitsTurn, beforeOlderRowsMounted, followsAfterRest, nearsOlderHistory, OLDER_LANDING_STALE_MS, openingRow, optimisticSentItem, personSettles, releaseAfterLanding, RESUME_SLOP, scrollingThroughFold, TAIL_SLOP, visibleContentAnchor, wakingTurnId } from "./timelineScroll";

const metrics = (offset: number) => ({ contentOffset: { x: 0, y: offset }, contentSize: { width: 390, height: 3000 }, layoutMeasurement: { width: 390, height: 800 } });

describe("atTail", () => {
	it("counts the end, and a thumb's slop short of it, as the newest message", () => {
		expect(atTail(metrics(2200))).toBe(true);
		expect(atTail(metrics(2200 - TAIL_SLOP + 1))).toBe(true);
		expect(atTail(metrics(2200 - TAIL_SLOP))).toBe(false);
		expect(atTail(metrics(0))).toBe(false);
	});

	// The keyboard's room below the content moves the end further down.
	it("measures from the end the list has made room to", () => {
		expect(atTail(metrics(2200), 300)).toBe(false);
		expect(atTail(metrics(2500), 300)).toBe(true);
	});

	// A short flick up to start reading lets go inside the thumb's slop; it must
	// not count as resting at the newest message, or new output pulls it back.
	it("takes a tighter slop for a scroll to rest at the newest message", () => {
		expect(RESUME_SLOP).toBeLessThan(TAIL_SLOP);
		expect(atTail(metrics(2200 - RESUME_SLOP + 1), 0, RESUME_SLOP)).toBe(true);
		expect(atTail(metrics(2200 - RESUME_SLOP), 0, RESUME_SLOP)).toBe(false);
		expect(atTail(metrics(2200 - 84), 0, RESUME_SLOP)).toBe(false);
	});
});

describe("nearsOlderHistory", () => {
	// Earlier history loads a few screens before the person reaches the top, so
	// scrolling up keeps going without a button to press or a wait at the top.
	it("loads earlier history within four screens of the top", () => {
		expect(nearsOlderHistory(0, 800)).toBe(true);
		expect(nearsOlderHistory(3199, 800)).toBe(true);
		expect(nearsOlderHistory(3200, 800)).toBe(false);
		expect(nearsOlderHistory(8000, 800)).toBe(false);
	});

	// iOS's clear header starts the list at a negative offset.
	it("counts an offset above zero's top as near", () => {
		expect(nearsOlderHistory(-100, 800)).toBe(true);
	});

	it("waits for the list to measure", () => {
		expect(nearsOlderHistory(0, 0)).toBe(false);
	});
});

// A release held while a page landed is asked again once the stale window
// ends, from where the list now is.
describe("releaseAfterLanding", () => {
	// It already counted the page's rows: still at the top, so it loads the next page.
	it("keeps a release that reported the rows where it was", () => {
		expect(releaseAfterLanding({ height: 57_330, offset: 40 }, 57_330)).toBe(40);
	});
	// From before the rows mounted: the list held its place a page below.
	it("moves a release from before the rows mounted down by what they added", () => {
		expect(releaseAfterLanding({ height: 12_566, offset: 40 }, 57_330)).toBe(40 + 44_764);
	});
	it("does not move a release up when the content shrank", () => {
		expect(releaseAfterLanding({ height: 12_566, offset: 40 }, 12_000)).toBe(40);
	});
});

describe("scrollingThroughFold", () => {
	const landing = { heights: [1525, 1525], offset: 715, at: 1000, segmentHeight: 87 };
	const previous = { height: 1613, offset: 707 };
	const current = { height: 1613, offset: 586 };

	it("continues toward history when a page adds just one measured part of a long turn", () => {
		expect(beforeOlderRowsMounted(landing, current, 682, 1114)).toBe(true);
		expect(scrollingThroughFold(landing, previous, current, current.height, 682)).toBe(true);
	});

	it("waits through anchor adjustment, resizing, unrelated growth and direction changes", () => {
		expect(scrollingThroughFold(landing, { ...previous, height: 1525 }, current, current.height, 682)).toBe(false);
		expect(scrollingThroughFold(landing, previous, current, 5100, 682)).toBe(false);
		expect(scrollingThroughFold({ ...landing, segmentHeight: 215 }, previous, current, current.height, 682)).toBe(false);
		expect(scrollingThroughFold(landing, { ...previous, offset: 510 }, current, current.height, 682)).toBe(false);
	});
});

describe("beforeOlderRowsMounted", () => {
	const landing = { heights: [12_566, 12_549], offset: 900, at: 1_000 };
	const viewport = 800;
	// An event after the rows mounted: the list held its place below them.
	const mounted = { height: 57_330, offset: 900 + 44_000 };

	// Right after a page lands, an event sent before its rows mounted still
	// reads the old offset near the top; asking on it chained page after page.
	it("holds an event that still reports the height from before the page landed", () => {
		expect(beforeOlderRowsMounted(landing, { height: 12_566, offset: 600 }, viewport, 1_040)).toBe(true);
	});

	// Android sizes in whole pixels and reports in points: two reports of the
	// same content can differ by a fraction of a point.
	it("holds an event whose height differs from before only by rounding", () => {
		expect(beforeOlderRowsMounted(landing, { height: 12_566.4, offset: 600 }, viewport, 1_040)).toBe(true);
		expect(beforeOlderRowsMounted(landing, { height: 12_565.2, offset: 600 }, viewport, 1_040)).toBe(true);
	});

	// The content can resize between the last scroll event and the landing, and
	// rows still measuring resize it after: a stale event may report any of
	// those sizes, but its offset is from before the list held its place.
	it("holds an event whose offset has not moved below the page that landed", () => {
		expect(beforeOlderRowsMounted(landing, { height: 12_549, offset: 0 }, viewport, 1_040)).toBe(true);
		expect(beforeOlderRowsMounted(landing, { height: 12_611, offset: 0 }, viewport, 1_040)).toBe(true);
		expect(beforeOlderRowsMounted(landing, { height: 12_611, offset: 900 + viewport - 1 }, viewport, 1_040)).toBe(true);
	});

	// A fast fling moves the old offset far up before the rows mount; the height
	// still tells.
	it("holds an event far above the old offset that reports the old height", () => {
		expect(beforeOlderRowsMounted({ ...landing, offset: 3_000 }, { height: 12_566, offset: 0 }, viewport, 1_040)).toBe(true);
	});

	it("passes the first event that reports the page's rows", () => {
		expect(beforeOlderRowsMounted(landing, mounted, viewport, 1_040)).toBe(false);
		// Estimated rows can leave the height where it was: the offset tells.
		expect(beforeOlderRowsMounted(landing, { height: 12_566, offset: 900 + 44_000 }, viewport, 1_040)).toBe(true);
		expect(beforeOlderRowsMounted(landing, { height: 12_500, offset: 900 + 44_000 }, viewport, 1_040)).toBe(false);
	});

	// Should the rows not move the list, the person's own scrolling decides again.
	it("stops holding after a moment", () => {
		expect(beforeOlderRowsMounted(landing, { height: 12_566, offset: 600 }, viewport, 1_000 + OLDER_LANDING_STALE_MS)).toBe(false);
	});

	it("passes every event while no page has landed", () => {
		expect(beforeOlderRowsMounted(undefined, { height: 12_566, offset: 600 }, viewport, 1_040)).toBe(false);
	});
});

describe("personSettles", () => {
	it("settles the person's drag as it lets go, and the momentum after it", () => {
		expect(personSettles(true, true, undefined)).toBe(true);
		expect(personSettles(true, false, { offset: 3120, atEnd: false })).toBe(true);
	});
	// iOS reported the jump's first step as the fling ending and stopped it a screen short.
	it("leaves a scroll that ends after the jump took the fling to the jump", () => {
		expect(personSettles(true, false, undefined)).toBe(false);
	});
	it("never settles the list's own scrolls", () => {
		expect(personSettles(false, false, undefined)).toBe(false);
		expect(personSettles(false, false, { offset: 3120, atEnd: false })).toBe(false);
	});
});

describe("followsAfterRest", () => {
	// Android's still momentum after letting go at the end: output moved the end,
	// not the reader, so it keeps following.
	it("keeps the release's verdict when the list has not moved since", () => {
		expect(followsAfterRest({ offset: 2200, atEnd: true }, 2200, false)).toBe(true);
		expect(followsAfterRest({ offset: 1600, atEnd: false }, 1600, true)).toBe(false);
	});
	// Output that grew and folded away again in that window changes nothing either.
	it("ignores output that grew and folded away before the momentum ended", () => {
		expect(followsAfterRest({ offset: 2200, atEnd: true }, 2200, true)).toBe(true);
	});
	// A fling up from the end, and history added above (scroll anchoring moves
	// the offset with it), are measured where the list rests.
	it("measures where the list rests once it has moved since the release", () => {
		expect(followsAfterRest({ offset: 2200, atEnd: true }, 1400, false)).toBe(false);
		expect(followsAfterRest({ offset: 0, atEnd: false }, 1000, false)).toBe(false);
		expect(followsAfterRest(undefined, 2200, true)).toBe(true);
		expect(followsAfterRest(undefined, 2200, false)).toBe(false);
	});
});

describe("visibleContentAnchor", () => {
	// iOS anchored to the list's spacer for rows not drawn yet when a follow
	// landed in it. Drawing those rows recycled the spacer and moved the offset
	// back by the spacer's height: a long chat opened part way up its transcript.
	it("holds nothing in place on iOS while the chat opens", () => {
		expect(visibleContentAnchor("ios", false)).toBeUndefined();
	});
	it("holds what is on screen once the chat has opened", () => {
		expect(visibleContentAnchor("ios", true)).toEqual({ minIndexForVisible: 0 });
	});
	it("keeps Android's anchor either way", () => {
		expect(visibleContentAnchor("android", true)).toEqual({ minIndexForVisible: 0 });
		expect(visibleContentAnchor("android", false)).toEqual({ minIndexForVisible: 0 });
	});
	it("returns the same anchor each time, so the list's props stay put", () => {
		expect(visibleContentAnchor("ios", true)).toBe(visibleContentAnchor("android", false));
	});
});

describe("openingRow", () => {
	it("opens on the newest rows, or the first when there are fewer", () => {
		expect(openingRow(30, 4)).toBe(26);
		expect(openingRow(4, 4)).toBe(0);
		expect(openingRow(2, 4)).toBe(0);
	});
});

// 300 of keyboard less an offset of 40 lifts the list by 260.
describe("the room the keyboard covers", () => {
	const lift = (blank: number) => {
		const room = createSentRoomLift();
		room.setBlank(blank);
		return room;
	};

	it("covers the blank below a sent message before the keyboard opens, and gives it back as the reply fills it", () => {
		const room = lift(400);
		expect(room.covered()).toBe(400);
		room.setKeyboard(300);
		expect(room.coveredBy(40)).toBe(260);
		room.setBlank(100);
		expect(room.covered()).toBe(100);
		expect(room.coveredBy(40)).toBe(100);
		room.setBlank(-20);
		expect(room.covered()).toBe(0);
	});

	it("covers nothing for someone reading earlier messages as the keyboard opens", () => {
		const room = lift(400);
		room.setFollowing(false);
		room.setKeyboard(300);
		room.setFollowing(true);
		expect(room.covered()).toBe(0);
		room.setKeyboard(0);
		expect(room.covered()).toBe(400);
	});

	it("keeps what an open keyboard covers through a scroll away, until it has closed", () => {
		const room = lift(400);
		room.setKeyboard(300);
		room.setFollowing(false);
		room.setKeyboard(340);
		expect(room.covered()).toBe(400);
		room.setKeyboard(0);
		expect(room.covered()).toBe(0);
	});

	it("covers nothing once a send laid its room out above the open keyboard", () => {
		const room = lift(400);
		room.setKeyboard(300);
		room.release();
		room.setBlank(200);
		expect(room.covered()).toBe(0);
		expect(room.covering()).toBe(false);
	});

	it("keeps what it covers while a send closes the keyboard, then takes the new message's room", () => {
		const room = lift(100);
		room.setKeyboard(300);
		room.hold();
		room.setBlank(0);
		room.setBlank(400);
		expect(room.covered()).toBe(100);
		room.setKeyboard(0);
		expect(room.covered()).toBe(400);
	});

	it("covers the new message's room when the keyboard comes back before it has closed", () => {
		const room = lift(100);
		room.setKeyboard(300);
		room.hold();
		room.setBlank(400);
		room.setKeyboard(300);
		expect(room.covered()).toBe(400);
	});

	it("tells its listeners only of a change", () => {
		const room = lift(400);
		const heard: number[] = [];
		const stop = room.subscribe(() => heard.push(room.covered()));
		room.setBlank(400.2);
		room.setBlank(380);
		stop();
		room.setBlank(300);
		expect(heard).toEqual([380]);
	});
});

describe("a message just sent to an orchestrator", () => {
	const early = optimisticSentItem({ conversationId: "c", after: 3, at: 1, text: "Hi" }, 3)!;
	const landed = { ...early, id: "m-4", turnId: "t-2" };
	const chat = (state: string, ...turns: string[]) => ({ controller: { state }, turns: turns.map((turn, index) => ({ id: `t-${index + 1}`, state: turn })) }) as never;

	it("waits for its answer from the tap until its turn starts", () => {
		expect(awaitsTurn(chat("ready", "completed"), early)).toBe(true);
		expect(awaitsTurn(chat("stopped", "completed"), early)).toBe(true);
		expect(awaitsTurn(chat("ready", "completed", "queued"), landed)).toBe(true);
		expect(awaitsTurn(chat("busy", "completed", "running"), landed)).toBe(false);
		expect(awaitsTurn(chat("ready", "completed", "completed"), landed)).toBe(false);
	});

	it("waits through the greeting of the agent it woke, as sent rather than queued", () => {
		const woke = (state: string, ...turns: string[]) => ({ ...(chat(state, ...turns) as object), items: [{ ...landed, clientMessageId: "k" }] }) as never;
		expect(wakingTurnId(woke("busy", "running", "queued"), "k")).toBe("t-2");
		expect(awaitsTurn(chat("busy", "running", "queued"), landed, "t-2")).toBe(true);
		expect(awaitsTurn(chat("busy", "running", "queued"), landed)).toBe(false);
		expect(wakingTurnId(woke("busy", "completed", "running"), "k")).toBeUndefined();
		expect(wakingTurnId(woke("stopped", "completed", "queued"), "k")).toBeUndefined();
		expect(wakingTurnId(woke("busy", "running", "queued"), undefined)).toBeUndefined();
	});

	it("does not claim an answer is coming when the queue is held or the agent is stopped", () => {
		expect(awaitsTurn(chat("ready", "failed", "queued"), landed)).toBe(false);
		expect(awaitsTurn(chat("stopped", "completed", "queued"), landed)).toBe(false);
	});
});
