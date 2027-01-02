import type { QueryClient } from "@tanstack/react-query";
import {
	type ArtifactSnapshotJob,
	type ArtifactSnapshotSize,
	artifactSnapshotUrl,
	isAccountBoundSnapshot,
} from "../../shared/artifact-snapshot";
import { cloudArtifactFileUrl, heldCloudArtifactRoot } from "../hooks/useCloudArtifacts";
import { moreArtifactsOn } from "./more-artifacts";
import { CLOUD_TEXT_ARTIFACT, sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { sessionDeliverables, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { artifactContentUrl } from "./artifact-content-url";
import { artifactView, type ArtifactView } from "./artifact-view";
import type { ArtifactRow } from "./artifacts";
import { isDelimitedTextPath } from "./delimited-text";
import { downscaledImage, requestDownscaledImage } from "./downscaled-image";
import { fileMediaKind } from "./file-media";
import { LOCAL_HOST } from "./hosts";
import { isMermaidPath, isRasterImagePath, isSvgPath } from "./image-files";
import { isMarkdownPreviewPath } from "./markdown-frontmatter";

const ARTIFACT_PREVIEW_HOST_LABEL = "ao-preview-artifact";
const PREWARM_ARTIFACT_LIMIT = 4;
const MAX_BREAKS = 2;
const MAX_LOADED_SNAPSHOTS = 120;
const PLAIN_TEXT = /\.(?:txt|json|jsonl|yaml|yml|toml|ini|conf|log|xml|css|js|jsx|ts|tsx|sql|sh|py|go|rs|diff|patch)$/i;

/**
 * True for a URL on the daemon's session-artifact preview origin
 * (`ao-preview-artifact.<id>.localhost`). Artifact files are static output the
 * daemon serves the same way whether or not the session is still running.
 */
export function isArtifactPreviewUrl(url: string | undefined): boolean {
	if (!url) return false;
	try {
		return new URL(url).hostname.startsWith(`${ARTIFACT_PREVIEW_HOST_LABEL}.`);
	} catch {
		return false;
	}
}

/** Local artifact output remains available after its session is terminated. */
export function sessionPreviewUnavailable(session: WorkspaceSession | undefined, hostId = session?.hostId): boolean {
	return Boolean(session && !sessionIsActive(session) && !(isArtifactPreviewUrl(session.previewUrl) && !hostId));
}

export function isArtifactPlainTextPath(path: string): boolean {
	return PLAIN_TEXT.test(path);
}

export function isArtifactTextPreview(path: string, kind: string): boolean {
	return kind === "markdown" || isMarkdownPreviewPath(path) || PLAIN_TEXT.test(path) || isDelimitedTextPath(path) || isMermaidPath(path);
}

/** Files a hover card shows as their cached snapshot: drawing one again costs a page, a parse or a stream. */
export function isSnapshotPreview({ kind, path }: Pick<ArtifactRow, "kind" | "path">): boolean {
	const media = fileMediaKind(path);
	return kind === "html" || media === "pdf" || media === "video";
}

/** Whether a file has a picture at all, by its type alone, so its card has the same shape wherever the file is. */
export function hasArtifactPicture(row: Pick<ArtifactRow, "kind" | "path">): boolean {
	return isSnapshotPreview(row) || isRasterImagePath(row.path) || isSvgPath(row.path) || isArtifactTextPreview(row.path, row.kind);
}

export function keyedSignal() {
	const listeners = new Map<string, Set<() => void>>();
	return {
		subscribe(key: string, listener: () => void) {
			let set = listeners.get(key);
			if (!set) listeners.set(key, (set = new Set()));
			set.add(listener);
			return () => {
				set.delete(listener);
				if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
			};
		},
		notify(key: string) {
			listeners.get(key)?.forEach((listener) => listener());
		},
	};
}

const statuses = new Map<string, "missing" | "ready">();
const statusSignal = keyedSignal();
const breaks = new Map<string, number>();
const loadedSnapshots = new Map<string, HTMLImageElement>();
const warmingSnapshots = new Map<string, HTMLImageElement>();
let speculativeDownscaleController: AbortController | undefined;
let activeDownscaleController: AbortController | undefined;

const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | undefined;

export function subscribeToSnapshotTheme(onChange: () => void) {
	themeListeners.add(onChange);
	themeObserver ??= new MutationObserver(() => themeListeners.forEach((listener) => listener()));
	if (themeListeners.size === 1) themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-style-theme"] });
	return () => {
		themeListeners.delete(onChange);
		if (themeListeners.size === 0) themeObserver?.disconnect();
	};
}

export function snapshotThemeKey(): string {
	if (typeof document === "undefined") return "dark|";
	return `${document.documentElement.dataset.theme === "light" ? "light" : "dark"}|${document.documentElement.dataset.styleTheme ?? ""}`;
}

export function artifactSnapshotJob(row: ArtifactRow, appearance: string, size: ArtifactSnapshotSize | undefined, view?: ArtifactView): ArtifactSnapshotJob {
	const [theme, styleTheme] = appearance.split("|") as ["light" | "dark", string];
	return {
		sessionId: row.sessionId,
		path: row.path,
		name: row.name,
		kind: row.kind,
		updatedAt: row.updatedAt,
		inlineUrl: row.inlineUrl,
		rawUrl: row.rawUrl,
		previewUrl: row.previewUrl,
		sessionTitle: row.sessionTitle,
		cloud: row.cloud ? { orgId: row.cloud.orgId } : undefined,
		hostId: row.hostId,
		theme,
		styleTheme,
		size,
		view,
	};
}

export function getSnapshotStatus(url: string): "missing" | "ready" | undefined {
	return statuses.get(url);
}

export function subscribeSnapshotStatus(url: string, listener: () => void): () => void {
	return statusSignal.subscribe(url, listener);
}

export function keepLoadedSnapshot(src: string, image?: HTMLImageElement) {
	if (typeof Image === "undefined") return;
	const retained = loadedSnapshots.get(src) ?? image ?? (() => {
		const copy = new Image();
		copy.src = src;
		return copy;
	})();
	loadedSnapshots.delete(src);
	loadedSnapshots.set(src, retained);
	while (loadedSnapshots.size > MAX_LOADED_SNAPSHOTS) {
		const oldest = loadedSnapshots.keys().next().value as string;
		loadedSnapshots.delete(oldest);
	}
}

function dropWarmingSnapshot(src: string) {
	const image = warmingSnapshots.get(src);
	if (!image) return;
	image.onload = null;
	image.onerror = null;
	warmingSnapshots.delete(src);
}

function dropLoadedSnapshot(url: string) {
	loadedSnapshots.delete(url);
	loadedSnapshots.delete(`${url}&r=1`);
	dropWarmingSnapshot(url);
	dropWarmingSnapshot(`${url}&r=1`);
}

function setStatus(url: string, status: "missing" | "ready") {
	if (statuses.get(url) === status) return;
	statuses.set(url, status);
	statusSignal.notify(url);
}

const gaveUp = (url: string) => (breaks.get(url) ?? 0) >= MAX_BREAKS;

export function markSnapshotMissing(url: string) {
	dropLoadedSnapshot(url);
	if (statuses.get(url) === "ready") breaks.set(url, (breaks.get(url) ?? 0) + 1);
	setStatus(url, "missing");
}

export async function markSnapshotRendered(url: string, accountBound = false) {
	if (gaveUp(url) || statuses.get(url) === "ready") return;
	const src = `${url}&r=1`;
	try {
		const image = new Image();
		image.src = src;
		await image.decode();
		if (!accountBound) keepLoadedSnapshot(src, image);
	} catch {
		// The cards' own <img>s report a load that fails.
	}
	if (!gaveUp(url)) setStatus(url, "ready");
}

export function warmArtifactSnapshot(row: ArtifactRow, size?: ArtifactSnapshotSize, view?: ArtifactView): void {
	if (typeof Image === "undefined" || row.cloud || (row.hostId && row.hostId !== LOCAL_HOST)) return;
	const job = artifactSnapshotJob(row, snapshotThemeKey(), size, view);
	if (isAccountBoundSnapshot(job)) return;
	const url = artifactSnapshotUrl(job);
	if (statuses.get(url) === "missing") return;
	const src = statuses.get(url) === "ready" ? `${url}&r=1` : url;
	if (loadedSnapshots.has(src)) {
		keepLoadedSnapshot(src);
		return;
	}
	if (warmingSnapshots.has(src)) return;
	const image = new Image();
	warmingSnapshots.set(src, image);
	while (warmingSnapshots.size > MAX_LOADED_SNAPSHOTS) {
		const oldest = warmingSnapshots.keys().next().value as string;
		dropWarmingSnapshot(oldest);
	}
	image.onload = () => {
		if (warmingSnapshots.get(src) === image) dropWarmingSnapshot(src);
		keepLoadedSnapshot(src, image);
		void image.decode?.().catch(() => undefined);
	};
	image.onerror = () => {
		if (warmingSnapshots.get(src) === image) dropWarmingSnapshot(src);
		markSnapshotMissing(url);
	};
	image.src = src;
}

function shownArtifactView(row: ArtifactRow, queryClient: QueryClient): ArtifactView | undefined {
	const view = artifactView(row);
	return view && moreArtifactsOn(queryClient) ? view : undefined;
}

/** Reads what a file's hover card draws, into the caches the card reads. A Cloud file is read only through access already held. */
export function warmArtifactHoverPreview(row: ArtifactRow, queryClient: QueryClient): void {
	if (isSnapshotPreview(row)) {
		warmArtifactSnapshot(row, "16:10", shownArtifactView(row, queryClient));
		return;
	}
	const root = row.cloud ? heldCloudArtifactRoot(queryClient, row.cloud.orgId, row.sessionId) : undefined;
	const rawUrl = row.cloud ? root && cloudArtifactFileUrl(root, row.path, row.updatedAt) : row.rawUrl;
	const contentUrl = artifactContentUrl(row.sessionId, row.path, rawUrl);
	if (!contentUrl) return;
	if (isRasterImagePath(row.path)) {
		if (!row.cloud) void requestDownscaledImage(contentUrl, row.updatedAt);
		return;
	}
	if (!isArtifactTextPreview(row.path, row.kind) || (row.cloud && !CLOUD_TEXT_ARTIFACT.test(row.path))) return;
	const fileOptions = sessionArtifactFileQueryOptions(row.sessionId, row.path, rawUrl, undefined, Boolean(row.cloud));
	void queryClient.prefetchQuery({
		...fileOptions,
		queryKey: [...fileOptions.queryKey, row.updatedAt],
		staleTime: Infinity,
		gcTime: 10 * 60_000,
	});
}

export function warmSessionArtifactPreviews(
	session: WorkspaceSession | undefined,
	queryClient: QueryClient,
	hostId = session?.hostId,
	options?: { speculative?: boolean },
): void {
	if (!session || session.cloud || (hostId && hostId !== LOCAL_HOST)) return;
	speculativeDownscaleController?.abort();
	speculativeDownscaleController = undefined;
	if (!options?.speculative) {
		activeDownscaleController?.abort();
		activeDownscaleController = undefined;
	}
	const deliverables = sessionDeliverables(session);
	const items = (deliverables.length > 0 ? deliverables : (session.artifactFiles ?? [])).slice(0, PREWARM_ARTIFACT_LIMIT);
	if (items.length === 0) return;
	let downscaleSignal: AbortSignal | undefined;
	if (items.some((artifact) => artifact.kind !== "html" && isRasterImagePath(artifact.path))) {
		const controller = new AbortController();
		if (options?.speculative) speculativeDownscaleController = controller;
		else activeDownscaleController = controller;
		downscaleSignal = controller.signal;
	}
	for (const artifact of items) {
		const row: ArtifactRow = {
			...artifact,
			sessionId: session.id,
			sessionTitle: session.title ?? "",
			...(hostId ? { hostId } : {}),
		};
		if (artifact.kind === "html") {
			const view = shownArtifactView(row, queryClient);
			warmArtifactSnapshot(row, "16:10", view);
			warmArtifactSnapshot(row, "5:4", view);
			continue;
		}
		warmArtifactSnapshot(row, "16:10", shownArtifactView(row, queryClient));
		const contentUrl = artifactContentUrl(session.id, artifact.path, artifact.rawUrl);
		if (!contentUrl) continue;
		if (isRasterImagePath(artifact.path)) {
			if (!downscaledImage(contentUrl, artifact.updatedAt)) {
				void requestDownscaledImage(contentUrl, artifact.updatedAt, downscaleSignal, { priority: "low" });
			}
			continue;
		}
		if (isArtifactTextPreview(artifact.path, artifact.kind)) {
			const fileOptions = sessionArtifactFileQueryOptions(session.id, artifact.path, artifact.rawUrl);
			void queryClient.prefetchQuery({
				...fileOptions,
				queryKey: [...fileOptions.queryKey, artifact.updatedAt],
				staleTime: Infinity,
				gcTime: 10 * 60_000,
			});
		}
	}
}
