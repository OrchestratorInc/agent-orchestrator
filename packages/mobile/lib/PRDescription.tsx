import { Image } from "expo-image";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { AppSymbol } from "./AppSymbol";
import { GitHubSegments, WorkerSessionsProvider } from "./chat/AutomationMessage";
import { ChatMarkdown } from "./chat/ChatMarkdown";
import { safeMarkdown } from "./chat/automationMessages";
import type { GitHubSegment } from "./chat/githubHtml";
import { photoBox, rememberedMediaSize, rememberMediaSize } from "./chat/mediaModel";
import { haptics } from "./haptics";
import { ImageGallery, type GalleryImage } from "./ImageViewer";
import { openGitHub } from "./openGitHub";
import { descriptionImages, descriptionParts, descriptionSegments, type DescriptionImage } from "./descriptionImages";
import { usePressFeedback } from "./pressFeedback";
import { ReviewActionButton } from "./review-action-button";
import { symbols } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { fontScaleCap, gutter, iconSize, radius, space, touchTarget, type } from "./tokens";
import { useReducedMotion } from "./useReducedMotion";

/** Tall enough to read a phone screenshot, short enough to scroll past one. */
const MAX_IMAGE_HEIGHT = 480;

type Gallery = {
	prUrl: string;
	/** Images on other hosts the reader asked to see. */
	shown: ReadonlySet<string>;
	show(url: string): void;
	/** Tells the viewer which images it can swipe to: only ones already drawn here. */
	loaded(url: string): void;
	open(url: string): void;
};
const GalleryContext = createContext<Gallery | undefined>(undefined);

/** The description as it is drawn, or undefined when it holds nothing but hidden markers. */
export function useDescription(body: string | undefined, truncated?: boolean): GitHubSegment[] | undefined {
	return useMemo(() => {
		const segments = body ? descriptionSegments(body, truncated) : [];
		return segments.some((segment) => segment.kind === "details" || descriptionParts(segment.text).length) ? segments : undefined;
	}, [body, truncated]);
}

/**
 * The PR author's description, drawn as GitHub's comments are (its HTML as
 * words, its links only to places AO knows), with its screenshots in place.
 */
export function PRDescription({ segments, prUrl }: { segments: GitHubSegment[]; prUrl: string }) {
	const images = useMemo(() => descriptionImages(segments), [segments]);
	const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
	const [ready, setReady] = useState<ReadonlySet<string>>(() => new Set());
	// The images as they were when it opened: one drawn since must not move the reader off theirs.
	const [viewing, setViewing] = useState<{ pages: GalleryImage[]; index: number }>();
	const show = useCallback((url: string) => setShown((current) => new Set(current).add(url)), []);
	const loaded = useCallback((url: string) => setReady((current) => current.has(url) ? current : new Set(current).add(url)), []);
	const pages = useMemo(() => images.filter((image) => ready.has(image.url)).map((image) => ({ uri: image.url, name: describe(image), title: image.caption || image.alt })), [images, ready]);
	const latestPages = useRef(pages);
	latestPages.current = pages;
	const open = useCallback((url: string) => {
		const index = latestPages.current.findIndex((page) => page.uri === url);
		if (index >= 0) setViewing({ pages: latestPages.current, index });
	}, []);
	const gallery = useMemo<Gallery>(() => ({ prUrl, shown, show, loaded, open }), [prUrl, shown, show, loaded, open]);
	return (
		<GalleryContext.Provider value={gallery}>
			<WorkerSessionsProvider><GitHubSegments segments={segments} draw={drawRun} /></WorkerSessionsProvider>
			<ImageGallery images={viewing?.pages ?? []} index={viewing?.index} onClose={() => setViewing(undefined)} />
		</GalleryContext.Provider>
	);
}

const drawRun = (text: string): ReactNode => <DescriptionRun text={text} />;

function DescriptionRun({ text }: { text: string }) {
	const styles = useThemedStyles(makeStyles);
	const parts = useMemo(() => descriptionParts(text), [text]);
	return (
		<View style={styles.run}>
			{parts.map((part, index) => part.kind === "text"
				? <ChatMarkdown key={index} text={safeMarkdown(part.text)} />
				: <ImageRow key={index} images={part.images} />)}
		</View>
	);
}

