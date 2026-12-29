import { useEffect, useMemo, useState } from "react";
import type { SessionArtifact } from "../types/workspace";
import { useTranslation } from "react-i18next";
import {
	groupArtifactsByProject,
	type SavedArtifactFile,
	sharedArtifactGroup,
	withHostShareLinks,
	withKeptArtifacts,
	withShareAccess,
} from "../lib/artifacts";
import { moveOpenedToArtifactIds } from "../lib/opened-artifacts";
import { useShellMaybe } from "../lib/shell-context";
import { useHostShareLinks, useReconciledShareLinks } from "../components/ShareArtifactPopover";
import { useCloudOffering } from "./useCloudOffering";
import { useKeptArtifacts } from "./useKeptArtifacts";
import { useSharedArtifacts } from "./useSharedArtifacts";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

/**
 * Every artifact this person can see, grouped by project: this computer's,
 * its remote hosts', Cloud's, the kept ones of deleted sessions and removed
 * projects, and the links other people shared with them (last, as one group).
 * The Artifacts page, the composer's artifact picker and the command palette
 * all read this one list, so they never disagree. Each source is a cached
 * query, so a second reader costs no request.
 */
export function useAllArtifacts({ enabled = true }: {
	/**
	 * Off, nothing is read or reconciled and no update re-renders the caller:
	 * the groups come from whatever is cached. For a surface that stays
	 * mounted while hidden (the command palette).
	 */
	enabled?: boolean;
} = {}) {
	const { t } = useTranslation();
	const cloudArtifacts = useCloudOffering().artifacts;
	const workspaceQuery = useWorkspaceQuery({ includeCloud: cloudArtifacts, subscribed: enabled });
	const workspaces = workspaceQuery.data;
	// Every saved remote host, so an offline host's last list still shows.
	const remoteHosts = useShellMaybe()?.remoteHosts;
	const remoteHostIds = useMemo(() => remoteHosts?.map((host) => host.hostId), [remoteHosts]);
	const remote = useRemoteWorkspaces({ cachedHostIds: remoteHostIds, subscribed: enabled, enabled });
	const remoteWorkspaces = remote.data;
	const hostLabels = useMemo(() => new Map((remoteHosts ?? []).map((host) => [host.hostId, host.label])), [remoteHosts]);
	const orchestratorTitle = t("shell.orchestrator");
	// Published marks and the Sharing filter read each file's shareUrl; bring
	// the publish records behind it up to date first.
	const shareAccess = useReconciledShareLinks(enabled);
	const hostShareLinks = useHostShareLinks(enabled);
	// Artifacts kept after their session was deleted or their project removed.
	const keptQuery = useKeptArtifacts(enabled);
	const kept = keptQuery.data;
	const noProjectName = t("artifacts.noProject");
	// Links other people published that open for this person, listed under Cloud.
	const sharedQuery = useSharedArtifacts(enabled);
	const sharedWithMe = sharedQuery.data;
	const sharedGroupName = t("artifacts.owner.shared");
	const groups = useMemo(() => {
		const own = withShareAccess(withHostShareLinks(withKeptArtifacts(groupArtifactsByProject([...(workspaces ?? []), ...remoteWorkspaces], orchestratorTitle), kept, workspaces ?? [], noProjectName), hostShareLinks), shareAccess);
		const shared = sharedArtifactGroup(sharedWithMe, sharedGroupName);
		return shared ? [...own, shared] : own;
	}, [workspaces, remoteWorkspaces, orchestratorTitle, kept, noProjectName, hostShareLinks, shareAccess, sharedWithMe, sharedGroupName]);
	// Every file, hidden ones too: a pin or open saved by path belongs to the file at that path, listed or not.
	const savedFiles = useMemo((): SavedArtifactFile[] => [
		...groups.flatMap((group) => group.rows),
		...[...(workspaces ?? []), ...remoteWorkspaces].flatMap(({ hostId, sessions }) =>
			sessions.flatMap((session) => (session.artifactFiles ?? []).map(({ id, path, previousPaths }) => ({ id, path, previousPaths, sessionId: session.id, hostId })))),
		...(kept ?? []).flatMap((set) => set.artifactFiles.map(({ id, path, previousPaths }) => ({ id, path, previousPaths, sessionId: set.sessionId }))),
	], [groups, workspaces, remoteWorkspaces, kept]);
	// Counts the times saved opens moved to artifact IDs, for a surface that read them before.
	const [openedMoves, setOpenedMoves] = useState(0);
	useEffect(() => {
		if (enabled && moveOpenedToArtifactIds(savedFiles)) setOpenedMoves((count) => count + 1);
	}, [enabled, savedFiles]);
	// Every session file, not only deliverables: path-kept notes are matched against all of them.
	const sessionFiles = useMemo(() => {
		const files = new Map<string, readonly SessionArtifact[]>();
		for (const workspace of [...(workspaces ?? []), ...remoteWorkspaces]) {
			for (const session of workspace.sessions) files.set(`${workspace.hostId ?? ""}\u0000${session.id}`, session.artifactFiles ?? []);
		}
		return files;
	}, [workspaces, remoteWorkspaces]);
	// A source still on its first read: its artifacts are not in the groups yet.
	const pending = enabled && (workspaceQuery.isLoading || keptQuery.isLoading || sharedQuery.isLoading || remote.pendingHostIds.length > 0);
	return { groups, pending, workspaceQuery, workspaces, remote, remoteHosts, hostLabels, keptQuery, sharedQuery, cloudArtifacts, sessionFiles, savedFiles, openedMoves };
}
