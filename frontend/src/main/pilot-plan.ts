import {
	AGENT_ENTRY, ASSESSMENT_LEVELS, ASSESSMENT_SCOPES, QUEUE_ROLES, SKILL_TAG,
	type AssessmentChange, type PilotTask, type PilotTree, type PlanChange, type RoleChange,
} from "../shared/pilot-tree";

export function taskId(id: string) {
	if (typeof id !== "string" || !/^T-[1-9]\d{0,15}$/.test(id)) throw new Error("Invalid task ID");
	return id;
}

// The queue checks the same rules again. An empty list becomes null, which removes the field.
export function assessmentArg(value: AssessmentChange): string {
	const level = (item: unknown, allowed: readonly string[]) => {
		if (typeof item !== "string" || !allowed.includes(item)) throw new Error("Invalid assessment");
		return item;
	};
	const list = (items: unknown, pattern: RegExp, limit: number) => {
		if (!Array.isArray(items) || items.length > 16 || new Set(items).size !== items.length ||
			items.some(item => typeof item !== "string" || !pattern.test(item) || item.length > limit)) throw new Error("Invalid assessment list");
		return items.length ? items : null;
	};
	const reason = typeof value.reason === "string" ? value.reason.trim() : "";
	if (!reason || reason.length > 300 || reason.includes("\n") || reason.split(/\s+/).length > 25) throw new Error("Invalid assessment reason");
	return JSON.stringify({
		judgement: level(value.judgement, ASSESSMENT_LEVELS), risk: level(value.risk, ASSESSMENT_LEVELS),
		scope: level(value.scope, ASSESSMENT_SCOPES), reason,
		skills: list(value.skills, SKILL_TAG, 40), allowed_agents: list(value.allowed_agents, AGENT_ENTRY, 128),
	});
}

// The renderer submits structured form values, never a command or a path.
export function planArgs(change: PlanChange): string[] {
	if (typeof change.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(change.requestId)) throw new Error("Invalid request ID");
	const flags = ["--request-id=" + change.requestId];
	if (change.kind !== "create") {
		taskId(change.id);
		if (!Number.isSafeInteger(change.revision) || change.revision < 1) throw new Error("Invalid revision");
		flags.push("--rev=" + change.revision);
	}
	switch (change.kind) {
		case "review":
			if (typeof change.approve !== "boolean" || typeof change.body !== "string" || !change.body.trim() ||
				change.body.length > 12000 || change.body.includes("\0")) throw new Error("Invalid review");
			return ["review", change.id, ...flags, change.approve ? "--approve" : "--return", "--body=" + change.body.trim()];
		case "release":
			if (typeof change.reason !== "string" || !change.reason.trim() || change.reason.length > 2000 ||
				change.reason.includes("\0")) throw new Error("Invalid release reason");
			return ["release", change.id, ...flags, "--reason=" + change.reason.trim()];
		case "archive":
		case "restore":
			return [change.kind, change.id, ...flags];
		case "cancel":
			if (typeof change.reason !== "string" || !change.reason.trim() || change.reason.length > 12000 || change.reason.includes("\0")) throw new Error("Invalid reason");
			return ["cancel", change.id, ...flags, "--reason=" + change.reason.trim()];
		case "split": {
			if (!Array.isArray(change.tasks) || change.tasks.length < 1 || change.tasks.length > 100) throw new Error("Invalid subtask list");
			return ["split", change.id, "-", ...flags];
		}
		case "move":
			return ["move", change.id, ...flags, "--parent=" + (change.parent === null ? "root" : taskId(change.parent))];
		case "add":
		case "remove":
			return ["deps", change.kind, change.id, taskId(change.prerequisite), ...flags];
		case "edit":
		case "create":
			break;
		default: throw new Error("Invalid task operation");
	}
	const { title, brief, priority, hosts } = change;
	if (typeof title !== "string" || !title.trim() || title.length > 500 || typeof brief !== "string" ||
		brief.length > 12000 || (title + brief).includes("\0")) throw new Error("Invalid task text");
	if (!["P0", "P1", "P2", "P3"].includes(priority)) throw new Error("Invalid priority");
	flags.push("--priority=" + priority);
	if (change.definition) flags.push("--definition=" + JSON.stringify(change.definition));
	if (change.assessment) flags.push("--assessment=" + assessmentArg(change.assessment));
	if (change.review === true) flags.push("--review=principal");
	if (brief.trim()) flags.push("--brief=" + brief.trim());
	if (!Array.isArray(hosts) || hosts.length > 2 || hosts.some(h => !["any", "pc", "the-closet"].includes(h)) ||
		new Set(hosts).size !== hosts.length || (hosts.includes("any") && hosts.length > 1)) throw new Error("Invalid machines");
	if (hosts.length) flags.push("--hosts=" + hosts.join(","));
	if (change.kind === "edit") return ["edit", change.id, ...flags, "--title=" + title.trim()];
	if (change.parent !== null) flags.push("--parent=" + taskId(change.parent));
	if (!hosts.length) flags.push("--summary");
	if (!Array.isArray(change.after) || change.after.length > 500 || (!hosts.length && change.after.length)) throw new Error("Invalid prerequisites");
	if (change.after.length) flags.push("--after=" + change.after.map(taskId).join(","));
	return ["create", ...flags, "--", title.trim()];
}

// Role changes come from structured values too. The queue home lets only the
// Principal apply them, so an agent can never change a role through this path.
export function roleArgs(change: RoleChange): string[] {
	if (typeof change.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(change.requestId)) throw new Error("Invalid request ID");
	const flag = "--request-id=" + change.requestId;
	const name = (value: unknown, pattern: RegExp) => {
		if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid role change");
		return value;
	};
	switch (change.kind) {
		case "approve":
		case "deny":
			return ["role", change.kind, name(change.request, /^R-[1-9]\d{0,15}$/), flag];
		case "set":
		case "preset": {
			if (!(QUEUE_ROLES as readonly string[]).includes(change.role)) throw new Error("Invalid role");
			const target = change.kind === "set" ? ["--agent=" + name(change.agent, /^[a-z][a-z0-9_-]{0,63}$/)] :
				["--host=" + name(change.host, /^(pc|the-closet)$/), "--session=" + name(change.session, /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}(\.[A-Za-z0-9_-]+)*$/)];
			return ["role", "set", change.role, ...target, flag];
		}
		default: throw new Error("Invalid role change");
	}
}

// List is an unpaginated snapshot, unlike the depth- and page-limited tree
// command. Build both the tree and the prerequisite picker from that snapshot.
export function buildTree({ tasks, actor }: { tasks: PilotTask[]; actor: string }): PilotTree {
	const root: PilotTree = { actor, tasks: [], progress: { done: 0, total: 0 } };
	const nodes = new Map<string, PilotTask>();
	for (const task of tasks) {
		nodes.set(task.id, task.summary || task.split ? { ...task, children: [], progress: { done: 0, total: 0 } } : task);
	}
	for (const node of [...nodes.values()].sort((a, b) => a.seq - b.seq)) {
		const children = node.parent ? nodes.get(node.parent)?.children : root.tasks;
		if (!children) throw new Error("Invalid parent");
		children.push(node);
		if (node.summary || node.split) continue;
		const count = (progress: PilotTree["progress"]) => {
			progress.total++;
			if (node.state === "done") progress.done++;
		};
		if (!node.archived_at) count(root.progress);
		for (let parent = node.parent; parent;) {
			const group = nodes.get(parent)!;
			if (group.split || !node.archived_at) count(group.progress!);
			parent = group.parent;
		}
	}
	return root;
}
