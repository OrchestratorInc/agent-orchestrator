import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationItem } from "../../types/conversation";
import {
	isSubagentLaunch,
	latestSubagentLine,
	launchedSession,
	nestedSubagents,
	partitionSubagentSteps,
	readSubagent,
	sessionChildTranscript,
	stepSections,
	type SubagentSession,
	unloadedSubagents,
	withLaunchHarness,
	withSpawnedSessions,
} from "./subagent-team";

const at = (seconds: number) => new Date(Date.UTC(2026, 9, 24, 10, 0, seconds)).toISOString();

// The shape Claude's ACP adapter records: the launch is filed as reasoning, and its
// background result is a note to the model, never a report.
function launch(
	id: string,
	options: { status?: ConversationActivity["status"]; output?: string; sequence?: number; createdAt?: string } = {},
): ConversationActivity {
	return {
		kind: "activity",
		id,
		providerItemId: `tool-${id}`,
		sequence: options.sequence ?? 1,
		revision: 0,
		activityKind: "reasoning",
		status: options.status ?? "completed",
		summary: `Audit ${id}`,
		detail: {
			providerToolName: "Agent",
			nestedAgent: true,
			input: { description: `Audit ${id}`, prompt: `Read-only. Audit ${id}.`, subagent_type: "Explore" },
			output: options.output ?? JSON.stringify([{ text: "Async agent launched successfully.\nagentId: a1 (internal ID - do not mention to user.)", type: "text" }]),
		} as ConversationActivity["detail"],
		createdAt: options.createdAt ?? at(0),
	};
}

function step(
	id: string,
	parent: string,
	options: Partial<Pick<ConversationActivity, "activityKind" | "status" | "summary" | "sequence" | "createdAt">> & {
		detail?: Record<string, unknown>;
	} = {},
): ConversationActivity {
	return {
		kind: "activity",
		id,
		providerItemId: `tool-${id}`,
		sequence: options.sequence ?? 2,
		revision: 0,
		activityKind: options.activityKind ?? "command",
		status: options.status ?? "completed",
		summary: options.summary ?? "ls",
		detail: { parentProviderItemId: parent, ...(options.detail ?? {}) } as ConversationActivity["detail"],
		createdAt: options.createdAt ?? at(2),
	};
}

function handback(id: string, parent: string, message: string, createdAt = at(9)): ConversationActivity {
	return step(id, parent, {
		activityKind: "mcp_tool",
		summary: "SubagentHandback",
		createdAt,
		detail: { providerToolName: "SubagentHandback", input: { message } },
	});
}

// An ACP approval keeps the tool it asks about, launch input included.
function agentApproval(id: string, status: "pending" | "resolved"): ConversationActivity {
	return {
		...launch(id),
		activityKind: "approval",
		status,
		detail: {
			protocol: "acp",
			subjectKind: "reasoning",
			providerToolName: "Agent",
			input: { description: `Audit ${id}`, prompt: `Read-only. Audit ${id}.`, subagent_type: "Explore" },
			...(status === "resolved" ? { decision: "reject" } : {}),
		} as ConversationActivity["detail"],
	};
}

function message(id: string, sequence: number): ConversationItem {
	return {
		kind: "message",
		id,
		sequence,
		revision: 0,
		role: "assistant",
		origin: "provider",
		text: "Launching agents.",
		streaming: false,
		createdAt: at(0),
	};
}

describe("isSubagentLaunch", () => {
	it("recognizes Claude's Agent tool and its older Task name", () => {
		expect(isSubagentLaunch(launch("a"))).toBe(true);
		const task = launch("t");
		task.detail = { ...task.detail, providerToolName: "Task" };
		expect(isSubagentLaunch(task)).toBe(true);
	});

	it("does not treat an ordinary reasoning row or a child step as a launch", () => {
		expect(isSubagentLaunch({ ...launch("r"), detail: { text: "Thinking" } })).toBe(false);
		expect(isSubagentLaunch(step("s", "tool-a"))).toBe(false);
		expect(isSubagentLaunch(message("m", 1))).toBe(false);
	});

	it("does not treat an approval or a question for an Agent call as a launch", () => {
		const pending = agentApproval("p", "pending");
		const rejected = agentApproval("r", "resolved");
		expect(isSubagentLaunch(pending)).toBe(false);
		expect(isSubagentLaunch(rejected)).toBe(false);
		expect(isSubagentLaunch({ ...pending, activityKind: "user_input" })).toBe(false);
		// Neither leaves the turn, so the approval history still draws it.
		expect(partitionSubagentSteps([pending, rejected]).items).toEqual([pending, rejected]);
	});
});

// The shape the ACP driver records for OpenCode 2: ACP carries no tool name, so the
// driver names the launch `subagent`, and OpenCode calls the agent type `agent`.
describe("OpenCode 2 subagents", () => {
	const openCodeLaunch: ConversationActivity = {
		...launch("oc"),
		summary: "subagent",
		detail: {
			providerToolName: "subagent",
			background: true,
			subagentType: "explore",
			input: { agent: "explore", description: "Find tests", prompt: "Find the Go tests" },
			output: "The subagent is working in the background (sessionID: ses_child).",
		} as ConversationActivity["detail"],
	};

	it("groups the child's steps and hand-back under the launch", () => {
		const read = step("read", "tool-oc", { activityKind: "mcp_tool", summary: "read" });
		const report = handback("hb", "tool-oc", "Found 3 tests.");
		const { items, steps } = partitionSubagentSteps([openCodeLaunch, read, report]);

		expect(isSubagentLaunch(openCodeLaunch)).toBe(true);
		expect(items).toEqual([openCodeLaunch]);
		expect(readSubagent(openCodeLaunch, steps.get("oc") ?? [], false)).toMatchObject({
			title: "Find tests",
			agentType: "explore",
			prompt: "Find the Go tests",
			state: "done",
			report: "Found 3 tests.",
			steps: [read],
		});
	});

	const handbackWith = (id: string, status: ConversationActivity["status"], message: string, sequence: number) => ({
		...handback(id, "tool-oc", message),
		status,
		sequence,
	});
	const run = (id: string, status: ConversationActivity["status"], sequence: number) =>
		step(id, "tool-oc", { activityKind: "mcp_tool", summary: "SubagentRun", status, sequence, detail: { providerToolName: "SubagentRun" } });

	it("reads a failed or interrupted child as Failed or Stopped, not Done with the launch note", () => {
		const failed = readSubagent(openCodeLaunch, [handbackWith("hb", "failed", "rate limited", 3)], false);
		expect(failed).toMatchObject({ state: "failed", error: "rate limited", steps: [] });
		expect(failed.report).toBeUndefined();

		const stopped = readSubagent(openCodeLaunch, [handbackWith("hb", "cancelled", "", 3)], false);
		expect(stopped).toMatchObject({ state: "stopped", steps: [] });
		expect(stopped.report).toBeUndefined();
	});

	it("reads a child as working while its run is open, with no step running", () => {
		const thinking = readSubagent(openCodeLaunch, [run("run-1", "running", 2)], false);
		expect(thinking).toMatchObject({ state: "working", steps: [] });
		expect(readSubagent(openCodeLaunch, [run("run-1", "running", 2)], false, true).state).not.toBe("working");
	});

	it("takes the latest run's report, and reads a run after it as working", () => {
		const first = [run("run-1", "completed", 2), handbackWith("hb-1", "cancelled", "", 3)];
		const second = [...first, run("run-2", "running", 4), step("ls", "tool-oc", { sequence: 5 })];
		expect(readSubagent(openCodeLaunch, second, false)).toMatchObject({ state: "working" });

		const reported = [...first, run("run-2", "completed", 4), handbackWith("hb-2", "completed", "Found 3 tests.", 6)];
		const done = readSubagent(openCodeLaunch, reported, false);
		expect(done).toMatchObject({ state: "done", report: "Found 3 tests." });
		// An earlier run's report stays readable as a step, as a Codex follow-up's does.
		expect(done.steps.map((item) => item.id)).toEqual(["hb-1"]);
	});

	it("does not keep an earlier report once a later run ended without one", () => {
		const lost = [run("run-1", "completed", 2), handbackWith("hb-1", "completed", "Found 3 tests.", 3), run("run-2", "failed", 4)];
		expect(readSubagent(openCodeLaunch, lost, false).state).toBe("unknown");
	});
});

