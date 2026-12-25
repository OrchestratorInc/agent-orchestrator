import { useQueryClient } from "@tanstack/react-query";
import { memo, useEffect, useRef } from "react";
import { type AgentWorkerRequest, startAgentWorker } from "../lib/agent-cloud-workers";
import { getApiBaseUrl, heldRequestBaseUrl } from "../lib/api-client";
import { cloudDefaultInterfaceMode } from "../lib/cloud-session-create";
import type { OrchestratorPlaces } from "../lib/orchestrator-places";
import { linkProject } from "../lib/project-links";
import { cloudFull } from "../lib/runs-on";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { useCloudBilling } from "./useCloudBilling";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { cloudPlaceOf, useEnsureCloudTwin } from "./useCloudTwin";
import { useLinkedProjects, useProjectComputers } from "./useOrchestratorPlaces";
import { useProviderConnections } from "./useProviderConnections";
import { useSettings } from "./useSettings";
import { seedCreatedFreestyleSession } from "./useWorkspaceQuery";

/** How long the daemon holds a request open; it answers sooner when an agent asks. */
const HOLD_SECONDS = 25;
/** Between readings where nothing can be held open (a daemon on 127.0.0.1 only). */
const POLL_MS = 5_000;
/** While a request is being carried out, and after one whose outcome is not known. */
const BUSY_MS = 1_000;
const RETRY_MS = 5_000;
/** After a failed reading, or on a daemon that has no such requests. */
const FAILED_MS = 30_000;

/**
 * Carries out what agents of this computer ask for in Cloud, with the person's
 * own sign-in, so no agent needs one: `ao spawn --runs-on cloud` waits at the
 * daemon until this answers.
 */
export function useAgentCloudWorkers(projects: readonly WorkspaceSummary[], places: OrchestratorPlaces): void {
	const enabled = useProjectComputers();
	const queryClient = useQueryClient();
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const links = useLinkedProjects(enabled);
	const { org } = useCloudOrg();
	const billing = useCloudBilling();
	const connections = useProviderConnections(enabled);
	const ensureTwin = useEnsureCloudTwin();
	const { settings } = useSettings(undefined, enabled);
	const orgId = org?.id ?? "";

	const start = (request: AgentWorkerRequest) => {
		const project = projects.find((item) => item.id === request.projectId && item.kind !== CLOUD_PROJECT_KIND && !item.hostId);
		return startAgentWorker(request, {
			client,
			orgId,
			// Only a plan that looks full is read again: Cloud has the last word when the worker starts.
			full: async () => cloudFull(billing.data) && cloudFull((await billing.refetch()).data),
			connections: async () => connections.data ?? (await connections.refetch()).data ?? [],
			place: async () => {
				if (!project) return undefined;
				const known = cloudPlaceOf(places, project);
				if (!known && !request.asked) return undefined;
				const cloudProjectId = await ensureTwin(project, known);
				// Linked first: Cloud then tells the worker from its start that it has an
				// orchestrator here. useKeepProjectsTogether tries a failed link again.
				if (userId && !links.some((link) => link.projectId === project.id && link.cloudProjectId === cloudProjectId)) {
					await linkProject(client, baseUrl, { projectId: project.id, cloudProjectId, orgId, accountId: userId }).catch(() => undefined);
				}
				return cloudProjectId;
			},
			defaultInterfaceMode: cloudDefaultInterfaceMode(settings),
			onStarted: (session) => seedCreatedFreestyleSession(queryClient, baseUrl, orgId, session),
		});
	};
	const latest = useRef(start);
	latest.current = start;

	const listening = enabled && ready && orgId !== "";
	useEffect(() => {
		if (!listening) return;
		const controller = new AbortController();
		const busy = new Set<string>();
		void (async () => {
			while (!controller.signal.aborted) {
				await pause(await readOnce((request) => latest.current(request), busy, controller.signal), controller.signal);
			}
		})();
		return () => controller.abort();
	}, [listening]);
}

/** Mounted once by the shell, on its own so that what it reads never redraws the shell. */
export const AgentCloudWorkers = memo(function AgentCloudWorkers({ projects, places }: { projects: readonly WorkspaceSummary[]; places: OrchestratorPlaces }) {
	useAgentCloudWorkers(projects, places);
	return null;
});

/** Reads what agents wait for, starts what is new, and answers how long to pause before the next reading. */
async function readOnce(start: (request: AgentWorkerRequest) => ReturnType<typeof startAgentWorker>, busy: Set<string>, signal: AbortSignal): Promise<number> {
	const base = getApiBaseUrl();
	if (!base) return RETRY_MS;
	const held = heldRequestBaseUrl(base);
	let requests: AgentWorkerRequest[];
	try {
		const response = await fetch(`${held ?? base}/api/v1/desktop/cloud-workers/requests?waitSeconds=${held ? HOLD_SECONDS : 0}`, { signal });
		if (!response.ok) return FAILED_MS;
		requests = ((await response.json()) as { requests?: AgentWorkerRequest[] }).requests ?? [];
	} catch {
		return RETRY_MS;
	}
	for (const request of requests) {
		if (busy.has(request.id)) continue;
		busy.add(request.id);
		void answer(base, request, start).then(
			(settled) => {
				// One without a known outcome is still listed: it is asked again, under the same key.
				if (!settled) setTimeout(() => busy.delete(request.id), RETRY_MS);
			},
			() => setTimeout(() => busy.delete(request.id), RETRY_MS),
		);
	}
	return requests.length ? BUSY_MS : held ? 0 : POLL_MS;
}

async function answer(base: string, request: AgentWorkerRequest, start: (request: AgentWorkerRequest) => ReturnType<typeof startAgentWorker>): Promise<boolean> {
	const result = await start(request);
	if (!result) return false;
	const response = await fetch(`${base}/api/v1/desktop/cloud-workers/requests/${encodeURIComponent(request.id)}/result`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(result),
	});
	return response.ok || response.status === 404;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done);
	});
}
