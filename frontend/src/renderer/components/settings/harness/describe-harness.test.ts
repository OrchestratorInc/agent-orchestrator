import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { InstallJob } from "../../../hooks/useHarnessUpdates";
import type { AgentId } from "../../../lib/agent-options";
import { agentReadiness } from "../../../test/agent-readiness-fixtures";
import { describeHarness, isFailedUpdate, isRetryableFailure } from "./describe-harness";

describe("configured harness authentication summary", () => {
	it.each([
		["mimo-code", undefined, undefined], // MiMo Auto needs no credentials.
		["claude-code", undefined, undefined],
		["codewhale", undefined, undefined],
		["memcode", undefined, undefined],
		["unreal-agent", undefined, undefined],
		["mimo-code", "credential_detection", "probe_timeout"],
		["hermes", "provider_validation", "provider_accepted"],
	])("uses a neutral label for %s with %s/%s", (agentId, method, code) => {
		expect(summary(agentId as AgentId, method, code)).toBe("settings.harness.installed");
	});

	it("keeps a renewable Claude token connected", () => {
		expect(summary("claude-code", "provider_validation", "token_renewal_pending")).toBe("settings.harness.loggedIn");
	});

	it("identifies unresolved native model selections as unverified", () => {
		expect(summary("mimo-code", "model_selection", "model_selection_unresolved")).toBe("settings.harness.health.authUnverified");
	});

	it.each(["mimo-code", "hermes"] as const)("identifies inconclusive provider checks for %s", (agentId) => {
		for (const code of ["provider_unsupported", "provider_inconclusive", "provider_unreachable", "probe_timeout", "probe_cancelled"]) {
			expect(summary(agentId, "provider_validation", code)).toBe("settings.harness.health.authUnverified");
		}
	});

	// Mastra Code reports credentials it could not confirm with the selected
	// provider, including a provider limit, without claiming a signed-in state.
	it("keeps unconfirmed Mastra Code provider checks unverified", () => {
		for (const code of ["provider_unreachable", "provider_unsupported", "provider_rate_limited", "provider_quota_exhausted"]) {
			expect(summary("mastra-code", "provider_validation", code)).toBe("settings.harness.health.authUnverified");
		}
		expect(summary("mastra-code", "model_selection", "model_selection_unresolved")).toBe("settings.harness.health.authUnverified");
	});
});

// The Account and Health tabs both read this tone, so they never disagree.
describe("harness sign-in tone", () => {
	it("is green only for a fresh, successful sign-in check", () => {
		expect(tone({ authentication: "authorized" })).toBe("ok");
		expect(tone({ authentication: "authorized", freshness: "stale" })).toBe("off");
		expect(tone({ authentication: "authorized", freshness: "checking" })).toBe("off");
		expect(tone({ authentication: "authorized" }, true)).toBe("off");
		expect(tone({ authentication: "unauthorized" })).toBe("error");
		expect(tone({ authentication: "configured" })).toBe("off");
	});
});

function tone(options: Parameters<typeof agentReadiness>[2], authCheckFailed = false) {
	return describeHarness({
		agentId: "codex", readinessAgent: agentReadiness("codex", "codex", options), t: ((key: string) => key) as TFunction, language: "en",
		installed: true, pending: false, readinessPending: false, readinessFailed: false,
		authPlansPending: false, authPlansFailed: false, authWorkflow: null, authCheckFailed,
	}).authTone;
}

describe("authorized harness whose login the CLI could not confirm", () => {
	it("says the login is not confirmed instead of Connected", () => {
		const details = describe_("cursor", "cursor-agent status", "account_unconfirmed", "authorized");
		expect(details.authSummary).toBe("settings.harness.loginUnconfirmed");
		expect(details.loginUnconfirmed).toBe(true);
		expect(details.authTone).toBe("off");
	});

	it("keeps a confirmed login Connected", () => {
		const details = describe_("cursor", "cursor-agent status", "cli_signed_in", "authorized");
		expect(details.authSummary).toBe("settings.harness.loggedIn");
		expect(details.loginUnconfirmed).toBe(false);
		expect(details.authTone).toBe("ok");
	});

	it("ignores the caveat when the harness is not signed in", () => {
		expect(describe_("cursor", "cursor-agent status", "account_unconfirmed", "configured").loginUnconfirmed).toBe(false);
	});
});

