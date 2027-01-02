import { usePreviewItems } from "./usePreviewItems";
import { Image } from "expo-image";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Dimensions, Pressable, ScrollView, StyleSheet, Text, View, type ViewInstance } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { formatMediaTime } from "../mediaTime";
import { ImageViewer } from "../ImageViewer";
import { usePressFeedback } from "../pressFeedback";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, onImage, radius, space, touchTarget, type } from "../tokens";
import { claimPhotoLanding, isExpectingPhoto, landingFollow, landingPhotoArrived, landingPhotoKey, photoTileRevealed, photoTileShown, reportPhotoLanding, subscribePhotoLanding } from "./photoLanding";

/** One attachment waiting to be sent: a picture when there is one to show, else its name. */
export type ComposerTrayItem = { key: string; name: string; previewUri?: string; pending?: boolean; /** Set on a video, whose preview is its first frame. */ video?: { seconds: number | null } };

export const TRAY_TILE_SIZE = touchTarget + iconSize.xxl;
// The pill's corner is its inset plus the tile's, so the two curves run
// concentric where the first tile meets the pill's top corner.
const TILE_RADIUS = radius.lg;
const TILE_INSET = space.xs;
const FILE_TILE_MAX_WIDTH = 160;
// The remove disc sits inside the tile's corner so it never leaves the pill;
// its hit area is grown to a full touch target around it. A tile clips touches
// to its own bounds (hit slop does not count as overflow), so the disc is inset
// by its slop and the whole target stays inside the tile.
const REMOVE_DISC_SIZE = iconSize.xl;
export const removeSlop = (touchTarget - REMOVE_DISC_SIZE) / 2;
const REMOVE_INSET = Math.max(space.xs, removeSlop);
export const VIDEO_SYMBOL = { ios: "video.fill", android: "videocam" } as const;

/**
 * The attachments waiting in a composer, drawn inside its pill above the
 * field: photos as rounded thumbnails that open full screen on tap, videos as
 * their first frame and length, anything else as a tile of the same height that names it, each with a remove disc in
 * its corner. Shared by the session, reviewer and new-task composers.
 */
