import { create } from "zustand";

/** How the Sessions list groups its rows. */
export type SidebarGroupBy = "none" | "projects" | "folders";
/** Compact: one line per session. Detailed: a second line with project and agent. */
export type SidebarDensity = "compact" | "detailed";

/** A folder the person made. Membership is a list of session keys (`sessionUiKey`). */
export type SidebarFolder = {
	id: string;
	name: string;
	sessionKeys: string[];
};

export const SIDEBAR_GROUP_BY_STORAGE_KEY = "ao.sidebar.group-by";
export const SIDEBAR_DENSITY_STORAGE_KEY = "ao.sidebar.density";
export const SIDEBAR_FOLDERS_STORAGE_KEY = "ao.sidebar.folders";
export const SIDEBAR_COLLAPSED_FOLDERS_STORAGE_KEY = "ao.sidebar.collapsed-folders";

const GROUP_BY_VALUES: readonly SidebarGroupBy[] = ["none", "projects", "folders"];
const DENSITY_VALUES: readonly SidebarDensity[] = ["compact", "detailed"];

function read(key: string): unknown {
	try {
		return JSON.parse(window.localStorage.getItem(key) ?? "null");
	} catch {
		return null;
	}
}

function write(key: string, value: unknown) {
	try {
		window.localStorage.setItem(key, JSON.stringify(value));
	} catch {}
}

function readChoice<T extends string>(key: string, values: readonly T[], fallback: T): T {
	const saved = read(key);
	return values.includes(saved as T) ? (saved as T) : fallback;
}

/** Saved folders, dropping malformed entries and a session filed in two folders. */
export function parseFolders(value: unknown): SidebarFolder[] {
	if (!Array.isArray(value)) return [];
	const filed = new Set<string>();
	const folders: SidebarFolder[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const { id, name, sessionKeys } = entry as Record<string, unknown>;
		if (typeof id !== "string" || typeof name !== "string") continue;
		const keys = Array.isArray(sessionKeys)
			? sessionKeys.filter((key): key is string => typeof key === "string" && !filed.has(key))
			: [];
		for (const key of keys) filed.add(key);
		folders.push({ id, name, sessionKeys: keys });
	}
	return folders;
}

function readStringSet(key: string): string[] {
	const saved = read(key);
	return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
}

function newFolderId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type SidebarViewState = {
	groupBy: SidebarGroupBy;
	density: SidebarDensity;
	folders: SidebarFolder[];
	collapsedFolderIds: string[];
	/** The folder whose name is being edited inline, right after it is made or on Rename. */
	editingFolderId: string | null;
	setGroupBy: (groupBy: SidebarGroupBy) => void;
	setDensity: (density: SidebarDensity) => void;
	/** Makes a folder, switches the list to group by folders, and starts renaming it. */
	createFolder: (name: string, sessionKeys?: readonly string[]) => string;
	renameFolder: (folderId: string, name: string) => void;
	/** Deletes the folder; its sessions go back to the unfiled list. */
	deleteFolder: (folderId: string) => void;
	/** Files the session into `folderId`, or unfiles it when `folderId` is null. */
	moveSessionToFolder: (sessionKey: string, folderId: string | null) => void;
	setFolderCollapsed: (folderId: string, collapsed: boolean) => void;
	setEditingFolderId: (folderId: string | null) => void;
};

/**
 * The Sessions list's view choices and folders, kept in this app only
 * (Electron's userData lives under ~/.ao). Folders hold session keys, so a
 * session filed on one host and one shown from another never collide.
 */
export const useSidebarViewStore = create<SidebarViewState>((set, get) => {
	const saveFolders = (folders: SidebarFolder[]) => {
		write(SIDEBAR_FOLDERS_STORAGE_KEY, folders);
		set({ folders });
	};
	return {
		groupBy: readChoice(SIDEBAR_GROUP_BY_STORAGE_KEY, GROUP_BY_VALUES, "projects"),
		density: readChoice(SIDEBAR_DENSITY_STORAGE_KEY, DENSITY_VALUES, "compact"),
		folders: parseFolders(read(SIDEBAR_FOLDERS_STORAGE_KEY)),
		collapsedFolderIds: readStringSet(SIDEBAR_COLLAPSED_FOLDERS_STORAGE_KEY),
		editingFolderId: null,
		setGroupBy: (groupBy) => {
			write(SIDEBAR_GROUP_BY_STORAGE_KEY, groupBy);
			set({ groupBy });
		},
		setDensity: (density) => {
			write(SIDEBAR_DENSITY_STORAGE_KEY, density);
			set({ density });
		},
		createFolder: (name, sessionKeys = []) => {
			const id = newFolderId();
			const moving = new Set(sessionKeys);
			const rest = get().folders.map((folder) => ({
				...folder,
				sessionKeys: folder.sessionKeys.filter((key) => !moving.has(key)),
			}));
			saveFolders([...rest, { id, name, sessionKeys: [...moving] }]);
			get().setGroupBy("folders");
			set({ editingFolderId: id });
			return id;
		},
		renameFolder: (folderId, name) => {
			const trimmed = name.trim();
			if (!trimmed) return;
			saveFolders(get().folders.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed } : folder)));
		},
		deleteFolder: (folderId) => {
			saveFolders(get().folders.filter((folder) => folder.id !== folderId));
			get().setFolderCollapsed(folderId, false);
		},
		moveSessionToFolder: (sessionKey, folderId) => {
			const folders = get().folders;
			const current = folders.find((folder) => folder.sessionKeys.includes(sessionKey));
			if ((current?.id ?? null) === folderId) return;
			saveFolders(folders.map((folder) => {
				const without = folder.sessionKeys.filter((key) => key !== sessionKey);
				return folder.id === folderId ? { ...folder, sessionKeys: [sessionKey, ...without] } : { ...folder, sessionKeys: without };
			}));
		},
		setFolderCollapsed: (folderId, collapsed) => {
			const current = get().collapsedFolderIds;
			if (current.includes(folderId) === collapsed) return;
			const next = collapsed ? [...current, folderId] : current.filter((id) => id !== folderId);
			write(SIDEBAR_COLLAPSED_FOLDERS_STORAGE_KEY, next);
			set({ collapsedFolderIds: next });
		},
		setEditingFolderId: (editingFolderId) => set({ editingFolderId }),
	};
});
