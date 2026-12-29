import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUsageReport } from "../../hooks/useUsageReport";
import { apiClient } from "../../lib/api-client";
import { formatTokens, formatUsd } from "../../lib/usage-format";
import { usageByHarness, type UsageReport } from "../../lib/usage-report";
import { AgentAvatar } from "../AgentAvatar";

import { formatRelativeTime } from "../../lib/usage-format";
import { LimitWindowRow } from "./UsageLimits";

type Engine = {
	previousCheck?: number;
	id: string;
	label: string;
	authStatus?: "authorized" | "configured" | "unauthorized" | "unknown";
};
type Report = Pick<UsageReport, "rows" | "sessions">;

export function engineRows(installed: readonly Engine[], report?: Report, locale?: string) {
	const engines = new Map<string, Engine>();
	for (const agent of installed) {
		const status = agent.authStatus;
		const authStatus = status === "authorized" || status === "configured" || status === "unauthorized" ? status : "unknown";
		engines.set(agent.id, { ...agent, authStatus });
	}
	const usage = new Map(usageByHarness(report ?? { rows: [], sessions: [] }, "tokens").map((item) => [item.harness, item]));
	const events = new Map<string, number>();
	const routed = new Set<string>();
	for (const row of report?.rows ?? []) {
		events.set(row.harness, (events.get(row.harness) ?? 0) + row.events);
		if (/^openrouter[/:]/i.test(row.model)) routed.add(row.harness);
	}
	for (const id of usage.keys()) {
		if (!engines.has(id)) engines.set(id, { id, label: id });
	}
	return Array.from(engines.values(), (engine) => ({
		...engine,
		usage: usage.get(engine.id),
		events: events.get(engine.id),
		openRouter: routed.has(engine.id),
	})).sort((a, b) => rank(a.id) - rank(b.id) || a.label.localeCompare(b.label, locale));
}

type CursorChecks = { current: number; last?: { status: "authorized" | "unauthorized"; at: number } };
export async function readInventory(attempts: CursorChecks = { current: 0 }) {
	const { data, error } = await apiClient.GET("/api/v1/agents");
	if (error || !data) throw new Error("Agent inventory unavailable");
	// Slow starts can exhaust Cursor's three-second check. Retry only an
	// inconclusive result. Never override a sign-out or assume success.
	const cursor = data.installed.find((item) => item.id === "cursor");
	if (!cursor || (cursor.authStatus && cursor.authStatus !== "unknown")) {
		attempts.current = 0;
		delete attempts.last;
		return data.installed;
	}
	const previous = () => {
		const last = attempts.last;
		if (!last || Date.now() - last.at >= 300_000) return data.installed;
		return data.installed.map((item) => (item === cursor ? { ...item, authStatus: last.status, previousCheck: last.at } : item));
	};
	if (attempts.current >= 2) return previous();
	attempts.current++;
	try {
		const probe = await apiClient.POST("/api/v1/agents/{agent}/probe", { params: { path: { agent: "cursor" } } });
		const checked = probe.data?.agent;
		if (!probe.error && checked?.id === "cursor" && (checked.authStatus === "authorized" || checked.authStatus === "unauthorized")) {
			attempts.last = { status: checked.authStatus, at: Date.now() };
			return data.installed.map((item) => (item === cursor ? { ...item, authStatus: checked.authStatus } : item));
		}
	} catch {
		/* Keep unknown if the daemon is offline. */
	}
	return previous();
}

const extraOrder = ["unreal-agent", "muse", "cursor", "copilot", "gemini"];
const rank = (id: string) => extraOrder.includes(id) ? extraOrder.indexOf(id) : extraOrder.length;
const native = new Set(["claude-code", "claude", "agy", "codex"]);
function reader(id: string) {
	const bridge = window.aoLocalReadings;
	if (!bridge) return undefined;
	switch (id) {


		case "unreal-agent":
			return bridge.router;
		case "muse":
			return bridge.muse;
		case "copilot":
			return bridge.copilot;
		default:
			return undefined;
	}
}

