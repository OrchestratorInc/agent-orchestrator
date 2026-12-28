import { Stack, useRouter } from "expo-router";
import { useMemo } from "react";
import { Platform } from "react-native";
import { backOr } from "./backNavigation";
import { toolbarIcon } from "./toolbarIcon";

const BACK_ICON = toolbarIcon("back");

/**
 * The back button for the first page of a stack pushed over the board:
 * Settings, Notifications, Pull Requests. Each holds a stack of its own, and
 * UIKit draws a back button only for a page with another under it in the same
 * navigation controller, so on iOS these pages would show none. Android's
 * react-native-screens draws one from the parent stack itself, so this adds
 * nothing there.
 *
 * A bar button item, as the system's own is: the system's chevron in the
 * bar's tint on its glass circle, placed wherever iOS puts a bar's buttons.
 * On a foldable's cover screen that is the column down the right edge, beside
 * every other page's Back; a custom view stayed behind at the top left.
 * It pops the page with the same push transition run backwards.
 */
export function StackRootBack() {
	const router = useRouter();
	return useMemo(() => (Platform.OS === "ios" ? (
		<Stack.Toolbar placement="left">
			<Stack.Toolbar.Button icon={BACK_ICON} accessibilityLabel="Back" onPress={() => backOr(router)} />
		</Stack.Toolbar>
	) : null), [router]);
}
