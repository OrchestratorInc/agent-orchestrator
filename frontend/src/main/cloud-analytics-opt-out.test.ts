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
	// The account each send was for, in order.
	const sentTo: string[] = [];
	const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
	const send = vi.fn(async (value: boolean, userId: string) => {
		sent.push(value);
		sentTo.push(userId);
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
		sync, send, sent, sentTo, stateFile, pendingTimers, fireTimers,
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: false } });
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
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
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
	});

	it("keeps what each account was sent, so another account signing in does not erase it", async () => {
		const h = await harness({ optedOut: true });
		await h.sync.signedIn(USER, true);
		await h.sync.signedIn(OTHER, true);
		// Analytics back on while the second account is signed in.
		h.setOptedOut(false);
		await h.sync.toggled();
		// The first account was told it opted out here, so it is told it opted
		// back in when it signs in again.
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true, true, false, false]);
		expect(h.sentTo).toEqual([USER, OTHER, OTHER, USER]);
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: false, [OTHER]: false } });
	});

	it("keeps a bounded number of accounts, newest last", async () => {
		const h = await harness({ optedOut: true });
		for (let i = 0; i < 40; i += 1) await h.sync.signedIn(`user_${i}`, true);
		const { accounts } = (await h.acknowledged()) as { accounts: Record<string, boolean> };
		expect(Object.keys(accounts)).toHaveLength(32);
		expect(accounts.user_39).toBe(true);
		expect(accounts.user_0).toBeUndefined();
	});

	it("arms no retry for an account that signed out while its send was out", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-cloud-analytics-"));
		let fail: ((error: Error) => void) | undefined;
		const timers: number[] = [];
		const sync = new CloudAnalyticsOptOutSync({
			stateFile: path.join(dir, CLOUD_ANALYTICS_SYNC_FILE),
			isOptedOut: () => true,
			send: () => new Promise<number>((_resolve, reject) => {
				fail = reject;
			}),
			setTimer: (_run, ms) => timers.push(ms),
			clearTimer: () => undefined,
			warn: () => undefined,
		});
		const pending = sync.signedIn(USER, true);
		await vi.waitFor(() => expect(fail).toBeDefined());
		sync.signedOut();
		fail?.(new Error("fetch failed"));
		await pending;
		expect(timers).toEqual([]);
	});

	it("never sends for the previous account when the new one cannot be named", async () => {
		const h = await harness();
		await h.sync.signedIn(USER, true);
		await h.sync.signedIn("not a user id");
		h.setOptedOut(true);
		await h.sync.toggled();
		expect(h.sent).toEqual([]);
	});

	it("waits for the next sign-in after a refusal that sending again cannot change", async () => {
		const h = await harness({ optedOut: true, statuses: [403] });
		await h.sync.signedIn(USER, true);
		expect(h.pendingTimers()).toEqual([]);
		// Not on a token refresh or a change of the same sign-in.
		await h.sync.signedIn(USER);
		h.setOptedOut(false);
		h.setOptedOut(true);
		await h.sync.toggled();
		expect(h.sent).toEqual([true]);
		await h.sync.signedIn(USER, true);
		expect(h.sent).toEqual([true, true]);
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
	});

	it("still replays a rate limit or an expired token", async () => {
		const h = await harness({ optedOut: true, statuses: [429, 401] });
		await h.sync.signedIn(USER, true);
		expect(h.pendingTimers().map((timer) => timer.ms)).toEqual([1_000]);
		await h.fireTimers();
		expect(h.pendingTimers().map((timer) => timer.ms)).toEqual([5_000]);
		await h.fireTimers();
		expect(h.sent).toEqual([true, true, true]);
		await expect(h.acknowledged()).resolves.toEqual({ accounts: { [USER]: true } });
	});
});
