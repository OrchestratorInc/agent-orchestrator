import { describe, expect, it } from "vitest";
import { createReplyPacer, receiveReplyText, stepReplyPacer } from "./replyPacer";
import { contentEnd, glideStep, heldAtEnd, isSentItem, matchesSend, newestSequence, optimisticSentItem, SENT_ROOM_SHARE, sentTurnRoom, type SendAnchor, withinEnd } from "./timelineScroll";

const FRAME_MS = 1000 / 60;

describe("glideStep", () => {
	it("closes on the target and lands exactly on it", () => {
		let at = 0;
		let frames = 0;
		while (at !== 300 && frames < 200) {
			at = glideStep(at, 300, FRAME_MS);
			frames++;
		}
		expect(at).toBe(300);
		// About half a second for a screen-sized move: neither a snap nor a crawl.
		expect(frames).toBeGreaterThan(15);
		expect(frames).toBeLessThan(60);
	});

	it("starts no faster than its top speed", () => {
		expect(glideStep(0, 5000, FRAME_MS)).toBeLessThanOrEqual(3 * FRAME_MS + 1e-9);
	});

	it("jumps to within a screen first, then glides", () => {
		const next = glideStep(0, 5000, FRAME_MS, 700);
		expect(next).toBeGreaterThan(4300);
		expect(next).toBeLessThan(4300 + 3 * FRAME_MS + 1e-9);
	});

	it("follows a target that moves without starting over", () => {
		let at = 0;
		let target = 100;
		const steps: number[] = [];
		for (let frame = 0; frame < 120; frame++) {
			if (frame % 6 === 0) target += 22; // a line every ~100 ms
			const next = glideStep(at, target, FRAME_MS);
			steps.push(next - at);
			at = next;
		}
		// Always moving forward, never a step back, never a jump.
		expect(Math.min(...steps.slice(1))).toBeGreaterThanOrEqual(0);
		expect(Math.max(...steps)).toBeLessThanOrEqual(3 * FRAME_MS + 1e-9);
	});

	// A row above the screen grew by 24 as a glide ran: iOS moved the list with
	// it, and the next step, taken from before that, put the text 24 back.
	it("keeps the distance left when the list is moved as a row above grows", () => {
		const at = 14393;
		const end = contentEnd(15410, 678, -100);
		const grown = contentEnd(15434, 678, -100);
		expect(grown).toBe(end + 24);
		expect(glideStep(at + 24, grown, FRAME_MS) - (at + 24)).toBeCloseTo(glideStep(at, end, FRAME_MS) - at, 6);
	});
});

describe("contentEnd", () => {
	it("is what does not fit on screen", () => {
		expect(contentEnd(1000, 800, -100)).toBe(200);
	});
	it("never goes above where a short conversation rests, under the header", () => {
		expect(contentEnd(500, 800, -100)).toBe(-100);
		expect(contentEnd(750, 800, -100)).toBe(-50);
	});
});

describe("withinEnd", () => {
	// JS asked for the end of content that iOS had just shrunk: the glide jumped
	// 350 past what was left and drew an empty chat for a third of a second.
	it("steps no further than the end the content has now", () => {
		expect(withinEnd(14088.7, 16740, contentEnd(16389.3, 678, -100))).toBeCloseTo(15711.3, 6);
	});
	it("leaves a step short of the end, and a glide back from past it, alone", () => {
		expect(withinEnd(100, 150, 300)).toBe(150);
		expect(withinEnd(400, 350, 300)).toBe(350);
	});
	it("goes no further past an end it is already past", () => {
		expect(withinEnd(400, 450, 300)).toBe(400);
	});
});

describe("heldAtEnd", () => {
	// Recorded on an iPhone as rows above shrank by 704: iOS pulled the list back 700 to
	// its new end, then moved it 704 more, so the text dropped 700 until a glide brought it back.
	it("undoes the part of a shrink iOS counts twice", () => {
		const before = 27391;
		const end = contentEnd(27647, 956, -100);
		expect(heldAtEnd(25987, before - end, end)).toBe(before - 704);
	});
	it("never goes past the end, and leaves a list already there alone", () => {
		expect(heldAtEnd(250, 100, 300)).toBe(300);
		expect(heldAtEnd(300, 100, 300)).toBe(300);
	});
	// Recorded on a simulator: the height comes as a 32-bit float, so a list at its end reads just short of it.
	it("leaves a list at its end alone when the height is rounded", () => {
		const offset = 14242.666666666666;
		expect(heldAtEnd(offset, 300, contentEnd(Math.fround(15000.666666666666), 758, 0))).toBe(offset);
	});
});

