import { Image } from "expo-image";
import { useRouter } from "expo-router";
import { memo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { ImageViewer } from "../ImageViewer";
import { usePressFeedback } from "../pressFeedback";
import { Spinner } from "../Spinner";
import { useAppSelector } from "../store";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, touchTarget, type } from "../tokens";
import { mediaDetails, photoBox, rememberedMediaSize, rememberMediaSize, type MediaRef } from "./mediaModel";
import { useRenderSource } from "./RenderFrame";

const VIDEO_CARD_MAX_WIDTH = 480;
const VIDEO_THUMB = { width: 114, height: 64 };
const ON_VIDEO = { backdrop: "#0B0B0C", glyph: "#FFFFFF", button: "rgba(255,255,255,0.18)" };

export const ChatMedia = memo(function ChatMedia({ media, rowWidth }: { media: MediaRef; rowWidth: number }) {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.figure}>
		{media.kind === "image" ? <PhotoMedia media={media} rowWidth={rowWidth} /> : <VideoCard media={media} rowWidth={rowWidth} />}
		{media.caption ? <Text selectable style={styles.caption}>{media.caption}</Text> : null}
	</View>;
}, (previous, next) => previous.media.id === next.media.id && previous.media.path === next.media.path && previous.media.caption === next.media.caption && previous.rowWidth === next.rowWidth);

function PhotoMedia({ media, rowWidth }: { media: MediaRef; rowWidth: number }) {
	const styles = useThemedStyles(makeStyles);
	// The photo covers its box, so the ripple has to draw over it.
	const feedback = usePressFeedback("button", { foreground: true });
	const [attempt, setAttempt] = useState(0);
	const { uri, headers, available } = useRenderSource(media.path, attempt);
	const [retrying, setRetrying] = useState(false);
	const [failedUri, setFailedUri] = useState<string>();
	const [viewerOpen, setViewerOpen] = useState(false);
	const sized = Boolean(media.width && media.height);
	const [measured, setMeasured] = useState(() => sized ? undefined : rememberedMediaSize(media.id));
	if (!available || !uri) return <MediaFallback media={media} />;
	// A failure belongs to the address that failed, so a reconnect to another one loads afresh.
	if (failedUri === uri) return <MediaFallback media={media} onRetry={() => { setRetrying(true); setFailedUri(undefined); setAttempt((value) => value + 1); }} />;
	const source = { uri, headers };
	const box = photoBox(sized ? media : measured ?? media, rowWidth);
	const picture = <Image
		accessibilityIgnoresInvertColors
		source={source}
		contentFit="contain"
		// A media id names its bytes for good, so the copy on disk never goes stale.
		cachePolicy="memory-disk"
		recyclingKey={uri}
		onError={() => { setRetrying(false); setFailedUri(uri); }}
		onLoad={sized && !retrying ? undefined : (event) => {
			if (retrying) setRetrying(false);
			if (!sized && rememberMediaSize(media.id, event.source)) setMeasured(rememberedMediaSize(media.id));
		}}
		style={StyleSheet.absoluteFill}
	/>;
	const progress = retrying ? <Spinner style={StyleSheet.absoluteFill} /> : null;
	// The viewer can't draw SVG, so an SVG is a picture, not a button.
	if (media.mimeType === "image/svg+xml") {
		return <View accessible accessibilityRole="image" accessibilityState={{ busy: retrying }} accessibilityLabel={media.title} style={[styles.photo, box]}>{picture}{progress}</View>;
	}
	return <>
		<Pressable
			accessibilityRole="imagebutton"
			disabled={retrying}
			accessibilityState={{ busy: retrying, disabled: retrying }}
			accessibilityLabel={`Open ${media.title}`}
			onPress={() => setViewerOpen(true)}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.photo, box, pressed && feedback.pressed]}
		>
			{picture}{progress}
		</Pressable>
		<ImageViewer visible={viewerOpen} name={media.title} source={source} onClose={() => setViewerOpen(false)} />
	</>;
}

function VideoCard({ media, rowWidth }: { media: MediaRef; rowWidth: number }) {
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const feedback = usePressFeedback("row", { foreground: true });
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const { available } = useRenderSource(media.path);
	if (!available) return <MediaFallback media={media} />;
	const width = Math.min(Math.floor(rowWidth), VIDEO_CARD_MAX_WIDTH);
	const details = mediaDetails(media);
	return <Pressable
		accessibilityRole="button"
		accessibilityLabel={`Play ${media.title}`}
		accessibilityHint={details}
		onPress={() => {
			haptics.tap();
			router.push({ pathname: "/media", params: { path: media.path, title: media.title, details, hostId: currentHostId ?? undefined } });
		}}
		android_ripple={feedback.android_ripple}
		style={({ pressed }) => [styles.videoCard, { width }, pressed && feedback.pressed]}
	>
		<View style={styles.videoThumb}>
			<View style={styles.playButton}>
				{/* Nudged right: a play triangle's weight sits left of its box. */}
				<Feather name="play" size={iconSize.sm} color={ON_VIDEO.glyph} style={styles.playGlyph} />
			</View>
		</View>
		<View style={styles.videoText}>
			<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={styles.videoTitle}>{media.title}</Text>
			<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={styles.videoDetails}>{details}</Text>
		</View>
	</Pressable>;
}

function MediaFallback({ media, onRetry }: { media: MediaRef; onRetry?: () => void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	return <Pressable
		disabled={!onRetry}
		accessibilityRole={onRetry ? "button" : undefined}
		accessibilityLabel={onRetry ? `Retry loading ${media.title}` : media.title}
		hitSlop={space.xs}
		onPress={() => { haptics.tap(); onRetry?.(); }}
		android_ripple={onRetry ? feedback.android_ripple : undefined}
		style={({ pressed }) => [styles.fallback, pressed && feedback.pressed]}
	>
		{onRetry
			? <AppSymbol name="refresh" size={iconSize.sm} color={t.textTertiary} />
			: <AppSymbol name={media.kind === "video" ? "play" : "photo"} size={iconSize.sm} color={t.textTertiary} />}
		<Text numberOfLines={1} style={styles.fallbackTitle}>{media.title}</Text>
		{onRetry ? <Text style={styles.fallbackAction}>Couldn't load · Tap to retry</Text> : null}
	</Pressable>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	figure: { alignSelf: "flex-start", marginVertical: space.xs, maxWidth: "100%" },
	photo: { overflow: "hidden", borderRadius: radius.md, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle, backgroundColor: t.bgSubtle },
	videoCard: { flexDirection: "row", alignItems: "center", overflow: "hidden", borderRadius: radius.md, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle, backgroundColor: t.bgElevated },
	videoThumb: { ...VIDEO_THUMB, alignItems: "center", justifyContent: "center", backgroundColor: ON_VIDEO.backdrop },
	playButton: { width: iconSize.xxl, height: iconSize.xxl, borderRadius: iconSize.xxl / 2, alignItems: "center", justifyContent: "center", backgroundColor: ON_VIDEO.button },
	playGlyph: { marginLeft: 2 },
	videoText: { flex: 1, minWidth: 0, gap: space.hair, paddingHorizontal: space.md },
	videoTitle: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
	videoDetails: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.caption1.fontSize, lineHeight: type.caption1.lineHeight },
	caption: { fontFamily: "DMSans_400Regular", marginTop: space.xs, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	fallback: { alignSelf: "flex-start", minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radius.sm, borderWidth: 1, borderColor: t.borderSubtle, paddingHorizontal: space.md, overflow: "hidden" },
	fallbackTitle: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	fallbackAction: { fontFamily: "DMSans_600SemiBold", color: t.accent, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
});
