import { useEffect } from "react";
import { useCloudSessionPresence } from "../hooks/useCloudSessionPresence";
import { useHostConnection } from "../hooks/useHostConnection";
import { sessionReadKey, useSessionReadStore } from "../stores/session-read-store";
import type { WorkspaceSession } from "../types/workspace";
import { CloudSessionChatSurface } from "./chat/CloudSessionChatSurface";
import { SessionChatSurface } from "./chat/SessionChatSurface";
import { SessionTopbarProvider } from "./SessionTopbarPortal";

export function SessionTabChat({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { baseUrl: hostBase } = useHostConnection(hostId);
	useCloudSessionPresence(session.cloud?.orgId, session.cloud ? session.id : undefined, Boolean(session.cloud));
	const markRead = useSessionReadStore((state) => state.markRead);
	useEffect(() => {
		const updated = Date.parse(session.updatedAt);
		if (Number.isFinite(updated)) markRead(sessionReadKey(session), updated);
	}, [markRead, session]);
	return (
		<SessionTopbarProvider>
			{session.cloud ? (
				<CloudSessionChatSurface session={session} sideChatsHosted={false} />
			) : (
				<SessionChatSurface session={session} hostId={hostId} assetBaseUrl={hostBase} daemonReady={hostId ? Boolean(hostBase) : undefined} sideChatsHosted={false} />
			)}
		</SessionTopbarProvider>
	);
}
