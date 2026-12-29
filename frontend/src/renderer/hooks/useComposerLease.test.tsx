import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpComposerAnswer, CloudCpComposerLease, CloudCpSessionLive, CloudCpSessionViewer } from "../lib/cloud-cp";
import { COMPOSER_DRAFT_PUBLISH_MS, COMPOSER_RENEW_MS, useComposerLease } from "./useComposerLease";

const ME = "user-me";
const ALICE = { userId: "user-alice", name: "Alice" };
const BOB = { userId: "user-bob", name: "Bob" };

function live(viewers: CloudCpSessionViewer[], composer: Partial<CloudCpComposerLease> = {}, canTakeOver = false): CloudCpSessionLive {
	return { type: "session.live", viewers, composer: { holder: null, epoch: 0, waitlist: [], ...composer }, canTakeOver, you: ME, chatSettings: {}, canConfigure: canTakeOver };
}

const me = { userId: ME, name: "Me", role: "member" as const };
const aliceEditor = { ...ALICE, role: "editor" as const };

function answer(granted: boolean, epoch: number, holder = granted ? { userId: ME, name: "Me" } : ALICE): CloudCpComposerAnswer {
	return { composer: { holder, epoch, waitlist: [], expiresInMs: granted ? 15_000 : 0 }, granted };
}

function fakeClient() {
	return {
		acquireComposer: vi.fn(async () => answer(true, 7)),
		renewComposer: vi.fn(async () => answer(true, 7)),
		releaseComposer: vi.fn(async () => ({ composer: { holder: null, epoch: 7, waitlist: [], expiresInMs: 0 }, granted: false })),
		requestComposerTurn: vi.fn(async () => answer(false, 7)),
		leaveComposerQueue: vi.fn(async () => answer(false, 7)),
		takeOverComposer: vi.fn(async () => answer(true, 8)),
		publishComposerDraft: vi.fn(async () => answer(true, 7)),
	};
}

function render(client: ReturnType<typeof fakeClient>, initial: CloudCpSessionLive | undefined, canWrite = true) {
	return renderHook(
		({ state }: { state: CloudCpSessionLive | undefined }) =>
			useComposerLease({ client, orgId: "org-1", sessionId: "session-1", userId: ME, live: state, canWrite }),
		{ initialProps: { state: initial } },
	);
}

