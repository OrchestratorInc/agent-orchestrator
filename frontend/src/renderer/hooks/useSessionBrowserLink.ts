import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef } from "react";
import { getApiBaseUrl } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionUiKey } from "../lib/hosts";
import { attachmentURL } from "../components/chat/messageAttachments";
import { isPotentialWorkspaceFileLink, isWebLink, workspaceFilePath } from "../lib/external-link-policy";
import { isAbsoluteFileReference, normalizeWorkspaceFileReference } from "../lib/workspace-file-path";
import { useUiStore } from "../stores/ui-store";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { resolveSessionWorkspacePath } from "./useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/**
 * Open a supported link in the active session's AO Browser panel.
 *
 * `onUnownedFile` receives an absolute file reference the daemon places outside
 * the session workspace, so the caller can say so instead of showing nothing.
 */
// A default `[]` would be a new array each render, and with it a new callback:
// the shell provides this callback to every chat link, so each one re-rendered.
const NO_WORKSPACE_PATHS: string[] = [];

export function useSessionBrowserLink(
	session?: WorkspaceSession,
	openInBrowser?: (uri: string) => Promise<void>,
	workspacePaths: string[] = NO_WORKSPACE_PATHS,
	onUnownedFile?: (reference: string) => void,
): (uri: string) => void {
	const queryClient = useQueryClient();
	const setInspectorView = useUiStore((state) => state.setInspectorView);
	const setInspectorOpen = useUiStore((state) => state.setInspectorOpen);
	const active = session ? sessionIsActive(session) : false;
	const hostId = session?.hostId;
	const cloud = Boolean(session?.cloud);
	const activeSessionKeyRef = useRef<string | null>(null);
	useLayoutEffect(() => {
		activeSessionKeyRef.current = `${hostId ?? ""}:${session?.id ?? ""}`;
		return () => {
			activeSessionKeyRef.current = null;
		};
	}, [hostId, session?.id]);

	return useCallback(
		(uri: string) => {
			if (!session?.id || !active) return;
			const sessionId = session.id;
			const webLink = isWebLink(uri);
			// A cloud session's files live in its sandbox, which the local daemon
			// does not serve: only a web link opens, in this computer's Browser tab.
			if (cloud && !(webLink && openInBrowser)) return;
			// `target` is what the daemon preview resolves; `workspacePath` is set
			// only when the target is known to be that workspace-relative file.
			const openPreview = (target: string, workspacePath: string | undefined) => {
				const uiKey = sessionUiKey(sessionId, hostId);
				setInspectorView(uiKey, "browser");
				setInspectorOpen(uiKey, true);
				// Local workspace paths must go through the daemon preview resolver first.
				// Passing an absolute worktree path directly to BrowserView opens an empty
				// tab because Chromium cannot navigate to the filesystem path.
				if (!hostId && openInBrowser && webLink) {
					void openInBrowser(target).catch((error) => {
						console.warn("Unable to open link in Browser tab", error);
					});
					return;
				}
				if (!hostId && openInBrowser && workspacePath) {
					void openInBrowser(attachmentURL(getApiBaseUrl(), sessionId, workspacePath)).catch((error) => {
						console.warn("Unable to open workspace file in Browser tab", error);
					});
					return;
				}
				void (async () => {
					try {
						const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/preview", {
							params: { path: { sessionId } },
							body: webLink ? { url: target } : { url: target, requireWorkspaceFile: true },
						});
						if (error) {
							console.warn("Unable to open link in Browser preview", error);
							return;
						}
						await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
					} catch (error) {
						console.warn("Unable to open link in Browser preview", error);
					}
				})();
			};
			const reference = webLink || uri.trim().startsWith("//") ? "" : normalizeWorkspaceFileReference(uri);
			if (isAbsoluteFileReference(reference)) {
				// An absolute path whose tail matches a workspace file is not
				// necessarily that file, so the daemon says which root owns it
				// before anything is previewed.
				const originKey = `${hostId ?? ""}:${sessionId}`;
				void (async () => {
					const resolved = await resolveSessionWorkspacePath(sessionId, reference, hostId);
					if (activeSessionKeyRef.current !== originKey) return;
					if (resolved?.kind === "workspace") openPreview(resolved.path, resolved.path);
					else if (resolved?.kind) onUnownedFile?.(reference);
					// The daemon could not classify the path (an older build). Its
					// preview endpoint still confines the path to the workspace
					// itself, so ask it rather than guess from the file list.
					else openPreview(uri, undefined);
				})();
				return;
			}
			const workspacePath = workspaceFilePath(uri, workspacePaths);
			if (!webLink && !workspacePath && !isPotentialWorkspaceFileLink(uri)) return;
			openPreview(uri, workspacePath);
		},
		[active, cloud, hostId, onUnownedFile, openInBrowser, queryClient, session?.id, session?.kind, setInspectorOpen, setInspectorView, workspacePaths],
	);
}
