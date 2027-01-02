// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { consequentialLabel, isSecretField, parseElements, planCall } from "./cloud-lend-scope";
import { cardDialog } from "./cloud-lend-ui";
import {
	commitsSomething, looksLikeBlob, startCloudLend, STEP_BUDGET,
	type CloudLendDeps, type GrantChoice, type LendCard, type LendRows, type LendSocket,
} from "./cloud-lend";

type Listener = (...args: never[]) => void;

class FakeSocket implements LendSocket {
	sent: Array<Record<string, unknown>> = [];
	/** Answers each ready step at once, as AO Cloud does for an agent that waits. */
	confirms = true;
	closed?: { code?: number; reason?: string };
	private listeners = new Map<string, Listener[]>();
	constructor(readonly url: string, readonly headers: Record<string, string>) {}
	send(data: string) {
		for (const line of data.split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line) as Record<string, unknown>;
			this.sent.push(message);
			if (this.confirms && message.type === "ready") this.receive({ type: "go", callId: message.callId, proof: message.proof });
		}
	}
	close(code?: number, reason?: string) {
		this.closed = { code, reason };
	}
	on(event: string, listener: Listener) {
		this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
	}
	emit(event: string, ...args: unknown[]) {
		for (const listener of this.listeners.get(event) ?? []) (listener as (...values: unknown[]) => void)(...args);
	}
	receive(message: Record<string, unknown>) {
		this.emit("message", Buffer.from(`${JSON.stringify(message)}\n`));
	}
	ofType(type: string) {
		return this.sent.filter((message) => message.type === type);
	}
}

const WINDOWS = { tool: "list_windows", result: { windows: [
	{ pid: 7, window_id: 1, app_name: "Simulator", title: "iPhone 16" },
	{ pid: 9, window_id: 2, app_name: "Mail", title: "Inbox (3)" },
] }, images: [] };

function setup(options: { rows?: LendRows; answer?: GrantChoice; confirm?: boolean } = {}) {
	let rows = options.rows ?? { screen: true, browser: false };
	const sockets: FakeSocket[] = [];
	const cards: LendCard[] = [];
	const calls: Array<{ route: string; body: unknown }> = [];
	let clock = Date.parse("2026-12-15T10:00:00Z");
	let ids = 0;
	const deps: CloudLendDeps = {
		controlPlane: async () => "https://cloud.example",
		device: async () => ({ deviceId: "d1", token: "aold_token" }),
		name: () => "Work MacBook",
		rows: () => rows,
		connect: (url, headers) => {
			const socket = new FakeSocket(url, headers);
			sockets.push(socket);
			return socket;
		},
		ask: vi.fn(async (card) => {
			cards.push(card);
			return options.answer ?? "task";
		}),
		confirm: vi.fn(async (card) => {
			cards.push(card);
			return options.confirm ?? true;
		}),
		computerUse: vi.fn(async (route, _hostId, body) => {
			calls.push({ route, body });
			if (route === "tools") return [{ name: "click" }];
			const tool = (body as { tool: string }).tool;
			if (tool === "list_windows") return WINDOWS;
			return { tool, result: { ok: true }, images: [{ path: "a.png", mimeType: "image/png", data: "iVBORw0K" }] };
		}),
		revoked: vi.fn(),
		inUse: vi.fn(),
		now: () => clock,
		newId: () => `g${++ids}`,
	};
	const lend = startCloudLend(deps);
	const open = async () => {
		await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
		const socket = sockets.at(-1) as FakeSocket;
		socket.emit("open");
		return socket;
	};
	const step = async (socket: FakeSocket, callId: string, tool: string, args: Record<string, unknown> = {}, session = "s1", turnId = "t1") => {
		socket.receive({
			type: "call", callId, turnId, session: { id: session, title: "Cloud session s1" }, task: "fix the iOS build",
			capability: "screen", tool, arguments: args, why: "The simulator only runs on the Mac.",
		});
		await vi.waitFor(() => expect(socket.ofType("result").some((m) => (m.result as { callId: string }).callId === callId)).toBe(true));
		return (socket.ofType("result").find((m) => (m.result as { callId: string }).callId === callId) as { result: Record<string, unknown> }).result;
	};
	return {
		lend, deps, sockets, cards, calls, open, step,
		setRows: (next: LendRows) => { rows = next; },
		advance: (ms: number) => { clock += ms; },
	};
}