describe("partitionSubagentSteps", () => {
	it("moves each child's steps under its launch and keeps everything else in order", () => {
		const a = launch("a", { sequence: 2 });
		const b = launch("b", { sequence: 3 });
		const items: ConversationItem[] = [
			message("before", 1),
			a,
			b,
			step("a1", "tool-a", { sequence: 4 }),
			message("between", 5),
			step("b1", "tool-b", { sequence: 6 }),
			step("a2", "tool-a", { sequence: 7 }),
		];

		const { items: flow, steps } = partitionSubagentSteps(items);

		expect(flow.map((item) => item.id)).toEqual(["before", "a", "b", "between"]);
		expect(steps.get("a")?.map((item) => item.id)).toEqual(["a1", "a2"]);
		expect(steps.get("b")?.map((item) => item.id)).toEqual(["b1"]);
	});

	it("keeps a step whose launch is not in the list where it was", () => {
		const orphan = step("o", "tool-elsewhere");
		const { items, steps } = partitionSubagentSteps([message("m", 1), orphan]);
		expect(items).toEqual([message("m", 1), orphan]);
		expect(steps.size).toBe(0);
	});

	it("keeps a grandchild with the outermost launch instead of stranding it", () => {
		const outer = launch("outer");
		const inner = { ...launch("inner"), detail: { ...launch("inner").detail, parentProviderItemId: "tool-outer" } };
		const grandchild = step("g", "tool-inner");
		const { items, steps } = partitionSubagentSteps([outer, inner, grandchild]);
		expect(items.map((item) => item.id)).toEqual(["outer"]);
		expect(steps.get("outer")?.map((item) => item.id)).toEqual(["inner", "g"]);
	});

	it("survives a malformed parent cycle", () => {
		const a = launch("a");
		const x = step("x", "tool-y");
		const y = step("y", "tool-x");
		const { items } = partitionSubagentSteps([a, x, y]);
		expect(items.map((item) => item.id)).toEqual(["a", "x", "y"]);
	});
});

