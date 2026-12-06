import { useTranslation } from "react-i18next";
import { QueryClientContext, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useContext, useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useCenterPanelBox } from "../../hooks/useCenterPanelBox";
import { useHarnessUpdateNoticeRect } from "../../hooks/useHarnessUpdateNoticeClearance";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import {
	decideApproval,
	usePendingApprovals,
	useRemotePendingApprovals,
	type ApprovalDecision,
	type PendingApproval,
} from "../../lib/approvals";
import { useCloudPendingApprovals, useLiveCloudPendingApprovals, useWatchCloudApprovals } from "../../lib/cloud-approvals";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { useUiStore } from "../../stores/ui-store";
import type { AgentAvatarProps } from "../AgentAvatar";
import { ApprovalChatCard } from "./ApprovalChatCard";
import { ApprovalNoticeCard } from "./ApprovalNoticeCard";
import { ApprovalPrompt } from "./ApprovalPrompt";

function useDecide(request: PendingApproval | undefined) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [busyId, setBusyId] = useState<string>();
	const [error, setError] = useState<{ id: string; message: string }>();
	const decide = async (decision: ApprovalDecision) => {
		if (!request || busyId) return;
		setBusyId(request.id);
		setError(undefined);
		try {
			const outcome = await decideApproval(
				request.id,
				decision,
				queryClient,
				request.hostId,
				request.cloud && { ...request.cloud, sessionId: request.sessionId },
			);
			// The card leaves either way; without this it would look as if the answer worked.
			if (outcome === "ended") useUiStore.getState().showGlobalToast(t("approvals.alreadyEnded"));
		} catch (reason) {
			setError({ id: request.id, message: reason instanceof Error ? reason.message : String(reason) });
		} finally {
			setBusyId(undefined);
		}
	};
	return {
		decide,
		busy: Boolean(request && busyId === request.id),
		error: request && error?.id === request.id ? error.message : undefined,
	};
}

// Sessions whose own approval surface (the dock or the chat's card) is
// mounted. The app-wide card leaves a routed session's request to that
// surface only while one is there: during the daemon's startup loader the
// session view is not rendered, and the request must still be answerable.
const mountedSurfaces = new Map<string, number>();
let surfaceKeys: ReadonlySet<string> = new Set();
const surfaceListeners = new Set<() => void>();
const subscribeSurfaces = (listener: () => void) => {
	surfaceListeners.add(listener);
	return () => {
		surfaceListeners.delete(listener);
	};
};
const getSurfaceKeys = () => surfaceKeys;
function setSurface(key: string, delta: 1 | -1) {
	const count = (mountedSurfaces.get(key) ?? 0) + delta;
	if (count > 0) mountedSurfaces.set(key, count);
	else mountedSurfaces.delete(key);
	surfaceKeys = new Set(mountedSurfaces.keys());
	for (const listener of surfaceListeners) listener();
}
const sessionKey = (sessionId: string, hostId: string | undefined) => `${hostId ?? ""}/${sessionId}`;

/** Marks this session's approval surface as on the page while mounted. */
function useApprovalSurface(sessionId: string, hostId: string | undefined) {
	useEffect(() => {
		const key = sessionKey(sessionId, hostId);
		setSurface(key, 1);
		return () => setSurface(key, -1);
	}, [hostId, sessionId]);
}

/** The session's pending requests, oldest first. */
function useSessionApprovals(sessionId: string, hostId: string | undefined) {
	const local = usePendingApprovals();
	const remote = useRemotePendingApprovals();
	// A cloud session's agent browser is gated by AO Cloud; its requests
	// share the route key of a local session (no host).
	const cloud = useCloudPendingApprovals();
	return (hostId ? remote : [...(local.data ?? []), ...cloud]).filter(
		(request) => request.sessionId === sessionId && (request.hostId ?? undefined) === hostId,
	);
}

/**
 * The session's own approval prompt, under its topbar, for a session that is
 * not showing its chat (a terminal, or a file or PR tab over the chat).
 * Requests are answered oldest first.
 */
export function SessionApprovalDock({ sessionId, hostId, cloudOrgId }: { sessionId: string; hostId?: string; cloudOrgId?: string }) {
	// A cloud session on screen is read often, whatever the session lists say.
	useWatchCloudApprovals(hostId ? undefined : cloudOrgId, sessionId);
	useApprovalSurface(sessionId, hostId);
	const mine = useSessionApprovals(sessionId, hostId);
	const request = mine[0];
	const { decide, busy, error } = useDecide(request);
	if (!request) return null;
	return (
		<div className="relative z-chrome shrink-0 px-3 pt-2" data-testid="session-approval-dock">
			<div className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface">
				<ApprovalPrompt key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
			</div>
		</div>
	);
}

/**
 * The session's own approval request at the end of its chat. It is gone once
 * decided: the agent's command was waiting on it and carries on from there.
 */
export function SessionChatApprovalCard({ sessionId, hostId }: { sessionId: string; hostId?: string }) {
	useApprovalSurface(sessionId, hostId);
	const mine = useSessionApprovals(sessionId, hostId);
	const request = mine[0];
	const { decide, busy, error } = useDecide(request);
	if (!request) return null;
	return (
		<div className="animate-in fade-in-0 duration-moderate" data-testid="session-approval-card">
			<ApprovalChatCard key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
		</div>
	);
}