describe("useComposerLease", () => {
	beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
	afterEach(() => vi.useRealTimers());

	it("does nothing while nobody else can write in the session", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me]));
		act(() => result.current.noteDraft("hello"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_RENEW_MS * 3); });
		expect(result.current.shared).toBe(false);
		expect(result.current.locked).toBe(false);
		expect(result.current.epoch).toBeUndefined();
		expect(client.acquireComposer).not.toHaveBeenCalled();
		expect(client.renewComposer).not.toHaveBeenCalled();
	});

	it("takes the lease on the first keystroke and renews while typing", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("h"));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		expect(client.acquireComposer).toHaveBeenCalledTimes(1);
		expect(result.current.holding).toBe(true);

		act(() => result.current.noteDraft("hi"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_RENEW_MS); });
		expect(client.renewComposer).toHaveBeenLastCalledWith("org-1", "session-1", 7, true);
		// No keystroke since: the next renewal reports it, so the server can
		// release an idle holder.
		await act(async () => { vi.advanceTimersByTime(COMPOSER_RENEW_MS); });
		expect(client.renewComposer).toHaveBeenLastCalledWith("org-1", "session-1", 7, false);
	});

	it("releases the lease when the draft is cleared", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("h"));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		act(() => result.current.noteDraft(""));
		await waitFor(() => expect(client.releaseComposer).toHaveBeenCalledWith("org-1", "session-1", 7));
		await waitFor(() => expect(result.current.holding).toBe(false));
	});

	// Kept, the lease would show the cleared draft to whoever opens the session next.
	it("releases a draft cleared after everyone else left", async () => {
		const client = fakeClient();
		const mine = { holder: { userId: ME, name: "Me" }, epoch: 7, draft: { text: "hello", cursor: 5 } };
		const { result, rerender } = render(client, live([me, aliceEditor], mine));
		act(() => result.current.noteDraft("hello"));
		rerender({ state: live([me], mine) });
		expect(result.current.shared).toBe(false);
		act(() => result.current.noteDraft(""));
		await waitFor(() => expect(client.releaseComposer).toHaveBeenCalledWith("org-1", "session-1", 7));
	});

	it("is locked while someone else holds the lease, and never asks for it", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor], { holder: ALICE, epoch: 3 }, true));
		expect(result.current.locked).toBe(true);
		expect(result.current.holder).toEqual(ALICE);
		expect(result.current.canTakeOver).toBe(true);
		act(() => result.current.noteDraft("hello"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_RENEW_MS); });
		expect(client.acquireComposer).not.toHaveBeenCalled();

		act(() => result.current.requestTurn());
		await waitFor(() => expect(client.requestComposerTurn).toHaveBeenCalledWith("org-1", "session-1"));
		act(() => result.current.takeOver());
		await waitFor(() => expect(client.takeOverComposer).toHaveBeenCalledWith("org-1", "session-1"));
	});

	it("follows the live state: a lease handed over from the line is held, and a take-over ends the grant", async () => {
		const client = fakeClient();
		const { result, rerender } = render(client, live([me, aliceEditor], { holder: ALICE, epoch: 3, waitlist: [{ userId: ME, name: "Me" }] }));
		expect(result.current.position).toBe(1);
		expect(result.current.locked).toBe(true);

		rerender({ state: live([me, aliceEditor], { holder: { userId: ME, name: "Me" }, epoch: 4 }) });
		await waitFor(() => expect(result.current.holding).toBe(true));
		expect(result.current.epoch).toBe(4);

		rerender({ state: live([me, aliceEditor], { holder: BOB, epoch: 5 }) });
		await waitFor(() => expect(result.current.holding).toBe(false));
		expect(result.current.epoch).toBeUndefined();
		expect(result.current.locked).toBe(true);
	});

	it("takes the lease without publishing text written alone, even after more edits", async () => {
		const client = fakeClient();
		const { result, rerender } = render(client, live([me]));
		act(() => result.current.noteDraft("half a thought"));
		expect(client.acquireComposer).not.toHaveBeenCalled();
		rerender({ state: live([me, aliceEditor]) });
		await waitFor(() => expect(client.acquireComposer).toHaveBeenCalledTimes(1));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		act(() => result.current.noteDraft("half a thought!"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(result.current.epoch).toBe(7);
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
	});

	it("keeps edits after departure private through a rejoin and publishes a fresh draft after clearing", async () => {
		const client = fakeClient();
		const mine = { holder: { userId: ME, name: "Me" }, epoch: 7 };
		const { result, rerender } = render(client, live([me, aliceEditor], mine));
		act(() => result.current.noteDraft("o"));
		rerender({ state: live([me], mine) });
		act(() => result.current.noteDraft("open private"));
		rerender({ state: live([me, aliceEditor], mine) });
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
		act(() => result.current.noteDraft(""));
		act(() => result.current.noteDraft("new"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(client.publishComposerDraft).toHaveBeenCalledWith("org-1", "session-1", 7, "new", 3);
	});

	it("respects another member's lease without sharing a draft between members", async () => {
		const client = fakeClient();
		const members = [me, { ...ALICE, role: "member" as const }];
		const { result, rerender } = render(client, live(members, { holder: ALICE, epoch: 3 }));
		expect(result.current.locked).toBe(true);
		rerender({ state: live(members, { holder: { userId: ME, name: "Me" }, epoch: 4 }) });
		act(() => result.current.noteDraft("private"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(result.current.epoch).toBe(4);
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
	});

	it("does not carry a pending draft or grant across sessions", async () => {
		const client = fakeClient();
		const mine = live([me, aliceEditor], { holder: me, epoch: 7 });
		const { result, rerender } = renderHook(
			({ sessionId, state }) => useComposerLease({ client, orgId: "org-1", sessionId, userId: ME, live: state, canWrite: true }),
			{ initialProps: { sessionId: "first", state: mine } },
		);
		act(() => result.current.noteDraft("f"));
		rerender({ sessionId: "second", state: live([me, aliceEditor]) });
		expect(result.current.epoch).toBeUndefined();
		expect(client.acquireComposer).not.toHaveBeenCalled();
		rerender({ sessionId: "second", state: mine });
		act(() => result.current.noteDraft("restored private draft"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
	});

	it("publishes the new session's draft when a previous session's publish fails late", async () => {
		const client = fakeClient();
		let fail!: (cause: Error) => void;
		client.publishComposerDraft.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
		const { result, rerender } = renderHook(
			({ sessionId, epoch }) => useComposerLease({
				client, orgId: "org-1", sessionId, userId: ME, live: live([me, aliceEditor], { holder: me, epoch }), canWrite: true,
			}),
			{ initialProps: { sessionId: "first", epoch: 7 } },
		);
		act(() => result.current.noteDraft("a"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		rerender({ sessionId: "second", epoch: 8 });
		act(() => result.current.noteDraft("b"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		await act(async () => { fail(new Error("first failed")); });
		expect(result.current.error).toBeUndefined();
		expect(result.current.epoch).toBe(8);
		expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "second", 8, "b", 1);
	});

	it("keeps a restored character private but shares a fresh first character", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor], { holder: me, epoch: 7 }));
		act(() => result.current.noteDraft("x", 0, true));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
		act(() => result.current.clearDraft());
		act(() => result.current.noteDraft("y", 1, false));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS); });
		expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "session-1", 7, "y", 1);
	});

	it("keeps one automatic lease request per session across a round trip", async () => {
		const client = fakeClient();
		let finish!: (answer: CloudCpComposerAnswer) => void;
		const pending = new Promise<CloudCpComposerAnswer>((resolve) => { finish = resolve; });
		client.acquireComposer.mockReturnValue(pending);
		const { result, rerender } = renderHook(
			(sessionId) => useComposerLease({ client, orgId: "org-1", sessionId, userId: ME, live: live([me, aliceEditor]), canWrite: true }),
			{ initialProps: "first" },
		);
		for (const sessionId of ["first", "second", "first"]) {
			rerender(sessionId);
			act(() => result.current.noteDraft("a"));
		}
		await act(async () => { finish(answer(true, 7)); });
		expect(client.acquireComposer.mock.calls).toEqual([["org-1", "first"], ["org-1", "second"]]);
		expect(result.current.epoch).toBe(7);
	});

	it("forgets the grant once a send used it", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("h"));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		act(() => result.current.clearDraft());
		expect(result.current.epoch).toBe(7);
		act(() => result.current.sent());
		expect(client.releaseComposer).not.toHaveBeenCalled();
		expect(result.current.epoch).toBeUndefined();
	});

	it("never takes part for a read-only participant", async () => {
		const client = fakeClient();
		const { result } = render(client, live([{ ...me, role: "viewer" }, aliceEditor]), false);
		expect(result.current.shared).toBe(false);
		act(() => result.current.noteDraft("hello"));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_RENEW_MS); });
		expect(client.acquireComposer).not.toHaveBeenCalled();
	});

	it("reports a failed request only in the session that made it", async () => {
		const client = fakeClient();
		client.acquireComposer.mockRejectedValueOnce(new Error("offline"));
		const { result, rerender } = renderHook(
			(sessionId) => useComposerLease({ client, orgId: "org-1", sessionId, userId: ME, live: live([me, aliceEditor]), canWrite: true }),
			{ initialProps: "first" },
		);
		act(() => result.current.noteDraft("h"));
		await waitFor(() => expect(result.current.error).toBe("offline"));
		rerender("second");
		expect(result.current.error).toBeUndefined();
	});

	it("shares the holder's draft and caret, gathering quick keystrokes into one update", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("h", 1));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		act(() => result.current.noteDraft("he", 2));
		act(() => result.current.noteDraft("hel", 3));
		act(() => result.current.noteDraft("help", 2));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS + 10); });
		await waitFor(() => expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "session-1", 7, "help", 2));
		expect(client.publishComposerDraft.mock.calls.length).toBeLessThanOrEqual(2);
	});

	it("shares a caret move without a text change", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("h", 1));
		act(() => result.current.noteDraft("hello", 5));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS + 10); });
		act(() => result.current.noteDraft("hello", 1));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS + 10); });
		await waitFor(() => expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "session-1", 7, "hello", 1));
	});

	it("shares the draft with someone who can only watch", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, { ...ALICE, role: "viewer" }]));
		act(() => result.current.noteDraft("h", 1));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		act(() => result.current.noteDraft("hello", 5));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS + 10); });
		await waitFor(() => expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "session-1", 7, "hello", 5));
	});

	it("keeps sharing the draft while someone types without pausing", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me, aliceEditor]));
		act(() => result.current.noteDraft("x", 1));
		await waitFor(() => expect(result.current.epoch).toBe(7));
		let text = "x";
		for (let keystroke = 0; keystroke < 20; keystroke++) {
			text += "y";
			act(() => result.current.noteDraft(text, text.length));
			await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS / 3); });
		}
		// 20 keystrokes over about six publish windows, with no pause.
		expect(client.publishComposerDraft.mock.calls.length).toBeGreaterThanOrEqual(4);
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS + 10); });
		await waitFor(() => expect(client.publishComposerDraft).toHaveBeenLastCalledWith("org-1", "session-1", 7, text, text.length));
	});

	it("never shares a draft while nobody else is in the session", async () => {
		const client = fakeClient();
		const { result } = render(client, live([me]));
		act(() => result.current.noteDraft("private", 7));
		await act(async () => { vi.advanceTimersByTime(COMPOSER_DRAFT_PUBLISH_MS * 5); });
		expect(client.publishComposerDraft).not.toHaveBeenCalled();
	});

	it("shows someone else's draft, but never the person's own", () => {
		const client = fakeClient();
		const theirs = render(client, live([me, aliceEditor], { holder: ALICE, epoch: 3, draft: { text: "run the tests", cursor: 4 } }));
		expect(theirs.result.current.remoteDraft).toEqual({ holder: ALICE, text: "run the tests", cursor: 4 });
		const mine = render(client, live([me, aliceEditor], { holder: { userId: ME, name: "Me" }, epoch: 3, draft: { text: "mine", cursor: 4 } }));
		expect(mine.result.current.remoteDraft).toBeUndefined();
	});
});
