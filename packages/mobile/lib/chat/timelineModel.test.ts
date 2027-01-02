import { describe, expect, it } from "vitest";
import { activityHierarchy, activityNodesRunning, activityStartsExpanded, canRollbackTurn, compactionLine, carriedTurns, countActivityNodes, editableHumanTurns, groupConversationByTurn, newestLiveGroupIndex, nextPageSeams, sameEditableTurns, partitionTurnItems, readableConversationItems, settledTurnItems, summarizeActivities } from "./timelineModel";
import * as timelineModel from "./timelineModel";
import type { ConversationActivity, ConversationItem, ConversationSnapshot, ConversationTurn } from "./types";

function snapshot(): ConversationSnapshot {
	return {
		conversationId: "c", sessionId: "s", harness: "codex", mode: "chat", controller: { state: "ready" },
		latestSequence: 4, oldestSequence: 1, hasMoreBefore: false, settings: {}, capabilities: ["rollback"],
		turns: [
			{ id: "t1", state: "completed", providerTurnId: "p1", requestedAt: "2026-08-05T00:00:00Z" },
			{ id: "t2", state: "completed", providerTurnId: "p2", requestedAt: "2026-08-05T00:00:01Z" },
		],
		items: [
			{ kind: "message", id: "u1", turnId: "t1", sequence: 1, revision: 1, role: "user", origin: "human", text: "First task", streaming: false, createdAt: "" },
			{ kind: "message", id: "u2", turnId: "t2", sequence: 2, revision: 1, role: "user", origin: "human", text: "Queued task", streaming: false, createdAt: "" },
			{ kind: "message", id: "a1", turnId: "t1", sequence: 3, revision: 1, role: "assistant", origin: "provider", text: "First answer", streaming: false, createdAt: "" },
			{ kind: "message", id: "a2", turnId: "t2", sequence: 4, revision: 1, role: "assistant", origin: "provider", text: "Queued answer", streaming: false, createdAt: "" },
		],
	};
}

