import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationItem, ConversationMessage } from "../../types/conversation";
import { humanVisibleText } from "./ChatTimelineItems";
import {
	isWorkerLead,
	needsYouNow,
	piggybackedUpdates,
	placeBatchedReports,
	renamedTitle,
	spawnedBy,
	spawnedSessionIds,
	splitHeadline,
	terminatedBy,
	workerUpdatesOf,
} from "./WorkerUpdates";

const createdAt = "2026-10-22T03:59:00Z";

function message(overrides: Partial<ConversationMessage>): ConversationMessage {
	return { kind: "message", id: "m1", sequence: 1, revision: 0, role: "user", origin: "automation", text: "", streaming: false, createdAt, ...overrides };
}

function command(command: string, output = ""): ConversationActivity {
	return { kind: "activity", id: command, sequence: 2, revision: 0, activityKind: "command", status: "completed", summary: command, detail: { command, output }, createdAt };
}

const batch = [
	"Reports since your previous turn:",
	"",
	"[needs_input] [Load chat \\[iOS\\] pages](ao://sessions/proj/proj-286)",
	"Tunnel or loopback?",
	"",
	"[done] [Check regressions](ao://sessions/proj/proj-288) (repeated 2 times)",
	"One strong candidate: #7043",
	"artifact: /home/u/.ao/data/artifacts/proj-288/check.md",
].join("\n");

