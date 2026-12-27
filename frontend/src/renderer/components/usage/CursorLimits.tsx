import { Trans } from "react-i18next";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { agentLabel } from "../../lib/agent-options";
import { aoBridge } from "../../lib/bridge";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { Button } from "../ui/button";

const CURSOR_USAGE = { site: "cursor.com/dashboard", url: "https://cursor.com/dashboard?tab=usage" };

export function CursorLimitsNote({ className }: { className?: string }) {
	return (
		<p className={cn("text-xs text-muted-foreground", className)} data-cursor-limits-unavailable="">
			<Trans
				i18nKey="usage.limits.cursorUnavailable"
				components={{ link: <Button type="button" variant="link" onClick={() => void aoBridge.app.openExternal(CURSOR_USAGE.url)}>{CURSOR_USAGE.site}</Button> }}
			/>
		</p>
	);
}

function CursorLimitsSection() {
	return (
		<section aria-labelledby="usage-limits-cursor" className="mt-10 flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<h2 id="usage-limits-cursor" className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider="cursor" decorative className="size-4" />
					{agentLabel("cursor")}
				</h2>
			</div>
			<CursorLimitsNote />
		</section>
	);
}

export function LocalCursorLimits() {
	const cursor = useAgentReadinessQuery().data?.agents.find((agent) => agent.id === "cursor");
	const signedIn = cursor?.installation.state === "installed" && (cursor.authentication.state === "authorized" || cursor.authentication.state === "configured");
	return signedIn ? <CursorLimitsSection /> : null;
}
