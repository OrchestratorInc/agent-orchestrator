// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { Attention } from "../../shared/attention";
import { ATTENTION_HEARTBEAT_MS, ATTENTION_REQUEST_TIMEOUT_MS, ATTENTION_TTL_SECONDS, startAttentionReporter, withAttentionDeadline, type AttentionNotifications, type AttentionReport, type AttentionTarget } from "./desktop-attention-reporter";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

type Respond = (key: string, body: { attended: boolean }) => number | undefined | Promise<number | undefined>;

function harness(initial: Attention = "away", respond: Respond = () => 204) {
	const sent: ({ key: string } & AttentionReport)[] = [];
	// What this desktop shows of each daemon's notifications; absent shows every one.
	const shows = new Map<string, AttentionNotifications>();
	const forgot: string[] = [];
	// What each daemon has applied, in arrival order.
	const applied: string[] = [];
	let targets: AttentionTarget[] = [];
	const target = (key: string): AttentionTarget => ({
		key,
		notifications: () => shows.get(key),
		report: async (body) => {
			sent.push({ key, ...body });
			const status = await respond(key, body);
			applied.push(`${key}:${body.attended}`);
			return status;
		},
		forget: async () => {
			forgot.push(key);
			applied.push(`${key}:forget`);
		},
	});
	let changeListener: ((attention: Attention) => void) | undefined;
	let targetsListener: (() => void) | undefined;
	let notificationsListener: (() => void) | undefined;
	let heartbeat: (() => void) | undefined;
	let heartbeatMs = 0;
	let resolveInitial: (value: Attention) => void = () => undefined;
	const initialAnswer = new Promise<Attention>((resolve) => {
		resolveInitial = resolve;
	});
	targets = [target("local")];
	const stop = startAttentionReporter({
		getAttention: () => initialAnswer,
		onAttentionChange: (listener) => {
			changeListener = listener;
			return () => {
				changeListener = undefined;
			};
		},
		targets: () => targets,
		onTargetsChange: (listener) => {
			targetsListener = listener;
			return () => {
				targetsListener = undefined;
			};
		},
		onNotificationsChange: (listener) => {
			notificationsListener = listener;
			return () => {
				notificationsListener = undefined;
			};
		},
		setInterval: (callback, ms) => {
			heartbeat = callback;
			heartbeatMs = ms;
			return 1;
		},
		clearInterval: () => {
			heartbeat = undefined;
		},
	});
	return {
		sent,
		forgot,
		applied,
		stop,
		answerInitial: async (value = initial) => {
			resolveInitial(value);
			await flush();
		},
		change: async (attention: Attention) => {
			changeListener?.(attention);
			await flush();
		},
		setTargets: async (keys: string[]) => {
			targets = keys.map(target);
			targetsListener?.();
			await flush();
		},
		beat: async () => {
			heartbeat?.();
			await flush();
		},
		setShows: async (key: string, value: AttentionNotifications | undefined) => {
			if (value) shows.set(key, value);
			else shows.delete(key);
			notificationsListener?.();
			await flush();
		},
		heartbeatMs: () => heartbeatMs,
		listening: () => Boolean(changeListener || targetsListener || notificationsListener || heartbeat),
	};
}

