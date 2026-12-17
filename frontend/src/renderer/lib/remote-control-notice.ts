// claude-agent-acp 0.118.0 wrote a "Remote Control connected" notice into the
// reply each time a chat woke (#11676). The daemon no longer starts Remote
// Control or keeps the notice; this hides the copies saved before that.
const NOTICE_BLOCK = /(^|\n)[ \t]*> \*\*(?:Remote Control connected|Could not start Remote Control):\*\* [^\n]*(?:\n[ \t]*>[^\n]*)*/g;

export function withoutRemoteControlNotices(text: string): string {
	if (!text.includes("Remote Control")) return text;
	const stripped = text.replace(NOTICE_BLOCK, "$1");
	return stripped === text ? text : stripped.replace(/\n{3,}/g, "\n\n").trim();
}