describe("readSubagent", () => {
	it("reads the title, type and prompt the parent gave the child", () => {
		const agent = readSubagent(launch("a"), [], true);
		expect(agent).toMatchObject({
			title: "Audit a",
			agentType: "Explore",
			prompt: "Read-only. Audit a.",
		});
	});

	it("keeps a background child working while the turn waits on it", () => {
		expect(readSubagent(launch("a"), [step("a1", "tool-a")], true).state).toBe("working");
	});

	it("never presents the provider's launch note as a report", () => {
		const agent = readSubagent(launch("a"), [], true);
		expect(agent.report).toBeUndefined();
		expect(JSON.stringify(agent)).not.toMatch(/report":"Async agent/);
	});

	it("is done once the child hands its report back", () => {
		const agent = readSubagent(
			launch("a"),
			[step("a1", "tool-a"), handback("h", "tool-a", "No placeholder text found.")],
			true,
		);
		expect(agent.state).toBe("done");
		expect(agent.report).toBe("No placeholder text found.");
		expect(agent.steps.map((item) => item.id)).toEqual(["a1"]);
		expect(agent.endedAt! - agent.startedAt).toBe(9_000);
	});

	it("keeps working when only a grandchild filed under it has handed back", () => {
		const inner = step("h", "tool-a", {
			activityKind: "mcp_tool",
			summary: "SubagentHandback",
			status: "completed",
			detail: { providerToolName: "SubagentHandback", nestedChild: true, input: { message: "Inner done." } },
		});
		const agent = readSubagent({ ...launch("a"), detail: { ...launch("a").detail, background: true } }, [step("a1", "tool-a"), inner], true);
		expect(agent.state).toBe("working");
		expect(agent.report).toBeUndefined();
		expect(agent.steps.map((item) => item.id)).toEqual(["a1", "h"]);
	});

	it("is working while any step still runs, even after the launch call returned", () => {
		const agent = readSubagent(launch("a"), [step("a1", "tool-a", { status: "running" })], false);
		expect(agent.state).toBe("working");
		expect(agent.endedAt).toBeUndefined();
	});

	it("settles as unknown, not working, once the controller has stopped", () => {
		// A background child with a step left running, after the controller died mid-step.
		const background = readSubagent(launch("a"), [step("a1", "tool-a", { status: "running" })], false, true);
		expect(background.state).toBe("unknown");
		expect(background.endedAt).toBeDefined();
		expect(readSubagent(launch("b", { status: "running" }), [], false, true).state).toBe("unknown");
	});

	it("reports a failed launch with the provider's reason, not its trailing noise", () => {
		const failed = launch("a", {
			status: "failed",
			output: "Concurrent subagent limit reached. You can run 20 subagents at once.\n\nThis is a Next.js storefront…",
		});
		const agent = readSubagent(failed, [], true);
		expect(agent.state).toBe("failed");
		expect(agent.error).toBe("Concurrent subagent limit reached. You can run 20 subagents at once.");
	});

	it("reads the reason out of the code fence Claude wraps a launch error in", () => {
		const failed = launch("a", { status: "failed" });
		// ACP's own block shape, which the renderer's detail type does not declare.
		failed.detail = {
			...failed.detail,
			content: [{
				type: "content",
				content: { type: "text", text: "```\nConcurrent subagent limit reached. Do not retry.\n```" },
			}],
		} as ConversationActivity["detail"];
		expect(readSubagent(failed, [], true).error).toBe("Concurrent subagent limit reached. Do not retry.");
	});

	it("treats a foreground launch that completed as done, with its result as the report", () => {
		const sync = launch("a", { output: "Found three routes." });
		expect(readSubagent(sync, [], false)).toMatchObject({ state: "done", report: "Found three routes." });
	});

	it("does not repeat a pointer to a hand-back as the report", () => {
		const sync = launch("a", {
			output: JSON.stringify([{ text: "  This agent's report was delivered to you as a message. Read it there.", type: "text" }]),
		});
		expect(readSubagent(sync, [], false)).toMatchObject({ state: "done", report: undefined });
	});

	it("says unknown, not done, when a background child never reported back", () => {
		expect(readSubagent(launch("a"), [step("a1", "tool-a")], false).state).toBe("unknown");
	});

	it("marks a cancelled launch as stopped", () => {
		expect(readSubagent(launch("a", { status: "cancelled" }), [], true).state).toBe("stopped");
	});

	// Hermes's driver files a delegated child's work itself: its launch completes at once
	// with the dispatch, and says it is background in the detail. A SubagentRun row
	// runs under the launch from the dispatch to the child's end.
	function hermesLaunch(id: string, options: { sequence?: number } = {}): ConversationActivity {
		const base = launch(id, {
			sequence: options.sequence,
			output: JSON.stringify([{ text: '{"status": "dispatched", "subagent_ids": ["sa-0-a"]}', type: "text" }]),
		});
		return { ...base, activityKind: "mcp_tool", detail: { ...base.detail, providerToolName: "Task", nestedAgent: undefined, background: true } };
	}
	const hermesRun = (id: string, parent: string, status: ConversationActivity["status"], sequence: number) =>
		step(id, parent, { activityKind: "mcp_tool", summary: "SubagentRun", status, sequence, detail: { providerToolName: "SubagentRun" } });

	it("keeps a dispatched child working from dispatch to its end, also between its steps", () => {
		const between = readSubagent(hermesLaunch("a"), [hermesRun("run-a", "tool-a", "running", 2), step("a1", "tool-a", { sequence: 3 })], false);
		expect(between).toMatchObject({ state: "working", steps: [step("a1", "tool-a", { sequence: 3 })] });
		expect(between.report).toBeUndefined();
		const agent = readSubagent(
			hermesLaunch("a"),
			[hermesRun("run-a", "tool-a", "completed", 2), step("a1", "tool-a", { sequence: 3 }), handback("h", "tool-a", "Only README.md.")],
			false,
		);
		expect(agent).toMatchObject({ state: "done", report: "Only README.md." });
	});

	it("reads a failed or stopped hand-back as how the child ended", () => {
		const failed = readSubagent(
			hermesLaunch("a"),
			[hermesRun("run-a", "tool-a", "failed", 2), step("a1", "tool-a"), { ...handback("h", "tool-a", "Rate limited."), status: "failed" }],
			false,
		);
		expect(failed).toMatchObject({ state: "failed", error: "Rate limited." });
		expect(failed.endedAt! - failed.startedAt).toBe(9_000);
		const stopped = readSubagent(hermesLaunch("a"), [{ ...handback("h", "tool-a", "Stopped by the parent."), status: "cancelled" }], false);
		expect(stopped.state).toBe("stopped");
	});

	it("never presents the dispatch as a report, and says unknown once a run ends with none", () => {
		const lost = readSubagent(hermesLaunch("a"), [hermesRun("run-a", "tool-a", "completed", 2), step("a1", "tool-a", { sequence: 3 })], false);
		expect(lost.state).toBe("unknown");
		expect(lost.report).toBeUndefined();
	});

	it("shows each child of a multi-task delegation as its own subagent, done as each ends", () => {
		// The delegation itself is an ordinary tool call; each child gets a launch of its own.
		const delegation = step("delegate", "", { activityKind: "mcp_tool", summary: "delegate_task: 2 tasks", sequence: 1, detail: {} });
		const a = hermesLaunch("a", { sequence: 2 });
		const b = hermesLaunch("b", { sequence: 3 });
		const items: ConversationItem[] = [
			delegation,
			a,
			b,
			hermesRun("run-a", "tool-a", "completed", 4),
			hermesRun("run-b", "tool-b", "running", 5),
			step("a1", "tool-a", { sequence: 6 }),
			step("b1", "tool-b", { sequence: 7 }),
			{ ...handback("ha", "tool-a", "A is done."), sequence: 8 },
		];
		const { items: kept, steps } = partitionSubagentSteps(items);
		expect(kept).toEqual([delegation, a, b]);
		const first = readSubagent(a, steps.get("a") ?? [], false);
		expect(first).toMatchObject({ state: "done", report: "A is done." });
		expect(first.steps.map((item) => item.id)).toEqual(["a1"]);
		const second = readSubagent(b, steps.get("b") ?? [], false);
		expect(second).toMatchObject({ state: "working" });
		expect(second.steps.map((item) => item.id)).toEqual(["b1"]);
		expect(second.report).toBeUndefined();

		const later = readSubagent(b, [...(steps.get("b") ?? []), { ...handback("hb", "tool-b", "B is done.", at(20)), sequence: 9 }].map((item) =>
			item.id === "run-b" ? { ...item, status: "completed" as const } : item,
		), false);
		expect(later).toMatchObject({ state: "done", report: "B is done." });
	});

	// Copilot's driver files a background child's work itself: its launch completes at
	// once with a note to the model, and says it is background in the detail.
	function copilotLaunch(id: string): ConversationActivity {
		const base = launch(id, {
			output: JSON.stringify([{ text: "Agent started in background with agent_id: a1. You'll be notified when it completes.", type: "text" }]),
		});
		return { ...base, activityKind: "mcp_tool", detail: { ...base.detail, providerToolName: "Task", nestedAgent: undefined, background: true } };
	}

	it("keeps a Copilot background launch working until its child reports, and done after", () => {
		expect(readSubagent(copilotLaunch("a"), [], true).state).toBe("working");
		const agent = readSubagent(copilotLaunch("a"), [step("a1", "tool-a"), handback("h", "tool-a", "Only README.md.")], false);
		expect(agent.state).toBe("done");
		expect(agent.report).toBe("Only README.md.");
	});

	it("never presents a background launch's note as its report", () => {
		const agent = readSubagent(copilotLaunch("a"), [step("a1", "tool-a")], false);
		expect(agent.state).toBe("unknown");
		expect(agent.report).toBeUndefined();
	});

	it("never presents the note as a report on a Copilot launch stored without the background mark", () => {
		const stored = copilotLaunch("a");
		const agent = readSubagent({ ...stored, detail: { ...stored.detail, background: undefined } }, [step("a1", "tool-a")], false);
		expect(agent.state).toBe("unknown");
		expect(agent.report).toBeUndefined();
	});

	// Grok's driver files the child's work itself: its background launch completes at
	// once, with a plain note, and says it is background in the detail.
	function grokLaunch(id: string): ConversationActivity {
		const base = launch(id, {
			output: JSON.stringify([{ text: "Subagent started in background.\nsubagent_id: s1", type: "text" }]),
		});
		return {
			...base,
			activityKind: "mcp_tool",
			detail: { ...base.detail, providerToolName: "Task", nestedAgent: undefined, background: true },
		};
	}

	it("keeps a background launch working until its child reports, and done after", () => {
		expect(readSubagent(grokLaunch("a"), [], true).state).toBe("working");
		const agent = readSubagent(grokLaunch("a"), [step("a1", "tool-a"), handback("h", "tool-a", "Only README.md.")], false);
		expect(agent.state).toBe("done");
		expect(agent.report).toBe("Only README.md.");
	});

	it("says unknown, not done, when a background launch's child never reported and no run is open", () => {
		const agent = readSubagent(grokLaunch("a"), [step("a1", "tool-a")], false);
		expect(agent.state).toBe("unknown");
		expect(agent.report).toBeUndefined();
	});

	const run = (id: string, status: ConversationActivity["status"], createdAt: string) =>
		step(id, "tool-a", { activityKind: "mcp_tool", summary: "SubagentRun", status, createdAt, detail: { providerToolName: "SubagentRun" } });

	it("keeps a background child working between its tool calls while its run is open", () => {
		const thinking = readSubagent(grokLaunch("a"), [run("r1", "running", at(1)), step("a1", "tool-a")], false);
		expect(thinking).toMatchObject({ state: "working" });
		expect(thinking.endedAt).toBeUndefined();
		expect(thinking.steps.map((item) => item.id)).toEqual(["a1"]);
		// A stopped controller leaves nothing working on the child.
		expect(readSubagent(grokLaunch("a"), [run("r1", "running", at(1))], false, true).state).toBe("unknown");
	});

	it("is done once its run ended with a report", () => {
		const agent = readSubagent(
			grokLaunch("a"),
			[run("r1", "completed", at(1)), step("a1", "tool-a"), handback("h", "tool-a", "Only README.md.")],
			false,
		);
		expect(agent).toMatchObject({ state: "done", report: "Only README.md." });
		expect(agent.steps.map((item) => item.id)).toEqual(["a1"]);
	});

	it("reads a run after the latest report as working, and as unknown once it ended without one", () => {
		const first = [run("r1", "completed", at(1)), handback("h1", "tool-a", "Only README.md.", at(5))];
		expect(readSubagent(grokLaunch("a"), [...first, run("r2", "running", at(7))], false).state).toBe("working");
		const lost = readSubagent(grokLaunch("a"), [...first, run("r2", "failed", at(7))], false);
		expect(lost.state).toBe("unknown");
		expect(lost.report).toBeUndefined();
		// Its time runs at least to the start of the run that never reported.
		expect(lost.endedAt! - lost.startedAt).toBe(7_000);
	});

	it("stays done while a grandchild it started keeps working after its report", () => {
		const nested = { nestedChild: true };
		const reported = [run("r1", "completed", at(1)), handback("h1", "tool-a", "Only README.md.", at(5))];
		const grandchild = [
			step("g1", "tool-a", { status: "running", createdAt: at(6), detail: nested }),
			step("g2", "tool-a", { activityKind: "mcp_tool", summary: "Subagent response", createdAt: at(7), detail: { ...nested, nestedAgent: true, progress: "Looking." } }),
			step("g3", "tool-a", { activityKind: "mcp_tool", summary: "SubagentHandback", createdAt: at(8), detail: { ...nested, providerToolName: "SubagentHandback", input: { message: "Inner done." } } }),
		];
		for (const live of [false, true]) {
			const agent = readSubagent(grokLaunch("a"), [...reported, ...grandchild], live);
			expect(agent).toMatchObject({ state: "done", report: "Only README.md." });
			expect(agent.steps.map((item) => item.id)).toEqual(["g1", "g2", "g3"]);
		}
	});

	it("reads a failed or cancelled hand-back as failed or stopped", () => {
		const failed = { ...handback("h", "tool-a", "The subagent failed.\n\nDetails."), status: "failed" as const };
		const agent = readSubagent(grokLaunch("a"), [failed], false);
		expect(agent.state).toBe("failed");
		expect(agent.error).toBe("The subagent failed.");
		const cancelled = { ...handback("h", "tool-a", "The subagent cancelled."), status: "cancelled" as const };
		expect(readSubagent(grokLaunch("a"), [cancelled], false).state).toBe("stopped");
	});

	it("takes only its own hand-back when a child started a child of its own", () => {
		const outer = launch("outer");
		const inner = { ...launch("inner"), detail: { ...launch("inner").detail, parentProviderItemId: "tool-outer" } };
		const innerReport = handback("hi", "tool-inner", "Inner report.", at(5));
		const outerReport = handback("ho", "tool-outer", "Outer report.", at(9));
		const readOuter = (items: ConversationItem[]) =>
			readSubagent(outer, partitionSubagentSteps(items).steps.get("outer") ?? [], true);

		// The inner child finishing says nothing about the outer one.
		const midway = readOuter([outer, inner, innerReport]);
		expect(midway.state).toBe("working");
		expect(midway.report).toBeUndefined();

		const finished = readOuter([outer, inner, innerReport, outerReport]);
		expect(finished).toMatchObject({ state: "done", report: "Outer report." });
		// The inner hand-back stays readable among the outer child's steps.
		expect(finished.steps.map((item) => item.id)).toEqual(["inner", "hi"]);
	});
});

