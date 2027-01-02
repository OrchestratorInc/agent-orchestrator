import { ArrowDown, ArrowUp, Info, X } from "@/components/app-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useCloudUsageLimitHandoff } from "../../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../../lib/agent-options";
import { AgentAvatar } from "../../AgentAvatar";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { SettingsOptionMenu } from "../SettingsOptionMenu";
import { HarnessDetailRow } from "./harness-ui";

export function CloudUsageLimitRows({ movesAccounts }: { movesAccounts: boolean }) {
	const { t } = useTranslation();
	const { setting, change, saving, error } = useCloudUsageLimitHandoff();
	if (!setting) return null;
	const chosen = setting.fallbackAgents;
	const remaining = setting.agents.filter(({ agent }) => !chosen.includes(agent));
	const move = (index: number, by: number) => {
		const next = [...chosen];
		next.splice(index + by, 0, ...next.splice(index, 1));
		change({ fallbackAgents: next });
	};
	return <>
		{movesAccounts ? <HarnessDetailRow label={<Explained info={t("settings.agentAccounts.handoffCloudDescription")}>{t("settings.agentAccounts.handoff")}</Explained>}>
			<Switch
				aria-label={t("settings.agentAccounts.handoff")}
				checked={setting.accountHandoff}
				disabled={saving}
				onCheckedChange={(accountHandoff) => change({ accountHandoff })}
			/>
		</HarnessDetailRow> : null}
		{setting.agents.length > 0 ? <HarnessDetailRow label={<Explained info={t("settings.agentAccounts.fallback.cloudDescription")}>{t("settings.agentAccounts.fallback.label")}</Explained>}>
			<SettingsOptionMenu
				aria-label={t("settings.agentAccounts.fallback.add")}
				value=""
				placeholder={t(remaining.length === 0 ? "settings.agentAccounts.fallback.noneLeft" : chosen.length > 0 ? "settings.agentAccounts.fallback.addAnother" : "settings.agentAccounts.fallback.add")}
				options={remaining.map(({ agent }) => ({ value: agent, label: agentLabel(agent) }))}
				onChange={(agent) => { if (agent) change({ fallbackAgents: [...chosen, agent] }); }}
				disabled={saving || remaining.length === 0}
			/>
		</HarnessDetailRow> : null}
		{chosen.map((agent, index) => {
			const name = agentLabel(agent);
			const unavailable = setting.agents.find((entry) => entry.agent === agent)?.unavailable;
			return <HarnessDetailRow
				key={agent}
				label={<span className="inline-flex items-center gap-2">
					<AgentAvatar provider={agent} className="size-icon-md" decorative />
					{t("settings.agentAccounts.fallback.entry", { position: index + 1, agent: name })}
				</span>}
				description={unavailable ? t(unavailable === "api_key_only" ? "settings.agentAccounts.fallback.apiKeyOnly" : "settings.agentAccounts.fallback.signedOut") : undefined}
			>
				<span className="flex items-center gap-1">
					<IconAction label={t("settings.agentAccounts.fallback.moveUp", { agent: name })} disabled={saving || index === 0} onClick={() => move(index, -1)}><ArrowUp aria-hidden="true" /></IconAction>
					<IconAction label={t("settings.agentAccounts.fallback.moveDown", { agent: name })} disabled={saving || index === chosen.length - 1} onClick={() => move(index, 1)}><ArrowDown aria-hidden="true" /></IconAction>
					<IconAction label={t("settings.agentAccounts.fallback.remove", { agent: name })} disabled={saving} onClick={() => change({ fallbackAgents: chosen.filter((entry) => entry !== agent) })}><X aria-hidden="true" /></IconAction>
				</span>
			</HarnessDetailRow>;
		})}
		{error ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{error}</p> : null}
	</>;
}

function Explained({ info, children }: { info: string; children: string }) {
	const { t } = useTranslation();
	return <span className="inline-flex items-center gap-1.5">
		{children}
		<Tooltip>
			<TooltipTrigger asChild>
				<Button type="button" size="icon-xs" variant="quiet" aria-label={t("settings.agentAccounts.problemDetails")}><Info className="size-icon-sm" aria-hidden="true" /></Button>
			</TooltipTrigger>
			<TooltipContent className="max-w-sm">{info}</TooltipContent>
		</Tooltip>
	</span>;
}

function IconAction({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: ReactNode }) {
	return <Tooltip>
		<TooltipTrigger asChild>
			<Button type="button" size="icon-sm" variant="quiet" aria-label={label} disabled={disabled} onClick={onClick}>{children}</Button>
		</TooltipTrigger>
		<TooltipContent>{label}</TooltipContent>
	</Tooltip>;
}
