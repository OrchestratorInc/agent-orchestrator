import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { subscribeArtifactFileChanges } from "../lib/artifact-file-events";
import type { WorkspaceSession } from "../types/workspace";
import { cloudArtifactSessionFilesQueryKey } from "./useCloudArtifacts";
import { useCloudCp } from "./useCloudCp";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";

/** The control plane's event for a commit or delete of a session's artifacts. */
export const CLOUD_ARTIFACT_CHANGED_EVENT = "artifact.changed";
const ARTIFACT_EVENT_TYPES: readonly string[] = [CLOUD_ARTIFACT_CHANGED_EVENT];
/** How long a burst of cloud artifact changes (a replayed history, several commits) is folded into one reread. */
const CLOUD_ARTIFACT_REFRESH_MS = 250;

/**
 * While enabled, rereads a session's open artifact as soon as its file
 * changes, so an agent's edits show without reopening it. A local or remote
 * session's files are followed through its daemon's artifact stream. A cloud session's
 * ride its shared event stream: an artifact.changed event rereads the
 * session's file list, whose new updatedAt changes the open file's URL.
 */
export function useArtifactFileChanges(session: Pick<WorkspaceSession, "id" | "cloud" | "hostId">, enabled: boolean) {
	const queryClient = useQueryClient();
	const cloud = Boolean(session.cloud);
	const hostId = session.hostId;
	useEffect(() => {
		if (!enabled || cloud || !session.id) return;
		return subscribeArtifactFileChanges(session.id, queryClient, hostId);
	}, [cloud, enabled, hostId, queryClient, session.id]);
	useCloudArtifactChanges(session.cloud?.orgId, session.id, enabled && cloud);
}

function useCloudArtifactChanges(orgId: string | undefined, sessionId: string, enabled: boolean) {
	const queryClient = useQueryClient();
	const { baseUrl } = useCloudCp(enabled);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const refresh = () => {
		if (!orgId || timer.current) return;
		timer.current = setTimeout(() => {
			timer.current = undefined;
			void queryClient.invalidateQueries({ queryKey: cloudArtifactSessionFilesQueryKey(baseUrl, orgId, sessionId) });
		}, CLOUD_ARTIFACT_REFRESH_MS);
	};
	useCloudSessionEventListener({
		baseUrl,
		orgId,
		sessionId,
		enabled,
		types: ARTIFACT_EVENT_TYPES,
		onEvent: (event) => {
			if (event.type === CLOUD_ARTIFACT_CHANGED_EVENT) refresh();
		},
		onSkip: refresh,
	});
}
