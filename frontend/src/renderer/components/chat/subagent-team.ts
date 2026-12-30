/**
 * Subagents, read back out of the activities their parent recorded.
 *
 * Claude records a subagent launch as one tool call (the `Agent` tool, `Task` before
 * it was renamed) and stamps every step the child takes with that call's id. Codex
 * launches with `spawnAgent`, and its driver stamps the child's thread the same way.
 * ACP files the launch as reasoning, which the timeline drops, so the child's commands used to
 * surface as loose tool calls in the parent's turn: interleaved with everything else
 * the parent did, with nothing saying which agent ran them or whether it finished.
 *
 * This module regroups them. A launch keeps its place in the turn and the steps that
 * point back to it move under it. Nothing is dropped: a step whose launch is not in
 * the same list stays where it was.
 */

import type { components } from "../../../api/schema";
import { fileChangeFiles, type ConversationActivity, type ConversationItem } from "../../types/conversation";
import { activityCommandStep, activityToolStep, pastTenseHoldsOnFailure, type CommandStep } from "./activity-step";
import { formatMcpToolDisplay, mcpToolName } from "../../lib/mcp-tool";
import { agentLabel } from "../../lib/agent-options";

/**
 * Tool names a provider uses for "start a subagent". `Task` is Claude's older name;
 * `spawnAgent` is Codex's.
 */
const LAUNCH_TOOLS = new Set(["Agent", "Task", "spawnAgent"]);

/** Antigravity's launch, as its ACP driver names it. */
const AGY_LAUNCH_TOOL = "invoke_subagent";
LAUNCH_TOOLS.add(AGY_LAUNCH_TOOL);

/** The child's report back to its caller; its payload is the report, not a step. */
const HANDBACK_TOOL = "SubagentHandback";

/**
 * One run of a background child, from its start to its end. It is how the child
 * reads as working with no step running; it is not a step itself.
 */
const RUN_TOOL = "SubagentRun";

/**
 * `subagent` is OpenCode 2's launch (ACP carries no tool name, so its driver names
 * the call that) and DeepSeek Harness's; `subagent_fork` is DeepSeek's child that
 * starts from its parent's context.
 */
LAUNCH_TOOLS.add("subagent");
LAUNCH_TOOLS.add("subagent_fork");

/**
 * What Claude returns from a launch when the report is not in the result. Both are
 * notes to the model ("never quote this"), so they are never shown as a report.
 */
const ASYNC_RESULT = /^Async agent launched/;
const DELIVERED_ELSEWHERE = /^This agent's report was delivered/;

/** Copilot's note for a background launch. Rows stored before its driver marked them carry only this. */
const STARTED_IN_BACKGROUND = /^Agent started in background with agent_id:/;

/** `waiting` is a child whose question or approval the reader has to answer. */
export type SubagentState = "working" | "waiting" | "done" | "failed" | "stopped" | "unknown";

/** A subagent Orchestrator runs as a hidden session of its own. */
export type SubagentSession = Pick<components["schemas"]["ControllersSessionView"],
	"id" | "createdAt" | "displayName" | "harness" | "model" | "isTerminated" | "workspacePublished" | "displayStatus" | "status" | "activity" | "provisionState">;

export function isUnfinished(agent: Pick<Subagent, "state">): boolean {
	return agent.state === "working" || agent.state === "waiting";
}

/**
 * A launch with what `readSubagent` needs: the steps its turn carries, whether that
 * turn still runs, and whether the controller has really stopped.
 */
export type SubagentRef = {
	launch: ConversationActivity;
	steps: readonly ConversationActivity[];
	live: boolean;
	stopped?: boolean;
};

export type Subagent = {
	launch: ConversationActivity;
	/** The short task name the parent gave the child. */
	title: string;
	/** The provider's agent type, such as `Explore`. */
	agentType?: string;
	harness?: string;
	/** The model the parent asked for in the launch, when it named one. */
	model?: string;
	prompt?: string;
	/** Everything the child did, in order, without its hand-back. */
	steps: ConversationActivity[];
	state: SubagentState;
	report?: string;
	/** Why a launch failed, as the provider said it. */
	error?: string;
	startedAt: number;
	/** Unset while the child works, so the elapsed time can keep counting. */
	endedAt?: number;
};