// The shape the Codex driver records: a spawnAgent call that settles as soon as the
// child starts, so only the hand-back the driver writes at the child's turn end says
// it finished.
function codexLaunch(id: string, status: ConversationActivity["status"] = "completed"): ConversationActivity {
	return {
		kind: "activity",
		id,
		providerItemId: `call-${id}`,
		sequence: 1,
		revision: 0,
		activityKind: "mcp_tool",
		status,
		summary: "Check the build",
		detail: {
			providerToolName: "spawnAgent",
			background: true,
			input: { prompt: "Check the build\nThen report back." },
		} as ConversationActivity["detail"],
		createdAt: at(0),
	};
}

describe("Codex subagents", () => {
	it("recognizes a spawnAgent call as a launch", () => {
		expect(isSubagentLaunch(codexLaunch("c"))).toBe(true);
	});

	it("reads the task line as the title and the whole task as the prompt", () => {
		expect(readSubagent(codexLaunch("c"), [], true)).toMatchObject({
			title: "Check the build",
			prompt: "Check the build\nThen report back.",
		});
	});

	it("keeps a child working after its launch settled, and never calls it done without a report", () => {
		expect(readSubagent(codexLaunch("c"), [], true).state).toBe("working");
		const settled = readSubagent(codexLaunch("c"), [], false);
		expect(settled.state).toBe("unknown");
		expect(settled.report).toBeUndefined();
	});

	it("is done with the child's last message once it hands back", () => {
		const agent = readSubagent(codexLaunch("c"), [step("c1", "call-c"), handback("h", "call-c", "Build passes.")], false);
		expect(agent).toMatchObject({ state: "done", report: "Build passes." });
		expect(agent.steps.map((item) => item.id)).toEqual(["c1"]);
	});

	it("reads the latest hand-back when the child took another turn", () => {
		const first = handback("h1", "call-c", "Build passes.", at(5));
		const failed = { ...handback("h2", "call-c", "tests timed out", at(9)), status: "failed" as const };
		const agent = readSubagent(codexLaunch("c"), [first, step("c2", "call-c", { createdAt: at(7) }), failed], false);
		expect(agent).toMatchObject({ state: "failed", error: "tests timed out" });
		expect(agent.steps.map((item) => item.id)).toEqual(["h1", "c2"]);
	});

	it("is working again once the child starts another turn after reporting", () => {
		const agent = readSubagent(
			codexLaunch("c"),
			[handback("h1", "call-c", "Build passes.", at(5)), step("c2", "call-c", { status: "running", createdAt: at(7) })],
			false,
		);
		expect(agent.state).toBe("working");
		expect(agent.report).toBeUndefined();
	});

	it("is working again while the turn after its latest report runs", () => {
		const agent = readSubagent(
			codexLaunch("c"),
			[handback("h1", "call-c", "Build passes.", at(5)), step("c2", "call-c", { createdAt: at(7) })],
			true,
		);
		expect(agent.state).toBe("working");
	});

	it("is working again while its own step after the report still runs", () => {
		const agent = readSubagent(
			codexLaunch("c"),
			[handback("h1", "call-c", "Build passes.", at(5)), step("c2", "call-c", { status: "running", createdAt: at(7) })],
			false,
		);
		expect(agent.state).toBe("working");
	});

	it("is unknown, not done, when the turn after its report ended with no report", () => {
		const agent = readSubagent(
			codexLaunch("c"),
			[handback("h1", "call-c", "Build passes.", at(5)), step("c2", "call-c", { createdAt: at(7) })],
			false,
		);
		expect(agent.state).toBe("unknown");
		expect(agent.report).toBeUndefined();
	});

	it("stays done while only a nested child keeps working after the report", () => {
		const agent = readSubagent(
			codexLaunch("c"),
			[handback("h1", "call-c", "Build passes.", at(5)), step("n1", "call-inner", { status: "running", createdAt: at(7) })],
			false,
		);
		expect(agent).toMatchObject({ state: "done", report: "Build passes." });
	});

	it("reports a child whose turn failed or was stopped", () => {
		const failed = { ...handback("h", "call-c", "context window exceeded"), status: "failed" as const };
		expect(readSubagent(codexLaunch("c"), [failed], true)).toMatchObject({ state: "failed", error: "context window exceeded" });
		const stopped = { ...handback("h", "call-c", ""), status: "cancelled" as const };
		expect(readSubagent(codexLaunch("c"), [stopped], true).state).toBe("stopped");
	});
});