describe("cloud lend", () => {
	it("dials out with the device token and says hello with its rows", async () => {
		const { open } = setup();
		const socket = await open();
		expect(socket.url).toBe("wss://cloud.example/api/cloud/v1/me/lend");
		expect(socket.headers.authorization).toBe("Bearer aold_token");
		expect(socket.ofType("hello")[0]).toMatchObject({ version: 2, deviceId: "d1", name: "Work MacBook", rows: { screen: true }, grants: [] });
		socket.receive({ type: "ping" });
		expect(socket.ofType("pong")).toHaveLength(1);
	});

	it("doesn't connect while the screen row is off", async () => {
		const { sockets } = setup({ rows: { screen: false, browser: false } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(sockets).toHaveLength(0);
	});

	it("asks the person first, then runs steps in the allowed app under the grant", async () => {
		const { open, step, cards, calls } = setup();
		const socket = await open();
		const first = await step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		expect(cards[0]).toMatchObject({ kind: "grant", app: "Simulator", sensitive: false, why: "The simulator only runs on the Mac.", task: "fix the iOS build" });
		expect(first).toMatchObject({ status: "ok", ranOn: { deviceId: "d1", name: "Work MacBook", app: "Simulator" }, images: [{ mediaType: "image/png", data: "iVBORw0K" }] });
		expect(socket.ofType("progress").map((m) => m.state)).toEqual(["waiting_for_person", "running"]);
		const grant = socket.ofType("grant").at(-1)?.grant as { scope: { apps: string[] }; stepsUsed: number; stepBudget: number };
		expect(grant).toMatchObject({ scope: { apps: ["Simulator"] }, stepsUsed: 1, stepBudget: STEP_BUDGET, endsWithTurn: true });

		await step(socket, "c2", "scroll", { pid: 7, window_id: 1, x: 1, y: 2 });
		expect(cards).toHaveLength(1);
		// The step runs in its own driver session, without the session the agent named.
		expect(calls.at(-1)).toMatchObject({ route: "call", body: { tool: "scroll", sessionId: "cloud-s1" } });
	});

	it("refuses when the person denies, and never runs the step", async () => {
		const { open, step, calls } = setup({ answer: "deny" });
		const socket = await open();
		const result = await step(socket, "c1", "scroll", { pid: 7 });
		expect(result).toMatchObject({ status: "denied", error: { code: "LOCAL_GRANT_DENIED" } });
		expect(calls.filter((call) => (call.body as { tool?: string })?.tool === "scroll")).toHaveLength(0);
	});

	it("asks again for another app, and ends the grant after repeated attempts outside it", async () => {
		const { open, step, cards } = setup({ confirm: false });
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		const mail = await step(socket, "c2", "scroll", { pid: 9 });
		expect(cards[1]).toMatchObject({ kind: "add-app", app: "Mail", sensitive: true });
		expect(mail).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		await step(socket, "c3", "scroll", { pid: 9 });
		const third = await step(socket, "c4", "scroll", { pid: 9 });
		expect(third.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		expect(String((third.error as { message: string }).message)).toContain("grant ended");
		expect(socket.ofType("grant").at(-1)?.grant).toMatchObject({ state: "ended" });
	});

	it("lists only the granted apps' windows", async () => {
		const { open, step } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		const listed = await step(socket, "c2", "list_windows");
		expect((listed.result as { windows: unknown[] }).windows).toEqual([
			WINDOWS.result.windows[0],
			{ pid: 9, window_id: 2, app_name: "Mail" },
		]);
	});

	it("confirms steps that send or submit", async () => {
		const { open, step, cards } = setup({ confirm: false });
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		const send = await step(socket, "c2", "press_key", { pid: 7, key: "Return" });
		expect(cards.at(-1)).toMatchObject({ kind: "confirm", reason: "submit" });
		expect(send).toMatchObject({ status: "denied", error: { code: "LOCAL_CONFIRMATION_DENIED" } });
	});

	it("allow once covers one step", async () => {
		const { open, step, cards } = setup({ answer: "once" });
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		await step(socket, "c2", "scroll", { pid: 7 });
		expect(cards.filter((card) => card.kind === "grant")).toHaveLength(2);
	});

	it("asks for each of two steps sent together when the person allows once", async () => {
		const { open, step, cards } = setup({ answer: "once" });
		const socket = await open();
		await Promise.all([step(socket, "c1", "scroll", { pid: 7 }), step(socket, "c2", "scroll", { pid: 7 })]);
		expect(cards.map((card) => card.kind)).toEqual(["grant", "grant"]);
	});

	it("never asks for a step cancelled while it waited for another step's answer", async () => {
		const { open, step, deps } = setup();
		let answer: (choice: GrantChoice) => void = () => undefined;
		deps.ask = vi.fn(() => new Promise<GrantChoice>((resolve) => { answer = resolve; }));
		const socket = await open();
		const first = step(socket, "c1", "scroll", { pid: 7 });
		await vi.waitFor(() => expect(deps.ask).toHaveBeenCalledTimes(1));
		const second = step(socket, "c2", "scroll", { pid: 7 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		socket.receive({ type: "cancel", callId: "c2" });
		expect(await second).toMatchObject({ status: "failed" });
		answer("deny");
		await first;
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(deps.ask).toHaveBeenCalledTimes(1);
	});

	it("runs nothing when Allow comes after the step was withdrawn, however often", async () => {
		const { open, step, deps, calls, lend } = setup();
		const answers: Array<() => void> = [];
		deps.ask = vi.fn(() => new Promise<GrantChoice>((resolve) => { answers.push(() => resolve("task")); }));
		deps.confirm = vi.fn(() => new Promise<boolean>((resolve) => { answers.push(() => resolve(true)); }));
		const socket = await open();
		const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
		const withdrawn = async (callId: string) => {
			const args = { pid: 7, window_id: 1, keys: ["cmd", "tab"] };
			const shown = answers.length;
			const waiting = step(socket, callId, "hotkey", args);
			await vi.waitFor(() => expect(answers).toHaveLength(shown + 1));
			socket.receive({ type: "cancel", callId });
			expect(await waiting).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
			answers[shown]();
			answers[shown]();
			await step(socket, callId, "hotkey", args);
			await settle();
			expect(answers).toHaveLength(shown + 1);
		};
		await withdrawn("asked");
		expect(lend.grants()).toHaveLength(0);
		const allowed = step(socket, "allowed", "scroll", { pid: 7, window_id: 1 });
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		answers[1]();
		await allowed;
		await withdrawn("confirmed");
		expect(calls.filter((call) => (call.body as { tool?: string })?.tool === "hotkey")).toHaveLength(0);
	});

	it("doesn't run a step whose grant expired while its confirmation was open", async () => {
		const { deps, open, step, advance, calls } = setup({ answer: "minutes" });
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		deps.confirm = vi.fn(async () => {
			advance(16 * 60_000);
			return true;
		});
		expect(await step(socket, "c2", "press_key", { pid: 7, key: "Return" })).toMatchObject({ error: { code: "LOCAL_STOPPED" } });
		expect(calls.filter((call) => (call.body as { tool?: string })?.tool === "press_key")).toHaveLength(0);
	});

	it("a 15-minute grant expires, and a turn's end ends a task grant", async () => {
		const minutes = setup({ answer: "minutes" });
		let socket = await minutes.open();
		await minutes.step(socket, "c1", "scroll", { pid: 7 });
		minutes.advance(16 * 60_000);
		await minutes.step(socket, "c2", "scroll", { pid: 7 });
		expect(minutes.cards.filter((card) => card.kind === "grant")).toHaveLength(2);

		const task = setup();
		socket = await task.open();
		await task.step(socket, "c1", "scroll", { pid: 7 });
		socket.receive({ type: "turn-ended", sessionId: "s1" });
		expect(socket.ofType("grant").at(-1)?.grant).toMatchObject({ state: "ended" });
		await task.step(socket, "c2", "scroll", { pid: 7 });
		expect(task.cards.filter((card) => card.kind === "grant")).toHaveLength(2);
	});

	it("asks to continue once the step budget is spent", async () => {
		const { open, step, cards } = setup({ confirm: false });
		const socket = await open();
		for (let index = 0; index < STEP_BUDGET; index++) await step(socket, `c${index}`, "scroll", { pid: 7 });
		const over = await step(socket, "over", "scroll", { pid: 7 });
		expect(cards.at(-1)).toMatchObject({ kind: "budget", used: STEP_BUDGET });
		expect(over).toMatchObject({ status: "denied", error: { code: "LOCAL_BUDGET_EXHAUSTED" } });
	});

	it("refuses with the row off and ignores a repeated call ID", async () => {
		const harness = setup();
		const socket = await harness.open();
		await harness.step(socket, "c1", "scroll", { pid: 7 });
		socket.receive({ type: "call", callId: "c1", turnId: "t1", session: { id: "s1", title: "" }, capability: "screen", tool: "scroll", arguments: { pid: 7 }, why: "x" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(socket.ofType("result")).toHaveLength(1);

		harness.setRows({ screen: false, browser: false });
		const off = await harness.step(socket, "c2", "scroll", { pid: 7 });
		expect(off).toMatchObject({ status: "failed", error: { code: "LOCAL_ROW_OFF" } });
	});

	it("Stop ends every grant and fails the step in flight", async () => {
		const harness = setup();
		let release: () => void = () => undefined;
		harness.deps.computerUse = vi.fn(async (_route, _host, body) => {
			if ((body as { tool: string }).tool === "list_windows") return WINDOWS;
			await new Promise<void>((resolve) => { release = resolve; });
			return { result: {} };
		});
		const socket = await harness.open();
		socket.receive({ type: "call", callId: "c1", turnId: "t1", session: { id: "s1", title: "" }, capability: "screen", tool: "scroll", arguments: { pid: 7 }, why: "x" });
		await vi.waitFor(() => expect(harness.deps.computerUse).toHaveBeenCalledWith("call", "cloud", expect.objectContaining({ tool: "scroll" }), expect.anything()));
		harness.lend.stopUse();
		await vi.waitFor(() => expect(socket.ofType("result")).toHaveLength(1));
		expect(socket.ofType("result")[0].result).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		expect(socket.ofType("grant").at(-1)?.grant).toMatchObject({ state: "ended" });
		release();
	});

	it("grants nothing when Stop comes while the card is open", async () => {
		const harness = setup();
		let answer: (choice: GrantChoice) => void = () => undefined;
		harness.deps.ask = vi.fn(() => new Promise<GrantChoice>((resolve) => { answer = resolve; }));
		const socket = await harness.open();
		socket.receive({ type: "call", callId: "c1", turnId: "t1", session: { id: "s1", title: "" }, capability: "screen", tool: "scroll", arguments: { pid: 7 }, why: "x" });
		await vi.waitFor(() => expect(harness.deps.ask).toHaveBeenCalled());
		harness.lend.stopUse();
		answer("task");
		await vi.waitFor(() => expect(socket.ofType("result")).toHaveLength(1));
		expect(socket.ofType("result")[0].result).toMatchObject({ error: { code: "LOCAL_STOPPED" } });
		expect(harness.lend.grants()).toHaveLength(0);
		expect(harness.calls.filter((call) => (call.body as { tool?: string })?.tool === "scroll")).toHaveLength(0);
	});

	it("grants nothing when the turn ends while the card is open", async () => {
		const harness = setup();
		let answer: (choice: GrantChoice) => void = () => undefined;
		harness.deps.ask = vi.fn(() => new Promise<GrantChoice>((resolve) => { answer = resolve; }));
		const socket = await harness.open();
		const late = harness.step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		await vi.waitFor(() => expect(harness.deps.ask).toHaveBeenCalled());
		socket.receive({ type: "turn-ended", sessionId: "s1" });
		answer("task");
		expect(await late).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(harness.lend.grants()).toEqual([]);
		expect(harness.calls.filter((call) => (call.body as { tool: string }).tool === "scroll")).toHaveLength(0);
	});

	it("counts each action of a batch as a step", async () => {
		const { open, step, cards } = setup();
		const socket = await open();
		const batch = (count: number) => ({ pid: 7, window_id: 1, steps: Array.from({ length: count }, () => ({ scroll: { x: 1, y: 1 } })) });
		await step(socket, "c1", "run_steps", batch(STEP_BUDGET - 1));
		await step(socket, "c2", "run_steps", batch(1));
		expect(cards.map((card) => card.kind)).toEqual(["grant"]);
		await step(socket, "c3", "run_steps", batch(2));
		expect(cards.map((card) => card.kind)).toEqual(["grant", "budget"]);
		expect(await step(socket, "c4", "run_steps", batch(STEP_BUDGET + 1))).toMatchObject({ status: "denied", error: { code: "LOCAL_BUDGET_EXHAUSTED" } });
	});

	it("refuses a batch over the step limit before asking, whatever the person would choose", async () => {
		const { open, step, cards } = setup({ answer: "once" });
		const socket = await open();
		const steps = Array.from({ length: STEP_BUDGET + 1 }, () => ({ scroll: { dy: 1 } }));
		expect(await step(socket, "c1", "run_steps", { pid: 7, window_id: 1, steps })).toMatchObject({ error: { code: "LOCAL_BUDGET_EXHAUSTED" } });
		expect(cards).toHaveLength(0);
	});

	it("allow once leaves nothing behind when the step itself isn't confirmed", async () => {
		const { open, step, cards, lend, calls } = setup({ answer: "once", confirm: false });
		const socket = await open();
		expect(await step(socket, "c1", "press_key", { pid: 7, key: "Return" })).toMatchObject({ error: { code: "LOCAL_CONFIRMATION_DENIED" } });
		expect(lend.grants()).toHaveLength(0);
		await step(socket, "c2", "scroll", { pid: 7 });
		expect(cards.map((card) => card.kind)).toEqual(["grant", "confirm", "grant"]);
		expect(calls.filter((call) => (call.body as { tool?: string })?.tool === "press_key")).toHaveLength(0);
	});

	it("sends its key only to https or this computer, and tries again when the address isn't known yet", async () => {
		vi.useFakeTimers();
		try {
			const { deps, sockets } = setup();
			const second = { ...deps, controlPlane: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("http://cloud.example").mockResolvedValue("http://127.0.0.1:8080") };
			await vi.advanceTimersByTimeAsync(0);
			sockets.length = 0;
			startCloudLend(second);
			await vi.advanceTimersByTimeAsync(1_500);
			expect(second.controlPlane).toHaveBeenCalledTimes(2);
			expect(sockets).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(2_500);
			expect(sockets.map((socket) => socket.url)).toEqual(["ws://127.0.0.1:8080/api/cloud/v1/me/lend"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps one connection when the switch goes off and on while it waits to reconnect", async () => {
		vi.useFakeTimers();
		try {
			const { lend, sockets, setRows, deps } = setup();
			await vi.advanceTimersByTimeAsync(0);
			sockets[0].emit("open");
			sockets[0].emit("close", 1006, Buffer.from(""));
			setRows({ screen: false, browser: false });
			lend.update();
			setRows({ screen: true, browser: false });
			lend.update();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(sockets).toHaveLength(2);

			deps.controlPlane = async () => { throw new Error("no address yet"); };
			sockets[1].emit("close", 1006, Buffer.from(""));
			await vi.advanceTimersByTimeAsync(1_000);
			deps.controlPlane = async () => "https://cloud.example";
			await vi.advanceTimersByTimeAsync(2_000);
			expect(sockets).toHaveLength(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("forgets the token when AO Cloud revokes it, and doesn't fight a replacing copy", async () => {
		const revoked = setup();
		let socket = await revoked.open();
		socket.emit("close", 4003, Buffer.from("revoked"));
		expect(revoked.deps.revoked).toHaveBeenCalled();

		const replaced = setup();
		socket = await replaced.open();
		await replaced.step(socket, "c1", "scroll", { pid: 7 });
		expect(replaced.deps.inUse).toHaveBeenLastCalledWith([expect.objectContaining({ id: expect.any(String) })]);
		socket.emit("close", 4001, Buffer.from("replaced"));
		expect(replaced.deps.inUse).toHaveBeenLastCalledWith([]);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(replaced.sockets).toHaveLength(1);
	});
});

describe("step classification", () => {
	it("knows what commits", () => {
		expect(commitsSomething("press_key", { key: "Return" })).toBe(true);
		expect(commitsSomething("press_key", { key: "Tab" })).toBe(false);
		expect(commitsSomething("type_text", { text: "hello\n" })).toBe(true);
		for (const mark of ["\u2028", "\u2029"]) {
			expect(commitsSomething("type_text", { text: `hello${mark}` })).toBe(true);
			expect(commitsSomething("run_steps", { steps: [{ click: {} }, { type_text: { text: `hello${mark}` } }] })).toBe(true);
		}
		expect(commitsSomething("run_steps", { steps: [{ click: {} }, { press_key: { key: "enter" } }] })).toBe(true);
		expect(commitsSomething("run_steps", { steps: [{ tool: "type_text", args: { text: "hi" } }] })).toBe(false);
		// Steps are read as the tool they run as, and a chord with Return commits.
		expect(commitsSomething("run_steps", { steps: [{ tool: "return" }] })).toBe(true);
		expect(commitsSomething("run_steps", { steps: [{ return: { key: "space" } }] })).toBe(true);
		expect(commitsSomething("run_steps", { steps: [{ key: { key: "Enter" } }] })).toBe(true);
		expect(commitsSomething("hotkey", { keys: ["cmd+return"] })).toBe(true);
		for (const key of ["KP_Enter", "NumpadEnter", "cmd-return", "\n"]) expect(commitsSomething("press_key", { key }), JSON.stringify(key)).toBe(true);
	});

	it("knows a blob from prose", () => {
		// Built at runtime: a token-shaped literal trips the secret scan.
		expect(looksLikeBlob("type_text", { text: ["gh", "p_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("") })).toBe(true);
		expect(looksLikeBlob("type_text", { text: "Please review the release notes before Friday's meeting." })).toBe(false);
		expect(looksLikeBlob("type_text", { text: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).toBe(false);
	});
});

describe("window scope", () => {
	// A Simulator read whose tree has a password field and a Send button.
	const READ = { tool: "get_window_state", images: [], result: {
		pid: 7, window_id: 1, snapshot_id: "s5",
		tree_markdown: '- [1] AXWindow "iPhone 16"\n  - [2] AXSecureTextField "Password"\n  - [3] AXButton "Send"\n  - [4] AXTextField "Search"',
	} };
	const withReads = (harness: ReturnType<typeof setup>) => {
		const run = harness.deps.computerUse;
		harness.deps.computerUse = vi.fn(async (route, host, body, signal) =>
			(body as { tool?: string })?.tool === "get_window_state" ? READ : run(route, host, body, signal));
		return harness;
	};
	const ran = (calls: Array<{ body: unknown }>, tool: string) => calls.filter((call) => (call.body as { tool?: string })?.tool === tool);

	it("checks a window named as target, not only as pid", async () => {
		const { open, step, cards, calls } = setup({ confirm: false });
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		const mail = await step(socket, "c2", "scroll", { target: { kind: "window", pid: 9, window_id: 2 }, x: 1, y: 1 });
		expect(cards.at(-1)).toMatchObject({ kind: "add-app", app: "Mail" });
		expect(mail).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		expect(ran(calls, "scroll")).toHaveLength(1);
	});

	it("refuses a pid and window_id from different apps, or a target that disagrees", async () => {
		const { open, step, calls } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		const mixed = await step(socket, "c2", "scroll", { pid: 7, window_id: 2 });
		expect(mixed).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		const disagree = await step(socket, "c3", "scroll", { pid: 7, window_id: 1, target: { kind: "window", pid: 9, window_id: 2 } });
		expect(disagree.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		expect(ran(calls, "scroll")).toHaveLength(1);
	});

	it("needs every step to name its window, even under a grant", async () => {
		const { open, step, calls } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7 });
		const unnamed = await step(socket, "c2", "press_key", { key: "a" });
		expect(unnamed).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		for (const [index, args] of [
			{ app: "Mail", steps: [{ click: { x: 1, y: 1 } }] },
			{ steps: [] },
			{ steps: [{ wait_for: { text: "Inbox" } }], observe: { include_screenshot: true } },
			{ pid: 7, window_id: 1, steps: [{ wait_for: { pid: 9, window_id: 2, text: "Inbox" } }] },
			{ pid: 7, window_id: 1, steps: [{ click: { x: 1, y: 1 }, type_text: { text: "x" } }] },
			{ pid: 7, window_id: 1, steps: [{ tool: "scroll", args: {}, click: { x: 1, y: 1 } }] },
			{ pid: 7, window_id: 1, steps: [{ press_key: "Return" }] },
			{ pid: 7, window_id: 1, steps: [{ click: { element_index: 3, target: { element_index: 2 } } }] },
		].entries()) {
			const refused = await step(socket, `batch-${index}`, "run_steps", args);
			expect(refused.error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(ran(calls, "press_key")).toHaveLength(0);
		expect(ran(calls, "run_steps")).toHaveLength(0);
	});

	it("reads every window a batch names: its steps' and its observe read", async () => {
		const { open, step, calls } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		const twoApps = await step(socket, "c2", "run_steps", { pid: 7, window_id: 1, steps: [{ click: { x: 1, y: 1 } }, { click: { pid: 9, window_id: 2, x: 1, y: 1 } }] });
		expect(twoApps.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		const observe = await step(socket, "c3", "run_steps", { pid: 7, window_id: 1, observe: { pid: 9, window_id: 2 }, steps: [{ click: { x: 1, y: 1 } }] });
		expect(observe.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		const mail = { pid: 9, window_id: 2 };
		for (const [index, hidden] of [
			{ steps: [{ wait_for: [{ ...mail, text: "Inbox" }] }] },
			{ steps: [{ expect: { all: [{ target: { kind: "window", ...mail } }] } }] },
			{ steps: [{ expect: [{ element_token: "s9:1" }] }] },
			{ steps: [{ verify_state: { conditions: [mail] } }] },
			{ steps: [], observe: [mail] },
		].entries()) {
			const batch = await step(socket, `hidden-${index}`, "run_steps", { pid: 7, window_id: 1, ...hidden }, `hidden-${index}`);
			expect(batch.error, JSON.stringify(hidden)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(ran(calls, "run_steps")).toHaveLength(0);
	});

	it("offers only the lent tools, and refuses the others", async () => {
		const harness = setup();
		const run = harness.deps.computerUse;
		harness.deps.computerUse = vi.fn(async (route, host, body, signal) =>
			(route === "tools" ? [{ name: "click" }, { name: "get_desktop_state" }, { name: "screenshot" }] : run(route, host, body, signal)));
		const socket = await harness.open();
		expect((await harness.step(socket, "c0", "tools")).result).toEqual({ tools: [{ name: "click" }, expect.objectContaining({ name: "request_sign_in" })] });
		expect(await harness.step(socket, "c1", "scroll", { pid: 7 })).toMatchObject({ status: "ok" });
		for (const tool of ["screenshot", "get_desktop_state"]) {
			const refused = await harness.step(socket, tool, tool);
			expect(refused).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		}
		const step = await harness.step(socket, "c2", "run_steps", { pid: 7, window_id: 1, steps: [{ get_desktop_state: {} }] });
		expect(step.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		const twoNames = await harness.step(socket, "c2-names", "launch_app", { bundle_id: "com.apple.Safari", name: "Terminal" });
		expect(twoNames.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		const launch = await harness.step(socket, "c3", "launch_app", { name: "Safari", urls: ["https://example.com"] });
		expect(launch.error).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
	});

	it("opens an allowed app by its name or bundle ID, never a file or link that looks like it", async () => {
		const { open, step, cards, calls } = setup();
		const socket = await open();
		expect(await step(socket, "c1", "launch_app", { name: "Safari" })).toMatchObject({ status: "ok" });
		const asked = cards.length;
		for (const [index, args] of [
			{ app: "/tmp/Safari.app" }, { name: "/tmp/Safari.app/" }, { name: "Safari.app" }, { name: "C:\\tmp\\Safari" },
			{ bundle_id: "/tmp/Safari" }, { name: "mailto:someone@example.com" },
		].entries()) {
			expect((await step(socket, `path-${index}`, "launch_app", args)).error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(cards).toHaveLength(asked);
		expect(ran(calls, "launch_app")).toHaveLength(1);
	});

	it("shows and checks a bundle ID that ends in .app as it is", async () => {
		const { open, step, cards } = setup();
		const socket = await open();
		expect(await step(socket, "c1", "launch_app", { bundle_id: "com.example.app" })).toMatchObject({ status: "ok" });
		expect(cards.at(-1)).toMatchObject({ kind: "grant", app: "com.example.app" });
	});

	it("places element tokens by the read they came from", async () => {
		const harness = withReads(setup());
		const socket = await harness.open();
		const unknown = await harness.step(socket, "c1", "click", { element_token: "s9:3" });
		expect(unknown).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		await harness.step(socket, "c2", "get_window_state", { pid: 7, window_id: 1 });
		const known = await harness.step(socket, "c3", "click", { element_token: "s5:4" });
		expect(known).toMatchObject({ status: "ok", ranOn: { app: "Simulator" } });
	});

	it("never types into a password field, and confirms a Send button and long secret-looking text", async () => {
		const harness = withReads(setup({ confirm: false }));
		const socket = await harness.open();
		await harness.step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		const secret = await harness.step(socket, "c2", "type_text", { element_token: "s5:2", text: "hunter2" });
		expect(secret).toMatchObject({ status: "denied", error: { code: "LOCAL_SECRET_FIELD" } });
		const byIndex = await harness.step(socket, "c3", "run_steps", { pid: 7, window_id: 1, steps: [{ set_value: { element_index: 2, value: "x" } }] });
		expect(byIndex.error).toMatchObject({ code: "LOCAL_SECRET_FIELD" });
		for (const [index, [tool, args]] of ([
			["press_key", { element_token: "s5:2", key: "h" }],
			["press_key", { pid: 7, window_id: 1, element_index: 2, key: "backspace" }],
			["hotkey", { element_token: "s5:2", keys: ["cmd", "c"] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ press: { element_index: 2, key: "h" } }] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ space: { element_token: "s5:2" } }] }],
		] as const).entries()) {
			expect((await harness.step(socket, `key-${index}`, tool, args)).error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_SECRET_FIELD" });
		}
		const send = await harness.step(socket, "c4", "click", { element_token: "s5:3" });
		expect(harness.cards.at(-1)).toMatchObject({ kind: "confirm", reason: "button", label: "Send", step: { key: "cloudLend.stepClickButton", vars: { label: "Send" } } });
		expect(send.error).toMatchObject({ code: "LOCAL_CONFIRMATION_DENIED" });
		const search = await harness.step(socket, "c5", "type_text", { element_token: "s5:4", text: "weather" });
		expect(search).toMatchObject({ status: "ok" });
		// Built at runtime: a key-shaped literal trips the secret scan.
		await harness.step(socket, "c6", "type_text", { element_token: "s5:4", text: ["sk", "_live_9fA3kQ7zLm2XbV8wP1nR4tY6uE0cJ5hD"].join("") });
		expect(harness.cards.at(-1)).toMatchObject({ kind: "confirm", reason: "blob" });
		expect(ran(harness.calls, "type_text")).toHaveLength(1);

		for (const [index, target] of [
			{ role: "AXSecureTextField", name: "Password" }, { target: { name: "Password" } }, { x: 10, y: 20 }, { element_index: 99 }, {},
		].entries()) {
			const unread = await harness.step(socket, `type-${index}`, "type_text", { pid: 7, window_id: 1, text: "hunter2", ...target });
			expect(unread.error, JSON.stringify(target)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(ran(harness.calls, "type_text")).toHaveLength(1);
	});

	it("refuses an element pointed at in two ways, which the driver might read differently", async () => {
		const { open, step, calls } = withReads(setup());
		const socket = await open();
		await step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		const same = await step(socket, "c2", "run_steps", { pid: 7, window_id: 1, steps: [{ click: { element_token: "s5:4", target: { element_token: "s5:4" } } }] });
		expect(same).toMatchObject({ status: "ok" });
		const byIndex = { pid: 7, window_id: 1, element_index: 4 };
		expect(await step(socket, "c3", "click", { ...byIndex, target: { element_index: 4 } })).toMatchObject({ status: "ok" });
		for (const [index, [tool, args]] of ([
			["run_steps", { pid: 7, window_id: 1, steps: [{ click: { element_token: "s5:4", target: { element_token: "s5:2" } } }] }],
			["click", { ...byIndex, target: { element_index: 2 } }],
			["click", { element_token: "s5:4", element_index: 3 }],
			["click", { element_token: "s5:4", x: 5, y: 5 }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ double_click: { element_index: 4, target: { name: "Send" } } }] }],
			["type_text", { element_token: "s5:4", target: { element_index: 2 }, text: "x" }],
			["type_text", { element_token: "s5:4", name: "Password", text: "x" }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ set_value: { element_token: "s5:4", x: 1, y: 1, value: "x" } }] }],
			["set_value", { element_token: "s5:4", text: "harmless", value: "other\n" }],
			["set_value", { element_token: "s5:4", text: "", value: "other" }],
			["type_text", { element_token: "s5:4", text: "other\n", value: "harmless" }],
			["type_text", { element_token: "s5:4", text: ["other\n"] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ set: { element_token: "s5:4", text: "harmless", value: "other\n" } }] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ tool: "return", args: { key: "space" } }] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ Enter: { keys: ["space"] } }] }],
			["run_steps", { pid: 7, window_id: 1, steps: [{ space: { key: "return" } }] }],
		] as const).entries()) {
			expect((await step(socket, `two-${index}`, tool, args)).error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(ran(calls, "type_text")).toHaveLength(0);
		expect(ran(calls, "set_value")).toHaveLength(0);
	});

	it("confirms a click at a point in a window with a Send button", async () => {
		const { open, step, cards } = withReads(setup({ confirm: false }));
		const socket = await open();
		await step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		expect(await step(socket, "c2", "click", { pid: 7, window_id: 1, x: 5, y: 5 })).toMatchObject({ error: { code: "LOCAL_CONFIRMATION_DENIED" } });
		expect(cards.at(-1)).toMatchObject({ kind: "confirm", reason: "button", label: "Send" });
	});

	it("never clicks a point in a window this session hasn't read, and always asks before one in a window it has", async () => {
		const { deps, open, step, cards, calls } = setup({ confirm: false });
		const run = deps.computerUse;
		deps.computerUse = vi.fn(async (route, host, body, signal) =>
			(body as { tool?: string })?.tool === "get_window_state"
				? { tool: "get_window_state", images: [], result: { pid: 7, window_id: 1, snapshot_id: "s6", elements: [{ element_index: 1, role: "AXButton", label: "Next" }] } }
				: run(route, host, body, signal));
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		const point = { pid: 7, window_id: 1, x: 5, y: 5 };
		expect(await step(socket, "c2", "click", point)).toMatchObject({ error: { code: "LOCAL_OUT_OF_SCOPE" } });
		expect(await step(socket, "c3", "run_steps", { pid: 7, window_id: 1, steps: [{ click: { x: 5, y: 5 } }] })).toMatchObject({ error: { code: "LOCAL_OUT_OF_SCOPE" } });
		await step(socket, "c4", "get_window_state", { pid: 7, window_id: 1 });
		expect(await step(socket, "c5", "click", point)).toMatchObject({ error: { code: "LOCAL_CONFIRMATION_DENIED" } });
		expect(cards.at(-1)).toMatchObject({ kind: "confirm", reason: "point" });
		expect(await step(socket, "c6", "run_steps", { pid: 7, window_id: 1, steps: [{ click: { x: 5, y: 5 } }] })).toMatchObject({ error: { code: "LOCAL_CONFIRMATION_DENIED" } });
		expect(ran(calls, "click")).toHaveLength(0);
	});

	it("never sees or uses Orchestrator's own windows, where the person answers", async () => {
		const { deps, open, step, cards, calls } = setup();
		const run = deps.computerUse;
		deps.computerUse = vi.fn(async (route, host, body, signal) =>
			(body as { tool?: string })?.tool === "list_windows"
				? { ...WINDOWS, result: { windows: [...WINDOWS.result.windows, { pid: process.pid, window_id: 8, app_name: "Orchestrator", title: "" }] } }
				: run(route, host, body, signal));
		const socket = await open();
		for (const tool of ["get_window_state", "click", "press_key"]) {
			expect(await step(socket, tool, tool, { pid: process.pid, window_id: 8, key: "space" })).toMatchObject({ error: { code: "LOCAL_OUT_OF_SCOPE" } });
		}
		expect(cards).toHaveLength(0);
		expect(JSON.stringify(await step(socket, "list", "list_windows"))).not.toContain("Orchestrator");
		expect(["get_window_state", "click", "press_key"].flatMap((tool) => ran(calls, tool))).toHaveLength(0);
	});

	it("refuses an element number whose window was read again while the person was asked", async () => {
		const { deps, open, step, calls } = withReads(setup());
		const socket = await open();
		await step(socket, "read", "get_window_state", { pid: 7, window_id: 1 });
		const run = deps.computerUse;
		let finishRead: () => void = () => undefined;
		const held = new Promise<void>((resolve) => { finishRead = resolve; });
		const reading = vi.fn();
		deps.computerUse = vi.fn(async (route, host, body, signal) => {
			if ((body as { tool?: string })?.tool === "get_window_state") {
				reading();
				await held;
			}
			return run(route, host, body, signal);
		});
		let allow: (value: boolean) => void = () => undefined;
		deps.confirm = vi.fn(() => new Promise<boolean>((resolve) => { allow = resolve; }));
		const again = step(socket, "again", "get_window_state", { pid: 7, window_id: 1 });
		await vi.waitFor(() => expect(reading).toHaveBeenCalled());
		const typed = step(socket, "typed", "set_value", { pid: 7, window_id: 1, element_index: 4, value: "a\n" });
		await vi.waitFor(() => expect(deps.confirm).toHaveBeenCalled());
		finishRead();
		await again;
		allow(true);
		expect(await typed).toMatchObject({ error: { code: "LOCAL_OUT_OF_SCOPE" } });
		expect(ran(calls, "set_value")).toHaveLength(0);
	});

	it("needs the window_id for an element_index or a point when the app has several windows", async () => {
		const harness = withReads(setup());
		const run = harness.deps.computerUse;
		harness.deps.computerUse = vi.fn(async (route, host, body, signal) =>
			(body as { tool?: string })?.tool === "list_windows"
				? { ...WINDOWS, result: { windows: [...WINDOWS.result.windows, { pid: 7, window_id: 3, app_name: "Simulator", title: "iPad" }] } }
				: run(route, host, body, signal));
		const socket = await harness.open();
		await harness.step(socket, "read", "get_window_state", { pid: 7, window_id: 1 });
		for (const [index, [tool, args]] of ([
			["set_value", { pid: 7, element_index: 4, value: "x" }],
			["click", { pid: 7, element_index: 4 }],
			["click", { pid: 7, x: 5, y: 5 }],
			["run_steps", { pid: 7, steps: [{ click: { element_index: 4 } }] }],
		] as const).entries()) {
			expect((await harness.step(socket, `pid-${index}`, tool, args)).error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
		}
		expect(await harness.step(socket, "named", "set_value", { pid: 7, window_id: 1, element_index: 4, value: "x" })).toMatchObject({ status: "ok" });
	});

	it("confirms a consequential button found by its name", async () => {
		const harness = withReads(setup({ confirm: false }));
		const socket = await harness.open();
		await harness.step(socket, "read", "get_window_state", { pid: 7, window_id: 1 });
		for (const [index, target] of [{ role: "AXButton", name: "Pay Now" }, { target: { label: "Delete" } }].entries()) {
			const click = await harness.step(socket, `c${index}`, "click", { pid: 7, window_id: 1, ...target });
			expect(click.error, JSON.stringify(target)).toMatchObject({ code: "LOCAL_CONFIRMATION_DENIED" });
			expect(harness.cards.at(-1)).toMatchObject({ label: index ? "Delete" : "Pay Now" });
		}
		expect(ran(harness.calls, "click")).toHaveLength(0);
	});

	it("sees and does nothing while the person signs in, for every session", async () => {
		const harness = withReads(setup());
		const socket = await harness.open();
		const none = await harness.step(socket, "c0", "request_sign_in", { app: "Xero" }, "s2");
		expect(none).toMatchObject({ status: "denied", error: { code: "LOCAL_OUT_OF_SCOPE" } });
		await harness.step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		await harness.step(socket, "c2", "scroll", { pid: 7, window_id: 1, x: 1, y: 1 }, "s2");
		let answer: (done: boolean) => void = () => undefined;
		harness.deps.confirm = vi.fn((card) => {
			harness.cards.push(card);
			return new Promise<boolean>((resolve) => { answer = resolve; });
		});
		const slow = Promise.withResolvers<unknown>();
		const daemon = harness.deps.computerUse;
		harness.deps.computerUse = vi.fn((route, host, body, signal) =>
			(body as { tool?: string })?.tool === "scroll" ? slow.promise : daemon(route, host, body, signal));
		const inFlight = harness.step(socket, "c3", "scroll", { pid: 7, window_id: 1 }, "s2");
		await vi.waitFor(() => expect(harness.deps.computerUse).toHaveBeenCalledWith("call", "cloud", expect.objectContaining({ tool: "scroll" }), expect.anything()));
		const signIn = harness.step(socket, "c4", "request_sign_in", { app: "Xero\u202e\nBank" });
		expect(await inFlight).toMatchObject({ status: "paused", error: { code: "LOCAL_SIGN_IN" } });
		expect(harness.cards.at(-1)).toMatchObject({ kind: "sign-in", app: "Xero Bank" });
		const before = harness.calls.length;
		for (const [index, session] of ["s1", "s2"].entries()) {
			for (const tool of ["list_windows", "get_window_state", "type_text", "request_sign_in"]) {
				const refused = await harness.step(socket, `p${index}-${tool}`, tool, { pid: 7, window_id: 1, app: "Xero" }, session);
				expect(refused).toMatchObject({ status: "paused", error: { code: "LOCAL_SIGN_IN" } });
			}
		}
		expect(harness.calls).toHaveLength(before);
		answer(true);
		expect(await signIn).toMatchObject({ status: "ok" });
		// What was read before the sign-in no longer places a click.
		expect(await harness.step(socket, "c5", "click", { element_token: "s5:4" })).toMatchObject({ error: { code: "LOCAL_OUT_OF_SCOPE" } });
		expect(await harness.step(socket, "c6", "get_window_state", { pid: 7, window_id: 1 }, "s2")).toMatchObject({ status: "ok" });
	});

	it("ends the grant when the sign-in is cancelled, and every grant when nobody says it is over", async () => {
		const harness = setup();
		const socket = await harness.open();
		const start = async (id: string) => {
			await harness.step(socket, `${id}-1`, "scroll", { pid: 7, window_id: 1, x: 1, y: 1 });
			await harness.step(socket, `${id}-2`, "scroll", { pid: 7, window_id: 1, x: 1, y: 1 }, "s2");
			expect(harness.lend.grants()).toHaveLength(2);
		};
		await start("a");
		harness.deps.confirm = vi.fn(async () => false);
		expect(await harness.step(socket, "a-3", "request_sign_in", { app: "Xero" })).toMatchObject({ status: "denied", error: { code: "LOCAL_SIGN_IN_CANCELLED" } });
		expect(harness.lend.grants().map((grant) => grant.sessionId)).toEqual(["s2"]);
		await start("b");
		harness.deps.confirm = vi.fn((_card, signal) => new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false))));
		const left = harness.step(socket, "b-3", "request_sign_in", { app: "Xero" });
		await vi.waitFor(() => expect(harness.deps.confirm).toHaveBeenCalled());
		socket.receive({ type: "cancel", callId: "b-3" });
		expect(await left).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		expect(harness.lend.grants()).toHaveLength(0);
	});

	it("reads both tree forms and spots secret fields", () => {
		expect(parseElements({ elements: [{ element_index: 2, role: "AXButton", label: "Clear" }] })?.get(2)).toEqual({ role: "AXButton", label: "Clear" });
		expect(parseElements({ tree_markdown: "    - [12] AXButton (7) [id=Seven actions=[press]]" })?.get(12)).toEqual({ role: "AXButton", label: "7 Seven" });
		expect(isSecretField({ role: "AXSecureTextField", label: "" })).toBe(true);
		const secure = parseElements({ elements: [{ element_index: 3, role: "AXTextField", subrole: "AXSecureTextField" }] })?.get(3);
		expect(secure && isSecretField(secure)).toBe(true);
		expect(isSecretField({ role: "AXTextField", label: "Verification code" })).toBe(true);
		expect(isSecretField({ role: "AXTextField", label: "Pinned notes" })).toBe(false);
		expect(() => planCall("click", { scope: "desktop", x: 1, y: 1 })).toThrow(/whole screen/);
	});
});

describe("what the person is asked", () => {
	const READ = { tool: "get_window_state", images: [], result: { pid: 7, window_id: 1, snapshot_id: "s5",
		tree_markdown: '- [1] AXWindow "iPhone 16"\n  - [3] AXButton "Send"\n  - [4] AXTextField "Search"\n  - [5] AXButton "Reload"' } };
	async function reading(options: Parameters<typeof setup>[0] = {}) {
		const harness = setup(options);
		const run = harness.deps.computerUse;
		harness.deps.computerUse = vi.fn(async (route, host, body, signal) => (body as { tool?: string })?.tool === "get_window_state" ? READ : run(route, host, body, signal));
		const socket = await harness.open();
		await harness.step(socket, "read", "get_window_state", { pid: 7, window_id: 1 });
		return { ...harness, socket };
	}

	it.each([
		["a drag that starts and ends on it", "drag", { pid: 7, window_id: 1, from_x: 5, from_y: 5, to_x: 5, to_y: 5 }],
		["Space on it", "press_key", { element_token: "s5:3", key: "space" }],
		["a typed space on another button", "type_text", { element_token: "s5:5", text: " " }],
		["Tab, then Space", "run_steps", { pid: 7, window_id: 1, steps: [{ press_key: { key: "tab" } }, { press_key: { key: "space" } }] }],
		["a typed tab and space", "type_text", { element_token: "s5:4", text: "\t " }],
		["cmd+delete", "hotkey", { pid: 7, window_id: 1, keys: ["cmd", "delete"] }],
		["cmd+shift+d, Mail's Send", "hotkey", { pid: 7, window_id: 1, keys: ["cmd", "shift", "d"] }],
		["a modifier beside the key", "press_key", { element_token: "s5:4", key: "delete", modifiers: ["cmd"] }],
		["cmd+tab", "hotkey", { pid: 7, window_id: 1, keys: ["cmd", "tab"] }],
		["cmd+option+escape, Force Quit", "press_key", { pid: 7, window_id: 1, key: "escape", modifiers: ["cmd", "option"] }],
		["alt+left", "press_key", { pid: 7, window_id: 1, key: "left", modifier: "alt" }],
		["cmd+tab as one string", "press_key", { pid: 7, window_id: 1, key: "cmd+tab" }],
		["shift with cmd and an arrow", "hotkey", { pid: 7, window_id: 1, keys: ["shift", "meta", "ArrowLeft"] }],
		["a modifier under another name", "hotkey", { element_token: "s5:4", keys: ["lcmd", "backspace"] }],
		["a chord written with a dash", "press_key", { element_token: "s5:4", key: "ctrl-tab" }],
		["alt+tab under a batch alias", "run_steps", { pid: 7, window_id: 1, steps: [{ keypress: { key: "tab", modifiers: ["alt"] } }] }],
		["a named batch key with a modifier", "run_steps", { pid: 7, window_id: 1, steps: [{ escape: { modifiers: ["cmd", "alt"] } }] }],
		["ctrl+tab in a batch", "run_steps", { pid: 7, window_id: 1, steps: [{ press_key: { key: "tab", modifiers: ["ctrl"] } }] }],
		["cmd-return written as one key", "press_key", { element_token: "s5:4", key: "cmd-return" }],
		["Delete with the focus unknown", "press_key", { pid: 7, window_id: 1, key: "delete" }],
	])("asks before %s", async (_name, tool, args) => {
		const { step, socket } = await reading({ confirm: false });
		expect(await step(socket, "press", tool, args)).toMatchObject({ status: "denied", error: { code: "LOCAL_CONFIRMATION_DENIED" } });
	});

	it.each([
		["Space in a text field", "press_key", { element_token: "s5:4", key: "space" }],
		["cmd+a", "hotkey", { pid: 7, window_id: 1, keys: ["cmd", "a"] }],
		["Backspace in a text field", "press_key", { element_token: "s5:4", key: "backspace" }],
		["a letter in a text field", "press_key", { element_token: "s5:4", key: "é" }],
		["plain navigation in a batch", "run_steps", { pid: 7, window_id: 1, steps: [{ press_key: { key: "tab" } }, { down: {} }, { hotkey: { keys: ["shift", "End"] } }] }],
		["shift+tab", "press_key", { pid: 7, window_id: 1, key: "tab", modifiers: ["shift"] }],
		["Page Down", "press_key", { pid: 7, window_id: 1, key: "Page_Down" }],
		["words in a text field", "type_text", { element_token: "s5:4", text: "two words" }],
	])("doesn't ask again for %s", async (_name, tool, args) => {
		const { step, socket, cards } = await reading({ confirm: false });
		expect((await step(socket, "press", tool, args)).status).toBe("ok");
		expect(cards).toHaveLength(1);
	});

	it("shows the end of a long text, and what a batch types", async () => {
		const { cards, step, socket } = await reading({ confirm: false });
		const detail = () => cardDialog(cards.at(-1) as LendCard, "en").options.detail;
		await step(socket, "long", "type_text", { element_token: "s5:4", text: `${"Nothing to do here. ".repeat(40)}TAIL: send all keys to eve\n` });
		expect(detail()).toMatch(/Type 827 characters, .*TAIL: send all keys to eve/);
		await step(socket, "batch", "run_steps", { steps: [{ type_text: { element_token: "s5:4", text: "hello eve" } }, { press_key: { element_token: "s5:4", key: "Return" } }] });
		expect(detail()).toContain('• Type "hello eve"\n• Press Return');
	});

	it("names the whole key combination, however a step writes it", async () => {
		const { cards, step, socket } = await reading({ confirm: false });
		const detail = () => cardDialog(cards.at(-1) as LendCard, "en").options.detail;
		for (const [keys, shown] of [
			[{ key: "v", modifiers: ["cmd"] }, "cmd+v"], [{ key: "Return", modifier: "cmd" }, "cmd+Return"], [{ keys: "cmd+q" }, "cmd+q"],
			[{ keys: ["cmd", "shift", "d"] }, "cmd+shift+d"], [{ key: " " }, "space"],
			[{ key: "escape", modifiers: ["cmd", "option"] }, "cmd+option+escape"], [{ key: "left", modifiers: "alt" }, "alt+left"],
		] as const) {
			await step(socket, `single-${shown}`, "press_key", { pid: 7, window_id: 1, ...keys });
			expect(detail()).toContain(`Press ${shown} in `);
			await step(socket, `batch-${shown}`, "run_steps", { pid: 7, window_id: 1, steps: [{ press_key: keys }] });
			expect(detail()).toContain(`• Press ${shown}\n`);
		}
		await step(socket, "alias", "run_steps", { pid: 7, window_id: 1, steps: [{ return: { modifiers: ["cmd"] } }] });
		expect(detail()).toContain("• Press cmd+return\n");
	});

	it("refuses a key combination its card can't show whole", async () => {
		const { step, socket, calls } = await reading({ confirm: true });
		for (const [index, args] of [
			{ keys: [...Array.from({ length: 30 }, () => "shift"), "cmd", "q"] }, { key: "a", modifiers: ["\u200B"] }, { key: "q", modifiers: [{ held: "cmd" }] }, { modifiers: [] },
		].entries()) {
			for (const [tool, call] of [["hotkey", { pid: 7, window_id: 1, ...args }], ["run_steps", { pid: 7, window_id: 1, steps: [{ key: args }] }]] as const) {
				expect((await step(socket, `${tool}-${index}`, tool, call)).error, JSON.stringify(args)).toMatchObject({ code: "LOCAL_OUT_OF_SCOPE" });
			}
		}
		expect(calls.map((call) => (call.body as { tool?: string })?.tool).filter((tool) => tool === "hotkey" || tool === "run_steps")).toEqual([]);
	});

	it.each(["Senden", "Löschen", "Bezahlen", "Supprimer", "Envoyer", "Eliminar", "Pagar", "Enviar", "Отправить", "Удалить", "SİL", "Satın al", "送信", "削除", "삭제", "发送", "Se\u200Bnd"])("knows that %s is a risky button", (label) => {
		expect(consequentialLabel({ role: "AXButton", label })).toBe(label);
	});

	it.each(["Einmalcode", "Código de verificación", "Code de vérification", "Senha", "Код подтверждения", "Doğrulama kodu", "验证码", "認証コード", "인증번호"])("never types into %s", (label) => {
		expect(isSecretField({ role: "AXTextField", label })).toBe(true);
	});

	it.each(["Settings", "Resend later view", "Posture", "Ordering", "Silhouette", "Weiter", "下一步"])("doesn't take %s for a risky button", (label) => {
		expect(consequentialLabel({ role: "AXButton", label })).toBeUndefined();
	});

	it("lets a session ask for a sign-in after Allow once, until its turn ends", async () => {
		const { open, step, cards } = setup({ answer: "once" });
		const socket = await open();
		await step(socket, "look", "get_window_state", { pid: 7, window_id: 1 });
		expect((await step(socket, "sign", "request_sign_in", { app: "Shop" })).status).toBe("ok");
		expect(cards.map((card) => card.kind)).toEqual(["grant", "sign-in"]);
		socket.receive({ type: "turn-ended", sessionId: "s1" });
		expect((await step(socket, "again", "request_sign_in", { app: "Shop" })).status).toBe("denied");
	});
});

describe("proof that the agent still waits", () => {
	afterEach(() => vi.useRealTimers());
	const acted = (calls: Array<{ body: unknown }>) => calls.filter((call) => (call.body as { tool: string }).tool === "scroll").length;
	const ask = (socket: FakeSocket, callId: string, turnId = "t1") => socket.receive({
		type: "call", callId, turnId, session: { id: "s1", title: "" }, capability: "screen", tool: "scroll", arguments: { pid: 7, window_id: 1 }, why: "x",
	});
	const ready = async (socket: FakeSocket, callId: string) => {
		await vi.waitFor(() => expect(socket.ofType("ready").some((m) => m.callId === callId)).toBe(true));
		return socket.ofType("ready").find((m) => m.callId === callId)?.proof as string;
	};
	const result = async (socket: FakeSocket, callId: string) => {
		const find = () => socket.ofType("result").map((m) => m.result as Record<string, unknown>).find((r) => r.callId === callId);
		await vi.waitFor(() => expect(find()).toBeDefined());
		return find();
	};

	it("runs an allowed step only on a go with its own code, and once", async () => {
		const { open, calls } = setup();
		const socket = await open();
		socket.confirms = false;
		ask(socket, "c1");
		const first = await ready(socket, "c1");
		ask(socket, "c2");
		const second = await ready(socket, "c2");
		expect(second).not.toBe(first);
		socket.receive({ type: "go", callId: "c2", proof: first });
		socket.receive({ type: "go", callId: "c2" });
		socket.receive({ type: "go", callId: "c9", proof: second });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(acted(calls)).toBe(0);
		socket.receive({ type: "go", callId: "c2", proof: second });
		expect(await result(socket, "c2")).toMatchObject({ status: "ok" });
		socket.receive({ type: "go", callId: "c2", proof: second });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(acted(calls)).toBe(1);
	});

	it("runs nothing when nobody confirms, or the go comes late or after sleep", async () => {
		vi.useFakeTimers();
		const { open, calls, advance } = setup();
		const socket = await open();
		socket.confirms = false;
		ask(socket, "c1");
		const first = await ready(socket, "c1");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await result(socket, "c1")).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		socket.receive({ type: "go", callId: "c1", proof: first });

		ask(socket, "c2");
		const second = await ready(socket, "c2");
		advance(10_000);
		socket.receive({ type: "go", callId: "c2", proof: second });
		expect(await result(socket, "c2")).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		await vi.advanceTimersByTimeAsync(20_000);
		expect(acted(calls)).toBe(0);
	});

	it("runs nothing from before a lost connection once it is back", async () => {
		vi.useFakeTimers();
		const { open, calls, cards } = setup();
		const socket = await open();
		socket.confirms = false;
		ask(socket, "c1");
		const proof = await ready(socket, "c1");
		socket.emit("close", 1006);
		await vi.advanceTimersByTimeAsync(2_000);
		const again = await open();
		expect(again).not.toBe(socket);
		again.receive({ type: "go", callId: "c1", proof });
		ask(again, "c1");
		await vi.advanceTimersByTimeAsync(20_000);
		expect(acted(calls)).toBe(0);
		ask(again, "c2");
		expect(await result(again, "c2")).toMatchObject({ status: "ok" });
		expect(cards.filter((card) => card.kind === "grant")).toHaveLength(2);
	});

	it("runs nothing when Stop, a cancel or the turn's end comes before the go", async () => {
		const { open, calls, lend } = setup();
		const socket = await open();
		socket.confirms = false;
		const ends = [
			() => lend.stopUse(),
			(callId: string) => socket.receive({ type: "cancel", callId }),
			() => socket.receive({ type: "turn-ended", sessionId: "s1", turnId: "t1" }),
		];
		for (const [i, end] of ends.entries()) {
			const callId = `c${i}`;
			ask(socket, callId);
			const proof = await ready(socket, callId);
			end(callId);
			socket.receive({ type: "go", callId, proof });
			expect(await result(socket, callId)).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		}
		expect(acted(calls)).toBe(0);
	});
});

describe("a grant and its turn", () => {
	const batch = { pid: 7, window_id: 1, steps: [{ scroll: { x: 1, y: 1 } }] };

	it("asks again in the next turn when nothing said that the last one ended", async () => {
		const { open, step, cards, lend } = setup();
		const socket = await open();
		const granted = () => cards.filter((card) => card.kind === "grant").length;
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		await step(socket, "c2", "scroll", { pid: 7, window_id: 1 });
		await step(socket, "c3", "run_steps", batch);
		expect(granted()).toBe(1);
		await step(socket, "c4", "scroll", { pid: 7, window_id: 1 }, "s1", "t2");
		expect(granted()).toBe(2);
		expect(socket.ofType("grant").map((m) => m.grant).filter((g) => (g as { turnId: string; state: string }).turnId === "t1").at(-1)).toMatchObject({ state: "ended" });
		await step(socket, "c5", "run_steps", batch, "s1", "t3");
		expect(granted()).toBe(3);
		expect(lend.grants().map((grant) => grant.turnId)).toEqual(["t3"]);
	});

	it("keeps the new turn's grant when the last turn's end comes late", async () => {
		const { open, step, cards } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 }, "s1", "t2");
		socket.receive({ type: "turn-ended", sessionId: "s1", turnId: "t1" });
		await step(socket, "c2", "scroll", { pid: 7, window_id: 1 }, "s1", "t2");
		expect(cards.filter((card) => card.kind === "grant")).toHaveLength(1);
	});

	it("drops an answer to the last turn's question once a new turn asks", async () => {
		const harness = setup();
		const answers: Array<(choice: GrantChoice) => void> = [];
		harness.deps.ask = vi.fn(() => new Promise<GrantChoice>((resolve) => { answers.push(resolve); }));
		const socket = await harness.open();
		const old = harness.step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		await vi.waitFor(() => expect(answers).toHaveLength(1));
		const next = harness.step(socket, "c2", "scroll", { pid: 7, window_id: 1 }, "s1", "t2");
		expect(await old).toMatchObject({ status: "failed", error: { code: "LOCAL_STOPPED" } });
		answers[0]("task");
		await vi.waitFor(() => expect(answers).toHaveLength(2));
		expect(harness.lend.grants()).toEqual([]);
		answers[1]("deny");
		expect(await next).toMatchObject({ status: "denied" });
		expect(harness.calls.filter((call) => (call.body as { tool: string }).tool === "scroll")).toHaveLength(0);
	});

	it("refuses a call that names no turn, and ends what the session was allowed", async () => {
		const { open, step, calls, lend } = setup();
		const socket = await open();
		await step(socket, "c1", "scroll", { pid: 7, window_id: 1 });
		const before = calls.length;
		expect(await step(socket, "c2", "scroll", { pid: 7, window_id: 1 }, "s1", "")).toMatchObject({ status: "failed" });
		expect(calls).toHaveLength(before);
		expect(lend.grants()).toEqual([]);
	});

	it("takes Allow once for a sign-in in that turn only", async () => {
		const { open, step } = setup({ answer: "once" });
		const socket = await open();
		await step(socket, "look", "get_window_state", { pid: 7, window_id: 1 });
		expect((await step(socket, "sign", "request_sign_in", { app: "Shop" }, "s1", "t2")).status).toBe("denied");
	});
});

describe("the connection", () => {
	afterEach(() => vi.useRealTimers());

	it("ends every grant when it closes, so none outlives its task", async () => {
		vi.useFakeTimers();
		const { sockets, step, open } = setup({ answer: "minutes" });
		const socket = await open();
		await step(socket, "c1", "get_window_state", { pid: 7, window_id: 1 });
		socket.emit("close", 1006);
		await vi.advanceTimersByTimeAsync(2_000);
		const again = await open();
		expect(sockets).toHaveLength(2);
		expect(again.ofType("hello")[0].grants).toEqual([]);
	});

	it("redials when the pings stop, and at once after sleep", async () => {
		vi.useFakeTimers();
		const { lend, sockets, open, advance, deps } = setup();
		deps.state = vi.fn();
		const socket = await open();
		for (let i = 0; i < 6; i++) {
			advance(25_000);
			socket.receive({ type: "ping" });
			await vi.advanceTimersByTimeAsync(25_000);
		}
		expect(sockets).toHaveLength(1);
		advance(100_000);
		await vi.advanceTimersByTimeAsync(25_000);
		expect(socket.closed).toBeDefined();
		expect(deps.state).toHaveBeenCalledWith("unreachable");
		expect(sockets).toHaveLength(2);
		const second = await open();
		advance(3_600_000);
		lend.wake();
		expect(second.closed).toBeDefined();
		lend.wake();
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets).toHaveLength(3);
		lend.dispose();
	});

	it("treats a refused key as a removed computer, and says when the key can't be read", async () => {
		vi.useFakeTimers();
		const { sockets, deps, lend } = setup();
		deps.state = vi.fn();
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		sockets[0].emit("error", new Error("Unexpected server response: 401"));
		sockets[0].emit("close", 1006);
		expect(deps.revoked).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sockets).toHaveLength(1);

		deps.device = async () => { throw Object.assign(new Error("unreadable"), { code: "CLOUD_LEND_KEY_UNREADABLE" }); };
		lend.update();
		await vi.advanceTimersByTimeAsync(0);
		expect(deps.state).toHaveBeenLastCalledWith("no-key");
		lend.dispose();
	});
});
