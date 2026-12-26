import { describe, expect, it } from "vitest";
import { isBareOrchestratorTurn, isDaemonLead, onlyGreetingNote, orchestratorEraSeams, orchestratorEras, orchestratorMessageOf, orchestratorV2Items, orchestratorWorkingWords, saidInOrchestratorChat, startedWorkerOf } from "./orchestratorChat";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationTurn } from "./types";

let sequence = 0;
function message(role: "user" | "assistant", origin: ConversationMessage["origin"], text: string, turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage {
	sequence += 1;
	return { kind: "message", id: `m${sequence}`, turnId, sequence, revision: 1, role, origin, text, streaming: false, createdAt: "", ...extra };
}
function activity(activityKind: ConversationActivity["activityKind"], detail: ConversationActivity["detail"], turnId?: string, summary = ""): ConversationActivity {
	sequence += 1;
	return { kind: "activity", id: `a${sequence}`, turnId, sequence, revision: 1, activityKind, status: "completed", summary, detail, createdAt: "" };
}
const tell = (turnId: string, text: string, more?: string) =>
	activity("system", { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, ...(more ? { detail: more } : {}) } }, turnId, text);
const turn = (id: string, extra: Partial<ConversationTurn> = {}): ConversationTurn => ({ id, state: "completed", requestedAt: "", ...extra });
const ids = (items: ConversationItem[]) => items.map((item) => item.id);

describe("onlyGreetingNote", () => {
	it("ends once the greeting turn asks something, which only the chat can answer", () => {
		const step = activity("command", {}, "t");
		expect(onlyGreetingNote([step])).toBe(true);
		expect(onlyGreetingNote([step, { ...activity("user_input", { inputMode: "form" }, "t"), status: "pending" }])).toBe(false);
	});
});

describe("orchestratorMessageOf", () => {
	it("reads a tell with its detail", () => {
		expect(orchestratorMessageOf(tell("t", "2.6 is ready.", "One reviewer flagged a slow migration."))).toEqual({
			kind: "tell", text: "2.6 is ready.", detail: "One reviewer flagged a slow migration.", items: [],
		});
	});
	it("reads a digest's lines", () => {
		const digest = activity("system", { event: "orchestrator_message", orchestratorMessage: { kind: "digest", text: "", items: ["#812 merged", " ", "CI is green"] } }, "t");
		expect(orchestratorMessageOf(digest)).toEqual({ kind: "digest", text: "", items: ["#812 merged", "CI is green"] });
	});
	it("falls back to the summary and ignores other activities", () => {
		expect(orchestratorMessageOf(activity("system", { event: "orchestrator_message" }, "t", "Done."))?.text).toBe("Done.");
		expect(orchestratorMessageOf(activity("system", { event: "orchestrator_message" }, "t"))).toBeUndefined();
		expect(orchestratorMessageOf(activity("system", { event: "compaction" }, "t", "x"))).toBeUndefined();
	});
});

describe("isDaemonLead", () => {
	it("is a prompt AO wrote, never the user's or the greeting", () => {
		expect(isDaemonLead(message("user", "daemon", "Why you woke: …", "t"))).toBe(true);
		expect(isDaemonLead(message("user", "automation", "Reports since your previous turn", "t"))).toBe(true);
		expect(isDaemonLead(message("user", "human", "hi", "t"))).toBe(false);
		expect(isDaemonLead(message("user", "automation", "note", "t", { authoredByUser: true }))).toBe(false);
		expect(isDaemonLead(message("user", "automation", "hello", "t", { clientMessageId: "orchestrator-greeting:p1" }))).toBe(false);
		expect(isDaemonLead(message("user", "automation", "CI", "t", { senderLabel: "GitHub" }))).toBe(false);
		expect(isDaemonLead(message("assistant", "provider", "x", "t"))).toBe(false);
	});
});

describe("orchestratorEras", () => {
	const v2 = activity("system", { event: "orchestrator.v2" });
	const v1 = activity("system", { event: "orchestrator.v1" });
	const plain = message("assistant", "provider", "x", "t");
	it("is the tail's when there is no line", () => {
		expect(orchestratorEras([plain], true)).toEqual([true]);
		expect(orchestratorEras([plain], false)).toEqual([false]);
	});
	it("switches at each line", () => {
		expect(orchestratorEras([plain, v2, plain, v1, plain], true)).toEqual([false, true, true, false, false]);
		expect(orchestratorEras([plain, v1, plain], false)).toEqual([true, false, false]);
	});
});