describe("mobile Chat timeline model", () => {
	it("does not offer rollback on a hibernated provider", () => {
		const value = snapshot();
		value.controller.state = "hibernated";
		expect(canRollbackTurn(value, value.turns[0])).toBe(false);
	});
	it("keeps the empty state outside the conversation list", () => {
		const value = snapshot();
		value.items = [];
		value.turns = [];
		const buildPlan = (
			timelineModel as unknown as {
				conversationTimelineRenderPlan?: (snapshot: ConversationSnapshot) => {
					kind: "empty" | "list";
					groups: unknown[];
				};
			}
		).conversationTimelineRenderPlan;

		expect(buildPlan?.(value)).toEqual({ kind: "empty", groups: [] });
	});

	// Never inverted, on either platform: see conversationTimelineRenderPlan.
	it("renders exchanges in reading order", () => {
		const plan = timelineModel.conversationTimelineRenderPlan(snapshot());
		expect(plan).toMatchObject({ kind: "list" });
		expect(plan.groups.map((group) => group.key)).toEqual(["turn-t1", "turn-t2"]);
	});

	it("keeps queued questions with their own answers instead of strict-sequence interleaving", () => {
		const groups = groupConversationByTurn(snapshot());
		expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([["u1", "a1"], ["u2", "a2"]]);
	});

	it("keeps completed child work under its launch and the parent's answer last", () => {
		const value = snapshot();
		const launch = { ...activity("mcp_tool", 2, "t1"), providerItemId: "spawn" };
		const detail = { childTurn: true, parentProviderItemId: "spawn" };
		const first = { ...activity("command", 3, "t2"), detail };
		const second = { ...activity("mcp_tool", 5, "t3"), detail };
		const progress = { ...value.items[2], id: "progress", sequence: 4 };
		const answer = { ...value.items[2], sequence: 6 };
		value.turns.push({ ...value.turns[1], id: "t3" });
		value.items = [value.items[0], launch, first, progress, second, answer];

		const groups = groupConversationByTurn(value);
		expect(groups.map((group) => group.key)).toEqual(["turn-t1"]);
		const { items, turn } = groups[0];
		const parts = partitionTurnItems(items, turn);
		expect(parts?.work).toEqual([launch, first, second, progress]);
		expect(parts?.final).toEqual([answer]);
		const steps = items.filter((item) => item.kind === "activity");
		expect(activityHierarchy(steps)[0].children.map((node) => node.activity.turnId)).toEqual(["t2", "t3"]);
	});

	it("keeps older child work above the loaded answer until its launch arrives", () => {
		const value = snapshot();
		const launch = { ...activity("mcp_tool", 2, "t1"), providerItemId: "spawn" };
		const step = { ...activity("command", 4, "t2"), detail: { childTurn: true, parentProviderItemId: "spawn" } };
		const answer = { ...value.items[2], sequence: 5 };
		const page = [activity("command", 3, "t1"), step, answer];
		const seams = new Set([answer.id]);
		const partial = groupConversationByTurn({ ...value, hasMoreBefore: true, items: page }, page, seams);
		expect(partial.map((group) => group.items)).toEqual([[step], [page[0]], [answer]]);
		value.items = [value.items[0], launch, ...page];
		seams.add(page[0].id);
		const full = groupConversationByTurn(value, value.items, seams);
		expect(full.map((group) => group.items)).toEqual([[value.items[0], launch, step], [page[0]], [answer]]);
		expect(full.at(-1)?.key).toBe(partial.at(-1)?.key);
	});

	it("leaves child work visible when the launch is off page or the child needs a separate row", () => {
		const value = snapshot();
		const launch = { ...activity("mcp_tool", 2, "t1"), providerItemId: "spawn" };
		const detail = { childTurn: true, parentProviderItemId: "spawn" };
		const step = { ...activity("command", 3, "t2"), detail };
		value.items = [step];
		expect(groupConversationByTurn(value)[0].items).toEqual([step]);
		value.items = [launch, step, { ...activity("approval", 4, "t2"), detail, status: "pending" }];
		expect(groupConversationByTurn(value).map((group) => group.items)).toEqual([[launch], value.items.slice(1)]);
		value.items = [launch, step];
		value.turns[1].state = "failed";
		expect(groupConversationByTurn(value).map((group) => group.items)).toEqual([[launch], [step]]);
	});

	it("keys a loaded turn by durable identity rather than its current page boundary", () => {
		const value = snapshot();
		value.items = value.items.filter((item) => item.id !== "u1");
		expect(groupConversationByTurn(value).find((group) => group.turnId === "t1")?.key).toBe("turn-t1");
		value.items.unshift(snapshot().items[0]);
		expect(groupConversationByTurn(value).find((group) => group.turnId === "t1")?.key).toBe("turn-t1");
	});

	it("filters usage, reasoning and duplicate plan rows without hiding unknown work", () => {
		const value = snapshot();
		value.turns[0].plan = { steps: [{ text: "Do it", status: "pending" }] };
		value.items.push(
			activity("usage", 5, "t1"), activity("reasoning", 6, "t1"), activity("plan", 7, "t1"), activity("system", 8, "t1"),
		);
		expect(readableConversationItems(value).slice(-1)[0]).toMatchObject({ activityKind: "system" });
	});

	it("drops model reroute notes, which the model picker already names", () => {
		const value = snapshot();
		value.items.push({ ...activity("system", 5, "t1"), id: "rerouted", detail: { event: "model.rerouted", fromModel: "sonnet", toModel: "claude-sonnet-5-5" } });
		expect(readableConversationItems(value).map((item) => item.id)).not.toContain("rerouted");
	});

	// Claude keeps one task list across turns and can revise it after a turn ends,
	// when the revision belongs to no turn. The daemon marks every older copy
	// superseded, so only the newest shows.
	it("hides plan rows the daemon marked superseded", () => {
		const value = snapshot();
		const row = (sequence: number, superseded: boolean): ConversationActivity => ({
			...activity("plan", sequence),
			detail: { event: "plan", spansTurns: true, superseded, steps: [{ text: "Render", status: "completed" }] },
		});
		value.items.push(row(5, true), row(6, false));
		const planRows = groupConversationByTurn(value).flatMap((group) => group.items).filter((item) => item.kind === "activity" && item.activityKind === "plan");
		expect(planRows.map((item) => item.id)).toEqual(["plan-6"]);
	});

	// Provider turns AO never correlated each carry their own plan row. Without the
	// cross-turn flag those are separate plans, not revisions of one.
	it("keeps each plan row that is not a copy of a cross-turn list", () => {
		const value = snapshot();
		const row = (sequence: number, text: string): ConversationActivity => ({
			...activity("plan", sequence),
			detail: { event: "plan", steps: [{ text, status: "completed" }] },
		});
		value.items.push(row(5, "Read"), row(6, "Write"));
		const planRows = groupConversationByTurn(value).flatMap((group) => group.items).filter((item) => item.kind === "activity" && item.activityKind === "plan");
		expect(planRows.map((item) => item.id)).toEqual(["plan-5", "plan-6"]);
	});

	it("docks queued human messages instead of rendering them as sent timeline turns", () => {
		const value = snapshot();
		value.turns[1].state = "queued";
		value.items = value.items.filter((item) => item.id !== "a2");
		const queuedMessages = (
			timelineModel as unknown as {
				queuedConversationMessages?: (snapshot: ConversationSnapshot) => Array<{ turnId: string; message: { text: string } }>;
			}
		).queuedConversationMessages;

		expect(queuedMessages?.(value)).toMatchObject([
			{ turnId: "t2", message: { text: "Queued task" } },
		]);
		expect(readableConversationItems(value).map((item) => item.id)).not.toContain("u2");
	});

	it("keeps a queued turn's PR feedback in the timeline, one group per PR", () => {
		const nudge = (count: number, number: number) => [
			`The following ${count} unresolved review comment(s) are on PR #${number} as of just now.`,
			...Array.from({ length: count }, (_, index) => `\n${index + 1}. a.ts:${index + 1} (@coderabbitai[bot]):\nRename this.`),
			"\nAddress each comment and push fixes.",
			`PR: https://github.com/o/r/pull/${number}`,
		].join("\n");
		const value = snapshot();
		const feedback = (id: string, turnId: string, sequence: number, number: number): ConversationItem =>
			({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "automation", text: nudge(1, number), streaming: false, createdAt: "" });
		value.turns = [
			{ id: "t1", state: "running", requestedAt: "2026-08-05T00:00:00Z" },
			{ id: "q1", state: "queued", requestedAt: "2026-08-05T00:00:01Z", anchorSequence: 5 },
			{ id: "q2", state: "queued", requestedAt: "2026-08-05T00:00:02Z", anchorSequence: 6 },
			{ id: "q3", state: "queued", requestedAt: "2026-08-05T00:00:03Z", anchorSequence: 7 },
			{ id: "q4", state: "queued", requestedAt: "2026-08-05T00:00:04Z", anchorSequence: 8 },
		];
		value.items = [
			value.items[0]!,
			feedback("f1", "q1", 5, 12),
			feedback("f2", "q2", 6, 12),
			feedback("f3", "q3", 7, 13),
			{ kind: "message", id: "h4", turnId: "q4", sequence: 8, revision: 1, role: "user", origin: "human", text: "next", streaming: false, createdAt: "" },
		];
		expect(readableConversationItems(value).map((item) => item.id)).toEqual(["u1", "f1", "f2", "f3"]);
		expect(groupConversationByTurn(value).map((group) => [group.key, group.items.map((item) => item.id)])).toEqual([
			["turn-t1", ["u1"]],
			["turn-q1", ["f1", "f2"]],
			["turn-q3", ["f3"]],
		]);
	});

	// The daemon's anchorSequence for a message a provider switch released from a held
	// queue: its prompt was recorded before the "Switched" row, but it ran on the new agent,
	// so the whole turn, its answer included, reads below that row (#9719).
	it("places a turn released by a provider switch below its Switched row", () => {
		const value = snapshot();
		const message = (id: string, turnId: string, sequence: number, role: "user" | "assistant"): ConversationItem =>
			({ kind: "message", id, turnId, sequence, revision: 1, role, origin: role === "user" ? "human" : "provider", text: id, streaming: false, createdAt: "" });
		value.turns = [
			{ id: "done", state: "completed", providerTurnId: "p1", requestedAt: "2026-12-05T00:00:00Z" },
			{ id: "limited", state: "failed", providerTurnId: "p2", requestedAt: "2026-12-05T00:00:01Z" },
			{ id: "held", state: "completed", providerTurnId: "p3", requestedAt: "2026-12-05T00:00:02Z", anchorSequence: 5.5 },
			{ id: "sent", state: "completed", providerTurnId: "p4", requestedAt: "2026-12-05T00:00:03Z" },
		];
		const switched: ConversationActivity = {
			kind: "activity", id: "b:provider-switch", sequence: 5, revision: 0, activityKind: "system", status: "completed",
			summary: "Switched provider from claude-code to codex", createdAt: "", detail: { event: "provider_switch", sourceHarness: "claude-code", targetHarness: "codex" },
		};
		value.items = [
			message("u-done", "done", 1, "user"), message("u-limited", "limited", 2, "user"), message("u-held", "held", 3, "user"),
			message("a-done", "done", 4, "assistant"), switched, message("u-sent", "sent", 6, "user"),
			message("a-held", "held", 7, "assistant"), message("a-sent", "sent", 8, "assistant"),
		];
		expect(groupConversationByTurn(value).map((group) => [group.key, group.items.map((item) => item.id)])).toEqual([
			["turn-done", ["u-done", "a-done"]],
			["turn-limited", ["u-limited"]],
			["loose-5", ["b:provider-switch"]],
			["turn-held", ["u-held", "a-held"]],
			["turn-sent", ["u-sent", "a-sent"]],
		]);
	});

	it("keeps queued feedback for the same number in another repository apart", () => {
		const nudge = (repo: string) => [
			"The following 1 unresolved review comment(s) are on PR #12 as of just now.",
			"\n1. a.ts:1 (@coderabbitai[bot]):\nRename this.",
			"\nAddress each comment and push fixes.",
			`PR: https://github.com/acme/${repo}/pull/12`,
		].join("\n");
		const value = snapshot();
		const feedback = (id: string, turnId: string, sequence: number, repo: string): ConversationItem =>
			({ kind: "message", id, turnId, sequence, revision: 1, role: "user", origin: "automation", text: nudge(repo), streaming: false, createdAt: "" });
		value.turns = [
			{ id: "t1", state: "running", requestedAt: "2026-08-05T00:00:00Z" },
			{ id: "q1", state: "queued", requestedAt: "2026-08-05T00:00:01Z", anchorSequence: 5 },
			{ id: "q2", state: "queued", requestedAt: "2026-08-05T00:00:02Z", anchorSequence: 6 },
			{ id: "q3", state: "queued", requestedAt: "2026-08-05T00:00:03Z", anchorSequence: 7 },
		];
		value.items = [value.items[0]!, feedback("api1", "q1", 5, "api"), feedback("web1", "q2", 6, "web"), feedback("web2", "q3", 7, "web")];
		expect(groupConversationByTurn(value).map((group) => group.items.map((item) => item.id))).toEqual([["u1"], ["api1"], ["web1", "web2"]]);
	});

	it("keeps a just-sent turn the newest live row when PR feedback queues behind it", () => {
		const value = snapshot();
		value.turns = [
			{ id: "t1", state: "completed", providerTurnId: "p1", requestedAt: "2026-08-05T00:00:00Z" },
			{ id: "t2", state: "running", requestedAt: "2026-08-05T00:00:01Z", anchorSequence: 3 },
			{ id: "q1", state: "queued", requestedAt: "2026-08-05T00:00:02Z", anchorSequence: 5 },
		];
		value.items = [
			value.items[0]!,
			{ ...value.items[2]!, sequence: 2 },
			{ kind: "message", id: "sent", turnId: "t2", sequence: 3, revision: 1, role: "user", origin: "human", text: "Also handle the keyboard", streaming: false, createdAt: "" },
			{ kind: "message", id: "ci", turnId: "q1", sequence: 5, revision: 1, role: "user", origin: "automation", text: "CI is failing on PR #12.\n\nFailed: lint (failed)\n\nUse the included log tail and failure URL first.\nPR: https://github.com/o/r/pull/12", streaming: false, createdAt: "" },
		];
		const groups = groupConversationByTurn(value);
		expect(groups.map((group) => group.key)).toEqual(["turn-t1", "turn-t2", "turn-q1"]);
		// The sent turn keeps its room: the queued line draws below it.
		expect(newestLiveGroupIndex(groups)).toBe(1);
		expect(newestLiveGroupIndex(groups.slice(0, 2))).toBe(1);
		expect(newestLiveGroupIndex([])).toBe(-1);
		expect(newestLiveGroupIndex(groups, groups[2]!.turnId)).toBe(2);
	});

	it("shows a starting session's opening brief as sent instead of queued", () => {
		const value = snapshot();
		value.turns = [{ id: "t1", state: "queued", requestedAt: "2026-08-05T00:00:00Z" }];
		value.items = value.items.filter((item) => item.id === "u1");
		expect(timelineModel.queuedConversationMessages(value)).toHaveLength(1);
		expect(timelineModel.queuedConversationMessages(value, "t1")).toEqual([]);
		expect(readableConversationItems(value).map((item) => item.id)).toEqual([]);
		expect(readableConversationItems(value, "t1").map((item) => item.id)).toEqual(["u1"]);
	});

	it("always places a visible setup checklist, standalone when no turn hosts it", () => {
		const groups = [{ turnId: "t1" }, { turnId: "t2" }];
		expect(timelineModel.startupPlacement(groups, "t1", true)).toBe("turn");
		expect(timelineModel.startupPlacement(groups, "t9", true)).toBe("standalone");
		expect(timelineModel.startupPlacement(groups, undefined, true)).toBe("standalone");
		expect(timelineModel.startupPlacement(groups, "t1", false)).toBe("none");
	});

	it("gates rollback on the daemon capability, accepted history and idle state", () => {
		const value = snapshot();
		expect(canRollbackTurn(value, value.turns[0])).toBe(true);
		value.turns[1].state = "running";
		expect(canRollbackTurn(value, value.turns[0])).toBe(false);
		value.turns[1].state = "completed";
		value.capabilities = [];
		expect(canRollbackTurn(value, value.turns[0])).toBe(false);
	});

	it("opens failed and live-output activities but keeps settled mechanics collapsed", () => {
		const running = activity("command", 1, "t1");
		running.status = "running";
		running.detail = { output: "tick" };
		expect(activityStartsExpanded(running)).toBe(true);
		running.status = "completed";
		expect(activityStartsExpanded(running)).toBe(false);
		running.status = "failed";
		expect(activityStartsExpanded(running)).toBe(true);
		running.status = "cancelled";
		expect(activityStartsExpanded(running)).toBe(false);
	});

	it("builds nested provider work without hiding or looping malformed events", () => {
		const parent = activity("command", 1, "t1");
		parent.providerItemId = "parent";
		const child = activity("command", 2, "t1");
		child.providerItemId = "child";
		child.detail = { parentProviderItemId: "parent" };
		const orphan = activity("command", 3, "t1");
		orphan.detail = { parentProviderItemId: "missing" };
		const roots = activityHierarchy([parent, child, orphan]);
		expect(roots.map((node) => node.activity.id)).toEqual([parent.id, orphan.id]);
		expect(roots[0].children[0].activity.id).toBe(child.id);
		expect(countActivityNodes(roots)).toBe(3);
		child.status = "running";
		expect(activityNodesRunning(roots)).toBe(true);

		parent.detail = { parentProviderItemId: "child" };
		expect(activityHierarchy([parent, child])).toHaveLength(2);
		expect(countActivityNodes(activityHierarchy([parent, child]))).toBe(2);
	});
});

