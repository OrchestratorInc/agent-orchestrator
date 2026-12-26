import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { isSharedProject, QUEUE_CONTRACT, QUEUE_ROLES, type QueueAgent, type QueueRole, type QueueRoles, type RoleChange, type RoleRequest } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { isOrchestratorSession, type WorkspaceSession } from "../types/workspace";
import { AlertTriangle, ChevronDown, MoreHorizontal } from "./app-icons";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";

/** The translated label of a queue role. */
export function useRoleLabel() {
	const { t } = useTranslation();
	return (role: QueueRole) => t(`pilot.role.${role}`);
}

type Entry = { session: WorkspaceSession; host?: string };

/** The enrolled queue host of a chat: the-closet for the remote host, else this PC. */
export function queueHost(host?: string) {
	return host ? "the-closet" : "pc";
}

const rolesKey = (project: string) => ["pilot-roles", project];

/** Queue roles, role requests and presets of one shared project, read through the Principal's desktop. */
export function useQueueRoles(project: string) {
	return useQuery({
		queryKey: rolesKey(project), queryFn: () => aoBridge.remotes.queueRoles(project),
		enabled: isSharedProject(project), refetchInterval: 10000, retry: false,
	});
}

export type ChatRole = { role: QueueRole | null; agent?: QueueAgent; pending?: RoleRequest };

/**
 * The queue role of one chat. A chat that has not used the queue has no agent
 * yet: use the role that the Principal chose for it, else no role.
 */
export function queueRoleOf(data: QueueRoles | undefined, sessionId: string, host?: string): ChatRole {
	if (!data) return { role: null };
	const where = queueHost(host);
	const agent = data.agents.filter(item => item.host === where && item.session === sessionId).at(-1);
	if (!agent) return { role: data.presets.find(item => item.host === where && item.session === sessionId)?.role ?? null };
	const role = (QUEUE_ROLES as readonly string[]).includes(agent.tier) ? agent.tier as QueueRole : null;
	return { role, agent, pending: data.requests.find(item => item.agent === agent.id && item.state === "pending") };
}

/** The role to show for a chat, with the session kind as the fallback. */
export function chatRole(role: ChatRole, session: WorkspaceSession): QueueRole {
	return role.role ?? (isOrchestratorSession(session) ? "orchestrator" : "worker");
}

type RoleInput = RoleChange extends infer T ? T extends unknown ? Omit<T, "requestId"> : never : never;

async function change(client: QueryClient, project: string, value: RoleInput) {
	try {
		const result = await aoBridge.remotes.changeRole({ ...value, requestId: crypto.randomUUID() } as RoleChange, project);
		return "error" in result ? result.error : "";
	} catch {
		return "Cannot confirm the role change. Refresh and try again.";
	} finally {
		await client.invalidateQueries({ queryKey: rolesKey(project) });
	}
}

/** The agent menu of one chat row. The Principal sets the role here. */
export function PilotRoleMenu({ project, entry, title }: { project: string; entry: Entry; title: string }) {
	const { t } = useTranslation();
	const label = useRoleLabel();
	const client = useQueryClient();
	const { data } = useQueueRoles(project);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	if (!data || data.actor !== "principal") return null;
	const current = queueRoleOf(data, entry.session.id, entry.host);

	async function choose(value: string) {
		const role = value as QueueRole;
		if (busy || role === (current.role ?? "worker")) return;
		setBusy(true);
		setError(await change(client, project, current.agent ? { kind: "set", role, agent: current.agent.id } :
			{ kind: "preset", role, host: queueHost(entry.host), session: entry.session.id }));
		setBusy(false);
	}

	return <>
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="quiet" size="icon-xs" className="pilot-role-menu" aria-label={t("pilot.role.menuFor", { name: title })} title={t("pilot.role.menu")} disabled={busy}>
					<MoreHorizontal width={14} />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuLabel>{t("pilot.role.heading")}</DropdownMenuLabel>
				<DropdownMenuRadioGroup value={current.role ?? "worker"} onValueChange={value => void choose(value)}>
					{QUEUE_ROLES.map(role => <DropdownMenuRadioItem key={role} value={role}>{label(role)}</DropdownMenuRadioItem>)}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
		{error && <small role="alert" className="pilot-role-error">{error}</small>}
	</>;
}

/** The queue contract of the queue home, or 1 for a home from before contracts. */
export function homeContract(data: QueueRoles) {
	return typeof data.contract === "number" ? data.contract : 1;
}