export function ComposerAttachmentTray({ items: sources, onRemove }: { items: readonly ComposerTrayItem[]; onRemove(key: string): void }) {
	const items = usePreviewItems(sources);
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// A foreground ripple leaves the dark remove disc intact on Android
	// and stays visible over the thumbnail.
	const buttonFeedback = usePressFeedback("button", { foreground: true });
	// The photo open full screen, by key, and only while it is still attached: a
	// send can land meanwhile and take it, and the tray stays mounted, so a kept
	// selection would reopen on the next pick.
	const [viewingKey, setViewingKey] = useState<string>();
	const viewing = viewingKey === undefined ? undefined : items.find((item) => item.key === viewingKey && item.previewUri);
	useEffect(() => { if (viewingKey !== undefined && !viewing) setViewingKey(undefined); }, [viewingKey, viewing]);
	const landingKey = usePhotoLanding(sources);
	const tiles = useRef(new Map<string, ViewInstance>());
	// Say where the tile is once it is laid out: a frame after it mounts.
	useEffect(() => {
		if (!landingKey) return;
		const frame = requestAnimationFrame(() => {
			const tile = tiles.current.get(landingKey);
			if (!tile) return reportPhotoLanding(landingKey, null);
			tile.measureInWindow((x, y, width, height) => {
				// Scrolled out of the tray, it can't be seen to land on.
				const seen = width > 0 && x >= 0 && x + width <= Dimensions.get("window").width;
				reportPhotoLanding(landingKey, seen ? { x, y, width, height, corner: TILE_RADIUS } : null);
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [landingKey]);
	// The composer can still be settling around the new tile: while the photo
	// flies, where the tile is is read each frame, for the photo to land where
	// the tile ends up rather than where it first was.
	useEffect(() => {
		const follow = landingKey ? landingFollow() : null;
		if (!landingKey || !follow) return;
		let frame = 0;
		const read = () => {
			tiles.current.get(landingKey)?.measureInWindow((x, y, width, height) => {
				const last = follow.value;
				if (!(width > 0) || (last && last.x === x && last.y === y && last.width === width && last.height === height)) return;
				follow.value = { x, y, width, height, corner: TILE_RADIUS };
			});
			frame = requestAnimationFrame(read);
		};
		frame = requestAnimationFrame(read);
		return () => cancelAnimationFrame(frame);
	}, [landingKey]);
	// The tile's picture, a whole photo, can hold the screen up while it is
	// first drawn: the tile landed on draws it once the photo is still on it.
	const arrived = useSyncExternalStore(subscribePhotoLanding, landingPhotoArrived, landingPhotoArrived);
	// Once the landing ends and the tile is drawn again, the photo over it can go.
	const landed = useRef<string | null>(null);
	useEffect(() => {
		if (landingKey) {
			landed.current = landingKey;
			return;
		}
		const key = landed.current;
		if (!key) return;
		landed.current = null;
		const frame = requestAnimationFrame(() => photoTileRevealed(key));
		return () => cancelAnimationFrame(frame);
	}, [landingKey]);
	if (!items.length) return null;
	return <>
		{/* iOS form sheets (react-native-screens) look for a ScrollView among a
		    sheet's direct native children and stretch it to the sheet's frame on
		    every resize. A non-collapsable wrapper keeps this one out of that
		    lookup wherever the tray is mounted. */}
		<View collapsable={false} style={styles.tray}>
			<ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
				{items.map((item) => {
					const remove = (
						<Pressable
							hitSlop={removeSlop}
							accessibilityRole="button"
							accessibilityLabel={`Remove ${item.name}`}
							android_ripple={buttonFeedback.android_ripple}
							onPress={() => { haptics.tap(); onRemove(item.key); }}
							style={({ pressed }) => [styles.remove, pressed && buttonFeedback.pressed]}
						>
							<AppSymbol name="close" size={iconSize.xs} color={onImage.mark} weight="bold" />
						</Pressable>
					);
					const preview = item.previewUri;
					const landing = item.key === landingKey;
					const length = item.video?.seconds ? formatMediaTime(item.video.seconds) : undefined;
					const picture = landing && !arrived ? <View style={styles.thumbImage} /> : <Image accessibilityIgnoresInvertColors source={{ uri: preview }} contentFit="cover" cachePolicy="none" enforceEarlyResizing recyclingKey={item.key} onDisplay={() => photoTileShown(item.key)} style={styles.thumbImage} />;
					const progress = item.pending ? <ActivityIndicator pointerEvents="none" accessibilityLabel={`Preparing ${item.name}`} size="small" color={preview ? onImage.mark : t.textSecondary} style={preview ? styles.progress : styles.fileProgress} /> : null;
					return preview ? (
						<View
							key={item.key}
							ref={(view) => { if (view) tiles.current.set(item.key, view); else tiles.current.delete(item.key); }}
							style={[styles.thumb, landing && styles.landing]}
						>
							{item.video ? <View accessible accessibilityRole="image" accessibilityLabel={["Video", item.name, length].filter(Boolean).join(", ")}>
								{picture}
								{item.pending ? null : <View style={styles.videoMark}>
									<AppSymbol name={VIDEO_SYMBOL} size={iconSize.xs} color={onImage.mark} />
									{length ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.videoLength}>{length}</Text> : null}
								</View>}
							</View> : <Pressable
								accessibilityRole="imagebutton"
								accessibilityLabel={`Open ${item.name}`}
								android_ripple={buttonFeedback.android_ripple}
								onPress={() => setViewingKey(item.key)}
								style={({ pressed }) => [styles.thumbOpen, pressed && buttonFeedback.pressed]}
							>
								{picture}
							</Pressable>}
							{progress}
							{remove}
						</View>
					) : (
						<View key={item.key} style={styles.fileTile}>
							{progress ?? <AppSymbol name={item.video ? VIDEO_SYMBOL : "fileText"} size={iconSize.lg} color={t.textSecondary} />}
							<Text numberOfLines={2} maxFontSizeMultiplier={fontScaleCap.chrome} ellipsizeMode="tail" style={styles.fileName}>{item.name}</Text>
							{remove}
						</View>
					);
				})}
			</ScrollView>
		</View>
		{viewing?.previewUri ? <ImageViewer visible name={viewing.name} source={{ uri: viewing.previewUri }} onClose={() => setViewingKey(undefined)} /> : null}
	</>;
}

/**
 * The photo the camera panel is carrying here (see ./photoLanding): the first
 * photo this tray adds while one is on its way. Its tile stays hidden until
 * the photo reaches it. Returns that tile's key.
 */
function usePhotoLanding(items: readonly ComposerTrayItem[]): string | null {
	const landingKey = useSyncExternalStore(subscribePhotoLanding, landingPhotoKey, landingPhotoKey);
	const known = useRef<ReadonlySet<string>>(new Set());
	useLayoutEffect(() => {
		const before = known.current;
		known.current = new Set(items.map((item) => item.key));
		if (!isExpectingPhoto()) return;
		const added = items.filter((item) => item.previewUri && !before.has(item.key));
		const newest = added[added.length - 1];
		if (newest) claimPhotoLanding(newest.key);
	}, [items]);
	return items.some((item) => item.key === landingKey) ? landingKey : null;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	tray: { flexGrow: 0, flexShrink: 0 },
	content: { gap: space.sm, paddingTop: TILE_INSET, paddingHorizontal: TILE_INSET, paddingBottom: space.xxs },
	thumb: { width: TRAY_TILE_SIZE, height: TRAY_TILE_SIZE },
	// Drawn by the camera panel until the photo lands.
	landing: { opacity: 0 },
	thumbOpen: { borderRadius: TILE_RADIUS, borderCurve: "continuous", overflow: "hidden" },
	thumbImage: { width: TRAY_TILE_SIZE, height: TRAY_TILE_SIZE, borderRadius: TILE_RADIUS, borderCurve: "continuous", backgroundColor: t.bgSubtle, borderWidth: rowDividerWidth, borderColor: t.borderSubtle },
	videoMark: { position: "absolute", left: space.xs, bottom: space.xs, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.xs, borderRadius: radius.pill, backgroundColor: onImage.disc },
	videoLength: { ...type.caption2, color: onImage.mark, fontVariant: ["tabular-nums"] },
	// As tall as a photo; wider when the name needs it, so short names keep a square.
	fileTile: { minHeight: TRAY_TILE_SIZE, minWidth: TRAY_TILE_SIZE, maxWidth: FILE_TILE_MAX_WIDTH, justifyContent: "space-between", padding: space.sm, paddingRight: REMOVE_INSET + REMOVE_DISC_SIZE, borderRadius: TILE_RADIUS, borderCurve: "continuous", backgroundColor: t.accentTint },
	fileProgress: { width: iconSize.lg, height: iconSize.lg },
	fileName: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	// Over a photo of any colour, so a fixed dark disc and a white mark rather
	// than theme colours.
	progress: { position: "absolute", bottom: space.xs, left: space.xs, backgroundColor: onImage.disc, borderRadius: radius.pill },
	remove: {
		position: "absolute",
		top: REMOVE_INSET,
		right: REMOVE_INSET,
		width: REMOVE_DISC_SIZE,
		height: REMOVE_DISC_SIZE,
		borderRadius: radius.pill,
		overflow: "hidden",
		alignItems: "center",
		justifyContent: "center",
		backgroundColor: onImage.disc,
	},
});
