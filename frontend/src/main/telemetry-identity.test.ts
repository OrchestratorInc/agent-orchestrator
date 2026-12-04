import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TELEMETRY_OPT_OUT_FILE, TELEMETRY_SHARE_IDENTITY_FILE, TelemetryIdentityController } from "./telemetry-identity";

const ORIGIN = "http://127.0.0.1:4010";

async function controller(fetcher = vi.fn(async () => new Response(null, { status: 204 })), origin: string | null = ORIGIN) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	const broadcast = vi.fn();
	return { dir, fetcher, broadcast, ctl: new TelemetryIdentityController(dir, () => origin, fetcher as never, broadcast) };
}

describe("TelemetryIdentityController opt-out", () => {
	it("writes and clears the marker the daemon reads, and broadcasts", async () => {
		const { dir, ctl, broadcast } = await controller();
		expect(ctl.isOptedOut()).toBe(false);
		await ctl.setOptedOut(true);
		expect(ctl.isOptedOut()).toBe(true);
		await expect(stat(path.join(dir, TELEMETRY_OPT_OUT_FILE))).resolves.toBeTruthy();
		await ctl.setOptedOut(false);
		expect(ctl.isOptedOut()).toBe(false);
		expect(broadcast.mock.calls).toEqual([[true], [false]]);
		await expect(readFile(path.join(dir, TELEMETRY_OPT_OUT_FILE))).rejects.toThrow();
	});
});

describe("TelemetryIdentityController plan hand-off", () => {
	it("posts a plan-only body, replays it to a restarted daemon, and stops on an older daemon's 400", async () => {
		const { ctl, fetcher } = await controller();
		const bodies = () => fetcher.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string) as { plan: string; sequence: number });
		await ctl.setPlan("pro");
		await ctl.setPlan("pro");
		expect(bodies().map((body) => body.plan)).toEqual(["pro"]);
		ctl.invalidate();
		await ctl.flush();
		expect(bodies().map((body) => body.plan)).toEqual(["pro", "pro"]);
		fetcher.mockResolvedValue(new Response(null, { status: 400 }));
		await ctl.setPlan("free");
		await ctl.flush();
		expect(bodies().map((body) => body.plan)).toEqual(["pro", "pro", "free"]);
		// A failed send is retried by the next setPlan with the same plan.
		fetcher.mockResolvedValueOnce(new Response(null, { status: 500 }));
		await ctl.setPlan("pro");
		fetcher.mockResolvedValue(new Response(null, { status: 204 }));
		await ctl.setPlan("pro");
		await ctl.setPlan("pro");
		expect(bodies().map((body) => body.plan)).toEqual(["pro", "pro", "free", "pro", "pro"]);
		// Plan-only: never a cloudUserId; strictly increasing sequences.
		expect(bodies().every((body) => !("cloudUserId" in body))).toBe(true);
		const sequences = bodies().map((body) => body.sequence);
		expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
		expect(new Set(sequences).size).toBe(5);
	});
});

describe("TelemetryIdentityController plan hand-off across a daemon restart", () => {
	it("ignores a late acknowledgment from a daemon that left ready", async () => {
		let answer: (response: Response) => void = () => undefined;
		const fetcher = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
		const { ctl } = await controller(fetcher as never);
		const pending = ctl.setPlan("pro");
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		ctl.invalidate();
		answer(new Response(null, { status: 204 }));
		await pending;
		const replay = ctl.flush();
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
		answer(new Response(null, { status: 204 }));
		await replay;
	});
});

