import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationMessage, ConversationTurn } from "../../types/conversation";
import { isPlaceholderText, openQuestionAt, opensWithHiddenTag, withoutWakeTag } from "../../../../../packages/shared/chat/wake-tags";
import { daemonTurnIds, drawnText, isDeliveredSteer, saidAfter, shownWakeItems, turnFacts, userAwaits } from "./background-turns";

const lead = (turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({
	kind: "message", id: `${turnId}-lead`, turnId, sequence: 1, revision: 0, role: "user", origin: "automation",
	streaming: false, createdAt: "2026-12-20T00:00:00Z", text: "Check in on the workers.", ...extra,
});

describe("daemonTurnIds", () => {
	it("counts a turn the app opened, but not a new orchestrator's kickoff, whose replies are its hello", () => {
		const turns = daemonTurnIds({ items: [lead("wake"), lead("hello", { clientMessageId: "orchestrator-greeting:qa-engineer-2" })], turns: [] });
		expect(turns.has("wake")).toBe(true);
		expect(turns.has("hello")).toBe(false);
	});

	it("shows a subagent result's final answer once, and keeps a silent, narrated, digest-marked or running one hidden", () => {
		const results = (turnId: string) => lead(turnId, { text: "Reports since your previous turn:\n\n[done] [Research](ao://sessions/p/s-1)\n\nThe user doesn't see this message or your subagents. If other parts of this work are still running, end with no text." });
		const step = (turnId: string, sequence: number): ConversationActivity => ({ kind: "activity", id: `${turnId}-step`, turnId, sequence, revision: 0, activityKind: "mcp_tool", status: "completed", summary: "ao: session_read", createdAt: "2026-12-20T00:00:01Z" });
		const said = (id: string, turnId: string, text: string, sequence = 3): ConversationMessage => ({ ...lead(turnId), id, sequence, role: "assistant", origin: "provider", text });
		const answer = said("answer", "answered", "Usage is up and frames got smoother.");
		const items = [
			results("answered"), step("answered", 2), answer,
			results("silent"), said("blank", "silent", " "),
			results("narrated"), said("narration", "narrated", "Let me read the report.", 2), step("narrated", 3),
			results("digest"), said("marked", "digest", "[digest] Filed."),
			results("running"), said("streaming", "running", "Usage is up"),
			lead("wake"), said("wake-reply", "wake", "Merged."),
			lead("tracked", { text: "Why you woke: Research finished.\nWake key: wk_1\n\nThe user doesn't see this message or your subagents." }), step("tracked", 2), said("tracked-reply", "tracked", "Usage is up."),
		];
		const turns: ConversationTurn[] = [...["answered", "silent", "narrated", "digest", "wake", "tracked"].map((id) => ({ id, state: "completed" as const, requestedAt: "" })), { id: "running", state: "running", requestedAt: "" }];
		const daemon = daemonTurnIds({ items, turns });
		expect([...daemon].sort()).toEqual(["digest", "narrated", "running", "silent", "tracked", "wake"]);
		const answered = [step("answered", 2), answer];
		expect(shownWakeItems(answered, { state: "completed" }, daemon)).toBe(answered);
		expect(shownWakeItems(items.slice(5, 8), { state: "completed" }, daemon)).toEqual([]);
	});
});

describe("replies marked for the digest", () => {
	const reply = (id: string, text: string, streaming = false): ConversationMessage => ({
		kind: "message", id, turnId: "review", sequence: 2, revision: 0, role: "assistant", origin: "provider", streaming, createdAt: "2026-12-20T00:00:01Z", text,
	});

	it("reads the marker at the start, in any case and inside Markdown, and a streaming start that may become it", () => {
		for (const text of ["[digest] Passed.", "  [Digest]", "**[digest]** Passed.", "> [DIGEST] Passed.", "\n- `[digest]` Passed."]) expect(opensWithHiddenTag(text)).toBe(true);
		for (const text of ["See [digest] below.", "Digest: passed.", "[PR #12](https://github.com/o/r/pull/12) passed.", ""]) expect(opensWithHiddenTag(text)).toBe(false);
		expect(opensWithHiddenTag("[dig", true)).toBe(true);
		expect(opensWithHiddenTag("[dig")).toBe(false);
		for (const text of ["[silit]", "[silit] placeholder", "**[digst]** Passed."]) expect(opensWithHiddenTag(text)).toBe(true);
		for (const text of ["[silit](https://x.dev)", "[silence] means no alarm.", "[digit] is 4.", "[draft] Hi."]) expect(opensWithHiddenTag(text)).toBe(false);
		expect(opensWithHiddenTag("[sili", true)).toBe(true);
		expect(opensWithHiddenTag("[PR", true)).toBe(false);
		expect(opensWithHiddenTag("", true)).toBe(false);
	});

	it("never shows one, even in a turn the chat otherwise shows whole", () => {
		const items = [
			lead("review", { text: "AO review done: approved\nPR: https://github.com/o/r/pull/12688\nReviewed commit: 6e51cc1\nRun: run-1" }),
			reply("r1", "[digest] #12688 (density and collapse) passed review."),
			reply("r2", "[digest]"),
			reply("r3", "#12688 is ready to merge."),
		];
		const daemon = daemonTurnIds({ items, turns: [] });
		expect(daemon.has("review")).toBe(false);
		expect(shownWakeItems(items, undefined, daemon).map((item) => item.id)).toEqual(["review-lead", "r3"]);
		const plain = [items[0]!, items[3]!];
		expect(shownWakeItems(plain, undefined, daemon)).toBe(plain);
	});
});

describe("a wake the user's message joined", () => {
	const say = (id: string, sequence: number, text: string): ConversationMessage => ({
		kind: "message", id, turnId: "wake", sequence, revision: 0, role: "assistant", origin: "provider", streaming: false, createdAt: "2026-12-20T00:00:01Z", text,
	});
	const steer: ConversationActivity = {
		kind: "activity", id: "ask", turnId: "wake", sequence: 3, revision: 0, activityKind: "system", status: "completed",
		summary: "Status?", createdAt: "2026-12-20T00:00:02Z", detail: { event: "steer", origin: "human", text: "Status?" },
	};
	const shown = (items: Parameters<typeof shownWakeItems>[0], state?: string) =>
		shownWakeItems(items, state ? { state } : undefined, new Set(["wake"])).map((item) => item.id);

	it("shows what it says from that message on, and falls back to its last words when nothing followed", () => {
		const before = [lead("wake"), say("private", 2, "Noted the merge."), steer];
		expect(shown([...before, say("answer", 4, "All green.")])).toEqual(["wake-lead", "ask", "answer"]);
		expect(shown(before)).toEqual(["wake-lead", "ask"]);
		expect(shown(before, "completed")).toEqual(["wake-lead", "private", "ask"]);
		expect(shown([...before, say("held", 4, "[digest] Merged.")], "completed")).toEqual(["wake-lead", "ask"]);
	});

	it("keeps what led to a question the wake itself asked once its answer joins", () => {
		const question: ConversationActivity = { ...steer, id: "question", activityKind: "user_input", requestId: "q1", detail: {} };
		const answer: ConversationActivity = { ...steer, id: "answer-q1", sequence: 4, detail: { ...steer.detail, clientMessageId: "input-answer:q1" } };
		expect(shown([lead("wake"), say("why", 2, "Two ways to store this."), question, answer, say("after", 5, "Postgres it is.")])).toEqual(["wake-lead", "why", "question", "answer-q1", "after"]);
		const older: ConversationActivity = { ...answer, id: "answer-q0", sequence: 6, detail: { ...steer.detail, clientMessageId: "input-answer:q0" } };
		expect(shown([lead("wake"), say("why", 2, "Two ways to store this."), question, answer, say("after", 5, "Postgres it is."), older], "completed")).toEqual(["wake-lead", "why", "question", "answer-q1", "after", "answer-q0"]);
	});

	it("keeps what it said before an answer hidden when nothing followed", () => {
		const answer: ConversationActivity = { ...steer, detail: { ...steer.detail, clientMessageId: "input-answer:q1" } };
		expect(shown([lead("wake"), say("private", 2, "Noted the merge."), answer], "completed")).toEqual(["wake-lead", "ask"]);
	});

	it.each([
		["local", { type: "excerpt", excerpt: { reference: { id: "bot-reaction:1" } } }],
		["Cloud", { type: "excerpt", annotationId: "bot-reaction:1" }],
	])("stays a wake when only a %s reaction joined it, and still answers what the user typed before one", (_name, block) => {
		const reaction: ConversationActivity = { ...steer, id: "reaction", sequence: 5, detail: { event: "steer", origin: "human", text: "👍", content: [block] } };
		expect(isDeliveredSteer(reaction)).toBe(true);
		const silent = say("silent", 6, "[silent] Just a thumbs up.");
		expect(shown([lead("wake"), reaction, silent], "completed")).toEqual([]);
		expect(userAwaits([lead("wake"), reaction], true)).toBe(false);
		expect(userAwaits([lead("wake"), steer, reaction], true)).toBe(true);
		expect(shown([lead("wake"), steer, say("answer", 4, "All green."), reaction, silent], "completed")).toContain("answer");
		const before = [lead("wake"), say("private", 2, "Noted the merge."), reaction, say("change", 6, "What would you change?")];
		const step: ConversationActivity = { ...steer, id: "step", sequence: 7, activityKind: "command", detail: {} };
		expect(shown([...before, step, say("end", 8, "[silent] Nothing else.")], "completed")).toEqual(["change"]);
		const tell: ConversationActivity = { ...steer, id: "tell", sequence: 9, detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "What would you change?" } } };
		expect(shown([...before, tell], "completed")).toEqual(["change"]);
		const late = { ...reaction, sequence: 7, detail: { ...reaction.detail, sentAt: "2026-12-20T00:00:00.500Z" } };
		const early = { ...say("private", 2, "Noted the merge."), createdAt: "2026-12-20T00:00:00Z" };
		expect(shown([lead("wake"), early, { ...say("change", 6, "What would you change?"), createdAt: "2026-12-20T00:00:00.700Z" }, late, say("end", 8, "[silent]")], "completed")).toEqual(["change"]);
		const typed = { ...steer, sequence: 7 };
		expect(shown([...before, typed, say("status", 8, "All green.")], "completed")).toEqual(["wake-lead", "reaction", "change", "ask", "status"]);
	});

	it("keeps the wake hidden when an agent's message joined it", () => {
		const agent = { ...steer, detail: { ...steer.detail, senderSessionId: "proj-7" } };
		expect(shown([lead("wake"), agent, say("answer", 4, "Noted.")], "completed")).toEqual([]);
	});
});

