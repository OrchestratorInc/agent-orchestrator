import { cloudConversationReplayCases } from "../../../shared/cloud/conversation.fixtures";
import { fromSlackLabel, isBareOrchestratorTurn, isFromSlack, orchestratorMessageOf, orchestratorV2Items, slackSentIn } from "../chat/orchestratorChat";
import { describe, expect, it } from "vitest";
import { requestDockModel } from "../chat/requestDockModel";
import { turnSettingsRows, turnSettingTopic } from "../chat/turnSettingsModel";
import { retryableTurnIds } from "../chat/turnRetry";
import { answeredQuestionRequestId, groupConversationByTurn, nextPageSeams, type PageSeams, queuedConversationMessages, readableConversationItems } from "../chat/timelineModel";
import { appendCloudEvents, cloudConversationProjector, cloudConversationSnapshot, cloudSessionModel, cloudTurnDiff, promptAuthorName, runningCloudTurnId } from "./conversation";
import { queuedMessageActions } from "./queuedMessages";
import { waitsOnReader } from "../chat/liveStep";
import { questionInChat } from "../chat/orchestratorQuestion";
import type { CloudClientEvent, CloudSession } from "./types";

const session = (overrides: Partial<CloudSession> = {}): CloudSession => ({
	id: "s1", orgId: "o", projectId: "p", kind: "worker", harness: "claude-code", displayName: "Task", branch: "ao/task",
	mode: "trusted", interfaceMode: "chat", activityState: "active", status: "working", runtimeConnected: true,
	isTerminated: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...overrides,
});

let sequence = 0;
const event = (type: string, payload: Record<string, unknown>): CloudClientEvent => ({
	sessionId: "s1", sequence: ++sequence, type, payload, createdAt: `2026-11-01T00:00:${String(sequence).padStart(2, "0")}Z`,
});

