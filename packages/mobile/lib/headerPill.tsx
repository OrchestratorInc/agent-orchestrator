import { useNavigation, useRouter, type NativeStackNavigationOptions } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useLayoutEffect, type ReactElement, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, useWindowDimensions } from "react-native";
import { AppSymbol } from "./AppSymbol";
import type { AppSymbolProps } from "./AppSymbol.types";
import { backOr } from "./backNavigation";
import { CupertinoChevron } from "./cupertinoChevron";
import { BAR_SEAM } from "./frost";
import { HeaderEdge } from "./headerEdge";
import { PillHeaderInsetContext } from "./pillHeaderInset";
import { rowDividerWidth } from "./divider";
import { usePressFeedback } from "./pressFeedback";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { font, fontScaleCap, iconSize, radius, space } from "./tokens";
import { FLOATING_SHADOW_TIGHT } from "./floatingShadow";

/**
 * iOS's glass bar, on Android: the page scrolls up under a clear bar and blurs
 * there (see `HeaderEdge`), the title is centred on it bare, and the way back
 * and the page's action each sit on a round button of the composer's own
 * surface (see `ComposerGlass` on Android), where iOS puts them on glass.
 */

/**
 * The way back on a round button of its own at the leading edge, and the title
 * centred on the screen rather than set beside it. The toolbar centres a title
 * over the whole bar, whatever sits at its ends, so an action that arrives late
 * moves nothing. iOS keeps the system's own.
 */
export function pillBackOptions(): NativeStackNavigationOptions {
	return Platform.OS === "android"
		? { headerTitleAlign: "center", headerTitleStyle: { fontFamily: font.semibold, fontSize: TITLE_SIZE }, headerBackVisible: false, headerLeft: () => <HeaderBackPill /> }
		: {};
}

/**
 * A pushed page's bar as the chat's on Android: clear, so the page scrolls up
 * under it, with the title centred on it. Pair it with `pillScreenLayout` on
 * the same stack, which blurs each page under it and tells it how far to hold
 * its content down. iOS keeps the system's bar.
 */
export function pillHeaderOptions(): NativeStackNavigationOptions {
	if (Platform.OS !== "android") return {};
	return {
		...pillBackOptions(),
		headerTransparent: true,
		headerStyle: { backgroundColor: "transparent" },
		headerTitle: ({ children }) => <BarTitle>{children}</BarTitle>,
	};
}

/**
 * The stack's `screenLayout` for `pillHeaderOptions`, on Android: each page,
 * blurred where it passes under the bar. The blur fades into the page over the
 * short seam, no deeper than the room a page leaves above its first row, so
 * nothing reads dimmed at rest. The page learns the bar's height from
 * `useGlassBarInset`.
 */
export const pillScreenLayout: ((props: { children: ReactNode }) => ReactElement) | undefined = Platform.OS === "android"
	? ({ children }) => <PillHeaderScreen>{children}</PillHeaderScreen>
	: undefined;

/**
 * `pillScreenLayout` for a single page in a stack whose other pages keep the
 * stack's own bar, such as New task in the root stack: the page wraps itself.
 * Nothing on iOS.
 */
export function PillHeaderFrame({ children }: { children: ReactNode }) {
	return Platform.OS === "android" ? <PillHeaderScreen>{children}</PillHeaderScreen> : <>{children}</>;
}

function PillHeaderScreen({ children }: { children: ReactNode }) {
	const headerHeight = useHeaderHeight();
	return (
		<PillHeaderInsetContext.Provider value={headerHeight}>
			<HeaderEdge barHeight={headerHeight} tail={BAR_SEAM}>{children}</HeaderEdge>
		</PillHeaderInsetContext.Provider>
	);
}

/** A round button's diameter. */
export const HEADER_PILL_SIZE = 44;

/** iOS's own size for a bar's title. */
const TITLE_SIZE = 17;

/**
 * What the bar keeps clear at each end of the title: a round button, the bar's
 * margin outside it and the gap inside. Held back on both sides, whether or not
 * the page has an action, since a title wider than that is pushed off centre by
 * the back button alone.
 */
const TITLE_SIDE = HEADER_PILL_SIZE + space.lg + space.sm;

function BarTitle({ children }: { children: string }) {
	const styles = useThemedStyles(makeStyles);
	const { width } = useWindowDimensions();
	return <Text accessibilityRole="header" numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.title} style={[styles.title, { maxWidth: width - TITLE_SIDE * 2 }]}>{children}</Text>;
}

/**
 * A page's trailing action under `pillHeaderOptions`, set as the bar's
 * `headerRight`: a native toolbar button would sit on the bar bare, where Back
 * across from it has a surface of its own. Pass a memoised `HeaderPillButton`, or nothing for no action.
 */
export function PillHeaderRight({ children }: { children: ReactElement | null }) {
	const navigation = useNavigation();
	useLayoutEffect(() => {
		navigation.setOptions({ headerRight: children ? () => children : undefined });
		return () => navigation.setOptions({ headerRight: undefined });
	}, [navigation, children]);
	return null;
}

/** The way back, on a round button at the bar's leading end. */
function HeaderBackPill() {
	const t = useTheme();
	const router = useRouter();
	return (
		<HeaderPillButton label="Back" onPress={() => backOr(router)} testID="header-back">
			<CupertinoChevron color={t.textPrimary} size={iconSize.lg} />
		</HeaderPillButton>
	);
}

/** A round button on a surface of its own: the bar's back button, or one action. */
export function HeaderPillButton({
	label,
	onPress,
	icon,
	children,
	disabled = false,
	testID,
}: {
	label: string;
	onPress(): void;
	disabled?: boolean;
	icon?: AppSymbolProps["name"];
	/** Drawn in place of `icon`, for a glyph `AppSymbol` does not have. */
	children?: ReactNode;
	testID?: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled }}
			android_ripple={feedback.android_ripple}
			// The pill is smaller than a touch target; the slop makes up the rest.
			hitSlop={space.xxs}
			disabled={disabled}
			onPress={onPress}
			testID={testID}
			style={({ pressed }) => [styles.surface, styles.round, pressed && feedback.pressed]}
		>
			{/* Disabled dims the glyph alone: faded as a whole, the pill's surface
			    let the rows scrolling under it show through, the very thing the
			    pill is there to stop. */}
			{children ?? (icon ? <AppSymbol name={icon} size={iconSize.xl} color={disabled ? t.textTertiary : t.textPrimary} /> : null)}
		</Pressable>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	surface: {
		height: HEADER_PILL_SIZE,
		borderRadius: radius.pill,
		borderCurve: "continuous",
		overflow: "hidden",
		backgroundColor: t.bgSurface,
		// Android floats the pill on a shadow, as Material does; iOS keeps its rim.
		...(Platform.OS === "android" ? { boxShadow: FLOATING_SHADOW_TIGHT } : { borderWidth: rowDividerWidth, borderColor: t.borderDefault }),
		alignItems: "center",
		justifyContent: "center",
	},
	round: { width: HEADER_PILL_SIZE },
	title: { fontFamily: font.semibold, flexShrink: 1, color: t.textPrimary, fontSize: TITLE_SIZE, lineHeight: 22 },
});
