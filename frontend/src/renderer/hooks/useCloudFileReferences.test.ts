import { cloudWorkspaceImageQueryKey } from "../components/chat/chat-image-source";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { FILE_REFERENCE_RESOLVE_UNSUPPORTED, type ChatFileReference } from "../../shared/chat-file-reference";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { cloudFileReferenceQueryKey, invalidateCloudFileReferences, resolveCloudFileReference } from "./useCloudFileReferences";

describe("Cloud chat file references", () => {
	it("resolves a chat reference through the control plane, naming a sibling repository, and stops asking once unsupported", async () => {
		const reference = { referenceFormat: "numbered-v1", id: "r1", order: 1, sessionId: "s", hostId: "local", path: "../docs/src/a.ts", side: "new", line: 2, endLine: 3, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const resolveFileReference = vi.fn().mockResolvedValue({ state: "moved", path: "src/b.ts", line: 4 });
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", { current: false });
		await expect(resolve(reference)).resolves.toEqual({ state: "moved", path: "../docs/src/b.ts", line: 4 });
		expect(resolveFileReference).toHaveBeenCalledWith("org", "s", expect.objectContaining({ path: "src/a.ts", repository: "docs", id: "r1" }), { signal: undefined });
		expect(resolveFileReference.mock.calls[0][2]).not.toHaveProperty("hostId");

		const unsupported = vi.fn().mockRejectedValue(new CloudCpError("no", { status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" }));
		const flag = { current: false };
		const old = resolveCloudFileReference({ resolveFileReference: unsupported } as unknown as CloudCpClient, "org", flag);
		await expect(old({ ...reference, path: "a.ts" })).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		await expect(old({ ...reference, path: "a.ts" })).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		expect(unsupported).toHaveBeenCalledTimes(1);
		const invalid = resolveCloudFileReference({ resolveFileReference: vi.fn().mockRejectedValue(new CloudCpError("bad", { status: 400, code: "CHAT_FILE_REFERENCE_INVALID" })) } as unknown as CloudCpClient, "org", { current: false });
		await expect(invalid(reference)).rejects.toThrow("CHAT_FILE_REFERENCE_INVALID");
	});
	it("resolves at most two of a chat's chips at once, and drops a waiting one whose chip went away", async () => {
		// Each resolution is a worker request; the control plane admits only a
		// few per session, shared with the Files review.
		const reference = { id: "r", order: 1, sessionId: "s", path: "a.ts", side: "new", line: 1, endLine: 1, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const pending: Array<() => void> = [];
		const resolveFileReference = vi.fn(() => new Promise((resolve) => pending.push(() => resolve({ state: "unchanged" }))));
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", { current: false });
		const gone = new AbortController();
		const reads = [resolve({ ...reference, id: "1" }), resolve({ ...reference, id: "2" }), resolve({ ...reference, id: "3" }, gone.signal), resolve({ ...reference, id: "4" })];
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(2));
		gone.abort();
		await expect(reads[2]).rejects.toThrow();
		pending.shift()?.();
		await expect(reads[0]).resolves.toEqual({ state: "unchanged" });
		// The aborted chip's turn went to the next one waiting.
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(3));
		expect(resolveFileReference.mock.calls.map((call) => (call as unknown as [string, string, { id: string }])[2].id)).toEqual(["1", "2", "4"]);
		pending.splice(0).forEach((finish) => finish());
		await expect(Promise.all([reads[1], reads[3]])).resolves.toHaveLength(2);
	});
	it("stops chips waiting their turn once the control plane answers that it cannot resolve them", async () => {
		const reference = { id: "r", order: 1, sessionId: "s", path: "a.ts", side: "new", line: 1, endLine: 1, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const pending: Array<() => void> = [];
		const resolveFileReference = vi.fn(() => new Promise((_resolve, reject) => pending.push(() => reject(new CloudCpError("no", { status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" })))));
		const flag = { current: false };
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", flag);
		const reads = ["1", "2", "3", "4"].map((id) => resolve({ ...reference, id }));
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(2));
		pending.splice(0).forEach((refuse) => refuse());
		for (const read of reads) await expect(read).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		// The two that waited never asked the route the first answer marked unsupported.
		expect(resolveFileReference).toHaveBeenCalledTimes(2);
		expect(flag.current).toBe(true);
	});
	it("asks a returning worker again for chips the one before it could not resolve", async () => {
		const queryClient = new QueryClient();
		const event = (type: string) => ({ type, sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-11-29T00:00:00Z" });
		const flag = { current: true };
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", event("workspace.changed"), flag);
		expect(flag.current).toBe(true);
		for (const type of ["worker.connected", "worker.ready"]) {
			flag.current = true;
			await invalidateCloudFileReferences(queryClient, "b", "o", "s", event(type), flag);
			expect(flag.current).toBe(false);
		}
	});
	it("reads chips again after the workspace changes or the session's worker comes back", async () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const event = (type: string) => ({ type, sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-11-28T00:00:00Z" });
		for (const type of ["workspace.changed", "worker.connected", "worker.ready"]) {
			await invalidateCloudFileReferences(queryClient, "b", "o", "s", event(type));
		}
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", event("chat.turn_completed"));
		// A read still running started before the event: it is replaced, not kept.
		// A changed workspace also draws its images again: one may be rewritten.
		expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
			{ queryKey: cloudWorkspaceImageQueryKey("b", "o", "s") },
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
		]);
	});});

// A first read of an image that started before the workspace changed is
// replaced, not kept: without data, an invalidation alone would keep its answer.
describe("Cloud workspace images after the workspace changes", () => {
	it("replaces a first read still running with one made after the change", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudWorkspaceImageQueryKey("b", "o", "s", "a.png");
		let reads = 0;
		const observer = new QueryObserver(queryClient, {
			queryKey: key,
			queryFn: ({ signal }) => {
				reads += 1;
				const answer = reads === 1 ? "old" : "new";
				return new Promise<string>((resolve, reject) => {
					const timer = setTimeout(() => resolve(answer), reads === 1 ? 50 : 1);
					signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
				});
			},
		});
		const unsubscribe = observer.subscribe(() => {});
		await vi.waitFor(() => expect(reads).toBe(1));
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", { type: "workspace.changed", sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-12-13T00:00:00Z" });
		await vi.waitFor(() => expect(queryClient.getQueryData(key)).toBe("new"));
		unsubscribe();
	});
});
