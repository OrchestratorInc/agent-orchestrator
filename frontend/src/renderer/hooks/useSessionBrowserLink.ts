import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { appI18n } from "../i18n";
import { getApiBaseUrl } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionUiKey } from "../lib/hosts";
import { attachmentURL } from "../components/chat/messageAttachments";
import { isPotentialWorkspaceFileLink, isWebLink, openLinkInSystemBrowser, workspaceFilePath } from "../lib/external-link-policy";
import { isHostLocalWebLink } from "../lib/loopback";
import { openLocalFileInDefaultApp } from "../lib/open-default-app";
import { isAbsoluteFileReference, normalizeWorkspaceFileReference } from "../lib/workspace-file-path";
import { useUiStore } from "../stores/ui-store";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { resolveSessionWorkspacePath } from "./useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/** The session a view is for, and its Browser: the only one on screen. */
export type ViewedSessionBrowser = { session: WorkspaceSession; openLink: (uri: string) => Promise<void> };

/** A ref, so a session shown in a tab or pane of that view reads it on click and never re-renders for it. */
export const ViewedSessionBrowserContext = createContext<RefObject<ViewedSessionBrowser | undefined> | undefined>(undefined);

/**
 * Open a supported link in the active session's AO Browser panel, or in the
 * viewed session's when this one is only shown in a tab or pane beside it.
 *
 * `onUnownedFile` receives an absolute file reference the daemon places outside
 * the session workspace, so the caller can say so instead of showing nothing.
 */
// A default `[]` would be a new array each render, and with it a new callback:
// the shell provides this callback to every chat link, so each one re-rendered.
const NO_WORKSPACE_PATHS: string[] = [];
const isSessionPreviewLink = (url: string) => /^ao-preview[-.]/i.test(new URL(url).hostname);