function activity(kind: ConversationActivity["activityKind"], sequence: number, turnId?: string): ConversationActivity {
	return { kind: "activity", id: `${kind}-${sequence}`, turnId, sequence, revision: 1, activityKind: kind, status: "completed", summary: kind, createdAt: "" };
}

describe("activity run summary", () => {
	const command = (sequence: number, text: string): ConversationActivity => ({ ...activity("command", sequence), summary: text, detail: { command: text } });
	const action = (sequence: number, name: string): ConversationActivity => ({ ...activity("ao_action", sequence), summary: name, detail: { action: name } });

	it("names Orchestrator's own actions as the desktop does", () => {
		expect(summarizeActivities([action(1, "session.renamed"), action(2, "session.agent_switched")])).toBe("Renamed a session · Switched the agent");
		expect(summarizeActivities([action(1, "session.spawned"), action(2, "session.spawned")])).toBe("Spawned 2 agents");
		expect(summarizeActivities([action(1, "future.thing"), action(2, "future.thing")])).toBe("Performed 2 actions");
	});

	it("counts tool calls apart from actions", () => {
		expect(summarizeActivities([command(1, "npm test"), action(2, "session.renamed")])).toBe("Ran 1 tool call · Renamed a session");
	});

	it("says what a run that only looked around looked at", () => {
		expect(summarizeActivities([command(1, "cat a.ts"), command(2, "rg useTheme lib"), command(3, "sed -n 1,20p b.ts")])).toBe("Read 2 files · Searched for 1 pattern");
	});

	it("counts the files a run changed", () => {
		const edit: ConversationActivity = { ...activity("file_change", 2), summary: "Edited a.ts", detail: { files: [{ path: "a.ts", status: "modified", additions: 2, deletions: 1 }] } };
		expect(summarizeActivities([command(1, "cat a.ts"), edit])).toBe("Ran 2 tool calls · 1 file changed");
	});
});