describe("a reply of only an ellipsis", () => {
	const say = (turnId: string, text: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({ ...lead(turnId), id: `${turnId}-${text}`, sequence: 4, role: "assistant", origin: "provider", text, ...extra });
	const steer: ConversationActivity = {
		kind: "activity", id: "ask", turnId: "wake", sequence: 3, revision: 0, activityKind: "system", status: "completed",
		summary: "Status?", createdAt: "2026-12-20T00:00:02Z", detail: { event: "steer", origin: "human", text: "Status?" },
	};
	const shown = (items: Parameters<typeof shownWakeItems>[0], state = "completed") =>
		shownWakeItems(items, state === "running" ? undefined : { state }, daemonTurnIds({ items: [...items], turns: [] })).map((item) => item.id);

	it("is told from text that only holds one, and from a stream that may still become one", () => {
		for (const text of ["...", "…", " …\n", "**…**", "....", "……", "[now] …", "…\n\n..."]) expect(isPlaceholderText(text)).toBe(true);
		for (const text of ["", ".", "..", "…and it passed.", "Wait...", "?", "[…](https://x.dev)", "...\n\nMerged.", "`...`", "- ...", "    ..."]) expect(isPlaceholderText(text)).toBe(false);
		expect(isPlaceholderText("..", true)).toBe(true);
		expect(isPlaceholderText("...and", true)).toBe(false);
	});

	it("never shows in a turn AO or GitHub opened, and stays the answer in one the user wrote", () => {
		const feedback = lead("ci", { senderLabel: "GitHub", text: "CI passed on o/r#7" });
		expect(shown([feedback, say("ci", "…")])).toEqual(["ci-lead"]);
		expect(shown([say("ci", "..", { streaming: true })], "running")).toEqual([]);
		expect(shown([feedback, say("ci", "Merging it…")])).toEqual(["ci-lead", "ci-Merging it…"]);
		const typed = [lead("you", { origin: "human", text: "Reply with only an ellipsis." }), say("you", "…")];
		expect(shownWakeItems(typed, { state: "completed" }, new Set())).toBe(typed);
		const facts = (state: "running" | "completed") => turnFacts([{ id: "you", state, hasHumanPrompt: true, requestedAt: "2026-12-20T00:00:00Z" }]);
		expect(shownWakeItems(typed.slice(1), { state: "completed" }, new Set(), false, facts("completed"))).toEqual(typed.slice(1));
		expect(shownWakeItems(typed, undefined, new Set(), false, facts("running"))).toEqual(typed.slice(0, 1));
		const automation = (userPrompted?: boolean) => turnFacts([{ id: "you", state: "completed", hasEventPrompt: true, userPrompted, requestedAt: "2026-12-20T00:00:00Z" }]);
		expect(shownWakeItems(typed.slice(1), { state: "completed" }, new Set(), false, automation(true))).toEqual(typed.slice(1));
		expect(shownWakeItems(typed.slice(1), { state: "completed" }, new Set(), false, automation())).toEqual([]);
	});

	it("does not answer the user's message that joined a wake, which keeps its working row until a real reply", () => {
		const wake = [lead("wake"), say("wake", "Two PRs are up.", { sequence: 2 }), steer, say("wake", "…")];
		expect(userAwaits(wake, true)).toBe(true);
		expect(shown(wake, "running")).toEqual(["wake-lead", "ask"]);
		expect(shown(wake)).toEqual(["wake-lead", "wake-Two PRs are up.", "ask"]);
		const answered = [...wake, say("wake", "All green.", { sequence: 5 })];
		expect(userAwaits(answered, true)).toBe(false);
		expect(shown(answered)).toEqual(["wake-lead", "ask", "wake-All green."]);
	});

	it("is dropped from a tell recorded before AO left it out, unless the tell says more", () => {
		const told = (text: string, detail?: string): ConversationActivity => ({ ...steer, id: "told", sequence: 9, detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, detail } } });
		expect(shown([lead("wake"), told("…")])).toEqual([]);
		expect(shown([lead("wake"), told("…", "Nightly is green.")])).toEqual(["told"]);
		expect(drawnText(told("…", "Nightly is green."))).toBe("Nightly is green.");
		expect(drawnText(told("...", "[ask] Merge it?"))).toBe("Merge it?");
		expect(shown([lead("wake"), told("…", "[silent] Nothing new.")])).toEqual([]);
		expect(shown([lead("wake"), told("[silit] placeholder")])).toEqual([]);
		expect(shown([lead("wake"), told("…", "[silent](https://x.dev) is live.")])).toEqual(["told"]);
		const digest = (...items: string[]): ConversationActivity => ({ ...steer, id: "digest", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "digest", text: "While you were away", items } } });
		expect(shown([lead("wake"), digest("…", "...")])).toEqual([]);
		expect(drawnText(digest("…", "Audit is clean.", "..."))).toBe("Audit is clean.");
		const wake = [lead("wake"), say("wake", "Two PRs are up.", { sequence: 2 }), steer, told("…")];
		expect(userAwaits(wake, true)).toBe(true);
		expect(shown(wake)).toEqual(["wake-lead", "wake-Two PRs are up.", "ask"]);
	});

	it("gives way to the reply that follows it in a turn the user wrote", () => {
		const ask = lead("you", { origin: "human", text: "Which database?" });
		const dots = (text: string, extra: Partial<ConversationMessage> = {}) => say("you", text, { id: "dots", ...extra });
		const reply = say("you", "Use Postgres.", { id: "reply", sequence: 6 });
		for (const text of ["…", "...", "[now] …"]) expect(shown([ask, dots(text), reply])).toEqual(["you-lead", "reply"]);
		expect(shown([ask, dots("…", { streaming: true })], "running")).toEqual(["you-lead"]);
		expect(shown([ask, dots("…"), say("you", "[silent] Nothing new.", { sequence: 6 })])).toEqual(["you-lead", "dots"]);
		expect(shown([ask, reply, say("you", "…", { id: "dots", sequence: 8 })])).toEqual(["you-lead", "reply", "dots"]);
	});

	it("is cut from the start of a reply only where it stands alone", () => {
		expect(withoutWakeTag("…\n\nUse Postgres.")).toBe("Use Postgres.");
		expect(withoutWakeTag("...\n\n[now] …\n\nUse Postgres.")).toBe("Use Postgres.");
		expect(opensWithHiddenTag("…\n\n[silent] Nothing new.")).toBe(true);
		for (const text of ["    ...\n\nspreads it.", "…and it passed.", "... 🎉", "…\nand then", "```\n...\n\nx\n```", "`...`\n\nspreads it.", "Use Postgres.\n\n…", "…\n\n"]) expect(withoutWakeTag(text)).toBe(text);
	});
});