/** A subagent as the right sidebar lists it. `id` is its session where it has one, else its launch. */
export type SubagentEntry = Pick<Subagent, "title" | "harness" | "agentType" | "state" | "startedAt" | "endedAt"> & { id: string };

export function subagentEntryId(launch: ConversationActivity): string {
	return launchedSession(launch) ?? launch.id;
}

export function subagentEntries(subagents: readonly SubagentRef[], harness?: string): SubagentEntry[] {
	return subagents.map((ref) => {
		const agent = readSubagent(ref.launch, ref.steps, ref.live, ref.stopped);
		return {
			id: subagentEntryId(ref.launch),
			title: agent.title,
			harness: agent.harness ?? harness,
			agentType: agent.agentType,
			state: agent.state,
			startedAt: agent.startedAt,
			endedAt: agent.endedAt,
		};
	});
}

/** Those still at work first, then the newest. */
export function subagentsToList(subagents: readonly SubagentEntry[]): SubagentEntry[] {
	return [...subagents].sort((a, b) => Number(isUnfinished(b)) - Number(isUnfinished(a)) || b.startedAt - a.startedAt);
}

export function isSubagentLaunch(item: ConversationItem | undefined): item is ConversationActivity {
	if (item?.kind !== "activity") return false;
	// An approval or a question records the tool it asks about, input included, so one
	// for `Agent` carries a launch's metadata. It is the request, not a launch.
	if (item.activityKind === "approval" || item.activityKind === "user_input") return false;
	const tool = item.detail?.providerToolName;
	if (typeof tool === "string" && LAUNCH_TOOLS.has(tool)) return true;
	return typeof launchInput(item).subagent_type === "string";
}

/**
 * Move each launch's steps out of `items` and under the launch.
 *
 * A step belongs to the outermost launch above it, so a child that started its own
 * child keeps the whole chain together instead of stranding the grandchild under a
 * launch that is itself folded away.
 */
export function partitionSubagentSteps(items: ConversationItem[]): {
	items: ConversationItem[];
	steps: ReadonlyMap<string, ConversationActivity[]>;
} {
	const launches = new Map<string, ConversationActivity>();
	for (const item of items) {
		if (isSubagentLaunch(item) && item.providerItemId) launches.set(item.providerItemId, item);
	}
	if (launches.size === 0) return { items, steps: new Map() };

	const byProvider = new Map<string, ConversationActivity>();
	for (const item of items) {
		if (item.kind === "activity" && item.providerItemId) byProvider.set(item.providerItemId, item);
	}
	const steps = new Map<string, ConversationActivity[]>();
	const kept: ConversationItem[] = [];
	for (const item of items) {
		const launch = item.kind === "activity" ? outermostLaunch(item, launches, byProvider) : undefined;
		if (!launch) {
			kept.push(item);
			continue;
		}
		const list = steps.get(launch.id);
		if (list) list.push(item as ConversationActivity);
		else steps.set(launch.id, [item as ConversationActivity]);
	}
	return { items: kept, steps };
}

function outermostLaunch(
	item: ConversationActivity,
	launches: ReadonlyMap<string, ConversationActivity>,
	byProvider: ReadonlyMap<string, ConversationActivity>,
): ConversationActivity | undefined {
	let found: ConversationActivity | undefined;
	let parentId = item.detail?.parentProviderItemId;
	// Provider ids can form a cycle in a malformed transcript; each id is visited once.
	const seen = new Set<string>(item.providerItemId ? [item.providerItemId] : []);
	while (parentId && !seen.has(parentId)) {
		seen.add(parentId);
		found = launches.get(parentId) ?? found;
		parentId = byProvider.get(parentId)?.detail?.parentProviderItemId;
	}
	return found;
}

