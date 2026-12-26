import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { taskSections, type TaskDefinition, canPlan, canSplit, reviewOutcomeLabel, isSharedProject, PILOT_PROJECT, type PilotTask, type PlanChange } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { sortedSessions, type WorkspaceSummary } from "../types/workspace";
import { BookOpen, ChevronDown, ChevronRight, Circle, CircleCheck, CircleDashed, CircleDot, FolderTree, Laptop, MessageSquarePlus, Pencil, Plus, RefreshCw, Search, Server, X } from "./app-icons";
import { PlanDialog, type PlanTarget } from "./PilotPlan";
import { SplitDialog } from "./PilotSplit";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./ui/resizable";
import "./pilot-workspace.css";
import { SidebarUsageSummary } from "./usage/SidebarUsageSummary";
import { useUiStore } from "../stores/ui-store";
import type { ThemePreference } from "../lib/theme";

import { ProjectDialog } from "./PilotProjects";
import { DependencyGraph } from "./PilotDependencies";
import { PilotAgentGroups } from "./PilotAgentGroups";
import { useShellTerminals } from "../hooks/useShellTerminals";
import { PilotQueueVersion, useQueueRoles } from "./PilotRoles";
import { canRelease, ReleaseDialog, StrandedClaims } from "./PilotRelease";
import { MemoryTab } from "./PilotMemory";
import { Button } from "./ui/button";
import { useUpdateStatus } from "../hooks/useUpdateStatus";
import { useRequestUpdateInstall } from "../hooks/useRequestUpdateInstall";
import { SidebarUpdateRow } from "./SidebarUpdate";
import { DragButton, PilotDragProvider } from "./PilotDrag";
import { PilotPanes, usePilotPrune, usePilotRouteSync, type PilotTabInfo } from "./PilotPanes";
import { PilotTaskNavigation, PilotTaskPRs, usePilotTaskTree } from "./PilotTaskLinks";
import { activeTab, focusedPane, type PilotTab } from "../lib/pilot-layout";
import { usePilotLayoutStore } from "../stores/pilot-layout-store";
import { containsTask, indexTasks, orderGroups, taskStatus, waitsFor, type TaskIndex } from "../lib/pilot-deps";

function PilotUpdate() {
	const status = useUpdateStatus();
	const install = useRequestUpdateInstall();
	const [checking, setChecking] = useState(false);
	const [failed, setFailed] = useState(false);
	const busy = checking || status.state === "checking" || status.state === "preparing" || status.state === "downloading";

	async function check() {
		setChecking(true);
		setFailed(false);
		try {
			await aoBridge.updates.check();
		} catch {
			setFailed(true);
		} finally {
			setChecking(false);
		}
	}

	return <div className="pilot-update">
		<SidebarUpdateRow status={status} onRequestInstall={install} tabIndex={0} />
		<button type="button" disabled={busy} onClick={() => void check()}>
			<RefreshCw width={14} /> {checking || status.state === "checking" ? "Checking for updates…" : "Check for updates"}
		</button>
		{(failed || status.state === "error" || status.state === "unsupported") &&
			<small role="status"> {status.message || "Cannot check for updates. Try again."}</small>}
		{status.state === "not-available" && !status.staged && <small role="status">No update available</small>}
	</div>;
}

const Machines = createContext<{ project: string; pc: boolean; remoteId: string; online: boolean } | null>(null);
/** The pilot machines of the new-agent form, or null outside the pilot workspace. */
export const usePilotMachines = () => useContext(Machines);
/** True when the session of an agent is known to have stopped. False when it runs or when the machine cannot be read. */
const SessionStopped = createContext<(host: string | null, session: string | null) => boolean>(() => false);

function PilotAppearance() {
	const { t } = useTranslation();
	const theme = useUiStore(state => state.themePreference);
	const setTheme = useUiStore(state => state.setThemePreference);
	return <label className="pilot-appearance">
		<span>{t("settings.theme")}</span>
		<select value={theme} onChange={event => setTheme(event.target.value as ThemePreference)}>
			<option value="system">{t("settings.theme.system")}</option>
			<option value="light">{t("settings.theme.light")}</option>
			<option value="dark">{t("settings.theme.dark")}</option>
		</select>
	</label>;
}

