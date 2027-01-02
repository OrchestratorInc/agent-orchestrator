import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../config";

// The verified connection drops on every app switch and endpoint race. The
// conversation on screen must not: keyed on the connection, it emptied to the
// "Loading conversation…" state and refilled on each resume.
const fixture = vi.hoisted(() => ({ request: vi.fn(), stored: new Map<string, string>() }));
vi.mock("../api", () => ({ apiRequest: fixture.request, ApiError: class extends Error {}, ATTACHMENT_REQUEST_TIMEOUT_MS: 1 }));
vi.mock("../config", () => ({ machineIdentity: (cfg: { hostId?: string }) => `host.${cfg.hostId}`, authHeaders: () => ({}), httpBase: () => "http://qa-host" }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => fixture.stored.get(key) ?? null,
	setItem: async (key: string, value: string) => { fixture.stored.set(key, value); },
	removeItem: async (key: string) => { fixture.stored.delete(key); },
} }));
vi.mock("./conversationEvents", () => ({ subscribeConversationEvents: () => () => {} }));
vi.mock("./conversationPoll", () => ({ conversationPollIntervalFor: () => null }));
// Saving the transcript for after a restart is not under test here.
vi.mock("./savedConversations", () => ({ conversationSaver: { schedule: () => {}, flush: async () => {} }, loadSavedConversation: async () => null }));
import { RECONNECTING_ACTION_COPY } from "../connectionError";
import { setConnectionWaitSink } from "../telemetry/connectionWaits";
import { useMobileConversation, type MobileConversation } from "./useConversation";

const lan = { hostId: "a", host: "192.168.1.20" } as ServerConfig;
const tunnel = { hostId: "a", host: "a.trycloudflare.com" } as ServerConfig;
const other = { hostId: "b", host: "192.168.1.20" } as ServerConfig;
let renderer: ReactTestRenderer | undefined;
const seen: Array<{ snapshot: boolean; loading: boolean }> = [];
let conversation!: MobileConversation;
function Harness({ cfg, machine, id = "resume", waitForConnection }: { cfg: ServerConfig | null; machine: string; id?: string; waitForConnection?: () => Promise<ServerConfig> }) {
	conversation = useMobileConversation(cfg, machine, id, waitForConnection ? { waitForConnection } : undefined);
	seen.push({ snapshot: Boolean(conversation.snapshot), loading: conversation.loading });
	return null;
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
const reservedSends = () => [...fixture.stored.keys()].filter((key) => key.startsWith("ao.chat.pending."));
const posted = (suffix: string) => fixture.request.mock.calls
	.filter(([, path, init]) => String(path).endsWith(suffix) && (init as RequestInit | undefined)?.method === "POST")
	.map(([cfg, , init]) => ({ host: (cfg as ServerConfig).host, body: ((init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined) as { text: string } }));
const conversationRequests = () => fixture.request.mock.calls.filter(([, path]) => /\/conversation(\?|$)/.test(String(path)));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	seen.length = 0;
	fixture.stored.clear();
	fixture.request.mockReset().mockImplementation(async (cfg: ServerConfig) => ({
		json: async () => ({ controller: "ready", capabilities: [], messages: [], conversationId: `c-${cfg.hostId}` }),
	}));
});
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.unstubAllGlobals(); setConnectionWaitSink(null); });

it("keeps the transcript while the connection is gone, and refreshes when it returns", async () => {
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" />); });
	expect(conversation.snapshot).toBeDefined();
	const shown = seen.length;

	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" />)); // backgrounded / racing
	await act(async () => renderer!.update(<Harness cfg={tunnel} machine="host.a" />)); // back, on another endpoint

	expect(seen.slice(shown).every((frame) => frame.snapshot && !frame.loading)).toBe(true);
	expect(conversationRequests().map(([cfg]) => (cfg as ServerConfig).host)).toEqual(["192.168.1.20", "a.trycloudflare.com"]);
});

it("never shows one machine's conversation for another, or asks it through the wrong connection", async () => {
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="switch" />); });
	fixture.request.mockClear();
	// Mid-switch: the store names machine b while the connection is still a's.
	await act(async () => renderer!.update(<Harness cfg={lan} machine="host.b" id="switch" />));
	expect(conversation.snapshot).toBeUndefined();
	expect(conversationRequests()).toEqual([]);
	await act(async () => renderer!.update(<Harness cfg={other} machine="host.b" id="switch" />));
	expect(conversationRequests().map(([cfg]) => (cfg as ServerConfig).hostId)).toEqual(["b"]);
});

