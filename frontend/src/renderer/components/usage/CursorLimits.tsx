import type { ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { agentLabel } from "../../lib/agent-options";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpAgentAccount } from "../../lib/cloud-cp";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { Button } from "../ui/button";

const CURSOR_USAGE_URL = "https://cursor.com/dashboard?tab=usage";

export function CursorLimitsNote({ className }: { className?: string }) {
	return (
		<p className={cn("text-xs text-muted-foreground", className)} data-cursor-limits-unavailable="">
			<Trans
				i18nKey="usage.limits.cursorUnavailable"
				components={{ dashboard: <Button type="button" variant="link" onClick={() => void aoBridge.app.openExternal(CURSOR_USAGE_URL)} /> }}
			/>
		</p>
	);
}

function CursorLimitsSection({ children }: { children?: ReactNode }) {
	return (
		<section aria-labelledby="usage-limits-cursor" className="mt-10 flex flex-col gap-4 first:mt-0">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<h2 id="usage-limits-cursor" className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider="cursor" decorative className="size-4" />
					{agentLabel("cursor")}
				</h2>
				{children}
			</div>
			<CursorLimitsNote />
		</section>
	);
}

export function LocalCursorLimits() {
	const cursor = useAgentReadinessQuery(true, undefined, { followFirstChecks: true }).data?.agents.find((agent) => agent.id === "cursor");
	const signedIn = cursor?.installation.state === "installed" && (cursor.authentication.state === "authorized" || cursor.authentication.state === "configured");
	return signedIn ? <CursorLimitsSection /> : null;
}

export function CloudCursorLimits({ accounts }: { accounts: readonly CloudCpAgentAccount[] }) {
	const { t } = useTranslation();
	const cursorAccounts = accounts.filter((account) => account.agent === "cursor");
	if (cursorAccounts.length === 0) return null;
	const signedOut = cursorAccounts.every((account) => account.validationState === "invalid");
	const meta = [t("usage.limits.accounts", { count: cursorAccounts.length }), signedOut ? t("usage.limits.signedOut") : null].filter(Boolean).join(" · ");
	return (
		<CursorLimitsSection>
			<span className="text-xs text-muted-foreground">{meta}</span>
		</CursorLimitsSection>
	);
}