describe("cloud conversation projection", () => {
	it("extends a single streaming reply without mutating its previous frame or replaying completed turns", () => {
		sequence = 0;
		const held = session();
		const project = cloudConversationProjector(held, { now: 0 });
		const reply = { turnId: "current", itemId: "message", text: "A" };
		const events = [
			event("chat.user_message", { turnId: "first", text: "Hi" }),
			event("chat.turn_started", { turnId: "first" }),
			event("chat.turn_completed", { turnId: "first" }),
			event("chat.user_message", { turnId: "current", text: "Go" }),
			event("chat.turn_started", { turnId: "current" }),
			event("chat.assistant_delta", reply),
		];
		const before = project(events);
		const next = [...events, event("chat.assistant_delta", { ...reply, text: " " }), event("chat.assistant_delta", { ...reply, text: "B" })];
		const after = project(next);
		expect(after).toStrictEqual(cloudConversationSnapshot(held, next, { now: 0 }));
		expect(before.items.at(-1)).toMatchObject({ text: "A", revision: 1 });
		expect(after.items.at(-1)).toMatchObject({ text: "A B", revision: 3 });
		expect(after.items[0]).toBe(before.items[0]);
		expect(after.turns[0]).toBe(before.turns[0]);
	});

	it("recomputes partial history positions while keeping unchanged rows during a reply", () => {
		sequence = 0;
		const held = session();
		const options = { now: 0, partial: true };
		const project = cloudConversationProjector(held, options);
		const events = [
			event("chat.assistant_delta", { turnId: "older", text: "end of an earlier reply" }),
			event("chat.turn_completed", { turnId: "older" }),
			event("chat.user_message", { turnId: "current", text: "Go" }),
			event("chat.turn_started", { turnId: "current" }),
			event("chat.assistant_delta", { turnId: "current", text: "A" }),
		];
		const before = project(events);
		const next = [...events, event("chat.assistant_delta", { turnId: "current", text: "B" })];
		const after = project(next);
		expect(after).toStrictEqual(cloudConversationSnapshot(held, next, options));
		expect(after.turns[0].anchorSequence).not.toBe(before.turns[0].anchorSequence);
		expect(after.items[0]).toBe(before.items[0]);
		expect(after.turns[1]).toBe(before.turns[1]);
	});

	it("keeps retries, interleaved items, a corrected prefix and a page starting mid-turn equal to full replay", () => {
		const held = session({ harness: "codex" });
		const reply = { turnId: "t", itemId: "same", text: "reply" };
		const delta = (changes = {}) => event("chat.assistant_delta", { ...reply, ...changes });
		for (const options of [{ now: 0 }, { now: 0, partial: true }, { now: 0, hiddenTurnIds: new Set(["t"]) }]) {
			const project = cloudConversationProjector(held, options);
			const events = options.partial ? [] : [event("chat.user_message", { turnId: "t", text: "Go" }), event("chat.turn_started", { turnId: "t" })];
			const first = delta();
			events.push(first);
			const check = () => expect(project([...events])).toStrictEqual(cloudConversationSnapshot(held, events, options));
			check();
			events[events.length - 1] = { ...first, payload: { ...reply, text: "corrected" } };
			for (const part of [
				delta({ text: " more" }),
				delta({ text: "Reading additional input from stdin..." }),
				delta({ itemId: "other" }), delta(),
				delta({ attempt: 2 }), delta({ attempt: 2 }),
				event("chat.turn_completed", { turnId: "t" }),
			]) {
				events.push(part);
				check();
			}
		}
	});

	it("keeps the original text when file-reference blocks have no phone renderer", () => {
		for (const displayText of ["", "Read this"]) {
			sequence = 0;
			const text = `${displayText}\nCaptured src/main.ts\nFILE_CONTENT`;
			const snapshot = cloudConversationSnapshot(session(), [event("chat.user_message", {
				turnId: "t1", text, displayText, content: [{ type: "file_reference", fileReference: { path: "src/main.ts" } }],
			})]);
			expect(snapshot.items[0]).toMatchObject({ kind: "message", text });
			expect(snapshot.items[0].kind === "message" ? snapshot.items[0].content : undefined).toBeUndefined();
		}
	});

	it("joins assistant deltas per turn and item and settles them when the turn ends", () => {
		sequence = 0;
		const events = [
			event("chat.user_message", { turnId: "t1", text: "Fix the bug" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.assistant_delta", { turnId: "t1", itemId: "a", text: "Looking" }),
			event("chat.assistant_delta", { turnId: "t1", itemId: "a", text: " now." }),
		];
		const live = cloudConversationSnapshot(session(), events);
		expect(live.controller.state).toBe("busy");
		expect(live.items.map((item) => item.kind === "message" ? [item.role, item.text, item.streaming] : null)).toEqual([
			["user", "Fix the bug", false],
			["assistant", "Looking now.", true],
		]);
		const done = cloudConversationSnapshot(session(), [...events, event("chat.turn_completed", { turnId: "t1" })]);
		expect(done.controller.state).toBe("ready");
		expect(done.turns[0].state).toBe("completed");
		expect(done.items[1]).toMatchObject({ streaming: false });
	});

	// A cloud Claude worker reports its quota refusal as the transport's whole
	// failure and never marks it (the screenshot in the report).
	it("reads a quota refusal in a failed turn's error as a usage limit", () => {
		sequence = 0;
		const raw = 'ACP prompt: {"code":-32603,"message":"Internal error: You\'ve hit your 5-hour limit · resets 11am (UTC)","data":{"errorKind":"rate_limit"}}: [session/query] sessionId=c8cf resume=none (node:9482) [CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be invoked';
		const started = [event("chat.user_message", { turnId: "t1", text: "Review it" }), event("chat.turn_started", { turnId: "t1" })];
		const echo = event("chat.assistant_delta", { turnId: "t1", itemId: "a", text: "You've hit your 5-hour limit · resets 11am (UTC)" });
		const failed = cloudConversationSnapshot(session(), [...started, echo, event("chat.turn_aborted", { turnId: "t1", error: raw })]);
		expect(failed.turns[0]).toMatchObject({ state: "failed", errorMessage: "You've hit your 5-hour limit · resets 11am (UTC)", usageLimit: { autoResume: false } });
		// The worker's echo of the refusal goes, as a local turn has no reply there.
		expect(failed.items.map((item) => item.kind === "message" ? [item.role, item.text] : item.kind)).toEqual([["user", "Review it"]]);
		// Any other failure keeps its text and no usage limit.
		const other = cloudConversationSnapshot(session(), [...started, event("chat.turn_aborted", { turnId: "t1", error: "The worker exited" })]);
		expect(other.turns[0]).toMatchObject({ state: "failed", errorMessage: "The worker exited" });
		expect(other.turns[0].usageLimit).toBeUndefined();
	});

	// A turn the control plane holds at its agent's usage limit offers Resume
	// and auto-resume at the reset; after an account move, Resume only.
	it("offers a turn held at its agent's usage limit, with the queue behind it waiting", () => {
		sequence = 0;
		const events = [
			event("chat.user_message", { turnId: "t1", text: "Review it" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.turn_aborted", { turnId: "t1", error: "Usage limit exceeded", reason: "usage_limit", resetsAt: "2026-11-27T11:00:00Z" }),
			event("chat.user_message", { turnId: "t2", text: "Then this" }),
		];
		const hold = { turnId: "t1", heldAt: "2026-11-27T07:00:05Z", resetsAt: "2026-11-27T11:00:00Z", autoResume: true };
		const held = cloudConversationSnapshot(session({ agentUsageLimit: hold }), events);
		expect(held.turns[0]).toMatchObject({ state: "failed", providerTurnId: "t1", usageLimit: { autoResume: true, resetsAt: "2026-11-27T11:00:00Z" } });
		expect(held.turns[1].state).toBe("queued");
		expect(held.controller.state).not.toBe("busy");
		const moved = cloudConversationSnapshot(session({ agentUsageLimit: { ...hold, resetsAt: undefined, accountChanged: true } }), events);
		expect(moved.turns[0].usageLimit).toEqual({ autoResume: false });
	});

	it("shows a page the control plane recorded only when it names a render of this session", () => {
		sequence = 0;
		const path = (org: string, id: string, render: string) => `/api/cloud/v1/orgs/${org}/sessions/${id}/renders/${render}`;
		const row = (renderPath: string, renderId = "r1") => event("chat.activity", { turnId: "t1", activity: {
			id: `render:${renderId}-${sequence + 1}`, kind: "system", status: "completed", summary: "Chart",
			detail: { event: "render", render: { id: renderId, title: "Chart", height: 420, path: renderPath } },
		} });
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "Chart it" }),
			event("chat.turn_started", { turnId: "t1" }),
			row(path("o", "s1", "r1")),
			// The sandbox writes its own rows: none naming another page is loaded.
			row(path("o", "s2", "r1")),
			row(path("o2", "s1", "r1")),
			row(path("o", "s1", "r2")),
			row("/api/v1/sessions/s1/renders/r1"),
		]);
		expect(snapshot.items.filter((item) => item.kind === "activity")).toEqual([expect.objectContaining({
			activityKind: "system", status: "completed", summary: "Chart", turnId: "t1",
			detail: { event: "render", render: { id: "r1", title: "Chart", height: 420, path: path("o", "s1", "r1") } },
		})]);
	});

	it("keeps a message queued until a worker takes it, as the control plane records", () => {
		sequence = 0;
		const sent = [event("chat.user_message", { turnId: "t1", text: "Go" })];
		const waiting = cloudConversationSnapshot(session(), sent);
		expect(waiting.turns.map((turn) => turn.state)).toEqual(["queued"]);
		expect(runningCloudTurnId(waiting)).toBeUndefined();
		// ClaimWorkerTurn appends chat.turn_started in the claim's transaction.
		const taken = cloudConversationSnapshot(session(), [...sent, event("chat.turn_started", { turnId: "t1" })]);
		expect(runningCloudTurnId(taken)).toBe("t1");
	});

	it("never runs a saved message on a session that is not connected", () => {
		// The phone's report (30 Nov): a sandbox parked after its wake failed. Its
		// saved message read as running, so Stop cancelled, and deleted, it.
		const parked = session({
			runtimeConnected: false, desiredState: "running", observedState: "terminated", runtimeState: "terminated",
			startupError: { code: "workspace_create_failed", message: "AO couldn't create this session's workspace. Try again shortly.", at: "2026-11-29T20:20:00Z" },
		});
		// A session the phone cannot place: no sandbox state, no worker.
		const unknown = session({ runtimeConnected: false, observedState: undefined, desiredState: undefined });
		// A worker that checked in, then failed to start the agent.
		const agentFailed = session({
			runtimeConnected: true, desiredState: "running", observedState: "running",
			startupError: { code: "agent_start_failed", message: "Claude Code didn't start.", at: "2026-11-29T20:20:00Z" },
		});
		for (const held of [parked, unknown, agentFailed]) {
			sequence = 0;
			const snapshot = cloudConversationSnapshot(held, [event("chat.user_message", { turnId: "t1", text: "There?" })]);
			expect(snapshot.turns.map((turn) => turn.state)).toEqual(["queued"]);
			expect(runningCloudTurnId(snapshot)).toBeUndefined();
			// Not ready for work either: nothing is taking its messages.
			expect(snapshot.controller.state).toBe("connecting");
		}
		sequence = 0;
		expect(cloudConversationSnapshot(session(), [event("chat.user_message", { turnId: "t1", text: "Go" })]).controller.state).toBe("ready");
	});

	it("keeps a question open until it is answered or its turn ends", () => {
		const schema = { type: "object", properties: { question_0: { type: "string", enum: ["a", "b"] } } };
		const asked = [
			event("chat.user_message", { turnId: "t1", text: "go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.input_requested", { turnId: "t1", requestId: "q1", mode: "form", message: "Which?", schema }),
		];
		const question = (...more: CloudClientEvent[]) => cloudConversationSnapshot(session(), [...asked, ...more]).items.find((item) => item.kind === "activity" && item.activityKind === "user_input");
		expect(question()).toMatchObject({ id: "cloud-input-q1", status: "pending", requestId: "q1", detail: { inputMode: "form", message: "Which?", schema } });
		expect(question(event("chat.input_resolved", { turnId: "t1", requestId: "q1", action: "accept", content: { question_0: "a" } }))).toMatchObject({ status: "resolved", inputResponse: { action: "accept", content: { question_0: "a" } } });
		expect(question(event("chat.turn_completed", { turnId: "t1" }))).toMatchObject({ status: "cancelled" });
	});

	it("keeps a question Codex asked without waiting open after its turn", () => {
		const schema = { type: "object", properties: { question_0: { type: "string", enum: ["a", "b"] } } };
		const asked = [
			event("chat.user_message", { turnId: "t1", text: "go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.input_requested", { turnId: "t1", requestId: "q1", mode: "form", message: "Which?", schema, async: true }),
			event("chat.turn_completed", { turnId: "t1" }),
		];
		const question = (...more: CloudClientEvent[]) => cloudConversationSnapshot(session(), [...asked, ...more]).items.find((item) => item.kind === "activity" && item.activityKind === "user_input");
		expect(question()).toMatchObject({ status: "pending", requestId: "q1" });
		expect(question(event("chat.input_resolved", { requestId: "q1", action: "accept", content: { question_0: "a" } }))).toMatchObject({ status: "resolved" });
	});

	it("tracks approvals until they are decided, and cancels them with their turn", () => {
		sequence = 0;
		const requested = [
			event("chat.user_message", { turnId: "t1", text: "Deploy" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.approval_requested", { turnId: "t1", requestId: "r1", summary: "Run deploy.sh", decisions: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }, { bogus: true }] }),
		];
		const pending = cloudConversationSnapshot(session(), requested);
		expect(pending.items[1]).toMatchObject({ activityKind: "approval", status: "pending", requestId: "r1", decisions: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }] });
		const decided = cloudConversationSnapshot(session(), [...requested, event("chat.approval_decided", { requestId: "r1", decision: "allow" })]);
		expect(decided.items[1]).toMatchObject({ status: "resolved" });
		const ended = cloudConversationSnapshot(session(), [...requested, event("chat.turn_interrupted", { turnId: "t1" })]);
		expect(ended.items[1]).toMatchObject({ status: "cancelled" });
		expect(cloudConversationSnapshot(session(), [...requested, event("chat.turn_completed", { turnId: "t1", synthetic: true })]).items[1]).toMatchObject({ status: "cancelled" });
	});

	// The approval card picks its primary action by kind, so cloud keeps it too.
	it("keeps each approval decision's kind", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "Deploy" }),
			event("chat.approval_requested", { turnId: "t1", requestId: "r1", decisions: [{ id: "reject", kind: "reject_once", label: "Deny" }, { id: "allow", kind: "allow_once", label: "Allow Once" }, { id: "x", kind: 7, label: "Odd" }] }),
		]);
		expect(snapshot.items[1]).toMatchObject({ decisions: [{ id: "reject", kind: "reject_once", label: "Deny" }, { id: "allow", kind: "allow_once", label: "Allow Once" }, { id: "x", label: "Odd" }] });
		const decisions = (snapshot.items[1] as { decisions?: Array<Record<string, unknown>> }).decisions ?? [];
		expect("kind" in decisions[2]).toBe(false);
	});

	it("merges streamed activity output and attaches the turn diff to file changes", () => {
		sequence = 0;
		const diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\n";
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.activity", { turnId: "t1", activity: { id: "c1", kind: "command", status: "running", summary: "npm test", detail: { event: 7, command: "npm test", outputDelta: "ok 1\n" } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "c1", kind: "command", status: "completed", detail: { outputDelta: "ok 2\n" } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "f1", kind: "file_change", status: "completed", summary: "Edited a.ts", detail: { event: "workspace.script.run", scriptRun: { status: "running" }, files: [{ path: "a.ts", status: "modified", additions: 2, deletions: 1 }] } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "d", kind: "turn_diff", detail: { diff } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "x", kind: "unknown_kind" } }),
		]);
		expect(snapshot.items).toHaveLength(2);
		expect(snapshot.items[0]).toMatchObject({ activityKind: "command", status: "completed", summary: "npm test", detail: { output: "ok 1\nok 2\n", command: "npm test" } });
		expect(snapshot.items[1]).toMatchObject({ activityKind: "file_change", detail: { files: [{ path: "a.ts", patch: expect.stringContaining("+new") }] } });
		expect(snapshot.turns[0].diff?.files).toEqual([expect.objectContaining({ path: "a.ts", additions: 2, deletions: 1 })]);
		for (const reserved of [7, "render", "steer", "workspace.script.run", "session.model_unavailable"]) {
			const opaque = cloudConversationSnapshot(session(), [event("chat.activity", { turnId: "opaque", activity: {
				id: "opaque", kind: "command", status: "completed", summary: "echo hi", detail: { command: "echo hi", event: reserved, pending: true, scriptRun: { status: "running" }, payload: { model: "missing" } },
			} })]);
			expect(opaque.items).toContainEqual(expect.objectContaining({ activityKind: "command", summary: "echo hi", detail: expect.objectContaining({ command: "echo hi" }) }));
		}
	});

	it("reads the worker's plan, context use, subagent parents, exit codes and approval subject", () => {
		sequence = 0;
		const plan = (status: string) => ({ explanation: "Ship it", steps: [{ text: "Write", status: "completed" }, { text: "Test", status }, { bogus: 1 }] });
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.activity", { turnId: "t1", activity: { id: "p", kind: "turn_plan", detail: { plan: plan("in_progress") } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "p", kind: "turn_plan", detail: { plan: plan("completed") } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "u", kind: "usage", detail: { usage: { contextUsed: 50_000, contextWindow: 200_000, inputTokens: 900, outputTokens: 80, cachedTokens: -1 } } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "u2", kind: "usage", detail: { usage: { bogus: true } } } }),
			event("chat.activity", { turnId: "t1", activity: { id: "task-1", kind: "mcp_tool", status: "running", summary: "Explore" } }),
			event("chat.activity", { turnId: "t1", activity: { id: "c1", kind: "command", status: "failed", summary: "npm test", detail: { command: "npm test", exitCode: 1, parentProviderItemId: "task-1" } } }),
			event("chat.approval_requested", { turnId: "t1", requestId: "r1", subjectKind: "file_change", decisions: [{ id: "a", label: "Allow" }] }),
			event("chat.approval_requested", { turnId: "t1", requestId: "r2", subjectKind: "nonsense", decisions: [] }),
		]);
		expect(snapshot.turns[0].plan).toEqual({ explanation: "Ship it", steps: [{ text: "Write", status: "completed" }, { text: "Test", status: "completed" }] });
		expect(snapshot.usage).toMatchObject({ contextUsed: 50_000, contextWindow: 200_000, inputTokens: 900, cachedTokens: 0 });
		expect(snapshot.items.find((item) => item.id.endsWith(":task-1"))).toMatchObject({ providerItemId: "task-1" });
		expect(snapshot.items.find((item) => item.id.endsWith(":c1"))).toMatchObject({ providerItemId: "c1", detail: { exitCode: 1, parentProviderItemId: "task-1" } });
		expect(snapshot.items.find((item) => item.id === "cloud-approval-r1")).toMatchObject({ detail: { subjectKind: "file_change" } });
		expect((snapshot.items.find((item) => item.id === "cloud-approval-r2") as { detail?: { subjectKind?: string } }).detail?.subjectKind).toBeUndefined();
		expect(requestDockModel(snapshot, { approval: false, input: false })?.pages[0].question).toBe("Do you want to allow these file changes?");
	});

	it("has no context use until the worker reports one", () => {
		sequence = 0;
		expect(cloudConversationSnapshot(session(), [event("chat.turn_started", { turnId: "t1" })]).usage).toBeUndefined();
	});

	it("marks a running turn steerable only when its worker says so", () => {
		sequence = 0;
		const base = [event("chat.user_message", { turnId: "t1", text: "Go" }), event("chat.turn_started", { turnId: "t1" })];
		expect(cloudConversationSnapshot(session(), base).capabilities).toEqual([]);
		expect(cloudConversationSnapshot(session(), [...base, event("chat.turn_capabilities", { turnId: "t1", steering: true })]).capabilities).toEqual(["steer"]);
	});

	it("keeps who sent a steer and whether it was deleted while the agent took it", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "Go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.turn_steered", { turnId: "t1", text: "Use the staging DB", clientMessageId: "c1" }),
			event("chat.turn_steered", { turnId: "t1", text: "Never mind", deleteRequested: true }),
			event("chat.turn_steered", { turnId: "t1", text: "CI is red", origin: "automation", senderLabel: "Orchestrator" }),
			event("chat.turn_steered", { turnId: "t1", text: "shot.png", displayText: "", attachments: [{ id: "f1", fileName: "shot.png", contentType: "image/png", size: 3 }] }),
		]);
		const steers = snapshot.items.flatMap((item) => item.kind === "activity" && item.detail?.event === "steer" ? [item.detail] : []);
		expect(steers).toEqual([
			{ event: "steer", text: "Use the staging DB", clientMessageId: "c1", origin: "human" },
			{ event: "steer", text: "Never mind", clientMessageId: undefined, origin: "human", deliveredBeforeDelete: true },
			{ event: "steer", text: "CI is red", clientMessageId: undefined, origin: "automation", senderDisplayName: "Orchestrator" },
			{ event: "steer", text: "", attachedFiles: [{ id: "f1", name: "shot.png", mimeType: "image/png", size: 3 }], clientMessageId: undefined, origin: "human" },
		]);
	});

	it("starts a new reply after a steer, so the steer's part of the turn has its own answer", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "Go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.assistant_delta", { turnId: "t1", text: "Looking" }),
			event("chat.turn_steered", { turnId: "t1", text: "Use staging" }),
			event("chat.assistant_delta", { turnId: "t1", text: "Switching" }),
			event("chat.assistant_delta", { turnId: "t1", text: " to staging." }),
			event("chat.turn_completed", { turnId: "t1" }),
		]);
		const groups = groupConversationByTurn(snapshot);
		const text = (items: typeof snapshot.items) => items.map((item) => item.kind === "message" ? item.text : item.kind === "activity" ? item.detail?.event : "");
		expect(groups.map((group) => text(group.items))).toEqual([["Go", "Looking"], ["steer", "Switching to staging."]]);
	});

	it("splits a turn at the person's steer but keeps an orchestrator's steer in the work", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "Go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.assistant_delta", { turnId: "t1", text: "Looking" }),
			event("chat.turn_steered", { turnId: "t1", text: "CI is red", origin: "automation", senderLabel: "Orchestrator" }),
			event("chat.assistant_delta", { turnId: "t1", text: "Checking CI" }),
			event("chat.turn_steered", { turnId: "t1", text: "Use staging" }),
			event("chat.assistant_delta", { turnId: "t1", text: "On staging." }),
			event("chat.turn_completed", { turnId: "t1" }),
		]);
		const text = (items: typeof snapshot.items) => items.map((item) => item.kind === "message" ? item.text : item.kind === "activity" ? item.detail?.text : "");
		expect(groupConversationByTurn(snapshot).map((group) => text(group.items))).toEqual([
			["Go", "Looking", "CI is red", "Checking CI"],
			["Use staging", "On staging."],
		]);
	});

	it("shows only the version of an edited message that is on screen, and offers its stopped turn to continue", () => {
		sequence = 0;
		const events = [
			event("chat.user_message", { turnId: "t1", text: "Fix the bug" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.turn_aborted", { turnId: "t1", error: "The worker exited" }),
			event("chat.user_message", { turnId: "t2", text: "Fix the bug", retryOfTurnId: "t1" }),
			event("chat.turn_completed", { turnId: "t2" }),
			event("chat.branch_activated", { branchId: "b2" }),
			event("chat.user_message", { turnId: "t3", text: "Fix the bgu" }),
			event("chat.user_message_edited", { turnId: "t3", text: "Fix the other bug" }),
			event("chat.turn_started", { turnId: "t3" }),
			event("chat.compacted", {}),
			event("chat.turn_interrupted", { turnId: "t3" }),
		];
		const shown = cloudConversationSnapshot(session(), events, { hiddenTurnIds: new Set(["t2"]) });
		expect(shown.items.map((item) => item.kind === "message" ? item.text : item.summary)).toEqual(["Fix the bug", "Fix the other bug", "Compacted: the agent restarts from a summary"]);
		expect(shown.continueTurnId).toBe("t3");
		// The hidden retry used up the failed turn's one retry.
		expect(retryableTurnIds(shown)).toEqual([]);
		expect(retryableTurnIds(cloudConversationSnapshot(session(), events.slice(0, 3)))).toEqual(["t1"]);
	});

	it("shows automation prompts by their display text and drops Codex's stdin notice", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session({ harness: "codex" }), [
			event("chat.user_message", { turnId: "t1", text: "raw", displayText: "CI failed on main", origin: "automation", senderLabel: "Orchestrator" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.assistant_delta", { turnId: "t1", text: "Reading additional input from stdin..." }),
		]);
		expect(snapshot.items).toEqual([expect.objectContaining({ origin: "automation", text: "CI failed on main", senderLabel: "Orchestrator" })]);
	});

	it("carries the pull request event of Cloud feedback steered into the running turn", () => {
		sequence = 0;
		const automation = { kind: "merge_conflict", pullRequest: { number: 8717, repository: "acme/app" } };
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "go" }),
			event("chat.turn_started", { turnId: "t1" }),
			event("chat.turn_steered", { turnId: "t1", text: "Cloud's own wording", origin: "automation", senderLabel: "GitHub", automation }),
			event("chat.turn_steered", { turnId: "t1", text: "mine", authorUserId: "u1", automation }),
		]);
		const steers = snapshot.items.filter((item) => item.kind === "activity" && item.detail?.event === "steer");
		expect(steers[0]).toMatchObject({ detail: { origin: "automation", senderDisplayName: "GitHub", pullRequestEvent: { kind: "mergeConflict", pr: { number: 8717 } } } });
		expect(steers[1]).toMatchObject({ detail: { origin: "human" } });
		expect(steers[1]!.kind === "activity" && steers[1]!.detail?.pullRequestEvent).toBeFalsy();
	});

	it("reads the pull request event an automation message reports, and only from automation", () => {
		sequence = 0;
		const automation = {
			kind: "review_comment",
			pullRequest: { number: 8717, url: "https://github.com/acme/app/pull/8717", title: "fix(settings): keep tabs", repository: "acme/app" },
			comment: { author: "whoisasx", body: "Rename this.", path: "a.ts", line: 3, url: "https://github.com/acme/app/pull/8717#discussion_r1" },
		};
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "An unresolved review comment is on acme/app#8717.", displayText: "An unresolved review comment is on acme/app#8717.", origin: "automation", senderLabel: "GitHub", automation }),
			event("chat.user_message", { turnId: "t2", text: "pasted", authorUserId: "u1", automation }),
		]);
		expect(snapshot.items[0]).toMatchObject({
			origin: "automation", senderLabel: "GitHub",
			pullRequestEvent: {
				kind: "reviewComments",
				pr: { number: 8717, url: "https://github.com/acme/app/pull/8717", title: "fix(settings): keep tabs" },
				comments: [{ author: "whoisasx", body: "Rename this.", path: "a.ts", line: 3 }],
			},
		});
		expect(snapshot.items[1]).toMatchObject({ origin: "human" });
		expect(snapshot.items[1]).not.toHaveProperty("pullRequestEvent");
	});

 it("keeps the active setup command when later steps have not arrived", () => {
  sequence = 0;
  const snapshot = cloudConversationSnapshot(session(), [event("workspace.script.step", { runId: "r", phase: "setup", step: 1, total: 2, status: "running", command: "npm ci", output: "Installing" })]);
  expect(snapshot.items).toMatchObject([{ activityKind: "command", summary: "Setup running (1/2)", detail: { command: "npm ci", output: "Installing" } }]);
 });
 it("keeps an automation message when its display text is empty", () => {
  sequence = 0;
  const snapshot = cloudConversationSnapshot(session(), [event("chat.user_message", { turnId: "t", origin: "automation", text: "Automation context", displayText: "" })]);
  expect(snapshot.items).toMatchObject([{ text: "Automation context" }]);
 });

	it("folds setup step events into one row", () => {
		sequence = 0;
		const snapshot = cloudConversationSnapshot(session(), [
			event("workspace.script.step", { runId: "r", phase: "setup", step: 1, total: 2, status: "succeeded", command: "npm ci" }),
			event("workspace.script.step", { runId: "r", phase: "setup", step: 2, total: 2, status: "succeeded", command: "npm run build" }),
			event("workspace.setup", { status: "succeeded" }),
		]);
		expect(snapshot.items).toEqual([expect.objectContaining({ summary: "Setup passed", status: "completed" })]);
	});

	it("reads as hibernated, not working, while its sandbox is paused", () => {
		sequence = 0;
		const paused = session({ desiredState: "paused", observedState: "stopped", runtimeConnected: false });
		const snapshot = cloudConversationSnapshot(paused, [event("chat.user_message", { turnId: "t1", text: "Go" })]);
		expect(snapshot.controller.state).toBe("hibernated");
		expect(runningCloudTurnId(snapshot)).toBeUndefined();
		expect(cloudConversationSnapshot(session({ observedState: "provisioning", runtimeConnected: false }), []).controller.state).toBe("connecting");
	});

	it("is stopped once the session is archived", () => {
		expect(cloudConversationSnapshot(session({ isTerminated: true }), []).controller.state).toBe("stopped");
	});

	it("appends only newer events, in order", () => {
		sequence = 0;
		const a = event("chat.user_message", { text: "a" });
		const b = event("chat.user_message", { text: "b" });
		const c = event("chat.user_message", { text: "c" });
		const held = appendCloudEvents([a, b], [b, c]);
		expect(held.map((item) => item.sequence)).toEqual([1, 2, 3]);
		const same = [a, b];
		expect(appendCloudEvents(same, [a])).toBe(same);
	});

	it("counts additions and deletions per file and follows renames", () => {
		const files = cloudTurnDiff("diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/n.ts b/n.ts\nnew file mode 100644\n+++ b/n.ts\n@@ -0,0 +1 @@\n+z\n");
		expect(files.map(({ path, status, additions, deletions, oldPath }) => ({ path, status, additions, deletions, oldPath }))).toEqual([
			{ path: "new.ts", status: "renamed", additions: 1, deletions: 1, oldPath: "old.ts" },
			{ path: "n.ts", status: "added", additions: 1, deletions: 0, oldPath: undefined },
		]);
	});

	// The chat opens on its newest page, which can begin inside an earlier turn:
	// a prompt queued while a long turn ran sits inside that turn's events.
	it("reads a page that starts inside a turn as the newest part of a longer history", () => {
		sequence = 40;
		const events = [
			event("chat.user_message", { turnId: "t2", text: "Then add tests" }),
			event("chat.assistant_delta", { turnId: "t1", itemId: "a", text: "Still working" }),
			event("chat.turn_completed", { turnId: "t1" }),
			event("chat.turn_started", { turnId: "t2" }),
		];
		const partial = cloudConversationSnapshot(session(), events, { partial: true });
		expect(partial.hasMoreBefore).toBe(true);
		expect(partial.turns.find((turn) => turn.id === "t1")).toMatchObject({ state: "completed", startedAt: events[1].createdAt });
		// t1 began above the page, so it reads before the prompt queued inside it.
		expect(groupConversationByTurn(partial).map((group) => group.turnId)).toEqual(["t1", "t2"]);

		// Read as a whole history, the same events would put t1 after t2's prompt.
		const whole = cloudConversationSnapshot(session(), events);
		expect(whole.hasMoreBefore).toBe(false);
		expect(groupConversationByTurn(whole).map((group) => group.turnId)).toEqual(["t2", "t1"]);
	});
});

