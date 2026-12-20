import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { LOCAL_HOST, sessionUiKey, type HostId } from "./hosts";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";

export type SessionNavigateTarget =
	| { to: "/sessions/$sessionId"; params: { sessionId: string } }
	| { to: "/projects/$projectId/sessions/$sessionId"; params: { projectId: string; sessionId: string } }
	| { to: "/host/$hostId/project/$projectId/session/$sessionId"; params: { hostId: string; projectId: string; sessionId: string } }
	| { to: "/host/$hostId/session/$sessionId"; params: { hostId: string; sessionId: string } };

export function projectNavigateTarget(projectId: string, host: HostId = LOCAL_HOST) {
	return host === LOCAL_HOST
		? { to: "/projects/$projectId" as const, params: { projectId } }
		: { to: "/host/$hostId/project/$projectId" as const, params: { hostId: host, projectId } };
}

export function sessionNavigateTarget(projectId: string | undefined, sessionId: string, host: HostId = LOCAL_HOST): SessionNavigateTarget {
	if (host !== LOCAL_HOST) {
		if (!projectId || projectId === STANDALONE_WORKSPACE_ID) {
			return { to: "/host/$hostId/session/$sessionId", params: { hostId: host, sessionId } };
		}
		return { to: "/host/$hostId/project/$projectId/session/$sessionId", params: { hostId: host, projectId, sessionId } };
	}
	if (!projectId || projectId === STANDALONE_WORKSPACE_ID) {
		return { to: "/sessions/$sessionId", params: { sessionId } };
	}
	return {
		to: "/projects/$projectId/sessions/$sessionId",
		params: { projectId, sessionId },
	};
}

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

export function useNavigateToSession(): (projectId: string | undefined, sessionId: string, host?: HostId) => void {
	const navigate = useNavigate();
	return useCallback(
		(projectId: string | undefined, sessionId: string, host: HostId = LOCAL_HOST) => {
			if (!sessionId) return;
			void navigate(sessionNavigateTarget(projectId, sessionId, host));
		},
		[navigate],
	);
}