describe("sentTurnRoom", () => {
	it("leaves the visible height between the header and the end padding, less the keyboard", () => {
		expect(sentTurnRoom({ listHeight: 800, keyboard: 0, topClear: 110, endPad: 120 })).toBe(570);
		expect(sentTurnRoom({ listHeight: 800, keyboard: 300, topClear: 110, endPad: 120 })).toBe(270);
		expect(sentTurnRoom({ listHeight: 300, keyboard: 300, topClear: 110, endPad: 120 })).toBe(0);
	});

	it("takes three quarters of that height when asked, so the message rises three quarters of the way", () => {
		expect(sentTurnRoom({ listHeight: 800, keyboard: 0, topClear: 110, endPad: 120, share: SENT_ROOM_SHARE })).toBe(428);
	});
});

describe("the sent message", () => {
	const anchor = { conversationId: "c", after: 9, at: 1_700_000_000_000 };

	it("is a human message or the person's steer after the send began, not an agent's steer or anything older", () => {
		const message = { kind: "message", id: "m", sequence: 10, revision: 1, role: "user", origin: "human", text: "hi", streaming: false, createdAt: "" } as const;
		expect(isSentItem(message, 9)).toBe(true);
		expect(isSentItem(message, 10)).toBe(false);
		expect(isSentItem({ ...message, origin: "automation" }, 9)).toBe(false);
		const steer = { kind: "activity", id: "s", sequence: 11, revision: 1, activityKind: "system", status: "completed", summary: "x", detail: { event: "steer", text: "x" }, createdAt: "" } as const;
		expect(isSentItem(steer, 9)).toBe(true);
		expect(isSentItem({ ...steer, detail: { event: "steer", text: "x", senderSessionId: "other" } }, 9)).toBe(false);
	});

	it("is told from another device's message by the send's key while the send is in flight", () => {
		const message = { kind: "message", id: "m", sequence: 10, revision: 1, role: "user", origin: "human", text: "hi", streaming: false, createdAt: "" } as const;
		const sending = { ...anchor, clientMessageId: "mine" };
		expect(matchesSend({ ...message, clientMessageId: "mine" }, sending)).toBe(true);
		expect(matchesSend({ ...message, clientMessageId: "theirs" }, sending)).toBe(false);
		// An older daemon keeps no key: the place after the send decides.
		expect(matchesSend(message, sending)).toBe(true);
		// Once the send returns the anchor takes the key it was delivered under, so a
		// resend of an earlier send matches by that key, and nobody else's does.
		const resent = { ...sending, clientMessageId: "earlier" };
		expect(matchesSend({ ...message, clientMessageId: "earlier" }, resent)).toBe(true);
		expect(matchesSend({ ...message, clientMessageId: "theirs" }, resent)).toBe(false);
		const steer = { kind: "activity", id: "s", sequence: 11, revision: 1, activityKind: "system", status: "completed", summary: "x", detail: { event: "steer", text: "x", clientMessageId: "theirs" }, createdAt: "" } as const;
		expect(matchesSend(steer, sending)).toBe(false);
	});

	it("is drawn before the conversation has it, after everything loaded, as the real one will be", () => {
		const message = optimisticSentItem({ ...anchor, kind: "send", text: "Fix the build" }, 12);
		expect(message).toMatchObject({ kind: "message", role: "user", origin: "human", text: "Fix the build", sequence: 12.5 });
		expect(message && isSentItem(message, anchor.after)).toBe(true);
		const steer = optimisticSentItem({ ...anchor, kind: "steer", text: "Use the other API", turnId: "t1" }, 12);
		expect(steer).toMatchObject({ kind: "activity", turnId: "t1", activityKind: "system", detail: { event: "steer", text: "Use the other API" } });
		expect(steer && isSentItem(steer, anchor.after)).toBe(true);
		// Without text (files, quotes, a queued send) nothing is drawn early.
		expect(optimisticSentItem(anchor, 12)).toBeUndefined();
	});

	// A send made while the connection is checked again after a resume waits a
	// moment before it goes. It used to say "Waiting to send…" in amber, which
	// read as broken for what is usually a blink; it is drawn as any sent message.
	it("draws a send waiting for the connection like any other sent message", () => {
		const sent = optimisticSentItem({ ...anchor, kind: "send", text: "Fix the build" }, 12);
		const waiting = optimisticSentItem({ ...anchor, kind: "send", text: "Fix the build", waiting: true } as SendAnchor, 12);
		expect(waiting).toEqual(sent);
		expect(waiting).not.toHaveProperty("delivery");
	});
});