describe("worker updates", () => {
	it("splits a report batch into one update per worker", () => {
		expect(workerUpdatesOf(message({ text: batch }))).toEqual([
			{ key: "m1:0", state: "needs_input", name: "Load chat [iOS] pages", projectId: "proj", sessionId: "proj-286", body: "Tunnel or loopback?", createdAt },
			{
				key: "m1:1", state: "done", name: "Check regressions", projectId: "proj", sessionId: "proj-288",
				body: "One strong candidate: #7043\nartifact: /home/u/.ao/data/artifacts/proj-288/check.md", createdAt,
			},
		]);
	});

	it("reads the older report format that linked the session without a name", () => {
		const text = "Reports since your previous turn:\n\n[done] ao://sessions/proj/proj-208\nInvestigated the screenshot.\n\n[checkpoint] ao://sessions/proj/proj-191 (repeated 2 times)\nPR #5391 updated";
		expect(workerUpdatesOf(message({ text }))).toMatchObject([
			{ state: "done", name: "proj-208", projectId: "proj", sessionId: "proj-208", body: "Investigated the screenshot." },
			{ state: "checkpoint", name: "proj-191", projectId: "proj", sessionId: "proj-191", body: "PR #5391 updated" },
		]);
	});

	it("keeps a malformed session link from breaking the timeline", () => {
		const text = "Reports since your previous turn:\n\n[done] [x](ao://sessions/p/100%)\nok";
		expect(workerUpdatesOf(message({ text }))).toMatchObject([{ projectId: "p", sessionId: "100%" }]);
	});

	it("reads a direct worker message or mid-turn steer without its sender prefix", () => {
		const direct = message({ text: '[from proj-151 "sqlc generation"] Regenerated the queries', senderSessionId: "proj-151", senderProjectId: "proj", senderDisplayName: "sqlc generation" });
		expect(workerUpdatesOf(direct)).toMatchObject([{ name: "sqlc generation", sessionId: "proj-151", body: "Regenerated the queries" }]);
		const steer: ConversationActivity = {
			kind: "activity", id: "s1", sequence: 3, revision: 0, activityKind: "system", status: "completed", summary: "Steer", createdAt,
			detail: { event: "steer", text: "[from proj-286] Loopback works", senderSessionId: "proj-286", senderProjectId: "proj" },
		};
		expect(workerUpdatesOf(steer)).toMatchObject([{ name: "proj-286", sessionId: "proj-286", body: "Loopback works" }]);
	});

	it("reads the sender from the prefix when an older message has no sender metadata", () => {
		expect(workerUpdatesOf(message({ text: "[from proj-155] Session proj-155 finished the rebase" }))).toMatchObject([
			{ name: "proj-155", sessionId: "proj-155", projectId: undefined, body: "Session proj-155 finished the rebase" },
		]);
		expect(workerUpdatesOf(message({ text: '[from worker a1b2c3d4 "Builder"] Please help' }))).toMatchObject([
			{ name: "Builder", sessionId: "a1b2c3d4", body: "Please help" },
		]);
		expect(workerUpdatesOf(message({ origin: "human", text: '[from worker a1b2c3d4 "Builder"] Please help' }))).toEqual([]);
	});

	it("treats AO's task-naming prompt as a worker turn and reads the name it produced", () => {
		const prompt = message({ text: "AO TASK TITLE UPDATE\nChoose a concise task title and run:\nao session rename proj-150 \"<title>\"" });
		expect(isWorkerLead(prompt)).toBe(true);
		expect(isWorkerLead(message({ origin: "human", text: "AO TASK TITLE UPDATE" }))).toBe(false);
		expect(renamedTitle([prompt, command('ao session rename proj-150 "Chat Link Browser"')])).toBe("Chat Link Browser");
		expect(renamedTitle([prompt])).toBeUndefined();
	});

	it("leaves the user's own messages alone, but finds reports folded into them", () => {
		const human = message({ origin: "human", text: `How is it going?\n\n<ao-worker-reports>\n${batch}\n</ao-worker-reports>` });
		expect(workerUpdatesOf(human)).toEqual([]);
		expect(piggybackedUpdates(human).map((update) => update.sessionId)).toEqual(["proj-286", "proj-288"]);
		expect(piggybackedUpdates(message({ origin: "human", text: "How is it going?" }))).toEqual([]);
	});

	it("hides the news AO Cloud put before the user's message", () => {
		const news = `What's new:\n\n${batch}\n\nThis is background for you, not for your reply: answer what the user wrote, and mention any of it only if they have to act on it.\n\n`;
		expect(humanVisibleText(`${news}How is it going?`)).toBe("How is it going?");
		expect(humanVisibleText("What's new:\n\nnothing from me")).toBe("What's new:\n\nnothing from me");
		const restarted = "[AO] Your agent was restarted for this turn (a model or session setting changed). Start again any you still need.\n\n";
		expect(humanVisibleText(`${restarted}${news}How is it going?`)).toBe("How is it going?");
		expect(humanVisibleText("[AO] Your agent was restarted for this turn, why?")).toBe("[AO] Your agent was restarted for this turn, why?");
		const both = message({ origin: "human", text: `${news}How is it going?\n\n<ao-worker-reports>\n${batch}\n</ao-worker-reports>` });
		expect(humanVisibleText(both.text)).toBe("How is it going?");
		expect(piggybackedUpdates(both).map((update) => update.sessionId)).toEqual(["proj-286", "proj-288"]);
	});

	it("hides a bot's settings from the user's message and reads no reports from them", () => {
		const settings = "\n\n<ao-bot-context>\nYour settings changed since your last turn.\n</ao-bot-context>";
		const human = message({ origin: "human", text: `Add the docs repo${settings}` });
		expect(humanVisibleText(human.text)).toBe("Add the docs repo");
		expect(piggybackedUpdates(human)).toEqual([]);
		const withReports = message({ origin: "human", text: `How is it going?\n\n<ao-worker-reports>\n${batch}\n</ao-worker-reports>${settings}` });
		expect(humanVisibleText(withReports.text)).toBe("How is it going?");
		expect(piggybackedUpdates(withReports).map((update) => update.sessionId)).toEqual(["proj-286", "proj-288"]);
	});

	it("takes a short first line as the headline, else the first sentence", () => {
		expect(splitHeadline("Fixed the menu\nIt now renders in a portal.")).toEqual({ headline: "Fixed the menu", detail: "It now renders in a portal." });
		expect(splitHeadline("Rebased **#5051**; disk full during validation. Retrying.").headline).toBe("Rebased #5051");
	});

	it("reads spawned workers from what `ao spawn` prints", () => {
		const items: ConversationItem[] = [
			command("ao spawn --prompt 'check regressions'", 'spawned session proj-288 "Check regressions" (working)\n'),
			command("ao spawn --prompt 'fix menus'", 'spawned session proj-285 "Fix menus" (working) [prompt 812 B, system 4096 B]'),
			command("ao status", "spawned session proj-1 (listing, not a spawn)"),
		];
		expect(spawnedSessionIds(items)).toEqual(["proj-288", "proj-285"]);
	});

	it("reads an AO Cloud worker's steered report as that worker's update, without its short-id prefix", () => {
		const id = "7f3c2a10-5b1e-4c8d-9a2f-0e6b1d4c3a21";
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", sequence: 4, revision: 1, activityKind: "system", status: "completed", createdAt,
			summary: 'Steered: [from worker 7f3c2a10 "Builder"] Menus fixed',
			detail: { event: "steer", origin: "automation", text: '[from worker 7f3c2a10 "Builder"] Menus fixed', senderSessionId: id, senderProjectId: "proj-1", senderDisplayName: "Builder" },
		};
		expect(workerUpdatesOf(steer)).toEqual([{ key: "steer-1", name: "Builder", sessionId: id, projectId: "proj-1", body: "Menus fixed", createdAt }]);
		const local = message({ text: '[from proj-7 "Docs"] Done', senderSessionId: "proj-7" });
		expect(workerUpdatesOf(local)[0]?.body).toBe("Done");
	});

	it("reads spawned workers from what AO Cloud's `ao spawn` prints", () => {
		const id = "7f3c2a10-5b1e-4c8d-9a2f-0e6b1d4c3a21";
		const items: ConversationItem[] = [
			command("ao spawn --agent codex --name Builder --prompt 'fix menus'", `spawned ${id} (starting)\nlink: ao://sessions/proj-1/${id}\n`),
			command("ao spawn --name Docs --prompt docs", "spawned the docs worker"),
		];
		expect(spawnedSessionIds(items)).toEqual([id]);
	});

	it("reads the worker a recorded spawn started or termination ended, and nothing from a failed or other action", () => {
		const action: ConversationActivity = {
			kind: "activity", id: "ao-action:session.spawned:proj-288", sequence: 3, revision: 0,
			activityKind: "ao_action", status: "completed", summary: "Spawned an agent", createdAt,
			detail: { action: "session.spawned", operationId: "proj-288", targetSessionId: "proj-288" },
		};
		expect(spawnedBy(action)).toBe("proj-288");
		expect(spawnedBy({ ...action, status: "failed" })).toBeUndefined();
		expect(spawnedBy({ ...action, detail: { action: "session.spawned", operationId: "x" } })).toBeUndefined();
		expect(spawnedBy(command("ao spawn --prompt audit"))).toBeUndefined();
		const ended = { ...action, detail: { ...action.detail, action: "session.terminated" } };
		expect(spawnedBy(ended)).toBeUndefined();
		expect(terminatedBy(ended)).toBe("proj-288");
		expect(terminatedBy(action)).toBeUndefined();
		expect(spawnedSessionIds([{ ...command("ao spawn --prompt audit", 'spawned session proj-288 "Audit" (idle)'), status: "failed" }])).toEqual([]);
	});
});

