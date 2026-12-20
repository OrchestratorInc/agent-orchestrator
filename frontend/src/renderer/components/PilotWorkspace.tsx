import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { createContext, useContext, useState, type ReactNode } from "react";
import { canPlan, PILOT_PROJECT, type PilotTask } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { sortedWorkerSessions, type WorkspaceSummary } from "../types/workspace";
import { ChevronDown, ChevronRight, Circle, CircleCheck, CircleDot, FolderTree, Laptop, Maximize2, MessageSquarePlus, Minimize2, Pencil, Plus, RefreshCw, Search, Server, X } from "./app-icons";
import { PlanDialog, type PlanTarget } from "./PilotPlan";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./ui/resizable";
import "./pilot-workspace.css";
import { SidebarUsageSummary } from "./usage/SidebarUsageSummary";

const Machines = createContext<{ remoteId: string; online: boolean } | null>(null);

export function PilotMachinePicker({ host, disabled, fallback }: { host?: string; disabled: boolean; fallback: ReactNode }) {
	const machines = useContext(Machines);
	const navigate = useNavigate();
	if (!machines) return fallback;
	return <div className="pilot-machines" role="group" aria-label="Run agent on">
		<span>Run on</span>
		{[undefined, machines.remoteId].map(id => {
			const Icon = id ? Server : Laptop;
			return <button type="button" key={id ?? "local"} aria-pressed={id === host}
				disabled={disabled || Boolean(id && !machines.online)}
				onClick={() => void navigate({ to: "/new", search: { project: PILOT_PROJECT, host: id }, replace: true })}>
				<Icon width={15} />{id ? "the-closet" : "PC"}
			</button>;
		})}
	</div>;
}

export function filterTasks(tasks: PilotTask[], search: string, state: string): PilotTask[] {
	const term = search.trim().toLowerCase();
	if (!term && !state) return tasks;
	return tasks.flatMap(task => {
		const children = filterTasks(task.children ?? [], term, state);
		const match = (!state || (!task.progress && task.state === state)) &&
			[task.id, task.title, task.owner, task.execution_host, ...task.hosts].some(value => value?.toLowerCase().includes(term));
		if (match) return [task];
		return children.length ? [{ ...task, children }] : [];
	});
}

