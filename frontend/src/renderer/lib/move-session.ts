import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { MAX_CLOUD_CP_BINARY_BYTES, MAX_TRANSCRIPT_UPLOAD_BYTES } from "../../shared/cloud-binary";
import { appI18n } from "../i18n";
import { apiErrorCode, apiErrorDetails, apiErrorMessage } from "./api-client";
import { clipCodeUnits } from "./clip-code-units";
import { CloudCpError, type CloudCpClient, type CloudCpCreateGitHubProjectRequest, type CloudCpCreateProjectRequest, type CloudCpMoveExportResponse, type CloudCpMoveExportResult, type CloudCpMoveExportRunning } from "./cloud-cp";
import type { clientForSessionHost } from "./host-clients";
import { gitRefusalText } from "./cloud-move-state";
import { isCloudWorkspaceProject, projectRepositoryUrls } from "./cloud-project-repos";
import { repoKey } from "./repo-key";
import { base64ToBytes } from "./terminal-mux";

type DaemonClient = ReturnType<typeof clientForSessionHost>;

/** The session-move feature AO Cloud advertises once createSession takes a branch and a session can move out. */
export const CLOUD_BRANCH_FEATURE = "session.branch";

export const CLOUD_REPOSITORIES_FEATURE = "session.repositories";
/** Orchestrator Cloud can end a move out of it and start the session's agent again. */
export const CLOUD_MOVE_CANCEL_FEATURE = "session.moveCancel";
export const MOVE_LOOSE_FILES = "MOVE_LOOSE_FILES";

/** The AO Cloud project a session moves to; an empty projectId has the move create one. */
export interface MoveTarget {
	orgId: string;
	projectId: string;
	harness: string;
	/** Orchestrator Cloud runs harness in Chat (the account's chatHarnesses); a session in Chat stays in Chat only then. */
	chat?: boolean;
}

/** The feature AO Cloud advertises once createSession takes the session's artifact files. */
export const CLOUD_ARTIFACTS_FEATURE = "session.artifactImport";

export type MoveStep = "project" | "clone" | "stop" | "export" | "artifacts" | "import" | "complete";

/** The dialog's steps once step runs: the preview may have missed files made just before the agent stopped. */
export function stepsReaching(steps: MoveStep[], step: MoveStep): MoveStep[] {
	return step !== "artifacts" || steps.includes(step) ? steps : steps.flatMap((item) => (item === "import" ? [step, item] : [item]));
}

/** A number of artifact files, such as the ones a move left behind. */
export interface MoveArtifacts {
	files: number;
	bytes: number;
	/** The files, when they are known by name. */
	paths?: string[];
}

/** Files that did not copy, as a count for the person. */
export function leftArtifacts(left: readonly { path: string; size: number }[]): MoveArtifacts {
	return { files: left.length, bytes: left.reduce((sum, file) => sum + file.size, 0), paths: left.map((file) => file.path) };
}

/** Something the move left behind. */
export type MoveWarning =
	| {
			kind: "transcript" | "sidecar" | "interface" | "images";
			/** Why, for transcript and sidecar; for interface, the agent that runs in the terminal instead of Chat. */
			reason: string;
	  }
	/** With no files, they could not be counted. */
	| ({ kind: "artifacts" } & MoveArtifacts);

export interface MoveResult {
	projectId: string;
	sessionId: string;
	/** The Cloud agent resumes the conversation, or starts from the handoff note. */
	conversation: "transcript" | "note";
	/** What did not move as said, such as a conversation Cloud refused to take. */
	warnings?: MoveWarning[];
	/** Set when the session runs in AO Cloud but this machine did not record it. */
	completeError?: string;
}

/** What a move had pushed to origin before it failed. */
export interface MovePushed {
	branch: string;
	tip: string;
	/** The tip is the commit of the session's uncommitted files. */
	wip: boolean;
	several?: boolean;
}

function movePushed(m: { branch: string; tip: string; wip: boolean; repositories?: readonly { wip?: boolean }[] | null }): MovePushed {
	const { branch, tip, wip, repositories } = m;
	return repositories?.length ? { branch, tip, wip: repositories.some((repo) => repo.wip), several: true } : { branch, tip, wip };
}

/**
 * What a failed move that was not rolled back leaves to the user: "settle"
 * when Try again finishes it (its message says so), "unknown" when a call got
 * no answer, so nobody knows how far it got.
 */
export type MoveFollowUp = "settle" | "unknown";

/**
 * A failed move. rolledBack says the source agent was resumed. pushed is set
 * once the export pushed the branch: the uncommitted files are then a commit
 * on it, here and on origin, so the session is no longer as it was.
 */
export class MoveError extends Error {
	constructor(
		message: string,
		readonly step: MoveStep,
		readonly code: string | undefined,
		readonly rolledBack: boolean,
		readonly pushed?: MovePushed,
		readonly followUp?: MoveFollowUp,
		/** The branch Orchestrator Cloud may already have pushed when its export did not finish. */
		readonly mayBePushed?: string,
	) {
		super(message);
	}
}

/** How long a move export may run in Orchestrator Cloud: its request's lease. */
export const MOVE_EXPORT_BUDGET_MS = 5 * 60_000;

/** Cloud's export can no longer finish; details.branchMayBePushed says whether a worker took it. */
export const MOVE_EXPORT_TIMED_OUT = "MOVE_EXPORT_TIMED_OUT";

function exportRunning(answer: CloudCpMoveExportResult): answer is CloudCpMoveExportRunning {
	return "status" in answer && answer.status === "running";
}

/** How long to wait before asking for a running export again: Cloud's Retry-After, within 3 to 5 s. */
export function exportPollDelay(retryAfterMs: number | undefined): number {
	return Math.min(5_000, Math.max(3_000, retryAfterMs ?? 4_000));
}

const MAX_UNANSWERED_CLONE_ASKS = 20;

/** The code of a move that was cancelled. */
export const MOVE_CANCELLED = "MOVE_CANCELLED";

/** How long a cancelled move waits for an answer that says what it made in Cloud. */
const CANCEL_GRACE_MS = 10_000;

function moveCancelled(step: MoveStep, pushed?: MovePushed): MoveError {
	return new MoveError(appI18n.t("move.cancelled"), step, MOVE_CANCELLED, false, pushed);
}

/** call's answer, or cancelled when signal aborts and no answer comes within graceMs. */
function unlessCancelled<T>(signal: AbortSignal | undefined, cancelled: MoveError, call: Promise<T>, graceMs = 0): Promise<T> {
	if (!signal) return call;
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			timer = setTimeout(() => reject(cancelled), graceMs);
		};
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
		void call.then(resolve, reject).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
		});
	});
}

/** Asks Cloud. A cancelled move waits a while for an answer that says what it made there, then ends the request. */
function askCloud<T>(signal: AbortSignal | undefined, cancelled: MoveError, ask: (options?: { signal: AbortSignal }) => Promise<T>): Promise<T> {
	if (!signal) return ask();
	const request = new AbortController();
	return unlessCancelled(signal, cancelled, ask({ signal: request.signal }), CANCEL_GRACE_MS).catch((error: unknown) => {
		if (error === cancelled) request.abort();
		throw error;
	});
}

