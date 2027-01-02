import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";

const SESSION = "session-1";
const CREATED = "2026-01-01T00:00:00Z";
const page = { sessionId: SESSION, controller: { state: "ready" }, items: [{ id: "latest" }] };
let disk: Map<string, unknown>;

function request<T>(result: T) {
	const pending = { result, onsuccess: undefined as undefined | (() => void), onerror: undefined, onupgradeneeded: undefined };
	queueMicrotask(() => pending.onsuccess?.());
	return pending;
}

beforeEach(() => {
	vi.useFakeTimers();
	disk = new Map();
	const store = {
		get: (key: unknown) => request(disk.get(JSON.stringify(key))),
		getAllKeys: () => request([...disk.keys()].map((key) => JSON.parse(key) as unknown)),
		delete: (key: unknown) => request(disk.delete(JSON.stringify(key))),
		put: (entry: { build: string; sessionId: string }) => request(disk.set(JSON.stringify([entry.build, entry.sessionId]), structuredClone(entry))),
	};
	vi.stubGlobal("indexedDB", { open: () => request({ transaction: () => ({ objectStore: () => store }) }) });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function startApp(commit: string, kind: string, createdAt = CREATED) {
	vi.stubEnv("VITE_AO_GIT_COMMIT", commit);
	vi.resetModules();
	const { persistLocalChats, savedConversationQueryKey } = await import("./local-chat-cache");
	const client = new QueryClient();
	const stop = persistLocalChats(client);
	await client.fetchQuery({ queryKey: workspaceQueryKey, queryFn: () => [{ sessions: [{ id: SESSION, kind, createdAt }] }] });
	return {
		read: (queryFn: () => Promise<unknown>) => client.fetchQuery({ queryKey: ["conversation", SESSION], queryFn }),
		saved: () => client.getQueryData(savedConversationQueryKey(SESSION)),
		close: () => {
			stop();
			client.clear();
		},
	};
}

async function openAfterUpdate(kind: string, createdAt?: string) {
	const before = await startApp("build-one", kind);
	await before.read(async () => ({ pages: [page], pageParams: [undefined] }));
	await vi.advanceTimersByTimeAsync(10_000);
	before.close();

	const after = await startApp("build-two", kind, createdAt);
	after.read(() => new Promise(() => {})).catch(() => undefined);
	await vi.advanceTimersByTimeAsync(0);
	const saved = after.saved();
	after.close();
	return saved;
}

it.each(["worker", "orchestrator"])("shows the latest page of a %s chat at once after an app update", async (kind) => {
	expect(await openAfterUpdate(kind)).toEqual(page);
});

it("never shows a saved page for another session that reused its id", async () => {
	expect(await openAfterUpdate("worker", "2026-02-02T00:00:00Z")).toBeUndefined();
});
