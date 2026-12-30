import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { clientForHost } from "../lib/host-clients";
import { aoBridge } from "../lib/bridge";
import { CloudCpError, type CloudCpSession } from "../lib/cloud-cp";
import { describeCloudError } from "../lib/cloud-error-copy";
import { restoreCloudSession } from "../lib/cloud-lifecycle";
import { createRendererCloudCpClient } from "./useCloudCp";
import { settingsQueryKey, type Settings } from "./useSettings";
import { cloudSessionsQueryKey, workspaceQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { useTerminalResetStore } from "../stores/terminal-reset-store";
import { useContentExpiredSessionsStore } from "../stores/content-expired-sessions-store";
import type { WorkspaceSummary } from "../types/workspace";
import { recordDirectWorkerInteraction } from "../lib/session-management-telemetry";

export type RestoreSessionResult =
	| { status: "success" }
	| { status: "not_resumable"; message: string }
	/** `code` is the daemon's error code, when it answered with one. */
	| { status: "error"; message: string; code?: string; /** A Cloud failure's raw text, for a disclosure under message. */ detail?: string };

/**
 * A deleted cloud session stays in the cloud sessions listing (flagged
 * terminated) so it can be restored, so a session id present there marks the
 * restore as control-plane rather than local. The listing's query key carries
 * the org the sessions belong to (`[...cloudSessionsQueryKey, baseUrl, orgId]`),
 * so read the org from the matching entry rather than re-subscribing to it. The
 * session's CURRENT worker epoch is captured alongside so restore can baseline
 * the "box is up" signal against it: the fresh box is genuinely up only once a
 * NEW epoch appears past this one (see the terminal-reset store).
 */
function findCloudSession(
	queryClient: QueryClient,
	sessionId: string,
	cloudOrgId: string | undefined,
): { orgId: string; workerEpoch: number; kind: "orchestrator" | "worker" } | undefined {
	const lookups = cloudOrgId
		? queryClient.getQueriesData<CloudCpSession>({ queryKey: ["cloud-session"], predicate: ({ queryKey }) => queryKey[2] === cloudOrgId })
		: [];
	for (const [key, sessions] of [
		...queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey }),
		...lookups.map(([key, session]) => [key, session && [session]] as const),
	]) {
		const session = sessions?.find((entry) => entry.id === sessionId);
		if (session) {
			const orgId = key[2];
			if (typeof orgId === "string" && orgId !== "") {
				if (session.kind !== "orchestrator" && session.kind !== "worker") continue;
				return { orgId, workerEpoch: session.workerEpoch ?? 0, kind: session.kind };
			}
		}
	}
	return undefined;
}

export function useRestoreSession(): (sessionId: string, hostId?: string, cloudOrgId?: string) => Promise<RestoreSessionResult> {
	const queryClient = useQueryClient();
	const { t } = useTranslation();

	return useCallback(
		async (sessionId: string, hostId?: string, cloudOrgId?: string) => {
			const cloudSession = hostId ? undefined : findCloudSession(queryClient, sessionId, cloudOrgId);
			const role = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId))
				?.flatMap((workspace) => workspace.sessions)
				.find((session) => session.id === sessionId)?.kind;
			recordDirectWorkerInteraction(sessionId, "lifecycle", role ?? cloudSession?.kind, hostId);
			// Cloud sessions re-provision through the control plane, not the local
			// daemon: restore keeps the conversation and work intact server-side.
			if (cloudSession !== undefined) {
				const { orgId: cloudOrgId, workerEpoch: baselineEpoch } = cloudSession;
				const settings = queryClient.getQueryData<Settings>(settingsQueryKey);
				const baseUrl = settings?.cloudControlPlaneUrl ?? "";
				if (baseUrl === "") {
					return { status: "error", message: "The cloud control plane is not configured." };
				}
				try {
					// One restore per session at a time: a second ask joins the one in flight.
					await restoreCloudSession(createRendererCloudCpClient(baseUrl), cloudOrgId, sessionId);
					// The session flips to reviving on the next fetch; refresh the cloud
					// listing (and the merged board) so the UI reflects it immediately.
					await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
					await queryClient.invalidateQueries({ queryKey: ["cloud-session"] });
					await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
					// Restore re-provisions a fresh sandbox under the same session id but
					// a NEW worker epoch, so the old terminal is dead. Bump the reset nonce
					// so the pane rebuilds from scratch (new mux factory, cursor at 0) and
					// re-mints against the new epoch instead of clinging to the exited one.
					// Pass the pre-restore epoch as the baseline: the pane shows "Connecting"
					// until the worker epoch advances past it (the fresh worker's terminal
					// exists), so the user never types into the old box's dead terminal.
					useTerminalResetStore.getState().bump(sessionId, baselineEpoch);
					return { status: "success" };
				} catch (err) {
					// Past its creator's data retention: its content is being removed
					// and it can never be restored, so Restore stops being offered.
					if (err instanceof CloudCpError && err.code === "SESSION_CONTENT_EXPIRED") {
						useContentExpiredSessionsStore.getState().mark(sessionId);
						return { status: "error", message: t("restoreUnavailable.contentExpired") };
					}
					// It moved to another computer and continues there: the listing's
					// next read marks it moved away, which stops offering Restore.
					if (err instanceof CloudCpError && err.code === "SESSION_MOVED_AWAY") {
						await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
						await queryClient.invalidateQueries({ queryKey: ["cloud-session"] });
						return { status: "error", message: t("restoreUnavailable.movedAway"), code: err.code };
					}
					if (cloudSession.kind === "orchestrator" && err instanceof CloudCpError && err.code === "conflict") {
						return { status: "error", message: t("restoreUnavailable.orchestratorRunning"), code: err.code };
					}
					const failure = describeCloudError(err, t, t("cloudError.restoreFailed"));
					return { status: "error", message: failure.summary, detail: failure.detail };
				}
			}

			try {
				const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).POST("/api/v1/sessions/{sessionId}/restore", {
					params: { path: { sessionId } },
				});
				if (error) {
					const code = (error as { code?: string }).code;
					const message = apiErrorMessage(error, "Unable to restore session");
					if (code === "SESSION_NOT_RESUMABLE") {
						return { status: "not_resumable", message };
					}
					return { status: "error", message, code };
				}
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
					!hostId && queryClient.invalidateQueries({ queryKey: ["session", sessionId], exact: true }),
				]);
				if (data?.restoreMode === "saved_prompt") {
					void aoBridge.notifications
						.show({
							id: `restore-fallback:${hostId ?? "local"}:${sessionId}:${Date.now()}`,
							title: "Started from saved prompt",
							body: "Orchestrator could not resume the native agent session, so it started a new conversation from the saved prompt.",
						})
						.catch((err) => {
							console.warn("Unable to show restore fallback notification", err);
						});
				}
				return { status: "success" };
			} catch (err) {
				return {
					status: "error",
					message: err instanceof Error ? err.message : "Unable to restore session",
				};
			}
		},
		[queryClient, t],
	);
}
