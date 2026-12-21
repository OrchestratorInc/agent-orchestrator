/**
 * Resolves relative chat image references against the current session workspace.
 *
 * Absolute sources pass through unchanged. Relative sources are resolved through
 * the workspace blob route at render time, so stored transcripts remain portable
 * across daemon ports and sessions.
 */

import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useCloudCp } from "../../hooks/useCloudCp";
import { getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { buildWorkspaceBlobUrl, isAbsoluteMarkdownAssetSrc, resolveMarkdownAssetPath, resolveMarkdownImageSrc } from "../../lib/markdown-image-resolver";
import { attachmentURL } from "./messageAttachments";
import type { ArtifactRow } from "../../lib/artifacts";
import type { SessionArtifact, WorkspaceSession } from "../../types/workspace";

type ChatImageSource = { sessionId: string; version: number; baseUrl?: string; remoteHost: boolean; hostId?: string; artifacts?: SessionArtifact[]; artifactsLoaded: boolean; cloud?: WorkspaceSession["cloud"] };

const ChatImageSourceContext = createContext<ChatImageSource | undefined>(undefined);

/**
 * artifactsLoaded says the session's artifact list has been read even when
 * `artifacts` is undefined: the daemon leaves an empty list out, so a loaded
 * session with no artifacts and one not read yet look the same otherwise. It
 * defaults to whether `artifacts` is set.
 */
export function ChatImageSourceProvider({ sessionId, assetBaseUrl, remoteHost = false, hostId, artifacts, artifactsLoaded, cloud, children }: { sessionId: string; assetBaseUrl?: string; remoteHost?: boolean; hostId?: string; artifacts?: SessionArtifact[]; artifactsLoaded?: boolean; cloud?: WorkspaceSession["cloud"]; children: ReactNode }) {
	// The blob route is no-store, so a mount-specific version makes rewritten
	// workspace images reload when the chat is reopened.
	const [version] = useState(() => Date.now());
	const localBaseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	const baseUrl = remoteHost ? assetBaseUrl : assetBaseUrl ?? localBaseUrl;
	const loaded = artifactsLoaded ?? artifacts !== undefined;
	const value = useMemo(() => ({ sessionId, version, baseUrl, remoteHost, hostId, artifacts, artifactsLoaded: loaded, cloud }), [sessionId, version, baseUrl, remoteHost, hostId, artifacts, loaded, cloud]);
	return <ChatImageSourceContext.Provider value={value}>{children}</ChatImageSourceContext.Provider>;
}

export function ChatImageSessionScope({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
	const source = useContext(ChatImageSourceContext);
	const value = useMemo(() => (source && sessionId ? { ...source, sessionId, artifacts: undefined, artifactsLoaded: false, cloud: undefined } : source), [source, sessionId]);
	return value ? <ChatImageSourceContext.Provider value={value}>{children}</ChatImageSourceContext.Provider> : children;
}

/** Whether the open chat's session artifact list has been read, even if it holds nothing. */
export function useChatArtifactsLoaded(): boolean {
	return useContext(ChatImageSourceContext)?.artifactsLoaded ?? false;
}

/** Resolve an image source for chat, leaving it unchanged outside a session. */
export function useChatImageSrc(src: string | undefined): string | undefined {
	const source = useContext(ChatImageSourceContext);
	if (!source) return src;
	if (source.remoteHost && !source.baseUrl && src && !isAbsoluteMarkdownAssetSrc(src)) return undefined;
	return resolveMarkdownImageSrc(source.sessionId, "", src, source.version, source.baseUrl);
}

/** Resolve a literal workspace-relative image path without Markdown URL stripping (`#`, `?`, `%`). */
export function useChatWorkspaceFileImageSrc(workspacePath: string | undefined): string | undefined {
	const source = useContext(ChatImageSourceContext);
	if (!source || !workspacePath) return undefined;
	if (source.remoteHost && !source.baseUrl) return undefined;
	return buildWorkspaceBlobUrl(source.sessionId, workspacePath, source.version, source.baseUrl);
}

/** Whether this chat can inspect local outside-workspace files through the desktop bridge. */
export function useCanInspectLocalFile(): boolean {
	const source = useContext(ChatImageSourceContext);
	return Boolean(source && !source.remoteHost && !source.cloud && window.ao?.localFile);
}

/** Resolve a local desktop image outside the workspace through the main-process local-file bridge. */
export function useLocalFileImageSrc(path: string | undefined): { src: string | undefined; pending: boolean } {
	const source = useContext(ChatImageSourceContext);
	const sessionId = source?.sessionId;
	const key = sessionId && !source.remoteHost && !source.cloud && path && window.ao?.localFile ? `${sessionId}\0${path}` : undefined;
	const [resolved, setResolved] = useState<{ key: string; src: string | undefined }>();

	useEffect(() => {
		if (!key || !sessionId || !path) return;
		let cancelled = false;
		void aoBridge.localFile.inspect({ sessionId, path }).then(
			(result) => {
				if (!cancelled) {
					setResolved({ key, src: result.kind === "media" && result.mediaKind === "image" ? result.mediaUrl : undefined });
				}
			},
			() => {
				if (!cancelled) setResolved({ key, src: undefined });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [key, path, sessionId]);

	if (!key) return { src: undefined, pending: false };
	return resolved?.key === key ? { src: resolved.src, pending: false } : { src: undefined, pending: true };
}

/** Resolve a workspace-relative video source through the Range-capable preview file route. */
export function useChatWorkspaceVideoSrc(src: string | undefined): string | undefined {
	const source = useContext(ChatImageSourceContext);
	if (!source || !src || isAbsoluteMarkdownAssetSrc(src)) return undefined;
	if (source.remoteHost && !source.baseUrl) return undefined;
	const assetPath = resolveMarkdownAssetPath("", src);
	if (!assetPath) return undefined;
	return attachmentURL(source.baseUrl ?? "", source.sessionId, assetPath);
}

/** The session of the open chat, or undefined outside one. */
export function useChatSessionId(): string | undefined {
	return useContext(ChatImageSourceContext)?.sessionId;
}

/** The open chat's session and the artifact files it lists, or undefined outside one. */
export function useChatArtifactFiles(): { sessionId: string; artifacts?: SessionArtifact[]; cloud?: WorkspaceSession["cloud"] } | undefined {
	const source = useContext(ChatImageSourceContext);
	return useMemo(
		() => (source ? { sessionId: source.sessionId, artifacts: source.artifacts, cloud: source.cloud } : undefined),
		[source],
	);
}

/** Whether the open chat runs on a remote host, whose session files the local daemon cannot serve. */
export function useChatRemoteHost(): boolean {
	return useContext(ChatImageSourceContext)?.remoteHost ?? false;
}

/** The open chat's remote host and session, with the host's proxy base while it is connected; undefined in a local chat. */
export function useChatRemoteSession(): { hostId?: string; sessionId: string; baseUrl?: string } | undefined {
	const source = useContext(ChatImageSourceContext);
	return source?.remoteHost ? { hostId: source.hostId, sessionId: source.sessionId, baseUrl: source.baseUrl } : undefined;
}

/**
 * The listed artifact a chat card names. A card keeps the path the page had
 * when the agent reported it; a page renamed since is found by that earlier
 * path, so an old card still shows it.
 */
function findChatArtifact(artifacts: readonly SessionArtifact[] | undefined, path: string): SessionArtifact | undefined {
	return artifacts?.find((candidate) => candidate.path === path)
		?? artifacts?.find((candidate) => candidate.previousPaths?.includes(path));
}

/**
 * Where the session lists one of its artifact files now, with the chat's
 * session and remote host; undefined when it does not list it, so nothing
 * offers to open a file the session cannot show.
 */
export function useChatArtifactLinks(path: string | undefined): { sessionId: string; hostId?: string; path: string } | undefined {
	const source = useContext(ChatImageSourceContext);
	const artifact = path === undefined ? undefined : findChatArtifact(source?.artifacts, path);
	if (!source || !artifact) return undefined;
	return { sessionId: source.sessionId, hostId: source.hostId, path: artifact.path };
}

/** A Cloud chat's workspace images, read again when its workspace changes (invalidateCloudFileReferences). */
export const cloudWorkspaceImageQueryKey = (baseUrl: string, orgId: string | undefined, sessionId: string | undefined, path?: string) =>
	path === undefined ? ["cloud-workspace-image", baseUrl, orgId, sessionId] : ["cloud-workspace-image", baseUrl, orgId, sessionId, path];

/** The raster types the worker returns as an image's bytes. */
const CLOUD_RASTER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);

/**
 * A Cloud session's workspace image, read through the control plane: its
 * worker returns an image whole, base64 with its media type.
 */
export function useCloudWorkspaceImageSrc(path: string): string | undefined {
	const source = useChatArtifactFiles();
	const orgId = source?.cloud?.orgId;
	const { client, ready, baseUrl } = useCloudCp(Boolean(orgId));
	const image = useQuery({
		queryKey: cloudWorkspaceImageQueryKey(baseUrl, orgId, source?.sessionId, path),
		enabled: Boolean(orgId && source && ready),
		staleTime: 60_000,
		retry: false,
		queryFn: async () => {
			const revision = await client.getWorkspaceReviewRevision(orgId!, source!.sessionId, { path, scope: "combined", side: "after" });
			// Partial bytes are a broken image, so a truncated read shows none.
			return revision.exists && !revision.truncated && revision.encoding === "base64" && revision.mediaType && CLOUD_RASTER_IMAGE_TYPES.has(revision.mediaType)
				? `data:${revision.mediaType};base64,${revision.content}`
				: null;
		},
	});
	return image.data ?? undefined;
}

/**
 * The workspace path a Cloud chat's image names, or undefined: outside a Cloud
 * chat, or for a source that is not relative to its workspace.
 */
export function useCloudChatImagePath(src: string | undefined): string | undefined {
	const source = useContext(ChatImageSourceContext);
	if (!source?.cloud || !src || isAbsoluteMarkdownAssetSrc(src) || src.startsWith("data:")) return undefined;
	return resolveMarkdownAssetPath("", src) || undefined;
}

/** The chat's listed artifact a card names, as the row a drag onto a chat attaches; undefined when not listed. */
export function useChatArtifactRow(path: string | undefined): ArtifactRow | undefined {
	const source = useContext(ChatImageSourceContext);
	return useMemo(() => {
		const artifact = path === undefined ? undefined : findChatArtifact(source?.artifacts, path);
		if (!source || !artifact) return undefined;
		return { ...artifact, sessionId: source.sessionId, sessionTitle: "", cloud: source.cloud, hostId: source.hostId };
	}, [source, path]);
}
