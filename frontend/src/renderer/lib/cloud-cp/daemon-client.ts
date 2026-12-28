import createClient from "openapi-fetch";
import type { paths } from "../../../api/schema";
import { settingsQueryKey, type Settings } from "../../hooks/useSettings";
import { appI18n } from "../../i18n";
import {
	cloudWorkerStartingDelay, cloudWorkerStartingEnd, isCloudWorkerStarting, isCloudWorkerTimeout,
	MAX_STARTING_TIMEOUTS, noteCloudWorkerAnswered, noteCloudWorkerStarting, waitForCloudFilesRetry,
} from "../cloud-worker-starting";
import { queryClient } from "../query-client";
import { withApiErrorOwnership } from "../reported-errors";
import { errorFromResponse, PLAN_REFUSAL_CODES, VIEW_PREPARING_CODE, VIEW_PREPARING_RETRIES, waitForPreparingView } from "./client";
import type { CloudCpError } from "./errors";
import { cloudCpFetch, handlePlanRefusal } from "./renderer-client";

export type CloudDaemonReader = "files" | "files-browse";
type DaemonClient = ReturnType<typeof createClient<paths>>;
const clients = new Map<string, DaemonClient>();
const MAX_WORKER_REPLACEMENT_RETRIES = 3;

/** Where the control plane serves the daemon's API for one organization. */
export function cloudDaemonBaseUrl(orgId: string): string | undefined {
	const baseUrl = queryClient.getQueryData<Settings>(settingsQueryKey)?.cloudControlPlaneUrl;
	return baseUrl ? `${baseUrl.replace(/\/+$/, "")}/api/cloud/v1/orgs/${encodeURIComponent(orgId)}/daemon` : undefined;
}

export function cloudDaemonClient(orgId: string, reader?: CloudDaemonReader): DaemonClient | undefined {
	const baseUrl = cloudDaemonBaseUrl(orgId);
	if (!baseUrl) return undefined;
	const key = reader ? `${reader}:${baseUrl}` : baseUrl;
	const cached = clients.get(key);
	if (cached) return cached;
	const client = withApiErrorOwnership(createClient<paths>({ baseUrl, fetch: (request) => cloudDaemonFetch(orgId, request, reader) }));
	clients.set(key, client);
	return client;
}

async function cloudDaemonFetch(orgId: string, request: Request, reader?: CloudDaemonReader): Promise<Response> {
	const { method, signal } = request;
	const [, session, area] = /\/sessions\/([^/]+)\/([^/?]+)/.exec(new URL(request.url).pathname) ?? [];
	const sessionId = session && area === "workspace" ? decodeURIComponent(session) : undefined;
	const waits = sessionId !== undefined && method !== "PUT";
	const earlyReader = reader === "files" ? reader : undefined;
	for (let preparing = 0, replacements = 0, filesTimeouts = 0; ; ) {
		const finishRead = waits ? await cloudWorkerStartingEnd(orgId, sessionId, signal, earlyReader) : undefined;
		let response: Response;
		let error: CloudCpError | undefined;
		let current: boolean;
		try {
			response = await cloudCpFetch(request.clone());
			if (!response.ok) error = await errorFromResponse(response.clone());
		} finally {
			current = finishRead?.() ?? true;
		}
		if (!current) {
			signal.throwIfAborted();
			if (replacements++ < MAX_WORKER_REPLACEMENT_RETRIES) continue;
			return Response.json({ code: "WORKER_UNAVAILABLE", message: appI18n.t("moveHere.sandboxUnreachable") }, { status: 503 });
		}
		if (!error) {
			if (sessionId) noteCloudWorkerAnswered(orgId, sessionId);
			return response;
		}
		if (reader && waits && isCloudWorkerTimeout(error)) {
			if (++filesTimeouts > MAX_STARTING_TIMEOUTS) return response;
			await waitForCloudFilesRetry(orgId, sessionId, signal, cloudWorkerStartingDelay(filesTimeouts, error));
			continue;
		}
		if (sessionId && isCloudWorkerStarting(error) && noteCloudWorkerStarting(orgId, sessionId, error) && waits) continue;
		if (error.code === VIEW_PREPARING_CODE && preparing++ < VIEW_PREPARING_RETRIES) {
			await waitForPreparingView(error, signal);
			continue;
		}
		if (error.code && PLAN_REFUSAL_CODES.has(error.code)) {
			handlePlanRefusal(error.code, { method, path: `/orgs/${encodeURIComponent(orgId)}${session ? `/sessions/${session}` : ""}` });
		}
		if (error.code) return response;
		// Only a route this control plane lacks answers 404 without a code.
		const message = response.status === 404 ? appI18n.t("settings.project.sandbox.unsupported") : error.message;
		return Response.json({ message }, { status: response.status });
	}
}