describe("newestSequence", () => {
	it("is the highest sequence, or 0 for an empty conversation", () => {
		expect(newestSequence([{ sequence: 4 }, { sequence: 9 }, { sequence: 7 }])).toBe(9);
		expect(newestSequence([])).toBe(0);
	});
});

/**
 * A model of the list after a send, frame by frame. The real list is native;
 * this replays the same layout and follow rules in both versions so their
 * motion can be compared on the same events:
 *
 * - main: the newest turn is its content's height, and every content change
 *   while following snaps the list to its end;
 * - now: the sent turn holds `sentTurnRoom` (three quarters, as the timeline
 *   asks) open below the message; the move to it is one native animated
 *   scroll (UIKit's ease, about 300 ms), and later follows glide (glideStep).
 *
 * Events: the message lands with a delivery note that clears on the ack, a
 * Working row, two tool rows, then a streamed reply paced by replyPacer (the
 * baseline draws each snapshot whole).
 */
type Version = "main" | "now";
type Drag = { at: number; by: number };

const LIST = 800;
const TOP_CLEAR = 110;
const END_PAD = 120;
const HISTORY = 3000;
const LINE = 22;
const CHARS_PER_LINE = 40;

function simulate(version: Version, replyLength: number, drag?: Drag) {
	const text = "word ".repeat(Math.ceil(replyLength / 5)).slice(0, replyLength);
	const snapshots: { at: number; length: number; streaming: boolean }[] = [];
	for (let at = 1600, length = 0; length < replyLength; at += 220) {
		length = Math.min(replyLength, length + 60);
		snapshots.push({ at, length, streaming: length < replyLength });
	}
	const pacer = createReplyPacer("", 0, true);
	const room = sentTurnRoom({ listHeight: LIST, keyboard: 0, topClear: TOP_CLEAR, endPad: END_PAD, share: SENT_ROOM_SHARE });
	// The send's move: one native animated scroll request once the room is laid out.
	let nativeScrolls = 0;
	let native: { from: number; to: number; start: number } | undefined;
	const turnTop = HISTORY; // where the sent turn starts in the content
	let offset = HISTORY + END_PAD - LIST; // resting at the end before the send
	let following = true;
	let dragged = false;
	let next = 0;
	const frames: { at: number; offset: number; messageY: number; moved: number }[] = [];
	const contentChanges: number[] = [];
	let previousContent = HISTORY + END_PAD;
	for (let at = 0; at <= 1600 + snapshots.length * 220 + 1500; at += FRAME_MS) {
		while (next < snapshots.length && snapshots[next].at <= at) {
			const snapshot = snapshots[next++];
			receiveReplyText(pacer, text.slice(0, snapshot.length), snapshot.streaming, at);
		}
		stepReplyPacer(pacer, at);
		const shownReply = version === "now" ? pacer.shown : snapshots.filter((snapshot) => snapshot.at <= at).at(-1)?.length ?? 0;
		const turn = (at >= 100 ? 80 : 0) + (at >= 100 && at < 300 ? 18 : 0) + (at >= 400 ? 28 : 0) + (at >= 900 ? 44 : 0) + (at >= 1200 ? 44 : 0) +
			(shownReply ? Math.ceil(shownReply / CHARS_PER_LINE) * LINE : 0);
		const turnHeight = version === "now" && at >= 100 ? Math.max(turn, room) : turn;
		const content = HISTORY + turnHeight + END_PAD;
		const end = content - LIST;
		if (content !== previousContent) contentChanges.push(at);
		previousContent = content;
		const before = offset;
		if (drag && !dragged && at >= drag.at) {
			offset -= drag.by;
			following = false;
			dragged = true;
		} else if (following && version === "main") {
			offset = end;
		} else if (following) {
			if (!nativeScrolls && at >= 100) {
				nativeScrolls++;
				native = { from: offset, to: end, start: at };
			}
			if (native) {
				const progress = Math.min(1, (at - native.start) / 300);
				offset = native.from + (native.to - native.from) * (1 - Math.cos(Math.PI * progress)) / 2;
				if (progress >= 1) native = undefined;
			} else offset = glideStep(offset, end, FRAME_MS, LIST);
		}
		frames.push({ at, offset, messageY: turnTop - offset, moved: offset - before });
	}
	const streaming = frames.filter((frame) => frame.at >= 1600);
	const sendScroll = frames.filter((frame) => frame.at >= 100 && frame.at < 400 && Math.abs(frame.moved) > 0.01);
	return {
		/** Where the sent message rests once everything up to the reply is in. */
		messageYBeforeReply: Math.round(frames.find((frame) => frame.at >= 1500)!.messageY),
		/** Frames the move to the sent message took (1 is a snap). */
		sendScrollFrames: sendScroll.length,
		/** Native animated scroll requests the send made. */
		nativeScrolls,
		/** Times the list lurched from still by 10 pt or more in one frame while the reply streamed. */
		streamingSteps: streaming.filter((frame, index) => Math.abs(frame.moved) >= 10 && Math.abs(streaming[index - 1]?.moved ?? 0) < 1).length,
		maxStreamingMove: Math.round(Math.max(0, ...streaming.map((frame) => Math.abs(frame.moved)))),
		/** Frames the list moved while the reply streamed. */
		movingWhileStreaming: streaming.filter((frame) => Math.abs(frame.moved) > 0.01).length,
		/** After the drag, did anything move the list? */
		movedAfterDrag: drag ? frames.filter((frame) => frame.at > drag.at + FRAME_MS && Math.abs(frame.moved) > 0.01).length : 0,
		/** Layout changes to the content's height between the message landing and the reply. */
		contentChangesBeforeReply: contentChanges.filter((at) => at > 120 && at < 1600).length,
		finalGapToEnd: Math.round((HISTORY + Math.max(80 + 28 + 88 + Math.ceil(replyLength / CHARS_PER_LINE) * LINE, version === "now" ? room : 0) + END_PAD - LIST) - frames.at(-1)!.offset),
	};
}