export function PilotMachinePicker({ host, disabled, fallback }: { host?: string; disabled: boolean; fallback: ReactNode }) {
	const machines = useContext(Machines);
	const navigate = useNavigate();
	if (!machines) return fallback;
	return <div className="pilot-machines" role="group" aria-label="Run agent on">
		<span>Run on</span>
		{[undefined, machines.remoteId].map(id => {
			const Icon = id ? Server : Laptop;
			return <button type="button" key={id ?? "local"} aria-pressed={id === host}
				disabled={disabled || (id ? !machines.online : !machines.pc)}
				onClick={() => void navigate({ to: "/new", search: { project: machines.project, host: id }, replace: true })}>
				<Icon width={15} />{id ? "the-closet" : "PC"}
			</button>;
		})}
	</div>;
}

export function filterArchive(tasks: PilotTask[], archived: boolean): PilotTask[] {
	return tasks.flatMap(task => {
		const children = filterArchive(task.children ?? [], archived);
		if (Boolean(task.archived_at) !== archived && !children.length) return [];
		return [task.summary || task.split ? { ...task, children } : task];
	});
}

function canArchive(task: PilotTask): boolean {
	return (task.summary || task.state === "done" || task.state === "cancelled") &&
		(task.children ?? []).every(canArchive);
}

/** Tasks that match the search text and the state. An open task also matches Ready or Waiting when statusOf tells which. */
export function filterTasks(tasks: PilotTask[], search: string, state: string, statusOf?: (task: PilotTask) => string): PilotTask[] {
	const term = search.trim().toLowerCase();
	if (!term && !state) return tasks;
	return tasks.flatMap(task => {
		const children = filterTasks(task.children ?? [], term, state, statusOf);
		const match = (!state || (!task.summary && (task.state === state || statusOf?.(task) === state))) &&
			[task.id, task.title, task.owner, task.execution_host, ...task.hosts].some(value => value?.toLowerCase().includes(term));
		if (match) return [task];
		return children.length ? [{ ...task, children }] : [];
	});
}

/** What the rows of one task tree need to show and follow dependencies. */
const TreeLinks = createContext<{ index: TaskIndex; focus: { id: string; n: number } | null; goto: (id: string) => void } | null>(null);

const statusLabel = (status: string) => status === "ready" ? "Ready" : status === "waiting" ? "Waiting" : status;

function TaskId({ id }: { id: string }) {
	const links = useContext(TreeLinks)!;
	return <button type="button" className="pilot-id" aria-label={"Show " + id} onClick={() => links.goto(id)}>{id}</button>;
}

function TaskDependencies({ task }: { task: PilotTask }) {
	const { index } = useContext(TreeLinks)!;
	const waits = waitsFor(task, index);
	const blocks = index.blocks.get(task.id) ?? [];
	if (!waits.length && !blocks.length) return null;
	return <div className="pilot-deps">
		{!!waits.length && <span>Waits for {waits.map((id, position) => <Fragment key={id}>{position > 0 && ", "}<TaskId id={id} /></Fragment>)}</span>}
		{!!blocks.length && <span className="pilot-blocks" role="note" tabIndex={0} title={blocks.join(", ")}
			aria-label={`Blocks ${blocks.length} ${blocks.length === 1 ? "task" : "tasks"}: ${blocks.join(", ")}`}>Blocks {blocks.length}</span>}
	</div>;
}