describe("partitionTurnItems", () => {
	const message = (id: string, sequence: number, role: "user" | "assistant", text: string): ConversationItem => ({ kind: "message", id, turnId: "t", sequence, revision: 1, role, origin: role === "user" ? "human" : "provider", text, streaming: false, createdAt: "" });
	const activity = (id: string, sequence: number, extra: Partial<ConversationActivity> = {}): ConversationItem => ({ kind: "activity", id, turnId: "t", sequence, revision: 1, activityKind: "command", status: "completed", summary: id, createdAt: "", ...extra } as ConversationActivity);
	const turn = (state: ConversationTurn["state"]): ConversationTurn => ({ id: "t", state, requestedAt: "2026-08-05T00:00:00Z" });
	const ids = (items: ConversationItem[]) => items.map((item) => item.id);

	it("folds work behind the final reply once the turn settles", () => {
		const items = [message("u", 1, "user", "go"), activity("ls", 2), message("note", 3, "assistant", "Looking"), activity("cat", 4), message("done", 5, "assistant", "All done")];
		const part = partitionTurnItems(items, turn("completed"))!;
		expect(part.settled).toBe(true);
		expect(ids(part.prompt)).toEqual(["u"]);
		expect(ids(part.work)).toEqual(["ls", "note", "cat"]);
		expect(ids(part.final)).toEqual(["done"]);
	});

	it("keeps both split replies visible on either side of a steer while folding pre-tool narration", () => {
		const value = snapshot();
		value.turns = [turn("completed")];
		value.items = [
			message("note", 1, "assistant", "Checking"),
			activity("tool", 2),
			message("start", 3, "assistant", "There are 30 items per page."),
			activity("thought", 4, { activityKind: "reasoning" }),
			message("end", 5, "assistant", "Tests passed."),
			activity("steer", 6, { activityKind: "system", detail: { event: "steer", text: "And the next page?" } }),
			message("second-start", 7, "assistant", "Send the cursor."),
			activity("second-thought", 8, { activityKind: "reasoning" }),
			message("second-end", 9, "assistant", "Stop when the cursor is empty."),
		];
		value.latestSequence = 9;
		const parts = groupConversationByTurn(value).map((group) => partitionTurnItems(group.items, group.turn, group.replyStart)!);
		expect(parts.map((part) => ids(part.final))).toEqual([["start", "end"], ["second-start", "second-end"]]);
		expect(parts.map((part) => ids(part.work))).toEqual([["note", "tool"], []]);
	});

	it("keeps a long answer visible above the short line that closes the turn", () => {
		const visible = (note: string, step: Partial<ConversationActivity>, closing: string, next: Partial<ConversationActivity> = { activityKind: "plan" }) => {
			const value = snapshot();
			value.turns = [turn("completed")];
			value.items = [message("u", 1, "user", "go"), message("note", 2, "assistant", "Looking"), activity("read", 3), message("long", 4, "assistant", note), activity("step", 5, step), activity("next", 6, next), message("end", 7, "assistant", closing)];
			value.latestSequence = 7;
			const [group] = groupConversationByTurn(value);
			const part = partitionTurnItems(group.items, group.turn, group.replyStart)!;
			return { work: ids(part.work), final: ids(part.final) };
		};
		const long = "The answer. ".repeat(60);
		expect(visible(long, {}, "Sent above.")).toEqual({ work: ["note", "read", "step", "next"], final: ["long", "end"] });
		expect(visible("Checking the store next.", {}, "Done.").final).toEqual(["end"]);
		expect(visible(long, {}, long).final).toEqual(["end"]);
		expect(visible(long, { activityKind: "file_change" }, "Done.").final).toEqual(["end"]);
		expect(visible(long, { detail: { command: "sed -i s/old/new/ a.ts" } }, "Done.").final).toEqual(["end"]);
		expect(visible(long, {}, "Done.", {}).final).toEqual(["end"]);
		expect(visible(long, {}, "Done.", { detail: { command: "ao report --done" } }).final).toEqual(["long", "end"]);
		expect(visible(long, {}, "Done.", { activityKind: "mcp_tool", detail: { providerToolName: "mcp__ao__report" } }).final).toEqual(["long", "end"]);
	});

	it("keeps a running turn's work inline with no final reply", () => {
		const items = [message("u", 1, "user", "go"), activity("ls", 2), message("note", 3, "assistant", "Looking")];
		const part = partitionTurnItems(items, turn("running"))!;
		expect(part.settled).toBe(false);
		expect(ids(part.work)).toEqual(["ls", "note"]);
		expect(part.final).toEqual([]);
	});

	it("keeps errors and warnings out of the fold, and leaves later steers inside it", () => {
		const items = [message("u", 1, "user", "go"), activity("ls", 2), activity("steer", 3, { activityKind: "system", detail: { event: "steer" } }), activity("err", 4, { activityKind: "error" }), activity("warn", 5, { activityKind: "system", detail: { event: "auth.reauth_required" } }), message("done", 6, "assistant", "ok")];
		const part = partitionTurnItems(items, turn("failed"))!;
		expect(ids(part.work)).toEqual(["ls", "steer"]);
		expect(ids(part.notices)).toEqual(["err", "warn"]);
	});

	it("drops blank assistant messages so the accordion is never empty", () => {
		const items = [message("u", 1, "user", "go"), message("blank", 2, "assistant", "  "), message("done", 4, "assistant", "ok")];
		expect(partitionTurnItems(items, turn("completed"))!.work).toEqual([]);
	});

	it("folds approval and user-input cards with the work instead of dropping them", () => {
		const approval = activity("ask", 2, { activityKind: "approval", status: "pending" });
		const input = activity("question", 3, { activityKind: "user_input", status: "completed" });
		const items = [message("u", 1, "user", "go"), approval, input, message("done", 4, "assistant", "ok")];
		expect(partitionTurnItems(items, turn("interrupted"))!.work).toEqual([approval, input]);
	});

	it("leaves queued and unrecorded turns flat", () => {
		expect(partitionTurnItems([message("u", 1, "user", "go")], turn("queued"))).toBeUndefined();
		expect(partitionTurnItems([message("u", 1, "user", "go")], undefined)).toBeUndefined();
	});
});

