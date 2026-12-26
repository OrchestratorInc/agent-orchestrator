import { requireNativeView, requireOptionalNativeModule } from "expo";
import { createContext, useContext, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { Platform, StyleSheet, View, useWindowDimensions, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { contentSideInsets, deriveDeviceType, isDuo, type DeviceType, type LayoutMetrics, type SideInsets } from "./layoutMetrics";

type ObserverProps = ViewProps & { onMetricsChange: (event: NativeSyntheticEvent<LayoutMetrics>) => void };

// `modules/layout-metrics` is iOS only, and a binary built before it has no such view.
const NativeObserver: ComponentType<ObserverProps> | null = requireOptionalNativeModule("AOLayoutMetrics")
	? requireNativeView<ObserverProps>("AOLayoutMetrics")
	: null;

const IS_PAD = Platform.OS === "ios" && Platform.isPad;

const WindowMetrics = createContext<LayoutMetrics | null>(null);
const PageWidth = createContext<number | null>(null);

function Observer({ onChange }: { onChange: (metrics: LayoutMetrics) => void }) {
	if (!NativeObserver) return null;
	return <NativeObserver pointerEvents="none" style={StyleSheet.absoluteFill} onMetricsChange={(event) => onChange(event.nativeEvent)} />;
}

export function LayoutMetricsProvider({ children }: { children: ReactNode }) {
	const [metrics, setMetrics] = useState<LayoutMetrics | null>(null);
	return (
		<WindowMetrics.Provider value={metrics}>
			{children}
			<Observer onChange={setMetrics} />
		</WindowMetrics.Provider>
	);
}

export function useDeviceType(): DeviceType {
	return deriveDeviceType(IS_PAD, useContext(WindowMetrics));
}

/** The width a page has for its content: on a Duo what `DuoScreen` measured, elsewhere the window's. */
export function useContentWidth(): number {
	const { width } = useWindowDimensions();
	return useContext(PageWidth) ?? width;
}

/** A window overlay's sides on a Duo, clear of the vertical bar and a crease down the screen; null elsewhere. */
export function useDuoWindowInsets(): SideInsets | null {
	const metrics = useContext(WindowMetrics);
	return isDuo(deriveDeviceType(IS_PAD, metrics)) ? contentSideInsets(metrics) : null;
}

/**
 * Keeps a page on one side of the iPhone Duo's crease, measured where the page is:
 * the stack has already inset it from the vertical bar (see `stackScreenOptions`).
 * Other devices lay the page out as before.
 */
export function DuoScreen({ children }: { children: ReactNode }) {
	const duo = isDuo(useDeviceType());
	const [own, setOwn] = useState<LayoutMetrics | null>(null);
	const metrics = duo ? own : null;
	const insets = contentSideInsets(metrics);
	// Layout-only, so flattened away. Margins, since an absolute page root ignores padding; the observer, last, measures the whole page.
	return (
		<PageWidth.Provider value={metrics && metrics.width - insets.left - insets.right}>
			<View style={styles.fill}>
				<View style={[styles.fill, { marginLeft: insets.left, marginRight: insets.right }]}>{children}</View>
				{duo ? <Observer onChange={setOwn} /> : null}
			</View>
		</PageWidth.Provider>
	);
}

/** A stack's `screenLayout` for `DuoScreen`. */
export function duoScreenLayout({ children }: { children: ReactNode }): ReactElement {
	return <DuoScreen>{children}</DuoScreen>;
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
});
