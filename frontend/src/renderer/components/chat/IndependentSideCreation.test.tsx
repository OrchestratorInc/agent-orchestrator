import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { daemonSideChatBackend } from "./sideChatBackend";
import { useIndependentSideChats } from "./IndependentSideChats";
import type { ChatDraftExcerptReference } from "../../lib/chat-drafts";
import { cloudSideChatBackend } from "../../lib/cloud-side-chats";
import type { SideCloseRequest } from "../../../shared/side-close";
import { TooltipProvider } from "../ui/tooltip";

const { get, post, put, remove, capture, closeState } = vi.hoisted(() => ({
	get: vi.fn(), post: vi.fn(), put: vi.fn(), remove: vi.fn(), capture: vi.fn(), closeState: vi.fn(),
}));
vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: get, POST: post, PUT: put, DELETE: remove, PATCH: vi.fn() },
	apiErrorMessage: (error: unknown) => error instanceof Error ? error.message : "Request failed",
	getApiBaseUrl: () => "", subscribeApiBaseUrl: () => () => {},
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { daemon: { getStatus: async () => ({ state: "ready", pid: 1, port: 3002 }), onStatus: () => () => {} }, sideChats: {
	protocolVersion: 1, mode: "desktop", capture, getCloseState: closeState,
	requestClose: async (request: SideCloseRequest) => ({
		protocolVersion: 1, epoch: "test-daemon", revision: 1, recovery: "ready", sessionId: request.sessionId,
		sides: [{ id: request.sideId, sessionId: request.sessionId, label: request.sideId, operationId: request.requestId, version: request.expectedVersion + 2, status: "closed" }],
	}), onCloseStateChanged: () => () => {},
} } }));

const excerpt: ChatDraftExcerptReference = {
	id: "selection", conversationId: "main", messageId: "message", revision: 1, text: "selected text", role: "assistant",
};
const side = (id: string) => ({ id, sessionId: "session", mainConversationId: "main", state: "ready", label: id, hasWork: false });
let listed: ReturnType<typeof side>[];

beforeEach(() => {
	vi.resetAllMocks(); listed = [side("A"), side("B")];
	HTMLElement.prototype.scrollTo = vi.fn();
	get.mockImplementation(async (path, options) => {
		if (path.endsWith("/side-chats")) return { data: { sides: listed } };
		if (path.endsWith("/draft")) return { data: { contentJson: "" } };
		return { data: { snapshot: { side: side(options.params.path.sideId), messages: [], turns: [], activities: [] } } };
	});
	post.mockResolvedValue({ data: { side: side("created") } });
	put.mockResolvedValue({}); remove.mockResolvedValue({});
	capture.mockResolvedValue(undefined); closeState.mockImplementation(async (sessionId: string) => ({
		protocolVersion: 1, epoch: "test-daemon", revision: 0, recovery: "ready", sessionId, sides: [],
	}));
});

async function mount() {
	const hook = renderHook(({ session, enabled }) => useIndependentSideChats(session, [], [], async () => [], false, enabled),
		{ initialProps: { session: "session", enabled: true } });
	await waitFor(() => expect(hook.result.current.activeId).toBe("B"));
	return hook;
}