/**
 * The session the window is showing, as "host/session" ("/session" locally).
 * Global Settings hides the routed page without changing the route, so no
 * session is showing then.
 */
function useRoutedSessionKey(): string | undefined {
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const routed = useRouterState({
		select: (state) => {
			for (const match of [...state.matches].reverse()) {
				const params = match.params as { sessionId?: string; hostId?: string };
				if (params.sessionId) return `${params.hostId ?? ""}/${params.sessionId}`;
			}
			return undefined;
		},
	});
	return settingsOpen ? undefined : routed;
}

const requestKey = (request: PendingApproval) => sessionKey(request.sessionId, request.hostId);

/**
 * Approval requests from sessions the user is not looking at, so one is never
 * left to time out unseen. It names the session and can open it.
 */
export function GlobalApprovalCard({ localReady = true }: { localReady?: boolean } = {}) {
	// Shell hosts without a query client (some test harnesses) have nothing to show.
	return useContext(QueryClientContext) ? <GlobalApprovalCardContent localReady={localReady} /> : null;
}

/**
 * Reads AO Cloud's pending approvals for the whole renderer. Mounted apart
 * from the approval card, which waits for the local daemon: a cloud session's
 * request must still be read while this machine's daemon restarts.
 */
export function CloudApprovalReader() {
	return useContext(QueryClientContext) ? <CloudApprovalReaderContent /> : null;
}

function CloudApprovalReaderContent() {
	useLiveCloudPendingApprovals();
	return null;
}

/**
 * What the app-wide card may show: only requests the viewer can answer. One
 * that waits for someone else (a teammate's cloud session) shows only in its
 * own session's dock, so it never takes the corner or hides the viewer's own.
 */
export function answerable(requests: PendingApproval[]): PendingApproval[] {
	return requests.filter((request) => !request.waitingFor);
}

/**
 * localReady: this machine's daemon is up. While it is not, the card reads
 * nothing from it (nor from remote hosts, which it reaches) and shows only
 * AO Cloud's requests, which do not depend on it.
 */
function GlobalApprovalCardContent({ localReady }: { localReady: boolean }) {
	// The shell's card holds the one live stream every approval reader shares.
	const pendingQuery = usePendingApprovals({ live: localReady });
	// Self-hosted remote hosts gate their agent browsers the same way.
	const remoteRequests = useRemotePendingApprovals({ live: localReady });
	// Nothing cached from before the daemon went away is shown as pending.
	const pending = localReady ? pendingQuery.data ?? [] : [];
	const remote = localReady ? remoteRequests : [];
	// AO Cloud gates cloud sessions' agent browsers; CloudApprovalReader reads them.
	const cloud = useCloudPendingApprovals();
	const routed = useRoutedSessionKey();
	const surfaces = useSyncExternalStore(subscribeSurfaces, getSurfaceKeys, getSurfaceKeys);
	// The routed session's own surface shows its request; without one on the
	// page (the startup loader in its place), this card does.
	const shownInSession = routed !== undefined && surfaces.has(routed) ? routed : undefined;
	const workspaces = useWorkspaceQuery();
	const navigateToSession = useNavigateToSession();
	const elsewhere = answerable([...pending, ...remote, ...cloud].filter((request) => requestKey(request) !== shownInSession));
	const request = elsewhere[0];
	const { decide, busy, error } = useDecide(request);
	const placement = useCornerPlacement();
	if (!request) return null;
	let projectId: string | undefined;
	let title: string | undefined;
	let provider: AgentAvatarProps["provider"] | undefined;
	for (const workspace of request.hostId ? [] : workspaces.data ?? []) {
		const session = workspace.sessions.find((candidate) => candidate.id === request.sessionId);
		if (session) {
			projectId = workspace.id;
			title = session.title;
			provider = session.provider;
			break;
		}
	}
	return (
		<div className="fixed z-overlay" style={{ ...placement, WebkitAppRegion: "no-drag" } as CSSProperties} data-testid="global-approval-card">
			<ApprovalNoticeCard
				key={request.id}
				request={request}
				onDecide={decide}
				busy={busy}
				error={error}
				sessionLabel={title || request.sessionId}
				provider={provider}
				onOpenSession={() => navigateToSession(projectId, request.sessionId, request.hostId)}
				more={elsewhere.length - 1}
			/>
		</div>
	);
}

/** Gap between the card and the panel edge or the notice above it (--space-3). */
const EDGE = 12;
const WIDTH = 320;

/**
 * The center panel's top-right corner, where the app's notices sit, under the
 * page's top bar; below the harness update notice while that is showing.
 */
function useCornerPlacement(): CSSProperties {
	const panel = useCenterPanelBox();
	const notice = useHarnessUpdateNoticeRect();
	const viewport = document.documentElement.clientWidth;
	const area = panel ?? { left: 0, top: 0, right: viewport, bottom: 0, topInset: 0 };
	const top = notice ? notice.bottom + EDGE : area.top + area.topInset + EDGE;
	return { top, right: viewport - area.right + EDGE, width: Math.min(WIDTH, area.right - area.left - 2 * EDGE) };
}
