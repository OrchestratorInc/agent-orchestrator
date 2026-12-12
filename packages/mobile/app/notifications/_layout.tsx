import { Stack } from "expo-router";
import { pillHeaderOptions, pillScreenLayout } from "../../lib/headerPill";
import { GLASS_HEADER_OPTIONS, stackScreenOptions } from "../../lib/stackScreenOptions";
import { duoScreenLayout } from "../../lib/LayoutMetricsProvider";
import { useTheme } from "../../lib/ThemeProvider";

/**
 * Notifications' own stack, holding just its page. The root stack pushes it
 * with no header of its own, so the page's title, its back button and its
 * Clear all item come from this stack's bar.
 *
 * The bar is Settings' bar: an inline title, and on iOS 26 a clear bar the
 * list scrolls under.
 */
export default function NotificationsLayout() {
	const t = useTheme();
	return (
		<Stack screenOptions={{ ...stackScreenOptions(t), ...GLASS_HEADER_OPTIONS, ...pillHeaderOptions() }} screenLayout={pillScreenLayout ?? duoScreenLayout}>
			<Stack.Screen name="index" options={{ title: "Notifications" }} />
		</Stack>
	);
}
