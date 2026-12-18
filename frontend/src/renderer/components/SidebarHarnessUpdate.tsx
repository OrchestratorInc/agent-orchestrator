import { useQuery } from "@tanstack/react-query";
import { CircleCheck, RotateCcw } from "@/components/app-icons";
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
import { Button } from "./ui/button";
import { ProgressRing } from "./ui/progress-ring";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type AgentJob = InstallJob & { target: AgentId };

/** What the footer's agent strip says. One strip covers every agent, so the footer never grows past one row for them. */
export type HarnessUpdateStrip =
	| {
		kind: "active";
		/** Every agent with a running or waiting job, oldest first. */
		agents: AgentId[];
		/** The one doing work now: the strip's progress and its click target. */
		current: AgentJob;
		percent?: number;
		waiting: boolean;
		/** Not installed before this job: a first install from Settings, not an update. */
		installing: boolean;
	}
	| { kind: "failed"; outcome: HarnessUpdateOutcome }
	| { kind: "done"; outcome: HarnessUpdateOutcome }
	| null;

const AGENTS = new Set<string>(AGENT_OPTIONS);
const startedAt = (job: InstallJob) => Date.parse(job.startedAt ?? "") || 0;

/**
 * Running work first, then a failure (kept until the person opens it), then a
 * brief "updated". Only agent harnesses: tmux, gh and cloudflared have their
 * own places.
 */