describe("selection creation activation", () => {
	it("activates an editable draft without waiting for the desktop recovery snapshot", async () => {
		const hook = await mount();
		post.mockResolvedValueOnce({ data: { side: { ...side("created"), state: "draft" } } });
		capture.mockImplementation(() => new Promise(() => {}));
		await act(async () => { await hook.result.current.create(undefined, true); });
		expect(hook.result.current.activeId).toBe("created");
		expect(hook.result.current.pending).toBe(false);
		expect(post).toHaveBeenCalledOnce();
	});
	it("adds the original reference without stealing a destination chosen during the request", async () => {
		const hook = await mount();
		let complete!: (value: { data: { side: ReturnType<typeof side> } }) => void;
		post.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		act(() => hook.result.current.show("A"));
		await act(async () => { complete({ data: { side: side("created") } }); await request; });
		expect(hook.result.current.activeId).toBe("A");
		expect(hook.result.current.sides.some(value => value.id === "created")).toBe(true);
		await waitFor(() => expect(put.mock.calls.some(([, options]) => options.params.path.sideId === "created" &&
			JSON.parse(options.body.contentJson).references?.[0]?.text === excerpt.text)).toBe(true));
	});

	it("honors the caller's activation guard even if the active tab did not change", async () => {
		const hook = await mount();
		await act(async () => { await hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => false }); });
		expect(hook.result.current.activeId).toBe("B");
	});
	it("does not move focus when an explicit New finishes after a tab switch", async () => {
		const hook = await mount();
		let complete!: (value: object) => void;
		post.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(undefined, true); });
		act(() => { hook.result.current.show("A"); });
		await act(async () => { complete({ data: { side: { ...side("created"), state: "draft" } } }); await request; });
		expect(hook.result.current.activeId).toBe("A");
		expect(hook.result.current.sides.some(side => side.id === "created")).toBe(true);
	});

	it("rejects same-session source replacement during creation without updating drafts or error state", async () => {
		const hook = await mount(); let release!: () => void; let valid = true;
		post.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: { side: side("created") } }); }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { isCurrent: () => valid, shouldActivate: () => true }); });
		await waitFor(() => expect(post).toHaveBeenCalledOnce());
		valid = false;
		await act(async () => { release(); await expect(request).rejects.toThrow("no longer active"); });
		expect(hook.result.current.sides.some(value => value.id === "created")).toBe(false);
		expect(put).not.toHaveBeenCalled();
		expect(hook.result.current.error).toBeUndefined();
		expect(hook.result.current.pending).toBe(false);
	});

	it("loads an inactive recovered draft before saving its reference", async () => {
		const hook = await mount();
		const oldGet = get.getMockImplementation()!;
		get.mockImplementation(async (path, options) => path.endsWith("/draft") && options.params.path.sideId === "created"
			? { data: { contentJson: JSON.stringify({ version: 1, text: "keep my question", attachments: [], references: [] }) } }
			: oldGet(path, options));
		await act(async () => { await hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => false }); });
		expect(put.mock.calls.some(([, options]) => options.params.path.sideId === "created" &&
			JSON.parse(options.body.contentJson).text === "keep my question" &&
			JSON.parse(options.body.contentJson).references[0].text === excerpt.text)).toBe(true);
	});

	it("keeps native focus outside the side composer when guarded creation finishes", async () => {
		let chat!: ReturnType<typeof useIndependentSideChats>;
		function Harness() {
			chat = useIndependentSideChats("session", [], [], async () => [], false);
			return <TooltipProvider><input aria-label="Elsewhere" />{chat.panel}</TooltipProvider>;
		}
		render(<Harness />);
		await waitFor(() => expect(chat.activeId).toBe("B"));
		let release!: () => void;
		post.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: { side: side("created") } }); }));
		let request!: Promise<{ id: string }>;
		act(() => { request = chat.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		await waitFor(() => expect(post).toHaveBeenCalledOnce());
		await act(async () => chat.show("A"));
		await waitFor(() => expect(screen.getByRole("combobox", { name: "Side chat question" })).toHaveFocus());
		const elsewhere = screen.getByRole("textbox", { name: "Elsewhere" });
		act(() => elsewhere.focus());
		await act(async () => { release(); await request; });
		expect(elsewhere).toHaveFocus();
		expect(chat.activeId).toBe("A");
	});

	it("preserves an edit batched with an inactive creation's draft read", async () => {
		const hook = await mount();
		const oldGet = get.getMockImplementation()!;
		let release!: (value: { data: { contentJson: string } }) => void;
		get.mockImplementation((path, options) => path.endsWith("/draft") && options.params.path.sideId === "created"
			? new Promise(resolve => { release = resolve; }) : oldGet(path, options));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => false }); });
		await waitFor(() => expect(release).toBeDefined());
		await act(async () => {
			hook.result.current.setQuestionDraft("B", "newer B question");
			release({ data: { contentJson: "" } }); await request;
		});
		await waitFor(() => expect(put.mock.calls.some(([, options]) => options.params.path.sideId === "B" &&
			JSON.parse(options.body.contentJson).text === "newer B question")).toBe(true));
	});

	it("does not activate after the user switches away and back while draft creation waits", async () => {
		const hook = await mount(); let release!: () => void;
		post.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: { side: side("created") } }); }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		await waitFor(() => expect(post).toHaveBeenCalledOnce());
		act(() => hook.result.current.show("A")); act(() => hook.result.current.show("B"));
		await act(async () => { release(); await request; });
		expect(hook.result.current.activeId).toBe("B");
	});

	it("preserves ordinary New side chat activation and generates a fresh key each time", async () => {
		const hook = await mount();
		const creations = new Map<string, string>();
		post.mockImplementation(async (_path, options) => {
			const key = options.body.idempotencyKey;
			if (!creations.has(key)) creations.set(key, `new-${creations.size + 1}`);
			return { data: { side: side(creations.get(key)!) } };
		});
		await act(async () => { await hook.result.current.create(excerpt, true); });
		await act(async () => { await hook.result.current.create(excerpt, true); });
		expect(creations.size).toBe(2);
		expect(post.mock.calls.map(([, options]) => options.body.forceNew)).toEqual([true, true]);
		expect(hook.result.current.activeId).toBe("new-2");
	});

	it("allows deliberate New creation after a lost Add creation reply", async () => {
		const hook = await mount();
		post.mockRejectedValueOnce(new Error("Reply lost"));
		await act(async () => { await expect(hook.result.current.create(excerpt, false, "unanswered", { shouldActivate: () => true })).rejects.toThrow("Reply lost"); });
		expect(hook.result.current.pending).toBe(false);
		await act(async () => { await hook.result.current.create(excerpt, true); });
		expect(post.mock.calls[1][1].body).toMatchObject({ forceNew: true });
		expect(post.mock.calls[1][1].body.idempotencyKey).not.toBe("unanswered");
		expect(hook.result.current.activeId).toBe("created");
	});

	it.each(["replace", "disable", "replace-back"])("rejects a completion after %s during draft creation", async (change) => {
		const hook = await mount(); let release!: () => void;
		post.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: { side: side("created") } }); }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		await waitFor(() => expect(post).toHaveBeenCalledOnce());
		hook.rerender({ session: "other", enabled: change !== "disable" });
		if (change === "replace-back") hook.rerender({ session: "session", enabled: true });
		await act(async () => { release(); await expect(request).rejects.toThrow("no longer active"); });
		expect(hook.result.current.sides.some(value => value.id === "created")).toBe(false);
		expect(hook.result.current.error).toBeUndefined();
		expect(hook.result.current.pending).toBe(false);
	});

	it("does not resurrect a side closed while draft creation waits", async () => {
		const hook = await mount(); let release!: () => void;
		post.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: { side: side("created") } }); }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		await waitFor(() => expect(post).toHaveBeenCalledOnce());
		await act(async () => { await hook.result.current.close("created"); });
		await act(async () => { release(); await expect(request).rejects.toThrow("no longer active"); });
		expect(hook.result.current.sides.some(value => value.id === "created")).toBe(false);
		expect(hook.result.current.pending).toBe(false);
	});

	it("ignores late failures from a replaced session", async () => {
		const hook = await mount(); let fail!: (error: Error) => void;
		post.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
		let request!: Promise<{ id: string }>;
		act(() => { request = hook.result.current.create(excerpt, false, "creation", { shouldActivate: () => true }); });
		hook.rerender({ session: "other", enabled: true });
		await act(async () => { fail(new Error("old failure")); await expect(request).rejects.toThrow("old failure"); });
		expect(hook.result.current.error).toBeUndefined();
	});
});

