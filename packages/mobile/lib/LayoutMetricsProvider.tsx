import { requireNativeView, requireOptionalNativeModule } from "expo";
import { createContext, useContext, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { Platform, StyleSheet, View, useWindowDimensions, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { contentSideInsets, deriveDeviceType, isDuo, NO_SIDE_INSETS, type DeviceType, type LayoutMetrics, type SideInsets } from "./layoutMetrics";

type ObserverProps = ViewProps & { onMetricsChange: (event: NativeSyntheticEvent<LayoutMetrics>) => void };

// `modules/layout-metrics` is iOS only, and a binary built before it has no such view.
const NativeObserver: ComponentType<ObserverProps> | null = requireOptionalNativeModule("AOLayoutMetrics")
	? requireNativeView<ObserverProps>("AOLayoutMetrics")
	: null;

const IS_PAD = Platform.OS === "ios" && Platform.isPad;

const WindowMetrics = createContext<LayoutMetrics | null>(null);
const ScreenSideInsets = createContext<SideInsets>(NO_SIDE_INSETS);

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

/** The window's width less the current screen's side insets. */
export function useContentWidth(): number {
	const { width } = useWindowDimensions();
	const insets = useContext(ScreenSideInsets);
	return width - insets.left - insets.right;
}

/** A window overlay's sides on a Duo, clear of the vertical bar and a crease down the screen; null elsewhere. */
export function useDuoWindowInsets(): SideInsets | null {
	const metrics = useContext(WindowMetrics);
	return isDuo(deriveDeviceType(IS_PAD, metrics)) ? contentSideInsets(metrics) : null;
}

/**
 * Keeps a page clear of the iPhone Duo's vertical bar and fold, measured where
 * the page is: a sheet is not the window. Other devices lay the page out as before.
 */
export function DuoScreen({ children }: { children: ReactNode }) {
	const duo = isDuo(useDeviceType());
	const windowMetrics = useContext(WindowMetrics);
	const [own, setOwn] = useState<LayoutMetrics | null>(null);
	const insets = duo ? contentSideInsets(own ?? windowMetrics) : NO_SIDE_INSETS;
	// Layout-only, so flattened away. Margins, since an absolute page root ignores padding; the observer, last, measures the whole page.
	return (
		<ScreenSideInsets.Provider value={insets}>
			<View style={styles.fill}>
				<View style={[styles.fill, { marginLeft: insets.left, marginRight: insets.right }]}>{children}</View>
				{duo ? <Observer onChange={setOwn} /> : null}
			</View>
		</ScreenSideInsets.Provider>
	);
}

/** A stack's `screenLayout` for `DuoScreen`. */
export function duoScreenLayout({ children }: { children: ReactNode }): ReactElement {
	return <DuoScreen>{children}</DuoScreen>;
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
});
