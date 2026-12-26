import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { QUEUE_ROLES } from "../../shared/pilot-tree";
import { agentModelsQueryOptions } from "../hooks/useAgentModelsQuery";
import { recordedModelName } from "../lib/agent-model-choices";
import { agentLabel } from "../lib/agent-options";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";
import { ChevronDown, ChevronRight } from "./app-icons";
import { DragButton } from "./PilotDrag";
import { PilotRoleMenu, PilotRoleRequests, queueRoleOf, useQueueRoles, useRoleLabel } from "./PilotRoles";
import { formatEffortLabel } from "./settings/EffortPicker";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

type Entry = { session: WorkspaceSession; host?: string };
export type PilotProject = { id: string; name: string; entries: Entry[] };

/** The role groups of a project, in display order. */
const ROLE_ORDER = ["planner", "orchestrator", "chief", "worker", "thread", "other"] as const;
type Bucket = typeof ROLE_ORDER[number];

const COLLAPSED_KEY = "ao.pilot.agent-collapsed";
/** The manual groups of an earlier version. AO removes this data. */
const OLD_GROUPS_PREFIX = "ao.pilot.agent-groups.";

function agentKey(project: string, entry: Entry) {
	return JSON.stringify([project, entry.host ?? null, entry.session.id]);
}

function readCollapsed(): Set<string> {
	try {
		const old: string[] = [];
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (key?.startsWith(OLD_GROUPS_PREFIX)) old.push(key);
		}
		for (const key of old) localStorage.removeItem(key);
		const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
		if (Array.isArray(raw)) return new Set(raw.filter((item): item is string => typeof item === "string"));
	} catch {
		// Show every group open if the saved state cannot be read.
	}
	return new Set();
}

/** The role group of an agent: its queue role, else the session kind. */
function bucketOf(tier: string | undefined, session: WorkspaceSession): Bucket {
	if (tier) return (ROLE_ORDER as readonly string[]).includes(tier) ? tier as Bucket : "other";
	return isOrchestratorSession(session) ? "orchestrator" : "worker";
}

/**
 * The row text after the title. The short text shows the machine, the model and
 * the effort. The full text adds the agent type for the tooltip. Without a model
 * the agent type stays in the short text.
 */
export function agentRowMeta(machine: string, agent: string, model?: string, effort?: string): { short: string; full: string } {
	const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
	return model ? { short: join(machine, model, effort), full: join(machine, agent, model, effort) } : { short: join(machine, agent, effort), full: join(machine, agent, effort) };
}

function AgentRow({ project, entry, pending, current, select }: {
	project: string;
	entry: Entry;
	pending?: string;
	current: boolean;
	select: (project: string, entry: Entry) => void;
}) {
	const { t } = useTranslation();
	const { session, host } = entry;
	const title = session.title || session.id;
	const model = session.model?.trim() || undefined;
	const effort = session.effort && session.effort !== "default" ? formatEffortLabel(session.effort, t) : undefined;
	// The session stores the model id. Its name comes from the catalog of the host that runs it.
	const catalog = useQuery({ ...agentModelsQueryOptions(session.provider, "", host, true), enabled: Boolean(model) }).data;
	const meta = agentRowMeta(host ? "the-closet" : "PC", agentLabel(session.provider),
		model && recordedModelName(session.provider, model, catalog?.models ?? []), effort);
	return <div className="pilot-agent-row">
		<Tooltip>
			<TooltipTrigger asChild>
				<DragButton tab={{ kind: "chat", project, session: session.id, host }} label={title} aria-current={current} onClick={() => select(project, entry)}>
					<span>{title}</span>
					<small>{meta.short}{pending && " · " + pending}</small>
				</DragButton>
			</TooltipTrigger>
			<TooltipContent side="right">{meta.full}</TooltipContent>
		</Tooltip>
		<PilotRoleMenu project={project} entry={entry} title={title} />
	</div>;
}

function Heading({ open, level, name, count, toggle }: { open: boolean; level: "project" | "role"; name: string; count: number; toggle: () => void }) {
	const Chevron = open ? ChevronDown : ChevronRight;
	return <button className={"pilot-agent-heading pilot-agent-level-" + level} aria-expanded={open} aria-label={name + ", " + count + (count === 1 ? " agent" : " agents")} onClick={toggle}>
		<Chevron width={14} /><span>{name}</span><small>{count}</small>
	</button>;
}

function ProjectAgents({ project, collapsed, toggle, activeProject, activeId, activeHost, select }: {
	project: PilotProject;
	collapsed: Set<string>;
	toggle: (key: string) => void;
	activeProject: string;
	activeId?: string;
	activeHost?: string;
	select: (project: string, entry: Entry) => void;
}) {
	const { t } = useTranslation();
	const roleLabel = useRoleLabel();
	const roles = useQueueRoles(project.id).data;
	const label = (bucket: Bucket) => (QUEUE_ROLES as readonly string[]).includes(bucket) ? roleLabel(bucket as typeof QUEUE_ROLES[number]) :
		bucket[0].toUpperCase() + bucket.slice(1);
	const rows = project.entries.map(entry => {
		const role = queueRoleOf(roles, entry.session.id, entry.host);
		return { entry, role, bucket: bucketOf(role.agent?.tier ?? role.role ?? undefined, entry.session) };
	});
	const open = !collapsed.has(project.id);

	return <section className="pilot-agent-project" aria-label={project.name}>
		<Heading open={open} level="project" name={project.name} count={rows.length} toggle={() => toggle(project.id)} />
		{open && <>
			<PilotRoleRequests project={project.id} entries={project.entries} />
			{!rows.length && <small className="pilot-agent-empty">No agents</small>}
			{ROLE_ORDER.map(bucket => {
				const members = rows.filter(row => row.bucket === bucket);
				if (!members.length) return null;
				const key = project.id + "/" + bucket;
				const roleOpen = !collapsed.has(key);
				return <div key={bucket} className="pilot-agent-role" role="group" aria-label={project.name + " " + label(bucket)}>
					<Heading open={roleOpen} level="role" name={label(bucket)} count={members.length} toggle={() => toggle(key)} />
					{roleOpen && members.map(({ entry, role }) => <AgentRow key={agentKey(project.id, entry)} project={project.id} entry={entry}
						current={project.id === activeProject && entry.session.id === activeId && entry.host === activeHost} select={select}
						pending={role.pending ? t("pilot.role.requested", { role: roleLabel(role.pending.role) }) : undefined} />)}
				</div>;
			})}
		</>}
	</section>;
}

/** Every agent of every shared project, grouped by project and then by role. */
export function PilotAgentGroups({ projects, activeProject, activeId, activeHost, select }: {
	projects: PilotProject[];
	activeProject: string;
	activeId?: string;
	activeHost?: string;
	select: (project: string, entry: Entry) => void;
}) {
	const [collapsed, setCollapsed] = useState(readCollapsed);

	function toggle(key: string) {
		const next = new Set(collapsed);
		if (!next.delete(key)) next.add(key);
		setCollapsed(next);
		try {
			localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
		} catch {
			// The groups still work for this session if the device cannot save them.
		}
	}

	return <TooltipProvider><nav className="pilot-agent-groups" aria-label="Agents">
		{projects.map(project => <ProjectAgents key={project.id} project={project} collapsed={collapsed} toggle={toggle}
			activeProject={activeProject} activeId={activeId} activeHost={activeHost} select={select} />)}
	</nav></TooltipProvider>;
}