/**
 * Derive one subagent's state from the facts recorded about it.
 *
 * A background launch completes as soon as the child starts, so the launch's own
 * status says nothing about the child. The hand-back is the fact that it finished; a
 * running step, or a turn that is still waiting on it, is the fact that it has not.
 * Anything else is reported as unknown rather than guessed in either direction.
 *
 * With the controller really stopped, nothing is working on the child, so a running
 * launch or step it left behind is stale: the child settles as unknown, like the
 * parent's turn (#6064).
 */
export function readSubagent(
	launch: ConversationActivity,
	allSteps: readonly ConversationActivity[],
	live: boolean,
	parentStopped = false,
): Subagent {
	const stopped = parentStopped && !launchedSession(launch);
	const input = launchInput(launch);
	// The steps carry the whole chain under this launch, so an inner child's hand-back
	// is among them. Only one addressed to this launch is its report, and a child that
	// ran again (an OpenCode child a shell woke, a Grok child resumed, a Codex follow-up)
	// reports once per run, so the latest one stands. The rest are steps the reader can
	// open like any other. A grandchild that files under this launch marks its rows nested
	// (Grok): they are this child's steps, never its report or a sign it is working again.
	const addressed = (step: ConversationActivity) =>
		launch.providerItemId !== undefined &&
		step.detail?.parentProviderItemId === launch.providerItemId &&
		step.detail?.nestedChild !== true;
	const handback = allSteps.filter((step) => isHandback(step) && addressed(step)).at(-1);
	const runs = allSteps.filter((step) => isRun(step) && addressed(step));
	const steps = allSteps.filter((step) => step !== handback && !isRun(step));
	// A run the child started after its latest report makes that report out of date.
	const lastRun = runs.at(-1);
	const runAfterReport = lastRun !== undefined && (handback === undefined || allSteps.indexOf(lastRun) > allSteps.indexOf(handback));
	// A step the child itself took after its latest report means it is on another
	// turn, which will end in a report of its own. A nested child's steps say nothing
	// about this one: it can keep working after its parent reported. Nor does what an
	// Antigravity child said once it had reported ("Done; reported back"): its driver
	// opens a run for any new work, so a message it finished starts none.
	const closingMessage = (step: ConversationActivity) =>
		launch.detail?.providerToolName === AGY_LAUNCH_TOOL && isChildMessage(step) && step.status === "completed";
	const sinceReport = handback === undefined
		? []
		: allSteps.slice(allSteps.indexOf(handback) + 1).filter((step) => addressed(step) && !closingMessage(step));
	const resumed = sinceReport.length > 0;
	const result = launchResultText(launch);
	// A background launch settles as soon as the child starts. The OpenCode, Codex,
	// Copilot and Grok drivers say so in the detail; Claude says it in the result note.
	const background = launch.detail?.background === true || ASYNC_RESULT.test(result) || STARTED_IN_BACKGROUND.test(result);
	const startedAt = timeOf(launch.createdAt);
	const lastStepAt = steps.reduce((latest, step) => Math.max(latest, timeOf(step.createdAt)), startedAt);
	const base = {
		launch,
		title: stringOf(input.description) ?? launch.summary,
		agentType: stringOf(input.subagent_type) ?? stringOf(launch.detail?.subagentType),
		harness: stringOf(launch.detail?.harness),
		model: stringOf(input.model),
		prompt: stringOf(input.prompt),
		steps,
		startedAt,
	};

	if (launch.status === "failed") {
		return { ...base, state: "failed", error: firstParagraph(result), endedAt: lastStepAt };
	}
	if (launch.status === "cancelled") return { ...base, state: "stopped", endedAt: lastStepAt };
	if (!stopped && runs.some((run) => run.status === "running")) return { ...base, state: "working" };
	if (!stopped && runs.some((run) => run.status === "pending")) return { ...base, state: "waiting" };
	// The latest run ended with no report, such as when its controller went away.
	if (runAfterReport) return { ...base, state: "unknown", endedAt: Math.max(lastStepAt, timeOf(lastRun?.createdAt ?? "")) };
	// That turn is working only while it runs. One that ended with no report, such as
	// when the app-server exited during it, leaves the earlier report out of date.
	if (resumed) {
		const running = sinceReport.some((step) => step.status === "running" || step.status === "pending");
		if (!stopped && (live || running)) return { ...base, state: "working" };
		return { ...base, state: "unknown", endedAt: lastStepAt };
	}
	if (handback?.status === "failed") {
		const report = stringOf(launchInput(handback).message);
		return { ...base, state: "failed", error: report && firstParagraph(report), endedAt: timeOf(handback.createdAt) };
	}
	if (handback?.status === "cancelled") return { ...base, state: "stopped", endedAt: timeOf(handback.createdAt) };
	if (handback && handback.status === "completed") {
		return {
			...base,
			state: "done",
			report: stringOf(launchInput(handback).message),
			endedAt: timeOf(handback.createdAt),
		};
	}
	const working = !stopped && (
		launch.status === "running" ||
		launch.status === "pending" ||
		steps.some((step) => step.status === "running" || step.status === "pending") ||
		(background && live)
	);
	if (working) return { ...base, state: "working" };
	if (launch.status === "completed" && !background) {
		const report = DELIVERED_ELSEWHERE.test(result) ? undefined : result || undefined;
		return { ...base, state: "done", report, endedAt: lastStepAt };
	}
	return { ...base, state: "unknown", endedAt: lastStepAt };
}