describe("a Cloud V2 orchestrator's chat", () => {
	it("shows what it told the user, with or without a turn, and hides the turns that woke it", () => {
		const told = (id: string, text: string) => ({ activity: { id, kind: "system", summary: text, detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text } } } });
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "hello", origin: "automation", clientMessageId: "orchestrator-greeting:1", text: "Say hello" }),
			event("chat.assistant_delta", { turnId: "hello", itemId: "a", text: "Hi, I'm QA." }),
			event("chat.turn_completed", { turnId: "hello" }),
			event("chat.user_message", { turnId: "wake", origin: "automation", text: "Worker finished" }),
			event("chat.assistant_delta", { turnId: "wake", itemId: "b", text: "Noted for myself." }),
			event("chat.activity", { turnId: "wake", ...told("m1", "The run passed.") }),
			event("chat.turn_completed", { turnId: "wake" }),
			event("chat.activity", told("m2", "Two PRs wait on you.")),
			event("chat.activity", told("m2", "Two PRs wait on you.")),
		].map((item, index) => ({ ...item, sequence: index + 1 })));
		const shown = orchestratorV2Items(snapshot.items, snapshot.turns);
		expect(shown.map((item) => orchestratorMessageOf(item)?.text ?? (item.kind === "message" ? item.text : item.summary))).toEqual(["Hi, I'm QA.", "The run passed.", "Two PRs wait on you."]);
	});

	it("shows a message relayed from another chat, as nobody's own, and the reply to it", () => {
		const relayed = (clientMessageId: string) => cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t", origin: "automation", clientMessageId, senderLabel: "Another chat", displayText: "@QA is it ready?", text: "[Passed on by Orchestrator] @QA is it ready?" }),
			event("chat.assistant_delta", { turnId: "t", itemId: "a", text: "It is." }),
			event("chat.turn_completed", { turnId: "t" }),
		].map((item, index) => ({ ...item, sequence: index + 1 })));
		const { items, turns } = relayed("orchestrator-mention:1");
		expect(orchestratorV2Items(items, turns).map((item) => item.kind === "message" ? [item.text, item.origin, item.senderLabel] : item.summary)).toEqual([["@QA is it ready?", "automation", "Another chat"], ["It is.", "provider", undefined]]);
		const wake = relayed("wake:1");
		expect(orchestratorV2Items(wake.items, wake.turns)).toEqual([]);
	});

	it("shows what a mentioned orchestrator answered, and nothing it can't read", () => {
		const reply = (id: string, botReply: unknown) => event("chat.activity", { activity: { id, kind: "system", summary: "", detail: { event: "bot_reply", botReply } } });
		const base = { name: "Nova", projectId: "p2", sessionId: "s2", mention: "m1" };
		const snapshot = cloudConversationSnapshot(session(), [
			reply("1", { ...base, status: "needs_input", text: "Nova is waiting." }),
			reply("2", { ...base, status: "answered", text: "It is ready." }),
			reply("3", { ...base, mention: "m2", status: "answered", text: "", private: true }),
			reply("4", { ...base, mention: "m3", sessionId: "", status: "failed", text: "", reason: "not_delivered" }),
			reply("5", { ...base, mention: "m4", status: "surprise", text: "?" }),
			reply("6", { ...base, name: "", mention: "m5", status: "answered", text: "?" }),
		].map((item, index) => ({ ...item, sequence: index + 1 })));
		const shown = readableConversationItems(snapshot, undefined, true).map((item) => item.kind === "activity" ? item.detail?.botReply : undefined);
		expect(shown).toEqual([
			{ ...base, status: "answered", text: "It is ready." },
			{ ...base, mention: "m2", status: "answered", text: "", private: true },
			{ ...base, mention: "m3", sessionId: "", status: "failed", text: "", reason: "not_delivered" },
		]);
	});

	it("shows the reply to an earlier question's answer that joined a wake", () => {
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "ask", origin: "human", text: "Pick a database" }),
			event("chat.input_requested", { turnId: "ask", requestId: "q1", async: true, mode: "form", message: "Which database?", schema: { type: "object", properties: { question_0: { type: "string", enum: ["Postgres", "SQLite"] } } } }),
			event("chat.turn_completed", { turnId: "ask" }),
			event("chat.user_message", { turnId: "wake", origin: "automation", text: "Worker finished" }),
			event("chat.assistant_delta", { turnId: "wake", itemId: "a", text: "Noted for myself." }),
			event("chat.input_resolved", { turnId: "ask", requestId: "q1", action: "accept", content: { question_0: "Postgres" } }),
			event("chat.turn_steered", { turnId: "wake", text: "Which database?: Postgres", clientMessageId: "input-answer:q1" }),
			event("chat.assistant_delta", { turnId: "wake", itemId: "b", text: "Postgres it is." }),
			event("chat.turn_completed", { turnId: "wake" }),
		].map((item, index) => ({ ...item, sequence: index + 1 })));
		const shown = orchestratorV2Items(readableConversationItems(snapshot, undefined, true), snapshot.turns, true, snapshot.items);
		expect(shown.map((item) => item.kind === "message" ? item.text : item.activityKind)).toEqual(["Pick a database", "user_input", "system", "Postgres it is."]);
	});
});

