import { QueryClientContext, useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useContext, useEffect, useState, type CSSProperties } from "react";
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
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { useUiStore } from "../../stores/ui-store";
import type { AgentAvatarProps } from "../AgentAvatar";
import { ApprovalChatCard } from "./ApprovalChatCard";
import { ApprovalNoticeCard } from "./ApprovalNoticeCard";
import { ApprovalPrompt } from "./ApprovalPrompt";
import { LoginRequestCard } from "./LoginRequestCard";
import { pruneSavedLogins } from "../../lib/login-request-saves";

function useDecide(request: PendingApproval | undefined) {
	const queryClient = useQueryClient();
	const [busyId, setBusyId] = useState<string>();
	const [error, setError] = useState<{ id: string; message: string }>();
	const decide = async (decision: ApprovalDecision, itemId?: string) => {
		if (!request || busyId) return;
		setBusyId(request.id);
		setError(undefined);
		try {
			await decideApproval(request.id, decision, queryClient, request.hostId, ...(itemId ? [itemId] : []));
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

/** The session's pending requests, oldest first. */
function useSessionApprovals(sessionId: string, hostId: string | undefined) {
	const local = usePendingApprovals();
	const remote = useRemotePendingApprovals();
	return (hostId ? remote : local.data ?? []).filter(
		(request) => request.sessionId === sessionId && (request.hostId ?? undefined) === hostId,
	);
}

/**
 * The session's own approval prompt, under its topbar, for a session that is
 * not showing its chat (a terminal, or a file or PR tab over the chat).
 * Requests are answered oldest first.
 */
export function SessionApprovalDock({ sessionId, hostId }: { sessionId: string; hostId?: string }) {
	const mine = useSessionApprovals(sessionId, hostId);
	const request = mine[0];
	const { decide, busy, error } = useDecide(request);
	if (!request) return null;
	return (
		<div className="relative z-chrome shrink-0 px-3 pt-2" data-testid="session-approval-dock">
			<div className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface">
				{request.kind === "credential-request" ? (
					<LoginRequestCard key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
				) : (
					<ApprovalPrompt key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
				)}
			</div>
		</div>
	);
}

/**
 * The session's own approval request at the end of its chat. It is gone once
 * decided: the agent's command was waiting on it and carries on from there.
 */
export function SessionChatApprovalCard({ sessionId, hostId }: { sessionId: string; hostId?: string }) {
	const mine = useSessionApprovals(sessionId, hostId);
	const request = mine[0];
	const { decide, busy, error } = useDecide(request);
	if (!request) return null;
	return (
		<div className="animate-in fade-in-0 duration-moderate" data-testid="session-approval-card">
			{request.kind === "credential-request" ? (
				<LoginRequestCard key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
			) : (
				<ApprovalChatCard key={request.id} request={request} onDecide={decide} busy={busy} error={error} more={mine.length - 1} />
			)}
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

const requestKey = (request: PendingApproval) => `${request.hostId ?? ""}/${request.sessionId}`;

/**
 * Approval requests from sessions the user is not looking at, so one is never
 * left to time out unseen. It names the session and can open it.
 */
export function GlobalApprovalCard() {
	// Shell hosts without a query client (some test harnesses) have nothing to show.
	return useContext(QueryClientContext) ? <GlobalApprovalCardContent /> : null;
}

function GlobalApprovalCardContent() {
	// The shell's card holds the one live stream every approval reader shares.
	const pending = usePendingApprovals({ live: true });
	// Self-hosted remote hosts gate their agent browsers the same way.
	const remote = useRemotePendingApprovals({ live: true });
	const routed = useRoutedSessionKey();
	// Forget a login request's saved item once the request ends (this card is
	// always mounted and holds the live list; only this computer's vault saves).
	useEffect(() => {
		if (pending.data) pruneSavedLogins(pending.data.map((request) => request.id));
	}, [pending.data]);
	const elsewhere = [...(pending.data ?? []), ...remote].filter((request) => requestKey(request) !== routed);
	const request = elsewhere[0];
	const decision = useDecide(request);
	if (!request) return null;
	return <GlobalApprovalCardVisible request={request} more={elsewhere.length - 1} {...decision} />;
}

function GlobalApprovalCardVisible({
	request,
	more,
	decide,
	busy,
	error,
}: {
	request: PendingApproval;
	more: number;
	decide: ReturnType<typeof useDecide>["decide"];
	busy: boolean;
	error?: string;
}) {
	const workspaces = useWorkspaceQuery();
	const navigateToSession = useNavigateToSession();
	const placement = useCornerPlacement();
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
				onOpenSession={() => {
					// Global Settings hides the routed session; a login request is
					// answered in its session's form, so it must be visible.
					const ui = useUiStore.getState();
					if (ui.settingsModal?.scope === "global") ui.closeSettings();
					navigateToSession(projectId, request.sessionId, request.hostId);
				}}
				more={more}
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
