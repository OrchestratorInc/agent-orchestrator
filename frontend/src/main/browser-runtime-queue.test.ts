// @vitest-environment node
import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectBrowserRuntime, type BrowserRuntimeLinkHandle } from "./browser-runtime-link";

let link: BrowserRuntimeLinkHandle;
afterEach(() => {
	link?.dispose();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function deferred() {
	let release!: () => void;
	const promise = new Promise<void>(resolve => { release = resolve; });
	return { promise, release };
}

function setup(execute: Parameters<typeof connectBrowserRuntime>[1]["execute"], rejectLogs = false) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const frames: Array<Record<string, unknown>> = [];
	const logs: string[] = [];
	const socket = Object.assign(new EventEmitter(), {
		destroyed: false,
		destroy() { this.destroyed = true; },
		write(data: string, done?: () => void) {
			frames.push(JSON.parse(data));
			done?.();
			return true;
		},
	});
	vi.spyOn(net, "connect").mockReturnValue(socket as unknown as net.Socket);
	link = connectBrowserRuntime("mock", { execute, log: line => {
		if (rejectLogs && line.includes("run-timing")) throw new Error("closed log");
		logs.push(line);
	} });
	socket.emit("connect");
	const send = (message: unknown) => socket.emit("data", Buffer.from(JSON.stringify(message) + "\n"));
	send({ type: "hello-ok" });
	return {
		send, frames, logs,
		run: (requestId: string, timeoutMs?: number, sessionId = "s", action = "run") =>
			send({ type: "command", requestId, sessionId, action, args: { timeoutMs, code: "PRIVATE-CODE" } }),
		results: (id: string) => frames.filter(f => f.type === "result" && f.requestId === id),
		timings: () => logs.filter(s => s.startsWith("browser-runtime-link: run-timing "))
			.map(s => JSON.parse(s.slice(s.indexOf("{")))),
	};
}
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("desktop command admission", () => {
	it.each([1_000, 12_000, 15_000, 21_000, 120_000, undefined])("bounds only the queue for timeout %s and never runs an expired write", async timeout => {
		const gate = deferred();
		const ran: string[] = [];
		const h = setup(async command => {
			ran.push(command.requestId);
			if (command.requestId === "first") await gate.promise;
			return { ok: true };
		});
		h.run("first", 1000);
		await tick();
		h.run("write", timeout);
		h.run("other", 100, "other-session");
		h.send({ type: "ping" });
		const limit = timeout ?? 120_000;
		await tick(limit - 1);
		expect(h.results("write")).toEqual([]);
		expect(h.results("other")).toHaveLength(1);
		expect(h.frames).toContainEqual({ type: "pong" });
		await tick(1);
		expect(h.results("write")).toMatchObject([{ ok: false, error: {
			code: "AGENT_BROWSER_TIMEOUT", message: expect.stringContaining("did not start"),
		} }]);
		expect(h.results("first")).toEqual([]);
		await tick(50_000);
		gate.release();
		h.run("next");
		await tick();
		expect(ran).toEqual(["first", "other", "next"]);
		expect(h.results("write")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("admits a 21s follower once after a 16.508s wait without reducing its execution timeout", async () => {
		const gate = deferred();
		const writes: unknown[] = [];
		const h = setup(async c => {
			if (c.requestId === "first") await gate.promise;
			else writes.push(c.args?.timeoutMs);
			return { ok: true };
		});
		h.run("first");
		await tick();
		h.run("write", 21_000);
		await tick(16_508);
		expect(writes).toEqual([]);
		expect(h.results("write")).toEqual([]);
		gate.release();
		await tick(21_000);
		expect(writes).toEqual([21_000]);
		expect(h.results("write")).toMatchObject([{ ok: true }]);
		expect(h.timings()[1]).toMatchObject({ queueMs: 16_508, queueLimitMs: 21_000 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels a waiting command immediately without letting a successor pass the running command", async () => {
		const gate = deferred();
		const ran: string[] = [];
		const h = setup(async c => {
			ran.push(c.requestId);
			if (c.requestId === "a") await gate.promise;
		});
		h.run("a");
		h.run("b", 100);
		h.run("c", 1000);
		await tick(10);
		h.send({ type: "cancel", requestId: "b" });
		await tick();
		expect(h.results("b")).toMatchObject([{ error: { code: "BROWSER_COMMAND_CANCELED" } }]);
		await tick(100);
		expect(ran).toEqual(["a"]);
		gate.release();
		await tick();
		expect(ran).toEqual(["a", "c"]);
		expect(h.results("b")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("checks monotonic expiry at dequeue even if the timer has not fired", async () => {
		const gate = deferred();
		const execute = vi.fn(async () => gate.promise);
		const h = setup(execute);
		h.run("a");
		h.run("b", 100);
		await tick();
		const now = vi.spyOn(performance, "now").mockReturnValue(101);
		gate.release();
		await tick();
		now.mockRestore();
		expect(execute).toHaveBeenCalledTimes(1);
		expect(h.results("b")).toMatchObject([{ error: { code: "AGENT_BROWSER_TIMEOUT" } }]);
	});

	it("cancels pending work on teardown and holds the session until active cleanup settles", async () => {
		const gate = deferred();
		const ran: string[] = [];
		let active!: AbortSignal;
		const h = setup(async (c, signal) => {
			ran.push(c.requestId);
			if (c.requestId === "active") { active = signal; await gate.promise; }
		});
		h.run("active");
		await tick();
		h.run("queued");
		h.run("destroy", undefined, "s", "__destroy-session");
		h.run("during-destroy");
		await tick();
		expect(active.aborted).toBe(true);
		expect(h.results("queued")).toMatchObject([{ ok: false }]);
		expect(h.results("during-destroy")).toMatchObject([{ ok: false }]);
		expect(ran).toEqual(["active"]);
		gate.release();
		await tick();
		expect(ran).toEqual(["active", "destroy"]);
		expect(h.results("active")).toHaveLength(1);
		expect(h.results("destroy")).toMatchObject([{ ok: true }]);
	});

	it("drops all waiting payloads, and deadlines on disconnect", async () => {
		const h = setup((_, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
		h.run("active");
		await tick();
		h.run("queued", 500);
		expect(vi.getTimerCount()).toBe(1);
		link.dispose();
		await tick(5000);
		expect(h.results("queued")).toHaveLength(1);
		expect(h.results("active")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("logs one timing per script even for transport or script failures", async () => {
		const h = setup(async c => c.requestId === "bad-result"
			? { unserializable: 1n } : { ok: false, durationMs: 3, error: { message: "PRIVATE" } });
		h.run("bad-result");
		h.run("script-error");
		await tick();
		expect(h.results("bad-result")).toMatchObject([{ ok: false }]);
		expect(h.timings()).toHaveLength(2);
		expect(h.timings()[1]).toMatchObject({ outcome: "script-error", replWallMs: 3 });
		expect(h.logs.join(" ")).not.toContain("PRIVATE");
	});
	it("does not let a closed log sink poison the session", async () => {
		const h = setup(async () => ({ ok: true }), true);
		h.run("one");
		h.run("two");
		await tick();
		expect(h.results("two")).toMatchObject([{ ok: true }]);
		expect(vi.getTimerCount()).toBe(0);
	});

});
