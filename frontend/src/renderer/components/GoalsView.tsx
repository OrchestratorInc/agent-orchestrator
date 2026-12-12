import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	ArrowLeft,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleDot,
	CircleMinus,
	Circle,
	Cloud,
	Ellipsis,
	GitMerge,
	GitPullRequest,
	ListChecks,
	Loader2,
	Plus,
	XCircle,
} from "@/components/app-icons";
import {
	goalFinishedCount,
	useAddGoalStep,
	useCloudGoalsScope,
	useCreateGoal,
	useDeleteGoal,
	useDeleteGoalStep,
	useGoalAction,
	useGoals,
	useRetryGoalStep,
	useUpdateGoal,
	useUpdateGoalStep,
	type Goal,
	type GoalAction,
	type GoalSource,
	type GoalStatus,
	type GoalStep,
	type GoalStepStatus,
} from "../hooks/useGoals";
import { useCloudProjectsQuery, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { isStandaloneCloudProject } from "../lib/cloud-project-repos";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { formatTimeCompact } from "../lib/format-time";
import { cn } from "../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_PROJECT_KIND, type AgentProvider } from "../types/workspace";
import { AgentAvatar } from "./AgentAvatar";
import { ConfirmDialog } from "./ConfirmDialog";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { SessionActivityGlyph } from "./SessionMarkerGlyph";
import { PlanProgress } from "./chat/TurnPlan";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSwitchItem,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Pressable } from "./ui/pressable";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

type ProjectOption = { value: string; label: string; source: GoalSource };

function goalStatusLabel(t: TFunction, status: GoalStatus): string {
	switch (status) {
		case "planning":
			return t("goals.status.planning");
		case "review":
			return t("goals.status.review");
		case "running":
			return t("goals.status.running");
		case "paused":
			return t("goals.status.paused");
		case "cancelled":
			return t("goals.status.cancelled");
		case "done":
			return t("goals.status.done");
		case "blocked":
			return t("goals.status.blocked");
	}
}

function stepStatusLabel(t: TFunction, status: GoalStepStatus): string {
	switch (status) {
		case "pending":
			return t("goals.step.pending");
		case "blocked":
			return t("goals.step.blocked");
		case "ready":
			return t("goals.step.ready");
		case "working":
			return t("goals.step.working");
		case "needs_you":
			return t("goals.step.needsYou");
		case "in_review":
			return t("goals.step.inReview");
		case "ready_to_merge":
			return t("goals.step.readyToMerge");
		case "done":
			return t("goals.step.done");
		case "failed":
			return t("goals.step.failed");
		case "skipped":
			return t("goals.step.skipped");
	}
}

/** One fixed slot per step: the spinner while its worker works, otherwise one glyph whose shape and colour say the state. */
function StepGlyph({ status }: { status: GoalStepStatus }) {
	const slot = "inline-flex size-icon-sm shrink-0 items-center justify-center";
	switch (status) {
		case "working":
			return (
				<span aria-hidden="true" className={slot}>
					<SessionActivityGlyph state="working" />
				</span>
			);
		case "needs_you":
			return <CircleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-status-needs-you" />;
		case "in_review":
			return <GitPullRequest aria-hidden="true" className="size-icon-sm shrink-0 text-status-in-review" />;
		case "ready_to_merge":
			return <GitPullRequest aria-hidden="true" className="size-icon-sm shrink-0 text-status-ready" />;
		case "done":
			return <CircleCheck aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />;
		case "failed":
			return <XCircle aria-hidden="true" className="size-icon-sm shrink-0 text-destructive" />;
		case "skipped":
			return <CircleMinus aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />;
		case "ready":
			return <CircleDot aria-hidden="true" className="size-icon-sm shrink-0 text-status-working" />;
		case "blocked":
			return <CircleDashed aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />;
		case "pending":
			return <Circle aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />;
	}
}