export function harnessUpdateStrip(
	jobs: readonly InstallJob[] | undefined,
	outcomes: Partial<Record<AgentId, HarnessUpdateOutcome>>,
	installed: ReadonlySet<AgentId>,
): HarnessUpdateStrip {
	const active = (jobs ?? [])
		.filter((job): job is AgentJob => AGENTS.has(job.target) && isActiveInstallJob(job))
		.sort((left, right) => startedAt(left) - startedAt(right) || left.target.localeCompare(right.target));
	if (active.length > 0) {
		// A job waiting for idle sessions is not doing anything yet; show the one that is.
		const current = active.find((job) => !isWaitingForIdleJob(job)) ?? active[0];
		return {
			kind: "active",
			agents: active.map((job) => job.target),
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
	// The shell's notice, Settings and auto-update share this query; it polls only while a job runs.
	const jobs = useQuery({ ...installJobsQueryOptions(), enabled });
	const readiness = useAgentReadinessQuery(enabled);
	const observe = useHarnessUpdateActivityStore((state) => state.observe);
	const outcomes = useHarnessUpdateActivityStore((state) => state.outcomes);
	useEffect(() => observe(jobs.data), [jobs.data, observe]);
	const installed = useMemo(() => installedAgentIds(readiness.data), [readiness.data]);
	return enabled ? harnessUpdateStrip(jobs.data, outcomes, installed) : null;
}

/** Opens the agent this strip is about on the Agents page; a failure opens with its diagnostics. */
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
		: { title: t("shell.harnessUpdate.updated", { agent }), note: null, label: t("shell.harnessUpdate.open", { agent }) };
}

/** A ring that fills with the installer's percentage, or turns while it states none. */
function StripProgress({ percent, waiting, className }: { percent?: number; waiting: boolean; className?: string }) {
	if (percent !== undefined) return <ProgressRing className={className} percent={percent} />;
	// Waiting for idle sessions is not work: a still, faint ring. Otherwise a quarter that turns.
	return <ProgressRing className={cn(className, !waiting && "animate-spin motion-reduce:animate-none")} percent={waiting ? 0 : 25} />;
}

/** Up to three agents, each cut out of the one beneath by a halo in the sidebar's colour. */
function StripAvatars({ agents }: { agents: AgentId[] }) {
	return (
		<span className="relative z-[1] flex shrink-0 items-center -space-x-1.5">
			{agents.slice(0, 3).map((agentId) => (
				<AgentAvatar
					className="relative size-icon-md [filter:drop-shadow(0_0_1px_var(--color-sidebar))_drop-shadow(0_0_1px_var(--color-sidebar))_drop-shadow(0_0_2px_var(--color-sidebar))]"
					decorative
					key={agentId}
					provider={agentId}
				/>
			))}
		</span>
	);
}

/**
 * The expanded footer's agent strip, above AO's own update row: which agent is
 * updating and how far along, a failure until it is opened, or a brief
 * "updated". Pressing it opens that agent on the Agents page. It renders
 * nothing while no agent is updating.
 */
export function SidebarHarnessUpdateRow({ enabled, tabIndex }: { enabled: boolean; tabIndex: number }) {
	const strip = useHarnessUpdateStrip(enabled);
	const open = useOpenStripAgent();
	if (!strip) return null;
	return <SidebarHarnessUpdateRowView strip={strip} tabIndex={tabIndex} onOpen={() => open(strip)} />;
}

function SidebarHarnessUpdateRowView({ strip, tabIndex, onOpen }: { strip: NonNullable<HarnessUpdateStrip>; tabIndex: number; onOpen: () => void }) {
	const { t } = useTranslation();
	const { title, note, label } = useStripText(strip);
	const agents = strip.kind === "active" ? strip.agents : [strip.outcome.agentId];
	const end = strip.kind === "active"
		? (
			<span
				aria-label={title}
				aria-valuemax={100}
				aria-valuemin={0}
				aria-valuenow={strip.percent}
				className="grid size-5 place-items-center text-foreground"
				role="progressbar"
			>
				<StripProgress className="size-5" percent={strip.percent} waiting={strip.waiting} />
			</span>
		)
		: strip.kind === "failed"
			? (
				<Button asChild className="pointer-events-none" size="xs" variant="secondary">
					<span aria-hidden="true">
						<RotateCcw aria-hidden="true" className="text-destructive" />
						{t("shell.harnessUpdate.details")}
					</span>
				</Button>
			)
			: <CircleCheck aria-hidden="true" className="size-icon-md text-success" />;
	return (
		<Pressable
			aria-label={label}
			// The strip is filled like AO's update row below it; hover steps the fill up a shade.
			className="flex min-h-9 w-full items-center gap-2 rounded-lg bg-[var(--color-bg-secondary)] py-1 pr-1 pl-2.5 text-left hover:bg-[var(--color-bg-tertiary)] focus-visible:bg-[var(--color-bg-tertiary)]"
			data-testid={`sidebar-harness-update-${strip.kind}`}
			onClick={onOpen}
			tabIndex={tabIndex}
			title={title}
			type="button"
		>
			<StripAvatars agents={agents} />
			{/* Announced as it changes: started, finished, failed. */}
			<span aria-live="polite" className="relative z-[1] flex min-w-0 flex-1 items-baseline gap-1.5">
				<span className="min-w-0 truncate text-control font-medium tracking-tight text-foreground">{title}</span>
				{note ? <span className="shrink-0 text-xs tabular-nums text-passive">{note}</span> : null}
			</span>
			<span className="relative z-[1] grid min-w-control-md shrink-0 place-items-center">
				{end}
			</span>
		</Pressable>
	);
}

/** Icon-rail variant of {@link SidebarHarnessUpdateRow} for the collapsed sidebar. */
export function SidebarHarnessUpdateRail({ enabled, tabIndex }: { enabled: boolean; tabIndex: number }) {
	const strip = useHarnessUpdateStrip(enabled);
	const open = useOpenStripAgent();
	if (!strip) return null;
	return <SidebarHarnessUpdateRailView strip={strip} tabIndex={tabIndex} onOpen={() => open(strip)} />;
}

function SidebarHarnessUpdateRailView({ strip, tabIndex, onOpen }: { strip: NonNullable<HarnessUpdateStrip>; tabIndex: number; onOpen: () => void }) {
	const { title, note, label } = useStripText(strip);
	const agentId = strip.kind === "active" ? strip.current.target : strip.outcome.agentId;
	return (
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
					<span className="relative z-[1] grid size-5 place-items-center">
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
				</Pressable>
			</TooltipTrigger>
			<TooltipContent side="right">{note ? `${title} · ${note}` : title}</TooltipContent>
		</Tooltip>
	);
}
