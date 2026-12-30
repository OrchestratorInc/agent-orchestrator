import { skipToken, useQueries, useQuery, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useMemo } from "react";
import { appI18n } from "../i18n";
import { apiErrorMessage, hasTrustedApiBaseUrl } from "../lib/api-client";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import { beginCloudFolderChange, endCloudFolderChange, sessionFoldersQueryKey, sessionFoldersQueryRoot, type HostFolders, type SessionFolder } from "../lib/cloud-session-folders";
import { clientForSessionHost } from "../lib/host-clients";
import { cloudHostId, cloudHostOrg, LOCAL_HOST, sessionUiKey, type HostId } from "../lib/hosts";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { queryClient as appQueryClient } from "../lib/query-client";
import { applyOrder } from "../lib/sidebar-order";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { settingsQueryKey, type Settings } from "./useSettings";
import { cloudSessionsQueryKey } from "./useWorkspaceQuery";

export { sessionFoldersQueryKey, sessionFoldersQueryRoot, type SessionFolder };

export type ListedFolder = SessionFolder & { collapsed: boolean };

/** The project that owns a list of folders, on the computer or in the Cloud organization that keeps them. */
export type FolderScope = { key: string; projectId: string; hostId?: HostId };

type FolderProject = Pick<WorkspaceSummary, "id" | "hostId" | "kind" | "cloudOrgId" | "shared" | "standaloneAgent">;

/** Null for a Cloud project another organization shared, and for a Cloud agent of its own. */
export function folderScope(project: FolderProject): FolderScope | null {
	if (project.kind === CLOUD_PROJECT_KIND) {
		if (!project.cloudOrgId || project.shared || project.standaloneAgent) return null;
		return { key: sessionUiKey(project.id), projectId: project.id, hostId: cloudHostId(project.cloudOrgId) };
	}
	return { key: sessionUiKey(project.id, project.hostId), projectId: project.id, hostId: project.hostId };
}

/** A Cloud organization's folders come with its session list (cloudFoldersRead), so they are never read on their own. */
function hostFoldersQuery(hostId?: HostId) {
	const inCloud = cloudHostOrg(hostId) !== undefined;
	return {
		queryKey: sessionFoldersQueryKey(hostId),
		queryFn: (inCloud ? skipToken : async (): Promise<HostFolders> => {
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/session-folders");
			if (response?.status === 404) return null;
			if (error) throw error;
			const byProject = new Map<string, SessionFolder[]>();
			for (const folder of data?.folders ?? []) {
				const key = sessionUiKey(folder.projectId, hostId);
				byProject.set(key, [...(byProject.get(key) ?? []), {
					id: folder.id,
					name: folder.name,
					sessionKeys: folder.sessionIds.map((id) => sessionUiKey(id, hostId)),
				}]);
			}
			return Object.fromEntries(byProject);
		}) as typeof skipToken | (() => Promise<HostFolders>),
		enabled: !inCloud && !usesPreviewWorkspaceData && (Boolean(hostId) || hasTrustedApiBaseUrl()),
		initialData: usesPreviewWorkspaceData ? {} : undefined,
		retry: false,
	};
}

const NO_FOLDERS: readonly SessionFolder[] = [];

/** The folders kept under key, ignoring inherited properties such as a project named "constructor". */
export function foldersOf<T>(byScope: Readonly<Record<string, readonly T[]>>, key: string): readonly T[] | undefined {
	return Object.hasOwn(byScope, key) ? byScope[key] : undefined;
}

/** A list's folders in the order dragged on this computer, new ones last. */
function listFolders(folders: readonly SessionFolder[], collapsed: ReadonlySet<string>, order: readonly string[] = []): readonly ListedFolder[] {
	return applyOrder(folders, (folder) => folder.id, order, "end").map((folder) => ({ ...folder, collapsed: collapsed.has(folder.id) }));
}

/** A project's folders, or undefined where it cannot have any or they are not known yet. */
export function useProjectFolders(scope: FolderScope | null): readonly ListedFolder[] | undefined {
	const collapsed = useSidebarViewStore((state) => state.collapsedFolders);
	const order = useSidebarViewStore((state) => (scope ? foldersOf(state.folderOrders, scope.key) : undefined));
	const query = hostFoldersQuery(scope?.hostId);
	const { data } = useQuery({
		...query,
		enabled: scope !== null && query.enabled,
		select: (hosted: HostFolders) => (scope && hosted ? (foldersOf(hosted, scope.key) ?? NO_FOLDERS) : null),
	});
	return useMemo(() => (scope && data ? listFolders(data, collapsed, order) : undefined), [collapsed, data, order, scope]);
}

function mergeHosts(results: UseQueryResult<HostFolders>[]): Record<string, readonly SessionFolder[]> {
	return Object.assign({}, ...results.map((result) => result.data ?? {}));
}

