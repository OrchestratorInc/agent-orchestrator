import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudComposerAnswer, CloudSessionLive } from "./types";

const appState = vi.hoisted(() => ({ listener: undefined as undefined | ((state: string) => void) }));
vi.mock("react-native", () => ({
	AppState: { currentState: "active", addEventListener: (_event: string, listener: (state: string) => void) => { appState.listener = listener; return { remove() { appState.listener = undefined; } }; } },
}));
const { COMPOSER_DRAFT_PUBLISH_MS, COMPOSER_RENEW_MS, useComposerLease } = await import("./useComposerLease");
type Lease = ReturnType<typeof useComposerLease>;

const ME = "me";
const answer = (epoch: number, granted = true): CloudComposerAnswer => ({ composer: { holder: granted ? { userId: ME, name: "Me" } : null, epoch, waitlist: [], expiresInMs: 30_000 }, granted } as CloudComposerAnswer);
const live = (extra: Partial<CloudSessionLive["composer"]> = {}): CloudSessionLive => ({
	type: "session.live",
	viewers: [{ userId: ME, name: "Me", role: "editor" }, { userId: "ann", name: "Ann", role: "editor" }],
	composer: { holder: null, epoch: 0, waitlist: [], ...extra },
	canTakeOver: false, you: ME, chatSettings: {}, canConfigure: false,
});
function composerClient() {
	return {
		acquireComposer: vi.fn(async () => answer(5)),
		renewComposer: vi.fn(async () => answer(5)),
		releaseComposer: vi.fn(async () => answer(5, false)),
		requestComposerTurn: vi.fn(async () => answer(5, false)),
		leaveComposerQueue: vi.fn(async () => answer(5, false)),
		takeOverComposer: vi.fn(async () => answer(6)),
		publishComposerDraft: vi.fn(async () => answer(5)),
	};
}

let lease: Lease;
let renderer: ReactTestRenderer | undefined;
function Probe({ client, state, canWrite = true, sessionId = "s" }: { client: ReturnType<typeof composerClient>; state: CloudSessionLive | undefined; canWrite?: boolean; sessionId?: string }) {
	lease = useComposerLease({ client, orgId: "o", sessionId, userId: ME, live: state, canWrite });
	return null;
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("takes the lease on the first keystroke, shares the draft, renews, and lets go when the draft is cleared", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live()} />); });
	act(() => lease.noteDraft("h", 1));
	await flush();
	expect(client.acquireComposer).toHaveBeenCalledWith("o", "s");
	expect(lease.holding).toBe(true);

	act(() => lease.noteDraft("hi", 2));
	await act(async () => { await vi.advanceTimersByTimeAsync(COMPOSER_DRAFT_PUBLISH_MS); });
	expect(client.publishComposerDraft).toHaveBeenLastCalledWith("o", "s", 5, "hi", 2);

	await act(async () => { await vi.advanceTimersByTimeAsync(COMPOSER_RENEW_MS); });
	expect(client.renewComposer).toHaveBeenCalledWith("o", "s", 5, expect.any(Boolean));

	act(() => lease.noteDraft("", 0));
	await flush();
	expect(client.releaseComposer).toHaveBeenCalledWith("o", "s", 5);
	expect(lease.holding).toBe(false);
});

// Kept, the lease would show the cleared draft to whoever opens the session next.
it("lets go of a draft cleared after everyone else left", async () => {
	const client = composerClient();
	const mine = { holder: { userId: ME, name: "Me" }, epoch: 9, draft: { text: "hello", cursor: 5 } };
	act(() => { renderer = create(<Probe client={client} state={live(mine)} />); });
	act(() => lease.noteDraft("hello", 5));
	act(() => renderer!.update(<Probe client={client} state={{ ...live(mine), viewers: [{ userId: ME, name: "Me", role: "editor" }] }} />));
	expect(lease.shared).toBe(false);
	act(() => lease.noteDraft("", 0));
	await flush();
	expect(client.releaseComposer).toHaveBeenCalledWith("o", "s", 9);
});

it("asks for nothing while the reader is alone, or can't write", async () => {
	const client = composerClient();
	const alone: CloudSessionLive = { ...live(), viewers: [{ userId: ME, name: "Me", role: "editor" }] };
	act(() => { renderer = create(<Probe client={client} state={alone} />); });
	act(() => lease.noteDraft("hello", 5));
	act(() => renderer!.update(<Probe client={client} state={live()} canWrite={false} />));
	act(() => lease.noteDraft("hello again", 11));
	await flush();
	expect(client.acquireComposer).not.toHaveBeenCalled();
});

it("lets go when the app goes to the background", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live({ holder: { userId: ME, name: "Me" }, epoch: 9 })} />); });
	expect(lease.holding).toBe(true);
	act(() => appState.listener?.("background"));
	await flush();
	expect(client.releaseComposer).toHaveBeenCalledWith("o", "s", 9);
});

