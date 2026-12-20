import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useAgentReadinessQuery } from "../hooks/useAgentReadinessQuery";
import { installedAgentIds, installJobsQueryOptions, isActiveInstallJob, isWaitingForIdleJob, type InstallJob } from "../hooks/useHarnessUpdates";
import { AGENT_OPTIONS, agentLabel, type AgentId } from "../lib/agent-options";
import { cn } from "../lib/utils";
import { useHarnessUpdateActivityStore, type HarnessUpdateOutcome } from "../stores/harness-update-activity-store";
import { useUiStore } from "../stores/ui-store";
import { AgentAvatar } from "./AgentAvatar";
import { NavRowHighlight } from "./NavRowHighlight";
import { installPercent } from "./settings/harness/describe-harness";
import { FOOTER_RAIL_BUTTON_CLASS } from "./SidebarUpdate";
import { ProgressRing } from "./ui/progress-ring";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type AgentJob = InstallJob & { target: AgentId };

export type HarnessUpdateItem = { agentId: AgentId; percent?: number; waiting: boolean; installing: boolean };

export type HarnessUpdateStrip =
	| {
		kind: "active";
		agents: AgentId[];
		items: HarnessUpdateItem[];
		current: AgentJob;
		percent?: number;
		waiting: boolean;
		installing: boolean;
	}
	| { kind: "failed"; outcome: HarnessUpdateOutcome }
	| { kind: "done"; outcome: HarnessUpdateOutcome }
	| null;

const AGENTS = new Set<string>(AGENT_OPTIONS);
const startedAt = (job: InstallJob) => Date.parse(job.startedAt ?? "") || 0;

export function harnessUpdateStrip(
	jobs: readonly InstallJob[] | undefined,
	outcomes: Partial<Record<AgentId, HarnessUpdateOutcome>>,
	installed: ReadonlySet<AgentId>,
): HarnessUpdateStrip {
	const active = (jobs ?? [])
		.filter((job): job is AgentJob => AGENTS.has(job.target) && isActiveInstallJob(job))
		.sort((left, right) => startedAt(left) - startedAt(right) || left.target.localeCompare(right.target));
	if (active.length > 0) {
		const current = active.find((job) => !isWaitingForIdleJob(job)) ?? active[0];
		return {
			kind: "active",
			agents: active.map((job) => job.target),
			items: [current, ...active.filter((job) => job !== current)].map((job) => ({ agentId: job.target, percent: installPercent(job), waiting: isWaitingForIdleJob(job), installing: !installed.has(job.target) })),
			current,
			percent: installPercent(current),
			waiting: isWaitingForIdleJob(current),
			installing: !installed.has(current.target),
		};
	}
	const latest = (status: HarnessUpdateOutcome["status"]) => Object.values(outcomes)
		.filter((outcome): outcome is HarnessUpdateOutcome => outcome?.status === status)
		.sort((left, right) => right.seq - left.seq)[0];
	const failed = latest("failed");
	if (failed) return { kind: "failed", outcome: failed };
	const done = latest("succeeded");
	return done ? { kind: "done", outcome: done } : null;
}

function useHarnessUpdateStrip(enabled: boolean): HarnessUpdateStrip {
	const jobs = useQuery({ ...installJobsQueryOptions(), enabled });
	const readiness = useAgentReadinessQuery(enabled);
	const observe = useHarnessUpdateActivityStore((state) => state.observe);
	const outcomes = useHarnessUpdateActivityStore((state) => state.outcomes);
	const installed = useMemo(() => installedAgentIds(readiness.data), [readiness.data]);
	const installedKnown = readiness.data !== undefined;
	useEffect(() => observe(jobs.data, installedKnown ? installed : undefined), [jobs.data, installed, installedKnown, observe]);
	return enabled ? harnessUpdateStrip(jobs.data, outcomes, installed) : null;
}

function useOpenStripAgent() {
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const clear = useHarnessUpdateActivityStore((state) => state.clear);
	return (strip: NonNullable<HarnessUpdateStrip>) => {
		if (strip.kind === "active") {
			openGlobalSettings("harness", { focusAgentId: strip.current.target, harnessView: "local", preserveProject: true });
			return;
		}
		const { agentId, job } = strip.outcome;
		clear(agentId);
		openGlobalSettings("harness", {
			focusAgentId: agentId,
			harnessView: "local",
			preserveProject: true,
			...(strip.kind === "failed" ? { showDiagnostics: { jobStartedAt: job.startedAt ?? undefined, error: job.error } } : {}),
		});
	};
}