/** Every listed project's folders, by {@link FolderScope} key. */
export function useListedFolders(projects: readonly WorkspaceSummary[]): Readonly<Record<string, readonly ListedFolder[]>> {
	const collapsed = useSidebarViewStore((state) => state.collapsedFolders);
	const orders = useSidebarViewStore((state) => state.folderOrders);
	const hosts = [...new Set(projects.flatMap((project) => folderScope(project) ?? []).map((scope) => scope.hostId))];
	const folders = useQueries({ queries: hosts.map(hostFoldersQuery), combine: mergeHosts });
	return useMemo(() => Object.fromEntries(Object.entries(folders).map(([key, listed]) => [key, listFolders(listed, collapsed, foldersOf(orders, key))])), [collapsed, folders, orders]);
}

/** Folders as last read, by computer or Cloud organization, kept with the saved sidebar. */
export type SavedFolders = Record<HostId, NonNullable<HostFolders>>;

/** The folders of this computer, the computers named and the listed projects' Cloud organizations, never another account's. */
export function foldersToSave(hostIds: readonly HostId[], projects: readonly WorkspaceSummary[]): SavedFolders {
	const listed = projects.flatMap((project) => folderScope(project)?.hostId ?? []);
	return Object.fromEntries([...new Set([LOCAL_HOST, ...hostIds, ...listed])].flatMap((hostId) => {
		const hosted = appQueryClient.getQueryData<HostFolders>(sessionFoldersQueryKey(hostId));
		return hosted ? [[hostId, hosted]] : [];
	}));
}

/** Shows the saved folders until each computer's are read. */
export function showSavedFolders(saved: SavedFolders): void {
	for (const [hostId, hosted] of Object.entries(saved)) {
		const queryKey = sessionFoldersQueryKey(hostId);
		if (appQueryClient.getQueryData(queryKey) === undefined) appQueryClient.setQueryData<HostFolders>(queryKey, hosted, { updatedAt: 0 });
	}
}

/** Whether the folders of this computer or one of these are still being read. */
export function useFoldersPending(hostIds: readonly HostId[]): boolean {
	return useQueries({
		queries: [undefined, ...hostIds].map(hostFoldersQuery),
		combine: (results) => results.some((result) => result.isFetching && !result.dataUpdatedAt),
	}, appQueryClient);
}

/** The daemon's id of a session row in this scope. */
function sessionIds(scope: FolderScope, sessionKeys: readonly string[]) {
	const prefix = sessionUiKey("", scope.hostId).length;
	return sessionKeys.map((key) => key.slice(prefix));
}

function writeFolders(queryClient: QueryClient, scope: FolderScope, update: (folders: readonly SessionFolder[]) => readonly SessionFolder[]) {
	queryClient.setQueryData<HostFolders>(sessionFoldersQueryKey(scope.hostId), (hosted) => (hosted ? { ...hosted, [scope.key]: update(foldersOf(hosted, scope.key) ?? []) } : hosted));
}

function cloudClient(queryClient: QueryClient) {
	const baseUrl = queryClient.getQueryData<Settings>(settingsQueryKey)?.cloudControlPlaneUrl ?? "";
	if (baseUrl === "") throw new Error("The cloud control plane is not configured.");
	return createRendererCloudCpClient(baseUrl);
}

function refreshFolders(queryClient: QueryClient, hostId?: HostId) {
	return queryClient.invalidateQueries({ queryKey: cloudHostOrg(hostId) ? cloudSessionsQueryKey : sessionFoldersQueryKey(hostId) });
}

function reportFailure(error: unknown) {
	useUiStore.getState().showGlobalToast(appI18n.t("shell.couldNotUpdateFolders"), apiErrorMessage(error), "error");
}

const pendingChanges = new Map<string, number>();

/** Shows a change at once, then saves it; false when it could not be saved. Only the last of several changes under way rereads the list, so none flickers back. */
async function change(queryClient: QueryClient, scope: FolderScope, update: (folders: readonly SessionFolder[]) => readonly SessionFolder[], save: () => Promise<{ error?: unknown }>): Promise<boolean> {
	const queryKey = sessionFoldersQueryKey(scope.hostId);
	const host = scope.hostId ?? LOCAL_HOST;
	pendingChanges.set(host, (pendingChanges.get(host) ?? 0) + 1);
	beginCloudFolderChange(scope.hostId);
	try {
		await queryClient.cancelQueries({ queryKey });
		writeFolders(queryClient, scope, update);
		if (usesPreviewWorkspaceData) return true;
		const { error } = await save();
		if (error) throw error;
		return true;
	} catch (error) {
		reportFailure(error);
		return false;
	} finally {
		const left = (pendingChanges.get(host) ?? 1) - 1;
		pendingChanges.set(host, left);
		endCloudFolderChange(scope.hostId);
		if (left === 0 && !usesPreviewWorkspaceData) void refreshFolders(queryClient, scope.hostId);
	}
}

