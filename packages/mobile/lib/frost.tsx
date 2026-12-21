import { useId, type ReactElement } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { boardBarFootprint } from "./board-bar-layout";
import { useTheme } from "./ThemeProvider";

/**
 * Android's answer to iOS 26's scroll edge: the page's own colour laid over
 * the content under a bar, then dissolving into the page over a long tail.
 * Content passing under a bar dims out rather than being cut off at a hard
 * line.
 *
 * Never fully solid: the content stays faintly visible right up to the screen
 * edge, so the bar's items read as floating over the page rather than sitting
 * on a strip of their own. The cover stays high enough across the bar (see
 * `FROST_EDGE` and `FROST_BAR`) that rows showing through don't fight its
 * title and items.
 */

/** One step of the gradient: where it sits (0 at the screen edge) and how much of the page colour it lays down. */
export type FrostStop = readonly [offset: number, opacity: number];

/** How far the frost runs past the bar into the page. */
export const FROST_TAIL = 56;

/** The cover at the screen edge, behind the system's status or navigation bar. */
export const FROST_EDGE = 0.92;

/** The cover where the bar ends and the tail begins. */
export const FROST_BAR = 0.88;

/**
 * The frost for a bar `barHeight` tall: easing from `FROST_EDGE` at the screen
 * edge to `FROST_BAR` where the bar ends, then an eased fade over the tail,
 * with enough stops that the fade shows no band.
 */
export function frostStops(barHeight: number, tail = FROST_TAIL): FrostStop[] {
	const bar = barHeight / (barHeight + tail);
	const fade = (at: number) => bar + (1 - bar) * at;
	return [
		[0, FROST_EDGE],
		[bar, FROST_BAR],
		[fade(0.2), 0.64],
		[fade(0.45), 0.36],
		[fade(0.7), 0.14],
		[fade(0.88), 0.04],
		[1, 0],
	];
}

/** How far a bar's blur, and the frost over it, run past the bar into the page. */
export const BLUR_TAIL = 32;

/**
 * The frost over a bar that also blurs what passes under it (see `HeaderEdge`).
 * The blur takes the shapes out of the text behind the title, so the wash only
 * has to lower its contrast, and stays light enough to show that the page goes
 * on underneath.
 */
export function blurFrostStops(barHeight: number, tail = BLUR_TAIL): FrostStop[] {
	const bar = barHeight / (barHeight + tail);
	const fade = (at: number) => bar + (1 - bar) * at;
	return [
		[0, 0.86],
		[bar * 0.7, 0.74],
		[bar, 0.56],
		[fade(0.35), 0.3],
		[fade(0.7), 0.08],
		[1, 0],
	];
}

/**
 * The frost itself, filling `style`'s box. `from` is the screen edge it is
 * densest at; the gradient runs away from it.
 *
 * Drawn in a unit `viewBox` stretched over the box, not as a `100%` rect: on
 * Android the rect kept the height it first resolved, so a frost that grew once
 * the safe-area insets arrived stopped short of the screen's bottom edge and
 * left the rows behind the navigation bar uncovered.
 */
export function Frost({ stops, from, style, color }: { stops: readonly FrostStop[]; from: "top" | "bottom"; style?: StyleProp<ViewStyle>; /** The surface it sits on, when that is not the page (a sheet). */ color?: string }) {
	const page = useTheme().bgBase;
	const fill = color ?? page;
	const id = `frost${useId().replace(/:/g, "")}`;
	return (
		<View pointerEvents="none" style={style}>
			<Svg width="100%" height="100%" viewBox="0 0 1 1" preserveAspectRatio="none">
				<Defs>
					<LinearGradient id={id} x1="0" y1={from === "top" ? "0" : "1"} x2="0" y2={from === "top" ? "1" : "0"}>
						{stops.map(([offset, opacity]) => <Stop key={offset} offset={offset} stopColor={fill} stopOpacity={opacity} />)}
					</LinearGradient>
				</Defs>
				<Rect x="0" y="0" width="1" height="1" fill={`url(#${id})`} />
			</Svg>
		</View>
	);
}

/** How far the tab bar's fade runs up into the page: long, so rows melt rather than dim. */
export const TAB_BAR_TAIL = 96;
/** The tab bar's cover at the screen's edge, behind the system navigation: light, so the page still shows. */
const TAB_BAR_EDGE = 0.95;
/** The tab bar's cover where the bar meets its fade: a light wash, so rows show faintly behind the labels. */
const TAB_BAR_COVER = 0.85;
/** Samples along the fade: enough that the eased curve shows no bands. */
const TAB_BAR_SAMPLES = 12;

/**
 * The tab bar's backdrop: a light wash of the page's colour, densest at the
 * screen's edge and thinning across the bar, so the rows still show faintly
 * behind its icons and labels; then a long fade up into the page along a
 * smoothstep curve (gentle at both ends), so the wash melts away instead of
 * ending in a visible band.
 */
export function tabBarFrostStops(barHeight: number, tail = TAB_BAR_TAIL): FrostStop[] {
	const bar = barHeight / (barHeight + tail);
	// Eased through the bar too, so the edge's cover thins into the bar's without a seam.
	const stops: FrostStop[] = [[0, TAB_BAR_EDGE], [bar * 0.5, TAB_BAR_EDGE - (TAB_BAR_EDGE - TAB_BAR_COVER) * 0.4], [bar, TAB_BAR_COVER]];
	for (let i = 1; i <= TAB_BAR_SAMPLES; i++) {
		const at = i / TAB_BAR_SAMPLES;
		const eased = at * at * (3 - 2 * at);
		stops.push([bar + (1 - bar) * at, Number((TAB_BAR_COVER * (1 - eased)).toFixed(4))]);
	}
	return stops;
}

/**
 * Under an opaque bar, the frost's tail alone: content scrolling up dissolves
 * into the bar over this short seam rather than meeting a hard edge, and the
 * seam is too short to reach a page's first row at rest.
 */
export const BAR_SEAM = 16;
export const SEAM_STOPS: readonly FrostStop[] = [[0, 0.9], [0.3, 0.55], [0.6, 0.2], [0.85, 0.05], [1, 0]];

/**
 * A tab page's footing on Android, where the board bar floats over the page
 * and the page runs on under it: how far the page's content has to stay clear
 * of the bar, and the frost that is the bar's backdrop. The page lays the
 * frost over its content, last, so the rows dissolve into the bar as they pass
 * under it.
 *
 * iOS's tab bar is the system's glass, which insets the page itself, so there
 * this is nothing.
 */
export function useTabBarFrost(): { inset: number; frost: ReactElement | null } {
	const insets = useSafeAreaInsets();
	if (Platform.OS !== "android") return { inset: 0, frost: null };
	const inset = boardBarFootprint(insets.bottom);
	return { inset, frost: <Frost from="bottom" stops={tabBarFrostStops(inset)} style={[styles.footer, { height: inset + TAB_BAR_TAIL }]} /> };
}

const styles = StyleSheet.create({
	footer: { position: "absolute", left: 0, right: 0, bottom: 0 },
});