// The screen stays up while the connection is re-established, so the composer
// and controls can be used in that window. They used to be refused with "Still
// reconnecting… try again", and a second tap a moment later worked. An action
// now waits for the machine's connection, shown as waiting, and goes once the
// connection is back.
it("waits for the connection while reconnecting, then sends", async () => {
	const connection = deferred<ServerConfig>();
	const waitForConnection = vi.fn(() => connection.promise);
	const waits = vi.fn();
	setConnectionWaitSink(waits);
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="gap" waitForConnection={waitForConnection} />); });
	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="gap" waitForConnection={waitForConnection} />));

	let sent: Promise<string> | undefined;
	let steered: Promise<string> | undefined;
	let interrupted: Promise<void> | undefined;
	await act(async () => {
		sent = conversation.send("Written while away");
		steered = conversation.steer("Steer while away");
		interrupted = conversation.interrupt();
	});
	expect(conversation.pendingSends.map((item) => [item.draftText, item.state])).toEqual([
		["Written while away", "waiting"],
		["Steer while away", "waiting"],
	]);
	// Nothing is reserved or posted until there is somewhere to send it.
	expect(reservedSends()).toEqual([]);
	expect(posted("/messages")).toEqual([]);

	await act(async () => {
		renderer!.update(<Harness cfg={tunnel} machine="host.a" id="gap" waitForConnection={waitForConnection} />);
		connection.resolve(tunnel);
		await Promise.all([sent, steered, interrupted]);
	});
	expect(posted("/messages")).toEqual([{ host: "a.trycloudflare.com", body: expect.objectContaining({ text: "Written while away" }) }]);
	expect(posted("/steer")).toEqual([{ host: "a.trycloudflare.com", body: expect.objectContaining({ text: "Steer while away" }) }]);
	expect(posted("/interrupt")).toHaveLength(1);
	expect(conversation.pendingSends).toEqual([]);
	// Each action that waited is counted once, by kind; one sent over a
	// verified connection (the refresh after delivery) is not a wait.
	expect(waits.mock.calls.map(([event, props]) => [event, props.action, props.outcome])).toEqual([
		["mobile.connection_waits.finished", "send", "connected"],
		["mobile.connection_waits.finished", "steer", "connected"],
		["mobile.connection_waits.finished", "other", "connected"],
	]);
});

it.each(["send", "steer"] as const)("restores both actions after reconnect until each is acknowledged (%s first)", async (first) => {
	const sendRoute = deferred<ServerConfig>();
	const steerRoute = deferred<ServerConfig>();
	const waitForConnection = vi.fn().mockReturnValueOnce(sendRoute.promise).mockReturnValueOnce(steerRoute.promise);
	await act(async () => { renderer = create(<Harness cfg={null} machine="host.a" waitForConnection={waitForConnection} />); });
	let sent!: Promise<string>;
	let steered!: Promise<string>;
	await act(async () => {
		sent = conversation.send("Message");
		steered = conversation.steer("Guidance");
	});
	const deliveries = { send: sent, steer: steered };
	const routes = { send: sendRoute, steer: steerRoute };
	const second = first === "send" ? "steer" : "send";
	for (const kind of [first, second] as const) {
		await act(async () => { routes[kind].resolve(tunnel); await deliveries[kind]; });
	}
	const originalKey = "ao.chat.pending." + encodeURIComponent(JSON.stringify(["host.a", "resume"]));
	expect(JSON.parse(fixture.stored.get(originalKey)!)).toMatchObject({ id: await deliveries[first], kind: first });
	const reopen = async () => {
		await act(async () => renderer!.unmount());
		await act(async () => { renderer = create(<Harness cfg={tunnel} machine="host.a" />); });
		return conversation.pendingSends.map((item) => item.id);
	};
	expect(await reopen()).toEqual([await deliveries[first], await deliveries[second]]);
	await act(async () => { await conversation.acknowledgeSend(await deliveries[first]); });
	expect(await reopen()).toEqual([await deliveries[second]]);
	await act(async () => { await conversation.acknowledgeSend(await deliveries[second]); });
	expect(await reopen()).toEqual([]);
	expect(posted("/messages")).toHaveLength(1);
	expect(posted("/steer")).toHaveLength(1);
});

