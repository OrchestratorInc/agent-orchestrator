import { CLOUD_AGENT_PROVIDERS } from "./cloud-agents";
import { apiErrorCode, apiErrorMessage } from "./api-client";
import { CloudCpError } from "./cloud-cp";
import type { CloudCpClient, CloudCpCreateSessionRequest, CloudCpInterfaceMode, CloudCpProviderConnection, CloudCpSession } from "./cloud-cp";
import { selectCloudOrchestratorHarness } from "./cloud-orchestrator";
import { createCloudSession } from "./cloud-session-create";
import { cloudHarness } from "./move-session";
import { cloudFull, fullFromRefusal } from "./runs-on";

/** A worker an agent of this computer asked for in Cloud (`ao spawn --runs-on`). */
export type AgentWorkerRequest = {
	id: string;
	projectId: string;
	/** The same for a repeated ask, so Cloud starts one worker however often it is tried. */
	clientRequestId: string;
	prompt: string;
	displayName?: string;
	harness?: string;
	/** The agent named the coding agent itself, so no other one takes its place. */
	harnessAsked?: boolean;
	model?: string;
	reasoningEffort?: string;
	approvalMode?: string;
	requestedOutput?: string;
	/** Cloud was named; false while Auto chose it, which never gives a project its first place in Cloud. */
	asked: boolean;
};

export type AgentWorkerAnswer = { sessionId: string } | { code: string; message: string; full?: boolean };

export type AgentWorkerDeps = {
	client: Pick<CloudCpClient, "createSession">;
	orgId: string;
	/** Why Cloud has no room now, from a fresh reading. */
	full: () => Promise<ReturnType<typeof cloudFull>>;
	connections: () => Promise<readonly CloudCpProviderConnection[]>;
	/** The project's Cloud project, with its repositories; undefined when it has none and may not get one. */
	place: () => Promise<string | undefined>;
	defaultInterfaceMode: CloudCpInterfaceMode;
	onStarted: (session: CloudCpSession) => void;
};

const FULL_TEXT = {
	plan: "There is no active Cloud plan.",
	payment: "The last payment for the Cloud plan failed.",
	slots: "Every worker slot of the Cloud plan is in use.",
	hours: "The Cloud plan's session hours are used up for now.",
} as const;

/** The daemon takes no longer reason. */
const MAX_MESSAGE = 2000;

const APPROVAL_MODES: ReadonlySet<string> = new Set(["default", "accept-edits", "auto", "bypass-permissions"]);

/** The coding agent the worker runs: the one wanted when Cloud has its login, else another unless this one was asked for. */
function pickHarness(request: AgentWorkerRequest, connections: readonly CloudCpProviderConnection[]): string | { code: string; message: string } {
	const wanted = cloudHarness(request.harness ?? "");
	const connected = new Set(connections
		.filter((connection) => connection.label === "default" && connection.validationState === "valid")
		.map((connection) => connection.provider as string));
	if (wanted && connected.has(wanted) && (CLOUD_AGENT_PROVIDERS as readonly string[]).includes(wanted)) return wanted;
	const other = selectCloudOrchestratorHarness(connections);
	if (!other) return { code: "CLOUD_AGENT_NOT_CONNECTED", message: "No coding agent is connected in Orchestrator Cloud. The user can connect one in Settings." };
	if (wanted && (request.harnessAsked || request.model || request.reasoningEffort)) {
		return { code: "CLOUD_AGENT_NOT_CONNECTED", message: `${wanted} has no login in Orchestrator Cloud. Connect it there, or use ${other}.` };
	}
	return other;
}

/**
 * Starts one worker an agent asked for, with the person's own sign-in.
 * Undefined means the outcome is not known: asking again later reaches the
 * same worker, since the request keeps its key.
 */
export async function startAgentWorker(request: AgentWorkerRequest, deps: AgentWorkerDeps): Promise<AgentWorkerAnswer | undefined> {
	try {
		const full = await deps.full();
		if (full) return { code: "CLOUD_FULL", message: FULL_TEXT[full], full: true };
		const harness = pickHarness(request, await deps.connections());
		if (typeof harness !== "string") return harness;
		const projectId = await deps.place();
		if (!projectId) return { code: "CLOUD_PLACE_MISSING", message: "This project has no place in Cloud yet. `--runs-on cloud` makes one." };
		const body: CloudCpCreateSessionRequest = {
			projectId,
			kind: "worker",
			harness,
			displayName: (request.displayName?.trim() || "Worker").slice(0, 100),
			prompt: request.prompt,
			defaultInterfaceMode: deps.defaultInterfaceMode,
			forOrchestrator: true,
			...(request.model ? { model: request.model } : {}),
			...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
			...(request.approvalMode && APPROVAL_MODES.has(request.approvalMode) ? { approvalMode: request.approvalMode as CloudCpCreateSessionRequest["approvalMode"] } : {}),
			...(request.requestedOutput === "artifact" ? { requestedOutput: "artifact" as const } : {}),
		};
		const { session } = await createCloudSession(deps.client, deps.orgId, body, { idempotencyKey: request.clientRequestId, explainsPlanRefusal: true });
		deps.onStarted(session);
		return { sessionId: session.id };
	} catch (error) {
		// Without an answer from Cloud the worker may be starting: nothing is said until that is known.
		if (error instanceof CloudCpError && (error.status === 0 || error.status >= 500)) return undefined;
		const code = apiErrorCode(error) ?? "CLOUD_WORKER_REFUSED";
		return {
			code,
			message: apiErrorMessage(error, "Orchestrator Cloud refused to start the worker.").slice(0, MAX_MESSAGE),
			...(fullFromRefusal(code) || code === "CREDITS_REQUIRED" ? { full: true } : {}),
		};
	}
}