function stopIfCancelled(signal: AbortSignal | undefined, step: MoveStep, pushed?: MovePushed) {
	if (signal?.aborted) throw moveCancelled(step, pushed);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The message of a move whose call to this computer's Orchestrator got no answer. */
const NO_ANSWER = "This computer's Orchestrator did not answer, so the outcome is unknown. Check the session before trying again.";

/**
 * Makes a daemon call that may throw (no answer, a dropped connection) into
 * one whose failure is a MoveError that claims nothing was undone.
 */
async function unanswered<T>(call: () => Promise<T>, step: MoveStep, noAnswer: string, pushed?: MovePushed): Promise<T> {
	try {
		return await call();
	} catch {
		throw new MoveError(noAnswer, step, undefined, false, pushed, "unknown");
	}
}

/** The reasoning efforts Orchestrator Cloud's createSession accepts. */
const CLOUD_EFFORTS = new Set(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/** The Cloud reasoning effort for a local one, or undefined to leave Cloud's default. */
export function cloudReasoningEffort(local: string | undefined): string | undefined {
	const effort = local?.trim().toLowerCase();
	if (!effort) return undefined;
	if (effort === "off") return "none";
	return CLOUD_EFFORTS.has(effort) ? effort : undefined;
}

const CLOUD_APPROVAL_MODES = new Set(["default", "accept-edits", "auto", "bypass-permissions"]);

/** The session's approval mode as Cloud's createSession takes it, or undefined to leave Cloud's. */
export function cloudApprovalMode(local: string | undefined): CloudSessionRequest["approvalMode"] {
	return local && CLOUD_APPROVAL_MODES.has(local) ? (local as CloudSessionRequest["approvalMode"]) : undefined;
}

/** The body AO Cloud's createSession takes. */
export type CloudSessionRequest = Parameters<CloudCpClient["createSession"]>[1];

/**
 * A move's Cloud request across attempts. key is the createSession
 * idempotency key and the transcript import id: the move id at first, and a
 * fresh one after Cloud refused a create, since the next request differs.
 */
export interface MoveCloudRequest {
	current?: CloudSessionRequest;
	imagesOmitted?: number;
	key?: string;
	pushed?: MovePushed;
	createUnsettled?: boolean;
	/** The artifact files current does not carry, for an attempt that does not export again. */
	artifacts?: MoveArtifacts;
	/**
	 * Whether the agent here was running when this move first stopped it. A
	 * rollback starts it again only then: an agent that had already exited
	 * stays as the user left it. Kept across attempts, since a later attempt
	 * finds the agent stopped by the first.
	 */
	agentWasRunning?: boolean;
	/** The id the artifact files upload under: kept across tries, so a retry sends only what is missing. */
	artifactImportId?: string;
	/** The Cloud session the create made, which a cancel deletes. */
	cloudSessionId?: string;
}

/** Cloud refused a move's export because it could not save the latest conversation. */
export const TRANSCRIPT_NOT_CAPTURED = "MOVE_TRANSCRIPT_NOT_CAPTURED";

/** Cloud kept a moved session's copy: it was restarted or used after the move's export. */
export const MOVE_COPY_IN_USE = "MOVE_COPY_IN_USE";

/** Cloud did not start the agent again: the move's export still runs and holds the session. */
export const MOVE_IN_PROGRESS = "MOVE_IN_PROGRESS";

/**
 * Refusals of a move's export that Cloud makes before it asks the worker
 * anything (messages still queued, an interface or agent switch in progress):
 * nothing stopped, committed or pushed.
 */
const EXPORT_REFUSED_UNTOUCHED = new Set(["MOVE_TURNS_QUEUED", "INTERFACE_TRANSITION_IN_PROGRESS"]);

/** Whether a failed move left the Cloud session as it was: its export was refused before anything stopped. */
export function moveLeftSessionAsItWas(error: MoveError): boolean {
	return error.step === "export" && error.code !== undefined && EXPORT_REFUSED_UNTOUCHED.has(error.code);
}

/**
 * The Cloud project a move creates when Orchestrator Cloud has none for the
 * repository: through the organization's GitHub App when it grants the
 * repository (no GitHub token involved), or, for someone who still has a
 * GitHub token saved in Cloud and no App grant, from the repository URL.
 * Either way only a Cloud project is made, for the repository that exists.
 */
export type MoveNewProject = (
	| { kind: "github"; repositoryKey: string; request: CloudCpCreateGitHubProjectRequest }
	| { kind: "token"; repositoryKey: string; request: CloudCpCreateProjectRequest }
) & {
	/**
	 * Every key an existing Cloud project of the repository may be listed
	 * under, such as the origin's old name after the repository was renamed
	 * or transferred. Only repositoryKey when unset.
	 */
	repositoryKeys?: readonly string[];
	workspaceKeys?: readonly string[];
};

/** AO Cloud's answer when the organization already has a live project for the repository. */
export const PROJECT_REPOSITORY_EXISTS = "project_repository_exists";

export interface MoveDeps {
	source: DaemonClient;
	cloud: Pick<CloudCpClient, "createSession" | "createProject" | "createGitHubProject" | "listProjects" | "getSessionStart" | "deleteSession">;
	onStep?: (step: MoveStep) => void;
	wait?: (ms: number) => Promise<void>;
	now?: () => number;
	/** Called with the Cloud project the move created, so Try again moves into it. */
	onProjectCreated?: (projectId: string) => void;
	/**
	 * Holds the Cloud request of the move's first export. AO Cloud accepts a
	 * reused idempotency key only with the same body, and a retry's export
	 * differs (a new note time, a branch already pushed), so a retry under the
	 * same moveId resends this one, with pushed, what its export pushed.
	 * createUnsettled is set once a create got no clear answer: Try again then
	 * asks Cloud for that session before anything else, and nothing resumes the
	 * agent here.
	 */
	cloudRequest?: MoveCloudRequest;
	transcriptUnavailable?: string;
	transcriptLimits?: { maxTranscriptBytes?: number; maxTranscriptUploadBytes?: number };
	/**
	 * Called with the Cloud request just before each create, so the caller can
	 * keep it past a quit: a relaunch then finishes this move under the same
	 * key instead of starting a second Cloud session.
	 */
	onCreate?: (pending: { request: CloudSessionRequest; key: string; pushed?: MovePushed; artifacts?: MoveArtifacts; agentWasRunning?: boolean }) => void;
	/**
	 * Uploads the agent's conversation, gzipped, under importId for the Cloud
	 * session to resume. Unset when Cloud cannot resume it, which leaves the
	 * handoff note.
	 */
	uploadTranscript?: (importId: string, harness: string, agentSessionId: string, gzip: Uint8Array) => Promise<void>;
	/** Uploads the conversation's sidecar folder (subagents, saved tool output) to the same import. */
	uploadTranscriptSidecar?: (importId: string, gzip: Uint8Array) => Promise<void>;
	/**
	 * Uploads the session's artifact files under importId, answers with the id
	 * createSession names them by (absent when none arrived) and the files that
	 * stay here. Unset when Cloud cannot take them, which leaves them all here.
	 */
	uploadArtifacts?: (importId: string) => Promise<{ importId?: string; left: { path: string; size: number }[] }>;
	/** Rewords the source daemon's refusal by its code; any recovery guidance is appended after it. */
	sourceErrorText?: (code: string | undefined, message: string, details?: Record<string, unknown>) => string;
	/** The message when the source's Orchestrator does not answer; this computer's by default. */
	noAnswerText?: string;
	/** Aborts once the move is cancelled: it then ends without undoing anything, which the caller does. */
	signal?: AbortSignal;
}

/**
 * Moves a worker session to AO Cloud: stop its agent, push its branch, start
 * a Cloud session on that branch, then mark it moved here. Until the Cloud
 * session exists a failure resumes the source agent; after the push the error
 * says what was pushed. moveId makes each call safe to retry.
 */
export async function moveSession(
	input: {
		sessionId: string;
		sourceLabel?: string;
		target: MoveTarget;
		createProject?: MoveNewProject;
		moveId?: string;
		/** The artifact files as the preview counted them, for a retry that does not export again. */
		artifacts?: MoveArtifacts;
		repositories?: boolean;
	},
	deps: MoveDeps,
): Promise<MoveResult> {
	const { sessionId, target } = input;
	const { signal } = deps;
	const moveId = input.moveId ?? crypto.randomUUID();
	const noAnswer = deps.noAnswerText ?? NO_ANSWER;
	const path = { params: { path: { sessionId } } };

	let projectId = target.projectId;
	if (!projectId) {
		const create = input.createProject;
		if (!create) throw new MoveError("No cloud project to move the session into", "project", undefined, true);
		if (create.kind === "token") {
			const defaultBranch = create.request.defaultBranch?.trim();
			if (!defaultBranch || defaultBranch === "auto") {
				throw new MoveError("Orchestrator could not tell the repository's default branch, so it cannot create the Cloud project.", "project", undefined, true);
			}
		}
		// The agent here has not stopped yet, so a failure leaves the session as it was.
		deps.onStep?.("project");
		try {
			projectId = (await askCloud(signal, moveCancelled("project"), (options) => create.kind === "github"
				? deps.cloud.createGitHubProject(target.orgId, create.request, { idempotencyKey: `${moveId}-github-project`, ...options })
				: deps.cloud.createProject(target.orgId, create.request, { idempotencyKey: `${moveId}-project`, ...options }))).project.id;
		} catch (error) {
			stopIfCancelled(signal, "project");
			// The organization has a project for the repository already, one this
			// computer did not list: the session moves into it.
			const existing = error instanceof CloudCpError && error.code === PROJECT_REPOSITORY_EXISTS
				? await (create.workspaceKeys
					? findCloudWorkspace(deps.cloud, target.orgId, create.workspaceKeys)
					: findCloudProject(deps.cloud, target.orgId, create.repositoryKeys ?? [create.repositoryKey])).catch(() => undefined)
				: undefined;
			if (!existing) {
				const reason = error instanceof CloudCpError && error.status !== 0 ? error : "Could not reach Orchestrator Cloud.";
				const role = create.workspaceKeys && error instanceof CloudCpError && error.status === 403 ? " A Cloud project with several repositories needs an organization owner or admin." : "";
				throw new MoveError(apiErrorMessage(reason, "Could not connect the repository to Orchestrator Cloud") + role, "project", errorCode(error), true);
			}
			projectId = existing;
		}
		deps.onProjectCreated?.(projectId);
	}

	const state = deps.cloudRequest ?? {};
	const settle = "The agent here stays stopped; Try again finishes the move.";
	// Said after the move: what the conversation upload could not carry.
	let warnings: MoveWarning[] = [];
	let artifacts = state.artifacts ?? input.artifacts;
	// While a create of this move may have made the Cloud session, the agent here
	// must not resume: both could then work on the branch.
	const rollback = async (step: MoveStep, error: unknown, fallback: string, pushed?: MovePushed): Promise<never> => {
		if (signal?.aborted || apiErrorCode(error) === MOVE_CANCELLED) throw moveCancelled(step, pushed);
		const message = apiErrorMessage(error, fallback);
		// Only the export's refusal comes from the source daemon; Cloud's are left as they are.
		const refusal = step === "export" && deps.sourceErrorText ? deps.sourceErrorText(apiErrorCode(error), message, apiErrorDetails(error)) : message;
		if (state.createUnsettled) {
			throw new MoveError(
				`${refusal} An earlier attempt may already have started the session in the cloud. ${settle}`,
				step,
				apiErrorCode(error),
				false,
				pushed,
				"settle",
			);
		}
		// The agent was not running when the move began: the session is as the
		// user left it, so nothing starts it. The move is ended here all the
		// same (resume-agent would have ended it), so the session does not keep
		// a move in progress whose id a later move would take up.
		if (state.agentWasRunning === false) {
			await deps.source
				.POST("/api/v1/sessions/{sessionId}/move/abandon", { ...path, body: { moveId } })
				.catch(() => undefined);
			throw new MoveError(refusal, step, apiErrorCode(error), true, pushed);
		}
		let resumed: boolean | undefined;
		try {
			resumed = !(await deps.source.POST("/api/v1/sessions/{sessionId}/resume-agent", path)).error;
		} catch {
			// No answer: the agent may or may not be running again.
		}
		throw new MoveError(
			resumed === undefined ? `${refusal} ${noAnswer}` : refusal,
			step,
			apiErrorCode(error),
			resumed === true,
			pushed,
			resumed === undefined ? "unknown" : undefined,
		);
	};

	// A create whose answer was lost may still have made the session, and asking
	// again under the same key returns it. The agent here resumes only when
	// Cloud refuses and no create of this move went unanswered; a later refusal
	// (an expired sign-in, say) does not say the earlier one made nothing.
	const startInCloud = async (request: CloudSessionRequest, pushed?: MovePushed): Promise<MoveResult> => {
		stopIfCancelled(signal, "import", pushed);
		let cloudSessionId: string | undefined;
		let failure: unknown;
		const key = state.key ?? moveId;
		deps.onCreate?.({ request, key, pushed, artifacts, agentWasRunning: state.agentWasRunning });
		for (let attempt = 0; attempt < 2 && cloudSessionId === undefined; attempt++) {
			try {
				cloudSessionId = (await askCloud(signal, moveCancelled("import", pushed), (options) =>
					deps.cloud.createSession(target.orgId, request, { idempotencyKey: key, ...options }))).session.id;
			} catch (error) {
				failure = error;
				if (cloudRefused(error)) break;
				state.createUnsettled = true;
				stopIfCancelled(signal, "import", pushed);
			}
		}
		if (cloudSessionId === undefined) {
			if (cloudRefused(failure) && !state.createUnsettled) {
				// Cloud made no session, and the agent here resumes and may go on:
				// Try again builds a fresh request, with the conversation as it is
				// then, under a fresh key.
				state.current = undefined;
				state.key = crypto.randomUUID();
				state.artifacts = undefined;
				// Expired or already used: the files upload again under another id.
				if (errorCode(failure) === "artifact_import_not_found") state.artifactImportId = crypto.randomUUID();
				return rollback("import", failure, "Could not start the session in the cloud", pushed);
			}
			throw new MoveError(
				cloudRefused(failure)
					? `${apiErrorMessage(failure)} An earlier attempt may already have started the session in the cloud. ${settle}`
					: `Orchestrator Cloud did not answer, so the session may already be starting there. ${settle}`,
				"import",
				errorCode(failure),
				false,
				pushed,
				"settle",
			);
		}

		state.cloudSessionId = cloudSessionId;
		if (request.repositories) {
			// Until every repository is in place, Cloud may still fail to fetch one.
			state.createUnsettled = true;
			const failed = await waitForPlacedRepositories(deps, target.orgId, cloudSessionId, settle, pushed);
			if (failed) {
				try {
					await deps.cloud.deleteSession(target.orgId, cloudSessionId);
				} catch (error) {
					if (!(error instanceof CloudCpError && error.status === 404)) {
						throw new MoveError(`${failed.message} Orchestrator Cloud did not delete that session yet. ${settle}`, "import", failed.code, false, pushed, "settle");
					}
				}
				state.createUnsettled = false;
				state.cloudSessionId = undefined;
				state.current = undefined;
				state.key = crypto.randomUUID();
				state.artifacts = undefined;
				state.artifactImportId = crypto.randomUUID();
				return rollback("import", failed, "Orchestrator Cloud could not put every repository in place", pushed);
			}
		}

		stopIfCancelled(signal, "import", pushed);
		if (state.imagesOmitted && request.transcriptImportId) warnings.push({ kind: "images", reason: "too_large" });
		deps.onStep?.("complete");
		const { error: unrecorded } = await deps.source
			.POST("/api/v1/sessions/{sessionId}/move/complete", {
				...path,
				body: { moveId, orgId: target.orgId, sessionId: cloudSessionId },
			})
			.catch((error: unknown) => ({ error }));
		if (unrecorded && (signal?.aborted || apiErrorCode(unrecorded) === MOVE_CANCELLED)) throw moveCancelled("complete", pushed);
		// The session runs in Cloud, unless the move was cancelled; the caller retries a failed record.
		const completeError = unrecorded ? apiErrorMessage(unrecorded, "Could not mark the session as moved") : undefined;
		// Files that could be neither counted nor copied are said without a number.
		const stayed = artifacts?.files ? artifacts : artifacts || !deps.uploadArtifacts ? undefined : { files: 0, bytes: 0 };
		const left: MoveWarning[] = stayed ? [...warnings, { kind: "artifacts", ...stayed }] : warnings;
		return {
			projectId: request.projectId,
			sessionId: cloudSessionId,
			conversation: request.transcriptImportId ? "transcript" : "note",
			...(left.length > 0 ? { warnings: left } : {}),
			...(completeError ? { completeError } : {}),
		};
	};

	// Try again after an unanswered create asks Cloud for that session first:
	// exporting again could find the branch already moved on by it.
	if (state.createUnsettled && state.current) {
		deps.onStep?.("import");
		return startInCloud(state.current, state.pushed);
	}

	stopIfCancelled(signal, "stop");
	deps.onStep?.("stop");
	const stopped = await unanswered(() => deps.source.POST("/api/v1/sessions/{sessionId}/exit-agent", path), "stop", noAnswer);
	if (stopped.error && apiErrorCode(stopped.error) !== "AGENT_EXITED") {
		throw new MoveError(apiErrorMessage(stopped.error, "Could not stop the agent"), "stop", apiErrorCode(stopped.error), false);
	}
	// AGENT_EXITED: it had already stopped. Only this move's first stop says
	// whether it was running; a Try again finds it stopped by that one.
	state.agentWasRunning ??= !stopped.error;

	stopIfCancelled(signal, "stop");
	deps.onStep?.("export");
	// No answer may still mean the branch was pushed, so nothing resumes the agent.
	const exported = await unanswered(
		() =>
			deps.source.POST("/api/v1/sessions/{sessionId}/move/export", {
				...path,
				body: { moveId, ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}), ...(deps.uploadArtifacts ? { artifactsCopied: true } : {}), ...(input.repositories ? { repositories: true } : {}) },
			}),
		"export",
		noAnswer,
	);
	if (exported.error || !exported.data) return rollback("export", exported.error, "Could not push the session");

	const m = exported.data.manifest;
	if (input.repositories && !(m.repositories && m.repositories.length > 1 && m.repositories.every((repo) => repo.tip))) {
		return rollback("export", undefined, "This computer's Orchestrator did not say where every repository is, so nothing moved.");
	}
	const pushed = movePushed(m);
	stopIfCancelled(signal, "export", pushed);
	// The preview's zero may be old by now: the agent ran until the stop.
	artifacts = exported.data.artifacts ?? (artifacts?.files ? artifacts : undefined);
	// Not a reason to stop the move: what does not arrive stays here and is named.
	let artifactImportId: string | undefined;
	if (!state.current) {
		// Without a count there may still be files, so the upload looks for itself.
		if (deps.uploadArtifacts && artifacts?.files !== 0) {
			deps.onStep?.("artifacts");
			// The move's own id, which the export recorded: a reload mid-upload goes on with the same import.
			state.artifactImportId ??= moveId;
			try {
				const uploaded = await unlessCancelled(signal, moveCancelled("artifacts", pushed), deps.uploadArtifacts(state.artifactImportId));
				artifactImportId = uploaded.importId;
				// Cloud may have refused that id: Try again goes on with the one that took the files.
				if (uploaded.importId) state.artifactImportId = uploaded.importId;
				artifacts = leftArtifacts(uploaded.left);
			} catch {
				// Nothing is known to have arrived, so all of them stay.
			}
			stopIfCancelled(signal, "artifacts", pushed);
		}
		state.artifacts = artifacts;
	}
	deps.onStep?.("import");
	const sameAgent = target.harness === cloudHarness(m.harness);
	const effort = sameAgent ? cloudReasoningEffort(m.effort) : undefined;
	// The approval mode is a session setting like review and CI: it moves with the session.
	const approvalMode = sameAgent ? cloudApprovalMode(m.permissions) : undefined;
	// Cloud resumes a conversation only in the agent that wrote it.
	const carried = state.current || !sameAgent
		? undefined
		: await unlessCancelled(signal, moveCancelled("import", pushed), carryTranscript(deps, path, state.key ?? moveId, target.harness));
	const transcriptImportId = carried?.importId;
	warnings = carried?.warnings ?? [];
	if (!state.current) {
		state.imagesOmitted = carried?.imagesOmitted;
		if (!transcriptImportId) {
			const reason = !sameAgent ? "agent_changed" : carried?.failure ?? deps.transcriptUnavailable ?? "unavailable";
			console.warn("Cloud move falling back to the summary note", { sessionId: input.sessionId, reason });
		}
	}
	// The session keeps its interface: a session in Chat stays in Chat when
	// Cloud runs its agent there, and otherwise continues in the terminal.
	const inChat = m.mode === "chat";
	if (inChat && !target.chat) warnings.push({ kind: "interface", reason: target.harness });
	const request: CloudSessionRequest = state.current ?? {
		projectId,
		kind: "worker",
		harness: target.harness,
		displayName: clipCodeUnits(m.displayName || target.harness, 100),
		prompt: exported.data.handoffNote,
		branch: m.branch,
		interfaceMode: inChat && target.chat ? "chat" : "tui",
		...(sameAgent && m.model ? { model: m.model } : {}),
		...(effort ? { reasoningEffort: effort } : {}),
		...(approvalMode ? { approvalMode } : {}),
		...(transcriptImportId ? { transcriptImportId } : {}),
		...(artifactImportId ? { artifactImportId } : {}),
		...(m.repositories?.length ? { repositories: m.repositories.map((repo) => ({ url: repo.url, commit: repo.tip ?? "" })) } : {}),
	};
	state.current = request;
	state.pushed = pushed;
	return startInCloud(request, pushed);
}

