import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollText } from "@/components/app-icons";
import { usePromptCache } from "../../hooks/usePromptCache";
import { formatTokenCount } from "../../lib/format-token-count";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";

// Dismissals last until the agent's next request; the set covers pane remounts.
const dismissedRequests = new Set<string>();

/**
 * Floating row attached to the top edge of the chat composer, offered once the
 * agent's prompt cache has expired over a context at or above its idle
 * compaction threshold: the next message would send all of it again, so
 * compacting first costs less. Self-gating, so chat surfaces can mount it
 * unconditionally.
 */
export function PromptCacheCompactRow({
	sessionId,
	hostId,
	enabled,
	refreshKey,
	onCompact,
}: {
	sessionId: string;
	hostId?: string;
	/** The chat is live, idle and open to new work. */
	enabled: boolean;
	/** Changes when the conversation does, so the cache is read again. */
	refreshKey: string;
	onCompact: () => Promise<unknown>;
}) {
	const { t } = useTranslation();
	const status = usePromptCache(sessionId, hostId, enabled, refreshKey);
	const [, setDismissals] = useState(0);
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const requestKey = `${hostId ?? "local"}:${sessionId}:${status?.requestId ?? ""}`;
	if (!status?.offerCompact || !status.requestId || dismissedRequests.has(requestKey)) return null;

	const dismiss = () => {
		dismissedRequests.add(requestKey);
		setDismissals((count) => count + 1);
	};
	const tokens = formatTokenCount(status.contextTokens).replace(/ tok$/, "");
	const message = t("chat.promptCache.expired", { tokens });
	return (
		<section aria-label={message} className="chat-composer-tasks">
			<div className="flex h-8 min-w-0 items-center gap-2">
				<ScrollText aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
				{failed ? (
					<span role="alert" className="min-w-0 flex-1 truncate text-xs text-destructive">
						{t("contextMeter.compactFailed")}
					</span>
				) : (
					<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={message}>
						{message}
					</span>
				)}
				<Button
					type="button"
					size="xs"
					variant="secondary"
					className="shrink-0"
					disabled={pending}
					onClick={async () => {
						setPending(true);
						setFailed(false);
						try {
							await onCompact();
							dismiss();
						} catch {
							setFailed(true);
						} finally {
							setPending(false);
						}
					}}
				>
					{pending ? t("contextMeter.compacting") : t("contextMeter.compactNow")}
				</Button>
				<CloseButton size="icon-xs" className="shrink-0" aria-label={t("chat.promptCache.dismiss")} onClick={dismiss} />
			</div>
		</section>
	);
}
