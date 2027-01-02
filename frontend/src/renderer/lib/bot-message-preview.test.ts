import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationTurn } from "../types/conversation";
import { assistantMessageTimes, countUnreadAssistantMessages, latestBotMessagePreview, messagePreviewText, shownChatMessages } from "./bot-message-preview";

const time = (sequence: number) => `2026-12-01T10:00:0${sequence}Z`;

function message(overrides: Partial<ConversationMessage> & Pick<ConversationMessage, "sequence">): ConversationMessage {
	return { kind: "message", id: `m${overrides.sequence}`, revision: 1, role: "assistant", origin: "provider", text: "reply", streaming: false, createdAt: time(overrides.sequence), ...overrides };
}

const steer = (sequence: number, detail: NonNullable<ConversationActivity["detail"]>): ConversationItem =>
	({ kind: "activity", id: `s${sequence}`, sequence, revision: 1, activityKind: "system", status: "completed", summary: "", detail: { event: "steer", origin: "human", ...detail }, createdAt: time(sequence) });

const latest = (items: ConversationItem[], turns: ConversationTurn[] = []) => latestBotMessagePreview(shownChatMessages({ items, turns }, false));

describe("latestBotMessagePreview", () => {
	it("is the newest user message or bot reply", () => {
		expect(latest([
			message({ sequence: 1, role: "user", origin: "human", text: "Fix the login bug" }),
			message({ sequence: 3, text: "On it: started a worker." }),
			message({ sequence: 2, role: "user", origin: "human", text: "older" }),
		])).toEqual({ text: "On it: started a worker.", at: "2026-12-01T10:00:03Z", fromUser: false });
	});

	it("marks the user's own message", () => {
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: "hi" })])?.fromUser).toBe(true);
	});

	it("skips messages the bot chat hides", () => {
		expect(latest([
			message({ sequence: 1, text: "Shown" }),
			message({ sequence: 2, role: "user", origin: "daemon", text: "Reports since your previous turn" }),
			message({ sequence: 3, role: "user", origin: "automation", text: "automation" }),
		])?.text).toBe("Shown");
	});

	it("keeps automation the user authored, like the bot chat", () => {
		expect(latest([
			message({ sequence: 1, text: "Earlier" }),
			message({ sequence: 2, role: "user", origin: "automation", authoredByUser: true, text: "Scheduled ask" }),
		])?.text).toBe("Scheduled ask");
	});

	it("flattens the first paragraph to one line and skips blank messages", () => {
		expect(latest([
			message({ sequence: 1, text: "First line\n  second   line \n\nNext paragraph" }),
			message({ sequence: 2, text: " \n " }),
		])?.text).toBe("First line second line");
	});

	it("previews the reply as plain text", () => {
		expect(latest([
			message({ sequence: 1, text: "[digest] [Worker 533](ao://sessions/proj/proj-533) opened PR #12. CI is running." }),
		])?.text).toBe("Worker 533 opened PR #12.");
	});

	it("labels a message with attachments and no words", () => {
		expect(latest([
			message({ sequence: 1, text: "Earlier" }),
			message({ sequence: 2, role: "user", origin: "human", text: "", content: [{ type: "image" }] }),
		])).toEqual({ text: "", at: "2026-12-01T10:00:02Z", fromUser: true, attachmentsOnly: true });
	});

	it("labels a wordless send by the daemon's stand-in text, and only with attachments", () => {
		const generated = "Attached 1 item(s) for context";
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: generated, content: [{ type: "image" }] })]))
			.toMatchObject({ text: "", attachmentsOnly: true });
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: generated })])?.text).toBe(generated);
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: "Fix this crop", content: [{ type: "image" }] })])?.text)
			.toBe("Fix this crop");
	});

	it("leaves out the attachment list AO appends to a send", () => {
		const list = "Attached files (read these files in the workspace):\n- .ao/attachments/attachment-abc.png";
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: `Fix this crop\n\n${list}` })])?.text).toBe("Fix this crop");
		expect(latest([message({ sequence: 1, role: "user", origin: "human", text: list })]))
			.toMatchObject({ text: "", attachmentsOnly: true });
	});

	it("skips a message from another session, wherever it runs, and one the chat hides", () => {
		const relayed = { role: "user", origin: "automation", authoredByUser: true } as const;
		const name = "web-app-12 on Studio MacBook";
		const text = `[via ${name}] PR #12 is ready.`;
		const senderHost = { hostId: "h", sessionId: "web-app-12" };
		const own = message({ sequence: 1, text: "On it." });
		expect(latest([own, message({ sequence: 2, ...relayed, text, senderDisplayName: name, senderHost })])?.text).toBe("On it.");
		expect(latest([own, message({ sequence: 2, ...relayed, text })])?.text).toBe("On it.");
		expect(latest([own, steer(2, { text, senderDisplayName: name, senderHost })])?.text).toBe("On it.");
		expect(latest([own, steer(2, { text: "Done.", origin: "automation", senderSessionId: "web-2" })])?.text).toBe("On it.");
		expect(latest([own, message({ sequence: 2, role: "user", origin: "human", text: "Go on", continuation: true })])?.text).toBe("On it.");
		const taken: ConversationTurn[] = [{ id: "q", state: "cancelled", requestedAt: time(2) }];
		expect(latest([own, message({ sequence: 2, turnId: "q", role: "user", origin: "human", text: "never mind" })], taken)?.text).toBe("On it.");
	});

	it("shows the user's words without the header or reports they travelled with", () => {
		const relayed = { role: "user", origin: "automation", authoredByUser: true } as const;
		expect(latest([message({ sequence: 1, ...relayed, text: "[via Grok Bot #a1] Ship the docs" })])?.text).toBe("Ship the docs");
		expect(latest([message({ sequence: 1, ...relayed, text: "[via codex on studio-2] Ship the docs" })])?.text).toBe("Ship the docs");
		const reports = "\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [site](ao://sessions/p/p-2)\nDone.\n</ao-worker-reports>";
		expect(latest([message({ sequence: 1, text: "Earlier" }), steer(2, { text: `Use Postgres${reports}` })])?.text).toBe("Use Postgres");
	});

	it("is undefined for an empty chat", () => {
		expect(latest([])).toBeUndefined();
	});
});