describe("TelemetryIdentityController cloud user hand-off", () => {
	it("does not send a launch-time sign-out before the renderer resolves its session", async () => {
		const { ctl, fetcher } = await controller();
		ctl.invalidate();
		await ctl.flush();
		expect(fetcher).not.toHaveBeenCalled();
		expect(await ctl.setCloudUser("user_A")).toBe(true);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).cloudUserId).toBe("user_A");
	});

	it("posts only the user id to the loopback daemon", async () => {
		const { ctl, fetcher } = await controller();
		await ctl.setCloudUser("user_01HABC");
		const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`${ORIGIN}/internal/telemetry/identity`);
		expect(JSON.parse(init.body as string)).toEqual({ cloudUserId: "user_01HABC", sequence: expect.any(Number) });
	});

	it("clears on sign-out and rejects email-shaped ids", async () => {
		const { ctl, fetcher } = await controller();
		await ctl.setCloudUser(null);
		expect(JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ cloudUserId: "", sequence: expect.any(Number) });
		await expect(ctl.setCloudUser("a@b.com")).rejects.toThrow();
	});

	it("retries on flush when the daemon was not ready, and stops after success", async () => {
		const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
		let origin: string | null = null;
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => origin, fetcher as never);
		await ctl.setCloudUser("user_1");
		expect(fetcher).not.toHaveBeenCalled();
		origin = ORIGIN;
		await ctl.flush();
		await ctl.flush();
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("replays the user to a restarted daemon, even on the same port", async () => {
		const { ctl, fetcher } = await controller();
		await ctl.setCloudUser("user_1");
		await ctl.flush(); // ready again, nothing changed: no replay
		expect(fetcher).toHaveBeenCalledTimes(1);

		ctl.invalidate(); // daemon left ready (restart)
		await ctl.flush(); // same origin comes back
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(JSON.parse((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ cloudUserId: "user_1", sequence: expect.any(Number) });
	});

	it("a response from the invalidated daemon cannot mark the new daemon as synced", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const fetcher = vi.fn(async () => {
			if (fetcher.mock.calls.length === 1) await gate; // daemon A's request hangs
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		const setUser = ctl.setCloudUser("user_1"); // in flight to daemon A
		await new Promise((resolve) => setTimeout(resolve, 0));
		ctl.invalidate(); // A leaves ready
		release(); // A's late 204 arrives before daemon B is ready
		await setUser;
		await ctl.flush(); // B ready: must still replay the user
		expect(fetcher).toHaveBeenCalledTimes(2);
		await ctl.flush(); // and B is now synced
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("never lets an older user's request land after a newer one: the daemon ends on the latest", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let started!: () => void;
		const firstStarted = new Promise<void>((resolve) => (started = resolve));
		// A fake daemon that records the order identities were committed in.
		const committed: string[] = [];
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			const user = JSON.parse(init.body as string).cloudUserId as string;
			if (fetcher.mock.calls.length === 1) {
				started();
				await gate; // user_1's request hangs in flight
			}
			committed.push(user);
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		const first = ctl.setCloudUser("user_1");
		await firstStarted; // user_1's request is genuinely in flight before user_2 arrives
		const second = ctl.setCloudUser("user_2");
		await Promise.resolve();
		expect(fetcher).toHaveBeenCalledTimes(1); // user_2 waits its turn
		release();
		await Promise.all([first, second]);

		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(committed).toEqual(["user_1", "user_2"]);
		await ctl.flush(); // already synced to user_2: nothing more to send
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("a request delayed past the timeout cannot overwrite a newer identity on the daemon", async () => {
		// A fake daemon that enforces the same rule as the real route: refuse a
		// sequence older than the newest one applied.
		let daemonUser = "";
		let lastSeq = 0;
		const deliver = (init: RequestInit): Response => {
			const body = JSON.parse(init.body as string) as { cloudUserId: string; sequence: number };
			if (body.sequence < lastSeq) return new Response(null, { status: 409 });
			lastSeq = body.sequence;
			daemonUser = body.cloudUserId;
			return new Response(null, { status: 204 });
		};
		let deliverLate!: () => void;
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			if (fetcher.mock.calls.length === 1) {
				// The client gives up (timeout) but the request is still on its way.
				deliverLate = () => void deliver(init);
				throw new Error("aborted");
			}
			return deliver(init);
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		await ctl.setCloudUser("user_A"); // times out client side
		await ctl.setCloudUser("user_B"); // commits on the daemon
		expect(daemonUser).toBe("user_B");
		deliverLate(); // A finally reaches the daemon
		expect(daemonUser).toBe("user_B"); // the daemon refused it
		await ctl.flush(); // B was acknowledged: nothing to correct
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("stamps strictly increasing sequence numbers", async () => {
		const { ctl, fetcher } = await controller();
		await ctl.setCloudUser("user_A");
		await ctl.setCloudUser("user_B");
		await ctl.setCloudUser(null);
		const seqs = fetcher.mock.calls.map((c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string).sequence as number);
		expect(seqs).toHaveLength(3);
		expect(seqs[1]).toBeGreaterThan(seqs[0]);
		expect(seqs[2]).toBeGreaterThan(seqs[1]);
	});

	it("a queued hand-off sends the newest state, so a stale one is never replayed", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let started!: () => void;
		const firstStarted = new Promise<void>((resolve) => (started = resolve));
		const committed: string[] = [];
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			const user = JSON.parse(init.body as string).cloudUserId as string;
			if (fetcher.mock.calls.length === 1) {
				started();
				await gate;
			}
			committed.push(user);
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		const a = ctl.setCloudUser("user_A");
		await firstStarted; // A is in flight; B and the sign-out queue behind it
		const b = ctl.setCloudUser("user_B");
		const out = ctl.setCloudUser(null);
		release();
		await Promise.all([a, b, out]);

		// A went out first; B was superseded before its turn, so only the newest
		// state (signed out) follows.
		expect(committed).toEqual(["user_A", ""]);
	});

	it("refuses a non-loopback origin", async () => {
		const { ctl, fetcher } = await controller(undefined, "http://example.com:4010");
		await ctl.setCloudUser("user_1");
		expect(fetcher).not.toHaveBeenCalled();
		expect(await ctl.githubIdentity()).toEqual({ login: null, signedIn: false });
	});
});

describe("TelemetryIdentityController githubIdentity", () => {
	it("reads the daemon-resolved login when sharing is on", async () => {
		const fetcher = vi.fn(async () => new Response(JSON.stringify({ githubLogin: "octocat", githubSignedIn: true }), { status: 200 }));
		const { ctl } = await controller(fetcher);
		expect(await ctl.githubIdentity()).toEqual({ login: "octocat", signedIn: true });
		expect((fetcher.mock.calls[0] as unknown as [string])[0]).toBe(`${ORIGIN}/api/v1/telemetry/identity`);
	});

	it("reports sign-in without a login while sharing is off", async () => {
		const fetcher = vi.fn(async () => new Response(JSON.stringify({ githubSignedIn: true }), { status: 200 }));
		expect(await (await controller(fetcher)).ctl.githubIdentity()).toEqual({ login: null, signedIn: true });
	});

	it("is empty when unresolved or the daemon is down", async () => {
		const none = { login: null, signedIn: false };
		expect(await (await controller(vi.fn(async () => new Response("{}", { status: 200 })))).ctl.githubIdentity()).toEqual(none);
		expect(await (await controller(vi.fn(async () => { throw new Error("down"); }))).ctl.githubIdentity()).toEqual(none);
	});
});

describe("TelemetryIdentityController GitHub username sharing", () => {
	it("is off by default and writes and clears the marker the daemon reads", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const broadcastShare = vi.fn();
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, vi.fn() as never, vi.fn(), broadcastShare);
		expect(ctl.isSharingIdentity()).toBe(false);
		expect(await ctl.setShareIdentity(true)).toBe(true);
		expect(ctl.isSharingIdentity()).toBe(true);
		await expect(stat(path.join(dir, TELEMETRY_SHARE_IDENTITY_FILE))).resolves.toBeTruthy();
		await ctl.setShareIdentity(false);
		expect(ctl.isSharingIdentity()).toBe(false);
		await expect(readFile(path.join(dir, TELEMETRY_SHARE_IDENTITY_FILE))).rejects.toThrow();
		expect(broadcastShare.mock.calls).toEqual([[true], [false]]);
	});
});

describe("TelemetryIdentityController acknowledgement", () => {
	it("acknowledges only a 2xx from the daemon", async () => {
		const ok = await controller();
		expect(await ok.ctl.setCloudUser("user_A")).toBe(true);
		const failing = await controller(vi.fn(async () => new Response(null, { status: 500 })));
		expect(await failing.ctl.setCloudUser("user_A")).toBe(false);
		const unreachable = await controller(vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
		expect(await unreachable.ctl.setCloudUser("user_A")).toBe(false);
		const noDaemon = await controller(undefined, null);
		expect(await noDaemon.ctl.setCloudUser("user_A")).toBe(false);
		// An older daemon without the route cannot record a binding either.
		const old = await controller(vi.fn(async () => new Response(null, { status: 404 })));
		expect(await old.ctl.setCloudUser("user_A")).toBe("unsupported");
	});

	it("A unavailable, sign-out, recovery: the daemon ends signed out and A was never acknowledged", async () => {
		let daemonUp = false;
		let daemonUser = "";
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			if (!daemonUp) return new Response(null, { status: 500 });
			daemonUser = JSON.parse(init.body as string).cloudUserId;
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		expect(await ctl.setCloudUser("user_A")).toBe(false); // renderer must not identify
		expect(await ctl.setCloudUser(null)).toBe(false); // still down
		daemonUp = true;
		await ctl.flush(); // recovery replays the newest state only
		expect(daemonUser).toBe("");
	});

	it("a superseded call is not acknowledged even if the daemon accepted its state", async () => {
		let releaseResponse!: () => void;
		const held = new Promise<void>((resolve) => (releaseResponse = resolve));
		let applied!: () => void;
		const aApplied = new Promise<void>((resolve) => (applied = resolve));
		let daemonUser = "";
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			daemonUser = JSON.parse(init.body as string).cloudUserId; // the daemon applies the state...
			if (fetcher.mock.calls.length === 1) {
				applied();
				await held; // ...but A's response is still on its way back
			}
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		const first = ctl.setCloudUser("user_A");
		await aApplied;
		expect(daemonUser).toBe("user_A");
		const second = ctl.setCloudUser("user_B"); // supersedes A while A's response is held
		releaseResponse();

		expect(await first).toBe(false); // A's late 204 must not count: the state moved on
		expect(await second).toBe(true);
		expect(daemonUser).toBe("user_B");
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("pending anonymous request, A sign-in, sign-out before the queue drains: A is never acknowledged", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let started!: () => void;
		const firstStarted = new Promise<void>((resolve) => (started = resolve));
		const sent: string[] = [];
		const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
			if (fetcher.mock.calls.length === 1) {
				started();
				await gate; // the anonymous request is still in flight
			}
			sent.push(JSON.parse(init.body as string).cloudUserId);
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, fetcher as never);

		const anonymous = ctl.setCloudUser(null);
		await firstStarted;
		const signIn = ctl.setCloudUser("user_A"); // queued behind it
		const signOut = ctl.setCloudUser(null); // replaces A before the queue drains
		release();

		expect(await anonymous).toBe(false);
		expect(await signIn).toBe(false); // the renderer must not identify A
		expect(await signOut).toBe(true);
		expect(sent).toEqual(["", ""]); // the original request, then only the newest state
		expect(sent).not.toContain("user_A");
	});
});

describe("TelemetryIdentityController across app restarts", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("a new controller whose clock is behind the daemon's sequence catches up instead of being refused", async () => {
		// A daemon that outlived the previous app process and enforces ordering.
		let daemonUser = "";
		let lastSeq = 0;
		const daemon = vi.fn(async (_url: string, init: RequestInit) => {
			const body = JSON.parse(init.body as string) as { cloudUserId: string; sequence: number };
			if (body.sequence < lastSeq) {
				return new Response(JSON.stringify({ code: "STALE_TELEMETRY_IDENTITY", details: { lastSequence: lastSeq } }), { status: 409 });
			}
			lastSeq = body.sequence;
			daemonUser = body.cloudUserId;
			return new Response(null, { status: 204 });
		});
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));

		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
		const before = new TelemetryIdentityController(dir, () => ORIGIN, daemon as never);
		expect(await before.setCloudUser("user_A")).toBe(true);
		expect(daemonUser).toBe("user_A");

		// Electron restarts after the system clock was corrected backward.
		vi.setSystemTime(new Date("2026-10-14T11:00:00Z"));
		const after = new TelemetryIdentityController(dir, () => ORIGIN, daemon as never);
		expect(await after.setCloudUser("user_B")).toBe(true);
		expect(daemonUser).toBe("user_B");
		expect(daemon).toHaveBeenCalledTimes(3); // A, B refused, B accepted
		await after.flush(); // acknowledged: nothing left to send
		expect(daemon).toHaveBeenCalledTimes(3);
	});

	it("gives up quietly when the 409 carries no usable sequence", async () => {
		const { ctl, fetcher } = await controller(vi.fn(async () => new Response("{}", { status: 409 })));
		expect(await ctl.setCloudUser("user_A")).toBe(false);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});

describe("TelemetryIdentityController sign-out without the daemon", () => {
	it("retires the binding itself, rotating the anonymous ID first", async () => {
		const { mkdir, writeFile, access } = await import("node:fs/promises");
		// The daemon is down: nothing answers the hand-off.
		const { ctl, dir } = await controller(vi.fn(async () => { throw new Error("connection refused"); }));
		await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");
		await writeFile(path.join(dir, "telemetry_anonymous_id"), "anon_linked\n");
		await mkdir(path.join(dir, "telemetry"), { recursive: true });
		await writeFile(path.join(dir, "telemetry", "cli-usage-daily.json"), "{}\n");

		expect(await ctl.setCloudUser(null)).toBe(false);

		await expect(access(path.join(dir, "telemetry_bound_user"))).rejects.toThrow();
		await expect(access(path.join(dir, "telemetry", "cli-usage-daily.json"))).rejects.toThrow();
		const anonymous = (await readFile(path.join(dir, "telemetry_anonymous_id"), "utf8")).trim();
		expect(anonymous).toMatch(/^anon_[0-9a-f-]{36}$/);
		expect(anonymous).not.toBe("anon_linked");
	});

	it("leaves an unbound install's anonymous ID alone", async () => {
		const { writeFile } = await import("node:fs/promises");
		const { ctl, dir } = await controller();
		await writeFile(path.join(dir, "telemetry_anonymous_id"), "anon_unlinked\n");
		await ctl.setCloudUser(null);
		expect((await readFile(path.join(dir, "telemetry_anonymous_id"), "utf8")).trim()).toBe("anon_unlinked");
	});
});

describe("TelemetryIdentityController sign-out then sign-in", () => {
	it("never removes the binding of an account that signed in after the sign-out", async () => {
		const { writeFile, access } = await import("node:fs/promises");
		const { ctl, dir } = await controller();
		await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");
		const signOut = ctl.setCloudUser(null);
		const signIn = ctl.setCloudUser("user_B");
		// The daemon records B's binding when it applies B's hand-off.
		await writeFile(path.join(dir, "telemetry_bound_user"), "user_B\n");
		await Promise.all([signOut, signIn]);
		await expect(access(path.join(dir, "telemetry_bound_user"))).resolves.toBeUndefined();
	});
});

describe("TelemetryIdentityController after the app quit mid sign-out", () => {
  it("a fresh controller retires a binding the daemon never cleared", async () => {
    const { writeFile, access } = await import("node:fs/promises");
    const { dir } = await controller(vi.fn(async () => { throw new Error("connection refused"); }));
    // Left behind: signed out while the daemon was down, then the app quit.
    await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");
    await writeFile(path.join(dir, "telemetry_anonymous_id"), "anon_linked\n");
    const relaunched = new TelemetryIdentityController(dir, () => null);
    await relaunched.retireSignedOutBinding();
    await expect(access(path.join(dir, "telemetry_bound_user"))).rejects.toThrow();
    expect((await readFile(path.join(dir, "telemetry_anonymous_id"), "utf8")).trim()).not.toBe("anon_linked");
  });
});

describe("TelemetryIdentityController marker write ordering", () => {
	it("lets the last of overlapping identity requests decide the marker and the broadcast", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const share = vi.fn();
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, vi.fn() as never, vi.fn(), share);
		// Enable then disable without awaiting: the enable's mkdir must not let it land last.
		await Promise.all([ctl.setShareIdentity(true), ctl.setShareIdentity(false)]);
		expect(ctl.isSharingIdentity()).toBe(false);
		expect(share.mock.calls).toEqual([[true], [false]]);
		await Promise.all([ctl.setShareIdentity(false), ctl.setShareIdentity(true)]);
		expect(ctl.isSharingIdentity()).toBe(true);
		expect(share.mock.calls.at(-1)).toEqual([true]);
	});

	it("orders opt-out writes the same way", async () => {
		const { ctl, broadcast } = await controller();
		await Promise.all([ctl.setOptedOut(true), ctl.setOptedOut(false)]);
		expect(ctl.isOptedOut()).toBe(false);
		expect(broadcast.mock.calls).toEqual([[true], [false]]);
	});
});

describe("TelemetryIdentityController local telemetry log", () => {
	it("forwards a renderer event to the daemon's exported log, and nothing while opted out", async () => {
		const { ctl, fetcher } = await controller();
		await ctl.recordExported({ event: "ao.routes.viewed", distinctId: "ins_x", properties: { surface: "board" } });
		const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(`${ORIGIN}/internal/telemetry/exported`);
		expect(JSON.parse(init.body as string)).toEqual({ event: "ao.routes.viewed", distinctId: "ins_x", properties: { surface: "board" } });
		await ctl.setOptedOut(true);
		await ctl.recordExported({ event: "ao.routes.viewed", distinctId: "ins_x", properties: {} });
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("broadcasts an opt-out or identity change written outside the app", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		const optOut = vi.fn();
		const share = vi.fn();
		const ctl = new TelemetryIdentityController(dir, () => ORIGIN, vi.fn() as never, optOut, share);
		const stop = ctl.watchMarkers();
		try {
			await writeFile(path.join(dir, TELEMETRY_OPT_OUT_FILE), "1\n");
			await vi.waitFor(() => expect(optOut).toHaveBeenCalledWith(true));
			await writeFile(path.join(dir, TELEMETRY_SHARE_IDENTITY_FILE), "1\n");
			await vi.waitFor(() => expect(share).toHaveBeenCalledWith(true));
			await rm(path.join(dir, TELEMETRY_OPT_OUT_FILE));
			await vi.waitFor(() => expect(optOut).toHaveBeenLastCalledWith(false));
		} finally {
			stop();
		}
	});
});
