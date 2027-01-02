import { useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { ConversationUsageSheet } from "../../lib/chat/ConversationUsageSheet";
import { readChatSheet, releaseChatSheet, type ConversationUsageEntry } from "../../lib/chat/chatSheetRegistry";
import { useSheetEntryPresent } from "../../lib/chat/useSheetEntryPresent";

export default function ConversationUsageRoute() {
	const { sheetKey } = useLocalSearchParams<{ sheetKey?: string }>();
	const entry = readChatSheet(sheetKey);
	const usageEntry = entry?.kind === "conversation-usage" ? entry : undefined;
	useEffect(() => () => releaseChatSheet(sheetKey), [sheetKey]);
	useSheetEntryPresent(Boolean(usageEntry));
	return usageEntry ? <LiveUsage key={sheetKey} entry={usageEntry} /> : null;
}

function LiveUsage({ entry }: { entry: ConversationUsageEntry }) {
	const [snapshot, setSnapshot] = useState(entry.snapshot);
	useEffect(() => entry.subscribeSnapshot(setSnapshot), [entry]);
	return <ConversationUsageSheet sessionTitle={entry.sessionTitle} snapshot={snapshot} />;
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