export const MOVE_START_BUDGET_MS = 10 * 60_000;

async function waitForPlacedRepositories(
	deps: Pick<MoveDeps, "cloud" | "wait" | "now" | "signal">,
	orgId: string,
	cloudSessionId: string,
	settle: string,
	pushed?: MovePushed,
): Promise<{ code: string; message: string } | undefined> {
	const wait = deps.wait ?? pause;
	const now = deps.now ?? Date.now;
	const started = now();
	for (;;) {
		stopIfCancelled(deps.signal, "import", pushed);
		try {
			const left = MOVE_START_BUDGET_MS - (now() - started);
			const limit = AbortSignal.timeout(Math.max(1, Math.min(30_000, left)));
			const start = await deps.cloud.getSessionStart(orgId, cloudSessionId, { signal: deps.signal ? AbortSignal.any([limit, deps.signal]) : limit });
			if (start.state === "placed") return undefined;
			if (start.state === "failed") return start.error ?? { code: "MOVE_START_FAILED", message: "Orchestrator Cloud could not put every repository in place." };
		} catch (error) {
			if (cloudRefused(error)) {
				throw new MoveError(`${apiErrorMessage(error)} ${settle}`, "import", errorCode(error), false, pushed, "settle");
			}
		}
		if (now() - started >= MOVE_START_BUDGET_MS) {
			throw new MoveError(`Orchestrator Cloud is still putting the repositories in place. ${settle}`, "import", undefined, false, pushed, "settle");
		}
		await unlessCancelled(deps.signal, moveCancelled("import", pushed), wait(3_000));
	}
}

