import type { QueryClient } from "@tanstack/react-query";
import { connectorsApi, sessionConnectorsQueryKey } from "../hooks/useConnectors";
import { sessionCanvasQueryOptions } from "../hooks/useSessionCanvas";
import { sessionScmSummaryQueryOptions } from "../hooks/useSessionScmSummary";
import { sessionWorkspaceFilesQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { settingsQueryKey, type Settings } from "../hooks/useSettings";
import { useUiStore } from "../stores/ui-store";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";

/** Long enough that a hover, then a press, reads once; short enough that the card opens current. */
const staleTime = 5_000;

/**
 * Reads what Quick Details shows for a session before it is opened, so its first
 * frame has every row at its final size. A Cloud session's card reads elsewhere.
 */
export function prefetchSessionCard(queryClient: QueryClient, session: WorkspaceSession) {
	if (session.cloud) return;
	const { id, hostId } = session;
	const { developerMode } = useUiStore.getState();
	if (developerMode && session.mode === "chat") {
		void queryClient.prefetchQuery({ queryKey: sessionConnectorsQueryKey(id, hostId), queryFn: () => connectorsApi.forSession(id, hostId), staleTime });
	}
	if (developerMode && !hostId && queryClient.getQueryData<Settings>(settingsQueryKey)?.canvas) {
		void queryClient.prefetchQuery({ ...sessionCanvasQueryOptions(id), staleTime });
	}
	if (session.prs.length > 0) void queryClient.prefetchQuery({ ...sessionScmSummaryQueryOptions(id, hostId), staleTime });
	if (session.kind !== "orchestrator" && !session.needsResume && sessionWorkspaceReady(session)) {
		void queryClient.prefetchQuery({ ...sessionWorkspaceFilesQueryOptions(id, undefined, hostId), staleTime });
	}
}