describe("editable human prompts", () => {
	function editable(): ConversationSnapshot {
		const value = snapshot();
		value.capabilities = ["fork"];
		value.nativeForkAvailableAfterSequence = 1;
		value.items = value.items.map((item) => item.kind === "message" && item.role === "user" ? { ...item, editAvailable: true } : item);
		return value;
	}

	it("offers the first prompt and natively forkable later prompts once their turns settle", () => {
		const { editable: turns, reconstructed } = editableHumanTurns(editable());
		expect([...turns]).toEqual(["t1", "t2"]);
		expect(reconstructed.size).toBe(0);
	});

	it("offers nothing while the agent is working or not ready", () => {
		for (const state of ["busy", "connecting", "recovering", "hibernated", "stopped"] as const) {
			const value = editable();
			value.controller.state = state;
			expect(editableHumanTurns(value).editable.size).toBe(0);
		}
	});

	it("skips prompts the daemon cannot edit and turns that never settled", () => {
		const value = editable();
		value.items = value.items.map((item) => item.id === "u1" ? { ...item, editAvailable: false } : item);
		value.turns[1] = { ...value.turns[1], state: "running" };
		expect(editableHumanTurns(value).editable.size).toBe(0);
	});

	it("needs a fork or replay to edit a later prompt", () => {
		const value = editable();
		value.capabilities = [];
		expect([...editableHumanTurns(value).editable]).toEqual(["t1"]);
		value.capabilities = ["prompt_replay", "embedded_context"];
		const replay = editableHumanTurns(value);
		expect([...replay.editable]).toEqual(["t1", "t2"]);
		expect([...replay.reconstructed]).toEqual(["t2"]);
	});

	it("treats a refresh with the same editable turns as unchanged", () => {
		const first = editableHumanTurns(editable());
		expect(sameEditableTurns(first, editableHumanTurns(editable()))).toBe(true);
		const busy = editable();
		busy.controller.state = "busy";
		expect(sameEditableTurns(first, editableHumanTurns(busy))).toBe(false);
		expect(sameEditableTurns(undefined, undefined)).toBe(true);
		expect(sameEditableTurns(first, undefined)).toBe(false);
	});

	it("does not treat the oldest loaded prompt as the first while older history is unloaded", () => {
		const value = editable();
		value.capabilities = [];
		value.hasMoreBefore = true;
		expect(editableHumanTurns(value).editable.size).toBe(0);
	});
});

describe("turn plans", () => {
	const list = (status: "pending" | "in_progress" | "completed") => [
		{ text: "Read the code", status: "completed" as const },
		{ text: "Write the fix", status },
	];

	it("shows a list the agent keeps across turns only on the latest turn that carries it", () => {
		const value = snapshot();
		// The daemon marks every older copy superseded, a failed turn's included.
		value.turns[0].state = "failed";
		value.turns[0].plan = { spansTurns: true, superseded: true, steps: list("in_progress") };
		value.turns[1].plan = { spansTurns: true, steps: list("completed") };
		const groups = groupConversationByTurn(value);
		expect(groups.find((group) => group.turnId === "t1")?.plan).toBeUndefined();
		expect(groups.find((group) => group.turnId === "t2")?.plan).toBe(value.turns[1].plan);
	});

	it("keeps each turn's own plan", () => {
		const value = snapshot();
		value.turns[0].plan = { steps: list("in_progress") };
		value.turns[1].plan = { steps: list("completed") };
		const groups = groupConversationByTurn(value);
		expect(groups.map((group) => group.plan)).toEqual([value.turns[0].plan, value.turns[1].plan]);
	});

	it("shows no panel for a plan without steps", () => {
		const value = snapshot();
		value.turns[0].plan = { steps: [] };
		expect(groupConversationByTurn(value)[0].plan).toBeUndefined();
	});
});

describe("settledTurnItems", () => {
	const limit = "You've hit your 5-hour limit · resets 4:50pm (Asia/Calcutta)";
	const notice = (id: string, summary: string, status: ConversationActivity["status"] = "running"): ConversationActivity => ({
		kind: "activity", id, turnId: "t", sequence: 1, revision: 1, activityKind: "system", status, summary, createdAt: "",
		detail: { event: "provider.failure" },
	} as ConversationActivity);
	const command = (status: ConversationActivity["status"]): ConversationActivity => ({
		kind: "activity", id: "c", turnId: "t", sequence: 2, revision: 1, activityKind: "command", status, summary: "ls", createdAt: "",
	} as ConversationActivity);
	const turn = (state: ConversationTurn["state"], errorMessage?: string): ConversationTurn => ({ id: "t", state, requestedAt: "x", errorMessage });

	it("leaves a running turn's rows alone, spinners included", () => {
		const items = [notice("n1", limit), command("running")];
		expect(settledTurnItems(items, turn("running"))).toBe(items);
		expect(settledTurnItems(items, undefined)).toBe(items);
	});

	// Older daemons store the replayed limit notice again, running, on every agent restart.
	it("drops a finished turn's notices that restate its error, however many replays added", () => {
		const items = [notice("n1", limit), notice("n2", limit), notice("n3", limit, "failed")];
		expect(settledTurnItems(items, turn("failed", limit))).toEqual([]);
	});

	it("shows one copy of another replayed notice, without a spinner", () => {
		const weekly = "You've hit your weekly limit · resets 12:30pm (Asia/Calcutta)";
		const shown = settledTurnItems([notice("n1", weekly), notice("n2", weekly)], turn("completed"));
		expect(shown.map((item) => [item.id, item.kind === "activity" && item.status])).toEqual([["n1", "completed"]]);
	});

	it("keeps notices that share a title but say something different", () => {
		const title = "Reconnecting to Claude";
		const first = { ...notice("n1", title), detail: { event: "provider.failure", category: "connection", text: "Trying again in 4s." } } as ConversationActivity;
		const second = { ...notice("n2", title), detail: { event: "provider.failure", category: "connection", text: "The API is overloaded." } } as ConversationActivity;
		const replay = { ...first, id: "n3" } as ConversationActivity;
		expect(settledTurnItems([first, second, replay], turn("completed")).map((item) => item.id)).toEqual(["n1", "n2"]);
	});

	it("settles any leftover running row the way the daemon settles a turn", () => {
		const status = (state: ConversationTurn["state"]) => (settledTurnItems([command("running")], turn(state))[0] as ConversationActivity).status;
		expect([status("completed"), status("recovered"), status("interrupted"), status("failed")]).toEqual(["completed", "completed", "cancelled", "failed"]);
		expect((settledTurnItems([command("failed")], turn("completed"))[0] as ConversationActivity).status).toBe("failed");
	});
});

