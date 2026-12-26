import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Gauge } from "@/components/app-icons";
import type { AgentAccount, AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import { useSettings } from "../../hooks/useSettings";
import { agentLabel, otherOpenCode } from "../../lib/agent-options";
import { formatResetTime } from "../../lib/usage-limits";
import { NudgeComposerBand } from "../nudges/Nudges";
import { SwitchAgentOffer, useSwitchableAgents } from "./UsageLimitSwitchHint";

const WARN_PERCENT = 90;

const normalize = (name: string) => name.trim().toLowerCase().replace(/[ _]/g, "-");

function countsModel(window: AgentAccountLimitWindow, model: string | undefined, provider: AgentAccount["provider"] | undefined): boolean {
	if (!window.scope?.trim()) return true;
	const own = normalize(model ?? "");
	return own !== "" && window.scope.split(/[,&/]|\band\b|\bor\b/i).map(normalize).some((part) => part !== "" && (own.includes(part) || (provider === "claude" && part.includes(own))));
}

/** The fullest window that could stop this chat soon. None with extra usage on, which can carry it past the limit. */
export function nearLimitWindow(account: AgentAccount | undefined, model: string | undefined, now: Date): AgentAccountLimitWindow | undefined {
	if (account?.limits?.extraUsage?.enabled) return undefined;
	let fullest: AgentAccountLimitWindow | undefined;
	for (const window of account?.limits?.windows ?? []) {
		if (window.usedPercent < WARN_PERCENT || window.usedPercent >= 100 || !countsModel(window, model, account?.provider)) continue;
		if (window.resetsAt && Date.parse(window.resetsAt) <= now.getTime()) continue;
		if (!fullest || window.usedPercent > fullest.usedPercent) fullest = window;
	}
	return fullest;
}

export function UsageLimitApproaching({ harness, model, account, hostId, onPick }: {
	harness: string;
	model?: string;
	account: AgentAccount | undefined;
	hostId?: string;
	onPick?: (harness: string) => void;
}) {
	const { t, i18n } = useTranslation();
	const { settings } = useSettings(hostId);
	const others = useSwitchableAgents(harness, hostId);
	const [dismissed, setDismissed] = useState<string>();
	const now = new Date();
	const window = nearLimitWindow(account, model, now);
	const key = window && account ? `${account.id}:${window.id}:${window.resetsAt ?? ""}` : undefined;
	if (!window || !key || dismissed === key) return null;

	const agent = agentLabel(harness);
	const percent = Math.floor(window.usedPercent);
	const reset = formatResetTime(window.resetsAt, now, i18n.language);
	const usage = reset
		? t("chat.usageLimit.approachingResets", { agent, percent, time: reset })
		: t("chat.usageLimit.approaching", { agent, percent });
	const fallbacks = settings?.limitAgentFallbacks;
	const next = fallbacks?.filter((id) => id !== harness && id !== otherOpenCode(harness)).map(agentLabel) ?? [];
	const agents = new Intl.ListFormat(i18n.language, { type: "unit" }).format(next);
	const offer = fallbacks?.length === 0 && onPick && others.length > 0;
	const message = settings?.accountHandoff
		? next.length > 0 ? t("chat.usageLimit.approachingAccountFallback", { agent, agents }) : t("chat.usageLimit.approachingAccount", { agent })
		: next.length > 0 ? t("chat.usageLimit.approachingFallback", { agents })
			: offer ? t("chat.usageLimit.approachingNoFallback") : t("chat.usageLimit.approachingWait");
	return (
		<NudgeComposerBand
			tone="warn"
			icon={<Gauge />}
			title={usage}
			message={message}
			actions={offer ? <SwitchAgentOffer agents={others} hostId={hostId} onPick={onPick} /> : undefined}
			onDismiss={() => setDismissed(key)}
			dismissLabel={t("agentSwitch.dismiss")}
		/>
	);
}