export function LocalEngineUsage({ now = new Date(), verifying = false, revision = 0 }: { now?: Date; revision?: number; verifying?: boolean }) {
	const { t, i18n } = useTranslation();
	const attempts = useRef<CursorChecks>({ current: 0 });
	const [scope] = useState(() => crypto.randomUUID());
	const inventory = useQuery({
		queryKey: ["usage", "installed-engines", scope, revision],
		gcTime: 0, retry: false,
		queryFn: () => readInventory(attempts.current),
		// Only the parent account refresh drives polling. Keep headings while rechecking.
		placeholderData: (previous) => previous,
		refetchOnWindowFocus: false, refetchOnReconnect: false,
	});
	const report = useUsageReport(7, 0, undefined, true);
	const current = report.isPlaceholderData ? undefined : report.data;
	const rows = engineRows(inventory.data ?? [], current, i18n.language).filter(
		(e) => !native.has(e.id) && inventory.data?.some((a) => a.id === e.id),
	);
	return (
		<>
			{inventory.error || report.error ? <p role="alert">{t("usage.engines.error")}</p> : null}
			{!inventory.error && !rows.length && (verifying || inventory.isFetching) ? <p role="status" className="text-xs text-muted-foreground">{t("meter.loading")}</p> : null}
			{!inventory.error && rows.map((row) => (
				<ExtraEngine key={row.id} revision={revision} verifying={verifying || inventory.isFetching || inventory.isPlaceholderData} row={row} now={now} />
			))}
		</>
	);
}

function ExtraEngine({ row, now, verifying, revision }: { revision: number; verifying: boolean; row: ReturnType<typeof engineRows>[number]; now: Date }) {
	const { t, i18n } = useTranslation();
	const { id, label, authStatus, usage, events, previousCheck } = row;
	const load = reader(id);
	const [instance] = useState(() => crypto.randomUUID());
	const quota = useQuery({
		queryKey: ["usage", "provider", id, authStatus, instance, revision],
		gcTime: 0, staleTime: Infinity,
		enabled: Boolean(!verifying && load && (authStatus === "authorized" || authStatus === "configured")),
		queryFn: async () => load!(),
		refetchOnWindowFocus: false, refetchOnReconnect: false,
		retry: false,
	});
	const grouped=id==="muse";
 const stamp = verifying || quota.isFetching || quota.error ? undefined : quota.data?.at;
	const meters = (verifying || quota.isFetching || quota.error ? [] : quota.data?.rows ?? []).filter(
		(r) =>
			Number.isFinite(r.used) &&
			r.used >= 0 &&
			(r.left == null || Number.isFinite(r.left)) &&
			(!r.reset || Date.parse(r.reset) > now.getTime()),
	);
	const money = new Intl.NumberFormat(i18n.language, { style: "currency", currency: "USD", maximumFractionDigits: 2 });
	const format = (n: number, unit: string) => (unit === "USD" ? (n > 0 && n < 0.01 ? "<" + money.format(0.01) : money.format(n)) : n.toLocaleString(i18n.language) + " " + unit);
	const status = authStatus ?? "unknown";
	return (
		<section aria-labelledby={"usage-limits-" + id} className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<h2 id={"usage-limits-" + id} className="inline-flex items-center gap-2 text-control font-medium text-foreground">
					<AgentAvatar provider={id} decorative className="size-4" />
					{id === "unreal-agent" ? "OpenRouter" : label}
				</h2>
				<span className="text-xs text-muted-foreground">
					{id === "unreal-agent" ? "Unreal Agent · " : null}
					{previousCheck ? t("usage.engines.pastCheck", { time: new Date(previousCheck).toLocaleTimeString(i18n.language) }) : null}
					{t(`usage.engines.${status}` as const)}
				</span>
				{stamp ? (
					<span className="ms-auto text-xs text-muted-foreground">
						{t("usage.limits.checked", { value: formatRelativeTime(stamp, now, i18n.language) })}
					</span>
				) : null}
			</div>
			<div className="grid grid-cols-[minmax(7rem,auto)_5.5rem_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-3">
				{grouped && meters.length>0 ? <div className="col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
 <span className="truncate text-control font-medium text-foreground">{meters[0]?.plan}</span>

 </div>:null}
 {meters.map((r, index) => {
					const total = r.left === null ? 0 : r.used + r.left;
					const name = id === "unreal-agent" && r.label === "Shared account" ? t("meter.router") : r.label;
					return (
						<div className="contents" key={index}>
							{!grouped ? <div className="col-span-full flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-control">
								<span className="truncate font-medium text-foreground">{name}</span>
								{r.unit !== "%" ? (
									<span className="text-xs text-muted-foreground">
										{format(r.used, r.unit)} {t("usage.limits.used")}
										{r.left !== null ? " · " + t("usage.engines.remaining", { value: format(r.left, r.unit) }) : ""}
									</span>
								) : null}
							</div> : null}
							{r.left !== null && total > 0 && Number.isFinite(total) ? (
								<LimitWindowRow
									window={{
										id: id + index,
										label: grouped ? r.label : r.unit === "USD" ? "USD" : r.unit === "%" ? "Plan" : r.unit,
										usedPercent: (r.used / total) * 100,
										resetsAt: r.reset,durationMinutes:r.durationMinutes,
									}}
									now={now}
									harness={id}
									fetchedAt={stamp}
 />
							) : null}
						</div>
					);
				})}
				{!meters.length && !(window.aoLocalReadings?.website && ["cursor","gemini","copilot"].includes(id)) && status !== "unauthorized" ? (
					<p className="col-span-full text-xs text-muted-foreground">
						{id==="cursor" ? "Cursor only reports this plan’s limits in its interactive /usage menu." : id==="gemini" ? "Project quota unavailable through this Gemini CLI connection." : !load || status === "unknown"
							? t("meter.noQuota")
							: verifying || quota.isFetching
								? t("meter.loading")
								: quota.error || !quota.data?.rows
									? t("meter.failed")
									: id==="copilot" ? "No quota returned for this Copilot CLI account." : t("meter.empty")}
					</p>
				) : null}
				{window.aoLocalReadings?.website && Object.hasOwn(webNames,id) ? <WebMeter id={id} now={now}/> : null}
    {usage && events !== undefined ? (
					<p className="col-span-full text-xs tabular-nums text-muted-foreground">
						{t("meter.local")} · {t("usage.engines.tokens", { value: formatTokens(usage.tokens, i18n.language) })}
						{usage.pricedEvents > 0
							? " · " +
								t(usage.pricedEvents === events ? "usage.engines.cost" : "usage.engines.partial", {
									value: formatUsd(usage.costNanos, i18n.language),
								})
							: ""}
					</p>
				) : null}
			</div>
		</section>
	);
}

