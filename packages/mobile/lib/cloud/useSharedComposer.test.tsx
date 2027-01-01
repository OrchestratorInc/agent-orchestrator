import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PASTED_MARK } from "../../../shared/chat/shared-draft";
import type { CloudSessionLive, CloudSessionViewer } from "./types";

const store = vi.hoisted(() => ({ hidden: null as string | null }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => store.hidden, setItem: async (_: string, value: string) => { store.hidden = value; } } }));
vi.mock("react-native", () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }));
const { DRAFT_KEEP_MS, DRAFT_PUBLISH_MS, useSharedComposer, useSharedDraft } = await import("./useSharedComposer");
const { sharedStripShows } = await import("./sharedPeople");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let draft: ReturnType<typeof useSharedDraft>;
let renderer: ReactTestRenderer;
const publishSessionDraft = vi.fn(async (_org: string, _session: string, _draft: { text: string; hidden?: boolean }) => undefined);
const client = { publishSessionDraft } as unknown as Parameters<typeof useSharedDraft>[0]["client"];
function Probe({ sessionId, active = true }: { sessionId: string; active?: boolean }) {
	draft = useSharedDraft({ client, orgId: "o", sessionId, active });
	return null;
}
async function open(sessionId: string, active = true) {
	await act(async () => { renderer = create(createElement(Probe, { sessionId, active })); });
}
async function type(...texts: string[]) {
	await act(async () => {
		for (const text of texts) draft.noteDraft(text, text.length);
		await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS);
	});
}
const shared = () => publishSessionDraft.mock.calls.map(([, , sent]) => sent.text);

beforeEach(() => { vi.useFakeTimers(); store.hidden = "0"; publishSessionDraft.mockClear(); });
afterEach(() => { act(() => renderer.unmount()); vi.useRealTimers(); });

it("shares what is typed but never what was pasted, which a phone's field does not announce", async () => {
	await open("pastes");
	await type("K", "Ke", "Key ", "Key sk-live-4f9a71");
	expect(shared()).toEqual([`Key ${PASTED_MARK}`]);
	await type("Key sk-live-4f9");
	expect(shared().at(-1)).toBe(`Key ${PASTED_MARK}`);
});

it("keeps a draft restored from an earlier visit to its writer", async () => {
	await open("restored");
	await type("sk-live-4f9a71");
	expect(shared()).toEqual([PASTED_MARK]);
});

