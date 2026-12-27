import { Image } from "expo-image";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import Animated from "react-native-reanimated";
import { AppSymbol } from "../AppSymbol";
import { haptics } from "../haptics";
import { formatMediaTime } from "../mediaTime";
import { fontScaleCap, iconSize, onCamera, onImage, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import type { AttachPanelRequest } from "./attachPanelStore";
import { frameCorners } from "./cameraPanelLayout";
import { ControlGlass } from "./control-glass";
import { photoGridCell, photoGridRowLayout, PHOTO_GRID_COLUMNS, PHOTO_GRID_GAP } from "./photoGridLayout";
import { readLibraryPhoto, recentPhotos } from "./photoLibrary";
import type { LibraryPhoto } from "./photoLibrary.types";
import { PanelStill, useAttachPanel } from "./useAttachPanel";
import { AoError } from "../../../shared/telemetry/ao-error";

export const PHOTO_READ_FAILED = "Couldn't read that photo. Try again.";
export const VIDEO_READ_FAILED = "Couldn't read that video. Try again.";
/** How long a photo may take to read before the panel says it is working on it. */
const READING_SHOWN_AFTER_MS = 250;
const DISC_SIZE = touchTarget;

/**
 * The app's own recent photos, as ChatGPT draws them: the library's newest
 * photos and videos in a grid of three, filling a rounded panel over the page it was
 * opened from, with Back and All Photos along its foot. One tap attaches a
 * photo with no review step: it fills the panel and flies down into its tile
 * in the composer, where it can be removed. All Photos closes the panel for
 * the system picker, which can pick several at once.
 *
 * It opens and closes as the camera does (see ./useAttachPanel), but it is
 * not dragged away: a swipe down the grid only scrolls it, so reaching the top
 * of the grid never closes the panel by accident. Back returns to the attach
 * menu and a tap outside closes it, also while a chosen photo is still being
 * read (one only in iCloud can take a while). iOS only (see ./pickPhotos).
 */
export function PhotoPanel({ request }: { request: AttachPanelRequest }) {
	const panel = useAttachPanel(request);
	const { frame, closing, close, finish, holdWhileRead, stopWaiting, letGo, land } = panel;
	const [photos, setPhotos] = useState<LibraryPhoto[] | null>(null);
	const next = useRef<string | null>(null);
	const loading = useRef(false);
	const [reading, setReading] = useState(false);
	const cell = photoGridCell(frame.width);

	const load = useCallback(async (after: string | null) => {
		if (loading.current) return;
		loading.current = true;
		try {
			const page = await recentPhotos(after);
			next.current = page.next;
			setPhotos((shown) => (after && shown ? [...shown, ...page.photos] : page.photos));
		} catch {
			next.current = null;
			setPhotos((shown) => shown ?? []);
		} finally {
			loading.current = false;
		}
	}, []);
	useEffect(() => {
		void load(null);
	}, [load]);
	const loadMore = () => {
		if (next.current) void load(next.current);
	};

	const choose = async (photo: LibraryPhoto) => {
		if (!holdWhileRead(photo.uri, photo)) return;
		haptics.tap();
		const working = setTimeout(() => setReading(true), READING_SHOWN_AFTER_MS);
		try {
			const read = await readLibraryPhoto(photo, { base64: request.base64 });
			if (stopWaiting()) void land(read);
		} catch (cause) {
			const failed = cause instanceof AoError ? cause : new AoError("PHOTO_READ_FAILED", photo.videoSeconds === undefined ? PHOTO_READ_FAILED : VIDEO_READ_FAILED);
			if (stopWaiting()) letGo(() => request.reject(failed));
		} finally {
			clearTimeout(working);
			setReading(false);
		}
	};
	const browse = () => {
		if (!closing.value) void finish(() => request.browse());
	};

	const back = (
		<Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => void panel.returnToMenu()} hitSlop={space.xs} style={({ pressed }) => [styles.disc, pressed && styles.pressed]} testID="photo-panel-back">
			<ControlGlass radius={DISC_SIZE / 2} />
			<AppSymbol name="back" size={iconSize.lg} color={onCamera.controlMark} />
		</Pressable>
	);

	return (
		<View style={StyleSheet.absoluteFill} onLayout={panel.onLayout} accessibilityViewIsModal onAccessibilityEscape={() => void panel.returnToMenu()}>
			{/* The page above stays in view; a tap on it closes the panel, as on a sheet. */}
			<Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} testID="photo-panel-outside" />
			<Animated.View style={[styles.panel, panel.panelStyle]} testID="photo-panel">
				<Animated.View style={[styles.content, { width: frame.width, height: frame.height, ...frameCorners(frame) }, panel.contentStyle]}>
					<FlatList
						data={photos ?? []}
						keyExtractor={(photo: LibraryPhoto) => photo.id}
						numColumns={PHOTO_GRID_COLUMNS}
						columnWrapperStyle={styles.row}
						contentContainerStyle={[styles.grid, { paddingBottom: DISC_SIZE + panel.footGap + space.xxl }]}
						// Asked by row: the list lays out rows of three.
						getItemLayout={(_data: ArrayLike<LibraryPhoto> | null | undefined, row: number) => photoGridRowLayout(cell, row)}
						// Drawn over the keyboard, the grid leaves it up: by default a tap in
						// a list with the keyboard up only puts it down, and the photo never
						// heard it.
						keyboardShouldPersistTaps="always"
						renderItem={({ item, index }: { item: LibraryPhoto; index: number }) => (
							<Pressable
								accessibilityRole="button"
								accessibilityLabel={item.videoSeconds === undefined ? `Photo ${index + 1}` : `Video ${index + 1}, ${formatMediaTime(item.videoSeconds)}`}
								onPress={() => void choose(item)}
								style={({ pressed }) => [{ width: cell, height: cell }, pressed && styles.pressed]}
								testID={`photo-panel-photo-${item.id}`}
							>
								<Image source={{ uri: item.uri }} contentFit="cover" recyclingKey={item.id} transition={0} style={StyleSheet.absoluteFill} accessibilityIgnoresInvertColors />
								{item.videoSeconds === undefined ? null : <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.length}>{formatMediaTime(item.videoSeconds)}</Text>}
							</Pressable>
						)}
						onEndReached={loadMore}
						onEndReachedThreshold={1}
						showsVerticalScrollIndicator={false}
						initialNumToRender={PHOTO_GRID_COLUMNS * 8}
						windowSize={7}
						testID="photo-panel-grid"
					/>
					{photos?.length === 0 ? (
						<View style={styles.empty} pointerEvents="none">
							<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.emptyText}>No photos or videos to show</Text>
						</View>
					) : null}
					<Animated.View style={[styles.controls, { bottom: panel.footGap }, panel.controlsStyle]} pointerEvents="box-none">
						{reading ? <View style={styles.disc} /> : back}
						<Pressable accessibilityRole="button" accessibilityLabel="All Photos" onPress={browse} hitSlop={space.xs} style={({ pressed }) => [styles.pill, pressed && styles.pressed]} testID="photo-panel-all">
							<ControlGlass radius={DISC_SIZE / 2} />
							<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.pillText}>All Photos</Text>
						</Pressable>
					</Animated.View>
				</Animated.View>
			</Animated.View>
			<PanelStill panel={panel}>
				{reading ? (
					<View style={styles.reading} pointerEvents="none">
						<ActivityIndicator color={onCamera.controlMark} accessibilityLabel="Loading" />
					</View>
				) : null}
			</PanelStill>
			{reading && panel.still ? (
				<Animated.View style={[styles.overStill, { left: panel.still.box.x, top: panel.still.box.y, width: panel.still.box.width, height: panel.still.box.height }, panel.stillControlsStyle]} pointerEvents="box-none">
					<View style={[styles.controls, { bottom: panel.footGap }]} pointerEvents="box-none">{back}</View>
				</Animated.View>
			) : null}
		</View>
	);
}

