import { useTranslation } from "react-i18next";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { useSettings } from "../../hooks/useSettings";
import { agentLabel, otherOpenCode } from "../../lib/agent-options";
import { withOneOpenCode } from "../../lib/agent-select-options";
import { chatSwitchTargets } from "../../lib/agent-switch-targets";
import { useUiStore } from "../../stores/ui-store";
import { AgentAvatar } from "../AgentAvatar";
import { Button } from "../ui/button";

/** How many agents a hint offers to switch to in one click. The picker below has the rest. */
const OFFERED_AGENTS = 2;

/**
 * The agents a chat on currentHarness could move to on its host, in the
 * picker's order: installed, not signed out, and able to run in Chat. Empty
 * until the host's agents are known.
 */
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

/**
 * One click to pick an agent for this chat, for the first agents that could
 * take it, and on this computer a way to set the fallback list so the next
 * limit switches by itself. Picking never switches on its own: the chat moves
 * when the user resumes or sends.
 */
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
			{/* The setting lives on this computer's daemon; a remote host's has its own. */}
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
 *
 * With no fallback agents set, the daemon cannot switch the chat on its own,
 * so the hint asks instead: see SwitchAgentOffer.
 */
export function UsageLimitSwitchHint({ currentHarness, hostId, onPick }: {
	currentHarness: string;
	hostId?: string;
	/** Picks the agent this chat resumes on, as the picker below does. */
	onPick?: (harness: string) => void;
}) {
	const { t } = useTranslation();
	const { settings } = useSettings(hostId);
	const others = useSwitchableAgents(currentHarness, hostId);
	if (others.length === 0) return null;
	// An empty list, not an absent one: a daemon that predates the setting has nothing to set up.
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