describe("where an orchestrator's question card sits when nothing waits for its answer", () => {
	const schema = { type: "object", properties: { question_0: { type: "string", enum: ["Tea", "Coffee"] } } };
	const prompt = (turnId: string, text: string, origin = "human") => [event("chat.user_message", { turnId, origin, text }), event("chat.turn_started", { turnId })];
	const reply = (turnId: string, itemId: string, text: string) => event("chat.assistant_delta", { turnId, itemId, text });
	const ask = (turnId: string, requestId = "q1") => event("chat.input_requested", { turnId, requestId, mode: "form", message: "Which drink?", schema, async: true });
	const answer = (turnId: string, requestId = "q1") => event("chat.input_resolved", { turnId, requestId, action: "accept", content: { question_0: "Tea" } });
	const end = (turnId: string) => event("chat.turn_completed", { turnId });
	const numbered = (events: CloudClientEvent[]) => events.map((item, index) => ({ ...item, sequence: index + 1 }));
	const groupsOf = (events: CloudClientEvent[], { kind = "orchestrator", partial = false, seams }: { kind?: string; partial?: boolean; seams?: PageSeams } = {}) => {
		const snapshot = cloudConversationSnapshot({ ...session(), kind } as CloudSession, events, { partial });
		const readable = readableConversationItems(snapshot, undefined, true);
		const items = kind === "orchestrator" ? orchestratorV2Items(readable, snapshot.turns, true, snapshot.items) : readable;
		const next = nextPageSeams(seams ?? { seams: new Set() }, items);
		const groups = groupConversationByTurn(snapshot, items, next.seams);
		const rowsOf = groups.map((group) => group.items.map((item) => item.kind === "message" ? item.text : item.activityKind === "user_input" ? `card ${item.status}` : item.summary));
		return { groups: rowsOf, rows: rowsOf.flat(), keys: groups.map((group) => group.key), seams: next };
	};
	const held = [...prompt("t1", "Order"), reply("t1", "a", "Let me ask."), ask("t1"), answer("t1"), reply("t1", "b", "Tea.")];

	it("places the answer after intervening messages and ahead of the reply on replay", () => {
		const events = numbered([...held.slice(0, 4), ...prompt("other", "Also check the price").slice(0, 1), ...held.slice(4), end("t1"), end("other")]);
		expect(groupsOf(events).rows).toEqual(["Order", "Let me ask.", "card resolved", "Also check the price", "Tea", "Tea."]);
	});

	it("shows one answer while a queued message becomes a steer, including a reconnect between events", () => {
		const message = { text: "Tea", clientMessageId: "input-answer:q1" };
		const steer = { ...message, turnId: "t1", queuedTurnId: "next" };
		const events = numbered([...held.slice(0, 4), event("chat.user_message", { ...message, turnId: "next" }),
			event("chat.turn_steer_requested", steer), answer("t1"), event("chat.turn_steered", steer),
			event("chat.turn_interrupted", { turnId: "next", reason: "steered" })]);
		for (let length = 5; length <= events.length; length++) {
			const snapshot = cloudConversationSnapshot(session(), events.slice(0, length), { now: 0 });
			const rows = [...readableConversationItems(snapshot), ...queuedConversationMessages(snapshot).map(({ message }) => message)];
			expect(rows.filter((item) => answeredQuestionRequestId(item) === "q1"), String(length)).toHaveLength(1);
		}
	});

	it("keeps a repeated resolution and a reused reply id from moving the answer", () => {
		const events = numbered([...held.slice(0, 5), answer("t1"), reply("t1", "a", "Here you go."), end("t1")]);
		expect(groupsOf(events).rows).toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Here you go."]);
	});

	it("keeps an answered card before the reply in the turn that asked", () => {
		const later = [end("t1"), ...prompt("t2", "Thanks"), reply("t2", "c", "Welcome."), end("t2")];
		expect(groupsOf(numbered(held)).rows).toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Tea."]);
		expect(groupsOf(numbered([...held, ...later])).rows).toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Tea.", "Thanks", "Welcome."]);
		expect(groupsOf(numbered([...held, ask("t1", "q2"), answer("t1", "q2"), reply("t1", "c", "Noted."), end("t1")])).rows)
			.toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Tea.", "card resolved", "Tea", "Noted."]);
	});

	it("draws an open card where it was asked and answers it in place", () => {
		const open = [...prompt("t1", "Order"), ask("t1"), reply("t1", "a", "Tell me when ready."), end("t1")];
		const before = groupsOf(numbered(open));
		const after = groupsOf(numbered([...open, ...prompt("t2", "Tea"), answer("t1"), reply("t2", "b", "Tea it is.")]));
		expect(before.groups).toEqual([["Order", "card pending", "Tell me when ready."]]);
		expect(after.groups).toEqual([["Order", "card resolved", "Tell me when ready."], ["Tea", "Tea it is."]]);
		expect(after.keys.slice(0, 1)).toEqual(before.keys);
	});

	it("asks the newest open card in the chat, and holds up neither its turn nor the live row", () => {
		const running = cloudConversationSnapshot({ ...session(), kind: "orchestrator" } as CloudSession, numbered([...prompt("t1", "Order"), ask("t1"), ask("t1", "q2")]));
		expect(questionInChat(running, true)?.requestId).toBe("q2");
		expect(waitsOnReader(running.items)).toBe(false);
	});

	it("shows what a wake wrote after its question once that is answered, under a card that stays put", () => {
		const open = [...prompt("w", "Worker finished", "automation"), ask("w"), reply("w", "a", "Trains run hourly."), end("w")];
		const before = groupsOf(numbered(open));
		const after = groupsOf(numbered([...open, ...prompt("t2", "Tea"), answer("w"), reply("t2", "b", "Tea it is.")]));
		expect(before.groups).toEqual([["card pending"]]);
		expect(after.groups).toEqual([["card resolved", "Trains run hourly."], ["Tea", "Tea it is."]]);
		expect(after.keys[0]).toBe(before.keys[0]);
	});

	it("marks what came from Slack and shows what was sent there, also in a turn that woke it", () => {
		const sent = (id: string, to: string) => ({ activity: { id, kind: "system", summary: "Sent", detail: { event: "slack_sent", slackSent: { to, text: "It works" } } } });
		const snapshot = cloudConversationSnapshot(session(), [
			event("chat.user_message", { turnId: "t1", text: "is it out?", slackNote: "[Sent to you in Slack]", slackPlace: "me", clientMessageId: "slack-message:b:D1:1" }),
			event("chat.user_message", { turnId: "t2", text: "and now?", slackPlace: "#dev", clientMessageId: "slack-message:b:C1:2" }),
			event("chat.turn_steered", { turnId: "t1", queuedTurnId: "t2", text: "and now?", clientMessageId: "key" }),
			event("chat.activity", { turnId: "t1", ...sent("s1", "#dev") }),
			event("chat.user_message", { turnId: "wake", origin: "automation", text: "Daily report is due" }),
			event("chat.activity", { turnId: "wake", ...sent("s2", "me") }),
			event("chat.activity", { turnId: "wake", activity: { id: "n1", kind: "system", summary: "Not in Slack yet", detail: { event: "slack_needed" } } }),
			event("chat.turn_completed", { turnId: "wake" }),
		]);
		const shown = orchestratorV2Items(snapshot.items, snapshot.turns, true);
		const wake = shown.filter((item) => item.turnId === "wake");
		expect(wake.map((item) => item.kind === "activity" && item.detail?.event)).toEqual(["slack_sent", "slack_needed"]);
		expect(isBareOrchestratorTurn(wake)).toBe(true);
		expect(shown.filter(isFromSlack).map((item) => item.kind === "message" ? item.text : item.detail?.text)).toEqual(expect.arrayContaining(["is it out?", "and now?"]));
		const from = shown.flatMap((item) => fromSlackLabel(item) ?? []);
		expect(from).toEqual(expect.arrayContaining(["From a Slack direct message · answers go there too", "From #dev in Slack · answers go there too"]));
		expect(shown.flatMap((item) => slackSentIn(item) ?? [])).toEqual([{ to: "#dev", text: "It works" }, { to: "me", text: "It works" }]);
	});

	it("leaves what a wake wrote after ask_user gave up waiting to the daemon's tell, even once it is answered", () => {
		const gaveUp = event("chat.activity", { turnId: "w", activity: { id: "tool", kind: "mcp_tool", status: "completed", summary: "ao: ask_user", detail: { content: [{ type: "content", content: { type: "text", text: "The user has not answered yet." } }] } } });
		const told = event("chat.activity", { turnId: "w", activity: { id: "m", kind: "system", summary: "Trains run hourly.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Trains run hourly." } } } });
		const wake = [...prompt("w", "Worker finished", "automation"), ask("w"), gaveUp, reply("w", "a", "Which drink? Trains run hourly."), told, end("w")];
		expect(groupsOf(numbered(wake)).rows).toEqual(["card pending", "ao: ask_user", "Trains run hourly."]);
		expect(groupsOf(numbered([...wake, ...prompt("t2", "Tea"), answer("w")])).rows).toEqual(["card resolved", "ao: ask_user", "Trains run hourly.", "Tea"]);
	});

	it("keeps the order and the loaded rows' keys when an older page brings the start of the turn", () => {
		const events = numbered([...held, end("t1")]);
		for (let from = 1; from < held.length; from++) {
			const page = groupsOf(events.slice(from), { partial: true });
			const full = groupsOf(events, { seams: page.seams });
			expect(full.rows).toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Tea."]);
			expect(full.keys.slice(-page.keys.length)).toEqual(page.keys);
		}
	});

	it("places the answer in sequence in a worker chat too", () => {
		expect(groupsOf(numbered(held), { kind: "worker" }).rows).toEqual(["Order", "Let me ask.", "card resolved", "Tea", "Tea."]);
	});
});