export type SessionReport = { state?: string; body: string; createdAt: string };

/** The tool call that started a subagent, which the subagent's own row stands for. */
function isStartCall(item: ConversationItem): boolean {
	if (item.kind !== "activity" || item.activityKind !== "mcp_tool" || item.status !== "completed") return false;
	const { server, tool } = mcpToolName(item);
	return server === "ao" && tool === "subagent_start";
}

/** What a subagent's session says about it; a report it filed says more. */
function sessionState(session: SubagentSession): Exclude<SubagentState, "failed" | "unknown"> {
	if (session.isTerminated || session.provisionState === "failed" || session.displayStatus === "Interrupted") return "stopped";
	if (session.status === "needs_input") return "waiting";
	return session.provisionState === "provisioning" || session.activity.state === "active" ? "working" : "done";
}

/** Draw each subagent session this chat started as one of its subagents; a worker it spawned stays a worker. */
export function withSpawnedSessions(
	items: ConversationItem[],
	reports: ReadonlyMap<string, SessionReport>,
	subagents: ReadonlyMap<string, SubagentSession> = new Map(),
): ConversationItem[] {
	if (!items.some(spawnedChild)) return items;
	return items.flatMap((item): ConversationItem[] => {
		if (isStartCall(item)) return [];
		const child = spawnedChild(item);
		if (!child || !isSubagentSpawn(item)) return [item];
		const session = subagents.get(child);
		const report = reports.get(child);
		const reported = report?.state === "done" || report?.state === "stuck";
		const state = session ? sessionState(session) : undefined;
		const parent = item.providerItemId ?? item.id;
		const harness = item.detail?.harness;
		const launch: ConversationActivity = {
			...item,
			status: state === "stopped" && !reported ? "cancelled" : item.status,
			providerItemId: parent,
			detail: {
				...item.detail,
				background: true,
				input: { description: item.detail?.displayName || child, subagent_type: harness ? agentLabel(harness) : "" },
			},
		};
		const step = (suffix: string, status: ConversationActivity["status"], detail: ConversationActivity["detail"], createdAt: string): ConversationActivity => ({
			kind: "activity",
			id: `${item.id}:${suffix}`,
			turnId: item.turnId,
			providerItemId: `${parent}:${suffix}`,
			sequence: item.sequence,
			revision: 0,
			activityKind: "mcp_tool",
			status,
			summary: "",
			detail: { parentProviderItemId: parent, ...detail },
			createdAt,
		});
		const run = state === "working" ? "running" : state === "waiting" ? "pending" : "completed";
		const out: ConversationItem[] = [launch, step("run", run, { providerToolName: RUN_TOOL }, item.createdAt)];
		if (session && state === "done" && !reported) {
			// Its result is on the way.
			out.push(step("report", "completed", { providerToolName: HANDBACK_TOOL, input: { message: "" } }, session.activity.lastActivityAt));
		} else if (report && reported) {
			out.push(step("report", report.state === "done" ? "completed" : "failed", { providerToolName: HANDBACK_TOOL, input: { message: report.body } }, report.createdAt));
		}
		return out;
	});
}

