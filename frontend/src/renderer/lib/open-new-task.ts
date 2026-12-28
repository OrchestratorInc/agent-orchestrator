import type { useNavigate } from "@tanstack/react-router";
import { sessionUiKey } from "./hosts";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";

export function isNewChatPathname(pathname: string): boolean {
	return pathname.toLowerCase() === "/new";
}

export function isNewChatLocation(): boolean {
	if (typeof window === "undefined") return false;
	const hashPath = window.location.hash.replace(/^#/, "").split(/[?#]/)[0];
	return isNewChatPathname(hashPath.startsWith("/") ? hashPath : window.location.pathname);
}

export function openNewTask({
	projectId,
	hostId,
	isNewChatRoute = false,
	localWorkspaces,
	navigate,
	requestNewTask = useUiStore.getState().requestNewTask,
}: {
	projectId: string;
	hostId?: string;
	isNewChatRoute?: boolean;
	localWorkspaces?: readonly WorkspaceSummary[];
	navigate: ReturnType<typeof useNavigate>;
	requestNewTask?: (projectId: string, hostId?: string) => void;
}): void {
	if (hostId) {
		requestNewTask(projectId, hostId);
		return;
	}
	const isKnownLocal =
		projectId === STANDALONE_WORKSPACE_ID ||
		Boolean(
			localWorkspaces?.some(
				(workspace) =>
					workspace.id === projectId &&
					workspace.kind !== CLOUD_PROJECT_KIND &&
					!workspace.standaloneAgent &&
					!workspace.shared,
			),
		);
	const uiState = useUiStore.getState();
	if (isKnownLocal && !uiState.provisioningProjectIds.has(sessionUiKey(projectId))) {
		if (uiState.newTaskRequest) {
			uiState.clearNewTaskRequest();
		}
		if (isNewChatRoute) {
			useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 }));
		}
		void navigate({
			to: "/new",
			search: {
				project: projectId === STANDALONE_WORKSPACE_ID ? undefined : projectId,
				host: undefined,
				report: undefined,
			},
			replace: isNewChatRoute,
		});
		return;
	}
	requestNewTask(projectId);
}
