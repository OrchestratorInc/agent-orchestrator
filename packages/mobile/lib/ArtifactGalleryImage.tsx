import { Image, type ImageRef } from "expo-image";
import { type ComponentProps, type ReactNode, useCallback, useEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import { Image as PreviewImage, Platform, StyleSheet, View } from "react-native";
import { accessLost, clearAccess, galleryImage, galleryImageLoaded, galleryImageState, watchGalleryImage, whenGalleryImageRelisted } from "./artifactFrames";
import { artifactTitle, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { sourceKey, useVerifiedFor } from "./heldBackend";
import { MAX_DECODED_IMAGE_BYTES } from "./imageDecode";
import { LoadingState } from "./LoadingState";
import { useTheme } from "./ThemeProvider";

export type GalleryPriority = "high" | "low" | "cached";
const MAX_CACHED_IMAGE_BYTES = 25 << 20;
const ORIGINAL_ONLY_BYTES = 64 << 10;

export function canPrepareImage(file: SessionArtifact) {
	return file.size > 0 && (file.imagePreview?.thumbnail || file.size <= MAX_CACHED_IMAGE_BYTES);
}

export function galleryPriority(file: SessionArtifact, distance: number, lookahead: number): GalleryPriority {
	if (file.imagePreview?.dataUri) return "cached";
	if (!distance) return "high";
	if (distance <= lookahead && canPrepareImage(file)) return "low";
	return "cached";
}

type Props = {
	backend: ArtifactsBackend;
	sessionId: string;
	artifact: SessionArtifact;
	priority: GalleryPriority;
	retries?: number;
	page?: boolean;
	active?: boolean;
	underlay?: boolean;
	strip?: boolean;
	preparing?: boolean;
	zoomed?: boolean;
	fallback?: ReactNode;
	onLoad?: () => void;
	onFailed?: () => void;
};

type PageSize = { id: string; width: number; height: number };

export function galleryThumbnail(backend: ArtifactsBackend, sessionId: string, file: SessionArtifact) {
	const pendingGrid = file.imagePreviewPending && file.size > ORIGINAL_ONLY_BYTES;
	if (backend.cloud && file.sha256 && (file.imagePreview?.thumbnail || pendingGrid)) {
		return backend.thumbnailSource?.(sessionId, file.path, file.sha256);
	}
}

export function ArtifactGalleryImage({ backend, sessionId, artifact, priority, retries = 0, page, active, underlay, strip, preparing, zoomed, fallback, onLoad, onFailed }: Props) {
	const { path, updatedAt, size, sha256 } = artifact;
	const theme = useTheme();
	const hint = backend.cloud ? artifact.imagePreview : undefined;
	const grid = galleryThumbnail(backend, sessionId, artifact);
	const thumbnail = !page && grid ? sha256 : undefined;
	const cacheable = (!page && !!grid) || (size > 0 && size <= MAX_CACHED_IMAGE_BYTES);
	const cachedOnly = priority === "cached";
	const wanted = (!page && grid) || backend.imageSource(sessionId, path, updatedAt);
	const request = sourceKey(wanted);
	const [error, setError] = useState<{ request: string; exhausted?: boolean }>();
	const [retry, setRetry] = useState<string>();
	const [displayed, setDisplayed] = useState<string>();
	const [pageSize, setPageSize] = useState<PageSize>();
	const [view] = useState(() => Symbol());
	const [relist, reacquire] = useReducer((value: number) => value + 1, 0);
	const { image, attempt } = useMemo(() => {
		const image = request && (cacheable || !cachedOnly) ? galleryImage(backend, sessionId, artifact, request, false) : undefined;
		return { image, attempt: image && JSON.stringify([image.id, retries, relist]) };
	}, [artifact, backend, cacheable, cachedOnly, request, retries, sessionId, relist]);
	const retried = retry === attempt;
	const loading = attempt && (retried ? attempt + "-retry" : attempt);
	const failed = !!loading && error?.request === loading;
	const passive = cachedOnly && !(canPrepareImage(artifact) && image?.views.keys().next().value === view);
	const watch = useCallback((notify: () => void) => {
		if (!image) return () => {};
		return watchGalleryImage(image, view, notify, passive || failed);
	}, [failed, image, view, passive]);
	const state = useSyncExternalStore(watch, () => galleryImageState(image, view));
	const unavailable = state === "unavailable";
	const ready = state === "ready" || state === "ready-preview" || state === "loaded";
	const picture = useVerifiedFor(backend, ready && !failed ? loading : null) ? wanted : undefined;
	useEffect(() => {
		if (preparing && state === "loaded") onLoad?.();
	}, [preparing, state, onLoad]);
	useEffect(() => {
		if (unavailable) {
			if (galleryImageState(image, view) !== "unavailable") return;
			onFailed?.();
			return image && whenGalleryImageRelisted(image, reacquire);
		}
		if (!failed || !image || cachedOnly) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function recover() {
			let cause: unknown;
			try {
				if (backend.imageStatus) cause = { status: await backend.imageStatus(path, signal, thumbnail) };
				else await backend.size?.(sessionId, path, signal);
			} catch (error) { cause = error; }
			if (signal.aborted || image?.revoked) return;
			const lost = (cause as { status?: number } | undefined)?.status === 412 ? "file" : accessLost(cause);
			if (lost) {
				onFailed?.();
				clearAccess(backend, sessionId, lost === "file" ? path : undefined);
				if (lost === "session") backend.renew?.();
			} else if (!retried && priority === "high") {
				timer = setTimeout(() => setRetry(attempt), 400);
			} else {
				if (page && loading) setError({ request: loading, exhausted: true });
				onFailed?.();
			}
		}
		void recover();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [attempt, backend, cachedOnly, failed, image, loading, onFailed, page, path, priority, retried, sessionId, thumbnail, unavailable, view]);
	const dataUri = hint?.dataUri ?? image?.dataUri;
	const progressive = !!(page && hint && (dataUri || grid));
	const loadingPage = page && !dataUri && state !== "loaded" ? <LoadingState label="Loading artifact" style={StyleSheet.absoluteFill} /> : null;
	if (!image || unavailable || (failed && error.exhausted) || (preparing && state === "loaded")) return fallback ?? null;
	if (!picture && !progressive && (preparing || !dataUri)) return page ? loadingPage : fallback ?? null;
	const dimensions = page && pageSize?.id === image.id ? pageSize : undefined;
	const ratio = dimensions ? dimensions.width / dimensions.height : image.ratio ?? (hint ? hint.width / hint.height : undefined);
	const cachePolicy = Platform.OS === "ios" && (page || !grid) ? "disk" : "memory-disk";
	const inline = !preparing && dataUri && !(page && grid) ? dataUri : undefined;
	const preview = !page && !underlay && ratio && ratio < (inline ? (strip ? 1 : 4 / 3) : 0.8)
		? { position: "absolute" as const, top: 0, width: "100%" as const, aspectRatio: Math.max(ratio, 0.125) }
		: StyleSheet.absoluteFill;
	const miniature = inline && displayed !== image.id ? (
		<PreviewImage key={"preview-" + image.id} accessible={false} accessibilityIgnoresInvertColors
			source={{ uri: inline }} fadeDuration={0} resizeMode={page || underlay ? "contain" : "cover"} style={preview} />
	) : null;
	const pageStyle = { width: "100%" as const, aspectRatio: ratio ?? 1 };
	const content = picture ? (
		<GalleryPicture
			key={image.id}
			zoom={zoomed && cacheable ? dimensions : undefined}
			accessibilityIgnoresInvertColors
			accessibilityLabel={page ? artifactTitle(artifact.name) : undefined}
			source={{ ...picture, cacheKey: image.id }}
			contentFit={page || underlay ? "contain" : "cover"}
			contentPosition={page || underlay ? "center" : "top"}
			cachePolicy={cacheable ? cachePolicy : "none"}
			priority={priority === "low" ? "low" : "high"}
			autoplay={!!page}
			enforceEarlyResizing
			recyclingKey={image.id}
			onDisplay={inline || progressive ? () => setDisplayed(image.id) : undefined}
			onLoad={({ source }) => {
				if (image.revoked || !image.views.has(view)) return;
				if (page && (!zoomed || !dimensions) && source.width > (dimensions?.width ?? 0) && source.height > 0) {
					setPageSize({ id: image.id, width: source.width, height: source.height });
				}
				galleryImageLoaded(image, source.width, source.height);
				if (!preparing) onLoad?.();
			}}
			onError={() => {
				if (loading && !image.revoked && image.views.has(view)) setError({ request: loading });
			}}
			style={page && !progressive ? pageStyle : preview}
		/>
	) : null;
	if (progressive) return (
		<View style={pageStyle}>
			{loadingPage}
			{grid && displayed !== image.id ? (
				<ArtifactGalleryImage backend={backend} sessionId={sessionId} artifact={artifact}
					priority={active === false ? "cached" : "high"} retries={retries} underlay />
			) : miniature}
			{content}
		</View>
	);
	return <>{loadingPage}{!page && ratio ? <View style={[preview, { backgroundColor: theme.bgSurface }]} /> : null}{miniature}{content}</>;
}

function GalleryPicture({ priority, zoom, ...props }: ComponentProps<typeof Image> & { zoom?: PageSize }) {
	const [initialPriority] = useState(priority);
	const [detail, setDetail] = useState<ImageRef>();
	useEffect(() => {
		if (!zoom) return;
		const { id, width, height } = zoom;
		const factor = Math.sqrt(MAX_DECODED_IMAGE_BYTES / (width * height * 4));
		const maxWidth = Math.min(4096, Math.floor(width * factor));
		const maxHeight = Math.min(4096, Math.floor(height * factor));
		if (maxWidth <= width || maxHeight <= height) return;
		let active = true;
		let loaded: ImageRef | undefined;
		async function load() {
			const file = await Image.getCachePathAsync(id);
			if (!active || !file) return;
			const result = await Image.loadAsync({ uri: `file://${file}`, cacheKey: id }, { maxWidth, maxHeight });
			if (!active || result.width * result.scale <= width) {
				result.release();
				return;
			}
			loaded = result;
			setDetail(result);
		}
		void load().catch(() => {});
		return () => {
			active = false;
			if (loaded) {
				setDetail(undefined);
				void Promise.resolve().then(() => loaded?.release());
			}
		};
	}, [zoom]);
	return <Image {...props} priority={initialPriority} source={zoom && detail ? detail : props.source} />;
}
