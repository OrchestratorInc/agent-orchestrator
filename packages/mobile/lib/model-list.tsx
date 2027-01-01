import Star from "lucide-react-native/icons/star";
import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { Pressable } from "react-native-gesture-handler";
import { AgentLogo } from "./AgentLogo";
import { AppSymbol } from "./AppSymbol";
import { fadeGradient } from "./effort-slider-veil";
import { haptics } from "./haptics";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, iconSize, radius, space, type } from "./tokens";

/*
 * An agent's models as a plain list: a tap picks one. The one in force sits in
 * a soft band. The list opens where it starts when that model shows there, and
 * otherwise with it in the middle; it is never scrolled to pin it at the top.
 * A longer list fades out at its foot, so it reads as more to scroll. Only the
 * rows near what shows are built, so a catalog of any length (Cursor lists one
 * model per setting) costs the same few rows.
 */

/** Every row this tall: a thumb's press. */
export const LIST_ROW = 46;
/** How many rows show at once. */
export const LIST_ROWS = 5;

export type WheelItem = {
	unavailableReason?: string;
	key: string;
	label: string;
	/** Marked with a star after its name: the agent's default model. */
	starred?: boolean;
	modelId?: string;
	/** An agent whose mark leads the name. */
	mark?: string;
	/** A word after its name, such as "Default". */
	badge?: string;
};

const rowLayout = (_data: unknown, row: number) => ({ length: LIST_ROW, offset: LIST_ROW * row, index: row });

/**
 * Where the list opens for the row in force: at its start when that row shows
 * there, else with it in the middle, never past the list's end.
 */
export function listOffset(index: number, count: number, rows = LIST_ROWS): number {
	if (index < rows || count <= rows) return 0;
	const centred = (index - Math.floor(rows / 2)) * LIST_ROW;
	return Math.min(centred, (count - rows) * LIST_ROW);
}

// The fade at a longer list's foot: about a row, the page's colour coming in.
const FADE_ROWS = 1.2;
const STAR = 14;
const MARK = 20;

