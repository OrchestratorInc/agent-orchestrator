import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotRowWork } from "../lib/bot-row-work";
import { BOT_SEND_HOLD_MS, useBotCall } from "./chat/BotWorkingBubble";
import { activityWorkingPhrase, stepInProgress } from "./chat/ChatTimelineItems";
import { WorkingSweep } from "./chat/WorkingSweep";

/** The chat's live words for an orchestrator's row; none while it only thinks, when the last message stays. */
export function useBotRowWords(work: BotRowWork | undefined, sentAt: number): string | undefined {
	const { t } = useTranslation();
	const steps = work?.steps ?? [];
	const live = steps.findLast(stepInProgress);
	const call = useBotCall(steps, live);
	const holdUntil = sentAt + BOT_SEND_HOLD_MS;
	const [, setTick] = useState(0);
	const left = holdUntil - Date.now();
	const held = Boolean(work) && left > 0 && left <= BOT_SEND_HOLD_MS;
	useEffect(() => {
		if (!held) return;
		const timer = window.setTimeout(() => setTick((tick) => tick + 1), Math.max(0, holdUntil - Date.now()) + 20);
		return () => window.clearTimeout(timer);
	}, [held, holdUntil]);
	if (work?.compacting) return t("chat.compaction.running");
	if (!work || held) return undefined;
	const finishedWait = call && !stepInProgress(call) && activityWorkingPhrase(call) === "waiting";
	const step = finishedWait ? live : (call ?? live);
	const phrase = step && activityWorkingPhrase(step);
	if (!phrase || phrase === "thinking") return undefined;
	return work.planStep ?? t(`bots.working.${phrase}`);
}

export function BotRowWords({ text }: { text: string }) {
	return (
		<span className="chat-working-sweep-host block truncate" data-orchestrator-work="">
			<span>{text}</span>
			<WorkingSweep text={text} />
		</span>
	);
}