function TaskRow({ task, actor, plan, archive, busy, archiveAllowed, release, stranded }: { task: PilotTask; actor: string; plan: (target: PlanTarget) => void; archive: (task: PilotTask) => void; busy: boolean; archiveAllowed: (id: string) => boolean; release: (task: PilotTask) => void; stranded: (task: PilotTask) => boolean }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(Boolean(task.progress));
	const { index, focus, selected } = useContext(TreeLinks)!;
	const item = useRef<HTMLLIElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const focused = selected === task.id;
	const current = useRef(task);
	current.current = task;
	// A jump from a dependency label opens the groups on the way and scrolls to the target.
	useEffect(() => {
		if (!focus) return;
		if (current.current.progress && containsTask(current.current, focus.id)) setOpen(true);
		if (current.current.id === focus.id) item.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
	}, [focus]);
	// A jump from a pull request link moves the keyboard focus to the row of its task.
	useEffect(() => {
		if (focused) button.current?.focus({ preventScroll: true });
	}, [focused]);
	const status = taskStatus(task, index);
	const done = task.summary ? !!task.progress?.total && task.progress.done === task.progress.total : task.state === "done";
	const Status = done ? CircleCheck : task.state === "running" ? CircleDot : status === "waiting" ? CircleDashed : Circle;
	const Chevron = open ? ChevronDown : ChevronRight;
	const host = task.execution_host || task.hosts.map(h => h === "pc" ? "PC" : h === "any" ? "Any machine" : h).join(", ");
	const details = !task.summary && <dl>
		<Definition definition={task.definition} />
		<AssessmentDetails task={task} />
		{Object.entries({ Owner: task.split ? null : task.owner ?? "Unassigned", Reviewer: task.reviewer,
			[t("pilot.split.parent")]: task.split_level && task.split_level > 1 ? task.parent : null,
			[t("pilot.split.base")]: task.split_level && task.split_level > 1 && !task.split ?
				task.stacked_on ? t("pilot.split.stackOn", { title: task.stacked_on }) : t("pilot.split.defaultBase") : null,
			[task.state === "done" ? "Review notes" : "Requested changes"]: task.feedback,
			"Original brief": task.brief, Source: task.source, "Original criteria": task.acceptance,
			[task.feedback && task.state !== "done" ? "Previous result" : "Result"]: task.result, Evidence: task.evidence })
			.map(([key, value]) => value && <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
		<TaskLinks task={task} />
	</dl>;
	return <li ref={item} id={"pilot-task-" + task.id} className={[status === "waiting" ? "pilot-waiting" : "", focus?.id === task.id ? "pilot-focus" : ""].join(" ").trim() || undefined}>
		<div className="pilot-row-actions">
		<button ref={button} className="pilot-row" aria-current={focused || undefined} aria-expanded={open} onClick={() => setOpen(!open)}>
			<Chevron width={14} />
			<Status width={16} className={done ? "pilot-green" : ""} />
			<span>
				<span className="pilot-title">{task.title}</span>
				<small>{task.id} · {task.priority}{task.assessment?.risk === "high" && " · High risk"}{task.assessment?.scope === "large" && " · Large"}{task.archived_at && " · Archived"}{!task.progress && " · " + (host === "pc" ? "PC" : host)}{stranded(task) && " · Owner stopped"}</small>
			</span>
			{task.progress ? <span className="pilot-count">{task.progress.done} / {task.progress.total}{task.state === "cancelled" && " · " + t("pilot.split.cancelled")}</span> :
				<small className={done ? "pilot-green" : ""}>{task.state === "open" && task.feedback ? "Changes requested" : statusLabel(status)}</small>}
		</button>
		{!task.archived_at && task.summary && <button aria-label={"Add subtask to " + task.id} title="Add subtask" onClick={() => plan({ parent: task.id })}><Plus width={15} /></button>}
		{task.state === "review" && task.reviewer === "principal" && actor === "principal" &&
			<button aria-label={"Review " + task.id} onClick={() => plan({ edit: task })}>Review</button>}
		{canRelease(task, actor) && <button aria-label={"Release " + task.id} title="Release the claim" onClick={() => release(task)}>Release</button>}
		{actor === "principal" && archiveAllowed(task.id) && <button disabled={busy} aria-label={(task.archived_at ? "Restore " : "Archive ") + task.id} onClick={() => archive(task)}>{task.archived_at ? "Restore" : "Archive"}</button>}
		{canPlan(task, actor) && <button aria-label={"Edit " + task.id} title="Edit task" onClick={() => plan({ edit: task })}><Pencil width={14} /></button>}
		{canSplit(task, actor) && <button title={t("pilot.split.action")} aria-label={t("pilot.split.title", { id: task.id })} onClick={() => plan({ split: task })}>{t("pilot.split.split")}</button>}
		{task.split && task.state === "open" && actor === "principal" &&
			<button aria-label={t("pilot.split.cancelTitle", { id: task.id })} onClick={() => plan({ cancel: task })}>{t("pilot.split.cancel")}</button>}
		</div>
		{!task.summary && <TaskDependencies task={task} />}
		<PilotTaskPRs task={task} />
		{open && (task.split ? <details><summary>{t("pilot.split.parent")}</summary>{details}</details> : details)}
		{open && task.progress && <ul>{task.children?.map(child =>
			<TaskRow key={child.id} task={child} actor={actor} plan={plan} archive={archive} busy={busy} archiveAllowed={archiveAllowed} release={release} stranded={stranded} />)}</ul>}
	</li>;
}

function Definition({ definition }: { definition?: TaskDefinition | null }) {
	if (!definition) return null;
	return <>
		<dt>Task type</dt><dd>{definition.type === "execution" ? "Execution" : "Discovery"}</dd>
		{taskSections[definition.type].map(([key, label]) => definition[key] &&
			<div key={key}><dt>{label}</dt><dd>{definition[key]}</dd></div>)}
	</>;
}

/** The assessment and the review outcome side by side, to see if the levels were too low. */
export function AssessmentDetails({ task }: { task: PilotTask }) {
	const a = task.assessment;
	return <>
		<div><dt>Assessment</dt><dd>{a ? `Judgement ${a.judgement} · Risk ${a.risk} · Scope ${a.scope}` : "Not assessed"}</dd></div>
		{a && <div><dt>Reason</dt><dd>{a.reason}</dd></div>}
		{!!a?.skills?.length && <div><dt>Skills</dt><dd>{a.skills.join(", ")}</dd></div>}
		{a && <div><dt>Allowed agents</dt><dd>{a.allowed_agents?.length ? a.allowed_agents.join(", ") : "Not set"}</dd></div>}
		{!task.summary && task.reviewer && <div><dt>Review outcome</dt><dd>{reviewOutcomeLabel(task)}</dd></div>}
	</>;
}

function TaskLinks({ task }: { task: PilotTask }) {
	const { project } = useContext(Machines)!;
	const { data, isError } = useQuery({ queryKey: ["pilot-task", project, task.id, task.revision], queryFn: () => aoBridge.remotes.taskDetails(task.id, project), retry: false });
	return <><div><dt>Depends on</dt><dd>{data ? [...data.dependencies, ...(data.inherited_dependencies ?? [])].join(", ") || "None" : isError ? "Unavailable" : "Loading…"}</dd></div>
		{!!data?.history?.length && <div><dt>Task history</dt><dd>{data.history.map(event =>
			<details key={event.revision}>
				<summary>R{event.revision} · {event.actor} · {event.action === "reviewed" ?
					event.state === "done" ? "approved" : "requested changes" : event.action}</summary>
				<time>{event.created_at}</time>
				<strong>{event.title}</strong>
				<dl><Definition definition={event.definition} />
					{event.result && <><dt>Result</dt><dd>{event.result}</dd><dt>Evidence</dt><dd>{event.evidence}</dd></>}
					{event.feedback && <><dt>Review notes</dt><dd>{event.feedback}</dd></>}
				</dl>
			</details>)}</dd></div>}
	</>;
}

function TaskTree({ onNew, available, focus: requested }: { onNew: () => void; available: boolean; focus?: PilotTask }) {
	const { project } = useContext(Machines)!;
	const [graph, setGraph] = useState(false);
	const { data, isError, isFetching, refetch } = usePilotTaskTree(project);
	const [search, setSearch] = useState("");
	const [state, setState] = useState("");
	const [archived, setArchived] = useState(false);
	const [busy, setBusy] = useState(false);
	const [archiveError, setArchiveError] = useState("");
	const pending = useRef(false);
	const [target, plan] = useState<PlanTarget>();
	const [releasing, setReleasing] = useState<PilotTask>();
	const [saved, setSaved] = useState("");
	const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);
	const index = useMemo(() => indexTasks(data?.tasks ?? []), [data]);
	const tasks = orderGroups([...filterTasks(filterArchive(data?.tasks ?? [], archived), search, state, task => taskStatus(task, index))].reverse());
	const byId = index.byId;
	// Jump to a task from a dependency label. Clear the filters that could hide it.
	function goto(id: string) {
		const target = index.byId.get(id);
		if (!target) return;
		setGraph(false);
		setSearch("");
		setState("");
		setArchived(Boolean(target.archived_at));
		setFocus({ id, n: Date.now() });
	}
	useEffect(() => {
		if (!focus) return;
		const timer = setTimeout(() => setFocus(null), 2500);
		return () => clearTimeout(timer);
	}, [focus]);
	const sessionStopped = useContext(SessionStopped);
	const agents = useQueueRoles(project).data?.agents;
	// A claim is stranded when the session of its owner stopped. Only the Principal can release it.
	const stranded = (task: PilotTask) => {
		const owner = task.state === "running" && agents?.find(agent => agent.id === task.owner);
		return !!owner && sessionStopped(owner.host, owner.session);
	};
	const strandedTasks = data?.actor === "principal" && !archived ? [...byId.values()].filter(task => canRelease(task, data.actor) && stranded(task)) : [];
	// A jump from a pull request link opens its task the same way as a dependency label.
	const handled = useRef<PilotTask>(undefined);
	useEffect(() => {
		if (!requested || handled.current === requested || !index.byId.has(requested.id)) return;
		handled.current = requested;
		goto(requested.id);
	}, [requested, index]);
	const archiveAllowed = (id: string) => {
		const task = byId.get(id);
		if (!task) return false;
		if (task.archived_at) return !task.parent || !byId.get(task.parent)?.archived_at;
		return !archived && canArchive(task);
	};

	// Send one change and refresh the tree. The message shows after the queue accepts it.
	async function apply(change: PlanChange, message: string) {
		if (pending.current) return;
		pending.current = true;
		setBusy(true);
		setArchiveError("");
		try {
			const result = await aoBridge.remotes.changePlan(change, project);
			if ("error" in result) setArchiveError(result.error);
			else setSaved(message);
		} catch {
			setArchiveError("Cannot confirm the change. Refresh the task list.");
		} finally {
			await refetch();
			setBusy(false);
			pending.current = false;
		}
	}
	function archive(task: PilotTask) {
		return apply({ kind: task.archived_at ? "restore" : "archive", id: task.id, revision: task.revision, requestId: crypto.randomUUID() },
			task.id + (task.archived_at ? " restored" : " archived"));
	}
	return <section className="pilot-tree" aria-label="Shared task tree">
		<header><h2>Tasks</h2>
			<button title="Refresh tasks" aria-label="Refresh tasks" disabled={isFetching} onClick={() => void refetch()}><RefreshCw width={15} /></button>
			<button disabled={!data || isError} onClick={() => plan({})}><Plus width={15} /> New task</button>
			<button disabled={!available} onClick={onNew}><Plus width={15} /> New agent</button>
		</header>
		{data && !archived && <div className="pilot-progress"><progress value={data.progress.done} max={data.progress.total || 1} />
			{data.progress.done} of {data.progress.total} done</div>}
		<div className="pilot-views">
			<button aria-pressed={!graph} onClick={() => setGraph(false)}>Task tree</button>
			<button aria-pressed={graph} onClick={() => setGraph(true)}>Dependencies</button>
		</div>
		<div className="pilot-filters">
			<label><Search width={15} /><input aria-label="Search tasks" placeholder="Search tasks" value={search} onChange={e => setSearch(e.target.value)} /></label>
			<select aria-label="Task archive" value={archived ? "archived" : "active"} onChange={e => { setArchived(e.target.value === "archived"); setState(""); }}><option value="active">Active tasks</option><option value="archived">Archived tasks</option></select>
			<select aria-label="Filter tasks" value={state} onChange={e => setState(e.target.value)}>
				<option value="">All states</option>
				{["open", "ready", "waiting", "running", "review", "done", "cancelled"].map(s => <option key={s}>{s}</option>)}
			</select>
		</div>
		{archiveError && <p role="alert">{archiveError}</p>}
		{isError && <p role="alert">Queue unavailable. {data && "Showing the last update. "}Check Tailscale and refresh.</p>}
		{!data && !isError && <p>Loading shared tasks…</p>}
		{data && !tasks.length && <p>{search || state || archived ? "No matching tasks." : "Use New task to start a plan."}</p>}
		<StrandedClaims tasks={strandedTasks} release={setReleasing} />
		{saved && <div className="pilot-saved" role="status">{saved}<button aria-label="Dismiss" onClick={() => setSaved("")}><X width={14} /></button></div>}
		{graph && data ? <DependencyGraph tasks={tasks} actor={data.actor} plan={plan} tree={data.tasks} apply={apply} archive={archive} archiveAllowed={archiveAllowed} /> : <TreeLinks.Provider value={{ index, focus, goto, selected: requested?.id }}><ul key={archived + "/" + state + "/" + search + "/" + saved}>{tasks.map(task => <TaskRow key={task.id} task={task} actor={data!.actor} plan={plan} archive={archive} busy={busy} archiveAllowed={archiveAllowed} release={setReleasing} stranded={stranded} />)}</ul></TreeLinks.Provider>}
		{releasing && <ReleaseDialog project={project} task={releasing} stopped={stranded(releasing)} close={() => setReleasing(undefined)}
			released={task => { setSaved(task.id + " released"); void refetch(); }} />}
		{target && data && ((target.split || target.cancel) ?
			<SplitDialog project={project} actor={data.actor} task={(target.split ?? target.cancel)!} cancel={!!target.cancel}
				close={() => plan(undefined)} saved={saveTask} /> :
			<PlanDialog project={project} target={target} tree={data} close={() => plan(undefined)} saved={saveTask} />)}
	</section>;

	function saveTask(task: PilotTask) {
			setSaved(task.id + " saved");
			setSearch("");
			setState("");
			void refetch();
	}
}

type Props = {
	routeProject?: string | null;
	remoteId?: string;
	local: readonly WorkspaceSummary[];
	remote?: readonly WorkspaceSummary[];
	connected: boolean;
	/** The remote host has listed its projects and sessions. */
	remoteReady?: boolean;
	activeId?: string;
	activeHost?: string;
	composing: boolean;
	sidebarOpen: boolean;
	onRetry: () => void;
	children: ReactNode;
};

export function PilotWorkspace({ routeProject, remoteId, local, remote, connected, remoteReady, activeId, activeHost, composing, sidebarOpen, onRetry, children }: Props) {
	const { t } = useTranslation();
	// An empty pane keeps the project of the last tab, so a split does not change the agent list.
	const lastProject = useRef(PILOT_PROJECT);
	const project = usePilotLayoutStore(state => activeTab(focusedPane(state.layout))?.project) ?? lastProject.current;
	lastProject.current = project;
	const reveal = usePilotLayoutStore(state => state.reveal);
	const [dialog, setDialog] = useState<"add" | "link">();
	const [taskFocus, setTaskFocus] = useState<{ project: string; task: PilotTask }>();
	const projects = new Map([[PILOT_PROJECT, "Shared tasks"]]);
	for (const w of [...local, ...(remote ?? [])]) {
		if ((!w.hostId || w.hostId === remoteId) && isSharedProject(w.id) && !projects.has(w.id)) projects.set(w.id, w.name);
	}
	const hostOf = (id: string) => ({
		pc: local.find(w => w.id === id && !w.hostId),
		closet: remote?.find(w => w.id === id && w.hostId === remoteId),
	});
	/** Every session of a machine, or undefined while its list is not available. */
	const sessionsOn = (host?: string) => (host ? remote?.filter(w => w.hostId === host) : local.filter(w => !w.hostId))?.flatMap(w => w.sessions);
	usePilotRouteSync({ project: routeProject, session: activeId, host: activeHost, composing }, !!remoteId);
	usePilotPrune({ localReady: !!remoteId, remoteId: remoteId ?? "", remoteReady: !!remoteId && connected && !!remoteReady, known: {
		projects: new Set(projects.keys()),
		sessions: host => { const list = sessionsOn(host); return list && new Set(list.map(s => s.id)); },
	} });
	// Before the early return below, so that the hook order stays the same.
	const shells = useShellTerminals().data;
	if (!remoteId) return children;
	const { pc, closet } = hostOf(project);
	const choose = (id: string) => {
		setDialog(undefined);
		reveal({ kind: "tasks", project: id });
	};
	const online = Boolean(connected && closet);
	// The agents of every shared project on both machines, not only the selected project.
	const agentProjects = [...projects].map(([id, name]) => {
		const { pc: here, closet: there } = hostOf(id);
		return { id, name, entries: [here, there].flatMap(w => w ? sortedSessions(w.sessions).filter(s => !s.isTerminated)
			.map(s => ({ session: s, host: w.hostId })) : []) };
	});
	const machinesOf = (id: string) => {
		const hosts = hostOf(id);
		return { remoteId, project: id, pc: !!hosts.pc, online: Boolean(connected && hosts.closet) };
	};
	const newAgent = (id = project) => {
		const { pc: here, online: up } = machinesOf(id);
		reveal({ kind: "new", project: id, host: up && (!here || activeHost) ? remoteId : undefined });
	};
	const describe = (tab: PilotTab): PilotTabInfo => {
		const projectName = projects.get(tab.project) ?? tab.project;
		if (tab.kind === "tasks") return { title: projectName, projectName };
		if (tab.kind === "terminal") return { title: shells?.find(shell => shell.handleId === tab.handle)?.title ?? "Terminal", projectName, machine: "PC" };
		if (tab.kind === "memory") return { title: t("pilot.memory.tabTitle", { name: projectName }), projectName };
		const machine = tab.host ? connected ? "the-closet" : "the-closet offline" : "PC";
		if (tab.kind === "new") return { title: "New agent", projectName, machine };
		const session = sessionsOn(tab.host)?.find(s => s.id === tab.session);
		return { title: session?.title || tab.session, projectName, machine, session };
	};
	const sessionStopped = (host: string | null, session: string | null) => {
		if (!host || !session) return false;
		const list = host === "pc" ? sessionsOn() : connected && remoteReady ? sessionsOn(remoteId) : undefined;
		if (!list) return false;
		const found = list.find(item => item.id === session);
		return !found || !!found.isTerminated;
	};
	return <PilotTaskNavigation.Provider value={(id, task) => {
		setTaskFocus({ project: id, task: { ...task } });
		reveal({ kind: "tasks", project: id });
	}}>
	<SessionStopped.Provider value={sessionStopped}><Machines.Provider value={{ remoteId, online, project, pc: !!pc }}><PilotDragProvider>
		<ResizablePanelGroup orientation="horizontal" className="pilot-workspace">
			{sidebarOpen && <ResizablePanel id="agents" minSize="155px" defaultSize="212px" maxSize="330px">
				<aside className="pilot-rail">
					<div><small>Projects</small><button aria-label="Add project" title="Add project" onClick={() => setDialog("add")}><Plus width={16} /></button></div>
					<section className="pilot-projects">{[...projects].map(([id, name]) =>
						<div key={id} className="pilot-project-row">
							<DragButton tab={{ kind: "tasks", project: id }} label={name} className="pilot-project" aria-current={project === id} title={name} onClick={() => choose(id)}><FolderTree width={16} /><span>{name}</span></DragButton>
							{id !== PILOT_PROJECT && <Button type="button" variant="quiet" size="icon-xs" aria-label={t("pilot.memory.open", { name })} title={t("pilot.memory.openTitle")} onClick={() => reveal({ kind: "memory", project: id })}><BookOpen width={14} height={14} /></Button>}
						</div>)}</section>
					{!projects.has(project) && <small>Selected project unavailable</small>}
					{project !== PILOT_PROJECT && connected && (!!pc !== !!closet) && <button onClick={() => setDialog("link")}>Connect {pc ? "the-closet" : "PC"}</button>}
					{dialog && <ProjectDialog remoteId={remoteId} connected={connected} close={() => setDialog(undefined)} select={choose}
						existing={dialog === "link" ? { id: project, name: projects.get(project)!, pc: !!pc, remote: !!closet } : undefined} />}
					<div><small>Agents</small><button disabled={!pc && !online} onClick={() => newAgent()} aria-label="Start a new agent"><MessageSquarePlus width={17} /></button></div>
					<PilotQueueVersion project={project} />
					<PilotAgentGroups projects={agentProjects} activeProject={project} activeId={activeId} activeHost={activeHost}
						select={(id, { session, host }) => reveal({ kind: "chat", project: id, session: session.id, host })} />
					<SidebarUsageSummary hosts={[{ hostId: remoteId, label: "the-closet", status: connected ? "connected" : "offline" }]} />
					<footer><span><Laptop width={15} />PC <small>Local</small></span>
						<span><Server width={15} />the-closet {connected ? <small className="pilot-green">Online</small> : <button onClick={onRetry}>Retry</button>}</span>
						<PilotAppearance />
						<PilotUpdate />
					</footer>
				</aside>
			</ResizablePanel>}
			{sidebarOpen && <ResizableHandle />}
			<ResizablePanel id="panes" minSize="350px">
				<PilotPanes describe={describe}
					renderMemory={tab => <MemoryTab key={tab.project} name={projects.get(tab.project) ?? tab.project}
						project={{ id: tab.project, hostId: machinesOf(tab.project).pc ? undefined : remoteId }} />}
					wrap={(tab, content) => <Machines.Provider value={machinesOf(tab.project)}>{content}</Machines.Provider>}
					renderTasks={tab => {
						const machines = machinesOf(tab.project);
						return <TaskTree available={machines.pc || machines.online} onNew={() => newAgent(tab.project)}
							focus={taskFocus?.project === tab.project ? taskFocus.task : undefined} />;
					}} />
			</ResizablePanel>
		</ResizablePanelGroup></PilotDragProvider>
	</Machines.Provider></SessionStopped.Provider>
	</PilotTaskNavigation.Provider>;
}
