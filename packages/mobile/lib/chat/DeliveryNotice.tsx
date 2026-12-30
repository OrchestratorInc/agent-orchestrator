import { InlineBanner } from "../InlineBanner";
import type { useRefreshActions } from "../useRefreshActions";
import { failedSendBanner } from "./pendingSend";
import type { MobileConversation } from "./useConversation";

export function DeliveryNotice({ conversation, reviewer }: {
	conversation: Pick<MobileConversation, "pendingSends" | "completedRetry" | "resolvingSendId" | "retrySend" | "discardSend" | "cancelReviewerSend">;
	reviewer?: Pick<ReturnType<typeof useRefreshActions>, "retry" | "retrying">;
}) {
	const { resolvingSendId, pendingSends } = conversation;
	if (conversation.completedRetry) return null;
	if (resolvingSendId && !pendingSends.some((pending) => pending.id === resolvingSendId)) {
		const sending = pendingSends.some((pending) => pending.state === "sending");
		return <InlineBanner tone="muted" icon="busy" title={sending ? "Sending message…" : "Refreshing conversation…"} accessibilityRole="alert" />;
	}
	return pendingSends.map((pending) => {
		if (resolvingSendId && pending.id !== resolvingSendId) return null;
		const historyOnly = reviewer && pending.restored && pending.hasAttachments;
		if (pending.id === resolvingSendId || (historyOnly && reviewer.retrying)) {
			const title = historyOnly && reviewer.retrying ? "Refreshing history…"
				: pending.state === "waiting" ? "Reconnecting…"
				: pending.state === "sending" ? "Retrying message…"
				: "Checking message delivery…";
			const uploading = reviewer && pending.state === "sending" && pending.attachments?.length;
			return <InlineBanner key={pending.id} tone="muted" icon="busy" title={title} accessibilityRole="alert" {...(uploading ? { action: "Cancel", actionLabel: "Cancel sending the photo", onPress: conversation.cancelReviewerSend } : {})} />;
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
