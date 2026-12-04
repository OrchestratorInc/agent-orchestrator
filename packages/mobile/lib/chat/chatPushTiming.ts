import { useState } from "react";
import { sessionPageOpenedUnderLaunch } from "../launchFrame";
import { useAfterPush } from "../useAfterPush";
import { usePushSettled } from "../usePushSettled";
import type { ConversationSnapshot } from "./types";

/**
 * When the chat page may draw its conversation, judged by how the page opened,
 * so a snapshot arriving or growing later never moves the rule.
 *
 * - Under the launch (the page was opened before the app's first frame: a
 *   launch that reopens the chat it was closed in, a notification, a link): at
 *   once, whenever the conversation arrives. The push began before anything
 *   was on screen, so its slide is over or nearly over when the app first
 *   shows, and holding the transcript for it only delays it. Judged by when
 *   the page was opened, not when this body mounts (see launchFrame).
 * - Pushed with the conversation in memory: the timeline mounts one frame
 *   after the push starts (`useAfterPush`), so the page's frame (header,
 *   composer) commits first and the slide starts at once.
 * - Pushed without it: the page shows "Loading conversation…", and a
 *   conversation that arrives mid-slide (the page saved on the phone, a fast
 *   first read) is held (`holdArrivingSnapshot`) until the slide settles
 *   (`usePushSettled`).
 *
 * The transcript's size does not move the rule. A large one in memory used to
 * wait for the slide as well, on the reasoning that a large mount stalls the
 * slide on the UI thread. The list mounts its four newest rows and then four
 * more per batch whatever the transcript holds, so that cost is the same for
 * every size, and nearly every real transcript counted as large (a page of 50
 * messages carries its tool activity too, well past the 100-row limit).
 *
 * Measured on Release builds, tap to transcript shown (medians of 9, iPhone 17
 * Pro simulator and Android 15 emulator): from memory, iOS 891 → 389 ms and
 * Android 670 → 475 ms; for a transcript with 185 tool activities, 769 →
 * 285 ms and 503 → 365 ms. The push dropped no more frames than waiting did
 * (Android janky frames 19 → 11 and 10 → 12, neither a measurable difference).
 *
 * Drawing a conversation that arrives mid-slide as it arrives was measured too
 * and not kept. It showed the transcript sooner (Android 819 → 574 ms, iOS
 * 768 → 605 ms), but the mount then lands in the middle of the slide, and on
 * Android the push dropped more frames for the long transcript (janky frames
 * 14 → 30, 90th-percentile frame 28 → 34 ms).
 */
export function useChatPushTiming(sessionId: string, snapshot: ConversationSnapshot | undefined): {
	holdArrivingSnapshot: boolean;
	timelineMounted: boolean;
} {
	const pushSettled = usePushSettled();
	const pushed = useAfterPush();
	const [underLaunch] = useState(() => sessionPageOpenedUnderLaunch(sessionId));
	const [inMemory] = useState(() => Boolean(snapshot));
	return {
		holdArrivingSnapshot: !underLaunch && !inMemory && !pushSettled && Boolean(snapshot),
		timelineMounted: underLaunch || pushed,
	};
}