function useProjectOptions(): { options: ProjectOption[]; name: (id: string) => string } {
	const workspaces = useWorkspaceQuery().data;
	const cloud = useCloudGoalsScope();
	const cloudProjects = useCloudProjectsQuery({ enabled: cloud.available }).data;
	return useMemo(() => {
		const all = workspaces ?? [];
		const local = all
			.filter((item) => item.kind !== CLOUD_PROJECT_KIND && item.kind !== STANDALONE_PROJECT_KIND && !item.standaloneAgent && !item.hostId)
			.map((item): ProjectOption => ({ value: item.id, label: item.name, source: "local" }));
		const remote = cloud.available
			? (cloudProjects ?? [])
				.filter((project) => project.orgId === cloud.orgId && !project.standaloneAgent && !isStandaloneCloudProject(project))
				.map((project): ProjectOption => ({ value: project.id, label: project.displayName, source: "cloud" }))
			: [];
		const names = new Map([...all.map((item) => [item.id, item.name] as const), ...remote.map((option) => [option.value, option.label] as const)]);
		return { options: [...local, ...remote], name: (id: string) => names.get(id) ?? id };
	}, [workspaces, cloudProjects, cloud.available, cloud.orgId]);
}

function CloudBadge() {
	const { t } = useTranslation();
	return (
		<span className="inline-flex shrink-0 items-center gap-1 text-caption font-normal text-muted-foreground">
			<Cloud aria-hidden="true" className="size-icon-xs" />
			{t("goals.cloud")}
		</span>
	);
}

export function GoalsView() {
	const { t } = useTranslation();
	const query = useGoals();
	const projects = useProjectOptions();
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const goals = query.data ?? [];
	const selected = goals.find((goal) => goal.id === selectedId) ?? null;
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="goals-view">
			<PageTopbar
				lead={
					<PageTopbarTitle as="h1" icon={<ListChecks className="size-icon-sm" aria-hidden="true" />}>
						{t("goals.title")}
					</PageTopbarTitle>
				}
				actions={
					<Button type="button" size="sm" variant="primary" onClick={() => setCreating(true)} disabled={projects.options.length === 0}>
						{t("goals.new")}
					</Button>
				}
			/>
			<main className="@container/goals flex min-h-0 flex-1 overflow-hidden">
				<section
					aria-label={t("goals.list")}
					className={cn(
						"min-h-0 w-full overflow-y-auto py-3 pr-2 pl-(--space-4_5) @3xl/goals:w-80 @3xl/goals:shrink-0 @3xl/goals:border-r @3xl/goals:border-border",
						selected && "@max-3xl/goals:hidden",
					)}
				>
					{query.isLoading ? (
						<p role="status" className="flex items-center gap-2 px-2 py-6 text-xs text-muted-foreground">
							<Loader2 aria-hidden="true" className="size-icon-sm animate-spin" />
							{t("goals.loading")}
						</p>
					) : query.error ? (
						<div className="flex flex-col items-start gap-2 px-2 py-3">
							<p role="alert" className="text-xs text-muted-foreground">
								{t("goals.loadFailed")}
							</p>
							<Button type="button" size="sm" variant="secondary" onClick={() => void query.refetch()}>
								{t("goals.retry")}
							</Button>
						</div>
					) : goals.length === 0 ? (
						<div className="mx-auto mt-16 flex max-w-72 flex-col items-center gap-2 text-center" data-goals-empty="">
							<ListChecks aria-hidden="true" className="size-icon-display text-passive" />
							<p className="text-sm text-foreground">{t("goals.empty.title")}</p>
							<p className="text-xs text-muted-foreground">{t("goals.empty.body")}</p>
						</div>
					) : (
						<ul className="flex flex-col gap-0.5" role="list">
							{goals.map((goal) => (
								<li key={goal.id}>
									<GoalRow goal={goal} projectName={projects.name(goal.projectId)} selected={goal.id === selectedId} onOpen={() => setSelectedId(goal.id)} />
								</li>
							))}
						</ul>
					)}
				</section>
				{selected ? (
					<GoalDetail key={selected.id} goal={selected} projectName={projects.name(selected.projectId)} onBack={() => setSelectedId(null)} onDeleted={() => setSelectedId(null)} />
				) : (
					<div className="hidden min-w-0 flex-1 items-center justify-center @3xl/goals:flex">
						{goals.length > 0 ? <p className="text-xs text-muted-foreground">{t("goals.pick")}</p> : null}
					</div>
				)}
			</main>
			<NewGoalDialog open={creating} onOpenChange={setCreating} projects={projects.options} onCreated={(goal) => setSelectedId(goal.id)} />
		</div>
	);
}