it("follows the live state when someone else takes the lease over", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live({ holder: { userId: ME, name: "Me" }, epoch: 9 })} />); });
	act(() => renderer!.update(<Probe client={client} state={live({ holder: { userId: "ann", name: "Ann" }, epoch: 10, draft: { text: "mine now", cursor: 8 } })} />));
	expect(lease).toMatchObject({ holding: false, locked: true, remoteDraft: { text: "mine now", cursor: 8 } });
	expect(lease.epoch).toBeUndefined();
});

// Kept, a send would present the removed grant while someone else is still here.
it("drops a grant the live state showed and then shows no one holding", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live({ holder: { userId: ME, name: "Me" }, epoch: 9 })} />); });
	expect(lease).toMatchObject({ holding: true, epoch: 9 });
	act(() => renderer!.update(<Probe client={client} state={live({ holder: null, epoch: 10 })} />));
	expect(lease.holding).toBe(false);
	expect(lease.epoch).toBeUndefined();
});

// A frame from before the lease was taken doesn't undo taking it.
it("keeps a grant just taken through a live frame older than it", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live()} />); });
	act(() => lease.noteDraft("h", 1));
	await flush();
	expect(lease).toMatchObject({ holding: true, epoch: 5 });
	act(() => renderer!.update(<Probe client={client} state={live({ holder: null, epoch: 4 })} />));
	expect(lease).toMatchObject({ holding: true, epoch: 5 });
});

it("keeps the lease through a send, whose field clears before the message is out", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live({ holder: { userId: ME, name: "Me" }, epoch: 9 })} />); });
	act(() => lease.beginSend());
	act(() => lease.noteDraft("", 0));
	await flush();
	expect(client.releaseComposer).not.toHaveBeenCalled();
	// Typing again ends the send; clearing then is letting go.
	act(() => lease.noteDraft("more", 4));
	act(() => lease.noteDraft("", 0));
	await flush();
	expect(client.releaseComposer).toHaveBeenCalledWith("o", "s", 9);
});

const teammates = (extra: Partial<CloudSessionLive["composer"]> = {}): CloudSessionLive => ({ ...live(extra), viewers: [{ userId: ME, name: "Me", role: "member" }, { userId: "ann", name: "Ann", role: "member" }] });
async function publishing() {
	for (let step = 0; step < 3; step++) await act(async () => { await vi.advanceTimersByTimeAsync(COMPOSER_DRAFT_PUBLISH_MS); });
}

it("takes no lease among teammates, and keeps what was written then from a guest who joins", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={teammates()} />); });
	act(() => lease.noteDraft("pin 4821", 8));
	await publishing();
	expect(client.acquireComposer).not.toHaveBeenCalled();
	act(() => renderer!.update(<Probe client={client} state={live()} />));
	await publishing();
	expect(lease.holding).toBe(true);
	act(() => lease.noteDraft("pin 4821 ok", 11));
	await publishing();
	expect(client.publishComposerDraft).not.toHaveBeenCalled();
	act(() => lease.noteDraft("", 0));
	act(() => lease.noteDraft("h", 1));
	await publishing();
	expect(client.publishComposerDraft).toHaveBeenLastCalledWith("o", "s", 5, "h", 1);
});

it("shares no text the field put back", async () => {
	const client = composerClient();
	act(() => { renderer = create(<Probe client={client} state={live()} />); });
	act(() => lease.noteDraft("pin 4821", 8, true));
	await publishing();
	expect(client.publishComposerDraft).not.toHaveBeenCalled();
});

// Without it the server refuses the send: the lease is still theirs there.
it("keeps the grant to send with, and lets go on leaving, once the guest has left", async () => {
	const client = composerClient();
	const mine = { holder: { userId: ME, name: "Me" }, epoch: 9 };
	act(() => { renderer = create(<Probe client={client} state={live(mine)} />); });
	act(() => renderer!.update(<Probe client={client} state={teammates(mine)} />));
	expect(lease).toMatchObject({ shared: false, holding: true, epoch: 9 });
	act(() => renderer!.unmount());
	expect(client.releaseComposer).toHaveBeenCalledWith("o", "s", 9);
});

it("stays locked while a teammate still holds the lease, without their draft", () => {
	act(() => { renderer = create(<Probe client={composerClient()} state={teammates({ holder: { userId: "ann", name: "Ann" }, epoch: 9, draft: { text: "pin", cursor: 3 } })} />); });
	expect(lease.locked).toBe(true);
	expect(lease.remoteDraft).toBeUndefined();
});

it("takes neither a draft nor a grant from one session into the next", async () => {
	const client = composerClient();
	let grant = (_: CloudComposerAnswer) => {};
	act(() => { renderer = create(<Probe client={client} state={live({ holder: { userId: ME, name: "Me" }, epoch: 9 })} />); });
	act(() => lease.noteDraft("for the first", 13));
	client.takeOverComposer.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
	act(() => lease.takeOver());
	act(() => renderer!.update(<Probe client={client} state={live()} sessionId="next" />));
	expect(client.releaseComposer.mock.calls).toEqual([["o", "s", 9]]);
	await act(async () => { grant(answer(10)); });
	await publishing();
	expect(lease.holding).toBe(false);
	expect(client.acquireComposer).not.toHaveBeenCalled();
	expect(client.publishComposerDraft).not.toHaveBeenCalled();
});