/**
 * Name the harness each launch ran under, for a session that changed harness since.
 *
 * A native launch records no harness, so its logo fell back to the session's current
 * one: a Claude subagent turned into an OpenCode one the moment the session switched.
 * The switch marker says which harness the session left, so every launch before it
 * that names none ran under that one. A launch after the last switch is left alone and
 * keeps falling back to the session's harness, which is still the one it ran under.
 *
 * Rows before `gapBeforeSequence` are an older window with unloaded history after it,
 * so a switch past the gap says nothing about them: one may have happened unseen in
 * between. A launch named before keeps the row it was given, so a turn that did not
 * change is not drawn again.
 */
export function withLaunchHarness(items: ConversationItem[], gapBeforeSequence?: number): ConversationItem[] {
	let left: string | undefined;
	let changed = false;
	let pastGap = false;
	const out = items.slice();
	for (let index = out.length - 1; index >= 0; index--) {
		const item = out[index]!;
		if (!pastGap && gapBeforeSequence !== undefined && item.sequence < gapBeforeSequence) {
			pastGap = true;
			left = undefined;
		}
		if (item.kind !== "activity") continue;
		if (item.detail?.event === "provider_switch" || item.detail?.event === "context_reset") {
			left = stringOf(item.detail.sourceHarness) ?? left;
			continue;
		}
		if (!left || item.detail?.harness || !isSubagentLaunch(item)) continue;
		let named = namedLaunches.get(item);
		if (named?.detail?.harness !== left) {
			named = { ...item, detail: { ...item.detail, harness: left } };
			namedLaunches.set(item, named);
		}
		out[index] = named;
		changed = true;
	}
	return changed ? out : items;
}

const namedLaunches = new WeakMap<ConversationActivity, ConversationActivity>();

/** Whether a row records the start of a subagent, rather than of a worker. */
export function isSubagentSpawn(item: ConversationItem): item is ConversationActivity {
	return spawnedChild(item) !== undefined && item.kind === "activity" && item.detail?.subagent === true;
}

export type NestedSubagents = {
	launches: ConversationActivity[];
	steps: ReadonlyMap<string, ConversationActivity[]>;
	live: ReadonlySet<string>;
};

/** The subagents a subagent started itself. `running` says its own turn still runs. */
export function nestedSubagents(
	items: ConversationItem[],
	reports: ReadonlyMap<string, SessionReport>,
	subagents: ReadonlyMap<string, SubagentSession>,
	running: boolean,
): NestedSubagents {
	const team = partitionSubagentSteps(withSpawnedSessions(items, reports, subagents));
	const launches = team.items.filter(isSubagentLaunch);
	return { launches, steps: team.steps, live: new Set(running ? launches.map((launch) => launch.id) : []) };
}

/** The subagents whose start is in history that is not loaded, read from their sessions. */
export function unloadedSubagents(
	items: ConversationItem[],
	reports: ReadonlyMap<string, SessionReport>,
	sessions: ReadonlyMap<string, SubagentSession>,
): SubagentRef[] {
	const loaded = new Set(items.map(spawnedChild));
	const starts = [...sessions.values()].filter((session) => !loaded.has(session.id)).map((session): ConversationActivity => ({
		kind: "activity",
		id: session.id,
		sequence: 0,
		revision: 0,
		activityKind: "ao_action",
		status: "completed",
		summary: "",
		detail: { action: "session.spawned", subagent: true, targetSessionId: session.id, displayName: session.displayName, harness: session.harness },
		createdAt: session.createdAt,
	}));
	const { launches, steps } = nestedSubagents(starts, reports, sessions, false);
	return launches
		.map((launch) => ({ launch, steps: steps.get(launch.id) ?? [], live: false }))
		.sort((a, b) => a.launch.createdAt.localeCompare(b.launch.createdAt));
}

