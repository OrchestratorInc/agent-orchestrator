import { Image } from "expo-image";
import { type ComponentProps, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { StyleSheet } from "react-native";
import { accessLost, clearAccess, galleryImage, galleryImageLoaded, galleryImageState, watchGalleryImage } from "./artifactFrames";
import { artifactTitle, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { sourceKey, useVerifiedFor } from "./heldBackend";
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
	onFailed?: () => void;
};

export function ArtifactGalleryImage({ backend, sessionId, artifact, priority, retries = 0, page, onFailed }: Props) {
	const { path, updatedAt, size } = artifact;
	const theme = useTheme();
	const cacheable = size > 0 && size <= MAX_CACHED_IMAGE_BYTES;
	const cachedOnly = priority === "cached";
	const wanted = backend.imageSource(sessionId, path, updatedAt);
	const request = sourceKey(wanted);
	const [error, setError] = useState<string>();
	const [retry, setRetry] = useState<string>();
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
	const ratio = image.ratio;
	const preview = ratio && ratio < 0.8
		? { position: "absolute" as const, top: 0, width: "100%" as const, aspectRatio: Math.max(ratio, 0.125) }
		: StyleSheet.absoluteFill;
	const content = (
		<GalleryPicture
			key={image.id}
			accessibilityIgnoresInvertColors
			accessibilityLabel={page ? artifactTitle(artifact.name) : undefined}
			source={{ ...picture, cacheKey: image.id }}
			contentFit={page ? "contain" : "cover"}
			contentPosition={page ? "center" : "top"}
			cachePolicy={cacheable ? "memory-disk" : "none"}
			priority={priority === "high" ? "high" : "low"}
			autoplay={!!page}
			enforceEarlyResizing
			recyclingKey={image.id}
			onLoad={({ source }) => {
				if (image.revoked || !image.views.has(view)) return;
				galleryImageLoaded(image, source.width, source.height);
			}}
			onError={() => {
				if (!image.revoked && image.views.has(view)) setError(loading);
			}}
			style={page ? { width: "100%", aspectRatio: ratio ?? 1 } : [preview, !!ratio && { backgroundColor: theme.bgSurface }]}
		/>
	);
	return <>{loadingPage}{content}</>;
}

function GalleryPicture({ priority, ...props }: ComponentProps<typeof Image>) {
	const [initialPriority] = useState(priority);
	return <Image {...props} priority={initialPriority} />;
}
