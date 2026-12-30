import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Cloud } from "@/components/app-icons";
import { useCloudGate } from "../../hooks/useCloudGate";
import { apiErrorException } from "../../lib/api-error-exception";
import { useCloudSession } from "../../lib/cloud-session";
import { clientForSessionHost } from "../../lib/host-clients";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { canMoveOrchestratorToCloud, canMoveToCloud, openMoveFlow, startSignIn, useCloudSuggestion } from "../../lib/cloud-suggestions/hooks";
import { isGitHubRemote } from "../../lib/cloud-suggestions/signals/projects";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import { useUiStore } from "../../stores/ui-store";
import { isOrchestratorSession, STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../../types/workspace";
import { noDragStyle } from "../PageTopbar";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/**
 * Whether a session can continue in Orchestrator Cloud from a one-click
 * control, and the click itself: the same move as the session menu's Move to
 * Orchestrator Cloud. Offered for a running worker, on this computer or a
 * remote host, whose project has a GitHub remote, while Cloud is on and the
 * session's own banner is not already offering it. Signed out, a local
 * session's click signs in first and then opens the move; a remote host's
 * session opens the move, which offers the sign-in itself (suggestions only
 * track this computer's sessions).
 */
export function useContinueInCloud(session: WorkspaceSession): { available: boolean; signingIn: boolean; busy: boolean; start: () => void } {
	const queryClient = useQueryClient();
	// A remote session reads this computer's Cloud setting from cache, never fetching it.
	const { cloudEnabled } = useCloudGate(!session.hostId);
	const { status } = useCloudSession();
	const movable = cloudEnabled && (canMoveToCloud(session) || canMoveOrchestratorToCloud(session));
	const project = useQuery({
		// Keyed by host for a remote session: project ids repeat across daemons.
		queryKey: session.hostId ? ["project", session.hostId, session.workspaceId] : ["project", session.workspaceId],
		// Standalone chats have no daemon project row to read.
		enabled: movable && session.workspaceId !== STANDALONE_WORKSPACE_ID,
		staleTime: 30_000,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(session.hostId).GET("/api/v1/projects/{id}", { params: { path: { id: session.workspaceId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") return undefined;
			return data.project;
		},
	});
	// Only a local session signs in here; a remote session's id may match a local one.
	const signingIn = useCloudSuggestionsStore((state) => !session.hostId && state.signingIn?.key === `header:${session.id}`);
	// The session's own banner already offers the same move; one offer at a time.
	// Banners only offer this computer's sessions.
	const bannerShown = useCloudSuggestion("session_banner", session.id) !== null && !session.hostId;
	const moving = useUiStore((state) => state.moveSessionTarget?.id === session.id && state.moveSessionTarget.hostId === session.hostId);
	const repo = (project.data as { repo?: unknown } | undefined)?.repo;
	const available = movable && !bannerShown && typeof repo === "string" && isGitHubRemote(repo);

	const start = () => {
		if (session.hostId || isOrchestratorSession(session)) {
			useUiStore.getState().openMoveSession(session);
			return;
		}
		if (status !== "authenticated") {
			const startedAt = Date.now();
			useCloudSuggestionsStore.getState().setSigningIn({ key: `header:${session.id}`, surface: "session_header", startedAt, sessionIds: [session.id] });
			noteSignInSource("cloud_suggestion");
			startSignIn(`header:${session.id}`, startedAt);
			return;
		}
		openMoveFlow(queryClient, [session.id], "session_header");
	};

	return { available, signingIn, busy: signingIn || moving, start };
}

/**
 * "Continue in cloud" in a session's top bar: the move offered by
 * {@link useContinueInCloud}, one click away.
 */
export function ContinueInCloudButton({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const { available, signingIn, busy, start } = useContinueInCloud(session);
	if (!available) return null;

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex" style={noDragStyle}>
					<Button
						type="button"
						size="sm"
						variant="quiet"
						data-priority="secondary"
						data-testid="continue-in-cloud"
						disabled={busy}
						onClick={start}
					>
						<Cloud className="size-icon-sm" aria-hidden="true" />
						<span data-compact-label>{t("cloudSuggest.continueInCloud")}</span>
					</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent side="bottom">{signingIn ? t("cloudSuggest.signingIn") : t("cloudSuggest.continueInCloudTooltip")}</TooltipContent>
		</Tooltip>
	);
}
