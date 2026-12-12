// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	CLOUD_RECOVERY_ENDPOINTS,
	CLOUD_STARTUP_ERROR_CODES,
	cloudCheckoutOnOpen,
	cloudStartFailed,
	cloudDelivery,
	cloudFailedStartupSteps,
	cloudLifecycleStage,
	cloudSessionNotice,
	cloudStartupProblem,
	cloudWorkerComingForMessages,
	requestCheckoutUntilWorkerAnswers,
	type CloudSessionFacts,
} from "../../../../packages/shared/cloud/session-lifecycle";
import type { WorkspaceSession } from "../types/workspace";
import { cloudStartupProblem as desktopStartupProblem } from "./cloud-lifecycle";

const desktopProblem = (fields: Pick<WorkspaceSession, "runtimeConnected" | "cloud">) =>
	desktopStartupProblem({ id: "s", workspaceId: "p", workspaceName: "p", title: "t", provider: "codex", kind: "worker", mode: "chat", status: "working", updatedAt: "", prs: [], ...fields } as WorkspaceSession);

// The shared Cloud session model is read from contracts/cloud/openapi.yaml:
// every startup error code the contract lists is classified, the codes the
// contract says the worker reports after checking in are exactly the ones a
// workspace checkout recovers, and every recovery calls a documented endpoint.
const contract = readFileSync(path.join(process.cwd(), "../contracts/cloud/openapi.yaml"), "utf8");

/** A schema's block: its lines up to the next schema at the same indent. */
function schemaBlock(name: string): string {
	const start = contract.indexOf(`\n    ${name}:\n`);
	if (start < 0) throw new Error(`schema ${name} missing from the contract`);
	const rest = contract.slice(start + 1);
	const next = rest.slice(1).search(/\n {4}[A-Za-z]+:\n/);
	return next < 0 ? rest : rest.slice(0, next + 1);
}

const unfold = (text: string) => text.replace(/\s+/g, " ");
const codesIn = (text: string) => [...new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [])];

const startupError = schemaBlock("SessionStartupError");
const codeDescription = unfold(startupError.slice(startupError.indexOf("code:"), startupError.indexOf("message:")));
const contractCodes = codesIn(codeDescription.slice(codeDescription.indexOf("Stable reason code:")));
const schemaDescription = unfold(startupError.slice(0, startupError.indexOf("properties:")));
const workerCodes = codesIn(schemaDescription.slice(schemaDescription.indexOf("The worker-reported codes"), schemaDescription.indexOf("are the exception")));
const contractPaths = new Set([...contract.matchAll(/^ {2}(\/api\/cloud\/v1\/[^:\s]+):$/gm)].map((match) => match[1]));

describe("the shared Cloud session model against the contract", () => {
	it("reads the contract's code lists", () => {
		expect(contractCodes).toContain("repository_checkout_failed");
		expect(workerCodes).toContain("repository_checkout_failed");
	});

	it("classifies every startup error code the contract lists, and only those", () => {
		expect(Object.keys(CLOUD_STARTUP_ERROR_CODES).sort()).toEqual([...contractCodes].sort());
	});

	it("recovers exactly the worker-reported codes with a workspace checkout", () => {
		const workspace = Object.entries(CLOUD_STARTUP_ERROR_CODES).filter(([, known]) => known.reported === "worker").map(([code]) => code);
		expect(workspace.sort()).toEqual([...workerCodes].sort());
	});

	it("calls only endpoints the contract documents", () => {
		for (const endpoint of Object.values(CLOUD_RECOVERY_ENDPOINTS)) expect(contractPaths).toContain(`/api/cloud/v1${endpoint}`);
	});
});

const checkoutFailed = { code: "repository_checkout_failed", message: "Repository checkout failed. Check this project's GitHub access, then reopen this session to retry.", at: "2026-11-22T10:00:00Z" };
const paused: CloudSessionFacts = { desiredState: "paused", observedState: "stopped", runtimeConnected: false, startupError: checkoutFailed };
const waking: CloudSessionFacts = { ...paused, desiredState: "running" };
const connected: CloudSessionFacts = { desiredState: "running", observedState: "running", runtimeConnected: true, startupError: checkoutFailed };