describe("needsYouNow", () => {
	it("marks a blocked worker as needing the user, as a question did before", () => {
		const text = "Reports since your previous turn:\n\n[blocked] [Migrate](ao://sessions/proj/proj-9)\nWhich database?";
		const [update] = workerUpdatesOf(message({ text }));
		expect(update?.state).toBe("blocked");
		expect(needsYouNow(null, update!)).toBe(true);
	});
});

describe("placeBatchedReports", () => {
	const drained = (turnId: string, deliveredWithTurnId: string) => ({ turnId, deliveredWithTurnId });
	const human = (id: string, turnId: string, sequence: number) => message({ id, turnId, sequence, origin: "human", text: "hi" });
	const report = (id: string, turnId: string, sequence: number) => message({ id, turnId, sequence, text: batch });
	const steer = (id: string): ConversationActivity => ({
		kind: "activity", id, sequence: 9, revision: 0, activityKind: "system", status: "completed", summary: "go",
		detail: { event: "steer" }, createdAt, turnId: "running",
	});

	it("puts a drained report under the batch's last human message and hides its turn", () => {
		const placed = placeBatchedReports(
			[drained("t-human", "lead"), drained("t-report", "lead")],
			[report("r0", "lead", 1), human("h1", "t-human", 2), report("r1", "t-report", 3)],
		);
		expect(placed.under.get("h1")?.map((update) => update.key)).toEqual(["r1:0", "r1:1"]);
		expect([...placed.moved]).toEqual(["t-report"]);
	});

	it("puts a steered report under the steer that carried it, not the turn's prompt", () => {
		const placed = placeBatchedReports(
			[{ turnId: "t-report", deliveredWithTurnId: "running", steerActivityId: "steer-1" }],
			[human("h0", "running", 1), steer("steer-1"), report("r1", "t-report", 10)],
		);
		expect([...placed.under.keys()]).toEqual(["steer-1"]);
	});

	it("keeps a steered report on its own line when the steer is not loaded", () => {
		const placed = placeBatchedReports(
			[{ turnId: "t-report", deliveredWithTurnId: "running", steerActivityId: "steer-1" }],
			[human("h0", "running", 1), report("r1", "t-report", 10)],
		);
		expect(placed.under.size).toBe(0);
		expect(placed.moved.size).toBe(0);
	});

	it("leaves a report batched with no human message on its own line", () => {
		const placed = placeBatchedReports([drained("t-report", "lead")], [report("r0", "lead", 1), report("r1", "t-report", 2)]);
		expect(placed.moved.size).toBe(0);
	});
});
