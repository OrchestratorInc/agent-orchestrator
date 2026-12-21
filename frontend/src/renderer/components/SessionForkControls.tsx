import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { GitFork } from "@/components/app-icons";
import { createContext, useCallback, useContext, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useHostConnection } from "../hooks/useHostConnection";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import { apiErrorException } from "../lib/api-error-exception";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { isApiError } from "../lib/reported-errors";
import { SESSION_FORK_FEATURE } from "../lib/cloud-offering";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

// Session fork. One
// click forks the session at its latest finished turn and opens the fork.

/** The session a chat timeline belongs to, so its turn rows can offer Fork. */
export const ForkSessionContext = createContext<WorkspaceSession | null>(null);
/** A finished turn's id, in a turn group that can be forked from. */
export const ForkableTurnContext = createContext<string | null>(null);
/**
 * The latest finished turn's id: every agent can fork that one. Both values
 * are strings, so a turn's Fork button re-renders only when they change.
 */
export const LatestForkTurnContext = createContext<string | undefined>(undefined);

/**
 * A daemon's answer, or a Cloud session's, which also lists the turns a fork
 * can start after.
 */
type SessionForkOptions = components["schemas"]["ControllersSessionForkOptionsResponse"] & { turnIds?: string[] };

/**
 * Where a Cloud session is forked: its organization's control plane, once that
 * offers forks. A session shared from another organization is not this
 * person's to fork.
 */
function useCloudFork(session: WorkspaceSession | undefined) {
	const orgId = session?.cloud && !session.cloud.shared ? session.cloud.orgId : "";
	const { client, ready } = useCloudCp(orgId !== "");
	const offering = useCloudOffering(orgId !== "", orgId || undefined);
	return { client, orgId, available: orgId !== "" && ready && offering.features.includes(SESSION_FORK_FEATURE) };
}

/** Whether forking is offered for a session at all: always for a daemon's, for a Cloud one once its control plane offers it. */
export function useSessionForkSupported(session: WorkspaceSession | undefined): boolean {
	const cloud = useCloudFork(session);
	return Boolean(session) && (!session?.cloud || cloud.available);
}

/** Forks a session and answers the fork's id. */
async function requestFork(
	session: WorkspaceSession,
	cloud: { client: CloudCpClient; orgId: string },
	requestId: string,
	turnId: string | undefined,
	failed: string,
): Promise<string> {
	if (session.cloud) {
		if (!cloud.orgId) throw new AoError("SESSION_FORK_NO_ORG", failed);
		const { session: fork } = await cloud.client.forkSession(cloud.orgId, session.id, turnId ? { turnId } : {}, { idempotencyKey: requestId });
		return fork.id;
	}
	const client = clientForSessionHost(session.hostId);
	const { data, error } = await client.POST("/api/v1/sessions/{sessionId}/fork", {
		params: { path: { sessionId: session.id } },
		body: { clientRequestId: requestId, ...(turnId ? { turnId } : {}) },
	});
	if (error || !data) throw apiErrorException(error, failed);
	return data.sessionId;
}

/** Whether a session can be forked, where it came from, and its forks. */
export function useSessionForkOptions(session: WorkspaceSession | undefined, enabled = true, latestTurnId?: string) {
	const { t } = useTranslation();
	// A remote host's connection is in the key too, so options that failed
	// while it was offline are asked for again once it reconnects.
	const host = useHostConnection(session?.hostId);
	const cloud = useCloudFork(session);
	return useQuery<SessionForkOptions>({
		enabled: enabled && Boolean(session) && (!session?.cloud || cloud.available),
		// Status and setup state are in the key: a busy or still-setting-up
		// session becomes forkable when it goes idle or its worktree is ready.
		queryKey: ["session-fork-options", session?.hostId ?? "", host.isRemote ? host.baseUrl ?? "offline" : "", cloud.orgId, session?.id ?? "", session?.status, session?.provisionState ?? "", ...(latestTurnId ? [latestTurnId] : [])],
		queryFn: async ({ signal }) => {
			if (session?.cloud) return cloud.client.getSessionForkOptions(cloud.orgId, session.id, { signal });
			// Resolved here, not while rendering: a remote host that has
			// disconnected throws, which becomes this query's error.
			const client = clientForSessionHost(session?.hostId);
			const { data, error } = await client.GET("/api/v1/sessions/{sessionId}/fork-options", {
				params: { path: { sessionId: session?.id ?? "" } },
			});
			if (error || !data) throw apiErrorException(error, t("sessionFork.unavailable"));
			return data;
		},
	});
}

