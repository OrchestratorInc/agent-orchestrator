import { Platform, TurboModuleRegistry } from "react-native";

/**
 * Native modules iOS builds on the main thread, and that the app first asks
 * for while the main thread is busiest.
 *
 * iOS sets such a module up on the main thread the first time JS asks for it,
 * and the JS thread stands still until that is done. Asked for while the main
 * thread is drawing, it waits for the drawing to finish, with everything else
 * in JS queued behind it:
 *
 * - `RNSentry`: Sentry's JS looks it up as it is imported, although this app
 *   keeps native capture off (`enableNative: false` in sentry.ts). The import
 *   lands just after the app's first commit: about 110 ms of standstill before
 *   the first frame's rows.
 * - `AOImagePaste`: the chat composer's module. On a launch that reopens a
 *   chat it was first asked for as the transcript mounted: about 315 ms in
 *   which the transcript was rendered and nothing could show it.
 *
 * (iPhone 17 Pro simulator, Release.) A module that needs this and is first
 * used during a launch belongs in this list.
 */
const MODULES = ["RNSentry", "AOImagePaste"];

/**
 * Has iOS set those modules up as the bundle loads, when the main thread is
 * idle and the same set-up is a hop. Android builds its modules off the main
 * thread and has no such wait.
 */
export function warmMainQueueModules(): void {
	if (Platform.OS !== "ios") return;
	for (const name of MODULES) {
		try {
			TurboModuleRegistry.get(name);
		} catch {
			// A build without the module: its own lookup finds the same nothing.
		}
	}
}