// The daemon writes a compaction's row while it runs, then settles it as done,
// failed, stopped or "nothing to compact", all under the same event.
describe("compactionLine", () => {
	const compaction = (status: ConversationActivity["status"], detail: ConversationActivity["detail"] = {}): ConversationActivity => ({
		kind: "activity", id: "cc", sequence: 1, revision: 0, activityKind: "system", status, summary: "",
		detail: { event: "compaction", ...detail }, createdAt: "",
	});

	it("says a compaction under way is still running", () => {
		expect(compactionLine(compaction("running", { tokensBefore: 180000, contextWindow: 200000 }))).toBe("Compacting conversation");
	});

	it("names what a finished compaction freed and how full the context is now", () => {
		expect(compactionLine(compaction("completed", { tokensBefore: 180000, tokensAfter: 24000, tokensReclaimed: 156000, contextWindow: 200000 })))
			.toBe("Compacted conversation · −156k · 12% full");
		expect(compactionLine(compaction("completed"))).toBe("Compacted conversation");
	});

	it("says why a compaction could not run, or that it was stopped", () => {
		expect(compactionLine(compaction("failed", { error: "Nothing to compact" }))).toBe("Couldn't compact conversation · Nothing to compact");
		expect(compactionLine(compaction("cancelled"))).toBe("Couldn't compact conversation · Stopped");
		expect(compactionLine(compaction("failed"))).toBe("Couldn't compact conversation");
	});
});

