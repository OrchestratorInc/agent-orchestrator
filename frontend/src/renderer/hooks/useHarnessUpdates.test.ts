import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { hasConfirmedHarnessUpdate, maintenanceMethodId, harnessUpdateNoticeKey, installJobsQueryKeyForHost, isActiveInstallJob, isFailedInstallJob, needsHarnessLogin, syncHarnessUpdateToHosts, updateAdvisoryRefreshInterval } from "./useHarnessUpdates";

const hostAdvisories = vi.hoisted(() => new Map<string, unknown>());
const hostInstalls = vi.hoisted(() => [] as Array<{ hostId: string; body: unknown }>);
vi.mock("../lib/host-clients", () => ({
	connectedHosts: () => [...hostAdvisories.keys()],
	clientForSessionHost: (hostId: string) => ({
		GET: async () => hostAdvisories.get(hostId) ? { data: hostAdvisories.get(hostId) } : { error: { error: { code: "AGENT_NOT_INSTALLED", message: "not installed" } } },
		POST: async (_path: string, options: { body: unknown }) => {
			hostInstalls.push({ hostId, body: options.body });
			return { data: { target: "codex", status: "running" } };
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
	it("updates the harness only on connected hosts that have it behind", async () => {
		const advisory = { agentId: "codex", status: "behind_latest", currentVersion: "0.160.0", latestVersion: "0.167.0", maintenanceMethod: "npm", checkedAt: "2026-12-17T00:00:00Z" };
		hostAdvisories.set("behind", advisory);
		hostAdvisories.set("current", { ...advisory, status: "current", currentVersion: "0.167.0" });
		hostAdvisories.set("unowned", { ...advisory, maintenanceMethod: undefined, source: "official-release" });
		hostAdvisories.set("missing", undefined);
		const queryClient = new QueryClient();
		await syncHarnessUpdateToHosts(queryClient, "codex");
		expect(hostInstalls).toEqual([{ hostId: "behind", body: { method: "npm", operation: "update", expectedVersion: "0.167.0" } }]);
		expect(queryClient.getQueryData(installJobsQueryKeyForHost("behind"))).toEqual([{ target: "codex", status: "running" }]);
	});
});
