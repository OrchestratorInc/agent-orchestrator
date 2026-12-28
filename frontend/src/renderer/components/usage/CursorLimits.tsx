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

function CursorLimitsSection({ id, heading: Heading, meta }: { id: string; heading: "h2" | "h3"; meta?: string }) {
	return (
		<section aria-labelledby={id} className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Heading id={id} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider="cursor" decorative className="size-4" />
					{agentLabel("cursor")}
				</Heading>
				{meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
			</div>
			<CursorLimitsNote />
		</section>
	);
}

export function useCursorSignedIn(enabled: boolean): boolean {
	const cursor = useAgentReadinessQuery(enabled, undefined, { followFirstChecks: true }).data?.agents.find((agent) => agent.id === "cursor");
	return cursor?.installation.state === "installed" && (cursor.authentication.state === "authorized" || cursor.authentication.state === "configured");
}

export function LocalCursorLimits() {
	return <CursorLimitsSection id="usage-limits-cursor" heading="h2" />;
}

export function CloudCursorLimits({ accounts }: { accounts: readonly CloudCpAgentAccount[] }) {
	const { t } = useTranslation();
	const signedOut = accounts.every((account) => account.validationState === "invalid");
	const meta = [t("usage.limits.accounts", { count: accounts.length }), signedOut ? t("usage.limits.signedOut") : null].filter(Boolean).join(" · ");
	return <CursorLimitsSection id="usage-cloud-limits-cursor" heading="h3" meta={meta} />;
}