function useStripText(strip: NonNullable<HarnessUpdateStrip>) {
	const { t } = useTranslation();
	if (strip.kind === "active") {
		const agent = agentLabel(strip.current.target);
		const title = strip.agents.length > 1
			? t("shell.harnessUpdate.updatingMany", { count: strip.agents.length })
			: t(strip.installing ? "shell.harnessUpdate.installing" : "shell.harnessUpdate.updating", { agent });
		const note = strip.waiting ? t("shell.harnessUpdate.waiting") : strip.percent !== undefined ? `${strip.percent}%` : null;
		return { title, note, label: t("shell.harnessUpdate.open", { agent }) };
	}
	const agent = agentLabel(strip.outcome.agentId);
	return strip.kind === "failed"
		? { title: t("shell.harnessUpdate.failed", { agent }), note: null, label: t("shell.harnessUpdate.openFailed", { agent }) }
		: { title: t(strip.outcome.fresh ? "shell.harnessUpdate.installed" : "shell.harnessUpdate.updated", { agent }), note: null, label: t("shell.harnessUpdate.open", { agent }) };
}

function StripProgress({ percent, waiting, className }: { percent?: number; waiting: boolean; className?: string }) {
	if (percent !== undefined) return <ProgressRing className={className} percent={percent} />;
	return <ProgressRing className={cn(className, !waiting && "animate-spin motion-reduce:animate-none")} percent={waiting ? 0 : 25} />;
}

const STACKED_AGENTS = 3;

function StripMark({ strip, stacked }: { strip: NonNullable<HarnessUpdateStrip>; stacked: boolean }) {
	const agentId = strip.kind === "active" ? strip.current.target : strip.outcome.agentId;
	const queued = stacked && strip.kind === "active" ? strip.items.slice(1).map((item) => item.agentId) : [];
	const shown = queued.slice(0, STACKED_AGENTS - 1);
	return (
		<span className="relative z-[1] flex items-center">
			<span className="relative z-[3] grid size-5 place-items-center">
				{strip.kind === "active" ? <StripProgress className="absolute inset-0 size-5" percent={strip.percent} waiting={strip.waiting} /> : null}
				<AgentAvatar className="size-icon-xs" decorative provider={agentId} />
				{strip.kind === "active" ? null : (
					<span
						aria-hidden="true"
						className={cn(
							"absolute -top-0.5 -right-1 size-1.5 rounded-full ring-2 ring-sidebar",
							strip.kind === "failed" ? "bg-destructive" : "bg-success",
						)}
					/>
				)}
			</span>
			{shown.map((queuedId, index) => (
				<AgentAvatar
					className={cn(
						"relative size-icon-xs [filter:drop-shadow(0_0_1px_var(--color-sidebar))_drop-shadow(0_0_1px_var(--color-sidebar))]",
						index === 0 ? "z-[2] -ml-2" : "z-[1] -ml-1.5",
					)}
					decorative
					key={queuedId}
					provider={queuedId}
				/>
			))}
			{queued.length > shown.length ? <span className="ml-px text-caption tabular-nums text-passive">+{queued.length - shown.length}</span> : null}
		</span>
	);
}

function StripTooltip({ strip, title, note }: { strip: NonNullable<HarnessUpdateStrip>; title: string; note: string | null }) {
	const { t } = useTranslation();
	if (strip.kind !== "active" || strip.items.length < 2) return <>{note ? `${title} · ${note}` : title}</>;
	return (
		<span className="flex flex-col gap-1">
			<span className="font-medium">{title}</span>
			{strip.items.map((item) => (
				<span className="flex items-center gap-1.5" key={item.agentId}>
					<AgentAvatar className="size-icon-xs" decorative provider={item.agentId} />
					<span className="flex-1">{agentLabel(item.agentId)}</span>
					<span className="tabular-nums">
						{item.waiting ? t("shell.harnessUpdate.waiting") : item.percent !== undefined ? `${item.percent}%` : t(item.installing ? "shell.harnessUpdate.installingNow" : "shell.harnessUpdate.updatingNow")}
					</span>
				</span>
			))}
		</span>
	);
}

