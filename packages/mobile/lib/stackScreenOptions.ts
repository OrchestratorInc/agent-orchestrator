import type { NativeStackNavigationOptions } from "expo-router";
import { Platform } from "react-native";
import type { Theme } from "./theme";
import { headerBackOptions } from "./headerBack";
import { font } from "./tokens";

/**
 * iOS 26 draws a navigation bar as Liquid Glass with a scroll-edge blur under
 * it. A page that lays its scroll view out under a clear bar (`headerTransparent`
 * with no `headerStyle`) gets that blur instead of a painted slab.
 */
export const SYSTEM_GLASS_HEADER = Platform.OS === "ios" && parseInt(String(Platform.Version), 10) >= 26;

/**
 * A page that scrolls up under the clear glass bar on iOS 26 and later. The
 * blur under it is the soft scroll-edge effect on every scroll view (see
 * `plugins/withIosSoftScrollEdge`); the page insets its own content (see
 * `useGlassBarInset`).
 */
export const GLASS_HEADER_OPTIONS: NativeStackNavigationOptions | null = SYSTEM_GLASS_HEADER
	? { headerTransparent: true, headerStyle: undefined }
	: null;

/**
 * `unstable_nativeProps` as react-native-screens reads it: the stack spreads
 * it onto each page's `ScreenStackItem`, whose `unstable_safeAreaEdges` the
 * navigator's own option types leave out.
 */
type SafeAreaNativeProps = NonNullable<NativeStackNavigationOptions["unstable_nativeProps"]> & {
	unstable_safeAreaEdges?: { left?: boolean; right?: boolean };
};

function sideSafeArea(inset: boolean): NativeStackNavigationOptions {
	if (Platform.OS !== "ios") return {};
	const unstable_nativeProps: SafeAreaNativeProps = { unstable_safeAreaEdges: { left: inset, right: inset } };
	return { unstable_nativeProps };
}

/**
 * A page that only holds another navigator: the tabs, and the stacks pushed
 * over the board. It keeps its full width, so the tab bar stays in the column
 * iOS gives it, and the inner stack's own pages take the sides' inset (see
 * `stackScreenOptions`).
 */
export function navigatorHostOptions(): NativeStackNavigationOptions {
	return sideSafeArea(false);
}

/**
 * The native-stack defaults every stack in the app shares: the root stack and
 * any stack nested in it (a tab's, Settings'). Spread them first and add what a
 * stack needs on top, so each one pushes, tints and titles its pages the same
 * way.
 *
 * Android pushes with `ios_from_right`, the same slide iOS's UIKit push makes.
 * Left on the default, Android ran react-native-screens' "default" transition:
 * an 83ms fade with a 10% nudge (a quick scale on older versions), which read
 * as the page appearing in place rather than being pushed. iOS keeps the
 * platform's own push.
 *
 * The bar is painted in the page's own background rather than the navigation
 * theme's `card` surface, so the header reads as part of the page instead of a
 * separate slab; on Android that is Material's top app bar at rest. It stays
 * opaque: the page is laid out below the bar, and a clear bar showed the page
 * underneath through it for the length of every push and pop, such as the
 * board's own header behind a session's back button. A large-title page
 * spreads `largeTitleScreenOptions()` on top.
 *
 * A page keeps its content clear of the bars at the screen's sides. iOS 27 on
 * a foldable iPhone's cover screen stands the status bar, the navigation
 * bar's buttons and the tab bar in a column down the right edge, and reports
 * the column as the page's right safe area. React Native laid pages out under
 * it, so rows' trailing times, cards' buttons and chat bubbles sat beneath
 * Back, Settings and the clock. react-native-screens wraps every page from
 * iOS 26 in a native view inset by the page's own safe area, the top only by
 * default; the sides join it here. Elsewhere the sides' safe area is 0 in
 * portrait, so nothing moves.
 */
export function stackScreenOptions(t: Theme): NativeStackNavigationOptions {
	return {
		...(Platform.OS === "android" ? { animation: "ios_from_right" as const } : null),
		headerStyle: { backgroundColor: t.bgBase },
		// The app's tint: the system back button and every native header item
		// draw in it, as bar buttons do in any app on either platform.
		headerTintColor: t.accent,
		// iOS: the system face at a heavy weight, as a navigation title is
		// the platform's chrome. Android: the app's family at Material's title
		// size; Roboto at a heavy weight read as a borrowed iOS bar, and the face
		// is the one place the top app bar can carry the app's character.
		headerTitleStyle: Platform.OS === "android"
			? { fontFamily: font.semibold, fontSize: 20 }
			: { fontSize: 17, fontWeight: "800" },
		headerShadowVisible: false,
		headerBackButtonDisplayMode: "minimal",
		// Android takes iOS's back chevron rather than Material's arrow.
		...headerBackOptions(),
		contentStyle: { backgroundColor: t.bgBase },
		...sideSafeArea(true),
	};
}

/**
 * A large-title page's header, spread over `stackScreenOptions`: the board
 * tabs' roots. iOS only; Android has no large title and keeps its top app bar.
 *
 * iOS 26 hides a large title drawn over a set background, so there the bar
 * keeps none: native-stack makes it transparent, and the system's scroll-edge
 * effect keeps the collapsed title legible over the list. Earlier versions have
 * no such effect, so their bar keeps the page's own colour. A large-title bar is
 * translucent either way and the page is laid out under it, so its first view
 * must be the scroll view, with `contentInsetAdjustmentBehavior="automatic"`;
 * that is also the view the title collapses with.
 */
export function largeTitleScreenOptions(): NativeStackNavigationOptions {
	if (Platform.OS !== "ios") return {};
	return {
		headerLargeTitleEnabled: true,
		...(parseInt(String(Platform.Version), 10) >= 26 ? { headerStyle: undefined } : null),
		headerLargeTitleShadowVisible: false,
		headerLargeTitleStyle: { fontWeight: "800" },
	};
}