describe("orchestratorEraSeams", () => {
	it("splits a turn that ran across a V1/V2 line, and nothing else", () => {
		const ask = message("user", "human", "Ship it", "t1");
		const before = activity("command", { command: "npm test" }, "t1");
		const line = activity("system", { event: "orchestrator.v1" });
		const after = activity("command", { command: "npm run build" }, "t1");
		const reply = message("assistant", "provider", "Built.", "t1");
		const next = message("user", "human", "Thanks", "t2");
		const items = [ask, before, line, after, reply, next];
		expect([...orchestratorEraSeams(items, orchestratorEras(items, false))]).toEqual([after.id]);
		expect(orchestratorEraSeams([ask, before, reply], [true, true, true]).size).toBe(0);
	});
});

describe("orchestratorV2Items", () => {
	it("shows the user's turn whole and of a wake only its tell", () => {
		const ask = message("user", "human", "Ship 2.6", "t1");
		const working = activity("command", { command: "ao spawn" }, "t1");
		const reply = message("assistant", "provider", "On it.", "t1");
		const wake = message("user", "daemon", "Why you woke: worker done", "t2");
		const wakeWork = activity("command", { command: "ao session get" }, "t2");
		const wakeReply = message("assistant", "provider", "2.6 is ready.", "t2");
		const told = tell("t2", "2.6 is ready.");
		const items = [ask, working, reply, wake, wakeWork, wakeReply, told];
		expect(ids(orchestratorV2Items(items, [turn("t1"), turn("t2")]))).toEqual(ids([ask, working, reply, told]));
	});
	it("shows a subagent result's final answer, which nothing else tells, and keeps a silent, narrated or running one hidden", () => {
		const note = "Reports since your previous turn:\n\n[done] Research\n\nThe user doesn't see this message or your subagents. If other parts of this work are still running, end with no text.";
		const results = message("user", "automation", note, "t1");
		const read = activity("mcp_tool", {}, "t1", "ao: session_read");
		const answer = message("assistant", "provider", "Usage is up and frames got smoother.", "t1");
		const quiet = message("user", "automation", note, "t2");
		const nothing = message("assistant", "provider", "", "t2");
		const narrated = message("user", "automation", note, "t3");
		const narration = message("assistant", "provider", "Let me read the report.", "t3");
		const reread = activity("mcp_tool", {}, "t3", "ao: session_read");
		const running = message("user", "automation", note, "t4");
		const partial = message("assistant", "provider", "Usage is up", "t4");
		const plumbed = message("user", "automation", note, "t5");
		const aside = message("assistant", "provider", "Checking the guide.", "t5");
		const help = activity("command", { command: "ao report --help" }, "t5");
		const tracked = message("user", "automation", "Why you woke: Research finished.\nWake key: wk_1\n\nThe user doesn't see this message or your subagents.", "t6");
		const finished = activity("mcp_tool", {}, "t6", "ao: finish_wake");
		const repeated = message("assistant", "provider", "Told you above.", "t6");
		const items = [results, read, answer, quiet, nothing, narrated, narration, reread, running, partial, plumbed, aside, tracked, finished, repeated];
		const turns = [turn("t1"), turn("t2"), turn("t3"), turn("t4", { state: "running" }), turn("t5"), turn("t6")];
		expect(ids(orchestratorV2Items(items, turns, true, [...items, help]))).toEqual(ids([read, answer]));
	});
	it("never shows a reply marked for the digest, whoever opened its turn", () => {
		const ask = message("user", "human", "Anything new?", "t1");
		const marked = message("assistant", "provider", "**[Digest]** Nothing new.", "t1");
		const review = message("user", "automation", "AO review done: approved\nPR: https://github.com/o/r/pull/12688", "t2");
		const passed = message("assistant", "provider", "[digest] #12688 passed review.", "t2");
		const bare = message("assistant", "provider", "[digest]", "t2");
		const streaming = message("assistant", "provider", "[dig", "t3", { streaming: true });
		const ask2 = message("user", "human", "Merge it", "t4");
		const merged = message("assistant", "provider", "Merged #12688.", "t4");
		const items = [ask, marked, review, passed, bare, streaming, ask2, merged];
		expect(ids(orchestratorV2Items(items, [turn("t1"), turn("t2"), turn("t3", { state: "running" }), turn("t4")]))).toEqual(ids([ask, ask2, merged]));
	});
	it("hides a running wake entirely until it tells", () => {
		const wake = message("user", "daemon", "Why you woke", "t1");
		const work = activity("command", { command: "ao status" }, "t1");
		expect(orchestratorV2Items([wake, work], [turn("t1", { state: "running" })])).toEqual([]);
	});
	it("keeps a wake whole when it waits on the user or failed on their account", () => {
		const wake = message("user", "daemon", "Why you woke", "t1");
		const approval = activity("approval", { command: "rm" }, "t1");
		expect(ids(orchestratorV2Items([wake, approval], [turn("t1")]))).toEqual(ids([approval]));
		const limited = message("user", "daemon", "Why you woke", "t2");
		const failure = activity("error", { text: "limit" }, "t2");
		expect(ids(orchestratorV2Items([limited, failure], [turn("t2", { state: "failed", usageLimit: { autoResume: false } as never })]))).toEqual(ids([failure]));
	});
	it("tells a wake from the turn when its prompt is on a page not loaded yet", () => {
		const work = activity("command", { command: "ao status" }, "t1");
		const reply = message("assistant", "provider", "Noted.", "t1");
		const told = tell("t1", "Done.");
		expect(ids(orchestratorV2Items([work, reply, told], [turn("t1", { hasEventPrompt: true })]))).toEqual(ids([told]));
		const report = message("user", "automation", "Reports since your previous turn", "t2");
		const answer = message("assistant", "provider", "On it.", "t2");
		expect(ids(orchestratorV2Items([report, answer], [turn("t2", { hasEventPrompt: true, hasHumanPrompt: true })]))).toEqual(ids([answer]));
	});
	it("keeps a blank row for a wake that failed on the account before any work", () => {
		const wake = message("user", "automation", "Why you woke", "t1");
		const shown = orchestratorV2Items([wake], [turn("t1", { state: "failed", failureCode: "auth_required" })]);
		expect(shown).toMatchObject([{ kind: "message", role: "assistant", turnId: "t1", text: "" }]);
		expect(orchestratorV2Items([wake], [turn("t1", { state: "failed" })])).toEqual([]);
	});
	it("drops the tell of a wake shown whole when a reply already says it", () => {
		const wake = message("user", "daemon", "Why you woke", "t1");
		const question = activity("user_input", { question: "Which repo?" }, "t1");
		const reply = message("assistant", "provider", "I've dropped the task.\n\nThe repo only has a README.", "t1");
		const told = tell("t1", "I've dropped the task.", "The repo only has a README.");
		expect(ids(orchestratorV2Items([wake, question, reply, told], [turn("t1")]))).toEqual(ids([question, reply]));
		const reworded = tell("t2", "Upload test dropped.");
		const wake2 = message("user", "daemon", "Why you woke", "t2");
		const question2 = activity("user_input", { question: "Which repo?" }, "t2");
		const reply2 = message("assistant", "provider", "I've dropped the task.", "t2");
		expect(ids(orchestratorV2Items([wake2, question2, reply2, reworded], [turn("t2")]))).toEqual(ids([question2, reply2, reworded]));
		// Routine results travel only in the tell's detail.
		const withResults = tell("t1", "I've dropped the task.", "The repo only has a README.\n\nMorning brief: 3 new issues.");
		expect(ids(orchestratorV2Items([wake, question, reply, withResults], [turn("t1")]))).toEqual(ids([question, reply, withResults]));
	});
	it("drops prompts AO delivered on the user's side but keeps the user's own automation", () => {
		const report = message("user", "automation", "<ao-worker-reports>…</ao-worker-reports>", "t1");
		const note = message("user", "automation", "Fix this button", "t1", { authoredByUser: true });
		const reply = message("assistant", "provider", "Will do.", "t1");
		expect(ids(orchestratorV2Items([report, note, reply], [turn("t1")]))).toEqual(ids([note, reply]));
	});
	it("leaves the project stretch before the switch as it was", () => {
		const oldReport = message("user", "automation", "Reports since your previous turn", "t0");
		const oldReply = message("assistant", "provider", "Noted.", "t0");
		const reset = activity("system", { event: "context.reset" });
		const marker = activity("system", { event: "orchestrator.v2" });
		const wake = message("user", "daemon", "Why you woke", "t1");
		const told = tell("t1", "Done.");
		expect(ids(orchestratorV2Items([oldReport, oldReply, reset, marker, wake, told], [turn("t0"), turn("t1")]))).toEqual(ids([oldReport, oldReply, marker, told]));
	});
	it("keeps the greeting turn's hello", () => {
		const greeting = message("user", "automation", "Say hello", "t1", { clientMessageId: "orchestrator-greeting:p1" });
		const hello = message("assistant", "provider", "Hi, I'm PR Reviewer.", "t1");
		expect(ids(orchestratorV2Items([greeting, hello], [turn("t1")]))).toEqual(ids([hello]));
		const started = activity("system", { event: "context.reset" }, "t1");
		expect(ids(orchestratorV2Items([started, greeting, hello], [turn("t1", { hasEventPrompt: true })]))).toEqual(ids([started, hello]));
	});
});