describe("side list polling", () => {
	it.each(["local", "remote"])("polls an empty %s list every 30 seconds without re-rendering", async (host) => {
		listed = [];
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			let renders = 0;
			const backend = host === "remote" ? { ...daemonSideChatBackend, quietListPollMs: 15_000 } : daemonSideChatBackend;
			const hook = renderHook(() => { renders++; return useIndependentSideChats("session", [], [], async () => [], false, true, undefined, undefined, true, undefined, backend); });
			await waitFor(() => expect(hook.result.current.loaded).toBe(true));
			await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
			const listCalls = () => get.mock.calls.filter(([path]) => String(path).endsWith("/side-chats")).length;
			const before = { renders, calls: listCalls() };
			await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
			expect(listCalls()).toBe(before.calls);
			await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
			expect(listCalls()).toBe(before.calls + 1);
			expect(renders).toBe(before.renders);
		} finally {
			vi.useRealTimers();
		}
	});
});

it("reads the side chat list every 2 seconds only while one is on screen or working, or a read failed", async () => {
	vi.useFakeTimers();
	try {
		const row = (hasWork: boolean) => ({ id: "side", sessionId: "session", label: "Side", manualLabel: false, state: "ready", contextMode: "fresh", hasWork, createdAt: "2026-12-23T00:00:00Z", updatedAt: "2026-12-23T00:00:00Z" });
		let answer = async () => ({ sideChats: [row(false)] });
		const listSideChats = vi.fn(() => answer());
		const client = new Proxy({ listSideChats }, { get: (target, key) => Reflect.get(target, key) ?? (async () => ({ events: [], hasMore: false, nextAfter: 0 })) });
		const backend = cloudSideChatBackend({ client: client as never, orgId: "org", toMessage: () => ({ text: "" }) });
		const stage = async () => [];
		const hook = renderHook(({ shown }) => useIndependentSideChats("session", [], [], stage, false, true, undefined, undefined, true, undefined, backend, undefined, undefined, shown),
			{ initialProps: { shown: false } });
		const readsIn = async (milliseconds: number) => {
			listSideChats.mockClear();
			await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
			return listSideChats.mock.calls.length;
		};
		await readsIn(1_000);
		// The idle side is selected by itself; nobody opened it.
		expect(hook.result.current.activeId).toBe("side");
		expect(await readsIn(60_000)).toBeLessThanOrEqual(2);

		hook.rerender({ shown: true });
		expect(await readsIn(20_000)).toBe(10);
		hook.rerender({ shown: false });
		expect(await readsIn(20_000)).toBe(0);

		answer = async () => { throw new Error("offline"); };
		await readsIn(12_000);
		expect(await readsIn(10_000)).toBe(5);
		answer = async () => ({ sideChats: [row(true)] });
		await readsIn(2_000);
		expect(await readsIn(20_000)).toBe(10);
		hook.unmount();
	} finally {
		vi.useRealTimers();
	}
});
