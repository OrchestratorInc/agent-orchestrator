import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { artifactAtPath } from "../../../../packages/shared/artifacts/deliverables";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useLinkedCloudSession } from "../hooks/useCloudSessionDiscovery";
import { useCloudProjectsQuery } from "../hooks/useWorkspaceQuery";
import { savedArtifactKey, sessionArtifactRow } from "../lib/artifacts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { recordArtifactOpened } from "../lib/opened-artifacts";
import type { ArtifactLinkTarget } from "../lib/session-links";
import { useArtifactsViewStore } from "../stores/artifacts-view-store";
import { useUiStore } from "../stores/ui-store";
import { ArtifactPreviewModal } from "./ArtifactPreviewModal";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { Button } from "./ui/button";

const close = () => useArtifactsViewStore.getState().openLinkedArtifact(null);

/**
 * A Cloud session's file opened from a link, over the page the link is on. It
 * is read from what Cloud stores, so a paused session stays paused; Open in
 * session and sending comments to the agent are what open it.
 */
export function LinkedArtifactPreview() {
	const target = useArtifactsViewStore((state) => state.linkedArtifact);
	return target ? <LinkedArtifact key={`${target.projectId}/${target.sessionId}/${target.path}`} target={target} /> : null;
}

function LinkedArtifact({ target }: { target: ArtifactLinkTarget }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { baseUrl, userId } = useCloudCp();
	const { org } = useCloudOrg();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	// It belongs to the account and page the link was followed from. Another
	// account must not see it, not even until the effect below closes it.
	const place = [baseUrl, userId, org?.id, pathname].join("\n");
	const [openedIn] = useState(place);
	const current = place === openedIn;
	useEffect(() => {
		if (!current) close();
	}, [current]);
	const linked = useLinkedCloudSession(target, current, true);
	const projects = useCloudProjectsQuery({ enabled: current });
	const { session } = linked;
	const file = artifactAtPath(session?.artifactFiles, target.path);
	const orchestratorTitle = t("shell.orchestrator");
	const artifact = useMemo(
		() => (session && file ? sessionArtifactRow(session, file, { projectId: target.projectId, orchestratorTitle }) : null),
		[file, orchestratorTitle, session, target.projectId],
	);
	const openedKey = artifact ? savedArtifactKey(artifact) : undefined;
	useEffect(() => {
		if (openedKey) recordArtifactOpened(openedKey);
	}, [openedKey]);
	if (!current) return null;

	const { projectId, sessionId } = target;
	const openInSession = () => {
		close();
		useUiStore.getState().requestWorkspaceFileOpen(sessionId, artifact?.path ?? target.path, undefined, "artifact");
		void navigate({ ...sessionNavigateTarget(projectId, sessionId), state: { linkedSession: { projectId, sessionId, scope: "cloud" } } });
	};
	const name = target.path.slice(target.path.lastIndexOf("/") + 1);
	let body: ReactNode = <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (linked.denied) body = <PanelMessage>{t("deepLink.noAccess.sessionTitle")}</PanelMessage>;
	else if (linked.failed) body = <PanelMessage action={<RetryButton onClick={() => linked.retry?.()} />}>{t("artifacts.accessError")}</PanelMessage>;
	else if (session) {
		const action = <Button onClick={openInSession} size="sm" type="button" variant="secondary">{t("artifacts.openInSession")}</Button>;
		body = <PanelMessage action={action}>{t("artifacts.notListedYet", { name })}</PanelMessage>;
	}
	return (
		<ArtifactPreviewModal
			artifact={artifact}
			onClose={close}
			onOpenInSession={openInSession}
			pending={{ name, body }}
			projectName={session?.workspaceName || projects.data?.find((project) => project.id === projectId)?.displayName || t("artifacts.locationCloud")}
			sessionArtifacts={session?.artifactFiles}
		/>
	);
}