/** Orchestrator Cloud runs OpenCode 2 as "opencode"; this machine runs it as "opencode-v2". */
export function cloudHarness(local: string): string {
	return local === "opencode-v2" ? "opencode" : local;
}

/** The harness this machine runs Orchestrator Cloud's harness as. */
export function localHarness(cloud: string): string {
	return cloud === "opencode" ? "opencode-v2" : cloud;
}

async function readTranscriptStream(response: Response) {
	const { headers, body } = response;
	const agentSessionId = decodeURIComponent(headers.get("X-AO-Agent-Session-ID") ?? "");
	const size = Number(headers.get("X-AO-Transcript-Bytes"));
	const sidecarSize = Number(headers.get("X-AO-Sidecar-Bytes"));
	const invalid = () => new AoError("MOVE_TRANSCRIPT_INVALID", "This computer returned an incomplete conversation.");
	if (!body || !agentSessionId || !Number.isSafeInteger(size) || size <= 0 || size > MAX_TRANSCRIPT_UPLOAD_BYTES ||
		!Number.isSafeInteger(sidecarSize) || sidecarSize < 0 || sidecarSize > MAX_CLOUD_CP_BINARY_BYTES) {
		await body?.cancel();
		throw invalid();
	}
	const transcriptGzip = new Uint8Array(size);
	const sidecarGzip = sidecarSize ? new Uint8Array(sidecarSize) : undefined;
	const reader = body.getReader();
	let offset = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (offset + value.length > size + sidecarSize) {
				await reader.cancel();
				throw invalid();
			}
			const first = Math.min(value.length, Math.max(0, size - offset));
			if (first) transcriptGzip.set(value.subarray(0, first), offset);
			if (first < value.length) sidecarGzip?.set(value.subarray(first), offset + first - size);
			offset += value.length;
		}
	} finally {
		reader.releaseLock();
	}
	if (offset !== size + sidecarSize) throw invalid();
	return {
		agentSessionId, transcriptGzip, sidecarGzip,
		imagesOmitted: Number(headers.get("X-AO-Images-Omitted")) || undefined,
		sidecarOmitted: headers.get("X-AO-Sidecar-Omitted"),
	};
}

