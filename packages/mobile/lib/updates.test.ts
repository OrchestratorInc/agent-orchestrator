import { describe, expect, it, vi } from "vitest";
import {
	checkAndDownload,
	CHECK_STALE_MS,
	describeUpdateRow,
	downloadsOnMeteredLink,
	importantNumber,
	latestTime,
	manifestConfig,
	mayRestartQuietly,
	QUIET_RESTART_AWAY_MS,
	shouldCheck,
	shouldOfferUpdate,
	type UpdatesApi,
} from "./updates";

function api(over: Partial<UpdatesApi> = {}): UpdatesApi {
	return {
		isEnabled: true,
		checkForUpdateAsync: vi.fn(async () => ({ isAvailable: false, isRollBackToEmbedded: false }) as never),
		fetchUpdateAsync: vi.fn(async () => ({ isNew: false, isRollBackToEmbedded: false }) as never),
		...over,
	};
}

describe("shouldCheck", () => {
	const t0 = 1_000_000_000;

	it("checks again once the last check is stale", () => {
		expect(shouldCheck(t0, t0 + CHECK_STALE_MS - 1)).toBe(false);
		expect(shouldCheck(t0, t0 + CHECK_STALE_MS)).toBe(true);
	});

	it("checks when nothing has checked yet this run", () => {
		expect(shouldCheck(null, t0)).toBe(true);
	});
});

describe("mayRestartQuietly", () => {
	const back = { pending: true, awayMs: QUIET_RESTART_AWAY_MS, pathname: "/" };

	it("restarts on the board's tabs after a while away", () => {
		expect(mayRestartQuietly(back)).toBe(true);
		expect(mayRestartQuietly({ ...back, pathname: "/projects" })).toBe(true);
	});

	it("never restarts without a downloaded update, or after a short or unknown absence", () => {
		expect(mayRestartQuietly({ ...back, pending: false })).toBe(false);
		expect(mayRestartQuietly({ ...back, awayMs: QUIET_RESTART_AWAY_MS - 1 })).toBe(false);
		expect(mayRestartQuietly({ ...back, awayMs: null })).toBe(false);
	});

	it.each(["/session/abc", "/spawn", "/settings", "/prs", "/notifications", "/project/p1", "/onboarding", "/pair", "/share"])(
		"never restarts on %s",
		(pathname) => expect(mayRestartQuietly({ ...back, pathname })).toBe(false),
	);
});

describe("importantNumber", () => {
	it("reads the number out of an update's manifest", () => {
		expect(importantNumber(manifestConfig({ id: "u1", extra: { expoClient: { extra: { importantUpdate: 7 } } } }))).toBe(7);
	});

	it("is 0 for updates published before the number existed, and for rollbacks", () => {
		expect(importantNumber(manifestConfig({ id: "u1", extra: { expoClient: { extra: {} } } }))).toBe(0);
		expect(importantNumber(manifestConfig({ id: "u1", assets: [] }))).toBe(0);
		expect(importantNumber(manifestConfig(undefined))).toBe(0);
		expect(importantNumber({ extra: { importantUpdate: "7" } })).toBe(0);
		expect(importantNumber(null)).toBe(0);
	});
});

describe("latestTime", () => {
	it("picks the later known time", () => {
		expect(latestTime(1, 2)).toBe(2);
		expect(latestTime(3, null)).toBe(3);
		expect(latestTime(undefined, 4)).toBe(4);
		expect(latestTime(null, undefined)).toBeNull();
	});
});