export function launchedSession(launch: ConversationActivity): string | undefined {
	return launch.activityKind === "ao_action" ? stringOf(launch.detail?.targetSessionId) : undefined;
}

const CHILD_STEP_KINDS = new Set(["command", "file_change", "mcp_tool", "ao_action"]);

export function sessionChildTranscript(agent: Subagent, allItems: ConversationItem[], fromStart: boolean): Subagent {
	const { items } = partitionSubagentSteps(allItems);
	const prompt = fromStart ? items.find((item) => item.kind === "message" && item.role === "user") : undefined;
	const steps = items.flatMap((item): ConversationActivity[] => {
		if (item.kind === "activity") return (CHILD_STEP_KINDS.has(item.activityKind) && !isStartCall(item)) || isSubagentLaunch(item) ? [item] : [];
		if (item === prompt || !item.text.trim() || (item.role !== "assistant" && item.role !== "user")) return [];
		return [{
			kind: "activity",
			id: item.id,
			turnId: item.turnId,
			sequence: item.sequence,
			revision: item.revision,
			activityKind: "mcp_tool",
			status: "completed",
			summary: "",
			detail: item.role === "user" ? { sentToChild: true, text: item.text } : { nestedAgent: true, text: item.text },
			createdAt: item.createdAt,
		}];
	});
	return { ...agent, prompt: prompt?.kind === "message" ? prompt.text : agent.prompt, steps };
}

function spawnedChild(item: ConversationItem): string | undefined {
	if (item.kind !== "activity" || item.activityKind !== "ao_action" || item.status !== "completed") return undefined;
	if (item.detail?.action !== "session.spawned") return undefined;
	return stringOf(item.detail.targetSessionId);
}

/** What the child said or did last, for the one line under its name. */
export type SubagentLine =
	| { kind: "starting" }
	| { kind: "said"; text: string }
	| { kind: "command"; running: boolean; command: string }
	| { kind: "edit"; running: boolean; path: string }
	| { kind: "tool"; running: boolean; name: string };

function formatSubagentStep(step: ConversationActivity, parsed: CommandStep): string {
	const running = step.status === "running" || step.status === "pending";
	const unfinished = step.status === "failed" || step.status === "cancelled" || step.status === "recovered";
	const verb = running || (unfinished && !pastTenseHoldsOnFailure(parsed)) ? parsed.live : parsed.done;
	return [verb, parsed.site, parsed.target, parsed.extraCount ? `+${parsed.extraCount}` : undefined]
		.filter(Boolean)
		.join(" ");
}

export function latestSubagentLine(steps: readonly ConversationActivity[]): SubagentLine {
	const step = steps.at(-1);
	if (!step) return { kind: "starting" };
	const running = step.status === "running" || step.status === "pending";
	if (isChildMessage(step)) {
		const text = lastLine(childMessageText(step));
		if (text) return { kind: "said", text };
	}
	if (step.activityKind === "command") {
		const cmd = displayCommand(step.detail?.command ?? step.summary);
		if (cmd.length > 48 || /(?:&&|\|\||\||\n)/.test(cmd)) {
			const parsed = activityCommandStep(step);
			return { kind: "tool", running, name: formatSubagentStep(step, parsed) };
		}
		return { kind: "command", running, command: cmd };
	}
	if (step.activityKind === "file_change") {
		const path = fileChangeFiles(step)[0]?.path;
		if (path) return { kind: "edit", running, path: basename(path) };
	}
	if (step.activityKind === "mcp_tool") {
		const parsed = activityToolStep(step);
		if (parsed) {
			return { kind: "tool", running, name: formatSubagentStep(step, parsed) };
		}
		const display = formatMcpToolDisplay(step);
		return { kind: "tool", running, name: [display.label, display.target].filter(Boolean).join(" ") };
	}
	return { kind: "tool", running, name: step.detail?.providerToolName ?? step.summary };
}

