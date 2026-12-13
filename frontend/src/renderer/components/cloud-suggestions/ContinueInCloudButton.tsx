import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Cloud } from "@/components/app-icons";
import { useCloudGate } from "../../hooks/useCloudGate";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { canMoveToCloud, openMoveFlow, startSignIn, useCloudSuggestion } from "../../lib/cloud-suggestions/hooks";
import { isGitHubRemote } from "../../lib/cloud-suggestions/signals/projects";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import { useUiStore } from "../../stores/ui-store";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../../types/workspace";
import { noDragStyle } from "../PageTopbar";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/**
 * "Continue in cloud" in a local session's top bar: the same move as the
 * session menu's Move to Orchestrator Cloud, one click away. Shown for a
 * running local worker whose project has a GitHub remote, while Cloud is on.
 * Signed out, it signs in first and then opens the move.
 */
export function ContinueInCloudButton({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { cloudEnabled } = useCloudGate(!session.hostId);
	const { status } = useCloudSession();
	const movable = cloudEnabled && canMoveToCloud(session);
	const project = useQuery({
		// Shares the project details cache the rest of the app reads.
		queryKey: ["project", session.workspaceId],
		// Standalone chats have no daemon project row to read.
		enabled: movable && session.workspaceId !== STANDALONE_WORKSPACE_ID,
		staleTime: 30_000,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/projects/{id}", { params: { path: { id: session.workspaceId } } });
			if (error) throw apiErrorException(error);
			if (data?.status !== "ok") return undefined;
			return data.project;
		},
	});
	const signingIn = useCloudSuggestionsStore((state) => state.signingIn?.key === `header:${session.id}`);
	// The session's own banner already offers the same move; one offer at a time.
	const bannerShown = useCloudSuggestion("session_banner", session.id) !== null;
	const moving = useUiStore((state) => state.moveSessionTarget?.id === session.id);
	const repo = (project.data as { repo?: unknown } | undefined)?.repo;
	if (!movable || bannerShown || typeof repo !== "string" || !isGitHubRemote(repo)) return null;

	const onClick = () => {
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
