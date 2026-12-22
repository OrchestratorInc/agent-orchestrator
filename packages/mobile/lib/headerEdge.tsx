import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType, ReactNode } from "react";
import { Platform, processColor, StyleSheet, View, type ProcessedColorValue, type ViewProps } from "react-native";
import { BLUR_TAIL, blurFrostStops, Frost, FROST_TAIL, frostStops } from "./frost";
import { useTheme } from "./ThemeProvider";

type EdgeBlurProps = ViewProps & { barHeight: number; tail: number; radius: number; pageColor?: ProcessedColorValue | null };

/** Null before Android 12, which cannot blur, and in an app built before the view was added. */
const EdgeBlur: ComponentType<EdgeBlurProps> | null =
	Platform.OS === "android" && Number(Platform.Version) >= 31 && requireOptionalNativeModule("AOEdgeBlur")
		? requireNativeView<EdgeBlurProps>("AOEdgeBlur")
		: null;

const BLUR_RADIUS = 10;

export function HeaderEdge({ barHeight, tail, children }: { barHeight: number; tail?: number; children: ReactNode }) {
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