describe("failed install summary", () => {
	it.each([
		["npm", "network", "settings.harness.installFailure.network"],
		["npm", "disk_full", "settings.harness.installFailure.diskFull"],
		["npm", "permission_denied", "settings.harness.installFailure.permissionDenied"],
		["official-installer", "disk_full", "settings.harness.installFailure.diskFull"],
	] as const)("names a recognized %s %s failure", (method, failureCause, key) => {
		expect(failedInstall(method, failureCause).rowError).toBe(key);
	});

	it("tells a stopped update apart from a slow check of the installed copy", () => {
		const stopped = failedInstall("npm", "timeout", "update timed out after 15m0s");
		expect(stopped.rowError).toBe("settings.harness.installFailure.timeout");
		expect(isRetryableFailure(stopped.job)).toBe(true);
		const slow = failedInstall("npm", "timeout", "run goose version probe: timed out after 30s");
		expect(slow.rowError).toBe("settings.harness.installFailure.slowStart");
		expect(isRetryableFailure(slow.job)).toBe(false);
	});

	it.each([
		["timeout", 'The update finished, but it still reports 1.2 (latest is 1.3). The updater said: "run goose version probe: timed out after 30s"'],
		["network", "The update finished, but it still reports 1.2 (latest is 1.3)."],
		["disk_full", "The update command failed, and the version is unchanged at 1.2."],
	] as const)("keeps the daemon's update outcome over a %s cause", (failureCause, error) => {
		const details = failedInstall("homebrew", failureCause, error);
		expect(details.rowError).toBe(error);
		expect(isFailedUpdate(details.job)).toBe(true);
	});

	it.each([
		["npm", "permission_denied", "Could not create the install folder."],
		["npm", "disk_full", "Switched to the new version, but could not finish setting it up."],
	] as const)("keeps an explained %s failure with a %s cause", (method, failureCause, error) => {
		const details = failedInstall(method, failureCause, error);
		expect(details.rowError).toBe(error);
		expect(isRetryableFailure(details.job)).toBe(false);
	});

	it("keeps the installation check when a non-npm network cause is only a guess", () => {
		expect(isRetryableFailure(failedInstall("official-installer", "network").job)).toBe(false);
		expect(isRetryableFailure(failedInstall("npm", "network").job)).toBe(true);
		expect(isRetryableFailure(failedInstall("npm", "permission_denied", "exit status 243").job)).toBe(true);
		const download = "Installer download failed after 1 attempt(s). The installer was not run. See diagnostics for details before trying again.";
		expect(failedInstall("official-installer", "network", download).rowError).toBe(download);
		expect(isRetryableFailure(failedInstall("official-installer", "network", download).job)).toBe(true);
	});

	it("explains a Windows npm failure that exits with a hex code", () => {
		expect(failedInstall("npm", "permission_denied", "exit status 0xfffff030").rowError).toBe("settings.harness.installFailure.permissionDenied");
	});

	it("names an update only when the job's error proves it was one", () => {
		expect(isFailedUpdate(failedInstall("npm", "timeout", "update timed out after 15m0s").job)).toBe(true);
		expect(isFailedUpdate(failedInstall("npm", "timeout", "install timed out after 15m0s").job)).toBe(false);
	});

	it.each([
		["homebrew", "disk_full", "settings.harness.installFailure.diskFull"],
		["curl", "network", "settings.harness.installFailure.download"],
	] as const)("explains a %s install that failed with %s", (method, failureCause, key) => {
		expect(failedInstall(method, failureCause).rowError).toBe(key);
	});

	it.each([
		["npm", "exit_nonzero"],
		["npm", undefined],
	] as const)("keeps the job error for a %s install that failed with %s", (method, failureCause) => {
		expect(failedInstall(method, failureCause).rowError).toBe("exit status 1");
	});
});

function failedInstall(method: string, failureCause?: InstallJob["failureCause"], error = "exit status 1") {
	const job = { agentId: "goose", status: "failed", method, error, failureCause } as unknown as InstallJob;
	return describeHarness({
		agentId: "goose", job, t: ((key: string) => key) as TFunction, language: "en",
		installed: false, pending: false, readinessPending: false, readinessFailed: false,
		authPlansPending: false, authPlansFailed: false, authWorkflow: null,
	});
}

function summary(agentId: AgentId, method?: string, code?: string) {
	return describe_(agentId, method, code).authSummary;
}

function describe_(agentId: AgentId, method?: string, code?: string, authentication: "configured" | "authorized" = "configured") {
	const readinessAgent = agentReadiness(agentId, agentId, { authentication });
	if (method && code) readinessAgent.authentication.diagnostics = [{
		method, code, reason: "Test observation", checkedAt: "2026-10-10T10:00:00Z", cached: false, durationMs: 0,
	}];
	return describeHarness({
		agentId, readinessAgent, t: ((key: string) => key) as TFunction, language: "en",
		installed: true, pending: false, readinessPending: false, readinessFailed: false,
		authPlansPending: false, authPlansFailed: false, authWorkflow: null,
	});
}
