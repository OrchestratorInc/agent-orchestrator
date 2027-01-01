import { describe, expect, it } from "vitest";
import { isBareOrchestratorTurn, isDaemonLead, onlyGreetingNote, orchestratorEraSeams, orchestratorEras, orchestratorMessageOf, orchestratorV2Items, orchestratorWorkingWords, saidInOrchestratorChat, startedWorkerOf } from "./orchestratorChat";
import { readableConversationItems } from "./timelineModel";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationSnapshot, ConversationTurn } from "./types";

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
		const tool = activity("mcp_tool", {}, "t6", "ao: session_read");
		const told = message("assistant", "provider", "Usage is up.", "t6");
		const items = [results, read, answer, quiet, nothing, narrated, narration, reread, running, partial, plumbed, aside, tracked, tool, told];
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
	it("hides a reply or tell of only an ellipsis, except where the user wrote the turn", () => {
		const wake = message("user", "daemon", "Why you woke", "t1");
		const told = tell("t1", "…");
		const feedback = message("user", "automation", "CI passed on o/r#7", "t2", { senderLabel: "GitHub" });
		const dots = message("assistant", "provider", "...", "t2");
		const ask = message("user", "human", "Reply with only an ellipsis.", "t3");
		const answer = message("assistant", "provider", "…", "t3");
		const shown = ids(orchestratorV2Items([wake, told, feedback, dots, ask, answer], [turn("t1"), turn("t2"), turn("t3")]));
		expect(shown).not.toContain(told.id);
		expect(shown).not.toContain(dots.id);
		expect(shown.slice(-2)).toEqual(ids([ask, answer]));
		const steered = message("user", "daemon", "Why you woke", "t4");
		const before = message("assistant", "provider", "Two PRs are up.", "t4");
		const asked = activity("system", { event: "steer", text: "How is it going?" }, "t4");
		expect(ids(orchestratorV2Items([steered, before, asked, message("assistant", "provider", "…", "t4")], [turn("t4")]))).toEqual(ids([before, asked]));
	});
	it("leaves out an ellipsis written before the reply", () => {
		const ask = message("user", "human", "Which database?", "t1");
		const dots = message("assistant", "provider", "…", "t1");
		const reply = message("assistant", "provider", "...\n\nUse Postgres.", "t1");
		const shown = orchestratorV2Items([ask, dots, reply], [turn("t1")]);
		expect(ids(shown)).toEqual(ids([ask, reply]));
		expect(shown.at(-1)).toMatchObject({ text: "Use Postgres." });
		for (const streaming of [true, false]) expect(ids(orchestratorV2Items([ask, { ...dots, streaming }], [turn("t1", { state: "running" })]))).toEqual(ids([ask]));
		const told = (text: string, detail: string) => activity("system", { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, detail } }, "t2");
		const wake = message("user", "daemon", "Why you woke", "t2");
		const recorded = told("…", "Nightly is green.");
		expect(ids(orchestratorV2Items([wake, recorded, told("…", "[silent] Nothing new.")], [turn("t2")]))).toEqual(ids([recorded]));
		expect(orchestratorMessageOf(recorded)).toEqual({ kind: "tell", text: "Nightly is green.", items: [] });
		const digest = (...items: string[]) => activity("system", { event: "orchestrator_message", orchestratorMessage: { kind: "digest", text: "While you were away", items } }, "t2");
		const lines = digest("…", "Audit is clean.");
		expect(ids(orchestratorV2Items([wake, digest("…", "..."), lines], [turn("t2")]))).toEqual(ids([lines]));
		expect(orchestratorMessageOf(lines)?.items).toEqual(["Audit is clean."]);
		const steered = message("user", "daemon", "Why you woke", "t5");
		const before = message("assistant", "provider", "Two PRs are up.", "t5");
		const asked = activity("system", { event: "steer", text: "How is it going?" }, "t5");
		const empty = activity("system", { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "…" } }, "t5");
		expect(ids(orchestratorV2Items([steered, before, asked, empty], [turn("t5")]))).toEqual(ids([before, asked]));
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
		const dots = message("assistant", "provider", "…", "t1");
		expect(ids(orchestratorV2Items([work, dots], [turn("t1", { hasEventPrompt: true })]))).toEqual([]);
		expect(ids(orchestratorV2Items([work, dots], [turn("t1", { hasEventPrompt: true, userPrompted: true })]))).toEqual(ids([work, dots]));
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
	it("shows CI and review feedback with the reply to it, as the user's own turns do", () => {
		const failing = message("user", "automation", "CI is failing on PR #12 \"Fix login\" (fix-login → main).\n\nFailed: test (failure)\n\nUse the included log tail to fix it.\nPR: https://github.com/o/r/pull/12", "t1");
		const reply = message("assistant", "provider", "Fixing the login test.", "t1");
		const told = tell("t1", "PR #12 is green again.");
		expect(ids(orchestratorV2Items([failing, reply, told], [turn("t1")]))).toEqual(ids([failing, reply, told]));
	});
	it.each([
		["local", { type: "excerpt", excerpt: { reference: { id: "bot-reaction:1" } } }],
		["Cloud", { type: "excerpt", annotationId: "bot-reaction:1" }],
	])("keeps a wake hidden when only a %s reaction joined it, and nothing of a silent reply to one", (_name, block) => {
		const wake = [message("user", "daemon", "Why you woke", "t1"), message("assistant", "provider", "Private.", "t1")];
		const reaction = activity("system", { event: "steer", text: "👍", content: [block] } as ConversationActivity["detail"], "t1");
		const before = [...wake, reaction];
		const silent = message("assistant", "provider", "[silent]", "t1");
		expect(orchestratorV2Items([...before, silent], [turn("t1")])).toEqual([]);
		const change = message("assistant", "provider", "What would you change?", "t1");
		const step = activity("command", {}, "t1");
		const end = message("assistant", "provider", "[silent] Nothing else.", "t1");
		expect(ids(orchestratorV2Items([...before, change, step, end], [turn("t1")]))).toEqual(ids([change]));
		expect(ids(orchestratorV2Items([...before, change, tell("t1", "What would you change?")], [turn("t1")]))).toEqual(ids([change]));
		const late = activity("system", { ...reaction.detail, sentAt: "2026-12-20T00:00:00.500Z" } as ConversationActivity["detail"], "t1");
		const early = wake.map((item) => ({ ...item, createdAt: "2026-12-20T00:00:00Z" }));
		expect(ids(orchestratorV2Items([...early, { ...change, createdAt: "2026-12-20T00:00:00.700Z" }, late], [turn("t1")]))).toEqual(ids([change]));
		const typed = activity("system", { event: "steer", text: "Status?" }, "t1");
		const status = message("assistant", "provider", "All green.", "t1");
		expect(ids(orchestratorV2Items([...before, change, typed, status], [turn("t1")]))).toEqual(ids([reaction, change, typed, status]));
		const sent = message("user", "human", "👍", "t1");
		expect(ids(orchestratorV2Items([sent, silent], [turn("t1")]))).toEqual(ids([sent]));
	});
	it("shows a wake the user's message joined only from that message on, unless nothing followed it", () => {
		const wake = message("user", "daemon", "Why you woke", "t1");
		const before = message("assistant", "provider", "Checking the workers.", "t1");
		const asked = activity("system", { event: "steer", text: "How is it going?" }, "t1");
		const after = message("assistant", "provider", "Two PRs are up.", "t1");
		expect(ids(orchestratorV2Items([wake, before, asked, after], [turn("t1")]))).toEqual(ids([asked, after]));
		expect(ids(orchestratorV2Items([wake, before, asked], [turn("t1", { state: "running" })]))).toEqual(ids([asked]));
		expect(ids(orchestratorV2Items([wake, before, asked], [turn("t1")]))).toEqual(ids([before, asked]));
		expect(ids(orchestratorV2Items([wake, before, asked, message("assistant", "provider", "[digest] All quiet.", "t1")], [turn("t1")]))).toEqual(ids([before, asked]));
	});
	describe("an answer to an earlier question that joins a wake", () => {
		const ask = (requestId: string, turnId = "t0") => ({ ...activity("user_input", { inputMode: "form" }, turnId), requestId });
		const answer = (requestId: string, turnId = "t1", detail: ConversationActivity["detail"] = {}) =>
			activity("system", { event: "steer", origin: "human", text: "Postgres", clientMessageId: `input-answer:${requestId}`, ...detail }, turnId);
		const say = (text: string, turnId = "t1") => message("assistant", "provider", text, turnId);
		const shown = (items: ConversationItem[], turns: ConversationTurn[]) => {
			const snapshot = { items, turns } as ConversationSnapshot;
			return ids(orchestratorV2Items(readableConversationItems(snapshot, undefined, true), turns, true, items));
		};
		const running = turn("t1", { state: "running", hasEventPrompt: true });
		const settled = turn("t1", { hasEventPrompt: true });

		it("shows what follows it, live and settled, including the answer itself", () => {
			const question = ask("q1");
			const wake = message("user", "daemon", "Why you woke", "t1");
			const before = say("Checking the workers.");
			const joined = answer("q1");
			const after = say("Postgres it is.");
			for (const state of [running, settled]) {
				expect(shown([question, wake, before, joined, after], [turn("t0"), state])).toEqual(ids([question, joined, after]));
				expect(shown([before, joined, after], [state])).toEqual(ids([joined, after]));
			}
			expect(shown([question, wake, before, joined], [turn("t0"), running])).toEqual(ids([question, joined]));
			expect(orchestratorV2Items([question, wake, before], [turn("t0"), running], true, [question, wake, before, joined]).at(-1)).toMatchObject({ role: "assistant", text: "" });
			for (const state of ["completed", "interrupted"] as const) {
				expect(shown([question, wake, before, joined], [turn("t0"), turn("t1", { state, hasEventPrompt: true })])).toEqual(ids([question, joined]));
			}
			expect(shown([question, wake, before, joined], [turn("t0"), turn("t1", { state: "failed", hasEventPrompt: true })])).toEqual(ids([question, joined]));
		});

		it("counts from the first of several answers, and only in the wake they joined", () => {
			const first = ask("q1");
			const second = ask("q2");
			const wake = message("user", "daemon", "Why you woke", "t1");
			const before = say("Checking the workers.");
			const one = answer("q1");
			const between = say("Postgres it is.");
			const two = answer("retry:2:q2");
			const after = say("And Redis for the cache.");
			const other = [message("user", "daemon", "Why you woke", "t2"), say("Still green.", "t2")];
			expect(shown([first, second, wake, before, one, between, two, after, ...other], [turn("t0"), settled, turn("t2")])).toEqual(ids([first, second, one, between, two, after]));
		});

		it("keeps a wake that asked and was answered in the same turn whole", () => {
			const wake = message("user", "daemon", "Why you woke", "t1");
			const before = say("Two ways to store this.");
			const question = ask("q1", "t1");
			const after = say("Postgres it is.");
			const own = answer("q1");
			const joined = answer("q0");
			expect(shown([wake, before, question, own, after], [settled])).toEqual(ids([before, question, own, after]));
			const older = ask("q0");
			expect(shown([older, wake, before, question, own, after, joined], [turn("t0"), settled])).toEqual(ids([older, before, question, own, after, joined]));
		});

		it("shows the turn an answer opened, and an answer that was edited, failed or cancelled in its own row", () => {
			const question = ask("q1");
			const opener = message("user", "human", "Postgres", "t1", { clientMessageId: "input-answer:q1", revision: 0 });
			const after = say("Postgres it is.");
			expect(shown([question, opener, after], [turn("t0"), turn("t1", { hasHumanPrompt: true })])).toEqual(ids([question, opener, after]));
			const wake = message("user", "daemon", "Why you woke", "t1");
			const before = say("Checking the workers.");
			const edited = answer("q1", "t1", { answerEdited: true });
			const joined = answer("q1");
			const reply = say("Done.");
			expect(shown([question, wake, before, edited, reply], [turn("t0"), settled])).toEqual(ids([question, edited, reply]));
			for (const state of ["failed", "cancelled"] as const) {
				expect(shown([question, wake, before, joined, reply], [turn("t0"), turn("t1", { state, hasEventPrompt: true })])).toEqual(ids([question, joined, reply]));
			}
		});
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

describe("a wake's reply tags", () => {
	const wake = () => message("user", "daemon", "Why you woke: a worker is done.", "t");
	const card = () => activity("user_input", { question: "Merge now?" }, "t");
	const ask = (text: string) => activity("mcp_tool", { content: [{ type: "content", content: { type: "text", text } }] } as ConversationActivity["detail"], "t", "ao: ask_user");
	const said = (text: string) => message("assistant", "provider", text, "t");
	// The chat leaves tool rows out of what it draws and passes them apart.
	const shown = (all: ConversationItem[]) =>
		orchestratorV2Items(all.filter((item) => item.kind !== "activity" || item.activityKind !== "mcp_tool"), [turn("t")], true, all)
			.map((item) => (item.kind === "message" ? item.text : item.id));

	it("never show, and silent hides the reply", () => {
		const asked = card();
		expect(shown([wake(), ask("The user answered: Yes"), asked, said("[now] Merged."), tell("t", "Merged.")])).toEqual([asked.id, "Merged."]);
		expect(shown([wake(), ask("The user answered: No"), asked, said("[silent] Nothing else.")])).toEqual([asked.id]);
	});
	it("leave a question left open to its card, and still show what the daemon told", () => {
		const open = "The user has not answered yet. The question stays open in their chat.";
		const asked = card();
		const told = tell("t", "The docs PR is merged.");
		expect(shown([wake(), ask(open), asked, said("Should I merge now?")])).toEqual([asked.id]);
		expect(shown([wake(), ask(open), asked, said("[now] The docs PR is merged."), told])).toEqual([asked.id, told.id]);
		expect(shown([wake(), ask(open), asked, activity("system", { event: "steer", text: "Status?" }, "t"), said("All green.")])).toContain("All green.");
		const shared = activity("system", { event: "steer", origin: "automation", authoredByUser: true, senderDisplayName: "QA", text: "Fix this" }, "t");
		expect(shown([wake(), ask(open), asked, shared, said("Fixed.")])).toContain("Fixed.");
		// The chat leaves the answer out of what it draws too.
		const answer = activity("system", { event: "steer", origin: "human", text: "Yes", clientMessageId: "input-answer:q1" }, "t");
		const all = [wake(), ask(open), asked, answer, said("Merging it.")];
		expect(orchestratorV2Items(all.filter((item) => item !== answer && item !== all[1]), [turn("t")], true, all)).toContain(all[4]);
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