describe("a paused session whose checkout failed (the phone's 'nothing to retry' report)", () => {
	it("is a workspace failure at the workspace step, recovered by a workspace checkout", () => {
		expect(cloudStartupProblem(paused)).toMatchObject({ kind: "workspace_failed", step: "worktree", recovery: "workspace_checkout" });
		expect(cloudFailedStartupSteps("worktree")).toEqual([
			{ id: "worktree", status: "running" },
			{ id: "setup", status: "pending" },
			{ id: "agent", status: "pending" },
		]);
	});

	it("shows Paused, then Waking up, not a failed-start banner", () => {
		expect(cloudSessionNotice(paused, { checklistShowsWorkspaceFailure: true })).toEqual({ kind: "paused" });
		expect(cloudSessionNotice(paused, { wake: "waking", checklistShowsWorkspaceFailure: true })).toEqual({ kind: "waking" });
		expect(cloudSessionNotice(waking, { checklistShowsWorkspaceFailure: true })).toEqual({ kind: "waking" });
		// Connected, the conversation's failed checklist says it; outside the chat a card does.
		expect(cloudSessionNotice(connected, { checklistShowsWorkspaceFailure: true })).toBeUndefined();
		expect(cloudSessionNotice(connected)).toMatchObject({ kind: "workspace_failed" });
	});

	it("asks for a checkout on open, except after a failed Setup", () => {
		expect(cloudCheckoutOnOpen(paused)).toBe(true);
		expect(cloudCheckoutOnOpen({ ...paused, startupError: { ...checkoutFailed, code: "project_setup_failed" } })).toBe(false);
		expect(cloudCheckoutOnOpen({ desiredState: "running", observedState: "running", runtimeConnected: true })).toBe(true);
		expect(cloudCheckoutOnOpen({ desiredState: "paused", observedState: "stopped" })).toBe(false);
	});

	it("holds its messages: no worker is coming for them", () => {
		expect(cloudDelivery(paused)).toEqual({ state: "held", reason: "start_failed" });
		expect(cloudWorkerComingForMessages(cloudDelivery(paused))).toBe(false);
	});
});

describe("failed checklist step by code", () => {
	it.each([
		["repository_checkout_failed", "worktree"],
		["working_directory_unusable", "worktree"],
		["working_directory_occupied", "worktree"],
		["conversation_restore_failed", "worktree"],
		["project_setup_failed", "setup"],
		["agent_start_failed", "agent"],
	])("%s fails at %s", (code, step) => {
		expect(cloudStartupProblem({ ...connected, startupError: { ...checkoutFailed, code } })).toMatchObject({ kind: "workspace_failed", step });
	});
});

