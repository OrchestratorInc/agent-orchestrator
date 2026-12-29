import type { ConversationItem } from "../types/conversation";

// claude-agent-acp 0.118.0 wrote a "Remote Control connected" notice as its own
// reply each time a chat woke (#11676). The daemon no longer starts Remote
// Control or keeps the notice; this recognizes the copies saved before that.
// Keep in step with remoteControlNoticeOnly in backend/internal/service/chat.
const NOTICE_START = /^> \*\*(?:Remote Control connected|Could not start Remote Control):\*\* /;

export function isRemoteControlNoticeOnly(text: string): boolean {
	if (!text.includes("Remote Control")) return false;
	let notices = 0;
	let inNotice = false;
	for (const line of text.split("\n")) {
		if (!line.trim()) {
			inNotice = false;
		} else if (NOTICE_START.test(line)) {
			notices++;
			inNotice = true;
		} else if (!inNotice || !line.startsWith(">")) {
			return false;
		}
	}
	return notices > 0;
}

/** The timeline's items without notice-only replies; the same array when there are none. */
export function withoutRemoteControlNotices(items: ConversationItem[]): ConversationItem[] {
	const shown = items.filter((item) => item.kind !== "message" || item.role !== "assistant" || !isRemoteControlNoticeOnly(item.text));
	return shown.length === items.length ? items : shown;
}