/**
 * Uploads the stopped agent's conversation for the Cloud session to resume
 * and returns the id createSession names it by. A conversation that cannot
 * move leaves the session to start from the handoff note, and a sidecar folder
 * that cannot leaves the transcript moving alone; either is returned as a
 * warning with its reason, never dropped silently.
 */
async function carryTranscript(
	deps: MoveDeps,
	path: { params: { path: { sessionId: string } } },
	importId: string,
	harness: string,
): Promise<{ importId?: string; warnings: MoveWarning[]; imagesOmitted?: number; failure?: string }> {
	if (!deps.uploadTranscript) return { warnings: [] };
	let transcript;
	try {
		const limits = deps.transcriptLimits;
		const route = "/api/v1/sessions/{sessionId}/move/transcript";
		const answer = limits?.maxTranscriptBytes || limits?.maxTranscriptUploadBytes
			? await deps.source.GET(route, { params: { ...path.params, query: limits }, headers: { Accept: "application/octet-stream" }, parseAs: "stream" })
			: await deps.source.GET(route, path);
		if (!answer.data) return { failure: apiErrorCode(answer.error) ?? "export_failed", warnings: [{ kind: "transcript", reason: apiErrorMessage(answer.error, "This computer could not read the conversation.") }] };
		if (answer.response?.headers?.get("content-type") === "application/octet-stream") {
			transcript = await readTranscriptStream(answer.response);
		} else {
			const json: components["schemas"]["ControllersMoveTranscriptResponse"] = answer.data instanceof ReadableStream ? await answer.response.json() : answer.data;
			transcript = {
				agentSessionId: json.agentSessionId,
				transcriptGzip: base64ToBytes(json.transcriptGzip),
				sidecarGzip: json.sidecarGzip ? base64ToBytes(json.sidecarGzip) : undefined,
				imagesOmitted: json.imagesOmitted,
				sidecarOmitted: json.sidecarOmitted,
			};
		}
	} catch (error) {
		if (error instanceof AoError) return { failure: "export_failed", warnings: [{ kind: "transcript", reason: error.message }] };
		return { failure: "daemon_unreachable", warnings: [{ kind: "transcript", reason: "This computer's Orchestrator did not answer." }] };
	}
	if (deps.signal?.aborted) return { warnings: [] };
	try {
		await deps.uploadTranscript(importId, harness, transcript.agentSessionId, transcript.transcriptGzip);
	} catch (error) {
		return { failure: "upload_failed", warnings: [{ kind: "transcript", reason: apiErrorMessage(error, "The upload failed.") }] };
	}
	const warnings: MoveWarning[] = [];
	if (transcript.sidecarOmitted) {
		warnings.push({ kind: "sidecar", reason: transcript.sidecarOmitted === "too_large" ? "It is over Orchestrator Cloud's upload limit." : "This computer could not read it." });
	} else if (transcript.sidecarGzip && deps.uploadTranscriptSidecar && !deps.signal?.aborted) {
		try {
			await deps.uploadTranscriptSidecar(importId, transcript.sidecarGzip);
		} catch (error) {
			warnings.push({ kind: "sidecar", reason: apiErrorMessage(error, "The upload failed.") });
		}
	}
	return { importId, warnings, imagesOmitted: transcript.imagesOmitted };
}

export interface MoveHereDeps {
	daemon: DaemonClient;
	cloud: Pick<CloudCpClient, "exportSessionMove" | "getSessionMoveExport" | "restartSessionAgent" | "deleteSession">;
	/**
	 * Called with the export's moveId while Orchestrator Cloud is still on it,
	 * and with undefined once it is done or can no longer finish: Try again
	 * waits on a running export instead of starting another.
	 */
	onExportMove?: (moveId: string | undefined) => void;
	/** Called with the finished export's moveId, which a cancel names. */
	onExported?: (moveId: string) => void;
	/** Called while Orchestrator Cloud is still on the export, with how long it has run. */
	onExportRunning?: (elapsedMs: number) => void;
	/** Waits between asks for a running export or clone; tests make it instant. */
	wait?: (ms: number) => Promise<void>;
	now?: () => number;
	onStep?: (step: MoveStep) => void;
	/** Called with the project a clone made, so Try again moves into it instead of cloning again. */
	onCloned?: (projectId: string) => void;
	/**
	 * Called with the project just before the import here, so the caller can
	 * keep the move id past a quit: this computer then returns the session it
	 * started instead of starting a second one.
	 */
	onImport?: (projectId: string) => void;
	/**
	 * Called when an import got no clear answer (no reply, a server error, or a
	 * replay this computer could not settle): the caller keeps it, and passes
	 * importUnsettled on every later attempt of this move.
	 */
	onImportUnsettled?: () => void;
	/** Downloads the session's artifact files for the import here to place, and answers with the ones that did not arrive. */
	downloadArtifacts?: (files: MoveCloudArtifactFile[]) => Promise<{ files: { path: string; registered: boolean }[]; left: { path: string; size: number }[] }>;
	/** Aborts once the move is cancelled: it then ends without undoing anything, which the caller does. */
	signal?: AbortSignal;
}