it("keeps a short draft restored from an earlier visit to its writer", async () => {
	await open("pin");
	await act(async () => { draft.noteDraft("4821", 4, true); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
	await type("4821 ok");
	expect(shared()).toEqual([PASTED_MARK, `${PASTED_MARK} ok`]);
});

it("never shares one session's draft in the next one it is used for", async () => {
	await open("first");
	await type("f", "for the first");
	await act(async () => { draft.noteDraft("for the first one", 17); });
	await act(async () => { renderer.update(createElement(Probe, { sessionId: "second" })); });
	await type("h", "hi");
	const sent = publishSessionDraft.mock.calls.filter(([, session]) => session === "second").map(([, , { text }]) => text);
	expect(sent).toEqual(["hi"]);
	expect(draft.writing).toBe(true);
});

it("keeps text written while alone private when someone else arrives", async () => {
	await open("alone", false);
	await type("p", "pi", "pin 4821");
	await act(async () => { renderer.update(createElement(Probe, { sessionId: "alone", active: true })); });
	await type("pin 4821 ok");
	expect(shared()).toEqual([PASTED_MARK, `${PASTED_MARK} ok`]);
});

it.each([null, "1"])("shares no text unless the writer chose to show it (stored: %s)", async (stored) => {
	store.hidden = stored;
	await open(`hidden-${stored}`);
	await type("s", "se");
	expect(publishSessionDraft.mock.calls.map(([, , sent]) => [sent.text, sent.hidden])).toEqual([["…", true]]);
	await act(async () => { draft.setHidden(false); });
	expect(shared().at(-1)).toBe("se");
});

it("removes a draft whose chat closed while an update was on its way", async () => {
	let finish = () => {};
	publishSessionDraft.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(undefined); }));
	await open("closing");
	await type("o", "on");
	await type("one");
	act(() => renderer.unmount());
	await act(async () => { finish(); await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
	expect(shared()).toEqual(["on", ""]);
});

it("removes the shared draft when its chat closes", async () => {
	await open("closed");
	await type("n", "no");
	publishSessionDraft.mockRejectedValueOnce(new Error("offline"));
	act(() => renderer.unmount());
	await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
	expect(shared()).toEqual(["no", ""]);
	await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
	expect(shared()).toEqual(["no", "", ""]);
});

it("removes a deleted draft again after the server could not be reached", async () => {
	await open("removal");
	await type("n", "no");
	publishSessionDraft.mockRejectedValueOnce(new Error("offline"));
	await type("");
	await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
	expect(shared()).toEqual(["no", "", ""]);
});

let together: ReturnType<typeof useSharedComposer>;
const [me, mate, guest, watcher]: CloudSessionViewer[] = [
	{ userId: "me", name: "Me", role: "member" }, { userId: "mate", name: "Mate", role: "member" },
	{ userId: "guest", name: "Guest", role: "editor" }, { userId: "watcher", name: "Watcher", role: "viewer" },
];
const live = (viewers: CloudSessionViewer[], you = "me"): CloudSessionLive => ({
	type: "session.live", viewers, you, composer: { holder: null, epoch: 0, waitlist: [] } as unknown as CloudSessionLive["composer"], canTakeOver: false, chatSettings: {}, canConfigure: false,
	collaboration: { steer: "own", people: viewers.map(({ userId, role }) => ({ userId, color: "blue", canWrite: role !== "viewer", typing: false })), writeRequests: [{ id: "ask", status: "pending", requestedBy: { userId: "watcher", name: "Watcher" } }] } as unknown as CloudSessionLive["collaboration"],
});
const sharedClient = { publishSessionDraft, readSessionDraft: () => new Promise(() => {}) } as unknown as Parameters<typeof useSharedComposer>[0]["client"];
function Room({ sessionId, state }: { sessionId: string; state: CloudSessionLive | undefined }) {
	together = useSharedComposer({ client: sharedClient, orgId: "o", sessionId, live: state, canWrite: true, active: true, scheme: "light" });
	draft = together.draft;
	return null;
}
async function enter(sessionId: string, state: CloudSessionLive | undefined) {
	await act(async () => {
		if (rooms.has(renderer)) renderer.update(createElement(Room, { sessionId, state }));
		else rooms.add(renderer = create(createElement(Room, { sessionId, state })));
	});
}
const rooms = new WeakSet<ReactTestRenderer>();

it.each([
	["only teammates are here", live([me, mate])],
	["the reader is not seen here", live([mate, guest])],
	["the server names no reader", live([me, guest], "")],
	["the only other person has no account", live([me, { ...guest, userId: "" }])],
	["a guest is here alone", live([{ ...me, role: "editor" }])],
])("shares nothing while %s, and still shows who asks to write", async (name, state) => {
	rooms.delete(renderer);
	await enter(name, state);
	await type("s", "se");
	expect(publishSessionDraft).not.toHaveBeenCalled();
	expect(together).toMatchObject({ people: [], shared: false });
	expect(sharedStripShows({ people: together.people, collaboration: together.collaboration!, canWrite: true })).toBe(true);
});

it.each([
	["a guest who writes joins a teammate", live([me, guest])],
	["a guest who watches joins a teammate", live([me, watcher])],
	["the reader is the guest", live([{ ...me, role: "editor" }, mate])],
])("shares once %s", async (name, state) => {
	rooms.delete(renderer);
	await enter(name, state);
	await type("h", "hi");
	expect(shared()).toEqual(["hi"]);
	expect(together.shared).toBe(true);
});

it.each([["the guest left", live([me, mate]), undefined], ["the stream was reconnecting", undefined, "guest"]])("never shares what was written while %s", async (name, apart, read) => {
	rooms.delete(renderer);
	await enter(name, live([me, mate, guest]));
	await type("h", "hi");
	act(() => together.lookAt("guest"));
	expect(together.lookingAt?.userId).toBe("guest");
	await enter(name, apart);
	expect(together.lookingAt).toBeUndefined();
	await type("hi p", "hi pin 4821");
	expect(shared()).toEqual(["hi", ""]);
	await enter(name, live([me, mate, guest]));
	expect(together.lookingAt?.userId).toBe(read);
	await type("hi pin 4821 ok");
	expect(shared().slice(2)).toEqual([PASTED_MARK, `${PASTED_MARK} ok`]);
});

it("takes back an update that was on its way when the guest left, until the server has it", async () => {
	rooms.delete(renderer);
	let finish = () => {};
	publishSessionDraft.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(undefined); }));
	await enter("in flight", live([me, mate, guest]));
	await type("o", "on");
	await enter("in flight", live([me, mate]));
	publishSessionDraft.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { finish(); await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
	expect(shared()).toEqual(["on", "", ""]);
	await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
	expect(shared()).toHaveLength(3);
});

it("keeps what was written alone private after another session was on screen", async () => {
	rooms.delete(renderer);
	await enter("solo", live([me, mate]));
	await type("p", "pin 4821");
	await enter("other", live([me, guest]));
	await type("h", "hi");
	await enter("solo", live([me, mate, guest]));
	await type("pin 4821 ok");
	expect(publishSessionDraft.mock.calls.filter(([, session]) => session === "solo").map(([, , { text }]) => text)).toEqual([PASTED_MARK, `${PASTED_MARK} ok`]);
});
