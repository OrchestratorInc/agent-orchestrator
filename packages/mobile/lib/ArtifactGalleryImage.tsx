import { Image, type ImageRef } from "expo-image";
import { type ComponentProps, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { accessLost, clearAccess, galleryImage, galleryImageLoaded, galleryImageState, watchGalleryImage } from "./artifactFrames";
import { artifactTitle, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { sourceKey, useVerifiedFor } from "./heldBackend";
import { MAX_DECODED_IMAGE_BYTES } from "./imageDecode";
import { LoadingState } from "./LoadingState";
import { useTheme } from "./ThemeProvider";

export type GalleryPriority = "high" | "low" | "cached";
const MAX_CACHED_IMAGE_BYTES = 25 << 20;

export function galleryPriority(file: SessionArtifact, distance: number, lookahead: number): GalleryPriority {
	if (!distance) return "high";
	if (distance <= lookahead && file.size > 0 && file.size <= 512 << 10) return "low";
	return "cached";
}

type Props = {
	backend: ArtifactsBackend;
	sessionId: string;
	artifact: SessionArtifact;
	priority: GalleryPriority;
	retries?: number;
	page?: boolean;
	zoomed?: boolean;
	onLoad?: () => void;
	onFailed?: () => void;
};

type PageSize = { id: string; width: number; height: number };

export function ArtifactGalleryImage({ backend, sessionId, artifact, priority, retries = 0, page, zoomed, onLoad, onFailed }: Props) {
	const { path, updatedAt, size } = artifact;
	const theme = useTheme();
	const cacheable = size > 0 && size <= MAX_CACHED_IMAGE_BYTES;
	const cachedOnly = priority === "cached";
	const wanted = backend.imageSource(sessionId, path, updatedAt);
	const request = sourceKey(wanted);
	const [error, setError] = useState<string>();
	const [retry, setRetry] = useState<string>();
	const [pageSize, setPageSize] = useState<PageSize>();
	const [view] = useState(() => Symbol());
	const { image, attempt } = useMemo(() => {
		const image = request && (cacheable || !cachedOnly) ? galleryImage(backend, sessionId, artifact, request, cachedOnly) : undefined;
		return { image, attempt: image && JSON.stringify([image.id, retries]) };
	}, [artifact, backend, cacheable, cachedOnly, request, retries, sessionId]);
	const retried = retry === attempt;
	const loading = attempt && (retried ? attempt + "-retry" : attempt);
	const failed = !!loading && error === loading;
	const watch = useCallback((notify: () => void) => {
		if (!image || failed) return () => {};
		return watchGalleryImage(image, view, notify);
	}, [failed, image, view]);
	const state = useSyncExternalStore(watch, () => galleryImageState(image, view));
	const ready = state === "ready" || state === "loaded";
	const picture = useVerifiedFor(backend, ready && !failed ? loading : null) ? wanted : undefined;
	useEffect(() => {
		if (state === "unavailable") {
			if (galleryImageState(image, view) === "unavailable") onFailed?.();
			return;
		}
		if (!failed || !image || cachedOnly) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function recover() {
			let cause: unknown;
			try {
				if (backend.imageStatus) cause = { status: await backend.imageStatus(path, signal) };
				else await backend.size?.(sessionId, path, signal);
			} catch (error) { cause = error; }
			if (signal.aborted || image?.revoked) return;
			const lost = accessLost(cause);
			if (lost) {
				onFailed?.();
				clearAccess(backend, sessionId, lost === "file" ? path : undefined);
				if (lost === "session") backend.renew?.();
			} else if (!retried && priority === "high") {
				timer = setTimeout(() => setRetry(attempt), 400);
			} else {
				onFailed?.();
			}
		}
		void recover();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [attempt, backend, cachedOnly, failed, image, onFailed, path, priority, retried, sessionId, state, view]);
	const loadingPage = page && state !== "loaded" ? <LoadingState label="Loading artifact" style={StyleSheet.absoluteFill} /> : null;
	if (!picture || !image) return loadingPage;
	const dimensions = page && pageSize?.id === image.id ? pageSize : undefined;
	const ratio = dimensions ? dimensions.width / dimensions.height : image.ratio;
	const cachePolicy = Platform.OS === "ios" ? "disk" : "memory-disk";
	const preview = ratio && ratio < 0.8
		? { position: "absolute" as const, top: 0, width: "100%" as const, aspectRatio: Math.max(ratio, 0.125) }
		: StyleSheet.absoluteFill;
	const content = (
		<GalleryPicture
			key={image.id}
			zoom={zoomed && cacheable ? dimensions : undefined}
			accessibilityIgnoresInvertColors
			accessibilityLabel={page ? artifactTitle(artifact.name) : undefined}
			source={{ ...picture, cacheKey: image.id }}
			contentFit={page ? "contain" : "cover"}
			contentPosition={page ? "center" : "top"}
			cachePolicy={cacheable ? cachePolicy : "none"}
			priority={priority === "high" ? "high" : "low"}
			autoplay={!!page}
			enforceEarlyResizing
			recyclingKey={image.id}
			onLoad={({ source }) => {
				if (image.revoked || !image.views.has(view)) return;
				if (page && (!zoomed || !dimensions) && source.width > (dimensions?.width ?? 0) && source.height > 0) {
					setPageSize({ id: image.id, width: source.width, height: source.height });
				}
				galleryImageLoaded(image, source.width, source.height);
				onLoad?.();
			}}
			onError={() => {
				if (!image.revoked && image.views.has(view)) setError(loading);
			}}
			style={page ? { width: "100%", aspectRatio: ratio ?? 1 } : preview}
		/>
	);
	return <>{loadingPage}{!page && ratio ? <View style={[preview, { backgroundColor: theme.bgSurface }]} /> : null}{content}</>;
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