describe("a start the control plane gave up on", () => {
	const parked: CloudSessionFacts = { desiredState: "running", observedState: "terminated", runtimeState: "terminated", runtimeConnected: false, startupError: { code: "worker_never_started", message: "The worker never started." } };

	it("is recovered by a startup retry and shown as a failed start", () => {
		expect(cloudStartupProblem(parked)).toMatchObject({ kind: "startup_failed", recovery: "startup_retry" });
		expect(cloudSessionNotice(parked, { checklistShowsWorkspaceFailure: true })).toMatchObject({ kind: "start_failed" });
		expect(cloudDelivery(parked)).toEqual({ state: "held", reason: "start_failed" });
	});

	it("reads as retrying while AO still tries, and as unavailable when parked without a reason", () => {
		expect(cloudStartupProblem({ ...parked, observedState: "failed", runtimeState: "failed" })).toMatchObject({ kind: "retrying" });
		expect(cloudStartupProblem({ ...parked, startupError: undefined })).toEqual({ kind: "unavailable" });
	});

	// A Coder bootstrap that cannot prepare the working folder reports the
	// worker's working_directory_unusable before any worker checks in, and AO
	// parks the runtime: no worker can take a checkout, so only a startup retry helps.
	it("retries a worker code from a parked bootstrap with startup-retry", () => {
		const bootstrap = { ...parked, startupError: { code: "working_directory_unusable", message: "AO couldn't prepare the project's working folder." } };
		expect(cloudStartupProblem(bootstrap)).toMatchObject({ kind: "startup_failed", code: "working_directory_unusable", recovery: "startup_retry" });
		expect(cloudStartupProblem({ ...bootstrap, observedState: "running", runtimeState: "running", runtimeConnected: true })).toMatchObject({ kind: "workspace_failed", recovery: "workspace_checkout" });
		expect(desktopProblem({ runtimeConnected: false, cloud: { orgId: "o", desiredState: "running", observedState: "terminated", runtimeState: "terminated", startupError: { ...bootstrap.startupError, at: "" } } }))
			.toMatchObject({ phase: "failed", code: "working_directory_unusable", recovery: "startup_retry" });
		expect(desktopProblem({ runtimeConnected: true, cloud: { orgId: "o", desiredState: "running", observedState: "running", startupError: { ...checkoutFailed, at: "" } } }))
			.toMatchObject({ phase: "failed", recovery: "workspace_checkout" });
	});

	// A session that ran (its worker checked in) and whose sandbox went away:
	// terminated, a runtime error, no startup error. It did not fail to start, and
	// startup-retry refuses it (409 startup_retry_unavailable), so it offers no Retry.
	it("shows a runtime that ended without a startup reason as not running, with no Retry", () => {
		const gone: CloudSessionFacts = { desiredState: "running", observedState: "terminated", runtimeState: "terminated", runtimeConnected: false, runtimeError: "sandbox was deleted" };
		expect(cloudStartupProblem(gone)).toEqual({ kind: "unavailable", message: "sandbox was deleted" });
		expect(cloudStartupProblem(gone)).not.toHaveProperty("recovery");
		expect(cloudStartFailed(cloudStartupProblem(gone))).toBe(false);
		expect(cloudSessionNotice(gone, { checklistShowsWorkspaceFailure: true })).toEqual({ kind: "unavailable", problem: { kind: "unavailable", message: "sandbox was deleted" } });
		expect(cloudDelivery(gone)).toEqual({ state: "held", reason: "unknown" });
	});

	it("treats a code it does not know as the control plane's", () => {
		expect(cloudStartupProblem({ ...parked, startupError: { code: "something_new", message: "New." } })).toMatchObject({ kind: "startup_failed" });
	});
});

describe("stage and notices", () => {
	it("names stages from desired and observed state", () => {
		expect(cloudLifecycleStage(paused)).toBe("paused");
		expect(cloudLifecycleStage(waking)).toBe("resuming");
		expect(cloudLifecycleStage({ observedState: "provisioning" })).toBe("provisioning");
		expect(cloudLifecycleStage({ observedState: "bootstrapping" })).toBe("starting");
		expect(cloudLifecycleStage({ observedState: "running" })).toBe("restoring");
		expect(cloudLifecycleStage({ observedState: "running", runtimeConnected: true })).toBe("connected");
		expect(cloudLifecycleStage({ isTerminated: true })).toBe("archived");
	});

	it("puts archived and the phone's wake outcome first", () => {
		expect(cloudSessionNotice({ ...paused, isTerminated: true })).toEqual({ kind: "archived", recovery: "restore" });
		expect(cloudSessionNotice(paused, { wake: "refused" })).toEqual({ kind: "wake_refused" });
		expect(cloudSessionNotice(paused, { wake: "failed" })).toEqual({ kind: "wake_failed" });
	});

	it("lets a starting session's worker take its messages", () => {
		expect(cloudWorkerComingForMessages(cloudDelivery({ desiredState: "running", observedState: "bootstrapping" }))).toBe(true);
		expect(cloudWorkerComingForMessages(cloudDelivery({ desiredState: "running", observedState: "stopped" }))).toBe(true);
		expect(cloudWorkerComingForMessages(cloudDelivery({}))).toBe(false);
	});
});

describe("requestCheckoutUntilWorkerAnswers", () => {
	it("asks again while the woken worker is not up yet", async () => {
		const answers = [{ code: "WORKER_UNAVAILABLE" }, { code: "WORKER_STARTING" }];
		let calls = 0;
		const result = await requestCheckoutUntilWorkerAnswers(async () => {
			calls += 1;
			const refusal = answers.shift();
			if (refusal) throw refusal;
			return { requested: true };
		}, { errorCode: (error) => (error as { code?: string }).code, deadlineMs: 10_000, intervalMs: 0, sleep: async () => undefined });
		expect(result).toEqual({ requested: true });
		expect(calls).toBe(3);
	});

	it("gives up on any other refusal", async () => {
		await expect(requestCheckoutUntilWorkerAnswers(async () => { throw { code: "SESSION_TERMINATED" }; }, {
			errorCode: (error) => (error as { code?: string }).code, deadlineMs: 10_000, intervalMs: 0, sleep: async () => undefined,
		})).rejects.toEqual({ code: "SESSION_TERMINATED" });
	});
});

