import { useState } from "react";
import { launchFrameShown } from "../launchFrame";
import { useAfterPush } from "../useAfterPush";

/**
 * When the chat page may mount its transcript.
 *
 * - Under the launch (the app's first frame is not drawn yet: a launch that
 *   reopens the chat it was closed in, a notification, a link): at once. Nothing
 *   slides, and no `transitionEnd` ever arrives to wait for.
 * - Pushed: one frame after the push starts (`useAfterPush`), so the page's
 *   frame (header, composer) commits first and the slide starts at once.
 *
 * The transcript's size does not move the rule, and a conversation that arrives
 * mid-slide (the page saved on the phone, a fast first read) is drawn as it
 * arrives. Both used to wait for the slide to end, on the reasoning that a
 * large mount stalls the slide on the UI thread. The list mounts its four
 * newest rows and then four more per batch whatever the transcript holds, so
 * that cost is the same for every size, and the wait was most of what opening a
 * chat took: nearly every real transcript counted as large (a page of 50
 * messages carries its tool activity too, well past the 100-row limit).
 *
 * Measured on Release builds, tap to transcript laid out (medians): iOS 698 →
 * 246 ms from the saved page and 648 → 214 ms from memory; Android 746 → 360 ms
 * and 406 → 189 ms, with fewer janky frames and fewer slow UI-thread frames
 * over the push than waiting gave (the pop-in after the slide was the jank).
 * The same held for a transcript with 185 tool activities.
 */
export function useChatPushTiming(): boolean {
	const pushed = useAfterPush();
	const [underLaunch] = useState(() => !launchFrameShown());
	return underLaunch || pushed;
}