describe("messagePreviewText", () => {
	it("drops the digest marker in any case", () => {
		expect(messagePreviewText("[digest] The preview is ready.")).toBe("The preview is ready.");
		expect(messagePreviewText("  [Digest]  Done.")).toBe("Done.");
		expect(messagePreviewText("[digest]    **Bold** text")).toBe("Bold text");
		expect(messagePreviewText("See [digest] below.")).toBe("See [digest] below.");
	});

	it("shows a link's label, never its address", () => {
		expect(messagePreviewText("**[Worker 533](ao://sessions/proj/proj-533)** finished")).toBe("Worker 533 finished");
		expect(messagePreviewText("Opened [the PR](https://github.com/o/r/pull/12) for review")).toBe("Opened the PR for review");
	});

	it("shortens a bare web address to its host and drops other addresses", () => {
		expect(messagePreviewText("The local preview at http://127.0.0.1:5173/settings is ready.")).toBe("The local preview at 127.0.0.1:5173 is ready.");
		expect(messagePreviewText("Docs are at https://www.example.com/a/b.")).toBe("Docs are at example.com.");
		expect(messagePreviewText("Opened ao://sessions/proj/proj-1 for you.")).toBe("Opened for you.");
		expect(messagePreviewText("Moved it (ao://sessions/proj/proj-1) over.")).toBe("Moved it over.");
		const title = ({ sessionId, hostId }: { sessionId: string; hostId?: string }) => (sessionId === "ses_1" && hostId === "cloud" ? "Fix login" : undefined);
		expect(messagePreviewText("Moved to https://orchestrator.inc/open/session/prj_1/ses_1?host=cloud&org=org_1.", title)).toBe("Moved to Fix login.");
		expect(messagePreviewText("Moved to https://orchestrator.inc/open/session/prj_1/ses_2?host=cloud&org=org_1.", title)).toBe("Moved to orchestrator.inc.");
	});

	it("drops Markdown marks and runs a lead-in into what follows", () => {
		expect(messagePreviewText("**Two** PRs are _ready_:\n\n- [#12](https://github.com/o/r/pull/12) merged\n- `#13` waiting")).toBe("Two PRs are ready: #12 merged");
		expect(messagePreviewText("> Quoted `agent_orchestrator` note")).toBe("Quoted agent_orchestrator note");
	});

	it("drops HTML and images", () => {
		expect(messagePreviewText("<!-- ao:meta -->\nAll <b>green</b> now.")).toBe("All green now.");
		expect(messagePreviewText("![screenshot](shot.png)\n\nHere is the page.")).toBe("Here is the page.");
		expect(messagePreviewText("![screenshot](shot.png)")).toBe("");
	});

	it("reads only the start of a very long message", () => {
		expect(messagePreviewText(`Short lead. ${"A.".repeat(20000)}`)).toBe("Short lead.");
		expect(messagePreviewText("```\n" + "<a".repeat(20000) + "\n```").length).toBeLessThanOrEqual(2000);
	});

	it("reads a message with no words, a table and the user's own HTML as the chat draws them", () => {
		expect(messagePreviewText("👍")).toBe("👍");
		expect(messagePreviewText("Open PRs:\n\n| PR | State |\n| --- | --- |\n| #12 | Ready |")).toBe("Open PRs: PR · State");
		expect(messagePreviewText("Rename <Button> to <Action>", undefined, true)).toBe("Rename <Button> to <Action>");
	});

	it("keeps only the first sentence", () => {
		expect(messagePreviewText("Fixed it, e.g. the login flow. Next I will check CI.")).toBe("Fixed it, e.g. the login flow.");
		expect(messagePreviewText("Bumped to v1.2.3 today! 2 tests left.")).toBe("Bumped to v1.2.3 today!");
		expect(messagePreviewText("Is the build green? I can check")).toBe("Is the build green?");
	});
});