describe("stepSections", () => {
	const said = (id: string, text: string) =>
		step(id, "tool-a", { activityKind: "mcp_tool", summary: "Subagent response", detail: { nestedAgent: true, progress: text } });
	const shape = (sections: ReturnType<typeof stepSections>) =>
		sections.map((section) => ("steps" in section ? section.steps.map((item) => item.id) : section.text));

	it("breaks the child's tool calls into runs at what it wrote", () => {
		const sections = stepSections([step("c1", "tool-a"), step("c2", "tool-a"), said("m1", "Found the FAQ."), step("c3", "tool-a")]);
		expect(shape(sections)).toEqual([["c1", "c2"], "Found the FAQ.", ["c3"]]);
	});

	it("does not split a run on a message with nothing in it", () => {
		expect(shape(stepSections([step("c1", "tool-a"), said("m1", "  "), step("c2", "tool-a")]))).toEqual([["c1", "c2"]]);
	});

	it("keeps the indentation that makes a line a code block", () => {
		expect(shape(stepSections([said("m1", "    print(42)")]))).toEqual(["    print(42)"]);
	});
});

describe("latestSubagentLine", () => {
	it("says the child is starting before it has done anything", () => {
		expect(latestSubagentLine([])).toEqual({ kind: "starting" });
	});

	it("shows the latest command without the worktree cd prefix", () => {
		const running = step("a1", "tool-a", {
			status: "running",
			summary: "cd /Users/me/repo; grep -rn shipping src/app",
			detail: { command: "cd /Users/me/repo; grep -rn shipping src/app" },
		});
		expect(latestSubagentLine([running])).toEqual({
			kind: "command",
			running: true,
			command: "grep -rn shipping src/app",
		});
		const chained = step("a2", "tool-a", { detail: { command: "cd '/a b/c' && ls" } });
		expect(latestSubagentLine([chained])).toMatchObject({ command: "ls", running: false });
	});

	it("shows the last thing the child said", () => {
		const said = step("a1", "tool-a", {
			activityKind: "mcp_tool",
			summary: "Subagent response",
			detail: { nestedAgent: true, progress: "Looking at the pages.\nWishlist has no auth check." },
		});
		expect(latestSubagentLine([said])).toEqual({ kind: "said", text: "Wishlist has no auth check." });
	});

	it("names the file of an edit", () => {
		const edit = step("a1", "tool-a", {
			activityKind: "file_change",
			detail: { files: [{ path: "src/app/cart/page.tsx", additions: 1, deletions: 0 }] },
		});
		expect(latestSubagentLine([edit])).toEqual({ kind: "edit", running: false, path: "page.tsx" });
	});

	it("preserves remaining-count suffixes and live tense on failed subagent steps", () => {
		const grep = step("a1", "tool-a", {
			activityKind: "mcp_tool",
			status: "completed",
			summary: "Grep",
			detail: { providerToolName: "Grep", toolKind: "search", input: { pattern: "ActivityRow|McpToolActivityRow|GenericActivityRow|AutoReviewRow" } },
		});
		expect(latestSubagentLine([grep])).toEqual({ kind: "tool", running: false, name: "Searched for ActivityRow +3" });

		const failedEdit = step("a2", "tool-a", {
			activityKind: "mcp_tool",
			status: "failed",
			summary: "Edit README.md",
			detail: { providerToolName: "Edit", toolKind: "edit", input: { file_path: "README.md" } },
		});
		expect(latestSubagentLine([failedEdit])).toEqual({ kind: "tool", running: false, name: "Editing README.md" });
	});
});

// The shape the ACP driver records for Qwen's default background agent: the launch
// completes at once, Qwen sends none of the child's steps, and the driver files the
// child's run from the launch to Qwen's end notice.
describe("Qwen subagents", () => {
	const qwenLaunch: ConversationActivity = {
		...launch("qw"),
		detail: {
			providerToolName: "Task",
			background: true,
			subagentType: "general-purpose",
			input: { description: "List the files", prompt: "List the files.", subagent_type: "general-purpose" },
			output: "Background agent launched successfully",
		} as ConversationActivity["detail"],
	};
	const run = (status: ConversationActivity["status"], sequence: number) =>
		step("run", "tool-qw", { activityKind: "mcp_tool", summary: "SubagentRun", status, sequence, detail: { providerToolName: "SubagentRun" } });

	it("reads a background child as working after the parent's turn, until Qwen says it ended", () => {
		expect(readSubagent(qwenLaunch, [run("running", 2)], false)).toMatchObject({ state: "working", steps: [] });
		const report = { ...handback("hb", "tool-qw", "README.md"), sequence: 3 };
		expect(readSubagent(qwenLaunch, [run("completed", 2), report], false)).toMatchObject({ state: "done", report: "README.md", steps: [] });
	});

	it("reads a child whose run a new controller failed as unknown, not working", () => {
		expect(readSubagent(qwenLaunch, [run("failed", 2)], false).state).toBe("unknown");
	});
});