function GoalRow({ goal, projectName, selected, onOpen }: { goal: Goal; projectName: string; selected: boolean; onOpen: () => void }) {
	const { t } = useTranslation();
	const finished = goalFinishedCount(goal);
	return (
		<Pressable
			aria-current={selected || undefined}
			className="flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left transition-none hover:bg-interactive-hover data-[active=true]:bg-interactive-active"
			data-active={selected}
			data-goal-row={goal.id}
			onClick={onOpen}
		>
			<span className="mt-0.5">
				<PlanProgress done={finished} total={goal.steps.length} />
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="flex min-w-0 items-center gap-1.5">
					<span className="truncate text-control font-medium text-foreground">{goal.title}</span>
					{goal.source === "cloud" ? <CloudBadge /> : null}
				</span>
				<span className="truncate text-xs text-muted-foreground">
					{projectName} · {goalStatusLabel(t, goal.status)}
				</span>
			</span>
			{goal.steps.length > 0 ? (
				<span className="shrink-0 pt-0.5 text-xs tabular-nums text-muted-foreground">
					{finished}/{goal.steps.length}
				</span>
			) : null}
		</Pressable>
	);
}

function GoalDetail({ goal, projectName, onBack, onDeleted }: { goal: Goal; projectName: string; onBack: () => void; onDeleted: () => void }) {
	const { t } = useTranslation();
	const action = useGoalAction();
	const update = useUpdateGoal();
	const remove = useDeleteGoal();
	const openSession = useNavigateToSession();
	const [editing, setEditing] = useState<GoalStep | "new" | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const finished = goalFinishedCount(goal);
	const run = (next: GoalAction) => {
		setError(null);
		action.mutate({ source: goal.source, id: goal.id, action: next }, { onError: (err) => setError(err.message) });
	};
	const toggle = (body: { requireApproval?: boolean; pauseOnFailure?: boolean }) => {
		setError(null);
		update.mutate({ source: goal.source, id: goal.id, body }, { onError: (err) => setError(err.message) });
	};
	const busy = action.isPending;
	const primary: ReactNode =
		goal.status === "review" ? (
			<Button type="button" size="sm" variant="primary" disabled={busy || goal.steps.length === 0} onClick={() => run("start")}>
				{t("goals.action.start")}
			</Button>
		) : goal.status === "paused" ? (
			<Button type="button" size="sm" variant="primary" disabled={busy} onClick={() => run("start")}>
				{t("goals.action.resume")}
			</Button>
		) : goal.status === "running" || goal.status === "blocked" ? (
			<Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => run("pause")}>
				{t("goals.action.pause")}
			</Button>
		) : null;
	const closed = goal.status === "cancelled";
	return (
		<section aria-label={goal.title} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto" data-goal-detail={goal.id}>
			<div className="flex flex-col gap-3 px-6 pt-4 pb-3">
				<div className="flex items-start gap-2">
					<Button type="button" size="icon-sm" variant="quiet" aria-label={t("goals.back")} className="-ml-1.5 @3xl/goals:hidden" onClick={onBack}>
						<ArrowLeft aria-hidden="true" className="size-icon-md" />
					</Button>
					<div className="flex min-w-0 flex-1 flex-col gap-1">
						<h2 className="text-subtitle font-semibold text-foreground">{goal.title}</h2>
						<p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
							<span className="truncate">
								{projectName} · {t("goals.created", { time: formatTimeCompact(goal.createdAt) })}
							</span>
							{goal.source === "cloud" ? <CloudBadge /> : null}
						</p>
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{primary}
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button type="button" size="icon-sm" variant="quiet" aria-label={t("goals.more")}>
									<Ellipsis aria-hidden="true" className="size-icon-md" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="min-w-60">
								<DropdownMenuItem disabled={closed || goal.status === "planning"} onSelect={() => run("replan")}>
									{t("goals.action.replan")}
								</DropdownMenuItem>
								{goal.plannerSessionId ? (
									<DropdownMenuItem onSelect={() => openSession(goal.projectId, goal.plannerSessionId ?? "")}>{t("goals.action.openPlanner")}</DropdownMenuItem>
								) : null}
								<DropdownMenuSeparator />
								<DropdownMenuSwitchItem checked={goal.requireApproval} disabled={closed} onSelect={() => toggle({ requireApproval: !goal.requireApproval })}>
									{t("goals.field.requireApproval")}
								</DropdownMenuSwitchItem>
								<DropdownMenuSwitchItem checked={goal.pauseOnFailure} disabled={closed} onSelect={() => toggle({ pauseOnFailure: !goal.pauseOnFailure })}>
									{t("goals.field.pauseOnFailure")}
								</DropdownMenuSwitchItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem disabled={closed} onSelect={() => run("cancel")}>
									{t("goals.action.cancel")}
								</DropdownMenuItem>
								<DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(true)}>
									{t("goals.action.delete")}
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				</div>
				<p className="whitespace-pre-wrap text-sm text-foreground">{goal.objective}</p>
				{goal.acceptanceCriteria ? (
					<p className="whitespace-pre-wrap text-xs text-muted-foreground">
						<span className="font-medium text-foreground">{t("goals.doneWhen")}</span> {goal.acceptanceCriteria}
					</p>
				) : null}
				<div className="flex items-center gap-2.5" data-goal-status={goal.status}>
					<PlanProgress done={finished} total={goal.steps.length} />
					<span className="text-control font-medium text-foreground">{goalStatusLabel(t, goal.status)}</span>
					{goal.steps.length > 0 ? (
						<span className="text-xs tabular-nums text-muted-foreground">{t("goals.progress", { done: finished, count: goal.steps.length })}</span>
					) : null}
					{goal.status === "planning" && !goal.planError ? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin text-muted-foreground" /> : null}
				</div>
				{goal.status === "planning" && goal.planError ? (
					<div role="status" className="flex flex-col gap-0.5" data-goal-plan-error="">
						<p className="text-xs text-foreground">{t("goals.planFailed")}</p>
						<p className="text-xs text-muted-foreground">{goal.planError}</p>
					</div>
				) : goal.status === "planning" ? (
					<p className="text-xs text-muted-foreground">{t("goals.planningHint")}</p>
				) : null}
				{goal.status === "review" ? <p className="text-xs text-muted-foreground">{t("goals.reviewHint")}</p> : null}
				{goal.planSummary ? <p className="whitespace-pre-wrap text-xs text-muted-foreground">{goal.planSummary}</p> : null}
				{error ? (
					<p role="alert" className="text-xs text-destructive">
						{error}
					</p>
				) : null}
			</div>
			<GoalSteps goal={goal} onEdit={(step) => setEditing(step)} onError={setError} onOpenWorker={(step) => step.worker && openSession(step.worker.projectId, step.worker.sessionId)} />
			{!closed ? (
				<div className="px-4 pb-6">
					<Button type="button" size="sm" variant="quiet" onClick={() => setEditing("new")}>
						<Plus aria-hidden="true" className="size-icon-sm" />
						{t("goals.addStep")}
					</Button>
				</div>
			) : null}
			<StepDialog goal={goal} step={editing} onClose={() => setEditing(null)} />
			<ConfirmDialog
				open={confirmDelete}
				onOpenChange={(open) => {
					setDeleteError(null);
					setConfirmDelete(open);
				}}
				title={t("goals.deleteConfirm.title")}
				description={t("goals.deleteConfirm.body")}
				confirmLabel={t("goals.action.delete")}
				destructive
				busy={remove.isPending}
				error={deleteError}
				onConfirm={() => {
					setDeleteError(null);
					remove.mutate({ id: goal.id, source: goal.source }, {
						onSuccess: () => {
							setConfirmDelete(false);
							onDeleted();
						},
						onError: (err) => setDeleteError(err.message),
					});
				}}
			/>
		</section>
	);
}

