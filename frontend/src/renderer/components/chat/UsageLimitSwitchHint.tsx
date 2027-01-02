import { useTranslation } from "react-i18next";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { useSettings } from "../../hooks/useSettings";
import { otherOpenCode } from "../../lib/agent-options";
import { chatSwitchTargets } from "../../lib/agent-switch-targets";

/**
 * Points a limited chat at the agent picker under it. Resume and a new message
 * both go to the agent picked there, but nothing else on screen says so. Shown
 * only while this host has another agent the chat could move to: installed,
 * and not signed out. A Cloud chat passes `agents`, the ones its account can switch to.
 */
export function UsageLimitSwitchHint({ currentHarness, hostId, agents }: { currentHarness: string; hostId?: string; agents?: ReadonlyArray<{ id: string }> }) {
	const { t } = useTranslation();
	const readiness = useAgentReadinessQuery(!agents, hostId).data?.agents;
	const { settings } = useSettings(hostId);
	const targets = chatSwitchTargets(settings?.chatHarnesses);
	const another = agents ? agents.some((agent) => agent.id !== currentHarness) : readiness?.some((agent) =>
		agent.id !== currentHarness &&
		agent.id !== otherOpenCode(currentHarness) &&
		targets.includes(agent.id) &&
		agent.installation.state === "installed" &&
		agent.authentication.state !== "unauthorized");
	if (!another) return null;
	return (
		<span data-testid="usage-limit-switch-hint" className="text-pretty text-xs text-muted-foreground">
			{t("chat.usageLimit.switchAgent")}
		</span>
	);
}
