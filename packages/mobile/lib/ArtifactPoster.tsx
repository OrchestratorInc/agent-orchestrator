import { requireNativeView, requireOptionalNativeModule } from "expo";
import { Image } from "expo-image";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";
import { AppState, Platform, StyleSheet, Text, useWindowDimensions, View, type StyleProp, type ViewStyle } from "react-native";
import { fallbackImageKey, frameKey, lastFrameKey, prepareFramePage, readFrame, refreshFrame, retryFrame, subscribeFrames, trimFrames, type Attempt, type PosterFrame } from "./artifactFrames";
import { forgetOnCloudAccountChange } from "./cloud/accountCaches";
import { previewDecodesAtViewSize } from "./imageDecode";
import { ArtifactThumbnail, hasContentThumbnail } from "./ArtifactThumbnail";
import { ArtifactGalleryImage, type GalleryPriority } from "./ArtifactGalleryImage";
import { artifactExtensionLabel, artifactViewKind, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { artifactVisual } from "./artifactVisual";
import { sourceKey, useVerifiedFor, useVerifiedOnMount } from "./heldBackend";
import { Feather } from "./icons";
import type { Theme } from "./theme";
import { useThemeState, useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, space, type } from "./tokens";

type Capture = { capture(page: boolean): Promise<PosterFrame | null> };
const native = requireOptionalNativeModule<{ addListener(name: string, callback: () => void): unknown }>("AOArtifactFrame");
const Frame = native ? requireNativeView<{
	ref: Ref<Capture>;
	poster: number | null;
	style: ViewStyle;
	children: ReactNode;
}>("AOArtifactFrame") : null;

if (native) {
	const clear = () => trimFrames();
	if (Platform.OS === "android") native.addListener("pressure", clear);
	else AppState.addEventListener("memoryWarning", clear);
} else {
	forgetOnCloudAccountChange(() => { void Image.clearMemoryCache().catch(() => {}); });
}

type Props = {
	artifact: SessionArtifact;
	backend: ArtifactsBackend | null;
	sessionId: string;
	/** On screen: the preview of its contents may load. */
	visible: boolean;
	gallery?: GalleryPriority;
	onPhotoLoad?(): void;
	/** A listed file's modified time, for the images a markdown card shows. */
	versionOf(path: string): string | undefined;
	/** Bumped to let a preview that failed try again (a pull to refresh). */
	retries?: number;
	iconSize?: number;
	style?: StyleProp<ViewStyle>;
};

export function ArtifactPoster(props: Props) {
	const { backend, sessionId, artifact, iconSize = 28, style } = props;
	const { theme: t, scheme, style: themeStyle } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const { width, height, scale, fontScale } = useWindowDimensions();
	const gallery = props.gallery && artifactViewKind(artifact) === "image" ? props.gallery : undefined;
	const appearance = !gallery && backend ? JSON.stringify([scheme, themeStyle, width, height, scale, fontScale, StyleSheet.flatten(style)]) : undefined;
	const key = appearance && backend ? frameKey(backend, sessionId, artifact, appearance) : null;
	const [versions, setVersions] = useState<{ current: typeof key; previous?: string }>({ current: key });
	if (versions.current !== key || (!props.visible && versions.previous)) {
		setVersions({ current: key, previous: props.visible ? lastFrameKey(versions.current, versions.previous) : undefined });
	}
	const visual = artifactVisual(artifact, t);
	const fallback = <>
		<Feather name={visual.icon} size={iconSize} color={visual.color} />
		<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.extension, { color: visual.color }]}>{artifactExtensionLabel(artifact.path)}</Text>
	</>;
	let poster = fallback;
	if (backend && gallery) {
		poster = <ArtifactGalleryImage backend={backend} sessionId={sessionId} artifact={artifact} priority={gallery} onLoad={props.onPhotoLoad} retries={props.retries} fallback={fallback} />;
	} else if (backend && key && (hasContentThumbnail(artifact) || artifactViewKind(artifact) === "image")) {
		poster = <Preview key={key} {...props} backend={backend} appearance={appearance} cacheKey={key} previousKey={versions.previous} fallback={fallback} />;
	}
	return <View style={[styles.poster, { backgroundColor: visual.tint }, style]}>{poster}</View>;
}

type PreviewProps = Props & { backend: ArtifactsBackend; cacheKey: string; appearance?: string; previousKey?: string };