function useStrip(enabled: boolean) {
	const strip = useHarnessUpdateStrip(enabled);
	const open = useOpenStripAgent();
	return strip ? { strip, onOpen: () => open(strip) } : null;
}

/**
 * The expanded footer's agent-update control. Sharing AO's update strip, it is a
 * badge at the strip's end; alone (AO up to date) it is a full-width strip of its
 * own, saying what is updating with the badge at its end, like AO's row.
 */
export function SidebarHarnessUpdateBadge({ enabled, shared = false, tabIndex }: { enabled: boolean; shared?: boolean; tabIndex: number }) {
	const current = useStrip(enabled);
	if (!current) return null;
	return <SidebarHarnessUpdateBadgeView onOpen={current.onOpen} shared={shared} strip={current.strip} tabIndex={tabIndex} />;
}

function SidebarHarnessUpdateBadgeView({ strip, shared, tabIndex, onOpen }: { strip: NonNullable<HarnessUpdateStrip>; shared: boolean; tabIndex: number; onOpen: () => void }) {
	const { t } = useTranslation();
	const { title, note, label } = useStripText(strip);
	// The strip itself does not name the agent: its avatar does, and the hover list.
	const heading = strip.kind === "active" && strip.agents.length === 1
		? t(strip.installing ? "shell.harnessUpdate.installingNow" : "shell.harnessUpdate.updatingNow")
		: title;
	return (
		<>
			<span aria-live="polite" className="sr-only">{title}</span>
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						aria-label={label}
						className={cn(
							"flex min-h-9 items-center rounded-lg bg-[var(--color-bg-secondary)] hover:bg-[var(--color-bg-tertiary)] focus-visible:bg-[var(--color-bg-tertiary)]",
							shared
								? "ml-auto min-w-9 shrink-0 justify-center px-1.5"
								: "w-full min-w-0 gap-x-2 py-1 pr-1 pl-3 text-left",
						)}
						data-testid={`sidebar-harness-update-${strip.kind}`}
						onClick={onOpen}
						tabIndex={tabIndex}
						type="button"
					>
						{shared ? null : (
							<span aria-hidden="true" className="min-w-0 flex-1 truncate text-control font-medium tracking-tight text-foreground">
								{heading}
								{note ? <span className="ml-1.5 text-xs font-normal tabular-nums text-passive">{note}</span> : null}
							</span>
						)}
						<span className={cn(!shared && "grid min-w-control-md shrink-0 place-items-center px-1.5")}>
							<StripMark stacked strip={strip} />
						</span>
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="top"><StripTooltip note={note} strip={strip} title={title} /></TooltipContent>
			</Tooltip>
		</>
	);
}

/** Icon-rail variant of {@link SidebarHarnessUpdateBadge} for the collapsed sidebar. */
export function SidebarHarnessUpdateRail({ enabled, tabIndex }: { enabled: boolean; tabIndex: number }) {
	const current = useStrip(enabled);
	if (!current) return null;
	return <SidebarHarnessUpdateRailView onOpen={current.onOpen} strip={current.strip} tabIndex={tabIndex} />;
}

function SidebarHarnessUpdateRailView({ strip, tabIndex, onOpen }: { strip: NonNullable<HarnessUpdateStrip>; tabIndex: number; onOpen: () => void }) {
	const { title, note, label } = useStripText(strip);
	return (
		<>
			<span aria-live="polite" className="sr-only">{title}</span>
			<Tooltip>
				<TooltipTrigger asChild>
					<Pressable
						aria-label={label}
						className={cn(FOOTER_RAIL_BUTTON_CLASS, "text-foreground")}
						data-testid={`sidebar-harness-update-rail-${strip.kind}`}
						onClick={onOpen}
						tabIndex={tabIndex}
						type="button"
					>
						<NavRowHighlight />
						<StripMark stacked={false} strip={strip} />
					</Pressable>
				</TooltipTrigger>
				<TooltipContent side="right"><StripTooltip note={note} strip={strip} title={title} /></TooltipContent>
			</Tooltip>
		</>
	);
}