describe("the model a cloud session runs", () => {
	const base = { id: "s", orgId: "o", projectId: "p", kind: "worker", harness: "claude-code", displayName: "", branch: "", mode: "trusted", interfaceMode: "chat", activityState: "idle", status: "idle", runtimeConnected: true, isTerminated: false, createdAt: "", updatedAt: "" } as CloudSession;

	it("is its current model: a Chat pick made anywhere, not only the one it launched with", () => {
		expect(cloudSessionModel({ ...base, model: "opus", currentModel: "sonnet" })).toBe("sonnet");
		expect(cloudSessionModel({ ...base, model: "", currentModel: "opus" })).toBe("opus");
	});

	it("is the agent's default when the current model is empty, whatever it launched with", () => {
		expect(cloudSessionModel({ ...base, model: "opus", currentModel: "" })).toBeUndefined();
		expect(cloudSessionModel({ ...base, currentModel: "default" })).toBeUndefined();
	});

	it("is Auto for Grok, a model of its own whose id is default", () => {
		expect(cloudSessionModel({ ...base, harness: "grok", currentModel: "default" })).toBe("default");
		expect(cloudSessionModel({ ...base, harness: "grok", currentModel: "" })).toBeUndefined();
	});

	it("is the launch model from a control plane that predates currentModel", () => {
		expect(cloudSessionModel({ ...base, model: "opus" })).toBe("opus");
		expect(cloudSessionModel({ ...base, model: " " })).toBeUndefined();
		expect(cloudSessionModel(base)).toBeUndefined();
	});
});