it("keeps a second retry from replacing a delivered message before draft cleanup", async () => {
	const key = "ao.chat.pending." + encodeURIComponent(JSON.stringify(["host.a", "resume"]));
	const message = { id: "one", draftText: "Message", text: "Message", hasAttachments: false };
	fixture.stored.set(key, JSON.stringify(message));
	fixture.stored.set(key + ".concurrent", JSON.stringify({ ...message, id: "two", kind: "steer" }));
	await act(async () => { renderer = create(<Harness cfg={tunnel} machine="host.a" />); });
	const retry = conversation.retrySend;
	await act(async () => { await retry("one"); });
	await act(async () => { await expect(retry("two")).rejects.toThrow("draft"); });
	expect(conversation.completedRetry?.id).toBe("one");
	expect(posted("/steer")).toHaveLength(0);
	await act(async () => { await conversation.acknowledgeSend("one"); });
	await act(async () => { await conversation.retrySend("two"); });
	expect(conversation.completedRetry?.id).toBe("two");
	expect(posted("/steer")).toHaveLength(1);
});

// A machine whose check settles without an answer fails the waiting send, and
// leaves nothing reserved: the composer puts the text back, and a reserved
// record would block the next send with "Resolve the previous message".
it("fails a waiting send when the machine can't be reached, reserving nothing", async () => {
	const waitForConnection = vi.fn(async () => { throw new Error("Can't reach A."); });
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="down" waitForConnection={waitForConnection} />); });
	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="down" waitForConnection={waitForConnection} />));

	await act(async () => { await expect(conversation.send("Written while away")).rejects.toThrow("Can't reach A."); });
	expect(reservedSends()).toEqual([]);
	expect(conversation.pendingSends).toEqual([]);
	expect(posted("/messages")).toEqual([]);
});

// Resending a failed message reuses its reserved id. A wait that fails must
// leave that message as it was, failed with its Retry and Discard, not take it
// away while its reserved record stays and blocks the next send.
it("keeps a failed, reserved send resolvable when its resend's wait fails", async () => {
	const waitForConnection = vi.fn(async (): Promise<ServerConfig> => { throw new Error("Can't reach A."); });
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="resend" waitForConnection={waitForConnection} />); });
	const deliver = fixture.request.getMockImplementation()!;
	fixture.request.mockImplementation(async (cfg: ServerConfig, path: string, init?: RequestInit) => {
		if (String(path).endsWith("/messages") && init?.method === "POST") throw new Error("The machine went away");
		return deliver(cfg, path, init);
	});
	await act(async () => { await conversation.send("Lost on the way").catch(() => {}); });
	expect(conversation.pendingSends.map((item) => [item.draftText, item.state])).toEqual([["Lost on the way", "failed"]]);
	const failedId = conversation.pendingSends[0].id;
	expect(reservedSends()).toHaveLength(1);

	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="resend" waitForConnection={waitForConnection} />));
	await act(async () => { await expect(conversation.send("Lost on the way", undefined, undefined, undefined, undefined, failedId)).rejects.toThrow("Can't reach A."); });
	expect(conversation.pendingSends.map((item) => [item.id, item.state])).toEqual([[failedId, "failed"]]);
	expect(reservedSends()).toHaveLength(1);
});

it("still refuses at once where nothing can wait for a connection", async () => {
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="nowait" />); });
	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="nowait" />));
	await expect(conversation.send("Written while away")).rejects.toThrow(RECONNECTING_ACTION_COPY);
	expect(reservedSends()).toEqual([]);
});

// A failed send's record, as the phone keeps it for a Retry after a relaunch.
function seedFailedSend(machine: string, conversation: string, record: Record<string, unknown>) {
	fixture.stored.set(`ao.chat.pending.${encodeURIComponent(JSON.stringify([machine, conversation]))}`, JSON.stringify(record));
}

// Resending a failed message to a different agent reuses its id, waits for the
// connection, and is then refused by the reservation. The failed message must
// come back with its Retry and Discard, not stay "waiting" with nothing to
// resolve while its record still blocks the next send.
it("puts a failed send back when its resend is refused after the wait", async () => {
	seedFailedSend("host.a", "refused", { id: "failed-1", draftText: "Try again", text: "Try again", hasAttachments: false, kind: "send", providerSwitch: { targetHarness: "codex" } });
	const connection = deferred<ServerConfig>();
	await act(async () => { renderer = create(<Harness cfg={null} machine="host.a" id="refused" waitForConnection={() => connection.promise} />); });
	expect(conversation.pendingSends.map((item) => [item.id, item.state])).toEqual([["failed-1", "failed"]]);

	let refused: Promise<string> | undefined;
	await act(async () => { refused = conversation.send("Try again", undefined, undefined, undefined, { targetHarness: "gemini" }, "failed-1"); refused.catch(() => {}); });
	expect(conversation.pendingSends.map((item) => [item.id, item.state])).toEqual([["failed-1", "waiting"]]);
	await act(async () => { connection.resolve(tunnel); await expect(refused).rejects.toThrow("different agent or model"); });
	expect(conversation.pendingSends.map((item) => [item.id, item.state])).toEqual([["failed-1", "failed"]]);
	expect(reservedSends()).toHaveLength(1);
	expect(posted("/messages")).toEqual([]);
});

