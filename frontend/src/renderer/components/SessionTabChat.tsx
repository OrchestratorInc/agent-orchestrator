import { useCallback, useContext, useEffect } from "react";
import { useCloudSessionPresence } from "../hooks/useCloudSessionPresence";
import { useHostConnection } from "../hooks/useHostConnection";
import { useReportSessionViewed } from "../hooks/useReportSessionRead";
import { sessionReadKey, useSessionReadStore } from "../stores/session-read-store";
import type { WorkspaceSession } from "../types/workspace";
import { CloudSessionChatSurface } from "./chat/CloudSessionChatSurface";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { InspectorPanelVisibleContext } from "./InspectorPanelVisibleContext";
import { useFullscreenArtifact } from "./SessionArtifactsView";
import { SessionTopbarProvider } from "./SessionTopbarPortal";

export function SessionTabChat({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { baseUrl: hostBase } = useHostConnection(hostId);
	const visible = useContext(InspectorPanelVisibleContext);
	useCloudSessionPresence(session.cloud?.orgId, session.cloud ? session.id : undefined, Boolean(session.cloud) && visible);
	useReportSessionViewed(visible ? session : undefined, hostId);
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		if (!visible) return;
		const updated = Date.parse(session.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(session), updated);
	}, [markRead, session, visible]);
	const { fullscreenArtifact, openFullscreenArtifact } = useFullscreenArtifact(session, hostId);
	const openArtifact = useCallback((target: { path: string }) => openFullscreenArtifact(target.path), [openFullscreenArtifact]);
	return (
		<SessionTopbarProvider>
			{session.cloud ? (
				<CloudSessionChatSurface onOpenArtifact={openArtifact} session={session} sideChatsHosted={false} />
			) : (
				<SessionChatSurface session={session} hostId={hostId} assetBaseUrl={hostBase} daemonReady={hostId ? Boolean(hostBase) : undefined} onOpenArtifact={openArtifact} sideChatsHosted={false} />
			)}
			{fullscreenArtifact}
		</SessionTopbarProvider>
	);
}