function filed(folders: readonly SessionFolder[], sessionKeys: readonly string[], folderId: string | null) {
	return folders.map((folder) => {
		const rest = folder.sessionKeys.filter((key) => !sessionKeys.includes(key));
		return { ...folder, sessionKeys: folder.id === folderId ? [...rest, ...sessionKeys] : rest };
	});
}

/** Makes a folder and files sessions in it. Returns its id, or undefined when it could not be made. */
export async function createFolder(queryClient: QueryClient, scope: FolderScope, name: string, sessionKeys: readonly string[]): Promise<string | undefined> {
	const add = (id: string, savedName: string) =>
		writeFolders(queryClient, scope, (folders) => filed(folders.some((folder) => folder.id === id) ? folders : [...folders, { id, name: savedName, sessionKeys: [] }], sessionKeys, id));
	if (usesPreviewWorkspaceData) {
		const id = crypto.randomUUID();
		add(id, name);
		return id;
	}
	const orgId = cloudHostOrg(scope.hostId);
	beginCloudFolderChange(scope.hostId);
	try {
		if (orgId) {
			const { folder } = await cloudClient(queryClient).createSessionFolder(orgId, scope.projectId, name, sessionIds(scope, sessionKeys));
			add(folder.id, folder.name);
			return folder.id;
		}
		const { data, error } = await clientForSessionHost(scope.hostId).POST("/api/v1/projects/{id}/session-folders", {
			params: { path: { id: scope.projectId } },
			body: { name, sessionIds: sessionIds(scope, sessionKeys) },
		});
		if (error) throw error;
		await queryClient.cancelQueries({ queryKey: sessionFoldersQueryKey(scope.hostId) });
		if (data) add(data.folder.id, data.folder.name);
		return data?.folder.id;
	} catch (error) {
		reportFailure(error);
		return undefined;
	} finally {
		endCloudFolderChange(scope.hostId);
		void refreshFolders(queryClient, scope.hostId);
	}
}

export function renameFolder(queryClient: QueryClient, scope: FolderScope, folderId: string, name: string) {
	return change(queryClient, scope, (folders) => folders.map((folder) => (folder.id === folderId ? { ...folder, name } : folder)), async () => {
		const orgId = cloudHostOrg(scope.hostId);
		if (orgId) {
			await cloudClient(queryClient).renameSessionFolder(orgId, scope.projectId, folderId, name);
			return {};
		}
		return clientForSessionHost(scope.hostId).PATCH("/api/v1/projects/{id}/session-folders/{folderId}", { params: { path: { id: scope.projectId, folderId } }, body: { name } });
	});
}

export function deleteFolder(queryClient: QueryClient, scope: FolderScope, folderId: string) {
	return change(queryClient, scope, (folders) => folders.filter((folder) => folder.id !== folderId), async () => {
		const orgId = cloudHostOrg(scope.hostId);
		if (orgId) {
			await cloudClient(queryClient).deleteSessionFolder(orgId, scope.projectId, folderId);
			return {};
		}
		return clientForSessionHost(scope.hostId).DELETE("/api/v1/projects/{id}/session-folders/{folderId}", { params: { path: { id: scope.projectId, folderId } } });
	});
}

/** The folder a session is filed in now, as last saved or shown; null for none. */
export function folderOfSession(queryClient: QueryClient, scope: FolderScope, sessionKey: string): string | null {
	const hosted = queryClient.getQueryData<HostFolders>(sessionFoldersQueryKey(scope.hostId));
	return (hosted && foldersOf(hosted, scope.key)?.find((folder) => folder.sessionKeys.includes(sessionKey))?.id) ?? null;
}

/** A null folder returns the session to the project's own list. Shown at once, but saved only once `after` succeeds. */
export function moveSessionToFolder(queryClient: QueryClient, scope: FolderScope, sessionKey: string, folderId: string | null, after?: Promise<unknown>) {
	return change(queryClient, scope, (folders) => filed(folders, [sessionKey], folderId), async () => {
		await after;
		const orgId = cloudHostOrg(scope.hostId);
		if (orgId) {
			await cloudClient(queryClient).assignSessionFolder(orgId, scope.projectId, folderId, sessionIds(scope, [sessionKey]));
			return {};
		}
		return clientForSessionHost(scope.hostId).POST("/api/v1/projects/{id}/session-folders/assign", {
			params: { path: { id: scope.projectId } },
			body: { ...(folderId ? { folderId } : {}), sessionIds: sessionIds(scope, [sessionKey]) },
		});
	});
}
