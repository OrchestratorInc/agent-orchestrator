// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import type { apiClient } from "../../lib/api-client";
import { createRemoteSideChatDrafts, readSideChatDraft, saveSideChatDraft } from "./sideChatDraftWriter";
const { put, get } = vi.hoisted(() => ({ put: vi.fn(), get: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: { PUT: put, GET: get }, apiErrorCode: (error: { code?: string }) => error?.code }));
beforeEach(() => {
	vi.clearAllMocks();
	get.mockResolvedValue({ data: { contentJson: "receipt" } });
	put.mockResolvedValue({});
});
it("orders an old autosave, send receipt and remount read", async () => {
	let finish!: (value: object) => void;
	put.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const old = saveSideChatDraft("session", "side", "old draft");
	await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
	const receipt = saveSideChatDraft("session", "side", "receipt");
	const remount = readSideChatDraft("session", "side");
	await Promise.resolve();
	expect(put).toHaveBeenCalledTimes(1);
	expect(get).not.toHaveBeenCalled();
	finish({});
	await Promise.all([old, receipt, remount]);
	expect(put.mock.calls.map(([, options]) => options.body.contentJson)).toEqual(["old draft", "receipt"]);
	expect(get.mock.invocationCallOrder[0]).toBeGreaterThan(put.mock.invocationCallOrder[1]);
});
it("continues after a failed write and keeps different sides independent", async () => {
	let fail!: (error: Error) => void;
	put.mockImplementationOnce(
		() =>
			new Promise((_, reject) => {
				fail = reject;
			}),
	);
	const old = saveSideChatDraft("session", "blocked", "old");
	const rejected = expect(old).rejects.toThrow("lost");
	await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
	const receipt = saveSideChatDraft("session", "blocked", "receipt");
	await saveSideChatDraft("session", "other", "independent");
	expect(put.mock.calls[1][1].body.contentJson).toBe("independent");
	fail(new Error("lost"));
	await rejected;
	await receipt;
	expect(put.mock.calls[2][1].body.contentJson).toBe("receipt");
});

it("skips an autosave queued before its side started closing", async () => {
	let finish!: (value: object) => void;
	put.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
	const first = saveSideChatDraft("session", "closing", "first");
	await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
	let open = true;
	const queued = saveSideChatDraft("session", "closing", "queued", () => open);
	open = false; finish({});
	await Promise.all([first, queued]);
	expect(put).toHaveBeenCalledOnce();
});

it("keeps a draft while the other machine is away, and refuses a send receipt that did not reach it", async () => {
	const drafts = createRemoteSideChatDrafts("host", () => ({ PUT: put, GET: get }) as unknown as typeof apiClient);
	const away = { error: { code: "UPSTREAM_UNAVAILABLE" }, response: { status: 502 } };
	put.mockResolvedValue(away);
	expect((await drafts.save("session", "side", "typed while away")).error).toBeUndefined();
	expect((await drafts.save("session", "side", "receipt", undefined, true)).error).toEqual(away.error);
	expect((await drafts.read("session", "side")).data?.contentJson).toBe("typed while away");
	put.mockClear();
	put.mockResolvedValue({ response: { status: 204 } });
	drafts.sync("session");
	await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
	expect(put.mock.calls[0][1].body.contentJson).toBe("typed while away");
	drafts.sync("session");
	await drafts.read("session", "side");
	expect(put).toHaveBeenCalledTimes(1);
});

it.each([401, 403, 409, 500])("keeps the newest draft when the other machine answers %i, until it is saved", async (status) => {
	const drafts = createRemoteSideChatDrafts(`host-${status}`, () => ({ PUT: put, GET: get }) as unknown as typeof apiClient);
	put.mockRejectedValueOnce(new Error("offline"));
	await drafts.save("session", "side", "older");
	const refused = { error: { code: "REFUSED" }, response: { status } };
	put.mockResolvedValue(refused);
	expect((await drafts.save("session", "side", "newest")).error).toEqual(refused.error);
	expect((await drafts.read("session", "side")).data?.contentJson).toBe("newest");
	expect(get).not.toHaveBeenCalled();
	put.mockClear();
	put.mockResolvedValue({ response: { status: 204 } });
	await drafts.read("session", "side");
	expect(put.mock.calls[0][1].body.contentJson).toBe("newest");
	expect(get).toHaveBeenCalledOnce();
});
