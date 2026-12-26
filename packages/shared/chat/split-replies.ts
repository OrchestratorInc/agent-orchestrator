type Item = { turnId?: string; sequence: number } & (
	| { kind: "message"; role: string; text: string }
	| { kind: "activity"; activityKind: string; detail?: { parentProviderItemId?: string; providerToolName?: string; toolKind?: string; input?: unknown } }
);

export function splitReplyStarts(items: readonly Item[]): Map<string, number> {
	const starts = new Map<string, number>();
	let previousReply: Item | undefined;
	let reasoning = false;
	for (const item of items) {
		if (item.kind === "activity" && item.activityKind === "reasoning" && item.turnId === previousReply?.turnId &&
			!item.detail?.parentProviderItemId && !item.detail?.providerToolName && !item.detail?.toolKind && !item.detail?.input) {
			reasoning = true;
			continue;
		}
		if (item.kind === "message" && item.role === "assistant" && item.turnId && item.text.trim()) {
			if (reasoning && previousReply?.turnId === item.turnId) {
				starts.set(item.turnId, starts.get(item.turnId) ?? previousReply.sequence);
			} else {
				starts.delete(item.turnId);
			}
			previousReply = item;
		} else {
			previousReply = undefined;
		}
		reasoning = false;
	}
	return starts;
}
