import * as Clipboard from "expo-clipboard";
import { Children, isValidElement, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { SvgXml } from "react-native-svg";
import type { StepIcon } from "../../../shared/chat/activity-step";
import { fileIconSvg } from "../files/fileTypeIcon";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { touchTarget } from "../platformTokens";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";

/*
 * The desktop's tool-call geometry, at phone scale: a 14pt mark beside 13pt text
 * on a 32pt row, with nested steps hung on a thin rail that drops from the
 * centre of the parent's mark (the desktop's `.chat-tree` and `.activity-step-line`).
 */

/** The mark beside a step or a run. */
export const STEP_ICON = 14;
/** A step's drawn height. Its touch area stays a full target through `STEP_ROW_SLOP`. */
export const STEP_ROW_HEIGHT = 32;
/** The extra touch area above and below a step row, so it presses like a full row. */
export const STEP_ROW_SLOP = { top: (touchTarget - STEP_ROW_HEIGHT) / 2, bottom: (touchTarget - STEP_ROW_HEIGHT) / 2 };
/** iOS can measure a row thousands of points from where it is drawn, so a press has no vertical limit. A scroll still takes the touch. */
export const STEP_ROW_HOLD = { top: 1_000_000, bottom: 1_000_000, left: 20, right: 20 };
/** The rail's stroke. Drawn as a fill, so it holds its width at every scale. */
const RAIL_STROKE = 1.5;
/** The spine sits under the centre of the parent's mark. */
const RAIL_X = STEP_ICON / 2;
const RAIL_ARM = 8;
const RAIL_INDENT = RAIL_X + RAIL_ARM + 4;
const RAIL_ELBOW = 5;
/** Each arm meets the middle of its row. */
const RAIL_HEAD = STEP_ROW_HEIGHT / 2;

/** The rail's tone: the muted text at 15%, as the desktop paints it. */
export function railColor(t: Theme): string {
	return withAlpha(t.textTertiary, 0.15) ?? t.borderSubtle;
}

function withAlpha(color: string, alpha: number): string | undefined {
	const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
	if (!hex) return undefined;
	const value = Number.parseInt(hex, 16);
	return `rgba(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255},${alpha})`;
}

/**
 * Steps hung on a rail: a spine down the left, an arm into each row, and the last
 * row's arm turning off the spine with one rounded elbow.
 */
export function TreeRail({ children }: { children: ReactNode }) {
	const t = useTheme();
	const line = railColor(t);
	const items = Children.toArray(children).filter(isValidElement);
	return <View style={{ paddingLeft: RAIL_INDENT }}>
		{items.map((child, index) => {
			const last = index === items.length - 1;
			return <View key={child.key ?? index}>
				{last
					? <View pointerEvents="none" style={[railStyles.elbow, { borderColor: line }]} />
					: <>
						<View pointerEvents="none" style={[railStyles.spine, { backgroundColor: line }]} />
						<View pointerEvents="none" style={[railStyles.arm, { backgroundColor: line }]} />
					</>}
				{child}
			</View>;
		})}
	</View>;
}

/** An opened step's detail, on a line that drops from the step's own mark. */
export function StepBodyLine({ children }: { children: ReactNode }) {
	const t = useTheme();
	return <View style={railStyles.stepBody}>
		<View pointerEvents="none" style={[railStyles.stepLine, { backgroundColor: railColor(t) }]} />
		{children}
	</View>;
}

const railStyles = StyleSheet.create({
	spine: { position: "absolute", left: RAIL_X - RAIL_INDENT - RAIL_STROKE / 2, top: 0, bottom: 0, width: RAIL_STROKE },
	arm: { position: "absolute", left: RAIL_X - RAIL_INDENT + RAIL_STROKE / 2, top: RAIL_HEAD - RAIL_STROKE / 2, width: RAIL_ARM - RAIL_STROKE / 2, height: RAIL_STROKE },
	elbow: {
		position: "absolute",
		left: RAIL_X - RAIL_INDENT - RAIL_STROKE / 2,
		top: 0,
		width: RAIL_ARM + RAIL_STROKE / 2,
		height: RAIL_HEAD + RAIL_STROKE / 2,
		borderLeftWidth: RAIL_STROKE,
		borderBottomWidth: RAIL_STROKE,
		borderBottomLeftRadius: RAIL_ELBOW,
	},
	// The line starts just under the mark, so it reads as dropping from it.
	stepBody: { marginLeft: RAIL_X - RAIL_STROKE / 2, paddingLeft: 15, paddingTop: space.hair, paddingBottom: space.xs, gap: space.xs },
	stepLine: { position: "absolute", left: 0, top: -(RAIL_HEAD - STEP_ICON / 2 - 2), bottom: 0, width: RAIL_STROKE },
});

const FILE_STEP_ICONS = new Set<StepIcon>(["read", "write", "file-new", "delete", "run"]);

/** The files a step's target names, when every piece of it is one ("a.ts, b.ts"). */
export function stepTargetFiles(icon: StepIcon | undefined, target: string | undefined): string[] | undefined {
	if (!icon || !target || !FILE_STEP_ICONS.has(icon)) return undefined;
	const pieces = target.split(", ");
	const file = (piece: string) => !/[*?[\]{}\s]/.test(piece) && /(^|\/)[^/]*\.[A-Za-z0-9]+$/.test(piece);
	return pieces.every(file) ? pieces : undefined;
}

/**
 * What a step acted on, after its verb, as a small filled chip: a file with its
 * type's icon, a site with a globe, a pattern or ref in the code face.
 */
export function StepChip({ text, file, site, code }: { text: string; file?: boolean; site?: boolean; code?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const xml = useMemo(() => (file ? fileIconSvg(text) : undefined), [file, text]);
	return <View style={styles.chip}>
		{xml ? <SvgXml xml={xml} width={12} height={12} /> : null}
		{site ? <Feather name="globe" size={iconSize.xs} color={t.textFaint} /> : null}
		<Text numberOfLines={1} ellipsizeMode="middle" style={[styles.chipText, code && styles.chipCode]}>{file ? text.slice(text.lastIndexOf("/") + 1) : text}</Text>
	</View>;
}

/**
 * A block of a step's detail in a bordered box under a small header that names it
 * ("Command", "Output") and copies it, as the desktop's chat boxes do.
 */
export function ChatBox({ label, copyText, tone, children }: { label: string; copyText?: string; tone?: string; children: ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const copy = () => {
		if (!copyText) return;
		void Clipboard.setStringAsync(copyText);
		haptics.success();
		setCopied(true);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setCopied(false), 1500);
	};
	return <View style={styles.box}>
		<View style={styles.boxHeader}>
			<Text style={[styles.boxLabel, tone ? { color: tone } : null]}>{label}</Text>
			{copyText ? <Pressable accessibilityRole="button" accessibilityLabel={copied ? "Copied" : `Copy ${label.toLowerCase()}`} hitSlop={space.md} onPress={copy} style={styles.boxCopy}>
				<Feather name={copied ? "check" : "copy"} size={iconSize.xs} color={t.textFaint} />
			</Pressable> : null}
		</View>
		{children}
	</View>;
}

/** Code inside a box: the command, the output, a tool's arguments. */
export function BoxCode({ value }: { value: string }) {
	const styles = useThemedStyles(makeStyles);
	return <Text selectable style={styles.boxCode}>{value}</Text>;
}

function makeStyles(t: Theme) {
	return StyleSheet.create({
		chip: { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5, backgroundColor: t.bgSubtle, borderRadius: radius.xs, borderCurve: "continuous", paddingVertical: space.hair, paddingLeft: space.xxs, paddingRight: space.xs },
		chipText: { flexShrink: 1, minWidth: 0, color: t.textTertiary, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		chipCode: { fontFamily: t.fontMono },
		box: { borderRadius: radius.sm, borderCurve: "continuous", backgroundColor: t.bgSubtle, overflow: "hidden" },
		boxHeader: { minHeight: 30, flexDirection: "row", alignItems: "center", paddingLeft: space.md, paddingRight: space.sm },
		boxLabel: { flex: 1, color: t.textTertiary, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize },
		boxCopy: { padding: space.xxs },
		boxCode: { color: t.textPrimary, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: 18, paddingHorizontal: space.md, paddingBottom: space.md },
	});
}
