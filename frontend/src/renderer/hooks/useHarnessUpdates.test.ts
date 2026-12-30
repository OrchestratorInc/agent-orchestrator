import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { HARNESS_SYNC_HOST_TIMEOUT_MS, hasConfirmedHarnessUpdate, maintenanceMethodId, harnessUpdateNoticeKey, installJobsQueryKeyForHost, installJobsQueryOptions, isActiveInstallJob, isFailedInstallJob, needsHarnessLogin, syncHarnessUpdateToHosts, updateAdvisoryRefreshInterval } from "./useHarnessUpdates";

type FakeHost = { advisory?: unknown; advisoryError?: unknown; unreachable?: boolean; stalls?: boolean; install?: unknown };
const fakeHosts = vi.hoisted(() => new Map<string, FakeHost>());
const hostInstalls = vi.hoisted(() => [] as Array<{ hostId: string; body: unknown }>);
vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (hostId: string) => ({
		GET: async () => {
			if (fakeHosts.get(hostId)?.unreachable) throw new Error("fetch failed");
			if (fakeHosts.get(hostId)?.stalls) return new Promise(() => undefined);
			const host = fakeHosts.get(hostId);
			return host?.advisoryError ? { error: host.advisoryError } : { data: host?.advisory };
		},
		POST: async (_path: string, options: { body: unknown }) => {
			hostInstalls.push({ hostId, body: options.body });
			return fakeHosts.get(hostId)?.install ?? { data: { target: "codex", status: "running" } };
		},
	}),
}));

describe("harness update evidence", () => {
	it("never offers an update without both observed versions and a confirmed verdict", () => {
		const advisory = { agentId: "codex", status: "behind_latest" as const, currentVersion: "1.2.3", latestVersion: "1.3.0", checkedAt: "2026-10-07T00:00:00Z" };
		expect(hasConfirmedHarnessUpdate(advisory)).toBe(true);
		for (const patch of [{ status: "unknown" as const }, { currentVersion: "" }, { latestVersion: " " }, { latestVersion: "1.2.3" }]) {
			expect(hasConfirmedHarnessUpdate({ ...advisory, ...patch })).toBe(false);
		}
	});
	it("does not infer installer ownership from an official release lookup", () => {
		const advisory = { agentId: "claude-code", status: "behind_latest" as const, source: "official-release", checkedAt: "2026-10-07T00:00:00Z" };
		expect(maintenanceMethodId(advisory)).toBe("");
		expect(maintenanceMethodId({ ...advisory, maintenanceMethod: "official-installer" })).toBe("official-installer");
		expect(maintenanceMethodId({ ...advisory, reason: "ownership_unconfirmed" })).toBe("");
		expect(maintenanceMethodId({ ...advisory, source: "homebrew" })).toBe("homebrew");
	});
	it("scopes dismissals to host, agent and target release", () => {
		const key = harnessUpdateNoticeKey("claude-code", "2.1.292");
		expect(key).not.toBe(harnessUpdateNoticeKey("claude-code", "2.1.293"));
		expect(key).not.toBe(harnessUpdateNoticeKey("codex", "2.1.292"));
		expect(key).not.toBe(harnessUpdateNoticeKey("claude-code", "2.1.292", "remote"));
	});
});

describe("updateAdvisoryRefreshInterval", () => {
	it("reads the daemon's cached advisory every fifteen minutes", () => {
		expect(updateAdvisoryRefreshInterval()).toBe(15 * 60_000);
	});

	it("retries a failed fetch after five minutes", () => {
		expect(updateAdvisoryRefreshInterval(true)).toBe(5 * 60_000);
	});
});

describe("harness job and login helpers", () => {
	it("classifies running and failed install jobs", () => {
		for (const status of ["running", "installing", "verifying"] as const) expect(isActiveInstallJob({ status })).toBe(true);
		for (const status of ["failed", "unsupported", "interrupted"] as const) expect(isFailedInstallJob({ status })).toBe(true);
		expect(isActiveInstallJob({ status: "succeeded" })).toBe(false);
		expect(isFailedInstallJob({ status: "succeeded" })).toBe(false);
		expect(isActiveInstallJob(undefined)).toBe(false);
	});

	it("asks for login only when the harness has a login flow and reads as signed out", () => {
		expect(needsHarnessLogin({ action: "login" }, "unauthorized")).toBe(true);
		expect(needsHarnessLogin({ action: "instructions" }, "unauthorized")).toBe(false);
		expect(needsHarnessLogin({ action: "login" }, "authorized")).toBe(false);
		expect(needsHarnessLogin(undefined, "unauthorized")).toBe(false);
	});
});