describe("prompt authors in a shared session", () => {
	it("names a prompt someone else sent, never the reader's own", () => {
		expect(promptAuthorName({ authorUserId: "ann", authorName: " Ann " }, "me")).toBe("Ann");
		expect(promptAuthorName({ authorUserId: "me", authorName: "Me" }, "me")).toBeUndefined();
		expect(promptAuthorName({ authorUserId: "ann", authorName: "Ann" }, undefined)).toBeUndefined();
		expect(promptAuthorName({ authorUserId: "ann", authorName: "" }, "me")).toBeUndefined();
		expect(promptAuthorName({ text: "hi" }, "me")).toBeUndefined();
	});

	it("puts the name on the prompt's message", () => {
		sequence = 0;
		const events = [
			event("chat.user_message", { turnId: "t1", text: "Theirs", authorUserId: "ann", authorName: "Ann" }),
			event("chat.turn_completed", { turnId: "t1" }),
			event("chat.user_message", { turnId: "t2", text: "Mine", authorUserId: "me", authorName: "Me", senderSessionId: "parent", senderProjectId: "project", senderDisplayName: "Orchestrator" }),
		];
		const snapshot = cloudConversationSnapshot(session(), events, { viewerUserId: "me" });
		const prompts = snapshot.items.flatMap((item) => item.kind === "message" && item.role === "user" ? [[item.text, item.authorName]] : []);
		expect(prompts).toEqual([["Theirs", "Ann"], ["Mine", undefined]]);
		expect(snapshot.items.find((item) => item.kind === "message" && item.text === "Mine")).toMatchObject({ senderSessionId: undefined, senderProjectId: undefined, senderDisplayName: undefined });
	});
});