describe("desktop attention reporter", () => {
	it("reports the starting state only when attended", async () => {
		const idle = harness();
		await idle.answerInitial("away");
		expect(idle.sent).toEqual([]);

		const present = harness();
		await present.answerInitial("app");
		expect(present.sent).toEqual([{ key: "local", attended: true, atComputer: true, ttlSeconds: ATTENTION_TTL_SECONDS }]);
	});

	it("tells every daemon at once when the person arrives and leaves", async () => {
		const h = harness();
		await h.answerInitial("away");
		await h.setTargets(["local", "remote-a", "remote-b"]);
		await h.change("app");
		await h.change("away");
		expect(h.sent.map(({ key, attended }) => `${key}:${attended}`)).toEqual([
			"local:true", "remote-a:true", "remote-b:true",
			"local:false", "remote-a:false", "remote-b:false",
		]);
	});

	it("renews the lease on the heartbeat only while attended", async () => {
		const h = harness();
		await h.answerInitial("app");
		expect(h.heartbeatMs()).toBe(ATTENTION_HEARTBEAT_MS);
		await h.beat();
		expect(h.sent.filter((item) => item.attended)).toHaveLength(2);
		await h.change("away");
		const count = h.sent.length;
		await h.beat();
		expect(h.sent).toHaveLength(count);
	});

	it("tells a newly connected remote host straight away", async () => {
		const h = harness();
		await h.answerInitial("app");
		await h.setTargets(["local", "remote-a"]);
		expect(h.sent.map((item) => item.key)).toEqual(["local", "remote-a"]);
	});

	it("keeps the lease, but not as attended, while the person uses another app", async () => {
		const h = harness();
		await h.answerInitial("app");
		await h.change("computer");
		h.beat();
		await flush();
		expect(h.sent.map(({ attended, atComputer }) => [attended, atComputer])).toEqual([[true, true], [false, true], [false, true]]);
	});

	it("ignores a starting answer that arrives after a change", async () => {
		const h = harness();
		await h.change("app");
		await h.answerInitial("away");
		expect(h.sent.map((item) => item.attended)).toEqual([true]);
	});

	it("stops sending to a daemon too old for the route until it reconnects", async () => {
		const h = harness("app", (key) => (key === "old" ? 404 : 204));
		await h.answerInitial("app");
		await h.setTargets(["local", "old"]);
		await h.beat();
		await h.beat();
		expect(h.sent.filter((item) => item.key === "old")).toHaveLength(1);
		expect(h.sent.filter((item) => item.key === "local")).toHaveLength(3);
		// Gone, then back (an update, a new address): asked again.
		await h.setTargets(["local"]);
		await h.setTargets(["local", "old"]);
		expect(h.sent.filter((item) => item.key === "old")).toHaveLength(2);
	});

	it("ends every lease when stopped while attended, and stops listening", async () => {
		const h = harness();
		await h.answerInitial("app");
		await h.setTargets(["local", "remote-a"]);
		h.stop();
		await flush();
		expect(h.forgot).toEqual(["local", "remote-a"]);
		expect(h.listening()).toBe(false);
		h.stop();
		await flush();
		expect(h.forgot).toHaveLength(2);
	});

	it("does not send leases it never held when stopped", async () => {
		const h = harness();
		await h.answerInitial("away");
		h.stop();
		expect(h.forgot).toEqual([]);
	});

	it("sends one daemon's reports in order, so a late attended cannot revive the lease", async () => {
		let release: (status: number) => void = () => undefined;
		const slowFirst = new Promise<number>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const h = harness("away", () => (++calls === 1 ? slowFirst : 204));
		await h.answerInitial("away");
		await h.change("app");
		await h.change("away");
		// The "not attended" waits until the slow "attended" is answered.
		expect(h.sent.map((item) => item.attended)).toEqual([true]);
		release(204);
		await flush();
		await flush();
		expect(h.applied).toEqual(["local:true", "local:false"]);
	});

	it("ends the lease after any report still in flight", async () => {
		let release: (status: number) => void = () => undefined;
		const slow = new Promise<number>((resolve) => {
			release = resolve;
		});
		const h = harness("app", () => slow);
		await h.answerInitial("app");
		h.stop();
		await flush();
		expect(h.forgot).toEqual([]);
		release(204);
		await flush();
		await flush();
		expect(h.applied).toEqual(["local:true", "local:forget"]);
	});

	it("ignores a 404 from a connection that has since been replaced", async () => {
		let releaseOld: (status: number) => void = () => undefined;
		const oldAnswer = new Promise<number>((resolve) => {
			releaseOld = resolve;
		});
		let remoteCalls = 0;
		const h = harness("app", (key) => (key === "remote" && ++remoteCalls === 1 ? oldAnswer : 204));
		await h.answerInitial("app");
		await h.setTargets(["local", "remote"]);
		// The host drops and reconnects (now up to date) while the old request hangs.
		await h.setTargets(["local"]);
		await h.setTargets(["local", "remote"]);
		expect(h.sent.filter((item) => item.key === "remote")).toHaveLength(2);
		releaseOld(404);
		await flush();
		await h.beat();
		expect(h.sent.filter((item) => item.key === "remote")).toHaveLength(3);
	});

	it("says what this desktop shows of each daemon's notifications", async () => {
		const h = harness();
		await h.answerInitial("away");
		await h.setTargets(["local", "remote-a"]);
		await h.setShows("remote-a", { enabled: false, mutedKinds: [] });
		// Not attended: nothing held, so nothing to update.
		expect(h.sent).toEqual([]);
		await h.change("app");
		expect(h.sent).toEqual([
			{ key: "local", attended: true, atComputer: true, ttlSeconds: ATTENTION_TTL_SECONDS },
			{ key: "remote-a", attended: true, atComputer: true, ttlSeconds: ATTENTION_TTL_SECONDS, notifications: { enabled: false, mutedKinds: [] } },
		]);
	});

	it("tells every daemon at once when what the desktop shows changes while attended", async () => {
		const h = harness();
		await h.answerInitial("app");
		await h.setShows("local", { enabled: true, mutedKinds: ["pr_merged"] });
		expect(h.sent).toEqual([
			{ key: "local", attended: true, atComputer: true, ttlSeconds: ATTENTION_TTL_SECONDS },
			{ key: "local", attended: true, atComputer: true, ttlSeconds: ATTENTION_TTL_SECONDS, notifications: { enabled: true, mutedKinds: ["pr_merged"] } },
		]);
	});
});

describe("withAttentionDeadline", () => {
	it("aborts a request nobody answers and settles, so the next one can go", async () => {
		vi.useFakeTimers();
		try {
			let aborted = false;
			const stalled = withAttentionDeadline((signal) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise<number>(() => undefined);
			});
			const settled = expect(stalled).rejects.toThrow("timed out");
			await vi.advanceTimersByTimeAsync(ATTENTION_REQUEST_TIMEOUT_MS);
			await settled;
			expect(aborted).toBe(true);
			expect(ATTENTION_REQUEST_TIMEOUT_MS).toBeLessThan(ATTENTION_TTL_SECONDS * 1000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("passes a prompt answer through", async () => {
		await expect(withAttentionDeadline(async () => 204)).resolves.toBe(204);
	});

	it("lets a report queued behind one that timed out go out", async () => {
		let calls = 0;
		const h = harness("away", () => (++calls === 1 ? Promise.reject(new Error("attention request timed out")) : 204));
		await h.answerInitial("away");
		await h.change("app");
		await h.change("away");
		await flush();
		expect(h.sent.map((item) => item.attended)).toEqual([true, false]);
		expect(h.applied).toEqual(["local:false"]);
	});
});