/** A message the child wrote while it worked: prose, not a tool call. */
export function isChildMessage(step: ConversationActivity): boolean {
	return (
		step.activityKind === "mcp_tool" &&
		step.detail?.nestedAgent === true &&
		!step.detail?.providerToolName
	);
}

export function childMessageText(step: ConversationActivity): string {
	return (step.detail?.progress ?? step.detail?.text ?? "").trim();
}

export type StepSection =
	| { kind: "said"; key: string; text: string }
	| { kind: "sent"; key: string; text: string }
	| { kind: "run"; key: string; steps: ConversationActivity[] }
	| { kind: "team"; key: string; steps: ConversationActivity[] };

/**
 * What the child wrote breaks its tool calls into runs, as the parent's prose does.
 * The launches of its own subagents break them too.
 */
export function stepSections(steps: readonly ConversationActivity[], launches?: readonly ConversationActivity[]): StepSection[] {
	const sections: StepSection[] = [];
	for (const step of steps) {
		if (step.detail?.sentToChild === true) {
			sections.push({ kind: "sent", key: step.id, text: childMessageText(step) });
			continue;
		}
		if (isChildMessage(step)) {
			const text = childMessageText(step);
			if (text) sections.push({ kind: "said", key: step.id, text });
			continue;
		}
		const kind = launches?.some((launch) => launch.id === step.id) ? "team" : "run";
		const last = sections.at(-1);
		if (last?.kind === kind) last.steps.push(step);
		else sections.push({ kind, key: `${kind}-${step.id}`, steps: [step] });
	}
	return sections;
}

function isHandback(step: ConversationActivity): boolean {
	return step.detail?.providerToolName === HANDBACK_TOOL;
}

function isRun(step: ConversationActivity): boolean {
	return step.detail?.providerToolName === RUN_TOOL;
}

function launchInput(activity: ConversationActivity): Record<string, unknown> {
	const input = (activity.detail as { input?: unknown } | undefined)?.input;
	return input && typeof input === "object" && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: {};
}

/**
 * The launch's result as text. ACP hands it over as content blocks, and earlier rows
 * stored the same blocks as a JSON string in `output`. An error arrives fenced as a
 * code block; the fence is presentation, not part of the reason.
 */
function launchResultText(launch: ConversationActivity): string {
	return unfence(rawLaunchResult(launch));
}

function rawLaunchResult(launch: ConversationActivity): string {
	const fromContent = blockText(launch.detail?.content);
	if (fromContent) return fromContent;
	const output = launch.detail?.output;
	if (typeof output !== "string") return "";
	const trimmed = output.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed = blockText(JSON.parse(trimmed));
			if (parsed) return parsed;
		} catch {
			// Not JSON after all: plain text that happens to start with a bracket.
		}
	}
	return trimmed;
}

function blockText(value: unknown): string {
	if (!Array.isArray(value)) return "";
	return value
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			const record = block as Record<string, unknown>;
			if (typeof record.text === "string") return record.text;
			const inner = record.content as Record<string, unknown> | undefined;
			return inner && typeof inner.text === "string" ? inner.text : "";
		})
		.join("\n")
		.trim();
}

function unfence(text: string): string {
	const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text.trim());
	return fenced ? fenced[1]!.trim() : text;
}

/** Drop the `cd <worktree>;` prefix agents put in front of every command. */
function displayCommand(command: string): string {
	return command.trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:;|&&)\s*/, "");
}

function firstParagraph(text: string): string | undefined {
	const paragraph = text.split(/\n\s*\n/)[0]?.trim();
	return paragraph || undefined;
}

function lastLine(text: string): string {
	return text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
}

function basename(path: string): string {
	return path.split("/").filter(Boolean).at(-1) ?? path;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timeOf(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}