const webNames:Record<string,string>={muse:"Muse.ai",cursor:"Cursor",copilot:"GitHub",gemini:"Google AI Studio"};
export function webInterval(state?:WebsiteReading["state"]){
 if(state==="historical")return false;
 if(state==="redirect"||state==="expired"||state==="setup")return false;
 return 180000;
}
function WebMeter({id,now}:{id:string;now:Date}) {
 const bridge=window.aoLocalReadings;
 const q=useQuery({
 queryKey:["usage","website",id],gcTime:0,retry:false,enabled:!!bridge?.website,
 queryFn:()=>bridge!.website!(id),refetchOnWindowFocus:false,refetchOnReconnect:false,
 refetchIntervalInBackground:true,refetchInterval:query=>webInterval(query.state.data?.state)
 });
 const data=q.error?undefined:q.data;
 const source=data?.source==="grok"?"Grok · Cursor dashboard redirect":webNames[id];
 const rows=data?.state==="ok"?data.rows??[]:[];
 return <>
 <div className="col-span-full flex flex-wrap items-baseline gap-x-2 gap-y-1">
 <span className="text-control font-medium text-foreground">{source} · Separate web account</span>
 {data?.at&&rows.length>0?<span className="text-xs text-muted-foreground">Page checked {formatRelativeTime(data.at,now,"en")}{q.isFetching?" · Updating…":""}</span>:null}
 {!q.isFetching&&!rows.length&&data?.state!=="historical"?<button type="button" className="ms-auto text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={()=>void q.refetch()}>Retry {webNames[id]}</button>:null}
 </div>
 {rows.map((r,i)=><div className="contents" key={r.label}>
 <LimitWindowRow window={{id:id+"-web-"+i,label:r.label,usedPercent:r.used}} now={now} harness={id}/>
 {r.detail?<span className="col-span-full -mt-2 text-end text-xs tabular-nums text-muted-foreground">{r.detail}</span>:null}
 </div>)}
 {!rows.length?<p className="col-span-full text-xs text-muted-foreground" role="status">
 {q.isFetching?"Checking allowance…":data?.state==="setup"?"Separate Edge profile unavailable.":data?.state==="expired"?"Sign-in expired. Automatic checks paused.":data?.state==="redirect"?"Unexpected provider page. Automatic checks paused.":data?.state==="historical"?"AI Studio shows 28-day historical peaks only. No live balance. Checks paused until you reopen Limits.":"No verified web allowance available."}
 </p>:null}
 </>
}