describe("checkAndDownload", () => {
	it("does nothing in builds where updates are off", async () => {
		const a = api({ isEnabled: false });
		expect(await checkAndDownload(a)).toEqual({ kind: "disabled" });
		expect(a.checkForUpdateAsync).not.toHaveBeenCalled();
	});

	it("reports up to date without downloading", async () => {
		const a = api();
		expect(await checkAndDownload(a)).toEqual({ kind: "up-to-date" });
		expect(a.fetchUpdateAsync).not.toHaveBeenCalled();
	});

	it("downloads an available update but never reloads", async () => {
		const a = api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true, isRollBackToEmbedded: false }) as never),
			fetchUpdateAsync: vi.fn(async () => ({ isNew: true, isRollBackToEmbedded: false }) as never),
		});
		expect(await checkAndDownload(a)).toEqual({ kind: "downloaded" });
	});

	it("leaves an ordinary update for Wi-Fi on a metered link, but not an important one", async () => {
		const update = (importantUpdate: number) => api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true, isRollBackToEmbedded: false, manifest: { extra: { expoClient: { extra: { importantUpdate } } } } }) as never),
			fetchUpdateAsync: vi.fn(async () => ({ isNew: true, isRollBackToEmbedded: false }) as never),
		});
		const ordinary = update(2);
		expect(await checkAndDownload(ordinary, (check) => downloadsOnMeteredLink(check, 2))).toEqual({ kind: "deferred" });
		expect(ordinary.fetchUpdateAsync).not.toHaveBeenCalled();
		expect(await checkAndDownload(update(3), (check) => downloadsOnMeteredLink(check, 2))).toEqual({ kind: "downloaded" });
	});

	it("still downloads for Check now when it joins a check that left the update for Wi-Fi", async () => {
		const a = api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true, isRollBackToEmbedded: false }) as never),
			fetchUpdateAsync: vi.fn(async () => ({ isNew: true, isRollBackToEmbedded: false }) as never),
		});
		const automatic = checkAndDownload(a, () => false);
		const manual = checkAndDownload(a);
		expect(await automatic).toEqual({ kind: "deferred" });
		expect(await manual).toEqual({ kind: "downloaded" });
		expect(a.fetchUpdateAsync).toHaveBeenCalledOnce();
	});

	it("treats a rollback directive as something to restart into", async () => {
		const a = api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: false, isRollBackToEmbedded: true }) as never),
			fetchUpdateAsync: vi.fn(async () => ({ isNew: false, isRollBackToEmbedded: true }) as never),
		});
		expect(await checkAndDownload(a)).toEqual({ kind: "downloaded" });
	});

	it("is up to date when the server's update was already downloaded", async () => {
		const a = api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true, isRollBackToEmbedded: false }) as never),
		});
		expect(await checkAndDownload(a)).toEqual({ kind: "up-to-date" });
	});

	it("returns errors instead of throwing", async () => {
		const boom = new Error("offline");
		const a = api({ checkForUpdateAsync: vi.fn(async () => { throw boom; }) });
		expect(await checkAndDownload(a)).toEqual({ kind: "error", error: boom });
		const b = api({
			checkForUpdateAsync: vi.fn(async () => ({ isAvailable: true, isRollBackToEmbedded: false }) as never),
			fetchUpdateAsync: vi.fn(async () => { throw boom; }),
		});
		expect(await checkAndDownload(b)).toEqual({ kind: "error", error: boom });
	});

	it("shares one request between concurrent callers", async () => {
		let release: (v: never) => void = () => {};
		const a = api();
		// First call hangs until released; later calls resolve normally.
		vi.mocked(a.checkForUpdateAsync).mockImplementationOnce(() => new Promise<never>((r) => { release = r; }));
		const first = checkAndDownload(a);
		const second = checkAndDownload(a);
		release({ isAvailable: false, isRollBackToEmbedded: false } as never);
		expect(await first).toEqual({ kind: "up-to-date" });
		expect(await second).toEqual({ kind: "up-to-date" });
		expect(a.checkForUpdateAsync).toHaveBeenCalledTimes(1);
		// Once settled, the next call is a fresh request.
		await checkAndDownload(a);
		expect(a.checkForUpdateAsync).toHaveBeenCalledTimes(2);
	});
});

describe("describeUpdateRow", () => {
	const idle = { enabled: true, pending: false, phase: "idle" as const, lastManual: null };

	it("is inert in development builds, whatever else is going on", () => {
		expect(describeUpdateRow({ ...idle, enabled: false, pending: true })).toEqual({
			value: "Off in development builds",
			tone: "default",
			busy: false,
			action: null,
		});
	});

	it("offers a restart as soon as an update is downloaded", () => {
		expect(describeUpdateRow({ ...idle, pending: true, phase: "checking" }).action).toBe("restart");
	});

	it("shows progress without an action", () => {
		expect(describeUpdateRow({ ...idle, phase: "checking" })).toMatchObject({ value: "Checking…", busy: true, action: null });
		expect(describeUpdateRow({ ...idle, phase: "downloading" })).toMatchObject({ value: "Downloading…", busy: true, action: null });
	});

	it("reports the last manual check and stays tappable", () => {
		expect(describeUpdateRow({ ...idle, lastManual: { kind: "up-to-date" } })).toEqual({
			value: "Up to date",
			tone: "good",
			busy: false,
			action: "check",
		});
		expect(describeUpdateRow({ ...idle, lastManual: { kind: "error", error: null } })).toEqual({
			value: "Couldn't check",
			tone: "bad",
			busy: false,
			action: "check",
		});
		expect(describeUpdateRow(idle)).toEqual({ value: "Check now", tone: "default", busy: false, action: "check" });
	});
});

describe("shouldOfferUpdate", () => {
	const base = { pending: true, downloaded: 1, running: 1, lastOffered: 0, pathname: "/" };

	it("stays quiet for an ordinary update", () => {
		expect(shouldOfferUpdate(base)).toBe(false);
		expect(shouldOfferUpdate({ ...base, downloaded: 0, running: 0 })).toBe(false);
	});

	it("offers an important update once it has downloaded", () => {
		expect(shouldOfferUpdate({ ...base, downloaded: 2 })).toBe(true);
		expect(shouldOfferUpdate({ ...base, downloaded: 2, pending: false })).toBe(false);
	});

	it("offers an ordinary update to a phone that never ran the important one before it", () => {
		// The important update raised 1 to 2; the ordinary one after it carries 2.
		expect(shouldOfferUpdate({ ...base, downloaded: 2, running: 1 })).toBe(true);
		expect(shouldOfferUpdate({ ...base, downloaded: 2, running: 2 })).toBe(false);
	});

	it("offers each important update once", () => {
		expect(shouldOfferUpdate({ ...base, downloaded: 2, lastOffered: 2 })).toBe(false);
		expect(shouldOfferUpdate({ ...base, downloaded: 3, lastOffered: 2 })).toBe(true);
	});

	it("stays quiet when going back to an older update", () => {
		expect(shouldOfferUpdate({ ...base, downloaded: 1, running: 2 })).toBe(false);
	});

	it("waits while the user is onboarding or pairing", () => {
		expect(shouldOfferUpdate({ ...base, downloaded: 2, pathname: "/onboarding" })).toBe(false);
		expect(shouldOfferUpdate({ ...base, downloaded: 2, pathname: "/pair" })).toBe(false);
		expect(shouldOfferUpdate({ ...base, downloaded: 2, pathname: "/session/abc" })).toBe(true);
	});
});