describe("steers split a turn", () => {
	const at = (second: number) => `2026-08-05T00:00:${String(second).padStart(2, "0")}Z`;
	const user = (id: string, sequence: number, text: string): ConversationItem => ({ kind: "message", id, turnId: "t", sequence, revision: 1, role: "user", origin: "human", text, streaming: false, createdAt: at(sequence) });
	const reply = (id: string, sequence: number, text: string): ConversationItem => ({ kind: "message", id, turnId: "t", sequence, revision: 1, role: "assistant", origin: "provider", text, streaming: false, createdAt: at(sequence) });
	const command = (id: string, sequence: number): ConversationItem => ({ kind: "activity", id, turnId: "t", sequence, revision: 1, activityKind: "command", status: "completed", summary: id, createdAt: at(sequence) } as ConversationActivity);
	const steer = (id: string, sequence: number, detail: Record<string, unknown> = {}): ConversationItem => ({ kind: "activity", id, turnId: "t", sequence, revision: 1, activityKind: "system", status: "completed", summary: id, createdAt: at(sequence), detail: { event: "steer", text: id, ...detail } } as ConversationActivity);
	const chat = (state: ConversationTurn["state"], items: ConversationItem[]): ConversationSnapshot => ({
		...snapshot(),
		turns: [{ id: "t", state, providerTurnId: "p", requestedAt: at(0), startedAt: at(1), ...(state === "running" ? {} : { completedAt: at(50) }), plan: { steps: [{ text: "Fix", status: "completed" }] } }],
		items,
	});
	const ids = (group: { items: ConversationItem[] }) => group.items.map((item) => item.id);

	// The early copy of a steer just sent has its own id; keyed by the send's key,
	// its part keeps its row when the real steer replaces it.
	it("keys a steer's part by the send's key when it has one", () => {
		const early = groupConversationByTurn(chat("running", [user("u", 1, "go"), command("ls", 2), steer("optimistic:5", 5.5, { clientMessageId: "mobile-k" })]));
		const real = groupConversationByTurn(chat("running", [user("u", 1, "go"), command("ls", 2), steer("s1", 6, { clientMessageId: "mobile-k" })]));
		expect(early.map((group) => group.key)).toEqual(["turn-t", "turn-t:steer:mobile-k"]);
		expect(real.map((group) => group.key)).toEqual(early.map((group) => group.key));
	});

	it("clubs consecutive steers with no agent work between them into one segment", () => {
		const afterWork = groupConversationByTurn(chat("running", [user("u", 1, "go"), command("ls", 2), steer("s1", 10), steer("s2", 12), steer("s3", 14)]));
		expect(afterWork.map(ids)).toEqual([["u", "ls"], ["s1", "s2", "s3"]]);
		expect(afterWork.map((group) => group.key)).toEqual(["turn-t", "turn-t:steer:s1"]);
		expect(afterWork.map((group) => group.turn?.state)).toEqual(["completed", "running"]);

		const beforeWork = groupConversationByTurn(chat("running", [user("u", 1, "go"), steer("s1", 10), steer("s2", 12)]));
		expect(beforeWork.map(ids)).toEqual([["u", "s1", "s2"]]);
		expect(beforeWork.map((group) => group.key)).toEqual(["turn-t"]);

		const settledWithEmptyPlaceholder = groupConversationByTurn(chat("completed", [user("u", 1, "go"), reply("empty", 2, "   "), steer("s1", 10), reply("r1", 12, "Done")]));
		expect(settledWithEmptyPlaceholder.map(ids)).toEqual([["u", "empty", "s1", "r1"]]);
		const part = partitionTurnItems(settledWithEmptyPlaceholder[0].items, settledWithEmptyPlaceholder[0].turn)!;
		expect(part.prompt.map((item) => item.id)).toEqual(["u", "s1"]);
		expect(part.work).toEqual([]);
		expect(part.final.map((item) => item.id)).toEqual(["r1"]);
	});

	it("starts a new segment at each steer the person typed, so it never folds into Worked for", () => {
		const value = chat("completed", [user("u", 1, "go"), command("ls", 2), reply("r1", 3, "Looking"), steer("s1", 10), command("cat", 11), steer("s2", 20), reply("r2", 21, "Done")]);
		const groups = groupConversationByTurn(value);
		expect(groups.map(ids)).toEqual([["u", "ls", "r1"], ["s1", "cat"], ["s2", "r2"]]);
		expect(groups.map((group) => group.key)).toEqual(["turn-t", "turn-t:steer:s1", "turn-t:steer:s2"]);
		expect(groups.every((group) => group.turnId === "t")).toBe(true);
		// Each earlier segment settles as worked up to the steer; the last keeps the turn's own outcome.
		expect(groups.map((group) => [group.turn?.state, group.turn?.startedAt, group.turn?.completedAt])).toEqual([
			["completed", at(1), at(10)],
			["completed", at(10), at(20)],
			["completed", at(20), at(50)],
		]);
		expect(groups.map((group) => group.continuesTurn ?? false)).toEqual([false, true, true]);
		expect(groups.map((group) => group.endsTurn)).toEqual([false, false, true]);
		// The plan, diff and actions belong to the real turn, drawn under its last segment.
		expect(groups.map((group) => Boolean(group.plan))).toEqual([false, false, true]);
		expect(partitionTurnItems(groups[1].items, groups[1].turn)!.prompt.map((item) => item.id)).toEqual(["s1"]);
	});

	it("settles the work before a steer while the turn keeps running after it", () => {
		const groups = groupConversationByTurn(chat("running", [user("u", 1, "go"), command("ls", 2), steer("s1", 10), command("cat", 11)]));
		expect(groups.map((group) => group.turn?.state)).toEqual(["completed", "running"]);
		expect(groups[1].turn?.startedAt).toBe(at(10));
	});

	it("keeps a steer another session sent inside the work", () => {
		const groups = groupConversationByTurn(chat("completed", [user("u", 1, "go"), steer("s1", 10, { senderSessionId: "worker-1" }), reply("r", 11, "ok")]));
		expect(groups.map(ids)).toEqual([["u", "s1", "r"]]);
		expect(groups[0].endsTurn).toBe(true);
	});

	it("keeps each part's turn view while its turn is unchanged, so a settled part keeps its memo", () => {
		const value = chat("running", [user("u", 1, "go"), command("ls", 2), steer("s1", 10), command("cat", 11)]);
		const first = groupConversationByTurn(value);
		const streamed = { ...value, items: [...value.items, reply("r", 12, "Work")] };
		const second = groupConversationByTurn(streamed);
		expect(second.map((group) => group.turn)).toEqual(first.map((group) => group.turn));
		expect(second[0].turn).toBe(first[0].turn);
		expect(second[1].turn).toBe(first[1].turn);
		// A new turn record from the daemon gives new views.
		const settled = groupConversationByTurn({ ...streamed, turns: [{ ...streamed.turns[0], state: "completed", completedAt: at(50) }] });
		expect(settled[1].turn).not.toBe(first[1].turn);
		expect(settled[1].turn?.state).toBe("completed");
	});

	it("keys a page that opens on a steer by that steer, so loading the prompt above keeps each part's key", () => {
		const page = chat("completed", [steer("s1", 10), command("cat", 11), reply("r2", 12, "Done")]);
		const partial = groupConversationByTurn(page);
		expect(partial.map((group) => group.key)).toEqual(["turn-t:steer:s1"]);
		expect(partial[0]).toMatchObject({ continuesTurn: true, endsTurn: true });
		expect(partial[0].turn?.startedAt).toBe(at(10));
		const full = groupConversationByTurn({ ...page, items: [user("u", 1, "go"), command("ls", 2), ...page.items] });
		expect(full.map((group) => group.key)).toEqual(["turn-t", "turn-t:steer:s1"]);
	});

	// An older page joining the turn the person is reading must not change the
	// rows they see: a key that moved or vanished left Android's list blank.
	describe("when an older page joins the oldest rows", () => {
		const load = (value: ConversationSnapshot, pages: ConversationItem[][]) => {
			let seams = nextPageSeams({ seams: new Set() }, []);
			return pages.map((items) => {
				seams = nextPageSeams(seams, items);
				return groupConversationByTurn({ ...value, items }, items, seams.seams);
			});
		};
		const rows = (groups: ReturnType<typeof groupConversationByTurn>) => groups.map((group) => [group.key, ids(group)]);

		it("keeps the rows below a steer the page brings, and puts the page's rows above them", () => {
			const value = chat("completed", [user("u", 1, "go"), command("ls", 2), steer("s1", 10), command("cat", 11), reply("r2", 12, "Done")]);
			const [page, joined] = load(value, [value.items.slice(3), value.items]);
			expect(rows(page)).toEqual([["turn-t", ["cat", "r2"]]]);
			expect(rows(joined)).toEqual([["turn-t@u", ["u", "ls"]], ["turn-t@u:steer:s1", ["s1"]], ["turn-t", ["cat", "r2"]]]);
			// The rows that were there are the same rows; only they end the turn and show its plan.
			expect(joined[2]).toMatchObject({ turn: page[0].turn, endsTurn: true });
			expect(joined.map((group) => Boolean(group.plan))).toEqual([false, false, true]);
			// The page's rows settle at the seam.
			expect(joined.map((group) => group.endsTurn)).toEqual([false, false, true]);
			expect(joined[1].turn).toMatchObject({ state: "completed", startedAt: at(10), completedAt: at(11) });
		});

		it("keeps the reader's rows through page after page of one long turn", () => {
			const value = chat("running", [user("u", 1, "go"), command("a", 2), command("b", 3), reply("c", 4, "Mid"), command("d", 5), command("e", 6)]);
			const [first, second, third] = load(value, [value.items.slice(4), value.items.slice(2), value.items]);
			expect(rows(first)).toEqual([["turn-t", ["d", "e"]]]);
			expect(rows(second)).toEqual([["turn-t@b", ["b", "c"]], ["turn-t", ["d", "e"]]]);
			expect(rows(third)).toEqual([["turn-t@u", ["u", "a"]], ["turn-t@b", ["b", "c"]], ["turn-t", ["d", "e"]]]);
			// Only the newest rows carry the running turn; the rows above settle at their seam.
			expect(third.map((group) => group.turn?.state)).toEqual(["completed", "completed", "running"]);
			expect(third[1].turn).toEqual(second[0].turn);
			expect(third[1].turn).toMatchObject({ startedAt: at(3), completedAt: at(5) });
		});

		it("keeps each partly loaded turn's rows when queued messages interleaved two turns", () => {
			const other = (item: ConversationItem): ConversationItem => ({ ...item, turnId: "t2" });
			const base = chat("completed", [user("ua", 1, "go"), other(user("ub", 2, "next")), command("a1", 3), other(command("b1", 4)), reply("a2", 5, "A"), other(reply("b2", 6, "B"))]);
			const value = { ...base, turns: [...base.turns, { ...base.turns[0], id: "t2", providerTurnId: "p2" }] };
			const [page, joined] = load(value, [value.items.slice(2), value.items]);
			expect(rows(page)).toEqual([["turn-t", ["a1", "a2"]], ["turn-t2", ["b1", "b2"]]]);
			// Both turns' rows keep their keys and contents; each prompt gets a row of its own above them.
			expect(rows(joined)).toEqual([["turn-t@ua", ["ua"]], ["turn-t", ["a1", "a2"]], ["turn-t2@ub", ["ub"]], ["turn-t2", ["b1", "b2"]]]);
		});

		it("keeps a run of items outside any turn keyed by the item it started at", () => {
			const loose = (id: string, sequence: number): ConversationItem => ({ ...reply(id, sequence, id), turnId: undefined });
			const value = chat("completed", [loose("x1", 1), loose("x2", 2), loose("x3", 3), user("u", 4, "go")]);
			const [page, joined] = load(value, [value.items.slice(2), value.items]);
			expect(rows(page)).toEqual([["loose-3", ["x3"]], ["turn-t", ["u"]]]);
			expect(rows(joined)).toEqual([["loose-1", ["x1", "x2"]], ["loose-3", ["x3"]], ["turn-t", ["u"]]]);
		});
	});

	describe("messages delivered together", () => {
		const queued = (id: string, sequence: number, turnId = id): ConversationItem => ({ ...user(id, sequence, id), turnId });
		const together = (value: ConversationSnapshot, ...turnIds: string[]): ConversationSnapshot =>
			({ ...value, batchedDeliveries: turnIds.map((turnId) => ({ turnId, deliveredWithTurnId: "t" })) });
		const shown = (value: ConversationSnapshot) => groupConversationByTurn(value).map((group) => [group.key, ids(group)]);

		it("draws each one above the reply that answers them all", () => {
			const base = chat("completed", [
				queued("setup-screens", 1, "busy"), user("last-message", 4, "Do we show the last message"), queued("why-plain", 6, "follower"),
				{ ...reply("five-fixed", 8, "All five are fixed"), turnId: "busy" },
				command("tests", 9), reply("both-fixed", 10, "Both are fixed"), queued("go-on", 12, "next"),
			]);
			const turn = (id: string): ConversationTurn => ({ id, state: "completed", providerTurnId: `p-${id}`, requestedAt: at(0) });
			const value = together({ ...base, turns: [turn("busy"), ...base.turns, turn("next")] }, "follower");
			expect(shown(value)).toEqual([
				["turn-busy", ["setup-screens", "five-fixed"]],
				["turn-t", ["last-message", "why-plain", "tests", "both-fixed"]],
				["turn-next", ["go-on"]],
			]);
			const answered = groupConversationByTurn(value)[1];
			const parts = partitionTurnItems(answered.items, answered.turn)!;
			expect([parts.prompt, parts.work, parts.final].map((items) => items.map((item) => item.id))).toEqual([["last-message", "why-plain"], ["tests"], ["both-fixed"]]);
		});

		it("draws those a steer carried under that steer, in the order it sent them", () => {
			const base = chat("completed", [user("u", 1, "go"), queued("a", 2), queued("b", 3), command("ls", 4), steer("s1", 10, { providerInputSourceTurnIds: ["b", "a"] }), reply("r", 11, "Done")]);
			const value = { ...base, batchedDeliveries: ["a", "b"].map((turnId) => ({ turnId, deliveredWithTurnId: "t", steerActivityId: "s1" })) };
			expect(shown(value)).toEqual([["turn-t", ["u", "ls"]], ["turn-t:steer:s1", ["s1", "b", "a", "r"]]]);
		});

		it("leaves a message in its own row when another agent's steer carried it, since that steer folds with the work", () => {
			const base = chat("completed", [user("u", 1, "go"), queued("a", 2), steer("s1", 10, { senderSessionId: "other" }), reply("r", 11, "Done")]);
			const value = { ...base, batchedDeliveries: [{ turnId: "a", deliveredWithTurnId: "t", steerActivityId: "s1" }] };
			expect(shown(value)).toEqual([["turn-t", ["u", "s1", "r"]], ["turn-a", ["a"]]]);
		});

		it("leaves a message in its own row while the turn that answered it is not loaded", () => {
			const value = { ...chat("completed", [queued("a", 2)]), turns: [], batchedDeliveries: [{ turnId: "a", deliveredWithTurnId: "t" }] };
			expect(shown(value)).toEqual([["turn-a", ["a"]]]);
		});

		it("keeps the reader's rows when an older page brings the message that led", () => {
			const value = together(chat("completed", [user("u", 1, "go"), queued("second", 2), command("ls", 3), reply("r", 4, "Done")]), "second");
			let seams = nextPageSeams({ seams: new Set() }, []);
			const [page, joined] = [value.items.slice(1), value.items].map((loaded) => {
				const part = { ...value, items: loaded };
				const items = readableConversationItems(part);
				seams = nextPageSeams(seams, items, carriedTurns(part));
				return groupConversationByTurn(part, items, seams.seams).map((group) => [group.key, ids(group)]);
			});
			expect(page).toEqual([["turn-t", ["second", "ls", "r"]]]);
			expect(joined).toEqual([["turn-t@u", ["u"]], ["turn-t", ["second", "ls", "r"]]]);
		});
	});

	it("marks where each older page joined, and forgets a seam whose item left", () => {
		const items = chat("completed", [user("u", 1, "go"), command("ls", 2), command("cat", 3)]).items;
		const first = nextPageSeams({ seams: new Set() }, items.slice(2));
		expect([...first.seams]).toEqual([]);
		// The same items, or newer ones below: nothing changes.
		expect(nextPageSeams(first, items.slice(2))).toBe(first);
		const joined = nextPageSeams(first, items.slice(1));
		expect([...joined.seams]).toEqual(["cat"]);
		expect([...nextPageSeams(joined, items).seams]).toEqual(["cat", "ls"]);
		// Another window (a fresh first page, another branch) drops what is gone and adds no seam.
		expect([...nextPageSeams(joined, [reply("other", 9, "x")]).seams]).toEqual([]);
	});

	it("gives every part the real turn for its rows, so a command still running is not drawn finished", () => {
		const value = chat("running", [user("u", 1, "go"), command("ls", 2), steer("s1", 10)]);
		const groups = groupConversationByTurn(value);
		expect(groups[0].turn?.state).toBe("completed");
		expect(groups.map((group) => group.sourceTurn)).toEqual([value.turns[0], value.turns[0]]);
	});

	it("leaves a queued turn whole", () => {
		const value = chat("queued", [user("u", 1, "go"), steer("s1", 10)]);
		const groups = groupConversationByTurn(value, value.items);
		expect(groups.map(ids)).toEqual([["u", "s1"]]);
	});
});

describe("sameActivities", () => {
	const activity = (id: string): ConversationActivity => ({ kind: "activity", id, turnId: "t", sequence: 1, revision: 1, activityKind: "command", status: "completed", summary: id, createdAt: "" } as ConversationActivity);
	const a = activity("a");
	const b = activity("b");

	it("matches a new array holding the same activities", () => {
		expect(timelineModel.sameActivities([a, b], [a, b])).toBe(true);
	});

	it("misses when an activity was replaced, added or moved", () => {
		expect(timelineModel.sameActivities([a, b], [a, { ...b }])).toBe(false);
		expect(timelineModel.sameActivities([a], [a, b])).toBe(false);
		expect(timelineModel.sameActivities([a, b], [b, a])).toBe(false);
	});
});