const ACTIVE_STEP_STATUSES: ReadonlySet<GoalStepStatus> = new Set(["working", "needs_you", "in_review", "ready_to_merge"]);

function GoalSteps({ goal, onEdit, onError, onOpenWorker }: { goal: Goal; onEdit: (step: GoalStep) => void; onError: (message: string) => void; onOpenWorker: (step: GoalStep) => void }) {
	const { t } = useTranslation();
	const titles = useMemo(() => new Map(goal.steps.map((step) => [step.key, step.title])), [goal.steps]);
	if (goal.steps.length === 0) {
		return goal.status === "planning" ? null : <p className="px-6 pb-3 text-xs text-muted-foreground">{t("goals.noSteps")}</p>;
	}
	return (
		<ol aria-label={t("goals.steps")} className="mx-4 flex flex-col divide-y divide-border">
			{goal.steps.map((step) => (
				<StepRow key={step.id} goal={goal} step={step} after={step.dependsOn.map((key) => titles.get(key) ?? key)} onEdit={() => onEdit(step)} onError={onError} onOpenWorker={() => onOpenWorker(step)} />
			))}
		</ol>
	);
}

function StepRow({ goal, step, after, onEdit, onError, onOpenWorker }: { goal: Goal; step: GoalStep; after: string[]; onEdit: () => void; onError: (message: string) => void; onOpenWorker: () => void }) {
	const { t } = useTranslation();
	const updateStep = useUpdateGoalStep();
	const retry = useRetryGoalStep();
	const removeStep = useDeleteGoalStep();
	const worker = step.worker;
	const started = Boolean(step.sessionId) || step.resolution !== "open";
	const active = step.resolution === "open" && ACTIVE_STEP_STATUSES.has(step.status) && !worker?.isTerminated;
	const fail = (err: Error) => onError(err.message);
	const target = { source: goal.source, id: goal.id, stepId: step.id };
	const resolve = (resolution: "done" | "skipped" | "open") => updateStep.mutate({ ...target, body: { resolution } }, { onError: fail });
	const detail =
		worker?.startError ||
		worker?.latestReport?.note ||
		step.resolutionNote ||
		(worker && step.status !== "failed" && worker.displayStatus !== stepStatusLabel(t, step.status) ? worker.displayStatus : "");
	const closed = goal.status === "cancelled";
	return (
		<li className="flex items-start gap-2.5 px-2 py-2.5" data-goal-step={step.key} data-step-status={step.status} aria-label={`${step.title}, ${stepStatusLabel(t, step.status)}`}>
			<span className="mt-0.5 flex h-5 items-center">
				<StepGlyph status={step.status} />
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className={cn("text-sm", step.status === "done" || step.status === "skipped" ? "text-muted-foreground" : "text-foreground")}>{step.title}</span>
				<span className="text-xs text-muted-foreground">
					{stepStatusLabel(t, step.status)}
					{step.attempt > 1 ? ` · ${t("goals.attempt", { attempt: step.attempt })}` : ""}
					{after.length > 0 ? ` · ${t("goals.after", { steps: after.join(", ") })}` : ""}
				</span>
				{detail ? <span className="line-clamp-2 text-xs text-muted-foreground">{detail}</span> : null}
			</div>
			<div className="flex shrink-0 items-center gap-1">
				{worker ? (
					<Pressable
						className="inline-flex h-control-sm max-w-48 items-center gap-1.5 rounded-(--radius-control) px-1.5 text-xs text-muted-foreground transition-none hover:bg-interactive-hover hover:text-foreground"
						data-goal-worker={worker.sessionId}
						onClick={onOpenWorker}
						aria-label={t("goals.openWorker", { name: worker.displayName || worker.sessionId })}
					>
						{worker.harness ? <AgentAvatar provider={worker.harness as AgentProvider} className="size-icon-sm" decorative /> : null}
						<span className="truncate">{worker.displayName || worker.sessionId}</span>
					</Pressable>
				) : null}
				{worker?.pr ? (
					<a
						href={worker.pr.url}
						target="_blank"
						rel="noreferrer"
						className="inline-flex h-control-sm items-center gap-1 rounded-(--radius-control) px-1.5 text-xs tabular-nums text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
						aria-label={t("goals.openPr", { number: worker.pr.number })}
					>
						{worker.pr.state === "merged" ? (
							<GitMerge aria-hidden="true" className="size-icon-sm text-status-merged" />
						) : (
							<GitPullRequest aria-hidden="true" className="size-icon-sm" />
						)}
						#{worker.pr.number}
					</a>
				) : null}
				{!closed ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button type="button" size="icon-xs" variant="quiet" aria-label={t("goals.stepMenu", { title: step.title })}>
								<Ellipsis aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-44">
							<DropdownMenuItem onSelect={onEdit}>{t("goals.stepAction.edit")}</DropdownMenuItem>
							{started && !active ? (
								<DropdownMenuItem onSelect={() => retry.mutate(target, { onError: fail })}>{t("goals.stepAction.retry")}</DropdownMenuItem>
							) : null}
							{step.resolution === "open" ? (
								<>
									<DropdownMenuItem onSelect={() => resolve("done")}>{t("goals.stepAction.done")}</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => resolve("skipped")}>{t("goals.stepAction.skip")}</DropdownMenuItem>
								</>
							) : (
								<DropdownMenuItem onSelect={() => resolve("open")}>{t("goals.stepAction.reopen")}</DropdownMenuItem>
							)}
							{!started ? (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem variant="destructive" onSelect={() => removeStep.mutate(target, { onError: fail })}>
										{t("goals.stepAction.remove")}
									</DropdownMenuItem>
								</>
							) : null}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
		</li>
	);
}

