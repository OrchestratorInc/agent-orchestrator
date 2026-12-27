import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { delegateTask, spawnSession } from "./api";
import type { ServerConfig } from "./config";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

// A task's files carry their names for Orchestrator Cloud; a machine names
// each file from its type, so the daemon is sent the type and bytes only.

let bodies: unknown[];
let machines = 0;
let config: ServerConfig;

beforeEach(() => {
	bodies = [];
	config = { host: `files${++machines}.test`, httpPort: "3011", muxPort: "3011", password: "secret", hostId: "h1" };
	vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
		const path = new URL(url).pathname;
		if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
		const answer = path.endsWith("/identity") ? { hostId: "h1" } : { session: { id: "s1", projectId: "p1" } };
		return new Response(JSON.stringify(answer), { status: 200 });
	}));
});
afterEach(() => vi.unstubAllGlobals());

const attachments = [{ name: "notes.txt", mimeType: "text/plain", data: "aGVsbG8=" }];

it("sends a machine's task its files without their names", async () => {
	await delegateTask(config, { projectId: "p1", brief: "x", mode: "chat", attachments }).catch(() => undefined);
	await spawnSession(config, { prompt: "x", attachments }).catch(() => undefined);
	expect(bodies).toHaveLength(2);
	for (const body of bodies) expect((body as { attachments: unknown }).attachments).toEqual([{ mimeType: "text/plain", data: "aGVsbG8=" }]);
});
