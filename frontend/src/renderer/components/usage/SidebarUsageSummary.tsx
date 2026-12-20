import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useAgentAccounts, type AgentAccountLimitWindow } from "../../hooks/useAgentAccounts";
import type { RemoteHost } from "../../hooks/useRemoteHosts";
import { aoBridge } from "../../lib/bridge";
import { groupAccounts, usedPercent } from "../../lib/usage-limits";
import "./subscription-summary.css";

type Reading = { name: string; source: string; windows?: AgentAccountLimitWindow[]; checked?: string | number };

export function generalWindow(windows: AgentAccountLimitWindow[], duration: number) {
	return windows.find(w => w.id === (duration === 300 ? "five_hour" : "seven_day"))
		?? windows.find(w => w.durationMinutes === duration && !/^(seven_day_|model:)/.test(w.id));
}

function QuotaRow({ name, source, windows = [], checked }: Reading) {
	const stale = checked && Date.now() - new Date(checked).getTime() > 15 * 60_000;
	const description = source + (checked ? " · checked " + new Date(checked).toLocaleString() : "");
	return <div className="subscription-grid">
		<span title={description}>{name}{stale ? " *" : ""}</span>
		{[300, 10080].map(duration => {
			const w = generalWindow(windows, duration);
			const reset = w?.resetsAt && new Date(w.resetsAt);
			const used = w && Number.isFinite(w.usedPercent) && !(reset && reset.getTime() <= Date.now()) ? usedPercent(w.usedPercent) : undefined;
			const status = used === undefined ? "unavailable" : Math.round(used) + "% used";
			const title = name + (duration === 300 ? " 5h " : " weekly ") + status +
				(reset ? " · resets " + reset.toLocaleString() : "") + " · " + description;
			return <span key={duration} title={title} aria-label={title} className="subscription-cell">
				{used === undefined ? "—" : <>{Math.round(used)}%<i><b style={{ width: used + "%", background: used >= 90 ? "var(--destructive)" : undefined }} /></i></>}
			</span>;
		})}
	</div>;
}

export function SidebarUsageSummary({ hosts }: { hosts: readonly Pick<RemoteHost, "hostId" | "label" | "status">[] }) {
	const [host, select] = useState("");
	const selected = hosts.find(h => h.hostId === host);
	const online = !selected || selected.status === "connected";
	const accounts = useAgentAccounts(online, selected?.hostId);
	const extra = useQuery({
		queryKey: ["desktop-subscription-usage"], queryFn: () => aoBridge.remotes.localUsage(),
		enabled: !selected && !!aoBridge.remotes?.localUsage, staleTime: 60000, refetchInterval: 60000, retry: false,
	});
	const groups = groupAccounts(online ? accounts.data ?? [] : []);
	const local = selected ? undefined : extra.data;
	const muse = local?.muse;
	const month = new Date().toLocaleDateString(undefined, { month: "long" });
	return <section className="subscription-summary" aria-label="Subscription usage">
		<div className="subscription-header">
			<strong>Usage</strong>
			{hosts.length > 0 && <select aria-label="Usage host" value={selected?.hostId ?? ""} onChange={e => select(e.target.value)}>
				<option value="">PC</option>
				{hosts.map(h => <option value={h.hostId} key={h.hostId}>{h.label}</option>)}
			</select>}
		</div>
		<div className="subscription-grid subscription-labels"><span>% used</span><span>5h</span><span>Week</span></div>
		{(["claude", "codex"] as const).map(provider => {
			const name = provider === "claude" ? "Claude" : "Codex";
			const rows = groups.find(g => g.provider === provider)?.accounts.filter(a => a.signedIn || a.limits) ?? [];
			if (!rows.length) return <QuotaRow name={name} key={name} source={online ? "No provider reading" : "Host offline"} />;
			return rows.map((a, i) => <QuotaRow key={a.id} name={rows.length > 1 ? name + " " + (i + 1) : name}
				source={[a.email, a.orgName, a.default && "Default"].filter(Boolean).join(" · ") || name}
				windows={a.limits?.windows} checked={a.limits?.fetchedAt} />);
		})}
		<QuotaRow name="Gemini" windows={local?.gemini} source={selected ? "Available on PC" : "Antigravity · Gemini models"} checked={local?.checked} />
		<div className="subscription-muse" title={selected ? "Available on PC" :
			month + " · estimated USD from local Muse Code token usage, excluding tools and other API clients" + (muse?.partial ? " · some rates unavailable" : "")}>
			<span>Muse</span><span>Month est.</span><strong>{muse ? (muse.partial ? "≥" : "") + "$" + muse.usd.toFixed(2) : "—"}</strong>
		</div>
	</section>;
}
