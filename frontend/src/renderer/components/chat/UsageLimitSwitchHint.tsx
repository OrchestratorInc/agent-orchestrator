import { useTranslation } from "react-i18next";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { useSettings } from "../../hooks/useSettings";
import { agentLabel, otherOpenCode } from "../../lib/agent-options";
import { withOneOpenCode } from "../../lib/agent-select-options";
import { chatSwitchTargets } from "../../lib/agent-switch-targets";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { Button } from "../ui/button";

const OFFERED_AGENTS = 2;

export function useSwitchableAgents(currentHarness: string, hostId?: string): string[] {
	const readiness = useAgentReadinessQuery(true, hostId).data?.agents;
	const { settings } = useSettings(hostId);
	const usable = new Set(withOneOpenCode(readiness ?? []).filter((agent) =>
		agent.id !== currentHarness &&
		agent.id !== otherOpenCode(currentHarness) &&
		agent.installation.state === "installed" &&
		agent.authentication.state !== "unauthorized").map((agent) => agent.id));
	return chatSwitchTargets(settings?.chatHarnesses).filter((id) => usable.has(id));
}

export function SwitchAgentOffer({ agents, hostId, onPick }: { agents: readonly string[]; hostId?: string; onPick: (harness: string) => void }) {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	return (
		<>
			{agents.slice(0, OFFERED_AGENTS).map((id) => (
				<Button key={id} type="button" size="xs" variant="secondary" onClick={() => onPick(id)}>
					<AgentAvatar provider={id} className="size-icon-xs" decorative />
					{t("chat.usageLimit.switchTo", { agent: agentLabel(id) })}
				</Button>
			))}
			{hostId ? null : (
				<Button type="button" size="xs" variant="link" onClick={() => openGlobalSettings("general", { focusSetting: t("settings.limitAgentFallback.label") })}>
					{t("chat.usageLimit.setUpFallback")}
				</Button>
			)}
		</>
	);
}

/**
 * Points a limited chat at the agent picker under it. Resume and a new message
 * both go to the agent picked there, but nothing else on screen says so. Shown
 * only while this host has another agent the chat could move to: installed,
 * and not signed out.
 */
export function UsageLimitSwitchHint({ currentHarness, hostId, onPick }: {
	currentHarness: string;
	hostId?: string;
	onPick?: (harness: string) => void;
}) {
	const { t } = useTranslation();
	const { settings } = useSettings(hostId);
	const others = useSwitchableAgents(currentHarness, hostId);
	if (others.length === 0) return null;
	// Absent, not empty, on a daemon that predates the setting.
	if (settings?.limitAgentFallbacks?.length !== 0 || !onPick) {
		return (
			<span data-testid="usage-limit-switch-hint" className="text-pretty text-xs text-muted-foreground">
				{t("chat.usageLimit.switchAgent")}
			</span>
		);
	}
	return (
		<div data-testid="usage-limit-switch-hint" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
			<span className="text-pretty text-xs text-muted-foreground">{t("chat.usageLimit.noFallback")}</span>
			<SwitchAgentOffer agents={others} hostId={hostId} onPick={onPick} />
		</div>
	);
}