describe("following a send, main against now", () => {
	const short = { main: simulate("main", 300), now: simulate("now", 300) };
	const long = { main: simulate("main", 2600), now: simulate("now", 2600) };
	const dragged = { main: simulate("main", 2600, { at: 2600, by: 400 }), now: simulate("now", 2600, { at: 2600, by: 400 }) };
	if (process.env.PACE_REPORT) console.table({ "short main": short.main, "short now": short.now, "long main": long.main, "long now": long.now, "drag main": dragged.main, "drag now": dragged.now });

	it("brings the sent message three quarters of the way up and keeps it there while the turn fills in", () => {
		// About a quarter of the visible height below the header (110 + 570 / 4): the room ends the list.
		const room = sentTurnRoom({ listHeight: LIST, keyboard: 0, topClear: TOP_CLEAR, endPad: END_PAD, share: SENT_ROOM_SHARE });
		expect(short.now.messageYBeforeReply).toBe(LIST - END_PAD - room);
		expect(short.now.messageYBeforeReply).toBe(252);
		expect(short.now.contentChangesBeforeReply).toBe(0);
		// On main it sits at the bottom, under what came before it, and every row moves it.
		expect(short.main.messageYBeforeReply).toBeGreaterThan(LIST / 2);
		expect(short.main.contentChangesBeforeReply).toBeGreaterThanOrEqual(4);
	});

	it("holds still while a short reply fits", () => {
		expect(short.now.movingWhileStreaming).toBe(0);
		expect(short.main.movingWhileStreaming).toBeGreaterThan(0);
	});

	it("moves to the sent message in one native animated scroll rather than a snap", () => {
		expect(short.now.nativeScrolls).toBe(1);
		expect(long.now.nativeScrolls).toBe(1);
		expect(short.main.nativeScrolls).toBe(0);
		expect(short.main.sendScrollFrames).toBeLessThanOrEqual(3);
		expect(short.now.sendScrollFrames).toBeGreaterThan(10);
	});

	it("glides with a reply that outgrows the screen, without lurches, and ends at its end", () => {
		expect(long.now.streamingSteps).toBe(0);
		expect(long.main.streamingSteps).toBeGreaterThan(10);
		expect(long.now.maxStreamingMove).toBeLessThan(long.main.maxStreamingMove);
		expect(long.now.finalGapToEnd).toBe(0);
		expect(long.main.finalGapToEnd).toBe(0);
	});

	it("leaves a list the person dragged where they put it", () => {
		expect(dragged.now.movedAfterDrag).toBe(0);
		expect(dragged.main.movedAfterDrag).toBe(0);
	});
});