function Preview({ fallback, ...props }: PreviewProps & { fallback: ReactNode }) {
	const { backend, sessionId, artifact, visible, retries, cacheKey, previousKey } = props;
	const allowed = useVerifiedOnMount(backend);
	const [layers, setLayers] = useState<{ attempt?: Attempt; previous?: Attempt; front: number }>({ front: 0 });
	const setAttempt = useCallback((attempt?: Attempt, previous?: Attempt) => {
		setLayers((current) => ({
			attempt,
			previous,
			front: previous || (attempt && attempt === current.previous) ? 1 - current.front : current.front,
		}));
	}, []);
	const image = useSyncExternalStore(subscribeFrames, () => readFrame(cacheKey, visible, previousKey));
	const verified = useVerifiedFor(backend, visible ? cacheKey : null);
	const path = artifact.path;
	const galleryAppearance = backend.galleryScope && artifact.updatedAt && artifact.size > 0 && artifactViewKind(artifact) === "html" ? props.appearance : undefined;
	useLayoutEffect(() => {
		if (!verified) return;
		return refreshFrame(cacheKey, { backend, sessionId, path, galleryAppearance }, setAttempt, { previous: previousKey, deferWarm: true });
	}, [verified, backend, sessionId, path, cacheKey, previousKey, galleryAppearance, setAttempt]);

	useEffect(() => {
		if (visible || image || props.gallery !== "low" || artifactViewKind(artifact) !== "html") return;
		return prepareFramePage(cacheKey, backend, sessionId, artifact);
	}, [artifact, backend, cacheKey, image, props.gallery, retries, sessionId, visible]);

	const lastRefresh = useRef(retries);
	useLayoutEffect(() => {
		const changed = retries !== lastRefresh.current;
		lastRefresh.current = retries;
		if (changed && retries) retryFrame(cacheKey, setAttempt);
	}, [retries, cacheKey, setAttempt]);

	const { attempt, previous } = layers;
	if (!allowed || (!image && (!verified || (!attempt && !previous)))) return fallback;
	return <>
		<Layer key={layers.front} {...props} attempt={verified ? attempt : undefined} image={image} />
		{verified && previous ? <Layer key={1 - layers.front} {...props} attempt={previous} /> : null}
	</>;
}

function Layer({ backend, sessionId, artifact, versionOf, cacheKey, attempt, image }: PreviewProps & { attempt?: Attempt; image?: PosterFrame }) {
	const ref = useRef<Capture>(null);
	const { theme } = useThemeState();
	const capturing = useRef(0);
	const path = artifact.path;
	const page = artifactViewKind(artifact) === "html";
	const capture = useCallback(async () => {
		if (!attempt || attempt.signal.aborted || capturing.current === attempt.id) return;
		capturing.current = attempt.id;
		attempt.painted();
		if (!Frame) return attempt.keepLive();
		for (const delay of [100, 350, 800]) {
			await new Promise((resolve) => setTimeout(resolve, delay));
			if (attempt.signal.aborted) return;
			const next = await ref.current?.capture(page).catch(() => null);
			if (next && (!next.uniform || delay === 800)) return attempt.finish(next);
		}
		attempt.keepLive();
	}, [attempt, page]);

	const failed = useCallback((error?: unknown) => attempt?.finish(undefined, error), [attempt]);
	const active = attempt && !attempt.signal.aborted;
	const thumbnail = active && artifactViewKind(artifact) === "image" ? backend.imageSource(sessionId, path, artifact.updatedAt) : undefined;
	const request = thumbnail ? JSON.stringify([attempt?.id, sourceKey(thumbnail)]) : null;
	const picture = useVerifiedFor(backend, request) ? thumbnail : undefined;
	const source = useMemo(() => !Frame && picture
		? { ...picture, cacheKey: fallbackImageKey(cacheKey, { backend, sessionId, path }) }
		: picture, [backend, cacheKey, path, picture, sessionId]);
	const child = active ? (
		<View key={attempt?.id} collapsable={false} pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: theme.bgSubtle }]} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
			{picture ? (
				<Image
					accessibilityIgnoresInvertColors
					source={source}
					contentFit="cover"
					contentPosition="top"
					cachePolicy={Frame ? "none" : "memory"}
					enforceEarlyResizing={previewDecodesAtViewSize(artifact.size)}
					recyclingKey={picture.uri}
					onDisplay={capture}
					onError={async () => {
						if (!attempt || attempt.signal.aborted) return;
						try {
							if (backend.imageStatus) {
								const status = await backend.imageStatus(path, attempt.signal);
								if (attempt.signal.aborted) return;
								if (status === 401 || status === 403) backend.renew?.();
								return failed({ status });
							}
							await backend.size?.(sessionId, path, attempt.signal);
							failed();
						} catch (error) { failed(error); }
					}}
					style={StyleSheet.absoluteFill}
				/>
			) : <ArtifactThumbnail backend={backend} sessionId={sessionId} artifact={artifact} visible versionOf={versionOf} onFailed={failed} attempt={attempt} onPaint={capture} />}
		</View>
	) : null;
	if (!Frame) return child;
	return <Frame ref={ref} style={StyleSheet.absoluteFill} poster={image?.__expo_shared_object_id__ ?? null}>{child}</Frame>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	poster: { alignItems: "center", justifyContent: "center", gap: space.xs, overflow: "hidden" },
	extension: { fontFamily: t.fontMono, fontSize: type.caption2.fontSize, fontWeight: "600", letterSpacing: 0.4 },
});
