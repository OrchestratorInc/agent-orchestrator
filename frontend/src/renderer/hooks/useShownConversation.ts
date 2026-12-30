import { useMemo } from "react";
import { daemonTurnIds } from "../components/chat/background-turns";
import { useWorkerUpdateIndex } from "../components/chat/WorkerUpdates";
import { chatSinceMove } from "../lib/bot-chat";
import { withoutRemoteControlNotices } from "../lib/remote-control-notice";
import type { ConversationItem, ConversationSnapshot } from "../types/conversation";

export function useShownConversation(
	snapshot: ConversationSnapshot | undefined,
	{ itemFilter, movedAt, orchestratorV2 }: {
		itemFilter?: (items: ConversationItem[]) => ConversationItem[];
		movedAt?: string;
		orchestratorV2: boolean;
	},
) {
	const items = snapshot?.items;
	const sinceMove = useMemo(() => (movedAt && items ? chatSinceMove(items, movedAt) : undefined), [items, movedAt]);
	const shownItems = useMemo(() => {
		if (!items) return undefined;
		const visible = withoutRemoteControlNotices(sinceMove ?? items);
		return itemFilter ? itemFilter(visible) : visible;
	}, [itemFilter, items, sinceMove]);
	const wakeTurnIds = useMemo(() => (itemFilter && snapshot ? daemonTurnIds(snapshot, orchestratorV2) : undefined), [itemFilter, orchestratorV2, snapshot]);
	const hiddenWorkerReports = useWorkerUpdateIndex(itemFilter ? items : undefined);
	return { shownItems, startsAtMove: sinceMove !== undefined, wakeTurnIds, hiddenWorkerReports };
}