// The shape the ACP driver records for Antigravity: agy's invoke_subagent tool call,
// with the child's own session filed under it (backend agyacp/subagents.go).
describe("Antigravity subagents", () => {
	const agyLaunch: ConversationActivity = {
		...launch("agy"),
		activityKind: "mcp_tool",
		summary: "Run invoke_subagent",
		detail: {
			providerToolName: "invoke_subagent",
			background: true,
			subagentType: "research",
			input: { description: "Codebase Researcher", prompt: "Read a.txt and report its exact contents." },
			output: "",
		} as ConversationActivity["detail"],
	};

	it("groups the child's steps, messages and hand-back under the launch", () => {
		const read = step("read", "tool-agy", { activityKind: "mcp_tool", summary: "File a.txt" });
		const said = step("said", "tool-agy", {
			activityKind: "mcp_tool",
			summary: "Subagent response",
			detail: { nestedAgent: true, text: "Reading it now." },
		});
		const report = handback("hb", "tool-agy", "alpha");
		const { items, steps } = partitionSubagentSteps([agyLaunch, read, said, report]);

		expect(isSubagentLaunch(agyLaunch)).toBe(true);
		expect(items).toEqual([agyLaunch]);
		expect(readSubagent(agyLaunch, steps.get("agy") ?? [], false)).toMatchObject({
			title: "Codebase Researcher",
			agentType: "research",
			prompt: "Read a.txt and report its exact contents.",
			state: "done",
			report: "alpha",
			steps: [read, said],
		});
	});

	// The launch settles as soon as the child starts, so it says nothing of the child.
	it("keeps a child working until its hand-back", () => {
		const read = step("read", "tool-agy", { activityKind: "mcp_tool", summary: "File a.txt" });
		expect(readSubagent(agyLaunch, [read], true).state).toBe("working");
		expect(readSubagent(agyLaunch, [read], false).state).toBe("unknown");
	});

	const run = (id: string, status: ConversationActivity["status"], sequence: number) =>
		step(id, "tool-agy", { activityKind: "mcp_tool", summary: "SubagentRun", status, sequence, detail: { providerToolName: "SubagentRun" } });
	const report = (id: string, message: string, sequence: number) => ({ ...handback(id, "tool-agy", message), sequence });

	it("reads a child as working while its run is open, with no step running", () => {
		const read = step("read", "tool-agy", { activityKind: "mcp_tool", summary: "File a.txt", sequence: 3 });
		expect(readSubagent(agyLaunch, [run("run-1", "running", 2), read], false)).toMatchObject({ state: "working", steps: [read] });
		expect(readSubagent(agyLaunch, [run("run-1", "running", 2), read], false, true).state).not.toBe("working");
	});

	// agy exited mid-step: a new controller fails the child's turn-less rows.
	it("reads a child whose run failed with no report as unknown, not working", () => {
		const read = step("read", "tool-agy", { activityKind: "mcp_tool", summary: "File a.txt", status: "failed", sequence: 3 });
		expect(readSubagent(agyLaunch, [run("run-1", "failed", 2), read], false).state).toBe("unknown");
	});

	it("takes the second report, and reads the run between the reports as working", () => {
		const first = [run("run-1", "completed", 2), report("hb-1", "alpha", 3)];
		const working = [...first, run("run-2", "running", 4), step("ls", "tool-agy", { sequence: 5 })];
		expect(readSubagent(agyLaunch, working, false).state).toBe("working");

		const second = [...first, run("run-2", "completed", 4), step("ls", "tool-agy", { sequence: 5 }), report("hb-2", "beta", 6)];
		const agent = readSubagent(agyLaunch, second, false);
		expect(agent).toMatchObject({ state: "done", report: "beta" });
		expect(agent.steps.map((item) => item.id)).toEqual(["hb-1", "ls"]);
	});

	// agy 1.5.26 closes each child with one more message after its report (#10735).
	it("keeps the report when the child says it is done after handing it back", () => {
		const said = (id: string, sequence: number, status: ConversationActivity["status"] = "completed") =>
			step(id, "tool-agy", { activityKind: "mcp_tool", summary: "Subagent response", status, sequence, detail: { nestedAgent: true, text: "Done; reported back to the parent agent." } });
		const reported = [run("run-1", "completed", 2), report("hb", "alpha", 3)];

		for (const live of [true, false]) {
			const agent = readSubagent(agyLaunch, [...reported, said("bye", 4)], live);
			expect(agent).toMatchObject({ state: "done", report: "alpha" });
			expect(agent.steps.map((item) => item.id)).toEqual(["bye"]);
		}
		// With no run before the report either: the child reported without a tool call.
		expect(readSubagent(agyLaunch, [report("hb", "alpha", 3), said("bye", 4)], false)).toMatchObject({ state: "done", report: "alpha" });
		// A message still being written, or a tool call, is the child at work again.
		expect(readSubagent(agyLaunch, [...reported, said("more", 4, "running")], false).state).toBe("working");
		expect(readSubagent(agyLaunch, [...reported, said("bye", 4), step("ls", "tool-agy", { sequence: 5 })], false).state).toBe("unknown");
		// Other children can start a run with a message alone, so theirs still resumes.
		const other = { ...agyLaunch, detail: { ...agyLaunch.detail, providerToolName: "subagent" } };
		expect(readSubagent(other, [...reported, said("next", 4)], true).state).toBe("working");
	});
});

// The shape AO's DeepSeek Harness driver records: an ordinary tool call that
// completes as soon as the child starts, marked background, with the child's
// steps and report read from DeepSeek's session store.
function deepseekLaunch(id: string, tool: "subagent" | "subagent_fork" = "subagent", agentType?: string): ConversationActivity {
	return {
		kind: "activity",
		id,
		providerItemId: `tool-${id}`,
		sequence: 1,
		revision: 1,
		activityKind: "mcp_tool",
		status: "completed",
		summary: tool,
		detail: {
			providerToolName: tool,
			background: true,
			input: { description: "Audit the cart", prompt: "Read-only. Audit the cart." },
			content: [{ type: "text", text: "started subagent agent-1" }],
			...(agentType ? { subagentType: agentType } : {}),
		} as ConversationActivity["detail"],
		createdAt: at(0),
	};
}

