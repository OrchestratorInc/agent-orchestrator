import { useState } from "react";
import type { WorkspaceSession } from "../types/workspace";
import { ChevronDown, ChevronRight, FolderPlus, Pencil, Trash2 } from "./app-icons";
import { useTranslation } from "react-i18next";
import { DragButton } from "./PilotDrag";
import { chatRole, PilotRoleMenu, queueRoleOf, useQueueRoles, useRoleLabel } from "./PilotRoles";

type Entry = { session: WorkspaceSession; host?: string };
type Group = { id: string; name: string; collapsed: boolean };
type Layout = { groups: Group[]; memberships: Record<string, string> };

function agentKey(entry: Entry) {
	return JSON.stringify([entry.host ?? null, entry.session.id]);
}

function readLayout(key: string): Layout {
	try {
		const raw = JSON.parse(localStorage.getItem(key) ?? "null") as Layout | null;
		if (raw && Array.isArray(raw.groups) && raw.memberships && typeof raw.memberships === "object") {
			return {
				groups: raw.groups.filter(g => typeof g.id === "string" && typeof g.name === "string"),
				memberships: raw.memberships,
			};
		}
	} catch {
		// Start with an empty layout if the saved data cannot be read.
	}
	return { groups: [], memberships: {} };
}

export function PilotAgentGroups({ project, entries, activeId, activeHost, select }: {
	project: string;
	entries: Entry[];
	activeId?: string;
	activeHost?: string;
	select: (entry: Entry) => void;
}) {
	const storageKey = "ao.pilot.agent-groups." + project;
	const [layout, setLayout] = useState(() => readLayout(storageKey));
	const [editing, setEditing] = useState<string>();
	const [name, setName] = useState("");
	const [error, setError] = useState("");
	const roles = useQueueRoles(project).data;
	const { t } = useTranslation();
	const roleLabel = useRoleLabel();

	function save(next: Layout) {
		setLayout(next);
		try {
			localStorage.setItem(storageKey, JSON.stringify(next));
			setError("");
		} catch {
			setError("Cannot save the agent groups on this device.");
		}
	}

	function startEdit(group?: Group) {
		setEditing(group?.id ?? "");
		setName(group?.name ?? "");
		setError("");
	}

	function saveGroup() {
		const title = name.trim();
		if (!title || layout.groups.some(group => group.id !== editing && group.name.toLowerCase() === title.toLowerCase())) {
			setError("Enter a unique group name.");
			return;
		}
		const groups = editing ? layout.groups.map(group => group.id === editing ? { ...group, name: title } : group) :
			[...layout.groups, { id: crypto.randomUUID(), name: title, collapsed: false }];
		save({ ...layout, groups });
		setEditing(undefined);
	}

	function removeGroup(id: string) {
		save({
			groups: layout.groups.filter(group => group.id !== id),
			memberships: Object.fromEntries(Object.entries(layout.memberships).filter(([, groupId]) => groupId !== id)),
		});
		setEditing(undefined);
	}

	function move(entry: Entry, groupId: string) {
		const memberships = { ...layout.memberships };
		if (groupId) memberships[agentKey(entry)] = groupId;
		else delete memberships[agentKey(entry)];
		save({ ...layout, memberships });
	}

	function groupFor(entry: Entry) {
		const id = layout.memberships[agentKey(entry)];
		return layout.groups.some(group => group.id === id) ? id : "";
	}

	function row(entry: Entry) {
		const { session, host } = entry;
		const title = session.title || session.id;
		const role = queueRoleOf(roles, session.id, host);
		return <div key={agentKey(entry)} className="pilot-agent-row">
			<DragButton tab={{ kind: "chat", project, session: session.id, host }} label={title} aria-current={session.id === activeId && host === activeHost} onClick={() => select(entry)}>
				<span>{title}</span>
				<small>{host ? "the-closet" : "PC"} · {session.provider === "claude-code" ? "Claude" : session.provider} · {roleLabel(chatRole(role, session))}
					{role.pending && " · " + t("pilot.role.requested", { role: roleLabel(role.pending.role) })}</small>
			</DragButton>
			<PilotRoleMenu project={project} entry={entry} title={title} />
			{layout.groups.length > 0 && <select aria-label={"Move " + title + " to group"} title="Move agent to group"
				value={groupFor(entry)} onChange={event => move(entry, event.target.value)}>
				<option value="">Ungrouped</option>
				{layout.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
			</select>}
		</div>;
	}

	return <nav className="pilot-agent-groups" aria-label="Agent groups">
		<button className="pilot-group-add" onClick={() => startEdit()}><FolderPlus width={14} /> Add group</button>
		{editing !== undefined && <form className="pilot-group-form" onSubmit={event => { event.preventDefault(); saveGroup(); }}>
			<label>Group name<input autoFocus value={name} maxLength={80} onChange={event => setName(event.target.value)} /></label>
			<div><button type="submit">Save group</button><button type="button" onClick={() => setEditing(undefined)}>Cancel</button></div>
		</form>}
		{error && <small role="alert">{error}</small>}
		{layout.groups.map(group => {
			const members = entries.filter(entry => groupFor(entry) === group.id);
			return <section key={group.id} className="pilot-agent-group">
				<div className="pilot-group-header">
					<button aria-label={group.name + ", " + members.length + (members.length === 1 ? " agent" : " agents")} aria-expanded={!group.collapsed} onClick={() => save({ ...layout, groups: layout.groups.map(item =>
						item.id === group.id ? { ...item, collapsed: !item.collapsed } : item) })}>
						{group.collapsed ? <ChevronRight width={14} /> : <ChevronDown width={14} />}<span>{group.name}</span><small>{members.length}</small>
					</button>
					<button aria-label={"Rename " + group.name} title="Rename group" onClick={() => startEdit(group)}><Pencil width={13} /></button>
					<button aria-label={"Remove " + group.name} title="Remove group and move agents to Ungrouped" onClick={() => removeGroup(group.id)}><Trash2 width={13} /></button>
				</div>
				{!group.collapsed && members.map(row)}
			</section>;
		})}
		{layout.groups.length > 0 && <div className="pilot-group-heading">Ungrouped</div>}
		{entries.filter(entry => !groupFor(entry)).map(row)}
	</nav>;
}
