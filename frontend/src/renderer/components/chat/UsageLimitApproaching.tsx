import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Gauge } from "@/components/app-icons";
import type { AgentAccount, AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { useSettings } from "../../hooks/useSettings";
import { agentLabel } from "../../lib/agent-options";
import { formatResetTime } from "../../lib/usage-limits";
import { NudgeComposerBand } from "../nudges/Nudges";
import { SwitchAgentOffer, useSwitchableAgents } from "./UsageLimitSwitchHint";

/** How full a limit window gets before the chat warns that its agent is about to stop. */
export const USAGE_LIMIT_WARN_PERCENT = 90;

/** The fullest of an account's windows that is near its limit but not at it, with its reset still ahead. */
export function nearLimitWindow(account: AgentAccount | undefined, now: Date): AgentAccountLimitWindow | undefined {
	let fullest: AgentAccountLimitWindow | undefined;
	for (const window of account?.limits?.windows ?? []) {
		if (window.usedPercent < USAGE_LIMIT_WARN_PERCENT || window.usedPercent >= 100) continue;
		if (window.resetsAt && Date.parse(window.resetsAt) <= now.getTime()) continue;
		if (!fullest || window.usedPercent > fullest.usedPercent) fullest = window;
	}
	return fullest;
}

/**
 * Warns above the chat box while the account this chat's agent runs on is
 * close to a usage limit, before a request is refused. Only agents whose
 * accounts report their usage (Claude Code, Codex, Antigravity) can warn;
 * every other agent is first heard of at the limit itself.
 *
 * With fallback agents set it lists them in the order AO tries them. It names no
 * single destination: an agent that cannot take the chat by then is passed over.
 * With none it offers to pick another agent now, and to set the list up.
 * Dismissed until that window resets; another window, or the next period of
 * this one, warns again.
 */
export function UsageLimitApproaching({ harness, account, hostId, onPick }: {
	harness: string;
	account: AgentAccount | undefined;
	hostId?: string;
	/** Picks the agent this chat moves to with its next message. */
	onPick?: (harness: string) => void;
}) {
	const { t, i18n } = useTranslation();
	const { settings } = useSettings(hostId);
	const others = useSwitchableAgents(harness, hostId);
	const [dismissed, setDismissed] = useState<string>();
	const now = new Date();
	const window = nearLimitWindow(account, now);
	const key = window && account ? `${account.id}:${window.id}:${window.resetsAt ?? ""}` : undefined;
	if (!window || !key || dismissed === key) return null;

	const agent = agentLabel(harness);
	const percent = Math.floor(window.usedPercent);
	const reset = formatResetTime(window.resetsAt, now, i18n.language);
	const usage = reset
		? t("chat.usageLimit.approachingResets", { agent, percent, time: reset })
		: t("chat.usageLimit.approaching", { agent, percent });
	const fallbacks = settings?.limitAgentFallbacks;
	const next = fallbacks?.filter((id) => id !== harness).map(agentLabel) ?? [];
	const offer = fallbacks?.length === 0 && onPick && others.length > 0;
	return (
		<NudgeComposerBand
			tone="warn"
			icon={<Gauge />}
			title={usage}
			message={next.length > 0 ? t("chat.usageLimit.approachingFallback", { agents: new Intl.ListFormat(i18n.language, { type: "unit" }).format(next) }) : offer ? t("chat.usageLimit.approachingNoFallback") : t("chat.usageLimit.approachingWait")}
			actions={offer ? <SwitchAgentOffer agents={others} hostId={hostId} onPick={onPick} /> : undefined}
			onDismiss={() => setDismissed(key)}
			dismissLabel={t("agentSwitch.dismiss")}
		/>
	);
}