describe("syncHarnessUpdateToHosts", () => {
	it("updates only connected hosts that have the harness behind and says why each other host was skipped", async () => {
		const behind = { agentId: "codex", status: "behind_latest", binaryPath: "/bin/codex", currentVersion: "0.160.0", latestVersion: "0.167.0", maintenanceMethod: "npm", checkedAt: "2026-12-17T00:00:00Z" };
		const conflict = { error: { error: "conflict", code: "HARNESS_ACTIVE", message: "end active sessions", requestId: "r1", details: { count: 1, sessionIds: ["s1"] } } };
		const refused = { error: { error: "bad_request", code: "INSTALL_FAILED", message: "disk full", requestId: "r2" } };
		fakeHosts.set("behind", { advisory: behind });
		fakeHosts.set("current", { advisory: { ...behind, status: "current", currentVersion: "0.167.0" } });
		fakeHosts.set("unconfirmed", { advisory: { ...behind, status: "unknown", maintenanceMethod: undefined, reason: "ownership_unconfirmed" } });
		fakeHosts.set("missing", { advisory: { agentId: "codex", status: "unknown", reason: "ownership_unconfirmed", checkedAt: "2026-12-17T00:00:00Z" } });
		fakeHosts.set("unreachable", { unreachable: true });
		fakeHosts.set("busy", { advisory: behind, install: conflict });
		fakeHosts.set("refusing", { advisory: behind, install: refused });
		fakeHosts.set("unsupported", { advisory: behind, install: { data: { target: "codex", status: "unsupported", error: "npm can't update this install" } } });
		fakeHosts.set("older", { advisoryError: { error: "not_found", code: "NOT_FOUND", message: "no such route", requestId: "r4" } });
		fakeHosts.set("already", { advisory: behind, install: { error: { error: "conflict", code: "INSTALL_ACTIVE", message: "an install or verification job is already active for this harness", requestId: "r3" } } });
		const log = vi.spyOn(aoBridge.remotes, "logHarnessSync");
		const queryClient = new QueryClient();
		const hosts = ["behind", "current", "unconfirmed", "missing", "unreachable", "older", "busy", "refusing", "already", "unsupported"].map((hostId) => ({ hostId, label: hostId, status: "connected" as const }));
		const results = await syncHarnessUpdateToHosts(queryClient, "codex", [...hosts, { hostId: "asleep", label: "asleep", status: "offline" }]);
		expect(results.map((result) => [result.hostId, result.outcome === "started" ? `started ${result.version}` : result.reason])).toEqual([
			["behind", "started 0.167.0"],
			["current", "current"],
			["unconfirmed", "unconfirmed"],
			["missing", "not_installed"],
			["unreachable", "offline"],
			["older", "failed"],
			["busy", "busy"],
			["refusing", "failed"],
			["already", "active"],
			["unsupported", "failed"],
			["asleep", "offline"],
		]);
		expect(results.find((result) => result.hostId === "older")).toMatchObject({ detail: "no such route" });
		expect(results.find((result) => result.hostId === "refusing")).toMatchObject({ detail: "disk full" });
		expect(results.find((result) => result.hostId === "unsupported")).toMatchObject({ detail: "npm can't update this install" });
		expect(queryClient.getQueryData(installJobsQueryKeyForHost("unsupported"))).toBeUndefined();
		expect(hostInstalls.map((install) => install.hostId)).toEqual(["behind", "busy", "refusing", "already", "unsupported"]);
		expect(hostInstalls[0]?.body).toEqual({ method: "npm", operation: "update", expectedVersion: "0.167.0" });
		expect(queryClient.getQueryData(installJobsQueryKeyForHost("behind"))).toEqual([{ target: "codex", status: "running" }]);
		expect(log).toHaveBeenCalledWith("harness sync: codex on behind (behind): started update to 0.167.0");
		expect(log).toHaveBeenCalledWith("harness sync: codex on asleep (asleep): skipped (offline)");
		expect(log).toHaveBeenCalledWith("harness sync: codex on unconfirmed (unconfirmed): skipped (unconfirmed: ownership_unconfirmed)");
	});

	it("keeps polling idle install jobs only on this machine", () => {
		const idle = (hostId?: string) => (installJobsQueryOptions(hostId).refetchInterval as (query: unknown) => unknown)({ state: { data: [] } });
		expect(idle()).toBe(10_000);
		expect(idle("h-tryy")).toBe(false);
	});

	it("reports a host that never answers on its own, without holding back the others", async () => {
		vi.useFakeTimers();
		try {
			fakeHosts.set("quick", { advisory: { agentId: "codex", status: "current", binaryPath: "/bin/codex", currentVersion: "0.167.0", latestVersion: "0.167.0", checkedAt: "2026-12-17T00:00:00Z" } });
			fakeHosts.set("stalled", { stalls: true });
			const queryClient = new QueryClient();
			queryClient.setQueryData(installJobsQueryKeyForHost("stalled"), []);
			const pending = syncHarnessUpdateToHosts(queryClient, "codex", [
				{ hostId: "quick", label: "quick", status: "connected" },
				{ hostId: "stalled", label: "stalled", status: "connected" },
			]);
			await vi.advanceTimersByTimeAsync(HARNESS_SYNC_HOST_TIMEOUT_MS);
			const results = await pending;
			expect(results.map((result) => [result.hostId, result.outcome === "started" ? "started" : result.reason])).toEqual([["quick", "current"], ["stalled", "timeout"]]);
			expect(queryClient.getQueryState(installJobsQueryKeyForHost("stalled"))?.isInvalidated).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});
});