/** What a screen reader calls an image: its caption and the author's words for it. */
const describe = (image: DescriptionImage) => [image.caption, image.alt].filter(Boolean).join(", ") || "Image";

function ImageRow({ images }: { images: DescriptionImage[] }) {
	const styles = useThemedStyles(makeStyles);
	const window = useWindowDimensions();
	// The page's own width until the row is measured; in a folded section it is narrower.
	const [width, setWidth] = useState(window.width - gutter * 2);
	const column = Math.floor((width - space.sm * (images.length - 1)) / images.length);
	return (
		<View style={styles.row} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
			{images.map((image, index) => (
				<View key={`${index}:${image.url}`} style={{ width: column }}>
					<DescriptionPicture image={image} width={column} stacked={images.length > 1} />
					{image.caption ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.caption}>{image.caption}</Text> : null}
				</View>
			))}
		</View>
	);
}

function DescriptionPicture({ image, width, stacked }: { image: DescriptionImage; width: number; stacked: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const gallery = useContext(GalleryContext)!;
	const reduceMotion = useReducedMotion();
	// The picture covers its box, so the ripple has to draw over it.
	const feedback = usePressFeedback("button", { foreground: true });
	const [failed, setFailed] = useState(false);
	const [size, setSize] = useState(() => rememberedMediaSize(image.url));
	const { url } = image;
	if (!image.trusted && !gallery.shown.has(url)) {
		return <ImageCard title={image.alt || "Image"} detail={image.host} stacked={stacked} label="Show" accessibilityLabel={`Show ${describe(image)} from ${image.host}`} icon="canWatch" onPress={() => { haptics.tap(); gallery.show(url); }} />;
	}
	if (failed) {
		return <ImageCard title={image.alt || "Image"} detail="Couldn't load" stacked={stacked} label="GitHub" accessibilityLabel={`${describe(image)} couldn't load. Open on GitHub`} icon="openExternal" onPress={() => { haptics.tap(); void openGitHub(gallery.prUrl); }} />;
	}
	return (
		<Pressable
			accessibilityRole="imagebutton"
			accessibilityLabel={`Open ${describe(image)}`}
			onPress={() => { haptics.tap(); gallery.open(url); }}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.picture, photoBox(size ?? {}, width, MAX_IMAGE_HEIGHT), pressed && feedback.pressed]}
		>
			<Image
				accessibilityIgnoresInvertColors
				autoplay={!reduceMotion}
				source={{ uri: url }}
				contentFit="contain"
				cachePolicy="memory-disk"
				recyclingKey={url}
				onError={() => setFailed(true)}
				onLoad={(event) => {
					// Known already when the same image is drawn twice, so read it either way.
					rememberMediaSize(url, event.source);
					setSize(rememberedMediaSize(url));
					gallery.loaded(url);
				}}
				style={StyleSheet.absoluteFill}
			/>
		</Pressable>
	);
}

/** Stands in for an image that isn't drawn: one waiting to be asked for, or one that couldn't load. */
function ImageCard({ title, detail, label, accessibilityLabel, icon, stacked, onPress }: { title: string; detail: string; label: string; accessibilityLabel: string; icon: "canWatch" | "openExternal"; stacked: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={[styles.card, stacked && styles.cardStacked]}>
			{stacked ? null : <AppSymbol name="photo" size={iconSize.md} color={t.textTertiary} />}
			<View style={stacked ? undefined : styles.cardWords}>
				<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={2} style={styles.cardTitle}>{title}</Text>
				<Text maxFontSizeMultiplier={fontScaleCap.body} numberOfLines={1} ellipsizeMode="middle" style={styles.cardDetail}>{detail}</Text>
			</View>
			<ReviewActionButton label={label} accessibilityLabel={accessibilityLabel} icon={symbols[icon]} tone="outlined" onPress={onPress} />
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	run: { gap: space.sm },
	row: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
	picture: { overflow: "hidden", borderRadius: radius.md, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle, backgroundColor: t.bgSubtle },
	caption: { ...type.footnote, marginTop: space.xxs, color: t.textSecondary },
	card: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md, borderRadius: radius.md, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderSubtle },
	cardStacked: { flexDirection: "column", alignItems: "flex-start" },
	cardWords: { flex: 1, minWidth: 0 },
	cardTitle: { ...type.footnote, color: t.textPrimary },
	cardDetail: { ...type.caption1, color: t.textSecondary },
});