describe("a cloud chat's Fast mode row", () => {
	const models = [
		{ id: "opus", displayName: "Opus", default: true, supportsFast: true },
		{ id: "haiku", displayName: "Haiku", default: false },
	];
	const fastRows = (settings: { model?: string; fastMode?: boolean }) =>
		turnSettingsRows(cloudConversationSnapshot(session(), [], { settings }), models, []).filter((row) => turnSettingTopic(row) === "fast");

	it("shows one switch with the saved choice", () => {
		expect(fastRows({ model: "opus", fastMode: true })).toEqual([expect.objectContaining({ kind: "boolean", enabled: true })]);
		expect(fastRows({ model: "opus" })).toEqual([expect.objectContaining({ kind: "boolean", enabled: false })]);
		expect(fastRows({ model: "haiku" })).toEqual([]);
	});
});

describe("queued messages", () => {
	const queued = () => {
		sequence = 0;
		return [
			event("chat.user_message", { turnId: "run", text: "Long job" }),
			event("chat.turn_started", { turnId: "run" }),
			event("chat.user_message", { turnId: "later", text: "Use staging" }),
		];
	};
	const steerRequest = { turnId: "run", queuedTurnId: "later", text: "Use staging" };

	it("takes a message being steered out of the queue dock until the agent answers, and only so long", () => {
		const base = queued();
		const requested = event("chat.turn_steer_requested", steerRequest);
		const asked = Date.parse(requested.createdAt);
		const steering = cloudConversationSnapshot(session(), [...base, requested], { now: asked + 1_000 });
		expect(steering.turns.find((turn) => turn.id === "later")).toMatchObject({ state: "queued", steering: true });
		expect(queuedConversationMessages(steering)).toEqual([]);
		expect(cloudConversationSnapshot(session(), [...base, requested], { now: asked + 90_000 }).turns.find((turn) => turn.id === "later")?.steering).toBeUndefined();
		const failed = cloudConversationSnapshot(session(), [...base, requested, event("chat.turn_steer_failed", { ...steerRequest, error: "No" })], { now: asked + 1_000 });
		expect(queuedConversationMessages(failed).map((entry) => entry.turnId)).toEqual(["later"]);
	});

	it("drops a message deleted or steered from the queue, keeping one stopped otherwise", () => {
		for (const reason of ["deleted", "steered"]) {
			const snapshot = cloudConversationSnapshot(session(), [...queued(), event("chat.turn_interrupted", { turnId: "later", reason })]);
			expect(snapshot.turns.map((turn) => turn.id)).toEqual(["run"]);
			expect(snapshot.items.some((item) => item.turnId === "later")).toBe(false);
		}
		const stopped = cloudConversationSnapshot(session(), [...queued(), event("chat.turn_interrupted", { turnId: "later" })]);
		expect(stopped.turns.find((turn) => turn.id === "later")?.state).toBe("interrupted");
	});

	it("offers Steer and Delete where the session's organization lists them, to people who can write", () => {
		const org = { id: "o", offering: { features: ["queued-steer", "queued-delete"] } } as Parameters<typeof queuedMessageActions>[0]["activeOrg"];
		const input = { shared: false, orgId: "o", activeOrg: org, organizations: [], canWrite: true };
		expect(queuedMessageActions(input)).toMatchObject({ steer: true, delete: true });
		expect(queuedMessageActions({ ...input, activeOrg: { id: "o", offering: { features: ["queued-delete"] } } as typeof org })).toMatchObject({ steer: false, delete: true });
		expect(queuedMessageActions({ ...input, activeOrg: { id: "other" } as typeof org, organizations: [org!] })).toMatchObject({ steer: true, delete: true });
		expect(queuedMessageActions({ ...input, canWrite: false })).toMatchObject({ steer: false, delete: false });
		expect(queuedMessageActions({ ...input, shared: true })).toMatchObject({ steer: false, delete: false });
	});
});

