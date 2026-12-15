import { isScratchpadWorkspace, type WorkspaceSummary } from "../types/workspace";

/** Where the shell remembers the last project the person was in. */
export const LAST_PROJECT_KEY = "ao.newTask.lastProject";

/** The last project the user was in, while it still exists. */
export function lastProjectId(workspaces: readonly WorkspaceSummary[]): string | undefined {
	let id: string | null = null;
	try {
		id = localStorage.getItem(LAST_PROJECT_KEY);
	} catch {
		return undefined;
	}
	return workspaces.some((workspace) => workspace.id === id && !isScratchpadWorkspace(workspace)) ? id ?? undefined : undefined;
}
