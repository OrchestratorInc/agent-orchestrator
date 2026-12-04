import { describe, expect, it } from "vitest";
import { ATTENTION_HEARTBEAT_MS, ATTENTION_TTL_SECONDS, startAttentionReporter, type AttentionTarget } from "./desktop-attention-reporter";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness(initial = false, statusFor: (key: string) => number | undefined = () => 204) {
	const sent: { key: string; attended: boolean; ttlSeconds: number }[] = [];
	const forgot: string[] = [];
	let targets: AttentionTarget[] = [];
	const target = (key: string): AttentionTarget => ({
		key,
		report: async (body) => {
			sent.push({ key, ...body });
			return statusFor(key);
		},
		forget: async () => {
			forgot.push(key);
		},
	});
	let changeListener: ((attended: boolean) => void) | undefined;
	let targetsListener: (() => void) | undefined;
	let heartbeat: (() => void) | undefined;
	let heartbeatMs = 0;
	let resolveInitial: (value: boolean) => void = () => undefined;
	const initialAnswer = new Promise<boolean>((resolve) => {
		resolveInitial = resolve;
	});
	targets = [target("local")];
	const stop = startAttentionReporter({
		getAttended: () => initialAnswer,
		onAttendedChange: (listener) => {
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
		stop,
		answerInitial: async (value = initial) => {
			resolveInitial(value);
			await flush();
		},
		change: async (attended: boolean) => {
			changeListener?.(attended);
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
		heartbeatMs: () => heartbeatMs,
		listening: () => Boolean(changeListener || targetsListener || heartbeat),
	};
}

describe("desktop attention reporter", () => {
	it("reports the starting state only when attended", async () => {
		const idle = harness();
		await idle.answerInitial(false);
		expect(idle.sent).toEqual([]);

		const present = harness();
		await present.answerInitial(true);
		expect(present.sent).toEqual([{ key: "local", attended: true, ttlSeconds: ATTENTION_TTL_SECONDS }]);
	});

	it("tells every daemon at once when the person arrives and leaves", async () => {
		const h = harness();
		await h.answerInitial(false);
		await h.setTargets(["local", "remote-a", "remote-b"]);
		await h.change(true);
		await h.change(false);
		expect(h.sent.map(({ key, attended }) => `${key}:${attended}`)).toEqual([
			"local:true", "remote-a:true", "remote-b:true",
			"local:false", "remote-a:false", "remote-b:false",
		]);
	});

	it("renews the lease on the heartbeat only while attended", async () => {
		const h = harness();
		await h.answerInitial(true);
		expect(h.heartbeatMs()).toBe(ATTENTION_HEARTBEAT_MS);
		await h.beat();
		expect(h.sent.filter((item) => item.attended)).toHaveLength(2);
		await h.change(false);
		const count = h.sent.length;
		await h.beat();
		expect(h.sent).toHaveLength(count);
	});

	it("tells a newly connected remote host straight away", async () => {
		const h = harness();
		await h.answerInitial(true);
		await h.setTargets(["local", "remote-a"]);
		expect(h.sent.map((item) => item.key)).toEqual(["local", "remote-a"]);
	});

	it("ignores a starting answer that arrives after a change", async () => {
		const h = harness();
		await h.change(true);
		await h.answerInitial(false);
		expect(h.sent.map((item) => item.attended)).toEqual([true]);
	});

	it("stops sending to a daemon too old for the route until it reconnects", async () => {
		const h = harness(true, (key) => (key === "old" ? 404 : 204));
		await h.answerInitial(true);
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
		await h.answerInitial(true);
		await h.setTargets(["local", "remote-a"]);
		h.stop();
		expect(h.forgot).toEqual(["local", "remote-a"]);
		expect(h.listening()).toBe(false);
		h.stop();
		expect(h.forgot).toHaveLength(2);
	});

	it("does not send leases it never held when stopped", async () => {
		const h = harness();
		await h.answerInitial(false);
		h.stop();
		expect(h.forgot).toEqual([]);
	});
});