describe("what follows finish_wake", () => {
	const wake = () => message("user", "daemon", "Why you woke: a worker is done.", "t");
	const card = () => activity("user_input", { question: "Merge now?" }, "t");
	const finish = () => activity("mcp_tool", {}, "t", "ao: finish_wake");
	const said = (text: string) => message("assistant", "provider", text, "t");
	// The chat leaves tool rows out of what it draws and passes them apart.
	const shown = (all: ConversationItem[]) =>
		orchestratorV2Items(all.filter((item) => item.kind !== "activity" || item.activityKind !== "mcp_tool"), [turn("t")], true, all);

	it("stays hidden, so a question shows only in its card", () => {
		const asked = card();
		expect(ids(shown([wake(), asked, finish(), said("Should I merge now?")]))).toEqual([asked.id]);
	});
	it("never takes the message finish_wake sent with it", () => {
		const items = [wake(), card(), finish(), said("The build broke."), tell("t", "The build broke.")];
		expect(ids(shown(items))).toEqual([items[1]!.id, items[4]!.id]);
	});
	it("shows when the call failed, or when the user's message joined the wake", () => {
		const failed = [wake(), card(), { ...finish(), status: "failed" } as ConversationItem, said("Should I merge now?")];
		expect(ids(shown(failed))).toContain(failed[3]!.id);
		const joined = [wake(), card(), activity("system", { event: "steer", text: "Status?" }, "t"), finish(), said("All green.")];
		expect(ids(shown(joined))).toContain(joined[4]!.id);
	});
});