export function useSessionBrowserLink(
	session?: WorkspaceSession,
	openInBrowser?: (uri: string) => Promise<void>,
	workspacePaths: string[] = NO_WORKSPACE_PATHS,
	onUnownedFile?: (reference: string) => void,
): (uri: string) => void {
	const queryClient = useQueryClient();
	const setInspectorView = useUiStore((state) => state.setInspectorView);
	const setInspectorOpen = useUiStore((state) => state.setInspectorOpen);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const viewedBrowser = useContext(ViewedSessionBrowserContext);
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
			if (!session?.id) return;
			const sessionId = session.id;
			const webLink = isWebLink(uri);
			const isBeside = (viewed?: ViewedSessionBrowser) =>
				viewed !== undefined && sessionUiKey(viewed.session.id, viewed.session.hostId) !== sessionUiKey(sessionId, hostId);
			const beside = isBeside(viewedBrowser?.current);
			const linkFailed = () => showGlobalToast(appI18n.t("report.linkFailed"), undefined, { tone: "error" });
			const openInViewedBrowser = (url: string) => {
				// Read now: a file link resolves first, and the user may have moved to another session meanwhile.
				const viewed = viewedBrowser?.current;
				// A loopback URL names the machine this session runs on, so another machine's Browser cannot open it.
				// A remote host also serves a session's own preview pages only to that session's Browser.
				const hostLocal = isHostLocalWebLink(url);
				const unreachable = hostLocal && isBeside(viewed) &&
					(viewed?.session.cloud || viewed?.session.hostId !== hostId || (hostId && isSessionPreviewLink(url)));
				if (!viewed || !sessionIsActive(viewed.session) || unreachable) {
					if (hostLocal && hostId) linkFailed();
					else void openLinkInSystemBrowser(url);
					return;
				}
				const viewedKey = sessionUiKey(viewed.session.id, viewed.session.hostId);
				setInspectorView(viewedKey, "browser");
				setInspectorOpen(viewedKey, true);
				void (async () => {
					try {
						if (!viewed.session.hostId) {
							await viewed.openLink(url);
							return;
						}
						const { error } = await clientForSessionHost(viewed.session.hostId).POST("/api/v1/sessions/{sessionId}/preview", {
							params: { path: { sessionId: viewed.session.id } },
							body: { url },
						});
						if (error) throw error;
						await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(viewed.session.hostId) });
					} catch (error) {
						console.warn("Unable to open link in the viewed session's Browser", error);
						linkFailed();
					}
				})();
			};
			// A Cloud session's localhost is its sandbox's, which no Browser on this computer reaches.
			if (cloud && isHostLocalWebLink(uri)) {
				linkFailed();
				return;
			}
			if (webLink && (beside || !active || (cloud && !openInBrowser))) {
				openInViewedBrowser(uri);
				return;
			}
			// A cloud session's files live in its sandbox, which the local daemon
			// does not serve: only a web link opens, in this computer's Browser tab.
			if (!active || (cloud && !webLink)) return;
			// `target` is what the daemon preview resolves; `workspacePath` is set
			// only when the target is known to be that workspace-relative file.
			const openPreview = (target: string, workspacePath: string | undefined) => {
				if (beside && !hostId && workspacePath) {
					openInViewedBrowser(attachmentURL(getApiBaseUrl(), sessionId, workspacePath));
					return;
				}
				if (!beside) {
					const uiKey = sessionUiKey(sessionId, hostId);
					setInspectorView(uiKey, "browser");
					setInspectorOpen(uiKey, true);
				}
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
						const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/preview", {
							params: { path: { sessionId } },
							body: webLink ? { url: target } : { url: target, requireWorkspaceFile: true },
						});
						if (error) {
							console.warn("Unable to open link in Browser preview", error);
							if (beside) linkFailed();
							return;
						}
						if (beside && data?.session.previewUrl) openInViewedBrowser(data.session.previewUrl);
						await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
					} catch (error) {
						console.warn("Unable to open link in Browser preview", error);
						if (beside) linkFailed();
					}
				})();
			};
			const reference = webLink || uri.trim().startsWith("//") ? "" : normalizeWorkspaceFileReference(beside ? uri.replace(/[?#].*$/, "") : uri);
			// The Browser shows pages. With no Files panel for this session, its other files open in their default app.
			const inDefaultApp = beside && !hostId && !onUnownedFile && isPotentialWorkspaceFileLink(uri) && !/\.html?$/i.test(reference);
			if (inDefaultApp && !isAbsoluteFileReference(reference)) {
				void openLocalFileInDefaultApp({ sessionId, path: reference });
				return;
			}
			if (isAbsoluteFileReference(reference)) {
				// An absolute path whose tail matches a workspace file is not
				// necessarily that file, so the daemon says which root owns it
				// before anything is previewed.
				const originKey = `${hostId ?? ""}:${sessionId}`;
				void (async () => {
					const resolved = await resolveSessionWorkspacePath(sessionId, reference, hostId);
					if (activeSessionKeyRef.current !== originKey) return;
					if (inDefaultApp && (resolved?.kind === "workspace" || resolved?.kind === "artifact")) void openLocalFileInDefaultApp({ sessionId, path: resolved.path, root: resolved.kind });
					else if (resolved?.kind === "workspace") openPreview(resolved.path, resolved.path);
					else if (resolved?.kind && onUnownedFile) onUnownedFile(reference);
					else if (inDefaultApp || (resolved?.kind && beside)) linkFailed();
					// The daemon could not classify the path (an older build). Its
					// preview endpoint still confines the path to the workspace
					// itself, so ask it rather than guess from the file list.
					else openPreview(beside ? reference : uri, undefined);
				})();
				return;
			}
			const workspacePath = workspaceFilePath(uri, workspacePaths);
			if (!webLink && !workspacePath && !isPotentialWorkspaceFileLink(uri)) return;
			openPreview(beside ? `./${reference}` : uri, workspacePath);
		},
		[active, cloud, hostId, onUnownedFile, openInBrowser, queryClient, session?.id, session?.kind, setInspectorOpen, setInspectorView, showGlobalToast, viewedBrowser, workspacePaths],
	);
}