type MoveCloudArtifactFile = NonNullable<CloudCpMoveExportResponse["artifacts"]>["files"][number];

/** The repository to clone when no project here has it, and the folder to clone it into. */
export interface MoveHereClone {
	remoteUrl: string;
	destinationParent: string;
	repoKey: string;
	workspace?: { name: string; remoteUrls: string[] };
}

/** The Cloud session's settings the session keeps here; Cloud's export does not carry them. */
export type MoveHereSettings = { autoReview: boolean; terminateOnPrMerge: boolean; autoInjectReview: boolean; autoInjectCI: boolean };

export interface MoveHereResult {
	projectId: string;
	sessionId: string;
	conversation: "transcript" | "note";
	/** What did not carry over, such as subagent transcripts that stayed in Cloud. */
	warnings: string[];
	/** Set when the session runs here but Orchestrator Cloud did not delete its copy. */
	deleteError?: string;
	/** The Cloud session is kept: it holds the only full copy of a conversation that did not all move here. */
	keptInCloud?: true;
	/** Artifact files that did not arrive here; the Cloud session, which has them, is kept. */
	artifactsLeft?: MoveArtifacts;
	/** Cloud could not confirm its artifact files were up to date, so the Cloud session is kept. */
	artifactsUnconfirmed?: true;
	/** Cloud did not say which artifact files the session has, so none were copied and the Cloud session is kept. */
	artifactsUnlisted?: true;
	/** The Cloud session is kept because it was restarted or used after the move's export. */
	copyInUse?: true;
	/** The export's id, which deletes the Cloud session only as the copy this move left. */
	exportMoveId?: string;
}

/**
 * Moves an Orchestrator Cloud session to a project on this computer, cloning
 * the repository first when no project here has it. Cloud
 * stops its agent and pushes its branch, this computer starts the session on
 * that branch, then the Cloud session is deleted, unless part of its
 * conversation did not move here. Until this computer has the session a
 * failure starts the Cloud agent again. moveId makes each call safe to retry.
 */