describe("shownChatMessages", () => {
	const at = (second: number) => `2026-12-19T15:48:0${second}Z`;
	const item = (sequence: number, turnId: string, role: "user" | "assistant", origin: "human" | "automation" | "provider", text: string): ConversationItem =>
		({ kind: "message", id: `m${sequence}`, turnId, sequence, revision: 1, role, origin, text, streaming: false, createdAt: at(sequence) });
	const tell = (sequence: number, turnId: string, text: string, detail?: string): ConversationItem => ({
		kind: "activity", id: `a${sequence}`, turnId, sequence, revision: 1, activityKind: "system", status: "completed", summary: "",
		detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text, detail } }, createdAt: at(sequence),
	});
	const turns: ConversationTurn[] = [{ id: "you", state: "completed", requestedAt: at(1) }, { id: "wake", state: "completed", requestedAt: at(3) }];
	const chat: ConversationItem[] = [
		item(1, "you", "user", "human", "deploy"),
		item(2, "you", "assistant", "provider", "PR #12 is deployed."),
		item(3, "wake", "user", "automation", "Reports since your previous turn:\n\n[checkpoint] [website](ao://sessions/site/site-10)\nPR #12 is live."),
		item(4, "wake", "assistant", "provider", "These are the same two reports again, with nothing new."),
	];
	const read = (items: ConversationItem[], hideWakes: boolean) => {
		const messages = shownChatMessages({ items, turns }, hideWakes);
		const preview = latestBotMessagePreview(messages);
		return { text: preview?.text, unread: countUnreadAssistantMessages(preview && { ...preview, assistantMessageTimes: assistantMessageTimes(messages) }, Date.parse(at(2)), true).count };
	};

	it("leaves a reply Orchestrator V2 hides out of the preview and the unread count", () => {
		expect(read(chat, true)).toEqual({ text: "PR #12 is deployed.", unread: 0 });
	});

	it("keeps that reply where the chat shows it", () => {
		expect(read(chat, false)).toEqual({ text: "These are the same two reports again, with nothing new.", unread: 1 });
	});

	it("leaves a reply marked for the digest out of the preview and the unread count, whoever opened its turn", () => {
		const marked = [
			...chat,
			item(5, "review", "user", "automation", "AO review done: approved\nPR: https://github.com/o/r/pull/12688\nReviewed commit: 6e51cc1\nRun: run-1"),
			item(6, "review", "assistant", "provider", "[digest] #12688 (density and collapse) passed review."),
			item(7, "ask", "user", "human", "anything new?"),
			item(8, "ask", "assistant", "provider", "**[Digest]** Nothing new."),
			item(9, "bare", "assistant", "provider", "[digest]"),
		];
		expect(read(marked, true)).toEqual({ text: "anything new?", unread: 0 });
		expect(read(marked, false).text).toBe("Nothing new.");
	});

	it("leaves out a reply or tell of only an ellipsis, except where the user wrote the turn", () => {
		const unprompted = [...chat, tell(5, "wake", "…"), item(6, "ci", "user", "automation", "CI passed"), item(7, "ci", "assistant", "provider", "...")];
		expect(read(unprompted, true)).toEqual({ text: "PR #12 is deployed.", unread: 0 });
		const texts = shownChatMessages({ items: [...chat, item(5, "typed", "user", "human", "Reply with only an ellipsis."), item(6, "typed", "assistant", "provider", "…")], turns }, true);
		expect(texts.at(-1)?.text).toBe("…");
		const running = [{ ...turns[0]!, id: "typed", state: "running" as const }];
		expect(shownChatMessages({ items: [item(5, "typed", "user", "human", "Which database?"), item(6, "typed", "assistant", "provider", "…")], turns: running }, true).map((message) => message.text)).toEqual(["Which database?"]);
		const answered = [item(5, "typed", "user", "human", "Which database?"), item(6, "typed", "assistant", "provider", "…"), item(7, "typed", "assistant", "provider", "Use Postgres.")];
		expect(shownChatMessages({ items: answered, turns }, true).map((message) => message.text)).toEqual(["Which database?", "Use Postgres."]);
	});

	it("reads the tell a hidden turn sends the user as the bot's reply", () => {
		expect(read([...chat, tell(5, "wake", "PR #12 is merged.")], true)).toEqual({ text: "PR #12 is merged.", unread: 1 });
	});

	it("reads what a tell adds to the reply of a wake turn the chat shows whole", () => {
		const approval: ConversationItem = { kind: "activity", id: "a5", turnId: "wake", sequence: 5, revision: 1, activityKind: "approval", status: "completed", summary: "Run ao spawn", createdAt: at(5) };
		const reply = "These are the same two reports again, with nothing new.";
		expect(read([...chat, approval, tell(6, "wake", reply)], true)).toEqual({ text: reply, unread: 1 });
		expect(read([...chat, approval, tell(6, "wake", reply, "Three PRs merged overnight.")], true)).toEqual({ text: "Three PRs merged overnight.", unread: 2 });
	});

	it("never drops a reply for a tell, and says each of several replies once", () => {
		const wake = [
			item(1, "wake", "user", "automation", "Reports since your previous turn:\n\n[done] [website](ao://sessions/site/site-10)\nBuilt."),
			{ kind: "activity", id: "a2", turnId: "wake", sequence: 2, revision: 1, activityKind: "approval", status: "completed", summary: "Run ao spawn", createdAt: at(2) } satisfies ConversationItem,
			item(3, "wake", "assistant", "provider", "The build passed. Review the deployment before proceeding."),
			item(4, "wake", "assistant", "provider", "The release is ready."),
		];
		const said = (...tells: ConversationItem[]) => shownChatMessages({ items: [...wake, ...tells], turns }, true).filter((message) => message.role === "assistant").map((message) => message.text);
		const replies = ["The build passed. Review the deployment before proceeding.", "The release is ready."];
		expect(said(tell(5, "wake", replies[0]!, replies[1]))).toEqual(replies);
		expect(said(tell(5, "wake", replies[0]!, `${replies[1]}\n\nThree PRs merged overnight.`))).toEqual([...replies, "Three PRs merged overnight."]);
		expect(said(tell(5, "wake", "The build passed.", "Version 2.4 shipped."))).toEqual([...replies, "Version 2.4 shipped."]);
	});

	it("reads a mentioned bot's answer as a reply", () => {
		const answer: ConversationItem = {
			kind: "activity", id: "a5", sequence: 5, revision: 1, activityKind: "system", status: "completed", summary: "", createdAt: at(5),
			detail: { event: "bot_reply", botReply: { name: "Ada", projectId: "api", sessionId: "api-1", status: "answered", text: "The API is ready." } },
		};
		expect(read([...chat, answer], true)).toEqual({ text: "The API is ready.", unread: 1 });
		const failed: ConversationItem = { ...answer, id: "a6", sequence: 6, detail: { event: "bot_reply", botReply: { name: "Dee", projectId: "docs", sessionId: "docs-1", status: "failed", text: "Dee didn't answer." } } };
		expect(read([...chat, answer, failed], true)).toEqual({ text: "The API is ready.", unread: 1 });
	});

	it("keeps what a running wake said before the user's answer joined it out, and shows what follows", () => {
		const at = "2026-12-20T00:00:01Z";
		const base = { turnId: "wake", revision: 0, createdAt: at };
		const wake: ConversationItem[] = [
			{ ...base, kind: "message", id: "lead", sequence: 1, role: "user", origin: "automation", text: "Why you woke: worker report", streaming: false },
			{ ...base, kind: "message", id: "note", sequence: 2, role: "assistant", origin: "provider", text: "Noted privately.", streaming: false },
			{ ...base, kind: "activity", id: "answer", sequence: 3, activityKind: "system", status: "completed", summary: "Postgres", detail: { event: "steer", origin: "human", text: "Postgres", clientMessageId: "input-answer:q1" } },
		];
		const reply: ConversationItem = { ...base, kind: "message", id: "reply", sequence: 4, role: "assistant", origin: "provider", text: "Postgres it is.", streaming: false };
		const running: ConversationTurn[] = [{ id: "wake", state: "running", requestedAt: at }];
		const said = (items: ConversationItem[]) => shownChatMessages({ items, turns: running }, true).filter((message) => message.role === "assistant").map((message) => message.text);
		expect(said(wake)).toEqual([]);
		expect(said([...wake, reply])).toEqual(["Postgres it is."]);
	});
});