function useSessionFork(session: WorkspaceSession, turnId?: string, latestTurnId?: string) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	// One id per click, so a retried request returns the fork the first made.
	const requestId = useRef<string | null>(null);
	// Blocks a second click that lands before the pending state renders.
	const inFlight = useRef(false);
	// A chat's turn bar asks again once a newer turn finishes: a turn short
	// enough to end between status changes would leave its answer stale.
	const options = useSessionForkOptions(session, true, latestTurnId);
	const cloud = useCloudFork(session);
	const fork = useMutation({
		mutationFn: async () => {
			requestId.current ??= crypto.randomUUID();
			const forkId = await requestFork(session, cloud, requestId.current, turnId, t("sessionFork.failed"));
			// A Cloud fork is listed before it opens, so its page finds it.
			if (session.cloud) await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			return forkId;
		},
		onSuccess: (forkId) => {
			requestId.current = null;
			void queryClient.invalidateQueries({ queryKey: ["session-fork-options"] });
			void navigate(sessionNavigateTarget(session.workspaceId, forkId, session.hostId));
		},
		onSettled: () => {
			inFlight.current = false;
		},
	});
	const refusal = options.data?.refusal?.message;
	const unavailable = !options.data?.allowed || fork.isPending;
	const tooltip = refusal ?? (options.error ? options.error.message : fork.isPending ? t("sessionFork.forking") : t("sessionFork.tooltip"));
	const start = () => {
		if (unavailable || inFlight.current) return;
		inFlight.current = true;
		fork.mutate();
	};
	return { refusal, unavailable, tooltip, start, pending: fork.isPending, error: fork.error, anyTurn: options.data?.anyTurn === true, turnIds: options.data?.turnIds, supported: !session.cloud || cloud.available, refusalCode: options.data?.refusal?.code };
}

/**
 * Fork beside Copy and Roll back on the latest finished turn of a chat, and on
 * the older turns a fork can start after. It renders nothing on any other turn.
 */
export function TurnForkButton() {
	const session = useContext(ForkSessionContext);
	const turnId = useContext(ForkableTurnContext);
	const latestTurnId = useContext(LatestForkTurnContext);
	if (!session || !turnId) return null;
	return <TurnForkButtonInner session={session} turnId={turnId} latestTurnId={latestTurnId} />;
}

function TurnForkButtonInner({ session, turnId, latestTurnId }: { session: WorkspaceSession; turnId: string; latestTurnId: string | undefined }) {
	const { t } = useTranslation();
	const fork = useSessionFork(session, turnId, latestTurnId);
	const latest = turnId === latestTurnId;
	// A teammate's Cloud session is theirs to fork: its turns offer nothing,
	// as a local session's never would. The session menu still says why.
	if (!fork.supported || fork.refusalCode === "FORK_NOT_ALLOWED") return null;
	// Cloud names the turns it can fork (it keeps only a session's latest
	// files), the latest among them; the latest still shows, disabled, while
	// the whole session can't be forked, to say why. Elsewhere older turns
	// fork only where the agent can cut its copy at a turn.
	if (fork.turnIds) {
		if (!fork.turnIds.includes(turnId) && !(latest && fork.refusal)) return null;
	} else if (!latest && !fork.anyTurn) return null;
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					type="button"
					variant="quiet"
					size="icon-sm"
					onClick={fork.start}
					aria-disabled={fork.unavailable}
					aria-label={t("sessionFork.fork")}
					title={fork.refusal}
					data-testid="fork-turn"
					className={cn(fork.unavailable && "opacity-40")}
				>
					<GitFork aria-hidden="true" className={cn("size-icon-sm", fork.pending && "animate-pulse motion-reduce:animate-none")} />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{fork.error ? fork.error.message : fork.tooltip}</TooltipContent>
		</Tooltip>
	);
}

/**
 * Forks a session at its latest finished turn from a menu, and opens the
 * fork. The menu closes as the item is picked, so this runs independently of
 * any mounted component; a refusal or failure shows as a toast.
 */
export function useForkSessionFromMenu() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const { client: cloudClient } = useCloudCp();
	// A request whose answer was lost may have made the fork: the next pick
	// of the same session sends its id again, so it returns that fork.
	const requestIds = useRef(new Map<string, string>());
	return useCallback(
		(session: WorkspaceSession) => {
			const cloud = { client: cloudClient, orgId: session.cloud && !session.cloud.shared ? session.cloud.orgId : "" };
			const source = `${session.hostId ?? ""}:${session.id}`;
			const requestId = requestIds.current.get(source) ?? crypto.randomUUID();
			requestIds.current.set(source, requestId);
			void (async () => {
				let forkId: string;
				try {
					forkId = await requestFork(session, cloud, requestId, undefined, t("sessionFork.failed"));
					requestIds.current.delete(source);
					if (session.cloud) await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
				} catch (error) {
					// A refusal is final; a failure with no answer may not be.
					if (error instanceof CloudCpError ? error.status < 500 : isApiError(error)) requestIds.current.delete(source);
					showGlobalToast(t("sessionFork.failed"), error instanceof Error ? error.message : undefined, "error");
					return;
				}
				void queryClient.invalidateQueries({ queryKey: ["session-fork-options"] });
				void navigate(sessionNavigateTarget(session.workspaceId, forkId, session.hostId));
			})();
		},
		[cloudClient, navigate, queryClient, showGlobalToast, t],
	);
}

/**
 * In a fork whose agent was given its original's conversation as text, and
 * which has no messages yet, says so above the composer.
 */
export function ForkTextCopyNotice() {
	const session = useContext(ForkSessionContext);
	if (!session) return null;
	return <ForkTextCopyNoticeInner session={session} />;
}

function ForkTextCopyNoticeInner({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const origin = useSessionForkOptions(session).data?.forkedFrom;
	if (!origin?.textHandoff) return null;
	return (
		<p className="mx-auto mb-4 max-w-md px-4 text-center text-sm text-muted-foreground" data-testid="fork-text-copy-notice">
			{t("sessionFork.textCopyNotice", { title: origin.title })}
		</p>
	);
}
