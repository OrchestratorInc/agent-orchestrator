import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Cloud } from "@/components/app-icons";
import { useCloudGate } from "../../hooks/useCloudGate";
import { apiErrorException } from "../../lib/api-error-exception";
import { useCloudSession } from "../../lib/cloud-session";
import { clientForSessionHost } from "../../lib/host-clients";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { canMoveToCloud, openMoveFlow, startSignIn, useCloudSuggestion } from "../../lib/cloud-suggestions/hooks";
import { isGitHubRemote } from "../../lib/cloud-suggestions/signals/projects";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { noDragStyle } from "../PageTopbar";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/**
 * "Continue in cloud" in a session's top bar: the same move as the session
 * menu's Move to Orchestrator Cloud, one click away. Shown for a running
 * worker, on this computer or a remote host, whose project has a GitHub
 * remote, while Cloud is on. Signed out, a local session signs in first and
 * then opens the move; a remote host's session opens the move, which offers
 * the sign-in itself (suggestions only track this computer's sessions).
 */
export function ContinueInCloudButton({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	// Cloud is this computer's setting, whichever host runs the session; a
	// remote session reads it from the shell's polled cache without a fetch.
	const { cloudEnabled } = useCloudGate(!session.hostId);
	const { status } = useCloudSession();
	const movable = cloudEnabled && canMoveToCloud(session);
	const project = useQuery({
		// Shares the project details cache the rest of the app reads; a remote
		// host's project is keyed by its host, since ids repeat across daemons.
		queryKey: session.hostId ? ["project", session.hostId, session.workspaceId] : ["project", session.workspaceId],
		enabled: movable,
		staleTime: 30_000,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(session.hostId).GET("/api/v1/projects/{id}", { params: { path: { id: session.workspaceId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") return undefined;
			return data.project;
		},
	});
	const signingIn = useCloudSuggestionsStore((state) => state.signingIn?.key === `header:${session.id}`);
	// The session's own banner already offers the same move; one offer at a time.
	// Banners only offer this computer's sessions.
	const bannerShown = useCloudSuggestion("session_banner", session.id) !== null && !session.hostId;
	const moving = useUiStore((state) => state.moveSessionTarget?.id === session.id && state.moveSessionTarget.hostId === session.hostId);
	const repo = (project.data as { repo?: unknown } | undefined)?.repo;
	if (!movable || bannerShown || typeof repo !== "string" || !isGitHubRemote(repo)) return null;

	const onClick = () => {
		if (session.hostId) {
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
						disabled={signingIn || moving}
						onClick={onClick}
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