describe("DeepSeek Harness subagents", () => {
	it("recognizes both launch tools, with a fork's type", () => {
		expect(isSubagentLaunch(deepseekLaunch("a"))).toBe(true);
		const fork = readSubagent(deepseekLaunch("b", "subagent_fork", "fork"), [], true);
		expect(isSubagentLaunch(fork.launch)).toBe(true);
		expect(fork).toMatchObject({ title: "Audit the cart", agentType: "fork", prompt: "Read-only. Audit the cart." });
	});

	it("is working while the turn holding it runs, not done with its start note", () => {
		const subagent = readSubagent(deepseekLaunch("a"), [], true);
		expect(subagent.state).toBe("working");
		expect(subagent.report).toBeUndefined();
	});

	it("reports what its hand-back says", () => {
		const subagent = readSubagent(
			deepseekLaunch("a"),
			[step("s1", "tool-a", { activityKind: "mcp_tool", summary: "bash" }), handback("h1", "tool-a", "The cart is fine.")],
			false,
		);
		expect(subagent).toMatchObject({ state: "done", report: "The cart is fine." });
		expect(subagent.steps.map((s) => s.id)).toEqual(["s1"]);
	});

	it("reports its latest run once a follow-up gives it more work", () => {
		const subagent = readSubagent(
			deepseekLaunch("a"),
			[handback("h1", "tool-a", "First pass.", at(5)), step("s2", "tool-a", { createdAt: at(6) }), handback("h2", "tool-a", "Second pass.", at(9))],
			false,
		);
		expect(subagent).toMatchObject({ state: "done", report: "Second pass." });
		expect(subagent.steps.map((s) => s.id)).toEqual(["h1", "s2"]);
	});

	it("is working on a follow-up run, not done with the earlier report", () => {
		const subagent = readSubagent(
			deepseekLaunch("a"),
			[handback("h1", "tool-a", "First pass.", at(5)), step("s2", "tool-a", { status: "running", createdAt: at(6) })],
			false,
		);
		expect(subagent.state).toBe("working");
	});

	it("reads a failed run as failed with its reason, and a cancelled one as stopped", () => {
		const failedEnd = { ...handback("h1", "tool-a", "rate limited\n\nBackground subagent agent-1 failed before it finished."), status: "failed" as const };
		expect(readSubagent(deepseekLaunch("a"), [failedEnd], true)).toMatchObject({
			state: "failed",
			error: "rate limited",
		});
		const stoppedEnd = { ...handback("h1", "tool-a", "Background subagent agent-1 was stopped."), status: "cancelled" as const };
		expect(readSubagent(deepseekLaunch("a"), [stoppedEnd], true).state).toBe("stopped");
	});

	it("has no report, rather than its start note, once the turn ends without one", () => {
		const subagent = readSubagent(deepseekLaunch("a"), [], false);
		expect(subagent.state).toBe("unknown");
		expect(subagent.report).toBeUndefined();
	});
});

// The shape AO's Cursor driver records: a Task call that completes when its
// child does, with the child's steps and its last message, as a hand-back,
// streamed over ACP.
function cursorLaunch(status: ConversationActivity["status"]): ConversationActivity {
	return {
		kind: "activity",
		id: "c",
		providerItemId: "tool-c",
		sequence: 1,
		revision: 1,
		activityKind: "mcp_tool",
		status,
		summary: "Task: Read notes",
		detail: {
			providerToolName: "Task",
			input: { description: "Read notes", prompt: "Read notes.txt." },
			subagentType: "explore",
		} as ConversationActivity["detail"],
		createdAt: at(0),
	};
}

describe("Cursor subagents", () => {
	it("is working while its Task runs, typed by its subagent type", () => {
		const subagent = readSubagent(cursorLaunch("running"), [], true);
		expect(subagent).toMatchObject({ state: "working", title: "Read notes", agentType: "explore" });
	});

	it("reports the child's last message once its Task completes", () => {
		const subagent = readSubagent(cursorLaunch("completed"), [handback("h1", "tool-c", "The second line says kiwi.")], false);
		expect(subagent).toMatchObject({ state: "done", report: "The second line says kiwi." });
	});
});

