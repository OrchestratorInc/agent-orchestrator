import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PASTED_MARK } from "../../../shared/chat/shared-draft";

const store = vi.hoisted(() => ({ hidden: null as string | null }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => store.hidden, setItem: async (_: string, value: string) => { store.hidden = value; } } }));
const { DRAFT_KEEP_MS, DRAFT_PUBLISH_MS, useSharedDraft } = await import("./useSharedComposer");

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