describe("isBareOrchestratorTurn", () => {
	it("is a turn of orchestrator messages only", () => {
		expect(isBareOrchestratorTurn([tell("t", "x")])).toBe(true);
		expect(isBareOrchestratorTurn([tell("t", "x"), message("user", "human", "y", "t")])).toBe(false);
		expect(isBareOrchestratorTurn([])).toBe(false);
	});
});

describe("saidInOrchestratorChat", () => {
	it("keeps what is said and what waits on the user, and drops the steps of the work", () => {
		const reply = message("assistant", "provider", "On it.", "t");
		const steer = activity("system", { event: "steer", text: "also CI" }, "t");
		const spawned = activity("ao_action", { action: "session.spawned" }, "t");
		const error = activity("error", {}, "t", "boom");
		const waiting = { ...activity("approval", {}, "t"), status: "pending" as const };
		const question = activity("user_input", {}, "t");
		const compacted = activity("system", { event: "compaction" }, "t");
		const items: ConversationItem[] = [
			message("user", "human", "Ship it", "t"), message("assistant", "provider", "  ", "t"), reply,
			activity("command", { command: "npm test" }, "t"), activity("mcp_tool", {}, "t"), activity("file_change", {}, "t"), activity("reasoning", {}, "t"), activity("plan", { event: "plan" }, "t"),
			steer, spawned, activity("ao_action", { action: "session.spawned", routine: true }, "t"), error, waiting, activity("approval", {}, "t"), question,
			compacted, { ...compacted, id: "running", status: "running" },
		];
		expect(ids(items.filter(saidInOrchestratorChat))).toEqual(ids([items[0]!, reply, steer, spawned, error, waiting, question, compacted]));
	});
});

describe("startedWorkerOf", () => {
	it("names the worker a spawn started, and none for a subagent, a routine's hidden worker or a failed spawn", () => {
		const spawn = (extra: object, status: ConversationActivity["status"] = "completed") => ({ ...activity("ao_action", { action: "session.spawned", targetSessionId: "w-1", displayName: "Fix login", harness: "codex", ...extra }, "t"), status });
		expect(startedWorkerOf(spawn({}))).toEqual({ sessionId: "w-1", name: "Fix login", harness: "codex" });
		for (const item of [spawn({ subagent: true }), spawn({ routine: true }), spawn({ targetSessionId: "" }), spawn({ action: "session.renamed" }), spawn({}, "failed")]) expect(startedWorkerOf(item)).toBeUndefined();
	});
});

describe("orchestratorWorkingWords", () => {
	const words = (step?: ConversationActivity, state = {}) => orchestratorWorkingWords([], { step, blocked: false, writing: false, ...state });
	it("names the kind of work, never the command or the file", () => {
		expect(words()).toEqual({ text: "Thinking", resting: false });
		expect(words(undefined, { writing: true }).text).toBe("Working on it");
		expect(words({ ...activity("command", { command: "npm test" }), status: "running" }).text).toBe("Checking that it works");
		expect(words({ ...activity("command", { command: "./deploy --secret=x" }), status: "running" }).text).toBe("Working on it");
		expect(words({ ...activity("file_change", { files: [] }), status: "running" }).text).toBe("Making the change");
	});
	it("rests its face while it only waits", () => {
		expect(words(undefined, { blocked: true })).toEqual({ text: "Waiting on you", resting: true });
		expect(words({ ...activity("command", { command: "sleep 30" }), status: "running" })).toEqual({ text: "Waiting for the session", resting: true });
	});
	it("says it is compacting while it is", () => {
		const compacting = { ...activity("system", { event: "compaction" }), status: "running" as const };
		expect(orchestratorWorkingWords([compacting], { blocked: false, writing: false }).text).toBe("Compacting conversation");
	});
});