describe("withSpawnedSessions", () => {
	function spawned(child: string, harness = "codex"): ConversationActivity {
		return {
			kind: "activity",
			id: `act-${child}`,
			turnId: "t1",
			providerItemId: `ao-action:session.spawned:${child}`,
			sequence: 5,
			revision: 0,
			activityKind: "ao_action",
			status: "completed",
			summary: "Spawned an agent",
			detail: { action: "session.spawned", subagent: true, targetSessionId: child, displayName: `${child}-helper`, harness },
			createdAt: at(0),
		};
	}
	const session = (fields: object) =>
		new Map([["c2", { id: "c2", status: "idle", displayStatus: "Idle", isTerminated: false, activity: { state: "idle", lastActivityAt: at(20) }, ...fields } as SubagentSession]]);
	const active = session({ activity: { state: "active" } });
	const read = (items: ConversationItem[]) => {
		const launchItem = items.find(isSubagentLaunch)!;
		const { steps } = partitionSubagentSteps(items);
		return readSubagent(launchItem, steps.get(launchItem.id) ?? [], false);
	};

	it("reads a session this chat started as a subagent that works until it reports", () => {
		const items = withSpawnedSessions([message("m1", 1), spawned("c2")], new Map(), active);
		expect(read(items)).toMatchObject({ title: "c2-helper", agentType: "Codex", harness: "codex", state: "working" });
		expect(partitionSubagentSteps(items).items.map((item) => item.id)).toEqual(["m1", "act-c2"]);
	});

	it("takes the child's latest report to this chat as its hand-back", () => {
		const reports = new Map([["c2", { state: "done", body: "ANSWER=396", createdAt: at(30) }]]);
		expect(read(withSpawnedSessions([spawned("c2")], reports))).toMatchObject({ state: "done", report: "ANSWER=396" });
		const stuck = new Map([["c2", { state: "stuck", body: "No python3.", createdAt: at(30) }]]);
		expect(read(withSpawnedSessions([spawned("c2")], stuck))).toMatchObject({ state: "failed", error: "No python3." });
	});

	it("keeps a working child working when the parent's controller stops", () => {
		const items = withSpawnedSessions([spawned("c2")], new Map(), active);
		const launchItem = items.find(isSubagentLaunch)!;
		expect(readSubagent(launchItem, partitionSubagentSteps(items).steps.get(launchItem.id) ?? [], false, true).state).toBe("working");
	});

	it("reads a child working again after its report as working", () => {
		const reports = new Map([["c2", { state: "done", body: "ANSWER=396", createdAt: at(30) }]]);
		expect(read(withSpawnedSessions([spawned("c2")], reports, active)).state).toBe("working");
	});

	it("reads a child that stopped without a report as unknown, and ignores a plain message from it", () => {
		const messages = new Map([["c2", { body: "hello", createdAt: at(30) }]]);
		expect(read(withSpawnedSessions([spawned("c2")], messages)).state).toBe("unknown");
	});

	it("reads the child session's own chat as the prompt and steps the Subagents tab shows", () => {
		const items = withSpawnedSessions([spawned("c2")], new Map());
		const child: ConversationItem[] = [
			{ kind: "message", id: "u1", sequence: 1, revision: 0, role: "user", origin: "human", text: "Compute 17 * 23 + 5.", streaming: false, createdAt: at(0) },
			step("s1", "", { sequence: 2, summary: "python3 -c 'print(17*23+5)'" }),
			{ ...step("r1", "", { sequence: 3 }), activityKind: "reasoning" },
			{ kind: "message", id: "a1", sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "It is 396.", streaming: false, createdAt: at(4) },
		];
		const shown = sessionChildTranscript(read(items), child, true);
		expect(shown.prompt).toBe("Compute 17 * 23 + 5.");
		expect(shown.steps.map((each) => each.id)).toEqual(["s1", "a1"]);
		expect(stepSections(shown.steps).map((section) => section.kind)).toEqual(["run", "said"]);
	});

	describe("a subagent Orchestrator runs", () => {
		const state = (fields: object, reports = new Map()) => read(withSpawnedSessions([spawned("c2")], reports, session(fields))).state;

		it("reads its state from its session until it has reported", () => {
			expect(state({ activity: { state: "active" } })).toBe("working");
			expect(state({ provisionState: "provisioning" })).toBe("working");
			expect(state({ status: "needs_input" })).toBe("waiting");
			expect(state({})).toBe("done");
			expect(state({ displayStatus: "Interrupted" })).toBe("stopped");
			expect(state({ isTerminated: true })).toBe("stopped");
			const report = new Map([["c2", { state: "done", body: "Two bugs.", createdAt: at(30) }]]);
			expect(state({ isTerminated: true }, report)).toBe("done");
			expect(state({ status: "needs_input" }, report)).toBe("waiting");
		});

		it("stands for the tool call that started it, and a worker the chat spawned stays a worker", () => {
			const call = step("call", "", { activityKind: "mcp_tool", summary: "mcp__ao__subagent_start", detail: { providerToolName: "mcp__ao__subagent_start" } });
			const worker = { ...spawned("w1"), detail: { ...spawned("w1").detail, subagent: undefined } };
			const items = withSpawnedSessions([call, spawned("c2"), worker], new Map(), session({}));
			expect(partitionSubagentSteps(items).items.map((item) => item.id)).toEqual(["act-c2", "act-w1"]);
			expect(items.filter(isSubagentLaunch).map((item) => item.id)).toEqual(["act-c2"]);
		});

		it("is listed from its session while its start is on a page not loaded yet", () => {
			const waiting = session({ displayName: "Review", harness: "codex", status: "needs_input", createdAt: at(0) });
			const [ref] = unloadedSubagents([message("m1", 1)], new Map(), waiting);
			expect(readSubagent(ref!.launch, ref!.steps, ref!.live)).toMatchObject({ title: "Review", agentType: "Codex", state: "waiting" });
			expect(launchedSession(ref!.launch)).toBe("c2");
			expect(unloadedSubagents([spawned("c2")], new Map(), waiting)).toEqual([]);
		});
	});

	it("groups the built-in subagents a child session started, and draws each where it started it", () => {
		const native = launch("n1", { status: "completed" });
		const child = [native, step("s1", "tool-n1"), handback("h1", "tool-n1", "Two files.")];
		const nested = nestedSubagents(child, new Map(), new Map(), false);
		expect(nested.launches.map((item) => item.id)).toEqual([native.id]);
		expect(readSubagent(native, nested.steps.get(native.id) ?? [], false)).toMatchObject({ state: "done", report: "Two files." });
		const shown = sessionChildTranscript(read(withSpawnedSessions([spawned("c2")], new Map())), child, true);
		expect(stepSections(shown.steps, nested.launches).map((section) => [section.kind, section.key])).toEqual([["team", `team-${native.id}`]]);
	});

	it("leaves a failed spawn alone", () => {
		const failed = { ...spawned("c2"), status: "failed" as const };
		expect(withSpawnedSessions([failed], new Map())).toEqual([failed]);
	});
});

describe("withLaunchHarness", () => {
	function switched(sequence: number, sourceHarness: string, targetHarness: string): ConversationActivity {
		return {
			kind: "activity",
			id: `switch-${sequence}`,
			sequence,
			revision: 0,
			activityKind: "system",
			status: "completed",
			summary: `Switched provider from ${sourceHarness} to ${targetHarness}`,
			detail: { event: "provider_switch", sourceHarness, targetHarness },
			createdAt: at(sequence),
		};
	}
	const harnessOf = (items: ConversationItem[], id: string) => {
		const found = items.find((item) => item.id === id) as ConversationActivity;
		return readSubagent(found, [], false).harness;
	};

	it("keeps a launch on the harness the session left after it, not the current one", () => {
		const items = withLaunchHarness([launch("a", { sequence: 1 }), switched(2, "claude-code", "opencode"), launch("b", { sequence: 3 })]);
		expect(harnessOf(items, "a")).toBe("claude-code");
		// Nothing switched after it, so it still falls back to the session's harness.
		expect(harnessOf(items, "b")).toBeUndefined();
	});

	it("gives each launch the harness of its own stretch across several switches", () => {
		const items = withLaunchHarness([
			launch("a", { sequence: 1 }),
			switched(2, "claude-code", "codex"),
			launch("b", { sequence: 3 }),
			switched(4, "codex", "opencode"),
		]);
		expect(harnessOf(items, "a")).toBe("claude-code");
		expect(harnessOf(items, "b")).toBe("codex");
	});

	it("leaves a harness the launch already names, and steps that are not launches", () => {
		const named = { ...launch("a", { sequence: 1 }), detail: { ...launch("a").detail, harness: "grok" } } as ConversationActivity;
		const child = step("s1", "tool-a", { sequence: 2 });
		const items = withLaunchHarness([named, child, switched(3, "claude-code", "opencode")]);
		expect(harnessOf(items, "a")).toBe("grok");
		expect(items[1]).toBe(child);
	});

	it("does not read a switch across unloaded history", () => {
		// Sequences 2 to 499 are not loaded; a claude-code to codex switch may sit there.
		const items = [launch("a", { sequence: 1 }), launch("b", { sequence: 500 }), switched(501, "codex", "claude-code")];
		const stamped = withLaunchHarness(items, 500);
		expect(harnessOf(stamped, "a")).toBeUndefined();
		expect(harnessOf(stamped, "b")).toBe("codex");
		// A switch inside the older window still names the launches before it.
		const older = withLaunchHarness([launch("a", { sequence: 1 }), switched(2, "grok", "codex"), launch("b", { sequence: 500 })], 500);
		expect(harnessOf(older, "a")).toBe("grok");
	});

	it("hands back the same launch row while its source and harness are unchanged", () => {
		const source = launch("a", { sequence: 1 });
		const first = withLaunchHarness([source, switched(2, "claude-code", "opencode")]);
		const again = withLaunchHarness([source, switched(2, "claude-code", "opencode"), launch("b", { sequence: 3 })]);
		expect(again[0]).toBe(first[0]);
		expect(withLaunchHarness([source, switched(2, "codex", "opencode")])[0]).not.toBe(first[0]);
	});

	it("returns the same list when no launch needs a harness", () => {
		const items = [launch("a", { sequence: 1 })];
		expect(withLaunchHarness(items)).toBe(items);
	});
});
