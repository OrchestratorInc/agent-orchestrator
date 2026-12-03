import { Platform, TurboModuleRegistry } from "react-native";

/**
 * Has iOS set up Sentry's native module while the main thread is idle.
 *
 * Sentry's JS looks the module up as it is imported, although this app keeps
 * native capture off (`enableNative: false` in sentry.ts). iOS builds that
 * module on the main thread, and the import lands just after the app's first
 * commit, when the main thread is busiest drawing it: the JS thread stood
 * still for about 110 ms waiting, with the saved board, the route restore and
 * the first frame's rows queued behind it. Asked for as the bundle loads, with
 * the main thread free, the same set-up is a hop.
 *
 * Android builds its modules off the main thread and has no such wait.
 */
export function warmSentryNative(): void {
	if (Platform.OS !== "ios") return;
	try {
		TurboModuleRegistry.get("RNSentry");
	} catch {
		// A build without the module: Sentry's own lookup finds the same nothing.
	}
}