export async function moveSessionHere(
	input: {
		orgId: string;
		cloudSessionId: string;
		projectId?: string;
		clone?: MoveHereClone;
		moveId: string;
		settings: MoveHereSettings;
		/** Cloud's preview listed a conversation: the move must bring it, or keep the Cloud session. */
		expectTranscript?: boolean;
		/** Cloud keeps artifact files, so an export that lists none at all may leave some behind. */
		cloudKeepsArtifacts: boolean;
		/** An export Cloud is still running for this move (a 202): Try again waits on it. */
		exportMoveId?: string;
		/** The id for the export this starts, which a cancel names before Cloud answers. */
		newExportId?: string;
		/** The session's branch, as Cloud's preview named it, for what a failed export may have pushed. */
		branch?: string;
		/**
		 * An earlier attempt's import got no clear answer, so a session may be
		 * running here under this moveId. Cloud's agent then stays stopped on
		 * any failure until the import is reconciled (Try again returns that
		 * session) or this computer refuses it outright.
		 */
		importUnsettled?: boolean;
		repositories?: boolean;
		/** The preview's looseFiles.id: the files the person agreed to leave behind. */
		looseFilesId?: string;
	},
	deps: MoveHereDeps,
): Promise<MoveHereResult> {
	const { orgId, cloudSessionId } = input;
	const { signal } = deps;
	let projectId = input.projectId;
	if (!projectId) {
		if (!input.clone) throw new MoveError("No project here to move the session into", "clone", undefined, true);
		// Nothing in Cloud has stopped yet, so a failed clone leaves the session as it was.
		deps.onStep?.("clone");
		try {
			projectId = await cloneForMove(deps, input.clone, input.moveId);
		} catch (error) {
			throw error instanceof MoveError ? error : new MoveError(apiErrorMessage(error, "Could not clone the repository"), "clone", undefined, true);
		}
		deps.onCloned?.(projectId);
	}
	// Set when Cloud refuses the restart because the move's export still runs
	// (MOVE_IN_PROGRESS): it holds the session until that export ends.
	let exportHoldsSession = false;
	const restart = () =>
		deps.cloud.restartSessionAgent(orgId, cloudSessionId).then(
			() => true,
			(error: unknown) => {
				exportHoldsSession = error instanceof CloudCpError && error.code === MOVE_IN_PROGRESS;
				return false;
			},
		);

	stopIfCancelled(signal, "clone");
	// One Cloud call stops the agent and pushes; a failure is shown on the push.
	// Cloud answers within about 50 s, with the move or with the export still
	// running (its moveId), which is asked again until done, within its lease.
	deps.onStep?.("stop");
	const wait = deps.wait ?? pause;
	const now = deps.now ?? Date.now;
	const started = now();
	let exportMoveId = input.exportMoveId;
	const several = input.repositories ? { repositories: true } : {};
	let exported: CloudCpMoveExportResponse;
	try {
		const named = exportMoveId ? { moveId: exportMoveId } : input.newExportId ? { newMoveId: input.newExportId } : undefined;
		let answer = await askCloud(signal, moveCancelled("export"), (options) =>
			deps.cloud.exportSessionMove(orgId, cloudSessionId, { ...named, ...several, ...(input.looseFilesId ? { looseFilesId: input.looseFilesId } : {}), ...options }));
		while (exportRunning(answer)) {
			exportMoveId = answer.moveId;
			deps.onExportMove?.(exportMoveId);
			stopIfCancelled(signal, "export");
			if (now() - started >= MOVE_EXPORT_BUDGET_MS) {
				throw new MoveError(
					"Orchestrator Cloud is still moving the session. Its agent stays stopped; Try again waits on that move.",
					"export", undefined, false, undefined, "settle", input.branch,
				);
			}
			deps.onExportRunning?.(now() - started);
			await unlessCancelled(signal, moveCancelled("export"), wait(exportPollDelay(answer.retryAfterMs)));
			const asking = input.repositories
				? deps.cloud.getSessionMoveExport(orgId, cloudSessionId, exportMoveId, several)
				: deps.cloud.getSessionMoveExport(orgId, cloudSessionId, exportMoveId);
			answer = await unlessCancelled(signal, moveCancelled("export"), asking);
		}
		exported = answer;
	} catch (error) {
		deps.onStep?.("export");
		if (error instanceof MoveError) throw error;
		if (signal?.aborted || errorCode(error) === MOVE_CANCELLED) throw moveCancelled("export");
		// An earlier import may have started the session here: Cloud's agent
		// must not run beside it, so nothing starts it again.
		if (input.importUnsettled) {
			// An export that timed out can no longer answer: Try again must not
			// wait on its id forever. Cloud still holds the session for the
			// export the earlier import came from, so asking again answers with
			// that one; nothing exports afresh, and nothing restarts.
			if (error instanceof CloudCpError && error.code === MOVE_EXPORT_TIMED_OUT) deps.onExportMove?.(undefined);
			throw new MoveError(
				`${apiErrorMessage(error, "Orchestrator Cloud did not finish the export.")} ${IMPORT_UNSETTLED}`,
				"export", errorCode(error), false, undefined, "settle", input.branch,
			);
		}
		// Cloud pushed but could not save the latest conversation: the Cloud
		// session is kept and its agent starts again.
		if (error instanceof CloudCpError && error.code === TRANSCRIPT_NOT_CAPTURED) {
			deps.onExportMove?.(undefined);
			throw new MoveError(apiErrorMessage(error, "Orchestrator Cloud could not save the latest conversation."), "export", TRANSCRIPT_NOT_CAPTURED,
				await restart(), undefined, undefined, input.branch || "the session's branch");
		}
		if (error instanceof CloudCpError && error.code === MOVE_EXPORT_TIMED_OUT) {
			// That export can no longer finish: Try again starts another, which
			// reuses a WIP commit it pushed.
			deps.onExportMove?.(undefined);
			const mayBePushed = error.details?.branchMayBePushed === true;
			throw new MoveError(
				mayBePushed ? "Orchestrator Cloud did not finish this move in time." : "The move did not start in time: nothing was stopped, committed or pushed.",
				"export", MOVE_EXPORT_TIMED_OUT, await restart(), undefined, undefined, mayBePushed ? input.branch || "the session's branch" : undefined,
			);
		}
		// An export known to be running is not refused by a lost answer: the
		// agent stays stopped, and Try again waits on it.
		if (exportMoveId && !cloudRefused(error)) {
			throw new MoveError(
				"Orchestrator Cloud did not answer while it moved the session. Its agent stays stopped; Try again waits on that move.",
				"export", errorCode(error), false, undefined, "settle", input.branch,
			);
		}
		deps.onExportMove?.(undefined);
		const reason = error instanceof CloudCpError && error.status !== 0 ? error : "Could not reach Orchestrator Cloud.";
		const message = apiErrorMessage(reason, "Could not push the session");
		// Refused before the worker was asked: nothing stopped, so nothing is
		// started again, and a restart could cut into a switch in progress.
		if (error instanceof CloudCpError && EXPORT_REFUSED_UNTOUCHED.has(error.code ?? "")) {
			throw new MoveError(message, "export", error.code, true);
		}
		const restarted = await restart();
		// The export runs after all (its answer was lost before its moveId
		// came back): Try again asks Cloud again, which answers with that move.
		if (exportHoldsSession) {
			throw new MoveError(
				"Orchestrator Cloud is still moving the session. Its agent stays stopped; Try again waits on that move.",
				"export", MOVE_IN_PROGRESS, false, undefined, "settle", input.branch,
			);
		}
		throw new MoveError(message, "export", errorCode(error), restarted);
	}
	// A later Try again asks Cloud again: while this move holds the session
	// Cloud answers with it (the same moveId), and once the move ended or was
	// abandoned it runs a new export, as the agent may have run again by then.
	deps.onExportMove?.(undefined);
	if (exported.moveId) deps.onExported?.(exported.moveId);

	const { interface: cloudInterface, ...m } = exported.manifest;
	const pushed = movePushed(m);
	stopIfCancelled(signal, "export", pushed);
	const artifactFiles = exported.artifacts?.files ?? [];
	let downloaded: { files: { path: string; registered: boolean }[]; left: { path: string; size: number }[] } = { files: [], left: artifactFiles };
	if (artifactFiles.length > 0 && deps.downloadArtifacts) {
		deps.onStep?.("artifacts");
		// A file that does not arrive is still in Cloud, which then keeps the session.
		downloaded = await unlessCancelled(signal, moveCancelled("artifacts", pushed), deps.downloadArtifacts(artifactFiles)).catch(() => downloaded);
		stopIfCancelled(signal, "artifacts", pushed);
	}

	deps.onStep?.("import");
	// The session starts here in the interface it had in Cloud; this computer
	// runs it in the terminal when its agent has no Chat here, and says so.
	const mode = cloudInterface === "chat" ? "chat" : cloudInterface === "terminal" ? "tui" : undefined;
	deps.onImport?.(projectId);
	const base64 = exported.transcriptBase64;
	const importing = deps.daemon.POST("/api/v1/sessions/move/import", {
		...(base64 ? {
			bodySerializer: ({ transcript, ...rest }: components["schemas"]["MoveImportRequest"]) => new Blob([
				JSON.stringify(rest).slice(0, -1), ',"transcript":',
				JSON.stringify({ ...transcript, transcriptGzip: undefined }).slice(0, -1),
				',"transcriptGzip":"', base64, '"}}',
			], { type: "application/json" }),
		} : {}),
		body: {
			projectId,
			moveId: input.moveId,
			manifest: { ...m, ...input.settings, ...(mode ? { mode } : {}) },
			handoffNote: exported.handoffNote,
			...(exported.transcript ? { transcript: exported.transcript } : {}),
			...(downloaded.files.length > 0 ? { artifacts: downloaded.files } : {}),
		},
	});
	// No answer may still mean the session started here, and Try again returns
	// it under the same move id, so Cloud's agent stays stopped.
	const imported = await importing.catch(() => {
		stopIfCancelled(signal, "import", pushed);
		deps.onImportUnsettled?.();
		throw new MoveError(
			"This computer's Orchestrator did not answer, so the session may already be starting here. The Cloud agent stays stopped; Try again finishes the move.",
			"import",
			undefined,
			false,
			pushed,
			"settle",
		);
	});
	if (imported.error || !imported.data) {
		if (signal?.aborted || apiErrorCode(imported.error) === MOVE_CANCELLED) throw moveCancelled("import", pushed);
		const message = daemonErrorText(imported.error, "Could not start the session on this computer");
		// Only a refusal proves no session started here. A server error, or a
		// replay that could not settle an earlier import, does not: an earlier
		// attempt may have started it, so Cloud's agent stays stopped.
		if (input.importUnsettled || !importRefused(imported)) {
			deps.onImportUnsettled?.();
			throw new MoveError(
				`${message} ${IMPORT_UNSETTLED}`,
				"import",
				apiErrorCode(imported.error),
				false,
				pushed,
				"settle",
			);
		}
		throw new MoveError(message, "import", apiErrorCode(imported.error), await restart(), pushed);
	}

	const notPlaced = new Set(imported.data.artifactsMissing ?? []);
	const artifactsLeft = leftArtifacts([...downloaded.left, ...artifactFiles.filter((file) => notPlaced.has(file.path))]);
	const artifactsUnconfirmed = exported.artifacts?.complete === false;
	const artifactsUnlisted = input.cloudKeepsArtifacts && !exported.artifacts;
	const moved: MoveHereResult = {
		projectId,
		sessionId: imported.data.session.id,
		conversation: exported.transcript ? "transcript" : "note",
		warnings: imported.data.warnings ?? [],
		...(exported.moveId ? { exportMoveId: exported.moveId } : {}),
		...(artifactsLeft.files > 0 ? { artifactsLeft } : {}),
		...(artifactsUnconfirmed ? { artifactsUnconfirmed } : {}),
		...(artifactsUnlisted ? { artifactsUnlisted } : {}),
	};
	// The Cloud session holds the only full copy of a conversation that did not
	// all move here, or that Cloud's preview listed and its export left out.
	const conversationMissing = Boolean((input.expectTranscript || exported.transcriptOmitted) && !exported.transcript);
	if (imported.data.conversationIncomplete || conversationMissing) return { ...moved, keptInCloud: true };
	// The caller says why: these files are, or may be, only in Cloud.
	if (artifactsLeft.files > 0 || artifactsUnconfirmed || artifactsUnlisted) return moved;

	deps.onStep?.("complete");
	let deleteError: string | undefined;
	try {
		// With the export's id, Cloud deletes the session only as the copy this
		// move left, and keeps it if it was restarted or used since.
		await (exported.moveId ? deps.cloud.deleteSession(orgId, cloudSessionId, { moveId: exported.moveId }) : deps.cloud.deleteSession(orgId, cloudSessionId));
	} catch (error) {
		if (error instanceof CloudCpError && error.code === MOVE_COPY_IN_USE) return { ...moved, keptInCloud: true, copyInUse: true };
		// Cloud refuses to delete a session whose latest conversation it could not save.
		if (error instanceof CloudCpError && error.code === TRANSCRIPT_NOT_CAPTURED) return { ...moved, keptInCloud: true };
		if (!(error instanceof CloudCpError && error.status === 404)) {
			deleteError = error instanceof Error ? error.message : String(error);
		}
	}
	return { ...moved, ...(deleteError ? { deleteError } : {}) };
}