function FormField({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-1.5">
			<Label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
				{label}
			</Label>
			{children}
		</div>
	);
}

function SwitchField({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
	const id = useId();
	return (
		<div className="flex items-center justify-between gap-3">
			<Label htmlFor={id} className="text-control font-normal text-foreground">
				{label}
			</Label>
			<Switch id={id} checked={checked} onCheckedChange={onChange} />
		</div>
	);
}

function NewGoalDialog({ open, onOpenChange, projects, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; projects: ProjectOption[]; onCreated: (goal: Goal) => void }) {
	const { t } = useTranslation();
	const create = useCreateGoal();
	const ids = { project: useId(), objective: useId(), criteria: useId(), parallel: useId() };
	const [projectId, setProjectId] = useState("");
	const [objective, setObjective] = useState("");
	const [criteria, setCriteria] = useState("");
	const [requireApproval, setRequireApproval] = useState(true);
	const [pauseOnFailure, setPauseOnFailure] = useState(false);
	const [maxParallel, setMaxParallel] = useState("3");
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!open) return;
		setObjective("");
		setCriteria("");
		setError(null);
	}, [open]);
	// Keep the chosen project while it still exists; a workspace refetch must not clear what the user typed.
	const chosenProject = projects.some((option) => option.value === projectId) ? projectId : (projects[0]?.value ?? "");
	const submit = () => {
		setError(null);
		create.mutate(
			{
				source: projects.find((option) => option.value === chosenProject)?.source ?? "local",
				body: { projectId: chosenProject, objective, acceptanceCriteria: criteria, requireApproval, pauseOnFailure, maxParallel: Number(maxParallel) },
			},
			{
				onSuccess: ({ goal }) => {
					onOpenChange(false);
					onCreated(goal);
				},
				onError: (err) => setError(err.message),
			},
		);
	};
	return (
		<Dialog open={open} onOpenChange={(next) => !create.isPending && onOpenChange(next)}>
			<DialogContent showCloseButton={false} className={cn(settingsDialogContentClass, "w-[min(520px,calc(100vw-24px))]")}>
				<form
					className="flex min-h-0 flex-col"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className={cn(settingsDialogHeaderClass, "border-b-0 p-5 pb-2")}>
						<DialogTitle className="settings-dialog-title text-base">{t("goals.new")}</DialogTitle>
					</div>
					<div className={cn(settingsDialogBodyClass, "gap-4 px-5 pt-2 pb-3")}>
						<FormField label={t("goals.field.project")} htmlFor={ids.project}>
							<Select value={chosenProject} onValueChange={setProjectId}>
								<SelectTrigger id={ids.project} size="sm" className="w-full text-control">
									<SelectValue />
								</SelectTrigger>
								<SelectContent position="popper" side="bottom" align="start" sideOffset={4} className="max-h-64">
									{projects.some((option) => option.source === "cloud")
										? (["local", "cloud"] as const).map((source) =>
												projects.some((option) => option.source === source) ? (
													<SelectGroup key={source}>
														<SelectLabel>{source === "cloud" ? t("goals.where.cloud") : t("goals.where.local")}</SelectLabel>
														{projects
															.filter((option) => option.source === source)
															.map((option) => (
																<SelectItem key={option.value} value={option.value}>
																	{option.label}
																</SelectItem>
															))}
													</SelectGroup>
												) : null,
											)
										: projects.map((option) => (
												<SelectItem key={option.value} value={option.value}>
													{option.label}
												</SelectItem>
											))}
								</SelectContent>
							</Select>
						</FormField>
						<FormField label={t("goals.field.objective")} htmlFor={ids.objective}>
							<Textarea
								id={ids.objective}
								autoFocus
								required
								value={objective}
								onChange={(event) => setObjective(event.target.value)}
								placeholder={t("goals.field.objectivePlaceholder")}
								className="min-h-24 text-control"
							/>
						</FormField>
						<FormField label={t("goals.field.criteria")} htmlFor={ids.criteria}>
							<Textarea
								id={ids.criteria}
								value={criteria}
								onChange={(event) => setCriteria(event.target.value)}
								placeholder={t("goals.field.criteriaPlaceholder")}
								className="min-h-16 text-control"
							/>
						</FormField>
						<div className="flex flex-col gap-3">
							<SwitchField label={t("goals.field.requireApproval")} checked={requireApproval} onChange={setRequireApproval} />
							<SwitchField label={t("goals.field.pauseOnFailure")} checked={pauseOnFailure} onChange={setPauseOnFailure} />
							<div className="flex items-center justify-between gap-3">
								<Label htmlFor={ids.parallel} className="text-control font-normal text-foreground">
									{t("goals.field.maxParallel")}
								</Label>
								<Select value={maxParallel} onValueChange={setMaxParallel}>
									<SelectTrigger id={ids.parallel} size="sm" className="w-20 text-control">
										<SelectValue />
									</SelectTrigger>
									<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
										{["1", "2", "3", "4", "5", "6", "8", "10"].map((value) => (
											<SelectItem key={value} value={value}>
												{value}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</div>
						{error ? (
							<p role="alert" className="text-caption leading-4 text-error">
								{error}
							</p>
						) : null}
					</div>
					<div className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
						<DialogClose asChild>
							<Button type="button" variant="secondary" disabled={create.isPending}>
								{t("goals.cancel")}
							</Button>
						</DialogClose>
						<Button type="submit" variant="primary" disabled={create.isPending || !chosenProject || !objective.trim()}>
							{t("goals.create")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function StepDialog({ goal, step, onClose }: { goal: Goal; step: GoalStep | "new" | null; onClose: () => void }) {
	const { t } = useTranslation();
	const add = useAddGoalStep();
	const update = useUpdateGoalStep();
	const ids = { title: useId(), detail: useId(), criteria: useId() };
	const editing = step && step !== "new" ? step : null;
	const [title, setTitle] = useState("");
	const [detail, setDetail] = useState("");
	const [criteria, setCriteria] = useState("");
	const [dependsOn, setDependsOn] = useState<string[]>([]);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!step) return;
		setTitle(editing?.title ?? "");
		setDetail(editing?.detail ?? "");
		setCriteria(editing?.acceptanceCriteria ?? "");
		setDependsOn(editing?.dependsOn ?? []);
		setError(null);
	}, [step, editing]);
	const others = goal.steps.filter((candidate) => candidate.id !== editing?.id);
	const pending = add.isPending || update.isPending;
	const done = { onSuccess: onClose, onError: (err: Error) => setError(err.message) };
	const submit = () => {
		setError(null);
		const body = { title, detail, acceptanceCriteria: criteria, dependsOn };
		if (editing) update.mutate({ source: goal.source, id: goal.id, stepId: editing.id, body }, done);
		else add.mutate({ source: goal.source, id: goal.id, body }, done);
	};
	return (
		<Dialog open={step !== null} onOpenChange={(next) => !next && !pending && onClose()}>
			<DialogContent showCloseButton={false} className={cn(settingsDialogContentClass, "w-[min(520px,calc(100vw-24px))]")}>
				<form
					className="flex min-h-0 flex-col"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className={cn(settingsDialogHeaderClass, "border-b-0 p-5 pb-2")}>
						<DialogTitle className="settings-dialog-title text-base">{editing ? t("goals.editStep") : t("goals.addStep")}</DialogTitle>
					</div>
					<div className={cn(settingsDialogBodyClass, "gap-4 px-5 pt-2 pb-3")}>
						<FormField label={t("goals.field.stepTitle")} htmlFor={ids.title}>
							<Input id={ids.title} autoFocus required value={title} onChange={(event) => setTitle(event.target.value)} className="text-control" />
						</FormField>
						<FormField label={t("goals.field.stepDetail")} htmlFor={ids.detail}>
							<Textarea id={ids.detail} value={detail} onChange={(event) => setDetail(event.target.value)} className="min-h-24 text-control" />
						</FormField>
						<FormField label={t("goals.field.criteria")} htmlFor={ids.criteria}>
							<Textarea id={ids.criteria} value={criteria} onChange={(event) => setCriteria(event.target.value)} className="min-h-16 text-control" />
						</FormField>
						{others.length > 0 ? (
							<fieldset className="flex flex-col gap-2">
								<legend className="mb-1.5 text-xs font-medium text-muted-foreground">{t("goals.field.waitsFor")}</legend>
								{others.map((other) => {
									const id = `${ids.title}-${other.id}`;
									const checked = dependsOn.includes(other.key);
									return (
										<div key={other.id} className="flex items-center gap-2">
											<Checkbox
												id={id}
												checked={checked}
												onCheckedChange={(next) => setDependsOn((current) => (next ? [...current, other.key] : current.filter((key) => key !== other.key)))}
											/>
											<Label htmlFor={id} className="min-w-0 truncate text-control font-normal text-foreground">
												{other.title}
											</Label>
										</div>
									);
								})}
							</fieldset>
						) : null}
						{error ? (
							<p role="alert" className="text-caption leading-4 text-error">
								{error}
							</p>
						) : null}
					</div>
					<div className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
						<DialogClose asChild>
							<Button type="button" variant="secondary" disabled={pending}>
								{t("goals.cancel")}
							</Button>
						</DialogClose>
						<Button type="submit" variant="primary" disabled={pending || !title.trim()}>
							{editing ? t("goals.save") : t("goals.addStep")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
