import { InlineBanner } from "../InlineBanner";
import type { useRefreshActions } from "../useRefreshActions";
import { failedSendBanner } from "./pendingSend";
import type { MobileConversation } from "./useConversation";

export function DeliveryNotice({ conversation, reviewer }: {
	conversation: Pick<MobileConversation, "pendingSends" | "resolvingSendId" | "retrySend" | "discardSend">;
	reviewer?: Pick<ReturnType<typeof useRefreshActions>, "retry" | "retrying">;
}) {
	return conversation.pendingSends.map((pending) => {
		const historyOnly = reviewer && pending.restored && pending.hasAttachments;
		if (pending.id === conversation.resolvingSendId || (historyOnly && reviewer.retrying)) {
			const title = historyOnly && reviewer.retrying ? "Refreshing history…"
				: pending.state === "waiting" ? "Reconnecting…"
				: pending.state === "sending" ? "Retrying message…"
				: "Checking message delivery…";
			return <InlineBanner key={pending.id} tone="muted" icon="busy" title={title} accessibilityRole="alert" />;
		}
		if (reviewer ? pending.state !== "failed" : !failedSendBanner(pending)) return null;
		return <InlineBanner
			key={pending.id}
			tone="warning"
			icon="warning"
			title="Couldn’t confirm delivery"
			body={pending.error}
			accessibilityRole="alert"
			action={historyOnly ? "Refresh history" : "Retry"}
			actionLabel={historyOnly ? "Refresh review history" : "Retry original message"}
			secondary="Discard"
			secondaryLabel="Discard the failed message"
			onPress={() => void (historyOnly ? reviewer.retry() : conversation.retrySend(pending.id)).catch(() => {})}
			onSecondary={() => void conversation.discardSend(pending.id).catch(() => {})}
		/>;
	});
}