/**
 * A warning when the queue home and this desktop have different queue
 * contracts. Then agents can get task instructions that the home rejects.
 */
export function PilotQueueVersion({ project }: { project: string }) {
	const { t } = useTranslation();
	const { data } = useQueueRoles(project);
	if (!data || homeContract(data) === QUEUE_CONTRACT) return null;
	return <p role="alert" className="pilot-version-warning">
		<AlertTriangle width={14} aria-hidden="true" />
		<span>{t("pilot.queue.versionWarning", { home: homeContract(data), desktop: QUEUE_CONTRACT })}</span>
	</p>;
}

/** Pending role requests from agents. Only the Principal's decision changes a role. */
export function PilotRoleRequests({ project, entries }: { project: string; entries: Entry[] }) {
	const { t } = useTranslation();
	const label = useRoleLabel();
	const client = useQueryClient();
	const { data } = useQueueRoles(project);
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const pending = data?.actor === "principal" ? data.requests.filter(item => item.state === "pending") : [];
	if (!data || !pending.length) return null;
	const name = (id: string) => {
		const agent = data.agents.find(item => item.id === id);
		const entry = agent && entries.find(item => queueHost(item.host) === agent.host && item.session.id === agent.session);
		return entry ? entry.session.title || entry.session.id : id;
	};

	async function decide(request: RoleRequest, approve: boolean) {
		setBusy(request.id);
		setError(await change(client, project, { kind: approve ? "approve" : "deny", request: request.id }));
		setBusy("");
	}

	return <section className="pilot-role-requests" aria-label={t("pilot.role.requests")}>
		<small>{t("pilot.role.requests")}</small>
		{pending.map(request => <div key={request.id} className="pilot-role-request">
			<span><strong>{name(request.agent)}</strong> → {label(request.role)}</span>
			<small>{request.reason}{request.requester !== request.agent && " · " + t("pilot.role.requestedBy", { name: name(request.requester) })}</small>
			<div>
				<Button variant="accent" size="xs" disabled={!!busy} onClick={() => void decide(request, true)}
					aria-label={t("pilot.role.approveFor", { role: label(request.role), name: name(request.agent) })}>{t("pilot.role.approve")}</Button>
				<Button variant="ghost" size="xs" disabled={!!busy} onClick={() => void decide(request, false)}
					aria-label={t("pilot.role.denyFor", { role: label(request.role), name: name(request.agent) })}>{t("pilot.role.deny")}</Button>
			</div>
		</div>)}
		{error && <small role="alert">{error}</small>}
	</section>;
}

const useRoleChoice = create<{ role: QueueRole; choose: (role: QueueRole) => void }>(set => ({
	role: "worker", choose: role => set({ role }),
}));

/** The role choice of the pilot new-agent form. Worker is the default. */
export function PilotRolePicker({ disabled }: { disabled: boolean }) {
	const { t } = useTranslation();
	const label = useRoleLabel();
	const { role, choose } = useRoleChoice();
	// A new form starts with the default role.
	useEffect(() => () => useRoleChoice.getState().choose("worker"), []);
	return <DropdownMenu>
		<DropdownMenuTrigger asChild>
			<Button variant="ghost" size="xs" disabled={disabled} aria-label={t("pilot.role.pickerValue", { role: label(role) })} title={t("pilot.role.picker")}>
				{label(role)}<ChevronDown width={14} />
			</Button>
		</DropdownMenuTrigger>
		<DropdownMenuContent align="start">
			<DropdownMenuLabel>{t("pilot.role.heading")}</DropdownMenuLabel>
			<DropdownMenuRadioGroup value={role} onValueChange={value => choose(value as QueueRole)}>
				{QUEUE_ROLES.map(item => <DropdownMenuRadioItem key={item} value={item}>{label(item)}</DropdownMenuRadioItem>)}
			</DropdownMenuRadioGroup>
		</DropdownMenuContent>
	</DropdownMenu>;
}

/**
 * Give a new pilot chat the role from the form. The chat registers in the
 * queue on its first queue call, so the home keeps the role until then.
 * Returns an error message, or an empty string.
 */
export async function applyRoleChoice(client: QueryClient, project: string, sessionId: string, host?: string) {
	const { role } = useRoleChoice.getState();
	useRoleChoice.getState().choose("worker");
	if (!isSharedProject(project) || role === "worker") return "";
	return change(client, project, { kind: "preset", role, host: queueHost(host), session: sessionId });
}
