import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLOUD_ANALYTICS_SYNC_FILE, CloudAnalyticsOptOutSync } from "./cloud-analytics-opt-out";

const USER = "user_01HXJOURNEYTEST";
const OTHER = "user_01HXOTHERPERSON";

async function harness(options: { optedOut?: boolean; statuses?: Array<number | Error> } = {}) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-cloud-analytics-"));
	const stateFile = path.join(dir, CLOUD_ANALYTICS_SYNC_FILE);
	let optedOut = options.optedOut ?? false;
	const statuses = [...(options.statuses ?? [])];
	const sent: boolean[] = [];
	const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
	const send = vi.fn(async (value: boolean) => {
		sent.push(value);
		const next = statuses.shift() ?? 200;
		if (next instanceof Error) throw next;
		return next;
	});
	const sync = new CloudAnalyticsOptOutSync({
		stateFile,
		isOptedOut: () => optedOut,
		send,
		retryDelaysMs: [1_000, 5_000],
		setTimer: (run, ms) => {
			const timer = { run, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (handle) => {
			(handle as { cleared: boolean }).cleared = true;
		},
		warn: () => undefined,
	});
	const pendingTimers = () => timers.filter((timer) => !timer.cleared);
	const fireTimers = async () => {
		for (const timer of pendingTimers()) {
			timer.cleared = true;
			timer.run();
		}
		await sync.idle();
	};
	return {
		sync, send, sent, stateFile, pendingTimers, fireTimers,
		setOptedOut: (value: boolean) => {
			optedOut = value;
		},
		acknowledged: async () => JSON.parse(await readFile(stateFile, "utf8")) as unknown,
	};
}

describe("CloudAnalyticsOptOutSync", () => {
	it("sends PUT true at sign-in when the desktop is opted out, once", async () => {
		const h = await harness({ optedOut: true });
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: true });
		// A relaunch or token refresh with nothing new sends nothing.
		await h.sync.signedIn(USER);
		const relaunched = new CloudAnalyticsOptOutSync({ stateFile: h.stateFile, isOptedOut: () => true, send: h.send, warn: () => undefined });
		await relaunched.signedIn(USER);
		expect(h.sent).toEqual([true]);
	});

	it("sends every change of the switch while signed in", async () => {
		const h = await harness();
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([]);
		h.setOptedOut(true);
		await h.sync.toggled();
		h.setOptedOut(false);
		await h.sync.toggled();
		expect(h.sent).toEqual([true, false]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: false });
	});

	it("replays a failed send until it is acknowledged", async () => {
		const h = await harness({ optedOut: true, statuses: [new Error("fetch failed"), 503] });
		await h.sync.signedIn(USER, true);
		expect(h.pendingTimers().map((timer) => timer.ms)).toEqual([1_000]);
		await h.fireTimers();
		expect(h.pendingTimers().map((timer) => timer.ms)).toEqual([5_000]);
		await h.fireTimers();
		expect(h.sent).toEqual([true, true, true]);
		expect(h.pendingTimers()).toEqual([]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: true });
	});

	it("replays an unacknowledged opt-out at the next launch after the retries ran out", async () => {
		const h = await harness({ optedOut: true, statuses: [500, 500, 500] });
		await h.sync.signedIn(USER, true);
		await h.fireTimers();
		await h.fireTimers();
		expect(h.pendingTimers()).toEqual([]);
		expect(h.sent).toEqual([true, true, true]);
		const relaunched = new CloudAnalyticsOptOutSync({ stateFile: h.stateFile, isOptedOut: () => true, send: h.send, warn: () => undefined });
		await relaunched.signedIn(USER);
		expect(h.sent).toEqual([true, true, true, true]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: true });
	});

	it("ignores a control plane without the route until the next sign-in", async () => {
		const h = await harness({ optedOut: true, statuses: [404] });
		await expect(h.sync.signedIn(USER, true)).resolves.toBeUndefined();
		expect(h.pendingTimers()).toEqual([]);
		// No retry on a change or a token refresh of the same sign-in.
		h.setOptedOut(false);
		h.setOptedOut(true);
		await h.sync.toggled();
		await h.sync.signedIn(USER);
		expect(h.sent).toEqual([true]);
		// The next sign-in tries again.
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true, true]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: true });
	});

	it("sends nothing while signed out", async () => {
		const h = await harness({ optedOut: true });
		await h.sync.toggled();
		await h.sync.signedIn(USER, true);
		h.sync.signedOut();
		h.setOptedOut(false);
		await h.sync.toggled();
		expect(h.sent).toEqual([true]);
		// An invalid account id is never used.
		await h.sync.signedIn("not a user id", true);
		expect(h.sent).toEqual([true]);
	});

	it("does not overwrite another machine's opt-out with a desktop that was never opted out", async () => {
		const h = await harness({ optedOut: true });
		await h.sync.signedIn(USER, true);
		h.sync.signedOut();
		// Someone else signs in on this desktop with analytics on: their own
		// choice, made anywhere, stays as it is.
		h.setOptedOut(false);
		await h.sync.signedIn(OTHER, true);
		expect(h.sent).toEqual([true]);
		// The first person turning analytics back on here takes back what this
		// desktop sent for them.
		h.sync.signedOut();
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true, false]);
	});

	it("sends the newest value when the switch moves during a send", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-cloud-analytics-"));
		let optedOut = true;
		const sent: boolean[] = [];
		const sync = new CloudAnalyticsOptOutSync({
			stateFile: path.join(dir, CLOUD_ANALYTICS_SYNC_FILE),
			isOptedOut: () => optedOut,
			send: async (value) => {
				sent.push(value);
				// The person flips the switch back while the first PUT is out.
				if (sent.length === 1) optedOut = false;
				return 200;
			},
			warn: () => undefined,
		});
		await sync.signedIn(USER, true);
		await sync.toggled();
		expect(sent).toEqual([true, false]);
	});

	it("treats an unreadable record as nothing acknowledged", async () => {
		const h = await harness({ optedOut: true });
		await mkdir(path.dirname(h.stateFile), { recursive: true });
		await writeFile(h.stateFile, "{not json");
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true]);
		await expect(h.acknowledged()).resolves.toEqual({ userId: USER, optedOut: true });
	});
});