describe("a wake's reply tags", () => {
	const act = (id: string, sequence: number, extra: Partial<ConversationActivity>): ConversationActivity => ({
		kind: "activity", id, turnId: "wake", sequence, revision: 0, activityKind: "system", status: "completed", summary: "", createdAt: "2026-12-20T00:00:01Z", ...extra,
	});
	const say = (id: string, sequence: number, text: string): ConversationMessage => ({
		kind: "message", id, turnId: "wake", sequence, revision: 0, role: "assistant", origin: "provider", streaming: false, createdAt: "2026-12-20T00:00:01Z", text,
	});
	const told = (text: string) => act("told", 9, { summary: text, detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text } } });
	const answer = (text: string) => act("ask", 2, { activityKind: "mcp_tool", summary: "ao: ask_user", detail: { content: [{ type: "content", content: { type: "text", text } }] } as ConversationActivity["detail"] });
	const unanswered = answer("The user has not answered yet. The question stays open in their chat.");
	const card = act("card", 3, { activityKind: "user_input", status: "resolved", summary: "Merge now?" });
	const shown = (items: Parameters<typeof shownWakeItems>[0]) =>
		shownWakeItems(items, { state: "completed" }, new Set(["wake"])).map((item) => (item.kind === "message" && item.role === "assistant" ? item.text : item.id));

	it("never show, and silent hides the reply", () => {
		expect(withoutWakeTag("**[Now]** Ready.")).toBe("Ready.");
		expect(withoutWakeTag("See [now] below.")).toBe("See [now] below.");
		expect(withoutWakeTag("[now](https://x.dev) is live.")).toBe("[now](https://x.dev) is live.");
		expect(opensWithHiddenTag("[silent] Still running.")).toBe(true);
		expect(opensWithHiddenTag("[now] Ready.")).toBe(false);
		expect(shown([lead("wake"), answer("The user answered:\n- Merge now? Yes"), card, say("r", 4, "[now] Merged."), told("Merged.")])).toEqual(["wake-lead", "ask", "card", "Merged."]);
		expect(shown([lead("wake"), answer("The user answered:\n- Merge now? No"), card, say("r", 4, "[silent] Nothing else.")])).toEqual(["wake-lead", "ask", "card"]);
	});

	it("keep what the orchestrator sent in Slack, or could not before it is set up, which is no answer to the user here", () => {
		const sent = act("sent", 5, { summary: "Sent to #dev", detail: { event: "slack_sent", slackSent: { to: "#dev", text: "It works" } } });
		const needed = act("needed", 6, { summary: "Not in Slack yet", detail: { event: "slack_needed" } });
		expect(shown([lead("wake"), say("r", 4, "Posted it."), sent, needed])).toEqual(["sent", "needed"]);
		expect(saidAfter([lead("wake"), sent, needed], 0)).toBe(false);
	});

	it("leave what it posted for the user above its message, in order, even when it ends silent", () => {
		const photo = act("photo", 2, { detail: { event: "media" } });
		const page = act("page", 3, { detail: { event: "render" } });
		const step = act("step", 2.5, { activityKind: "command" });
		expect(shown([lead("wake"), photo, step, page, say("r", 4, "[now] Two looks."), told("Two looks.")])).toEqual(["photo", "page", "told"]);
		expect(shown([lead("wake"), photo, step, say("r", 4, "[silent] Nothing to add.")])).toEqual(["photo"]);
	});

	it("leave a told reply reading as it was written, however the daemon split it", () => {
		const recorded = (text: string, detail?: string) => act("told", 9, { summary: text, detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, detail } } });
		const drawn = (reply: string, text: string, detail?: string) =>
			shownWakeItems([lead("wake"), say("r", 4, reply), recorded(text, detail)], { state: "completed" }, new Set(["wake"])).map(drawnText);
		const long = `The biggest items are ${"the app's database, ".repeat(11)}and downloaded Go packages`;
		expect(drawn(`[now] ${long} (4.5 GB).\n\nI've started the copy.`, `${long}…`, "(4.5 GB).\n\nI've started the copy.")).toEqual([`${long} (4.5 GB).\n\nI've started the copy.`]);
		expect(drawn("One. Two. Three.", "One. Two.", "Three.")).toEqual(["One. Two. Three."]);
		expect(drawn("## Status\n\nAll green.", "All green.", "## Status")).toEqual(["## Status\n\nAll green."]);
		expect(drawn("- One\n- Two", "One", "- Two\n\nNightly passed.")).toEqual(["- One\n- Two\n\nNightly passed."]);
		expect(drawn("Still looking…\n\nMore soon.", "Still looking…", "More soon.")).toEqual(["Still looking…\n\nMore soon."]);
		expect(drawn("Something else.", "One. Two.", "Three.")).toEqual(["One. Two.\n\nThree."]);
		const later = say("r2", 6, "Four.");
		const split = shownWakeItems([later, recorded("One. Two.", "Three.\n\nFour.\n\nNightly done.")], { state: "completed" }, new Set(["wake"]), false, undefined, [say("r1", 4, "One. Two. Three."), later]);
		expect(split.map(drawnText)).toEqual(["One. Two. Three.\n\nFour.\n\nNightly done."]);
	});

	it("leave a question left open to its card, even once it is answered, and still show what the daemon told", () => {
		expect(openQuestionAt([unanswered, card])).toBe(2);
		expect(shown([lead("wake"), unanswered, card, say("r", 4, "Should I merge now?")])).toEqual(["wake-lead", "ask", "card"]);
		expect(shown([lead("wake"), unanswered, card, say("r", 4, "[now] The docs PR is merged."), told("The docs PR is merged.")])).toEqual(["wake-lead", "ask", "card", "told"]);
		const steer = act("steer", 3.5, { summary: "Status?", detail: { event: "steer", origin: "human", text: "Status?" } });
		expect(shown([lead("wake"), unanswered, card, steer, say("r", 4, "All green.")])).toContain("All green.");
		const annotation = act("steer", 3.5, { summary: "Fix this", detail: { event: "steer", origin: "automation", authoredByUser: true, text: "Fix this" } });
		expect(shown([lead("wake"), unanswered, card, annotation, say("r", 4, "Fixed.")])).toContain("Fixed.");
	});
});