const styles = StyleSheet.create({
	panel: {
		position: "absolute",
		overflow: "hidden",
		borderCurve: "continuous",
	},
	content: {
		position: "absolute",
		overflow: "hidden",
		borderCurve: "continuous",
		backgroundColor: onCamera.backdrop,
	},
	grid: { gap: PHOTO_GRID_GAP },
	row: { gap: PHOTO_GRID_GAP },
	length: { ...type.caption2, position: "absolute", right: space.xs, bottom: space.xs, paddingHorizontal: space.xs, borderRadius: radius.pill, overflow: "hidden", color: onImage.mark, backgroundColor: onImage.disc, fontVariant: ["tabular-nums"] },
	empty: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", padding: space.xl },
	emptyText: { ...type.body, color: onCamera.controlMark, opacity: stateOpacity.pressed },
	controls: {
		position: "absolute",
		left: space.xl,
		right: space.xl,
		bottom: space.xxl,
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
	},
	overStill: { position: "absolute" },
	disc: {
		width: DISC_SIZE,
		height: DISC_SIZE,
		borderRadius: radius.pill,
		alignItems: "center",
		justifyContent: "center",
	},
	pill: {
		height: DISC_SIZE,
		paddingHorizontal: space.lg,
		borderRadius: radius.pill,
		alignItems: "center",
		justifyContent: "center",
	},
	pillText: { ...type.headline, color: onCamera.controlMark },
	pressed: { opacity: stateOpacity.pressed },
	reading: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center" },
});
