import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeFolder, prepareClone } from "./localProject/api";
import { sendConversationMessage, stageConversationAttachments } from "./chat/api";
import { apiRequest, artifactSnapshotPartHashes, openSessionDevice, prepareArtifactSnapshot, restoreSession, SETUP_LIVENESS_INTERVAL_MS, SETUP_LIVENESS_MISSES, SETUP_LIVENESS_TIMEOUT_MS } from "./api";
import { LANE_LIMIT, laneKey, requestLanes } from "./requestLanes";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

// A Setup (spawn, restore, resume, an orchestrator start) runs inside its
// request for up to 32 minutes. Counted in the host's lane, a few of them took
// every slot reads may use: the board, the conversation and the menus waited in
// the queue with no deadline, and so did the identity check that gives up on a
// Setup whose machine went to sleep, so those Setups waited the full 32 minutes.
let machines = 0;
let config: { host: string; httpPort: string; muxPort: string; password: string; hostId: string };
let started: string[];
let machineAsleep: boolean;
let identityRoundTripMs: number;

beforeEach(() => {
	vi.useFakeTimers(); started = []; machineAsleep = false; identityRoundTripMs = 0;
	config = { host: `long${++machines}.test`, httpPort: "3011", muxPort: "3011", password: "secret", hostId: "h1" };
	vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
		const path = new URL(url).pathname;
		started.push(`${init?.method ?? "GET"} ${path}`);
		return new Promise<Response>((resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
			// A Setup runs on; everything else answers at once, unless the machine sleeps.
			if (/\/(restore|device\/open|clone\/prepare|initialize|attachments|artifact-snapshots|part-hashes)$/.test(path) || new Headers(init?.headers).has("X-AO-Attachment-Upload") || machineAsleep) return;
			const answer = () => resolve(new Response(path.endsWith("/identity") ? JSON.stringify({ hostId: "h1" }) : "{}", { status: 200 }));
			if (path.endsWith("/identity") && identityRoundTripMs > 0) setTimeout(answer, identityRoundTripMs);
			else answer();
		});
	}));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("keeps reads and the machine check going while Setups run", async () => {
	const setups = Array.from({ length: LANE_LIMIT }, (_, i) => restoreSession(config, `s${i}`).then(() => "done", (error: unknown) => error));
	await vi.advanceTimersByTimeAsync(0);
	// As many as leave a read and an action a connection; the rest wait their turn.
	expect(started.filter((line) => line.endsWith("/restore"))).toHaveLength(Math.max(1, LANE_LIMIT - 2));

	let board: unknown;
	void apiRequest(config, "/api/v1/sessions").then(() => { board = "answered"; });
	await vi.advanceTimersByTimeAsync(0);
	expect(board).toBe("answered");

	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_INTERVAL_MS);
	expect(started).toContain("GET /api/v1/identity");

	// The machine goes to sleep: the Setups give up after the missed checks, not 32 minutes.
	machineAsleep = true;
	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_MISSES * (SETUP_LIVENESS_INTERVAL_MS + SETUP_LIVENESS_TIMEOUT_MS));
	const ended = await Promise.all(setups);
	expect(ended.every((result) => result instanceof Error)).toBe(true);
});

it("keeps a device boot, a clone and a folder set-up out of the lane too", async () => {
	void openSessionDevice(config, "s1", { deviceId: "d1", platform: "ios" }).catch(() => undefined);
	void openSessionDevice(config, "s2", { deviceId: "d2", platform: "android" }).catch(() => undefined);
	void prepareClone(config, { remoteUrl: "https://example.test/r.git", destinationParent: "/tmp" }).catch(() => undefined);
	for (let i = 0; i < LANE_LIMIT; i++) void initializeFolder(config, `/tmp/p${i}`).catch(() => undefined);
	let board: unknown;
	void apiRequest(config, "/api/v1/sessions").then(() => { board = "answered"; });
	await vi.advanceTimersByTimeAsync(0);
	expect(board).toBe("answered");
});

// Whatever fills the lane (a burst of reads on a slow link, sends with
// attachments still uploading), the check that the Setup's machine is still
// there goes out on time.
it("sends the machine check at once when the lane is full", async () => {
	const holds = Array.from({ length: LANE_LIMIT }, () => requestLanes.hold(laneKey(`http://${config.host}:3011`)));
	void restoreSession(config, "s1").catch(() => undefined);
	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_INTERVAL_MS);
	expect(started).toContain("GET /api/v1/identity");
	holds.forEach((release) => release());
});