// The chat screen stays mounted when it moves to another conversation. A send
// still waiting for the connection belongs to the one it started in: it must
// not show, restore or deliver anything in the next one.
describe("a send waiting while the screen moves to another conversation", () => {
	it("never brings the first conversation's failed send into the next one", async () => {
		seedFailedSend("host.a", "first", { id: "failed-1", draftText: "Try again", text: "Try again", hasAttachments: false, kind: "send" });
		const connection = deferred<ServerConfig>();
		let reject!: (error: Error) => void;
		const failing = new Promise<ServerConfig>((_resolve, rejectWith) => { reject = rejectWith; });
		await act(async () => { renderer = create(<Harness cfg={null} machine="host.a" id="first" waitForConnection={() => failing} />); });
		let resend: Promise<string> | undefined;
		await act(async () => { resend = conversation.send("Try again", undefined, undefined, undefined, undefined, "failed-1"); resend.catch(() => {}); });

		await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="second" waitForConnection={() => connection.promise} />));
		expect(conversation.pendingSends).toEqual([]);
		await act(async () => { reject(new Error("Can't reach A.")); await resend!.catch(() => {}); });
		expect(conversation.pendingSends).toEqual([]);
	});

	it("does not deliver the first conversation's send once the connection comes back", async () => {
		const connection = deferred<ServerConfig>();
		await act(async () => { renderer = create(<Harness cfg={null} machine="host.a" id="first" waitForConnection={() => connection.promise} />); });
		let sent: Promise<string> | undefined;
		await act(async () => { sent = conversation.send("Meant for the first chat"); sent.catch(() => {}); });

		await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="second" waitForConnection={() => connection.promise} />));
		await act(async () => { connection.resolve(tunnel); await sent!.catch(() => {}); });
		await expect(sent).rejects.toThrow();
		expect(posted("/messages")).toEqual([]);
		expect(reservedSends()).toEqual([]);
		expect(conversation.pendingSends).toEqual([]);
	});
});

// Same screen, next conversation: an option changed in the first one answers
// after the screen has moved on. Its options are the first conversation's, so
// they must not show in the second, even with the same agent on both.
it("never shows one conversation's changed options in the next one", async () => {
	const answer = deferred<{ json: () => Promise<unknown> }>();
	const deliver = fixture.request.getMockImplementation()!;
	fixture.request.mockImplementation(async (cfg: ServerConfig, path: string, init?: RequestInit) => {
		if (String(path).includes("/config-options/") && init?.method === "PATCH") return answer.promise;
		return deliver(cfg, path, init);
	});
	await act(async () => { renderer = create(<Harness cfg={lan} machine="host.a" id="first" />); });
	let changed: Promise<unknown> | undefined;
	await act(async () => { changed = conversation.setConfigOption("fast", { enabled: true }); changed.catch(() => {}); });

	await act(async () => renderer!.update(<Harness cfg={lan} machine="host.a" id="second" />));
	expect(conversation.configOptions).toEqual([]);
	await act(async () => {
		answer.resolve({ json: async () => ({ options: [{ id: "fast", name: "Fast", type: "boolean", currentBoolean: true, choices: [] }] }) });
		await changed;
	});
	expect(conversation.configOptions).toEqual([]);
});

// An action waiting for the connection in one conversation that fails after
// the screen has moved to the next one: its error and busy state are the
// first conversation's, so the next one must not show them.
it("never shows one conversation's failed action in the next one", async () => {
	let reject!: (error: Error) => void;
	const connection = new Promise<ServerConfig>((_resolve, rejectWith) => { reject = rejectWith; });
	await act(async () => { renderer = create(<Harness cfg={null} machine="host.a" id="first" waitForConnection={() => connection} />); });
	let interrupted: Promise<void> | undefined;
	await act(async () => { interrupted = conversation.interrupt(); interrupted.catch(() => {}); });
	expect(conversation.pendingActions).toEqual(["interrupt"]);

	await act(async () => renderer!.update(<Harness cfg={null} machine="host.a" id="second" waitForConnection={() => connection} />));
	expect(conversation.pendingActions).toEqual([]);
	await act(async () => { reject(new Error("Couldn't reach A.")); await interrupted!.catch(() => {}); });
	expect(conversation.actionError).toBeUndefined();
	expect(conversation.actionErrors).toEqual({});
	expect(conversation.pendingActions).toEqual([]);
});