/** Pages read looking for a project, at most: 2,000 projects. */
const MAX_PROJECT_PAGES = 20;

/**
 * The id of the organization's live Cloud project for the repository whose
 * repoKey is any of repositoryKeys (its names before and after a rename),
 * reading every page of its projects; undefined when none is listed.
 */
export async function findCloudProject(
	cloud: Pick<CloudCpClient, "listProjects">,
	orgId: string,
	repositoryKeys: readonly string[],
): Promise<string | undefined> {
	const keys = new Set(repositoryKeys.filter(Boolean));
	if (keys.size === 0) return undefined;
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
		const answer = await cloud.listProjects(orgId, { limit: 100, cursor, standaloneAgents: "exclude" });
		const found = answer.items.find((project) => keys.has(repoKey(project.repositoryUrl)));
		if (found) return found.id;
		if (!answer.page.hasMore || !answer.page.nextCursor || answer.page.nextCursor === cursor) return undefined;
		cursor = answer.page.nextCursor;
	}
	return undefined;
}

export function hasExactlyRepositories(project: Parameters<typeof projectRepositoryUrls>[0], keys: readonly string[]): boolean {
	const own = new Set(projectRepositoryUrls(project).map(repoKey));
	return own.size === new Set(keys).size && keys.every((key) => own.has(key));
}

export function matchCloudWorkspace<P extends Parameters<typeof projectRepositoryUrls>[0]>(projects: readonly P[], keys: readonly string[]): P | undefined {
	const same = projects.filter((project) => hasExactlyRepositories(project, keys));
	return same.find((project) => isCloudWorkspaceProject(project)) ?? same[0];
}

async function findCloudWorkspace(cloud: Pick<CloudCpClient, "listProjects">, orgId: string, keys: readonly string[]): Promise<string | undefined> {
	return matchCloudWorkspace(await listCloudProjects(cloud, orgId), keys)?.id;
}

async function listCloudProjects(cloud: Pick<CloudCpClient, "listProjects">, orgId: string) {
	const projects = [];
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
		const answer = await cloud.listProjects(orgId, { limit: 100, cursor, standaloneAgents: "exclude" });
		projects.push(...answer.items);
		if (!answer.page.hasMore || !answer.page.nextCursor || answer.page.nextCursor === cursor) break;
		cursor = answer.page.nextCursor;
	}
	return projects;
}

function daemonErrorText(error: unknown, fallback: string): string {
	return gitRefusalText(apiErrorCode(error), apiErrorMessage(error, fallback), apiErrorDetails(error));
}

/**
 * Clones the repository into destinationParent and adds it as a project. A
 * checkout of the same repository already at that path is added instead.
 */
async function cloneForMove(deps: Pick<MoveHereDeps, "daemon" | "wait" | "signal">, clone: MoveHereClone, moveId: string): Promise<string> {
	const { daemon } = deps;
	const fail = (error: unknown, fallback: string): never => {
		throw new MoveError(daemonErrorText(error, fallback), "clone", apiErrorCode(error), true);
	};
	const cloned = await runClone(deps, clone, moveId);
	if (cloned.projectId) return cloned.projectId;
	stopIfCancelled(deps.signal, "clone");
	if (clone.workspace) return fail(cloned.error, "Could not clone the repositories");
	const existing = apiErrorCode(cloned.error) === "CLONE_DESTINATION_EXISTS" ? apiErrorDetails(cloned.error)?.path : undefined;
	if (typeof existing !== "string") return fail(cloned.error, "Could not clone the repository");
	const otherRepository = `${existing} holds another repository. Move or rename it, then try again.`;
	const added = await daemon.POST("/api/v1/projects", { body: { path: existing } });
	// A project there with this repository would have been listed as a target.
	if (apiErrorCode(added.error) === "PATH_ALREADY_REGISTERED") return fail(undefined, otherRepository);
	if (!added.data) return fail(added.error, `Could not add ${existing} as a project`);
	if (repoKey(added.data.project.repo ?? "") !== clone.repoKey) {
		await daemon.DELETE("/api/v1/projects/{id}", { params: { path: { id: added.data.project.id } } });
		return fail(undefined, otherRepository);
	}
	return added.data.project.id;
}

/** The clone outlives its request, so asking again after no answer joins it. */
async function runClone({ daemon, wait = pause, signal }: Pick<MoveHereDeps, "daemon" | "wait" | "signal">, clone: MoveHereClone, moveId: string): Promise<{ projectId?: string; error?: unknown }> {
	const body = { remoteUrl: clone.remoteUrl, destinationParent: clone.destinationParent, ...(clone.workspace ? { workspaceRemoteUrls: clone.workspace.remoteUrls, name: clone.workspace.name } : {}) };
	for (let unanswered = 0; unanswered < MAX_UNANSWERED_CLONE_ASKS; ) {
		let answer;
		try {
			answer = await daemon.POST("/api/v1/sessions/move/clone", { body: { moveId, ...body } });
		} catch {
			unanswered++;
			await unlessCancelled(signal, moveCancelled("clone"), wait(3_000));
			continue;
		}
		unanswered = 0;
		if (answer.response?.status === 404) {
			// An older Orchestrator clones within the request.
			const cloned = await daemon.POST("/api/v1/projects/clone", { body });
			return { projectId: cloned.data?.project.id, error: cloned.error };
		}
		if (!answer.data) return { error: answer.error };
		if (answer.data.projectId) return { projectId: answer.data.projectId };
	}
	throw new MoveError(appI18n.t("moveHere.noAnswer"), "clone", undefined, true);
}

/** Said when a session may already run here under this move: Cloud's agent stays stopped. */
const IMPORT_UNSETTLED = "The session may already be running on this computer, so the Cloud agent stays stopped; Try again finishes the move.";

/** Answers from a move/import replay that say a session under this moveId exists here but is not settled. */
const IMPORT_REPLAY_UNSETTLED = new Set(["CLIENT_REQUEST_INCOMPLETE", "CLIENT_REQUEST_CONFLICT"]);

/**
 * Whether move/import refused outright, so no session started here: a 4xx
 * answer other than an unsettled replay. A 5xx, or an answer without a
 * status, proves nothing.
 */
function importRefused(answer: { error?: unknown; response?: { status?: number } }): boolean {
	const status = answer.response?.status;
	return status !== undefined && status >= 400 && status < 500 && !IMPORT_REPLAY_UNSETTLED.has(apiErrorCode(answer.error) ?? "");
}

/** Cloud answered and refused; a 5xx or no answer may still have created the session. */
function cloudRefused(error: unknown): boolean {
	return error instanceof CloudCpError && error.status >= 400 && error.status < 500;
}

function errorCode(error: unknown): string | undefined {
	return error instanceof CloudCpError ? error.code : undefined;
}
