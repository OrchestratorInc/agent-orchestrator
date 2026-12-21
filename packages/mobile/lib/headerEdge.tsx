import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType, ReactNode } from "react";
import { Platform, processColor, StyleSheet, View, type ProcessedColorValue, type ViewProps } from "react-native";
import { BLUR_TAIL, blurFrostStops, Frost, FROST_TAIL, frostStops } from "./frost";
import { useTheme } from "./ThemeProvider";

type EdgeBlurProps = ViewProps & { barHeight: number; tail: number; radius: number; pageColor?: ProcessedColorValue | null };

/** Android 12 and later can blur what a view draws. An app built before the view was added has none to ask for. */
const EdgeBlur: ComponentType<EdgeBlurProps> | null =
	Platform.OS === "android" && Number(Platform.Version) >= 31 && requireOptionalNativeModule("AOEdgeBlur")
		? requireNativeView<EdgeBlurProps>("AOEdgeBlur")
		: null;

/** The blur's strength, about what iOS's soft scroll edge has at the middle of the bar. */
const BLUR_RADIUS = 10;

/**
 * A page that scrolls up under a clear bar on Android, as iOS 26's glass bar
 * has it: what passes under is blurred and washed with the page's colour, so a
 * title set on the bar bare stays legible, and both fade out below it with no
 * edge. Before Android 12 there is no blur, and the wash alone is dense enough
 * to carry the title.
 *
 * iOS's system draws its own, so there this is only its children.
 */
export function HeaderEdge({ barHeight, tail, children }: { barHeight: number; /** How far the edge runs past the bar, where the page leaves less room than usual above its first row. */ tail?: number; children: ReactNode }) {
	const page = useTheme().bgBase;
	if (Platform.OS !== "android") return <>{children}</>;
	const reach = tail ?? (EdgeBlur ? BLUR_TAIL : FROST_TAIL);
	return (
		<View style={styles.fill}>
			{EdgeBlur ? (
				<EdgeBlur barHeight={barHeight} tail={reach} radius={BLUR_RADIUS} pageColor={processColor(page)} style={styles.fill}>{children}</EdgeBlur>
			) : children}
			<Frost from="top" stops={EdgeBlur ? blurFrostStops(barHeight, reach) : frostStops(barHeight, reach)} style={[styles.frost, { height: barHeight + reach }]} />
		</View>
	);
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
	frost: { position: "absolute", top: 0, left: 0, right: 0 },
});
