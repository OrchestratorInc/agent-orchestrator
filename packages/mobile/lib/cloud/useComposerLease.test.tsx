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
function Probe({ client, state, canWrite = true }: { client: ReturnType<typeof composerClient>; state: CloudSessionLive | undefined; canWrite?: boolean }) {
	lease = useComposerLease({ client, orgId: "o", sessionId: "s", userId: ME, live: state, canWrite });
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
