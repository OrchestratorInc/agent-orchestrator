type Item = { id: string; turnId?: string; sequence: number } & (
	| { kind: "message"; role: string; text: string }
	| { kind: "activity"; activityKind: string; detail?: { parentProviderItemId?: string; providerToolName?: string; toolKind?: string; input?: unknown } }
);

function isReply(item: Item): boolean {
	return item.kind === "message" && item.role === "assistant" && item.text.trim() !== "";
}

export function indexSplitReplies(items: readonly Item[]) {
	const starts = new Map<string, number>();
	let previousReply: Item | undefined;
	let reasoning = false;
	for (const item of items) {
		if (item.kind === "activity" && item.activityKind === "reasoning" && item.turnId === previousReply?.turnId &&
			!item.detail?.parentProviderItemId && !item.detail?.providerToolName && !item.detail?.toolKind && !item.detail?.input) {
			reasoning = true;
			continue;
		}
		if (item.turnId && isReply(item)) {
			if (reasoning && previousReply?.turnId === item.turnId) {
				starts.set(item.id, starts.get(previousReply.id) ?? previousReply.sequence);
			}
			previousReply = item;
		} else {
			previousReply = undefined;
		}
		reasoning = false;
	}
	return function replyStartFor(group: readonly Item[]): number | undefined {
		if (!starts.size) return undefined;
		for (let index = group.length - 1; index >= 0; index--) {
			const item = group[index]!;
			if (isReply(item)) return starts.get(item.id);
		}
		return undefined;
	};
}