describe("fork-copy recovery across lifecycle facts", () => {
	it("keeps copy progress, explicit retry and archive precedence across 480 fact combinations", () => {
		let cases = 0;
		for (const code of ["fork_capture_failed", "fork_seed_apply_failed", "fork_copy_in_progress"]) {
			for (const runtimeState of [undefined, "running", "failed", "terminated"]) {
				for (const observedState of [undefined, "running", "failed", "stopped", "terminated"]) {
					for (const runtimeConnected of [false, true]) {
						for (const isTerminated of [false, true]) {
							for (const desiredState of ["running", "paused"]) {
								const facts: CloudSessionFacts = {
									runtimeState,
									observedState,
									runtimeConnected,
									isTerminated,
									desiredState,
									startupError: { code, message: "Fork copy failed.", detail: "Copy detail." },
								};
								const label = JSON.stringify(facts);
								const copying = code === "fork_copy_in_progress";
								if (isTerminated || desiredState === "paused") {
									expect(cloudStartupProblem(facts), label).toBeUndefined();
								} else if (copying) {
									expect(cloudStartupProblem(facts), label).toEqual({ kind: "retrying", code, message: "Fork copy failed." });
								} else {
									expect(cloudStartupProblem(facts), label).toMatchObject({ kind: "startup_failed", code, recovery: "startup_retry", message: "Fork copy failed.", detail: "Copy detail." });
								}
								expect(cloudCheckoutOnOpen(facts), label).toBe(false);
								expect(cloudDelivery(facts), label).toEqual({ state: "held", reason: isTerminated ? "archived" : desiredState === "paused" ? "paused" : copying ? "starting" : "start_failed" });
								if (isTerminated) expect(cloudSessionNotice(facts), label).toEqual({ kind: "archived", recovery: "restore" });
								cases++;
							}
						}
					}
				}
			}
		}
		expect(cases).toBe(480);
		expect(
			desktopProblem({
				runtimeConnected: true,
				cloud: {
					orgId: "o",
					runtimeState: "failed",
					observedState: "running",
					desiredState: "running",
					startupError: { code: "fork_seed_apply_failed", message: "Fork copy failed.", at: "" },
				},
			}),
		).toMatchObject({ phase: "failed", recovery: "startup_retry" });
	});

	it("holds delivery and removes Retry until a copy completes, with Restore winning after archive", () => {
		const facts: CloudSessionFacts = { desiredState: "running", observedState: "running", runtimeState: "running", runtimeConnected: true };
		const failed = { ...facts, startupError: { code: "fork_seed_apply_failed", message: "Copy failed." } };
		expect(cloudStartupProblem(failed)).toMatchObject({ kind: "startup_failed", recovery: "startup_retry" });
		const copying = { ...facts, startupError: { code: "fork_copy_in_progress", message: "Copying the original again." } };
		expect(cloudStartupProblem(copying)).toEqual({ kind: "retrying", code: "fork_copy_in_progress", message: "Copying the original again." });
		expect(cloudStartFailed(cloudStartupProblem(copying))).toBe(false);
		expect(cloudCheckoutOnOpen(copying)).toBe(false);
		expect(cloudDelivery(copying)).toEqual({ state: "held", reason: "starting" });
		expect(cloudStartupProblem({ ...copying, isTerminated: true })).toBeUndefined();
		expect(cloudSessionNotice({ ...copying, isTerminated: true })).toEqual({ kind: "archived", recovery: "restore" });
		expect(cloudStartupProblem(failed)).toMatchObject({ recovery: "startup_retry" });
		expect(cloudDelivery({ ...facts, startupError: null })).toEqual({ state: "open" });
		expect(desktopProblem({ runtimeConnected: true, cloud: { orgId: "o", desiredState: "running", observedState: "running", startupError: { ...copying.startupError, at: "" } } })).toEqual({ phase: "retrying", code: "fork_copy_in_progress", message: "Copying the original again." });
	});
});