export function ModelList({ items, index, visible = true, rows = LIST_ROWS, ticked = false, onPick, maxFontSizeMultiplier, accessibilityLabel, testID }: {
	items: readonly WheelItem[];
	/** The list is on show: each time it opens, it opens on the row in force. */
	visible?: boolean;
	/** The row in force, highlighted and shown first. */
	index: number;
	/** How many rows show at once. */
	rows?: number;
	/** The row in force carries a tick. */
	ticked?: boolean;
	maxFontSizeMultiplier?: number;
	/** A row was tapped. */
	onPick: (index: number) => void;
	/** What the list picks, for a screen reader ("Model"). */
	accessibilityLabel?: string;
	testID?: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const list = useRef<FlatList<WheelItem>>(null);
	// Kept built between opens, it kept wherever it was last scrolled: each
	// open starts again with the row in force on show.
	const offset = listOffset(index, items.length, rows);
	useEffect(() => {
		if (visible) list.current?.scrollToOffset({ offset, animated: false });
	}, [visible, offset]);
	const fade = useMemo(() => fadeGradient(t.bgBase, [0, 0.55, 0.9, 1], "to bottom"), [t.bgBase]);
	const fadeTop = useMemo(() => fadeGradient(t.bgBase, [0, 0.55, 0.9, 1], "to top"), [t.bgBase]);
	// Rows above: the first row on show fades too, as the last does. Only once
	// scrolled, so a list at its start never dims its first model.
	const [above, setAbove] = useState(offset > 0);
	useEffect(() => { setAbove(offset > 0); }, [offset, visible]);
	// The row the scroll last ticked on.
	const rowAt = useRef(Math.round(offset / LIST_ROW));
	useEffect(() => { rowAt.current = Math.round(offset / LIST_ROW); }, [offset, visible]);
	// Rows below: the last row on show fades, as a cue to scroll. Not at the
	// list's end, where it is the last model and must read in full.
	const end = Math.max(0, (items.length - rows) * LIST_ROW);
	const [below, setBelow] = useState(items.length > rows && offset < end - 2);
	useEffect(() => { setBelow(items.length > rows && offset < end - 2); }, [offset, end, items.length, rows, visible]);
	return (
		<View style={{ height: LIST_ROW * rows }}>
		<FlatList
			ref={list}
			testID={testID}
			style={[styles.list, { height: LIST_ROW * rows }]}
			data={items as WheelItem[]}
			keyExtractor={(item) => item.key}
			getItemLayout={rowLayout}
			contentOffset={{ x: 0, y: offset }}
			// Comes to rest on whole rows: a row cut by the list's edge (the pill
			// in force among them) shows only while it moves, under the fades.
			snapToInterval={LIST_ROW}
			decelerationRate="fast"
			scrollEventThrottle={16}
			onScroll={(event) => {
				const y = event.nativeEvent.contentOffset.y;
				// A faint tick as each row passes.
				const passing = Math.round(y / LIST_ROW);
				if (passing !== rowAt.current) {
					rowAt.current = passing;
					haptics.scrollTick();
				}
				const scrolled = y > 2;
				const more = items.length > rows && y < end - 2;
				if (scrolled !== above) setAbove(scrolled);
				if (more !== below) setBelow(more);
			}}
			initialNumToRender={rows + 2}
			maxToRenderPerBatch={8}
			windowSize={5}
			showsVerticalScrollIndicator={false}
			// The list sits over a focused composer: a tap on it must not blur the
			// field and drop the keyboard.
			keyboardShouldPersistTaps="always"
			accessibilityRole="radiogroup"
			accessibilityLabel={accessibilityLabel}
			renderItem={({ item, index: row }) => {
				const on = row === index;
				return (
					<Pressable
						disabled={Boolean(item.unavailableReason)}
						onPress={() => { if (!item.unavailableReason) { haptics.select(); onPick(row); } }}
						accessibilityRole="radio"
						accessibilityState={{ checked: on, ...(item.unavailableReason ? { disabled: true } : {}) }}
						accessibilityLabel={[item.label, item.starred ? "default" : undefined, item.badge, item.unavailableReason].filter(Boolean).join(", ")}
						testID={testID ? `${testID}-${item.key}` : undefined}
						style={({ pressed }) => [styles.row, ticked && styles.rowTicked, on ? styles.rowOn : pressed && styles.rowPressed]}
					>
						{item.mark ? <AgentLogo harness={item.mark} size={MARK} /> : null}
						<View style={styles.name}>
							<Text numberOfLines={1} maxFontSizeMultiplier={maxFontSizeMultiplier} style={[styles.label, on && styles.labelOn, item.unavailableReason && styles.locked]}>{item.label}</Text>
							{item.unavailableReason ? <Text numberOfLines={1} style={styles.reason}>{item.unavailableReason}</Text> : null}
						</View>
						{item.starred ? <Star size={STAR} color={t.textSecondary} fill={t.textSecondary} strokeWidth={1.5} /> : null}
						{item.badge ? <Text numberOfLines={1} maxFontSizeMultiplier={maxFontSizeMultiplier} style={styles.badge}>{item.badge}</Text> : null}
						{ticked && on ? <View style={styles.tick}><AppSymbol name="checkmark" size={iconSize.sm} color={t.textPrimary} weight="semibold" /></View> : null}
					</Pressable>
				);
			}}
		/>
		{/* More above: the first row fades into the page. */}
		{above ? <View pointerEvents="none" style={[styles.fadeTop, { experimental_backgroundImage: fadeTop }]} /> : null}
		{/* More below: the last row fades into the page, as a cue to scroll. */}
		{below ? <View pointerEvents="none" style={[styles.fade, { experimental_backgroundImage: fade }]} /> : null}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		name: { flexShrink: 1 },
		locked: { color: t.textTertiary },
		reason: { ...type.caption1, color: t.textTertiary },
		badge: { ...type.footnote, color: t.textTertiary },
		tick: { position: "absolute", right: space.md },
		rowTicked: { paddingHorizontal: space.md * 2 + iconSize.sm },
		list: { flexGrow: 0 },
		fade: { position: "absolute", left: 0, right: 0, bottom: 0, height: LIST_ROW * FADE_ROWS },
		fadeTop: { position: "absolute", left: 0, right: 0, top: 0, height: LIST_ROW * FADE_ROWS },
		row: {
			height: LIST_ROW,
			flexDirection: "row",
			alignItems: "center",
			justifyContent: "center",
			gap: 8,
			paddingHorizontal: space.md,
			borderRadius: radius.lg,
			borderCurve: "continuous",
		},
		rowOn: { backgroundColor: t.bgElevated },
		rowPressed: { backgroundColor: t.bgSubtle },
		// One face for every row; the one in force reads brighter, not bolder.
		label: { fontFamily: font.regular, fontSize: 18, lineHeight: 24, color: t.textSecondary, flexShrink: 1 },
		labelOn: { color: t.textPrimary },
	});
