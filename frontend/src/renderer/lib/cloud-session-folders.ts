import type { QueryClient } from "@tanstack/react-query";
import type { CloudCpSessionFolder } from "./cloud-cp";
import { cloudHostId, cloudHostOrg, LOCAL_HOST, type HostId } from "./hosts";

export const sessionFoldersQueryRoot = ["session-folders"] as const;
export const sessionFoldersQueryKey = (hostId?: HostId) => [...sessionFoldersQueryRoot, hostId ?? LOCAL_HOST] as const;

export type SessionFolder = { id: string; name: string; sessionKeys: readonly string[] };

/** One computer's, or one Cloud organization's, folders by project key; null when it is too old to keep them. */
export type HostFolders = Readonly<Record<string, readonly SessionFolder[]>> | null;

const changes = { version: 0, pending: 0 };

export function beginCloudFolderChange(hostId?: HostId): void {
	if (!cloudHostOrg(hostId)) return;
	changes.version += 1;
	changes.pending += 1;
}

export function endCloudFolderChange(hostId?: HostId): void {
	if (!cloudHostOrg(hostId)) return;
	changes.version += 1;
	changes.pending -= 1;
}

/** Call before reading the session list; the returned function keeps the folders it carried, unless one was changed here since. */
export function cloudFoldersRead(queryClient: QueryClient, orgId: string): (folders: readonly CloudCpSessionFolder[] | undefined) => void {
	const { version } = changes;
	return (folders) => {
		if (changes.pending > 0 || changes.version !== version) return;
		const byProject = new Map<string, SessionFolder[]>();
		for (const { id, name, projectId, sessionIds } of folders ?? []) {
			byProject.set(projectId, [...(byProject.get(projectId) ?? []), { id, name, sessionKeys: sessionIds }]);
		}
		queryClient.setQueryData<HostFolders>(sessionFoldersQueryKey(cloudHostId(orgId)), folders ? Object.fromEntries(byProject) : null);
	};
}