function TaskRow({ task, actor, plan }: { task: PilotTask; actor: string; plan: (target: PlanTarget) => void }) {
	const [open, setOpen] = useState(Boolean(task.progress));
	const done = task.progress ? task.progress.total > 0 && task.progress.done === task.progress.total : task.state === "done";
	const Status = done ? CircleCheck : task.state === "running" ? CircleDot : Circle;
	const Chevron = open ? ChevronDown : ChevronRight;
	const host = task.execution_host || task.hosts.map(h => h === "pc" ? "PC" : h === "any" ? "Any machine" : h).join(", ");
	return <li>
		<div className="pilot-row-actions">
		<button className="pilot-row" aria-expanded={open} onClick={() => setOpen(!open)}>
			<Chevron width={14} />
			<Status width={16} className={done ? "pilot-green" : ""} />
			<span>
				<span className="pilot-title">{task.title}</span>
				<small>{task.id} · {task.priority}{!task.progress && " · " + (host === "pc" ? "PC" : host)}</small>
			</span>
			{task.progress ? <span className="pilot-count">{task.progress.done} / {task.progress.total}</span> :
				<small className={done ? "pilot-green" : ""}>{task.state}</small>}
		</button>
		{task.summary && <button aria-label={"Add subtask to " + task.id} title="Add subtask" onClick={() => plan({ parent: task.id })}><Plus width={15} /></button>}
		{canPlan(task, actor) && <button aria-label={"Edit " + task.id} title="Edit task" onClick={() => plan({ edit: task })}><Pencil width={14} /></button>}
		</div>
		{open && (task.progress ? <ul>{task.children?.map(child =>
			<TaskRow key={child.id} task={child} actor={actor} plan={plan} />)}</ul> :
			<dl>{Object.entries({ Owner: task.owner ?? "Unassigned", Brief: task.brief, Result: task.result, Evidence: task.evidence })
				.map(([key, value]) => value && <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}
				<TaskLinks task={task} />
			</dl>)}
	</li>;
}

function TaskLinks({ task }: { task: PilotTask }) {
	const { data, isError } = useQuery({ queryKey: ["pilot-task", task.id, task.revision], queryFn: () => aoBridge.remotes.taskDetails(task.id), retry: false });
	return <div><dt>Depends on</dt><dd>{data ? data.dependencies.join(", ") || "None" : isError ? "Unavailable" : "Loading…"}</dd></div>;
}

function TaskTree({ onNew }: { onNew: () => void }) {
	const { data, isError, isFetching, refetch } = useQuery({
		queryKey: ["pilot-tree", PILOT_PROJECT], queryFn: () => aoBridge.remotes.taskTree(),
		refetchInterval: 10000, retry: false,
	});
	const [search, setSearch] = useState("");
	const [state, setState] = useState("");
	const [target, plan] = useState<PlanTarget>();
	const [saved, setSaved] = useState("");
	const tasks = [...filterTasks(data?.tasks ?? [], search, state)].reverse();
	return <section className="pilot-tree" aria-label="Shared task tree">
		<header><h2>Tasks</h2>
			<button title="Refresh tasks" aria-label="Refresh tasks" disabled={isFetching} onClick={() => void refetch()}><RefreshCw width={15} /></button>
			<button disabled={!data || isError} onClick={() => plan({})}><Plus width={15} /> New task</button>
			<button onClick={onNew}><Plus width={15} /> New agent</button>
		</header>
		{data && <div className="pilot-progress"><progress value={data.progress.done} max={data.progress.total || 1} />
			{data.progress.done} of {data.progress.total} done</div>}
		<div className="pilot-filters">
			<label><Search width={15} /><input aria-label="Search tasks" placeholder="Search tasks" value={search} onChange={e => setSearch(e.target.value)} /></label>
			<select aria-label="Filter tasks" value={state} onChange={e => setState(e.target.value)}>
				<option value="">All states</option>
				{["open", "running", "review", "done", "cancelled"].map(s => <option key={s}>{s}</option>)}
			</select>
		</div>
		{isError && <p role="alert">Queue unavailable. {data && "Showing the last update. "}Check Tailscale and refresh.</p>}
		{!data && !isError && <p>Loading shared tasks…</p>}
		{data && !tasks.length && <p>{search || state ? "No matching tasks." : "Use New task to start a plan."}</p>}
		{saved && <div className="pilot-saved" role="status">{saved}<button aria-label="Dismiss" onClick={() => setSaved("")}><X width={14} /></button></div>}
		<ul key={state + "/" + search + "/" + saved}>{tasks.map(task => <TaskRow key={task.id} task={task} actor={data!.actor} plan={plan} />)}</ul>
		{target && data && <PlanDialog target={target} tree={data} close={() => plan(undefined)} saved={task => {
			setSaved(task.id + " saved");
			setSearch("");
			setState("");
			void refetch();
		}} />}
	</section>;
}

type Props = {
	remoteId?: string;
	local: readonly WorkspaceSummary[];
	remote?: readonly WorkspaceSummary[];
	connected: boolean;
	activeId?: string;
	activeHost?: string;
	composing: boolean;
	sidebarOpen: boolean;
	onRetry: () => void;
	children: ReactNode;
};

export function PilotWorkspace({ remoteId, local, remote, connected, activeId, activeHost, composing, sidebarOpen, onRetry, children }: Props) {
	const navigate = useNavigate();
	const [expanded, setExpanded] = useState(false);
	if (!remoteId) return children;
	const pc = local.find(w => w.id === PILOT_PROJECT && !w.hostId);
	const closet = remote?.find(w => w.id === PILOT_PROJECT && w.hostId === remoteId);
	const online = Boolean(connected && closet);
	const sessions = [pc, closet].flatMap(w => w ? sortedWorkerSessions(w.sessions).filter(s => !s.isTerminated)
		.map(s => ({ session: s, host: w.hostId })) : []);
	const chat = composing || !!activeId;
	const newAgent = () => {
		setExpanded(false);
		void navigate({ to: "/new", search: { project: PILOT_PROJECT, host: online ? activeHost : undefined } });
	};
	return <Machines.Provider value={{ remoteId, online }}>
		<ResizablePanelGroup orientation="horizontal" className="pilot-workspace">
			{sidebarOpen && <ResizablePanel id="agents" minSize="155px" defaultSize="212px" maxSize="330px">
				<aside className="pilot-rail">
					<small>Project</small>
					<button className="pilot-project" onClick={() => void navigate({ to: "/" })}><FolderTree width={17} />Shared tasks</button>
					<div><small>Agents</small><button onClick={newAgent} aria-label="Start a new agent"><MessageSquarePlus width={17} /></button></div>
					<nav>{sessions.map(({ session, host }) =>
						<button key={(host ?? "local") + "/" + session.id} aria-current={session.id === activeId && host === activeHost}
							onClick={() => void navigate(sessionNavigateTarget(PILOT_PROJECT, session.id, host))}>
							<span>{session.title || session.id}</span>
							<small>{host ? "the-closet" : "PC"} · {session.provider === "claude-code" ? "Claude" : session.provider}</small>
						</button>)}</nav>
					<SidebarUsageSummary hosts={[{ hostId: remoteId, label: "the-closet", status: online ? "connected" : "offline" }]} />
					<footer><span><Laptop width={15} />PC <small>Local</small></span>
						<span><Server width={15} />the-closet {online ? <small className="pilot-green">Online</small> : <button onClick={onRetry}>Retry</button>}</span>
					</footer>
				</aside>
			</ResizablePanel>}
			{sidebarOpen && <ResizableHandle />}
			{(!chat || !expanded) && <ResizablePanel id="tasks" minSize="245px" defaultSize="36%">
				<TaskTree onNew={newAgent} />
			</ResizablePanel>}
			{chat && !expanded && <ResizableHandle />}
			{chat && <ResizablePanel id="chat" minSize="350px">
				<section className="pilot-chat" aria-label="Agent chat">
					<header><h2>{composing ? "New agent" : "Chat"}</h2>
						<span>{activeHost ? online ? "the-closet" : "the-closet offline" : "PC"}</span>
						<button aria-label={expanded ? "Show tasks" : "Expand chat"} onClick={() => setExpanded(!expanded)}>
							{expanded ? <Minimize2 width={15} /> : <Maximize2 width={15} />}</button>
						<button aria-label="Close chat pane" onClick={() => void navigate({ to: "/" })}><X width={16} /></button>
					</header>
					{children}
				</section>
			</ResizablePanel>}
		</ResizablePanelGroup>
	</Machines.Provider>;
}