// A message with images uploads them in its request, for up to 11 minutes.
// Like a Setup, it is long: counted beside the queue, not holding a read's
// slot, and given up on when the machine stops answering.
it("keeps reads going while messages with images upload", async () => {
	const image = { uri: "file:///a.jpg", mimeType: "image/jpeg", base64: "AAAA" };
	for (let i = 0; i < LANE_LIMIT; i++) void sendConversationMessage(config, "s1", { text: "look", clientMessageId: `m${i}`, attachments: [image] } as never).catch(() => undefined);
	void stageConversationAttachments(config, "s1", [image] as never).catch(() => undefined);
	let board: unknown;
	void apiRequest(config, "/api/v1/sessions").then(() => { board = "answered"; });
	await vi.advanceTimersByTimeAsync(0);
	expect(board).toBe("answered");
});

// On a slow uplink a message's images fill the link, and a small identity check
// behind them answers late. Given up on after two late checks, a message whose
// images were still going up failed as unreachable.
it("keeps uploading a message with images while the machine's checks answer late", async () => {
	const image = { uri: "file:///a.jpg", mimeType: "image/jpeg", base64: "AAAA" };
	identityRoundTripMs = SETUP_LIVENESS_TIMEOUT_MS + 1_000;
	let outcome: unknown;
	void sendConversationMessage(config, "s1", { text: "look", clientMessageId: "m1", attachments: [image] } as never).then(() => { outcome = "sent"; }, (error: unknown) => { outcome = error; });
	await vi.advanceTimersByTimeAsync(3 * (SETUP_LIVENESS_INTERVAL_MS + SETUP_LIVENESS_TIMEOUT_MS));
	expect(outcome).toBeUndefined();
	expect(started.filter((line) => line.endsWith("/identity"))).toEqual([]);
});

// A message with images is the user's: it goes out at once beside running
// Setups instead of waiting for one to end.
it("sends a message with images at once while Setups fill the long-request room", async () => {
	const image = { uri: "file:///a.jpg", mimeType: "image/jpeg", base64: "AAAA" };
	for (let i = 0; i < LANE_LIMIT; i++) void restoreSession(config, `busy${i}`).catch(() => undefined);
	void sendConversationMessage(config, "s1", { text: "look", clientMessageId: "m1", attachments: [image] } as never).catch(() => undefined);
	await vi.advanceTimersByTimeAsync(0);
	expect(started).toContain("POST /api/v1/sessions/s1/conversation/messages");
});

// Every Setup on a machine asks it the same question; one check each crowded
// the connections the Setups leave, so they share one.
it("checks a machine once for all the Setups running on it", async () => {
	identityRoundTripMs = 500;
	for (let i = 0; i < 2; i++) void restoreSession(config, `shared${i}`).catch(() => undefined);
	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_INTERVAL_MS);
	expect(started.filter((line) => line.endsWith("/identity"))).toHaveLength(1);
});

// Copying and hashing a large file to publish it runs inside the request, so
// it outlasts a read's timeout; a machine that stops answering fails it in
// seconds rather than leaving Publish at 0% for minutes.
it("waits on a snapshot only while its machine answers", async () => {
	const calls = [
		prepareArtifactSnapshot(config, "s1", "big.md").then(() => "done", (error: unknown) => error),
		artifactSnapshotPartHashes(config, "s1", "snap", "", 8 << 20).then(() => "done", (error: unknown) => error),
	];
	const settled = [false, false];
	calls.forEach((call, index) => void call.then(() => { settled[index] = true; }));
	await vi.advanceTimersByTimeAsync(60_000);
	expect(settled).toEqual([false, false]);
	expect(started).toContain("GET /api/v1/identity");

	machineAsleep = true;
	await vi.advanceTimersByTimeAsync(SETUP_LIVENESS_MISSES * (SETUP_LIVENESS_INTERVAL_MS + SETUP_LIVENESS_TIMEOUT_MS));
	expect((await Promise.all(calls)).every((result) => result instanceof Error)).toBe(true);
});