it("shows the Cloud model fallback as a system notice, with plan and general wording", () => {
	const notice = (payload: Record<string, unknown>) => cloudConversationSnapshot(session({ harness: "agy" }), [event("session.model_unavailable", payload)]);
	const plan = notice({ model: "Gemini 4 Neon", usedModel: "Gemini 4 Hydrogen", harness: "agy", reason: "plan" });
	expect(plan.items).toEqual([expect.objectContaining({ kind: "activity", activityKind: "system", status: "completed",
		summary: "Gemini 4 Neon isn't on your Google plan. Running Gemini 4 Hydrogen instead.", detail: { event: "session.model_unavailable" } })]);
	for (const payload of [{ model: "Gemini 4 Neon", reason: "plan" }, { model: "Gemini 4 Neon", usedModel: "Gemini 4 Hydrogen" }]) {
		expect(notice(payload).items[0]).toMatchObject({ summary: "Gemini 4 Neon isn't available to your AGY account in the cloud, so this session uses the default model." });
	}
	expect(notice({ model: " ", usedModel: "Gemini 4 Hydrogen", reason: "plan" }).items).toEqual([]);
	expect(cloudConversationSnapshot(session(), []).items).toEqual([]);
});

for (const harness of ["claude-code", "codex", "opencode"]) {
	for (const replay of cloudConversationReplayCases) {
		it(`shared Cloud replay: ${harness}: ${replay.name}`, () => {
			const snapshot = cloudConversationSnapshot(session({ id: "shared-chat", harness }), replay.events);
			expect(snapshot.items.flatMap((item) => (item.kind === "message" && item.role === "assistant" ? [item.text] : []))).toEqual(replay.texts);
			if ("itemCount" in replay && replay.itemCount !== undefined) expect(snapshot.items).toHaveLength(replay.itemCount);
			if (replay.activity) {
				const activity = snapshot.items.find((item) => item.kind === "activity" && item.providerItemId);
				expect(activity).toMatchObject({ status: replay.activity.status });
				if ("text" in replay.activity) expect(activity?.kind === "activity" && activity.detail?.text).toBe(replay.activity.text);
			}
		});
	}
}
