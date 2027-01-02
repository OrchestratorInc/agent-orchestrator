/**
 * The orchestrator chat draws a spawned worker as a row in a spawn tree under its
 * turn until it answers, and worker traffic as rows. These pin what a reader keeps when it does:
 * a quiet reply still copies and rolls back, a reply that asks something stays a
 * full reply, and a turn with no reply still shows its work.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import { toSnapshot } from "./CloudSessionChatSurface";
import { daemonTurnIds } from "./background-turns";
import { botChatItems } from "../../lib/bot-chat";
import { ChatLinkProvider, useChatLinkWorkspaces } from "./ChatMarkdown";
import { BotEraLook, BubbleReplies, ChatBotIdentity, formatMessageTimestamp, formatTime, LiveWorkingMarkOverride } from "./ChatTimelineItems";
import type { SubagentPanelHost } from "./SubagentPanel";
import { AgentProse, usePlainReferences } from "./WorkerUpdates";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { chatFixtureEmpty } from "../../lib/chat-fixture";
import { clientForSessionHost } from "../../lib/host-clients";
import type { ConversationActivity, ConversationItem, ConversationMessage, ConversationSnapshot, ConversationTurn, OrchestratorMessageDetail } from "../../types/conversation";
import type { CloudCpClientEvent } from "../../lib/cloud-cp";
import type { WorkspaceSession, WorkspaceSummary } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";

const at = (minute: number) => `2026-10-22T03:${String(minute).padStart(2, "0")}:00Z`;

function automation(turnId: string, minute: number, text: string): ConversationMessage {
	return {
		kind: "message", id: `${turnId}-report`, turnId, sequence: minute * 10, revision: 0, role: "user", origin: "automation",
		streaming: false, createdAt: at(minute), text,
	};
}

const report = (turnId: string, minute: number, entry: string) =>
	automation(turnId, minute, `Reports since your previous turn:\n\n${entry}`);

function command(turnId: string, minute: number, text: string): ConversationActivity {
	return {
		kind: "activity", id: `${turnId}-command`, turnId, sequence: minute * 10 + 1, revision: 0, activityKind: "command",
		status: "completed", summary: text, detail: { command: text, output: "ok" }, createdAt: at(minute),
	};
}

function reply(turnId: string, minute: number, text: string): ConversationMessage {
	return {
		kind: "message", id: `${turnId}-reply`, turnId, sequence: minute * 10 + 2, revision: 0, role: "assistant", origin: "provider",
		streaming: false, createdAt: at(minute), text,
	};
}

function snapshot(items: ConversationItem[], turnState: "completed" | "running" = "completed"): ConversationSnapshot {
	const turnIds = [...new Set(items.map((item) => item.turnId).filter((id): id is string => Boolean(id)))];
	return {
		...chatFixtureEmpty,
		latestSequence: Math.max(...items.map((item) => item.sequence)),
		turns: turnIds.map((id) => ({
			id, state: turnState, providerTurnId: `provider-${id}`,
			requestedAt: items.find((item) => item.turnId === id)!.createdAt,
			completedAt: turnState === "completed" ? items.filter((item) => item.turnId === id).at(-1)!.createdAt : undefined,
		})),
		items,
	};
}

function renderOrchestrator(items: ConversationItem[], onRollback = vi.fn(), workspaces: WorkspaceSummary[] = [], sessionRole: "orchestrator" | "worker" = "orchestrator", turnState: "completed" | "running" = "completed", onSessionLinkOpen?: (url: string) => void, subagentPanel?: SubagentPanelHost, bubbles = false) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, workspaces);
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<BubbleReplies.Provider value={bubbles}>
					<ChatWorkspace snapshot={snapshot(items, turnState)} sessionRole={sessionRole} onRollback={onRollback} onSessionLinkOpen={onSessionLinkOpen} subagentPanel={subagentPanel} />
				</BubbleReplies.Provider>
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return onRollback;
}

describe("orchestrator worker updates", () => {
	const worker = (overrides: Record<string, unknown> = {}) => [{
		id: "proj", name: "proj", path: "/tmp/proj",
		sessions: [{ id: "proj-288", workspaceId: "proj", title: "Audit usage", provider: "codex", kind: "worker", status: "idle", prs: [], ...overrides }],
	}] as unknown as WorkspaceSummary[];
	const spawnCommand = (id = "proj-288", status: ConversationActivity["status"] = "completed"): ConversationActivity => ({
		...command("t1", 1, "ao spawn --project proj --name 'Audit usage'"),
		status,
		detail: { command: "ao spawn --project proj --name 'Audit usage'", ...(status === "completed" ? { output: `spawned session ${id} "Audit usage" (idle)` } : {}) },
	});
	// The daemon files the spawn under the turn whose command ran it, as soon as the session exists.
	const spawnRecord = (id = "proj-288", turnId: string | undefined = "t1", sequence = 12, status: ConversationActivity["status"] = "completed"): ConversationActivity => ({
		kind: "activity", id: `ao-action:session.spawned:${id}`, turnId, sequence, revision: 0, activityKind: "ao_action",
		status, summary: "Spawned an agent", createdAt: at(1),
		detail: { action: "session.spawned", operationId: id, targetSessionId: id },
	});
	const startedReply = { ...reply("t1", 1, "Worker started."), sequence: 13 };

	it("shows a recorded spawn as one spawn tree row under the turn's reply, outside Worked for", async () => {
		const openSession = vi.fn();
		renderOrchestrator([automation("t1", 1, "Check current usage."), spawnCommand(), spawnRecord(), startedReply], vi.fn(), worker(), "orchestrator", "completed", openSession);

		const row = screen.getByTestId("spawned-agent");
		expect(screen.getAllByTestId("spawned-agent")).toHaveLength(1);
		expect(screen.getByText("Worker started.").compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		// The reply's copy row closes the turn, under the tree.
		expect(row.compareDocumentPosition(screen.getByRole("button", { name: "Copy message as markdown" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Spawned \d agents?/ })).not.toBeInTheDocument();
		// A reply arrow in place of the fork icon, and the worker's agent logo.
		expect(row.querySelector("svg.icon-corner-down-right")).not.toBeNull();
		expect(row.querySelector("svg.icon-split")).toBeNull();
		expect(within(row).getByRole("img", { name: "codex" })).toBeInTheDocument();
		// Logo, name and state are the session's link; the arrow stays outside it.
		const link = within(row).getByRole("link", { name: /Audit usage/ });
		expect(link).toHaveAttribute("href", "ao://sessions/proj/proj-288");
		expect(link.querySelector("svg.icon-corner-down-right")).toBeNull();
		const idle = within(row).getByText("Idle");
		expect(idle.parentElement?.querySelector('[data-testid="lattice-loader"]')).toBeNull();
		await userEvent.click(link);
		expect(openSession).toHaveBeenCalledWith("ao://sessions/proj/proj-288");
	});

	it.each([["a worker's", false], ["a bot's", true]])("opens a worker %s chat spawned in its own session, not in the Subagents tab", async (_chat, bubbles) => {
		const openSession = vi.fn();
		const panel = { container: null, reveal: vi.fn(), onAvailableChange: vi.fn() };
		renderOrchestrator([
			automation("t1", 1, "Check current usage."), spawnRecord(),
			{ ...startedReply, text: "Started [the audit](ao://sessions/proj/proj-288)." },
		], vi.fn(), worker({ activity: { state: "active" } }), "worker", "completed", openSession, panel, bubbles);

		expect(screen.queryByTestId("subagent-team")).not.toBeInTheDocument();
		expect(panel.onAvailableChange).not.toHaveBeenCalledWith(true);
		expect(screen.getByTestId("spawned-agent")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("link", { name: /Audit usage/ }));
		await userEvent.click(screen.getByRole("link", { name: /the audit/ }));
		expect(openSession.mock.calls).toEqual([["ao://sessions/proj/proj-288"], ["ao://sessions/proj/proj-288"]]);
		expect(panel.reveal).not.toHaveBeenCalled();
	});

	it("keeps the card of a worker a bot's chat spawned after it answers", () => {
		renderOrchestrator([
			automation("t1", 1, "Check current usage."), spawnRecord(), startedReply,
			report("t2", 3, "[done] [Audit usage](ao://sessions/proj/proj-288)\nFound 9 issues."),
			reply("t2", 4, "Noted."),
		], vi.fn(), worker(), "worker", "completed", undefined, undefined, true);
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("Audit usage");
	});

	it("marks a bot chat's worker card with the worker's state beside its name", () => {
		renderOrchestrator([automation("t1", 1, "Check current usage."), spawnRecord(), startedReply], vi.fn(), worker({ status: "working" }), "worker", "completed", undefined, undefined, true);
		const card = screen.getByTestId("spawned-agent");
		expect(card).toHaveTextContent(/^Audit usage, Working$/);
		expect(card.querySelector('[data-worker-state="working"]')).not.toBeNull();
	});

	it("draws a mentioned bot's later answer below the reply the turn already gave", () => {
		const answer: ConversationActivity = {
			kind: "activity", id: "bot", turnId: "t1", sequence: 13, revision: 0, activityKind: "system", status: "completed", createdAt: at(2),
			summary: "Found it.", detail: { event: "bot_reply", botReply: { name: "Bo", projectId: "web", sessionId: "web-1", status: "answered", text: "Found it." } },
		};
		renderOrchestrator([human("t1", 1, "Ask Bo."), reply("t1", 1, "Passed on."), answer], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getByText("Passed on.").compareDocumentPosition(screen.getByText("Found it."))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	});

	it("replaces a mentioned bot's working notice with its answer, and draws a failure as one line rather than its message", () => {
		const notice = (id: string, sequence: number, name: string, status: "working" | "answered" | "failed", text: string): ConversationActivity => ({
			kind: "activity", id, turnId: "t1", sequence, revision: 0, activityKind: "system", status: "completed", createdAt: at(2),
			summary: text, detail: { event: "bot_reply", botReply: { name, projectId: name, sessionId: `${name}-1`, status, text, mention: name } },
		});
		renderOrchestrator([
			human("t1", 1, "Ask Bo and Dee."),
			notice("bo-working", 2, "Bo", "working", "Bo is working on it."),
			notice("dee-working", 3, "Dee", "working", "Dee is working on it."),
			reply("t1", 1, "Passed on."),
			notice("bo-final", 13, "Bo", "answered", "Found it."),
		], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getAllByText("Working on it…")).toHaveLength(1);
		expect(screen.getByText("Passed on.").compareDocumentPosition(screen.getByText("Working on it…"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(screen.getByText("Found it.")).toBeInTheDocument();
		cleanup();

		renderOrchestrator([human("t1", 1, "Ask Dee."), notice("dee-final", 4, "Dee", "failed", "Dee could not answer: its turn failed. 500")], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getByText("Dee didn't answer")).toBeInTheDocument();
		expect(screen.queryByText(/its turn failed/)).not.toBeInTheDocument();
		cleanup();

		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<BubbleReplies.Provider value>
						<ChatWorkspace
							snapshot={{
								...chatFixtureEmpty, latestSequence: 30,
								items: [human("t1", 1, "Work on it."), human("t2", 2, "@Bo look too."), { ...notice("bo-final", 30, "Bo", "answered", "Found it."), turnId: "t2" }],
								turns: [
									{ id: "t1", state: "running", providerTurnId: "provider-t1", requestedAt: at(1) },
									{ id: "t2", state: "queued", requestedAt: at(2) },
								],
							}}
							sessionRole="orchestrator"
						/>
					</BubbleReplies.Provider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("Found it.")).toBeInTheDocument();
	});

	it("says a mentioned bot answered in a chat not everyone here can open, or that it never got the message", () => {
		const settled = (extra: object): ConversationActivity => ({
			kind: "activity", id: "bot", turnId: "t1", sequence: 13, revision: 0, activityKind: "system", status: "completed", createdAt: at(2),
			summary: "", detail: { event: "bot_reply", botReply: { name: "Nova", projectId: "p-nova", sessionId: "", status: "answered", text: "", mention: "m1", ...extra } },
		});
		renderOrchestrator([human("t1", 1, "@Nova ready?"), reply("t1", 1, "Passed on."), settled({ sessionId: "s-nova", private: true })], vi.fn(), [], "worker");
		expect(screen.getByText("Nova answered in its own chat, which not everyone here can open")).toBeInTheDocument();
		cleanup();
		renderOrchestrator([human("t1", 1, "@Nova ready?"), reply("t1", 1, "Passed on."), settled({ status: "failed", reason: "not_delivered" })], vi.fn(), [], "worker");
		expect(screen.getByText("Not delivered to Nova")).toBeInTheDocument();
	});

	it("draws a message relayed from another chat, and its answer, as a turn someone asked for", () => {
		const relayed = { ...automation("t1", 1, "@Nova ready?"), clientMessageId: "orchestrator-mention:1", senderLabel: "Another chat" };
		renderOrchestrator([relayed, reply("t1", 1, "Ready.")], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getByText("Another chat")).toBeInTheDocument();
		expect(screen.getByText("Ready.")).toBeInTheDocument();
		expect(daemonTurnIds(snapshot([relayed, reply("t1", 1, "Ready.")]))).toEqual(new Set());
		cleanup();
		// Named by the chat it came from, it still isn't a worker's message to fold away.
		const named = { ...relayed, senderLabel: "Ann · Web", senderDisplayName: "Ann · Web", senderSessionId: "s-web", senderProjectId: "p-web" };
		renderOrchestrator([named, reply("t1", 1, "Ready.")], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getByText("Ann · Web")).toBeInTheDocument();
		expect(screen.getByText("Ready.")).toBeInTheDocument();
		expect(screen.queryByText(/background update/)).not.toBeInTheDocument();
		cleanup();
		renderOrchestrator([{ ...relayed, text: "AO TASK TITLE UPDATE @Nova" }, command("t1", 1, 'ao session rename w-1 "Hidden"'), reply("t1", 2, "Ready.")], vi.fn(), [], "orchestrator", "completed", undefined, undefined, true);
		expect(screen.getByText("Another chat")).toBeInTheDocument();
		// Only AO Cloud's own copy: a person's message can't take the form, and any other automated prompt stays a wake.
		expect(daemonTurnIds(snapshot([{ ...relayed, clientMessageId: "wake:1" }, reply("t1", 1, "Ready.")]))).toEqual(new Set(["t1"]));
	});

	it("names a worker the session list does not have from its spawn record", () => {
		const record = { ...spawnRecord(), detail: { action: "session.spawned", operationId: "proj-288", targetSessionId: "proj-288", displayName: "Audit usage", harness: "codex", href: "ao://sessions/proj/proj-288" } };
		renderOrchestrator([automation("t1", 1, "Check current usage."), record, startedReply]);
		const row = screen.getByTestId("spawned-agent");
		expect(within(row).getByRole("img", { name: "codex" })).toBeInTheDocument();
		expect(within(row).getByRole("link", { name: /Audit usage/ })).toHaveAttribute("href", "ao://sessions/proj/proj-288");
		expect(row).not.toHaveTextContent("proj-288");
	});

	it("marks a hovered row by underlining its name, with no fill behind it", () => {
		renderOrchestrator([automation("t1", 1, "Check current usage."), spawnRecord(), startedReply], vi.fn(), worker());
		const row = screen.getByTestId("spawned-agent");
		const link = within(row).getByRole("link", { name: /Audit usage/ });
		expect(within(link).getByText("Audit usage")).toHaveClass("group-hover:underline");
		expect(`${row.className} ${link.className}`).not.toMatch(/\bhover:bg-|\bbg-/);
		expect(row.querySelector("svg.icon-arrow-up-right")).toBeNull();
	});

	it("draws a recorded spawn outside any turn as the worker's row", () => {
		renderOrchestrator([automation("t1", 1, "Check current usage."), spawnRecord("proj-288", undefined, 2)]);
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("proj-288");
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
	});

	it("draws a spawn filed under a rolled-back turn as the worker's row on its own", () => {
		const action: ConversationActivity = {
			kind: "activity", id: "ao-action:session.spawned:proj-9", turnId: "t2", sequence: 25, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Spawned an agent", createdAt: at(2),
			detail: { action: "session.spawned", operationId: "proj-9", targetSessionId: "proj-9" },
		};
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace
						snapshot={{
							...chatFixtureEmpty, latestSequence: 25,
							items: [automation("t1", 1, "Check usage."), reply("t1", 1, "Checked."), action],
							turns: [
								{ id: "t1", state: "completed", providerTurnId: "provider-t1", requestedAt: at(1), completedAt: at(1) },
								{ id: "t2", state: "completed", providerTurnId: "provider-t2", requestedAt: at(2), completedAt: at(2), rolledBack: true },
							],
						}}
						sessionRole="orchestrator"
					/>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("proj-9");
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
	});

	it("shows the row as soon as the daemon records the spawn, while the turn and its command still run", () => {
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnCommand("proj-288", "running"), spawnRecord()], vi.fn(), [], "orchestrator", "running");
		expect(screen.getByTestId("spawned-agent")).toBeInTheDocument();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
	});

	it("draws a row for a spawn only its command output names, beside a recorded one", () => {
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnCommand("proj-288"), spawnRecord("proj-289"), startedReply]);
		expect(screen.getAllByTestId("spawned-agent").map((row) => row.textContent)).toEqual([
			expect.stringContaining("proj-289"),
			expect.stringContaining("proj-288"),
		]);
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
	});

	it("folds a turn's failed spawn into Worked for, as one failed step", async () => {
		const reason = "The default account is signed out or now holds another login, and no other account is signed in.";
		const cmd = "ao spawn --project proj --name 'background config snapshot'";
		const approval: ConversationActivity = {
			kind: "activity", id: "t1-approval", turnId: "t1", sequence: 11, revision: 0, activityKind: "auto_review", status: "completed",
			summary: cmd, detail: { status: "approved", riskLevel: "medium", command: cmd }, createdAt: at(1),
		};
		const failedCall: ConversationActivity = {
			kind: "activity", id: "t1-spawn", turnId: "t1", sequence: 12, revision: 0, activityKind: "command", status: "failed",
			summary: cmd, detail: { command: cmd, exitCode: 1, output: reason }, createdAt: at(1),
		};
		const failedRecord: ConversationActivity = {
			kind: "activity", id: "ao-action:session.spawned:failed-1", turnId: "t1", sequence: 13, revision: 0, activityKind: "ao_action", status: "failed",
			summary: "Spawned an agent", createdAt: at(1), detail: { action: "session.spawned", operationId: "failed:req-1", error: reason },
		};
		renderOrchestrator([automation("t1", 1, "Check the config."), approval, failedCall, failedRecord, { ...reply("t1", 1, "I couldn't start the check."), sequence: 14 }]);

		// Folded, the turn shows only Worked for and the reply.
		expect(screen.queryByRole("button", { name: /Ran 2 tool calls/ })).not.toBeInTheDocument();
		expect(screen.queryByText(reason)).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^Worked for/ }));
		const run = await screen.findByRole("button", { name: /Ran 2 tool calls/ });
		expect(run).toHaveTextContent("1 failed");
		// The failed step stays inside its run until the run opens.
		expect(screen.queryByRole("button", { name: /Starting\s*background config snapshot\s*failed/ })).not.toBeInTheDocument();
		await userEvent.click(run);
		expect(await screen.findByRole("button", { name: /Starting\s*background config snapshot\s*failed/ })).toBeInTheDocument();
		expect(screen.getByText(reason)).toBeInTheDocument();
	});

	it("keeps a failed spawn as the action row that says so, inside Worked for", async () => {
		renderOrchestrator([automation("t1", 1, "Check current usage."), { ...spawnRecord("", undefined, 2, "failed"), detail: { action: "session.spawned", operationId: "failed:req-1", error: "project not found" } }]);
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /^Worked for/ }));
		expect(await screen.findByText("Spawned an agent")).toBeInTheDocument();
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
	});

	it("drops the row once the worker reports", () => {
		renderOrchestrator([
			automation("t1", 1, "Check current usage."), spawnRecord(), startedReply,
			report("t2", 3, "[done] [Audit usage](ao://sessions/proj/proj-288)\nFound 9 issues across 6 files."),
			reply("t2", 4, "Noted."),
		], vi.fn(), worker());
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
	});

	it("leaves no empty space under the reply once every worker has answered", () => {
		renderOrchestrator([
			automation("t1", 1, "Check current usage."), spawnCommand(), spawnRecord(), startedReply,
			report("t2", 3, "[done] [Audit usage](ao://sessions/proj/proj-288)\nFound 9 issues across 6 files."),
			reply("t2", 4, "Noted."),
		], vi.fn(), worker());
		// The `ao spawn` output still names the worker, but nothing is left to wait on.
		expect(screen.queryByTestId("spawned-agents")).not.toBeInTheDocument();
		expect(document.querySelector("div.mt-2\\.5:empty")).toBeNull();
	});

	it("drops the termination of a worker its row already shows", () => {
		const terminated = { ...spawnRecord("proj-288", undefined, 20), id: "ao-action:session.terminated:proj-288", summary: "Terminated an agent", detail: { action: "session.terminated", operationId: "proj-288:generation:0", targetSessionId: "proj-288" } };
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnRecord(), startedReply, terminated], vi.fn(), worker({ status: "terminated", isTerminated: true }));
		expect(within(screen.getByTestId("spawned-agent")).getByText("Terminated")).toBeInTheDocument();
		expect(screen.queryByText("Terminated an agent")).not.toBeInTheDocument();
	});

	it("shows the kill of a worker that has already answered once, as its call", async () => {
		const terminated = { ...spawnRecord("proj-288", "t3", 52), id: "ao-action:session.terminated:proj-288", summary: "Terminated an agent", detail: { action: "session.terminated", operationId: "proj-288:generation:0", targetSessionId: "proj-288" } };
		renderOrchestrator([
			automation("t1", 1, "Check usage."), spawnRecord(), startedReply,
			report("t2", 3, "[done] [Audit usage](ao://sessions/proj/proj-288)\nFound 9 issues across 6 files."),
			reply("t2", 4, "Noted."),
			automation("t3", 5, "Stop the audit."), command("t3", 5, "ao session kill proj-288"), terminated, { ...reply("t3", 5, "Stopped it."), sequence: 53 },
		], vi.fn(), worker({ status: "terminated", isTerminated: true }));
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		await userEvent.click(screen.getAllByRole("button", { name: /^Worked for/ }).at(-1)!);
		expect(await screen.findByText("Terminated")).toBeInTheDocument();
		// The daemon's record of the same kill would only repeat the call.
		expect(screen.queryByText("Terminated an agent")).not.toBeInTheDocument();
	});

	it("drops the record of a kill when a steer splits the turn between them", async () => {
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", turnId: "t1", sequence: 11, revision: 0, activityKind: "system", status: "completed",
			summary: "Steer", createdAt: at(1), detail: { event: "steer", text: "Also tidy up." },
		};
		const terminated: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-300", turnId: "t1", sequence: 12, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(1),
			detail: { action: "session.terminated", operationId: "proj-300:generation:0", targetSessionId: "proj-300" },
		};
		renderOrchestrator([automation("t1", 1, "Stop the audit."), command("t1", 1, "ao session kill proj-300"), steer, terminated, { ...reply("t1", 1, "Stopped it."), sequence: 13 }]);
		for (const row of screen.getAllByRole("button", { name: /^Worked for/ })) await userEvent.click(row);
		expect(await screen.findByText("Terminated")).toBeInTheDocument();
		expect(screen.queryByText("Terminated an agent")).not.toBeInTheDocument();
	});

	it("names the agent a termination no call in the turn made ended, as its session link", async () => {
		const terminated: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-300", turnId: "t1", sequence: 12, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(1),
			detail: { action: "session.terminated", operationId: "proj-300:generation:0", targetSessionId: "proj-300", displayName: "Audit usage", harness: "claude-code", href: "ao://sessions/proj/proj-300" },
		};
		renderOrchestrator([automation("t1", 1, "Stop the audit."), command("t1", 1, "ao session ls"), terminated, { ...reply("t1", 1, "Stopped it."), sequence: 13 }]);
		await userEvent.click(screen.getByRole("button", { name: /^Worked for/ }));
		await userEvent.click(await screen.findByRole("button", { name: /^Ran 1 tool call/ }));
		expect(await screen.findByText("Terminated an agent")).toBeInTheDocument();
		expect(screen.queryByText("claude-code")).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: /Audit usage/ })).toHaveAttribute("href", "ao://sessions/proj/proj-300");
	});

	it("keeps a termination of a worker this chat did not spawn, and a failed one", () => {
		const terminated = (id: string, sequence: number, status: ConversationActivity["status"]): ConversationActivity => ({
			kind: "activity", id: `ao-action:session.terminated:${id}`, sequence, revision: 0, activityKind: "ao_action",
			status, summary: "Terminated an agent", createdAt: at(1),
			detail: { action: "session.terminated", operationId: `${id}:generation:0`, targetSessionId: id },
		});
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnRecord("proj-288", undefined, 2), terminated("proj-288", 3, "failed"), terminated("proj-300", 4, "completed")]);
		// The failed one says it failed; the other worker has no row to say it ended.
		expect(screen.getByText("Terminated 2 agents")).toBeInTheDocument();
	});

	it("keeps a working worker's row to its state, with the stage the daemon names on its hover card", async () => {
		const workspaces = worker({ status: "working", activity: { state: "active" }, displayStatus: "Fixing CI failures", createdAt: new Date(Date.now() - 90_000).toISOString() });
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnRecord(), startedReply], vi.fn(), workspaces);
		const row = screen.getByTestId("spawned-agent");
		expect(row).toHaveTextContent("Working");
		expect(row).not.toHaveTextContent("1m");
		// One short line per worker: the stage waits on the card.
		expect(row).not.toHaveTextContent("Fixing CI failures");
		await userEvent.hover(within(row).getByRole("link", { name: /Audit usage/ }));
		expect(await screen.findByRole("status", { name: "Audit usage, Fixing CI failures" })).toBeInTheDocument();
	});

	it("says on the hover card why a worker's start failed", async () => {
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnRecord(), startedReply], vi.fn(), worker({ provisionState: "failed", provisionError: "worktree add failed" }));
		const row = screen.getByTestId("spawned-agent");
		expect(row).toHaveTextContent("Start failed");
		expect(row).not.toHaveTextContent("worktree add failed");
		await userEvent.hover(within(row).getByRole("link", { name: /Audit usage/ }));
		expect(await screen.findByText("worktree add failed")).toBeInTheDocument();
	});

	it("does not repeat the state as the stage", () => {
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnRecord(), startedReply], vi.fn(), worker({ status: "working", activity: { state: "active" }, displayStatus: "Working" }));
		expect(within(screen.getByTestId("spawned-agent")).getAllByText(/Working/)).toHaveLength(1);
	});

	it.each([
		["provisioning", { provisionState: "provisioning" }, "Starting", true],
		["active", { status: "working", activity: { state: "active" } }, "Working", true],
		["idle", { status: "idle", activity: { state: "idle" } }, "Idle", false],
		["exited", { status: "exited", activity: { state: "exited" } }, "Exited", false],
		["terminated", { status: "terminated", isTerminated: true }, "Terminated", false],
		["terminated while waiting for input", { status: "terminated", isTerminated: true, activity: { state: "waiting_input" } }, "Terminated", false],
		["failed start", { provisionState: "failed" }, "Start failed", false],
		["status needs input", { status: "needs_input" }, "Needs input", false],
		["PR waiting input", { status: "needs_input", prs: [{ number: 94, state: "open", ci: "pending", review: "pending", mergeability: "unknown" }] }, "Needs input", false],
		["activity waiting input", { activity: { state: "waiting_input" } }, "Needs input", false],
		["activity blocked", { activity: { state: "blocked" } }, "Needs input", false],
		["checking", { statusReadiness: "checking" }, "Checking", false],
		["PR in review", { status: "idle", activity: { state: "idle" }, kanbanColumn: "needs_review", displayStatus: "Needs human review" }, "In review", false],
		["PR ready", { status: "idle", activity: { state: "idle" }, kanbanColumn: "ready", displayStatus: "Mergeable" }, "Ready to merge", false],
		["PR merged", { status: "idle", activity: { state: "idle" }, kanbanColumn: "ready", displayStatus: "Merged" }, "Merged", false],
		["PR with failing CI", { status: "idle", activity: { state: "idle" }, displayStatus: "CI failing" }, "CI failing", false],
		["working with a PR", { status: "working", activity: { state: "active" }, kanbanColumn: "needs_review", displayStatus: "Needs human review" }, "Working", true],
		["unavailable", { statusReadiness: "unavailable" }, "Status unavailable", false],
		["missing", null, "Status unavailable", false],
	] as const)("shows %s child state without a false spinner", (_case, child, label, spinning) => {
		const workspaces = child ? worker(child) : ([{ id: "proj", name: "proj", path: "/tmp/proj", sessions: [] }] as unknown as WorkspaceSummary[]);
		renderOrchestrator([automation("t1", 1, "Check usage."), spawnCommand(), startedReply], vi.fn(), workspaces);
		const line = within(screen.getByTestId("spawned-agent")).getByText(label).parentElement;
		expect(line?.querySelector('[data-testid="lattice-loader"]') !== null).toBe(spinning);
	});

	it("draws a report batch as one line that opens to its rows, and the orchestrator's answer as a normal reply", async () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Check regressions](ao://sessions/proj/proj-288)\nOne strong candidate: #7043\nScreened 58 PRs."),
			command("t1", 1, "gh pr merge 7054"),
			reply("t1", 2, "Merged [#7054](https://github.com/o/r/pull/7054). Close #7043 too?"),
		]);

		const line = screen.getByRole("button", { name: "1 Agent Report" });
		expect(line).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByTestId("worker-update")).not.toBeInTheDocument();
		await userEvent.click(line);
		const row = screen.getByTestId("worker-update");
		expect(row).toHaveTextContent("Check regressions");
		expect(row).toHaveTextContent("One strong candidate: #7043");
		// The line has no date of its own, so a row from before today shows its date.
		expect(within(row).getByText(formatMessageTimestamp(at(1)))).toBeInTheDocument();
		expect(screen.queryByText(/Reports since your previous turn/)).not.toBeInTheDocument();

		expect(screen.queryByTestId("orchestrator-reply")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Worked for/ })).toBeInTheDocument();
		expect(screen.getByText("#7054").closest("[data-chat-message-role]")).toHaveAttribute("data-chat-message-role", "assistant");
	});

	it("opens a subagent's report in an ordinary chat", async () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Review](ao://sessions/proj/proj-9)\nTwo bugs."),
			reply("t1", 2, "Fixed both."),
		], vi.fn(), [], "worker");

		await userEvent.click(screen.getByRole("button", { name: "1 Agent Report" }));
		expect(screen.getByTestId("worker-update")).toHaveTextContent("Two bugs");
	});

	it("keeps an answer that asks the user something as the full reply", () => {
		renderOrchestrator([
			report("t1", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?"),
			command("t1", 1, "ao session logs proj-286"),
			reply("t1", 2, "Checked its logs.\n\nShould it load over the tunnel?"),
		]);

		expect(screen.queryByTestId("orchestrator-reply")).not.toBeInTheDocument();
		expect(screen.getByText("Checked its logs.")).toBeInTheDocument();
		expect(screen.getByText("Should it load over the tunnel?")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Worked for/ })).toBeInTheDocument();
	});

	it("shows the worker's attachments in the receiving chat without its prompt suffix", () => {
		const files = "Attached files (read these files in the workspace for context):\n- .ao/attachments/attachment-a.png\n- .ao/attachments/attachment-b.txt (name \"launch.txt\")";
		renderOrchestrator([
			{ ...automation("t1", 1, `[from proj-187] Ready\n\n${files}`), senderSessionId: "proj-187" },
			reply("t1", 2, "Ready to launch?"),
		]);
		const row = screen.getByTestId("worker-update");
		expect(row).toHaveTextContent("Ready");
		expect(within(row).getByRole("list", { name: "Attached files" }).children).toHaveLength(2);
		expect(within(row).getByTitle("launch.txt")).toBeInTheDocument();
		expect(row).not.toHaveTextContent("read these files");
	});

	it("draws an older worker message that names its sender only in its prefix as a row titled by the session", () => {
		const workspaces = [{
			id: "proj", name: "proj", path: "/tmp/proj",
			sessions: [{ id: "proj-187", workspaceId: "proj", title: "PR 5051 rebase", provider: "codex", kind: "worker", status: "idle", prs: [] }],
		}] as unknown as WorkspaceSummary[];
		renderOrchestrator([
			automation("t1", 1, "[from proj-187] Rebased #5051; disk full during validation, retrying."),
			reply("t1", 2, "Should I free some disk?"),
		], vi.fn(), workspaces);

		const row = screen.getByTestId("worker-update");
		expect(row).toHaveTextContent("PR 5051 rebase");
		expect(row).toHaveTextContent("Rebased #5051");
		expect(row).not.toHaveTextContent("[from");
		expect(within(row).getByRole("link", { name: "PR 5051 rebase" })).toHaveAttribute("href", "ao://sessions/proj/proj-187");
	});

	it("folds AO's task-naming prompt into a row that names the task it produced", async () => {
		renderOrchestrator([
			automation("t1", 1, "AO TASK TITLE UPDATE\nChoose a concise task title from the brief and run:\nao session rename proj-150 \"<title>\""),
			command("t1", 1, 'ao session rename proj-150 "Chat Link Browser"'),
			reply("t1", 2, "Renamed the worker task to **Chat Link Browser**."),
		]);

		await userEvent.click(screen.getByRole("button", { name: /^1 background update/ }));
		expect(screen.getByTestId("background-turn")).toHaveTextContent("New task named Chat Link Browser");
		expect(screen.queryByText(/AO TASK TITLE UPDATE/)).not.toBeInTheDocument();
	});

	it("draws only the reports sent with a human message that still need the user", async () => {
		const envelope = [
			"Reports since your previous turn:", "",
			"[needs_input] [iOS pages](ao://sessions/proj/proj-286)", "Tunnel or loopback?", "",
			"[done] [Menus](ao://sessions/proj/proj-285)", "Menus render.",
		].join("\n");
		const human: ConversationMessage = {
			kind: "message", id: "t1-human", turnId: "t1", sequence: 10, revision: 0, role: "user", origin: "human",
			streaming: false, createdAt: at(1), text: `How is it going?\n\n<ao-worker-reports>\n${envelope}\n</ao-worker-reports>`,
		};
		renderOrchestrator([human, reply("t1", 2, "Both moved.")]);

		expect(screen.getByText("How is it going?")).toBeInTheDocument();
		const line = screen.getByTestId("worker-reports");
		expect(line).toHaveTextContent("1 needs you");
		await userEvent.click(within(line).getByRole("button"));
		expect(screen.getAllByTestId("worker-update")).toHaveLength(1);
		expect(screen.getByText("iOS pages")).toBeInTheDocument();
		expect(screen.queryByText(/Menus/)).not.toBeInTheDocument();
	});

	it("keeps reports a worker's steer carried under that steer after the turn settles", async () => {
		const prompt: ConversationMessage = {
			kind: "message", id: "run-human", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human",
			streaming: false, createdAt: at(1), text: "How are the workers doing?",
		};
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", turnId: "run", sequence: 12, revision: 0, activityKind: "system", status: "completed",
			summary: "Steer", createdAt: at(1), detail: { event: "steer", senderSessionId: "proj-7", senderDisplayName: "Menus", text: "Rebased." },
		};
		const carried = report("t-report", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?");
		// Work before the steer, so the steer arrives mid-turn rather than with the prompt.
		const items: ConversationItem[] = [prompt, { ...command("run", 1, "ao status"), sequence: 11 }, steer, { ...carried, sequence: 13 }, reply("run", 2, "Both moved.")];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace
						snapshot={{
							...chatFixtureEmpty, latestSequence: 22, items,
							// The batched report turn is not among the snapshot's turns, as the daemon sends it.
							turns: [{ id: "run", state: "completed", providerTurnId: "provider-run", requestedAt: at(1), completedAt: at(2) }],
							batchedDeliveries: [{ turnId: "t-report", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
						}}
						sessionRole="orchestrator"
					/>
				</TooltipProvider>
			</QueryClientProvider>,
		);

		await userEvent.click(screen.getByRole("button", { name: /^1 Agent Report/ }));
		expect(screen.getByText("iOS pages")).toBeInTheDocument();
	});

	it("draws a report the user's steer carried while that worker still needs them", () => {
		const prompt: ConversationMessage = {
			kind: "message", id: "run-human", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human",
			streaming: false, createdAt: at(1), text: "How are the workers doing?",
		};
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", turnId: "run", sequence: 12, revision: 0, activityKind: "system", status: "completed",
			summary: "Also check the docs.", createdAt: at(1), detail: { event: "steer", text: "Also check the docs." },
		};
		const carried = report("t-report", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?");
		const items: ConversationItem[] = [prompt, { ...command("run", 1, "ao status"), sequence: 11 }, steer, { ...carried, sequence: 13 }, reply("run", 2, "Both moved.")];
		renderSnapshot({
			...chatFixtureEmpty, latestSequence: 22, items,
			turns: [{ id: "run", state: "completed", providerTurnId: "provider-run", requestedAt: at(1), completedAt: at(2) }],
			batchedDeliveries: [{ turnId: "t-report", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
		});

		expect(screen.getByTestId("worker-reports")).toHaveTextContent("1 needs you");
	});

	const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
	const turn = (id: string, startedAt: string, completedAt: string, extra: Partial<ConversationTurn> = {}): ConversationTurn => ({ id, state: "completed", providerTurnId: `provider-${id}`, requestedAt: startedAt, startedAt, completedAt, ...extra });
	const renderQueued = (items: ConversationItem[], turns: ConversationTurn[], batchedDeliveries: ConversationSnapshot["batchedDeliveries"] = []) => render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: items.at(-1)!.sequence, items, turns, batchedDeliveries }} sessionRole="orchestrator" onRollback={vi.fn()} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	const auditWithTwoReports = (): ConversationItem[] => [
		{ kind: "message", id: "ask", turnId: "t1", sequence: 10, revision: 0, role: "user", origin: "human", streaming: false, createdAt: at(1), text: "Audit the repo." },
		{ ...command("t1", 1, "ls"), id: "first", sequence: 11 },
		{ ...report("t2", 2, "[done] [Review](ao://sessions/proj/proj-9)\nTwo bugs."), id: "r1", sequence: 15 },
		{ ...command("t1", 3, "git log"), id: "second", sequence: 20 },
		{ ...report("t3", 3, "[needs_input] [Docs](ao://sessions/proj/proj-10)\nWhich page?"), id: "r2", sequence: 21 },
		{ ...command("t1", 3, "npm ls"), id: "third", sequence: 22 },
		{ ...reply("t1", 4, "Audit finished."), sequence: 24 },
	];

	it("draws reports queued during a turn where each arrived, and the reply to them where that happened", () => {
		renderQueued(
			[...auditWithTwoReports(), { ...reply("t2", 5, "Both bugs are logged. Which docs page?"), sequence: 30 }],
			[turn("t1", at(1), at(4)), turn("t2", at(5), at(5)), turn("t3", at(5), at(5))],
			[{ turnId: "t3", deliveredWithTurnId: "t2" }],
		);

		const [done, needsYou] = screen.getAllByRole("button", { name: /^1 Agent Report/ });
		const worked = screen.getAllByRole("button", { name: /^Worked for/ });
		expect(follows(worked[0]!, done!)).toBe(true);
		expect(follows(done!, worked[1]!)).toBe(true);
		expect(follows(worked[1]!, needsYou!)).toBe(true);
		expect(follows(needsYou!, screen.getByText("Audit finished."))).toBe(true);
		expect(follows(screen.getByText("Audit finished."), screen.getByText(/Both bugs are logged/))).toBe(true);
	});

	it("keeps how a turn that read queued reports failed, after the turn they arrived in", () => {
		const [ask, ...rest] = auditWithTwoReports();
		renderQueued(
			[ask!, spawnRecord("proj-9", "t1", 10.5), ...rest],
			[turn("t1", at(1), at(4)), turn("t2", at(5), at(5), { state: "failed", errorMessage: "The provider crashed." }), turn("t3", at(5), at(5))],
			[{ turnId: "t3", deliveredWithTurnId: "t2" }],
		);

		expect(follows(screen.getByText("Audit finished."), screen.getByText("The provider crashed."))).toBe(true);
	});

	it("draws a report in the turn that was running when it came, not in a message the user queued before it", () => {
		renderQueued(
			[
				{ kind: "message", id: "ask", turnId: "t1", sequence: 10, revision: 0, role: "user", origin: "human", streaming: false, createdAt: at(1), text: "Audit the repo." },
				{ ...command("t1", 1, "ls"), id: "first", sequence: 11 },
				{ kind: "message", id: "queued", turnId: "t2", sequence: 12, revision: 0, role: "user", origin: "human", streaming: false, createdAt: at(2), text: "Also check the docs." },
				{ ...report("t3", 2, "[done] [Review](ao://sessions/proj/proj-9)\nTwo bugs."), id: "r1", sequence: 13 },
				{ ...command("t1", 3, "git log"), id: "second", sequence: 20 },
				{ ...reply("t1", 4, "Audit finished."), sequence: 24 },
				{ ...reply("t2", 6, "Docs are fine."), sequence: 30 },
				{ ...reply("t3", 8, "Both bugs are logged."), sequence: 40 },
			],
			[turn("t1", at(1), at(4)), turn("t2", at(5), at(6)), turn("t3", at(7), at(8))],
		);

		const done = screen.getByRole("button", { name: /^1 Agent Report/ });
		expect(follows(done, screen.getByText("Audit finished."))).toBe(true);
		expect(follows(screen.getByText("Audit finished."), screen.getByText("Also check the docs."))).toBe(true);
	});

	it("draws one logo per sender on the reports line", () => {
		const entries = [1, 2, 3, 4].map((n) => `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${n}.`).join("\n\n");
		renderOrchestrator([report("t1", 1, entries), reply("t1", 2, "Which one first?")]);
		const line = screen.getByRole("button", { name: /^4 Agent Reports/ });
		expect(line.querySelectorAll("[data-report-logo]")).toHaveLength(1);
		expect(line).not.toHaveTextContent("...");
	});

	it("still shows the work of a turn that answered with tools only", async () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render above the browser"),
			command("t1", 1, "gh pr merge 7054"),
		]);

		await userEvent.click(screen.getByRole("button", { name: /^1 background update/ }));
		await userEvent.click(within(screen.getByTestId("background-turn")).getAllByRole("button")[0]!);
		expect(screen.getByTestId("worker-update")).toHaveTextContent("Menus");
		expect(screen.queryByTestId("orchestrator-reply")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /^Worked for/ })).toBeInTheDocument();
	});
});

function human(turnId: string, minute: number, text: string): ConversationMessage {
	return {
		kind: "message", id: `${turnId}-human`, turnId, sequence: minute * 10, revision: 0, role: "user", origin: "human",
		streaming: false, createdAt: at(minute), text,
	};
}

function orchestratorView() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, []);
	return (value: ConversationSnapshot, request?: { id: string; text: string; messageId: string }) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<ChatWorkspace snapshot={value} sessionRole="orchestrator" annotationNavigationRequest={request} />
			</TooltipProvider>
		</QueryClientProvider>
	);
}

function renderSnapshot(value: ConversationSnapshot) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, []);
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<ChatWorkspace snapshot={value} sessionRole="orchestrator" />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("background turns in the orchestrator chat", () => {
	it("folds worker turns the orchestrator handled on its own into one line per run, around the user's turns", async () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render above the browser."),
			reply("t1", 2, "Noted."),
			automation("t2", 3, "[from proj-187] Rebased #5051 cleanly."),
			reply("t2", 4, "Merged the rebased #5051 after CI went green."),
			human("t3", 5, "How is the browser work going?"),
			reply("t3", 6, "Menus are done and #5051 is merged."),
			report("t4", 7, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages load over the tunnel."),
			reply("t4", 8, "Noted."),
		]);

		expect(screen.getByText("How is the browser work going?")).toBeInTheDocument();
		expect(screen.getByText("Menus are done and #5051 is merged.")).toBeInTheDocument();
		expect(screen.queryByText("Noted.")).not.toBeInTheDocument();
		const lines = screen.getAllByTestId("background-updates");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toHaveTextContent(/^2 background updates · 1 done · /);
		expect(lines[1]).toHaveTextContent(/^1 background update · 1 done · /);

		await userEvent.click(within(lines[0]!).getByRole("button", { name: /^2 background updates/ }));
		const rows = within(lines[0]!).getAllByTestId("background-turn");
		expect(rows).toHaveLength(2);
		expect(rows[0]).toHaveTextContent("Menus");
		expect(rows[0]).toHaveTextContent("done");
		expect(rows[0]).not.toHaveTextContent("Noted.");
		expect(rows[1]).toHaveTextContent("Merged the rebased #5051 after CI went green");

		await userEvent.click(within(rows[0]!).getAllByRole("button")[0]!);
		expect(within(rows[0]!).getByText("Menus render above the browser.")).toBeInTheDocument();
		expect(within(rows[0]!).getByText("Noted.")).toBeInTheDocument();
		// The line's header carries the date, so worker update rows under it show only the time.
		const update = within(rows[0]!).getByTestId("worker-update");
		expect(within(update).getByText(formatTime(at(1)))).toBeInTheDocument();
		expect(within(update).queryByText(formatMessageTimestamp(at(1)))).toBeNull();
	});

	// A worker's report often finishes the user's plan: the turn it opens shows the
	// checklist ticked off, which is how the user sees the task is done.
	it("keeps the worker turn that completes the plan in view", () => {
		const value = snapshot([
			human("t1", 1, "Strip the fixed palette."),
			reply("t1", 2, "Started paperclip-42 on it."),
			report("t2", 3, "[done] [Palette](ao://sessions/proj/proj-42)\nPalette stripped."),
			reply("t2", 4, "Worker paperclip-42 is idle; close-out sent."),
		]);
		value.turns[0]!.plan = { spansTurns: true, superseded: true, steps: [{ text: "Strip the palette", status: "in_progress", worked: true }] };
		value.turns[1]!.plan = { spansTurns: true, steps: [{ text: "Strip the palette", status: "completed", worked: true }] };
		render(orchestratorView()(value));

		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
		expect(screen.getByText("Worker paperclip-42 is idle; close-out sent.")).toBeInTheDocument();
		expect(screen.getByText("Strip the palette")).toBeInTheDocument();
	});

	it("folds a worker turn that only moves the plan along", () => {
		const value = snapshot([
			human("t1", 1, "Strip the fixed palette."),
			reply("t1", 2, "Started paperclip-42 on it."),
			report("t2", 3, "[done] [Palette](ao://sessions/proj/proj-42)\nPalette stripped."),
			reply("t2", 4, "Noted."),
		]);
		value.turns[1]!.plan = { spansTurns: true, steps: [{ text: "Strip the palette", status: "completed", worked: true }, { text: "Update the docs", status: "pending" }] };
		render(orchestratorView()(value));

		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^1 background update · 1 done · /);
		expect(screen.queryByText("Noted.")).not.toBeInTheDocument();
	});

	it("still folds a worker turn whose plan copy only repeats finished steps", () => {
		const value = snapshot([
			human("t1", 1, "Strip the fixed palette."),
			reply("t1", 2, "Done."),
			report("t2", 3, "[done] [Palette](ao://sessions/proj/proj-42)\nPalette stripped."),
			reply("t2", 4, "Noted."),
		]);
		value.turns[0]!.plan = { spansTurns: true, superseded: true, steps: [{ text: "Strip the palette", status: "completed", worked: true }] };
		value.turns[1]!.plan = { spansTurns: true, steps: [{ text: "Strip the palette", status: "completed" }] };
		render(orchestratorView()(value));

		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^1 background update · 1 done · /);
		expect(screen.queryByText("Noted.")).not.toBeInTheDocument();
	});

	it("keeps a report that still needs the user in view, and folds it once that worker moves on", () => {
		renderOrchestrator([
			report("t1", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?"),
			reply("t1", 2, "Noted."),
		]);
		expect(screen.getByTestId("worker-reports")).toHaveTextContent("1 needs you");
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("keeps a background turn in view while a subagent it launched still works", () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render above the browser."),
			{
				kind: "activity", id: "t1-launch", turnId: "t1", sequence: 15, revision: 0, providerItemId: "tool-launch", activityKind: "reasoning", status: "completed", summary: "Audit pages",
				detail: { providerToolName: "Agent", nestedAgent: true, input: { description: "Audit pages", prompt: "Audit.", subagent_type: "Explore" } } as ConversationActivity["detail"], createdAt: at(1),
			},
			{
				kind: "activity", id: "t1-step", turnId: "t1", sequence: 16, revision: 0, providerItemId: "tool-step", activityKind: "command", status: "running", summary: "grep -rn menu src",
				detail: { parentProviderItemId: "tool-launch", command: "grep -rn menu src" }, createdAt: at(1),
			},
			reply("t1", 2, "Noted."),
		]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	// The orchestrator answers a report by spawning another worker. That worker's line
	// is under the turn until it answers, so the turn stays in view until then.
	const spawnedFixCi: ConversationActivity = {
		kind: "activity", id: "ao-action:session.spawned:proj-290", turnId: "t1", sequence: 15, revision: 0, activityKind: "ao_action",
		status: "completed", summary: "Spawned an agent", createdAt: at(1),
		detail: { action: "session.spawned", operationId: "proj-290", targetSessionId: "proj-290", displayName: "Fix CI" },
	};
	const spawnedInBackground = [
		report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render above the browser."),
		spawnedFixCi,
		reply("t1", 2, "Started Fix CI."),
	];

	it("keeps a background turn in view while a worker it spawned has not answered", () => {
		renderOrchestrator(spawnedInBackground);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("Fix CI");
	});

	it("folds that turn once the worker it spawned reports", () => {
		renderOrchestrator([
			...spawnedInBackground,
			report("t2", 3, "[done] [Fix CI](ao://sessions/proj/proj-290)\nCI is green."),
			reply("t2", 4, "Noted."),
		]);
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 2 done · /);
	});

	// A worker that is killed, exits, never starts or is deleted sends no report, so nothing
	// would ever take its row down or let its turn fold.
	const fixCi = (overrides: Record<string, unknown> | null) => [{
		id: "proj", name: "proj", path: "/tmp/proj",
		sessions: overrides ? [{ id: "proj-290", workspaceId: "proj", title: "Fix CI", provider: "codex", kind: "worker", status: "idle", prs: [], ...overrides }] : [],
	}] as unknown as WorkspaceSummary[];
	const laterTurn = [
		report("t2", 3, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus also close on Escape."),
		reply("t2", 4, "Noted."),
	];

	it.each([
		["terminated", { status: "terminated", isTerminated: true }],
		["exited", { status: "exited", activity: { state: "exited" } }],
		["never started", { provisionState: "failed" }],
		["gone from the session list", null],
	] as const)("lets go of a worker that %s without reporting once a later turn starts", (_case, session) => {
		renderOrchestrator([...spawnedInBackground, ...laterTurn], vi.fn(), fixCi(session));
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		// Its turn folds with the one after it.
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · /);
	});

	it("puts the spawn of a worker that ended without reporting back into its turn's work", async () => {
		renderOrchestrator([
			automation("t1", 1, "Fix CI."), spawnedFixCi, { ...reply("t1", 1, "Started Fix CI."), sequence: 16 },
			automation("t2", 3, "Thanks."), reply("t2", 4, "Anytime."),
		], vi.fn(), fixCi({ status: "terminated", isTerminated: true }));
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
		await userEvent.click(screen.getAllByRole("button", { name: /^Worked for/ })[0]!);
		// The same row it had under the reply, not the record's name, harness and status.
		const row = await screen.findByTestId("spawned-agent");
		expect(within(row).getByRole("link", { name: /Fix CI/ })).toBeInTheDocument();
		expect(within(row).getByText("Terminated")).toBeInTheDocument();
		expect(row.tagName).toBe("DIV");
		expect(row.querySelector("svg.icon-corner-down-right")).not.toBeNull();
		expect(screen.queryByText("Spawned an agent")).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "Open worker" })).not.toBeInTheDocument();
	});

	it("keeps an ended worker's row while its turn is still the last", () => {
		renderOrchestrator(spawnedInBackground, vi.fn(), fixCi({ status: "terminated", isTerminated: true }));
		expect(within(screen.getByTestId("spawned-agent")).getByText("Terminated")).toBeInTheDocument();
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("keeps a worker that is still running after a later turn starts", () => {
		renderOrchestrator([...spawnedInBackground, ...laterTurn], vi.fn(), fixCi({ status: "working", activity: { state: "active" } }));
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("Fix CI");
	});

	it("shows the termination of a worker whose row has gone", async () => {
		const terminated: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-290", turnId: "t2", sequence: 31, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(3),
			detail: { action: "session.terminated", operationId: "proj-290:generation:0", targetSessionId: "proj-290" },
		};
		renderOrchestrator([...spawnedInBackground, automation("t2", 3, "Stop Fix CI."), terminated, reply("t2", 4, "Stopped it.")], vi.fn(), fixCi({ status: "terminated", isTerminated: true }));
		expect(screen.queryByTestId("spawned-agent")).not.toBeInTheDocument();
		await userEvent.click(screen.getAllByRole("button", { name: /^Worked for/ }).at(-1)!);
		expect(await screen.findByText("Terminated an agent")).toBeInTheDocument();
	});

	it("folds a needs-you report a newer update from the same worker overtook", () => {
		renderOrchestrator([
			report("t1", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?"),
			reply("t1", 2, "Noted."),
			report("t2", 3, "[done] [iOS pages](ao://sessions/proj/proj-286)\nWent with the tunnel."),
			reply("t2", 4, "Noted."),
		]);
		expect(screen.queryByTestId("worker-reports")).not.toBeInTheDocument();
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 1 done · /);
	});

	it("names where each worker got to on the line, and opens to one row per worker", async () => {
		renderOrchestrator([
			report("t1", 1, "[checkpoint] [iOS pages](ao://sessions/proj/proj-286)\nPages render."),
			reply("t1", 2, "Noted."),
			report("t2", 3, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t2", 4, "Noted."),
			report("t3", 5, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."),
			reply("t3", 6, "Noted."),
		]);
		const line = screen.getByTestId("background-updates");
		expect(line).toHaveTextContent(/^3 background updates · 2 done · /);

		await userEvent.click(within(line).getByRole("button", { name: /^3 background updates/ }));
		const rows = within(line).getAllByTestId(/^background-(turn|worker)$/);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toHaveTextContent("Menus");
		expect(rows[1]).toHaveAttribute("data-testid", "background-worker");
		expect(rows[1]).toHaveTextContent(/iOS pagesdone · 2 updatesPages ship/);

		await userEvent.click(within(rows[1]!).getByRole("button", { name: /iOS pages/ }));
		expect(within(rows[1]!).getAllByTestId("background-turn")).toHaveLength(2);
	});

	it("folds account failures into the background line, with one notice for the newest", () => {
		const base = snapshot([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			report("t2", 3, "[checkpoint] [iOS pages](ao://sessions/proj/proj-286)\nPages render."),
			report("t3", 5, "[done] [Docs](ao://sessions/proj/proj-287)\nDocs build."),
			reply("t3", 6, "Noted."),
			report("t4", 7, "[checkpoint] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."),
		]);
		renderSnapshot({
			...base,
			turns: base.turns.map((turn) => turn.id === "t2" || turn.id === "t4"
				? { ...turn, state: "failed", errorMessage: "You've hit your usage limit.", usageLimit: { autoResume: false } }
				: turn),
		});

		const lines = screen.getAllByTestId("background-updates");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent(/^4 background updates · 2 not handled · 2 done · /);
		expect(screen.getAllByTestId("usage-limit-marker")).toHaveLength(1);
		expect(screen.getAllByText("You've hit your usage limit.")).toHaveLength(1);
	});

	it("drops the account notice once a later background turn in the run went through", () => {
		const base = snapshot([
			report("t1", 1, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages render."),
			report("t2", 3, "[done] [Docs](ao://sessions/proj/proj-287)\nDocs build."),
			reply("t2", 4, "Noted."),
		]);
		renderSnapshot({
			...base,
			turns: base.turns.map((turn) => turn.id === "t1"
				? { ...turn, state: "failed", errorMessage: "Signed out.", failureCode: "auth_required" }
				: turn),
		});

		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 1 not handled · 1 done · /);
		expect(screen.queryByText("Signed out.")).not.toBeInTheDocument();
	});

	it("folds an agent stopped between background turns into their line", () => {
		const stopped: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-9", sequence: 25, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(2),
			detail: { action: "session.terminated", operationId: "proj-9", targetSessionId: "proj-9" },
		};
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			stopped,
			report("t3", 3, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."),
			reply("t3", 4, "Noted."),
		]);

		const lines = screen.getAllByTestId("background-updates");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent(/^2 background updates · 2 done · 1 agent stopped · /);
		expect(screen.queryByText("Terminated an agent")).not.toBeInTheDocument();
	});

	it("counts every worker a batch of reports came from on the line", () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render.\n\n[done] [Docs](ao://sessions/proj/proj-287)\nDocs build."),
			reply("t1", 2, "Noted."),
		]);
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 2 done · /);
	});

	it("keeps a background turn that asked the user something in view when it then failed on the account", () => {
		const base = snapshot([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Should I close #8906?"),
			report("t2", 3, "[done] [Docs](ao://sessions/proj/proj-287)\nDocs build."),
			reply("t2", 4, "Noted."),
		]);
		renderSnapshot({
			...base,
			turns: base.turns.map((turn) => turn.id === "t1" ? { ...turn, state: "failed", errorMessage: "You've hit your usage limit.", usageLimit: { autoResume: false } } : turn),
		});
		expect(screen.getByText("Should I close #8906?")).toBeInTheDocument();
	});

	it("still says how many workers reported when the line only names agent notices", () => {
		const stopped: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-9", sequence: 25, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(2),
			detail: { action: "session.terminated", operationId: "proj-9", targetSessionId: "proj-9" },
		};
		renderOrchestrator([
			report("t1", 1, "[checkpoint] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			stopped,
			report("t3", 3, "[checkpoint] [iOS pages](ao://sessions/proj/proj-286)\nPages render."),
			reply("t3", 4, "Noted."),
		]);
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 2 workers · 1 agent stopped · /);
	});

	it("leaves an agent stopped after the last background turn in view", () => {
		const stopped: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-9", sequence: 25, revision: 0, activityKind: "ao_action",
			status: "completed", summary: "Terminated an agent", createdAt: at(2),
			detail: { action: "session.terminated", operationId: "proj-9", targetSessionId: "proj-9" },
		};
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			stopped,
			human("t3", 3, "What next?"),
			reply("t3", 4, "The docs."),
		]);
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^1 background update · 1 done · /);
		expect(screen.getByText("Terminated an agent")).toBeInTheDocument();
	});

	it("keeps a turn the user opened open when a newer report from that worker joins it", async () => {
		const first = [report("t1", 1, "[checkpoint] [iOS pages](ao://sessions/proj/proj-286)\nPages render."), reply("t1", 2, "Noted.")];
		const view = orchestratorView();
		const { rerender } = render(view(snapshot(first)));
		await userEvent.click(screen.getByRole("button", { name: /^1 background update/ }));
		await userEvent.click(within(screen.getByTestId("background-turn")).getAllByRole("button")[0]!);
		expect(within(screen.getByTestId("background-turn")).getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true");

		rerender(view(snapshot([...first, report("t2", 3, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."), reply("t2", 4, "Noted.")])));
		const worker = screen.getByTestId("background-worker");
		expect(worker).toHaveTextContent(/done · 2 updates/);
		const rows = within(worker).getAllByTestId("background-turn");
		expect(rows).toHaveLength(2);
		expect(within(rows[0]!).getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true");
	});

	it("leaves a failed stop between background turns in view", () => {
		const failed: ConversationActivity = {
			kind: "activity", id: "ao-action:session.terminated:proj-9", sequence: 25, revision: 0, activityKind: "ao_action",
			status: "failed", summary: "Terminated an agent", createdAt: at(2),
			detail: { action: "session.terminated", operationId: "proj-9", targetSessionId: "proj-9" },
		};
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			failed,
			report("t3", 3, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."),
			reply("t3", 4, "Noted."),
		]);
		expect(screen.getAllByTestId("background-updates")).toHaveLength(2);
		expect(screen.queryByText(/agent stopped/)).not.toBeInTheDocument();
	});

	it("merges repeated failures with the same error into one line above the latest", async () => {
		const items = [1, 3, 5].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]);
		const base = snapshot(items);
		renderSnapshot({
			...base,
			turns: base.turns.map((turn, index) => ({ ...turn, state: "failed", errorMessage: `You've hit your usage limit. Try again at 9:2${index} AM.` })),
		});

		expect(screen.getByRole("button", { name: /^2 earlier updates failed the same way/ })).toBeInTheDocument();
		expect(screen.getAllByText(/You've hit your usage limit/)).toHaveLength(1);
		expect(screen.getByText(/Try again at 9:22 AM/)).toBeInTheDocument();
	});

	it("draws the orchestrator's replacement as one notice that opens to its goodbye", async () => {
		renderOrchestrator([
			automation("t1", 1, "AO is replacing this project orchestrator. Stop coordinating new work now and hand off."),
			reply("t1", 2, "Handing off to the next orchestrator."),
		]);
		const notice = screen.getByRole("button", { name: /The orchestrator agent is being replaced/ });
		expect(screen.queryByText("Handing off to the next orchestrator.")).not.toBeInTheDocument();
		await userEvent.click(notice);
		expect(screen.getByText("Handing off to the next orchestrator.")).toBeInTheDocument();
		expect(screen.getAllByText(/The orchestrator agent is being replaced/)).toHaveLength(1);
	});

	it("keeps a reply that ends in a full-width question mark in view", () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "#5051をマージしますか？"),
		]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("keeps a reply that ends in a question inside Japanese quotes in view", () => {
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "「マージしますか？」"),
		]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("keeps a failed turn whose report still needs the user out of the merged failures", () => {
		const base = snapshot([
			report("t1", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?"),
			report("t3", 3, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
		]);
		renderSnapshot({ ...base, turns: base.turns.map((turn) => ({ ...turn, state: "failed", errorMessage: "You've hit your usage limit." })) });
		expect(screen.queryByRole("button", { name: /failed the same way/ })).not.toBeInTheDocument();
		expect(screen.getByText(/1 needs you/)).toBeInTheDocument();
	});

	it("keeps a failed turn whose reply asks the user out of the merged failures", () => {
		const base = snapshot([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."), reply("t1", 2, "Should I close the PR?"),
			report("t3", 3, "[done] [Menus](ao://sessions/proj/proj-285)\nStep 3."),
		]);
		renderSnapshot({ ...base, turns: base.turns.map((turn) => ({ ...turn, state: "failed", errorMessage: "Provider returned HTTP 500." })) });
		expect(screen.queryByRole("button", { name: /failed the same way/ })).not.toBeInTheDocument();
		expect(screen.getByText("Should I close the PR?")).toBeInTheDocument();
	});

	it("keeps failures whose errors differ apart", () => {
		const base = snapshot([1, 3].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]));
		renderSnapshot({ ...base, turns: base.turns.map((turn, index) => ({ ...turn, state: "failed", errorMessage: `Provider returned HTTP ${index ? 500 : 429}.` })) });
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
		expect(screen.getByText(/HTTP 429/)).toBeInTheDocument();
	});

	it("keeps failures apart when they differ only in a file position", () => {
		const base = snapshot([1, 3].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]));
		renderSnapshot({ ...base, turns: base.turns.map((turn, index) => ({ ...turn, state: "failed", errorMessage: `TypeError at worker.ts:${index ? "88:10" : "12:34"}` })) });
		expect(screen.queryByRole("button", { name: /failed the same way/ })).not.toBeInTheDocument();
	});

	it("merges failures that differ only in an ISO time", () => {
		const base = snapshot([1, 3].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]));
		renderSnapshot({ ...base, turns: base.turns.map((turn, index) => ({ ...turn, state: "failed", errorMessage: `Rate limited until 2026-11-22T10:0${index}:00.123+05:30.` })) });
		expect(screen.getByRole("button", { name: /^1 earlier update failed the same way/ })).toBeInTheDocument();
	});

	it("leaves a worker turn where the user answered an approval in view", () => {
		const approval: ConversationActivity = {
			kind: "activity", id: "t1-approval", turnId: "t1", sequence: 15, revision: 0, activityKind: "approval", status: "completed",
			summary: "gh pr merge 7054", createdAt: at(1), detail: { decision: "accept" },
		};
		renderOrchestrator([report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."), approval, reply("t1", 2, "Merged.")]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("keeps an open background line open when an older background turn joins its front", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const view = (items: ConversationItem[]) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace snapshot={snapshot(items)} sessionRole="orchestrator" />
				</TooltipProvider>
			</QueryClientProvider>
		);
		const newer = [report("t3", 3, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."), reply("t3", 4, "Noted."), human("t5", 5, "Status?"), reply("t5", 6, "All good.")];
		const { rerender } = render(view(newer));
		await userEvent.click(screen.getByRole("button", { name: /^1 background update/ }));
		expect(screen.getAllByTestId("background-turn")).toHaveLength(1);
		rerender(view([report("t1", 1, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages load."), reply("t1", 2, "Noted."), ...newer]));
		expect(screen.getByRole("button", { name: /^2 background updates/ })).toBeInTheDocument();
		expect(screen.getAllByTestId("background-turn")).toHaveLength(2);
	});

	it("keeps a background line's key as turns join it at either end", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const view = (items: ConversationItem[]) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace snapshot={snapshot(items)} sessionRole="orchestrator" />
				</TooltipProvider>
			</QueryClientProvider>
		);
		const turn = (id: string, minute: number) => [report(id, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`), reply(id, minute + 1, "Noted.")];
		const you = [human("t9", 9, "Status?"), reply("t9", 10, "All good.")];
		const lineKey = () => screen.getByTestId("background-updates").closest("[data-chat-turn]")!.getAttribute("data-chat-turn");
		const { rerender } = render(view([...turn("t3", 3), ...you]));
		const key = lineKey();
		rerender(view([...turn("t1", 1), ...turn("t3", 3), ...you]));
		expect(screen.getByRole("button", { name: /^2 background updates/ })).toBeInTheDocument();
		expect(lineKey()).toBe(key);
		rerender(view([...turn("t1", 1), ...turn("t3", 3), ...turn("t5", 5), ...you]));
		expect(screen.getByRole("button", { name: /^3 background updates/ })).toBeInTheDocument();
		expect(lineKey()).toBe(key);
	});

	it("leaves a background turn in view when a worker's steer carried in a report that still needs the user", () => {
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", turnId: "run", sequence: 12, revision: 0, activityKind: "system", status: "completed",
			summary: "Steer", createdAt: at(1), detail: { event: "steer", senderSessionId: "proj-7", senderDisplayName: "Menus", text: "Rebased." },
		};
		const carried = report("t-report", 1, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?");
		const items: ConversationItem[] = [
			report("run", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			{ ...command("run", 1, "ao status"), sequence: 11 }, steer, { ...carried, sequence: 13 }, reply("run", 2, "Noted."),
		];
		renderSnapshot({
			...chatFixtureEmpty, latestSequence: 22, items,
			turns: [{ id: "run", state: "completed", providerTurnId: "provider-run", requestedAt: at(1), completedAt: at(2) }],
			batchedDeliveries: [{ turnId: "t-report", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
		});
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("counts a worker's steer and the reports it carried on the background line", () => {
		const steer: ConversationActivity = {
			kind: "activity", id: "steer-1", turnId: "run", sequence: 12, revision: 0, activityKind: "system", status: "completed",
			summary: "Steer", createdAt: at(1), detail: { event: "steer", senderSessionId: "proj-7", senderDisplayName: "Docs", text: "Rebased." },
		};
		const carried = report("t-report", 1, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship.");
		const items: ConversationItem[] = [
			report("run", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			{ ...command("run", 1, "ao status"), sequence: 11 }, steer, { ...carried, sequence: 13 }, reply("run", 2, "Noted."),
		];
		renderSnapshot({
			...chatFixtureEmpty, latestSequence: 22, items,
			turns: [{ id: "run", state: "completed", providerTurnId: "provider-run", requestedAt: at(1), completedAt: at(2) }],
			batchedDeliveries: [{ turnId: "t-report", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
		});
		expect(screen.getByRole("button", { name: /^3 background updates · 2 done/ })).toBeInTheDocument();
	});

	it("keeps failures apart when the field after a timestamp differs", () => {
		const base = snapshot([1, 3].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]));
		renderSnapshot({ ...base, turns: base.turns.map((turn, index) => ({ ...turn, state: "failed", errorMessage: `Provider error: {"time":"2026-11-22T10:0${index}:00Z","status":${index ? 500 : 429}}` })) });
		expect(screen.queryByRole("button", { name: /failed the same way/ })).not.toBeInTheDocument();
	});

	it("keeps paging back to a quote while an older page folds into the first line", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const onLoadOlder = vi.fn();
		const request = { id: "quote:1", text: "Ship it?", messageId: "t1-human" };
		const turn = (minute: number) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`), reply(`t${minute}`, minute, "Noted.")];
		const page = (minutes: number[]): ConversationSnapshot => ({ ...snapshot(minutes.flatMap(turn)), hasMoreBefore: true, oldestSequence: minutes[0]! * 10 });
		const view = (value: ConversationSnapshot) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace snapshot={value} sessionRole="orchestrator" hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={request} />
				</TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(view(page([30, 31])));
		await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));
		rerender(view(page([20, 21, 30, 31])));
		await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2));
		expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
	});

	it("ends a background line at the gap before a distant find result", async () => {
		const turn = (minute: number, text = "Noted.") => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`), reply(`t${minute}`, minute, text)];
		const old = snapshot(turn(1, "Found the needle."));
		const recent: ConversationSnapshot = { ...snapshot([...turn(5), ...turn(6)]), hasMoreBefore: true, oldestSequence: 50 };
		const hit = { messageId: "t1-reply", revision: 0, sequence: 12, block: 0, start: 10, end: 16 };
		const get = vi.fn(async (path: string) => ({ data: path.endsWith("find-window")
			? { ...old, controller: "ready", messages: old.items.filter((item) => item.kind === "message"), activities: old.items.filter((item) => item.kind === "activity") }
			: { conversationId: recent.conversationId, transcriptRevision: "gap", occurrences: [hit], total: 1 }, response: new Response() }));
		try {
			vi.spyOn(clientForSessionHost(), "GET").mockImplementation(get as never);
			vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ top: 0, bottom: 100 }] as unknown as DOMRectList);
			vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ top: 20, bottom: 30, height: 10 } as DOMRect);
			renderSnapshot(recent);
			const log = screen.getByRole("log");
			log.focus();
			fireEvent.keyDown(log, { key: "f", ctrlKey: true });
			fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "needle" } });
			await screen.findByText("Messages in between aren't loaded");
			expect(screen.getAllByTestId("background-updates")).toHaveLength(2);
		} finally { vi.restoreAllMocks(); }
	});

	it("leaves a turn whose loaded part starts at a worker steer in view", () => {
		const steer: ConversationActivity = {
			kind: "activity", id: "t1-steer", turnId: "t1", sequence: 5, revision: 0, activityKind: "system", status: "completed",
			summary: "[from proj-187] Also rebase #5051.", createdAt: at(1), detail: { event: "steer", text: "[from proj-187] Also rebase #5051.", senderSessionId: "proj-187" },
		};
		renderOrchestrator([steer, reply("t1", 2, "Noted.")]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("leaves worker turns that stopped short in view without calling them failed", () => {
		const base = snapshot([1, 3].flatMap((minute) => [report(`t${minute}`, minute, `[done] [Menus](ao://sessions/proj/proj-285)\nStep ${minute}.`)]));
		renderSnapshot({ ...base, turns: base.turns.map((turn) => ({ ...turn, state: "interrupted" })) });
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
	});

	it("leaves a replacement that failed in view", () => {
		const base = snapshot([automation("t1", 1, "AO is replacing this project orchestrator. Stop coordinating new work now and hand off.")]);
		renderSnapshot({ ...base, turns: base.turns.map((turn) => ({ ...turn, state: "failed", errorMessage: "Authentication required." })) });
		expect(screen.getByText(/Authentication required/)).toBeInTheDocument();
	});

	it("leaves a worker turn the user steered in view", () => {
		const steer: ConversationActivity = {
			kind: "activity", id: "t2-steer", turnId: "t2", sequence: 35, revision: 0, activityKind: "system", status: "completed",
			summary: "Also rebase #5051.", createdAt: at(3), detail: { event: "steer", text: "Also rebase #5051." },
		};
		renderOrchestrator([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			report("t2", 3, "[done] [iOS pages](ao://sessions/proj/proj-286)\nPages ship."),
			{ ...reply("t2", 3, "Checking the iOS pages."), id: "t2-early" },
			steer,
			reply("t2", 4, "Rebased #5051 too."),
		]);
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^1 background update · 1 done · /);
		expect(screen.getByText("Checking the iOS pages.")).toBeInTheDocument();
	});

	it("folds a worker message AO delivered inside another turn", () => {
		const base = snapshot([
			report("t1", 1, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			reply("t1", 2, "Noted."),
			automation("t2", 3, "[from proj-187] Rebased #5051 cleanly."),
		]);
		renderSnapshot({ ...base, turns: base.turns.filter((turn) => turn.id !== "t2") });
		expect(screen.queryByTestId("worker-update")).not.toBeInTheDocument();
		expect(screen.getByTestId("background-updates")).toHaveTextContent(/^2 background updates · 1 done · /);
	});

	it("leaves a turn a tool sent for the user in view", () => {
		renderOrchestrator([
			automation("t1", 1, "[via Grok Bot #c1] What's the status?"),
			reply("t1", 2, "Noted."),
		]);
		expect(screen.queryByTestId("background-updates")).not.toBeInTheDocument();
		expect(screen.getByText("Noted.")).toBeInTheDocument();
	});
});

describe("agent messages around the user's turns", () => {
	const steer = (id: string, sequence: number, text: string, sender?: string): ConversationActivity => ({
		kind: "activity", id, turnId: "h", sequence, revision: 0, activityKind: "system", status: "completed", summary: text, createdAt: at(Math.floor(sequence / 10)),
		detail: { event: "steer", text: sender ? `[from ${sender}] ${text}` : text, ...(sender ? { senderSessionId: sender } : {}) },
	});
	const withStates = (items: ConversationItem[], states: Record<string, "queued" | "running">, extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot => {
		const base = snapshot(items);
		return {
			...base, ...extra,
			turns: base.turns.map((turn) => states[turn.id] === "queued"
				? { ...turn, state: "queued" as const, providerTurnId: undefined, completedAt: undefined }
				: states[turn.id] === "running" ? { ...turn, state: "running" as const, completedAt: undefined } : turn),
		};
	};
	const lines = () => screen.queryAllByTestId("background-updates").map((line) => line.textContent?.replace(/ · Oct.*$/, ""));
	const turnItems = (): ConversationItem[] => [
		human("h", 1, "Ship the shop changes."),
		{ ...command("h", 1, "ao status"), sequence: 11 },
		steer("s1", 20, "Design checkpoint verified.", "proj-7"),
		steer("s2", 21, "Draft PR created.", "proj-8"),
		steer("u1", 22, "Also check the logo link."),
		{ ...command("h", 2, "gh pr view 53"), id: "h-command-2", sequence: 23 },
		steer("s3", 24, "Fixes pushed.", "proj-7"),
		{
			kind: "activity", id: "ask", turnId: "h", sequence: 25, revision: 0, activityKind: "approval", status: "completed", summary: "Run a command",
			detail: { command: "npm test", decision: "approved" }, createdAt: at(2),
		} as ConversationActivity,
		steer("s4", 26, "Integration passed.", "proj-7"),
		steer("s5", 27, "Final head pushed.", "proj-7"),
	];

	it("folds agent messages that reach the user's running turn into one line between anything the user acts on", async () => {
		renderSnapshot(withStates(turnItems(), { h: "running" }));
		expect(lines()).toEqual(["2 background updates · 2 workers", "2 background updates · 1 worker"]);
		expect(screen.getByText("Also check the logo link.")).toBeInTheDocument();
		expect(screen.getByText("npm test")).toBeInTheDocument();
		expect(screen.getAllByTestId("worker-update").filter((row) => !row.closest("[data-testid=background-updates]"))).toHaveLength(1);

		await userEvent.click(within(screen.getAllByTestId("background-updates")[0]!).getAllByRole("button")[0]!);
		expect(screen.getByText(/Draft PR created/)).toBeInTheDocument();
	});

	it("keeps a message the user wrote in view between agent messages in their turn", () => {
		const mine = (id: string, sequence: number, text: string, authoredByUser?: boolean): ConversationMessage => ({
			...automation("h", 2, text), id, sequence, ...(authoredByUser ? { authoredByUser } : {}),
		});
		renderSnapshot(withStates([
			human("h", 1, "Ship the shop changes."),
			mine("a1", 20, "[from proj-7] Design checkpoint verified."),
			mine("a2", 21, "[from proj-8] Fix the footer too.", true),
			mine("a3", 22, "[from proj-7] Draft PR created."),
		], { h: "running" }));
		expect(screen.queryAllByTestId("background-updates")).toHaveLength(0);
		expect(screen.getByText(/Fix the footer too/)).toBeInTheDocument();
	});

	it("opens the line holding a message the user navigates to", async () => {
		render(orchestratorView()(withStates(turnItems(), { h: "running" }), { id: "quote:1", text: "Draft PR created.", messageId: "s2" }));
		await waitFor(() => expect(within(screen.getAllByTestId("background-updates")[0]!).getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true"));
		expect(screen.getByText(/Draft PR created/)).toBeInTheDocument();
	});

	it("keeps those lines once the user's turn settles, joining what an answered approval no longer splits", () => {
		renderSnapshot(snapshot([...turnItems(), reply("h", 3, "Shipped.")]));
		expect(lines()).toEqual(["2 background updates · 2 workers", "3 background updates · 1 worker"]);
		expect(screen.getByText("Also check the logo link.")).toBeInTheDocument();
		expect(screen.getByText("Shipped.")).toBeInTheDocument();
	});

	it("spans a line from its earliest to its latest message when delivery order differs", () => {
		const today = (hour: number) => new Date(new Date().setHours(hour, 0, 0, 0)).toISOString();
		renderSnapshot(withStates([
			human("h", 1, "Ship the shop changes."),
			{ ...steer("s1", 20, "Fixes pushed.", "proj-7"), createdAt: today(11) },
			{ ...steer("s2", 21, "Final head pushed.", "proj-8"), createdAt: today(10) },
		], { h: "running" }));
		expect(screen.getByTestId("background-updates").querySelector("button")).toHaveTextContent(/10:00.*–.*11:00/);
	});

	it("folds a batch of agent messages into one line while the orchestrator handles it", () => {
		const items = [
			automation("b", 1, "[from proj-7] Checkpoint one."),
			automation("c1", 2, "[from proj-8] Checkpoint two."),
			automation("c2", 3, "[from proj-7] Checkpoint three."),
		];
		const value = withStates(items, { b: "running" }, { batchedDeliveries: [{ turnId: "c1", deliveredWithTurnId: "b" }, { turnId: "c2", deliveredWithTurnId: "b" }] });
		renderSnapshot({ ...value, turns: value.turns.filter((turn) => turn.id === "b") });
		expect(lines()).toEqual(["3 background updates · 2 workers"]);
		expect(screen.queryAllByTestId("worker-update")).toHaveLength(0);
	});

	it("folds agent messages waiting behind the user's turn into a line of their own, apart from handled ones", () => {
		renderSnapshot(withStates([
			automation("d1", 1, "[from proj-7] Earlier checkpoint."),
			reply("d1", 2, "Noted."),
			human("h", 3, "Ship the shop changes."),
			automation("a1", 4, "[from proj-7] Checkpoint one."),
			automation("a2", 5, "[from proj-8] Checkpoint two."),
			automation("v", 6, "[via Slack #c1] Is the shop live?"),
			automation("a3", 7, "[from proj-7] Checkpoint three."),
		], { h: "running", a1: "queued", a2: "queued", v: "queued", a3: "queued" }));
		expect(lines()).toEqual(["1 background update · 1 worker", "2 updates waiting · 2 workers", "1 update waiting · 1 worker"]);
		expect(screen.getByText("Is the shop live?")).toBeInTheDocument();
	});

	it("keeps a waiting report that needs the user out of the waiting line", () => {
		renderSnapshot(withStates([
			human("h", 1, "Ship the shop changes."),
			report("a1", 2, "[done] [Menus](ao://sessions/proj/proj-285)\nMenus render."),
			report("a2", 3, "[needs_input] [iOS pages](ao://sessions/proj/proj-286)\nTunnel or loopback?"),
		], { h: "running", a1: "queued", a2: "queued" }));
		expect(lines()).toEqual(["1 update waiting · 1 done"]);
		expect(screen.getByTestId("worker-reports")).toHaveTextContent("1 needs you");
	});

	it("keeps a worker turn that carried a review result in view", () => {
		renderOrchestrator([
			automation("t1", 1, "[from proj-7] Checkpoint one."),
			{ ...automation("t1", 1, "AO review done: approved\nPR: https://github.com/acme/shop/pull/53"), id: "t1-review", sequence: 11 },
			reply("t1", 2, "Recorded."),
		]);
		expect(lines()).toEqual([]);
		expect(screen.getByText("Recorded.")).toBeInTheDocument();
	});

	it("shows the user's steer without the reports it carried", () => {
		renderSnapshot(withStates([
			human("h", 1, "Ship the shop changes."),
			{ ...command("h", 1, "ao status"), sequence: 11 },
			steer("s1", 20, "Please continue\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[checkpoint] [Menus](ao://sessions/proj/proj-285)\nMenus render.\n</ao-worker-reports>\n"),
			steer("v1", 30, "[via Slack #c1] Is the shop live?\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[checkpoint] [Menus](ao://sessions/proj/proj-285)\nMenus render.\n</ao-worker-reports>\n"),
		], { h: "running" }));
		expect(screen.getByText("Please continue")).toBeInTheDocument();
		expect(screen.getByText(/Is the shop live\?/)).toBeInTheDocument();
		expect(screen.queryByText(/ao-worker-reports/)).not.toBeInTheDocument();
	});
});

describe("agent messages in a worker chat", () => {
	const workspaces = [{
		id: "proj", name: "proj", path: "/tmp/proj",
		sessions: [
			{ id: "proj-1", workspaceId: "proj", title: "Orchestrator", provider: "codex", kind: "orchestrator", status: "working", prs: [] },
			{ id: "proj-7", workspaceId: "proj", title: "Sibling worker", provider: "codex", kind: "worker", status: "idle", prs: [] },
		],
	}] as unknown as WorkspaceSummary[];
	const sent = (text: string, sender: string): ConversationMessage => ({
		...automation("t1", 1, `[from ${sender}] ${text}`), senderSessionId: sender, senderProjectId: "proj",
	});

	it("draws the orchestrator's message under its name, linked to its session", () => {
		renderOrchestrator([sent("Keep the draft local until Dhruv approves.", "proj-1"), reply("t1", 2, "Kept it local.")], vi.fn(), workspaces, "worker");

		const message = screen.getByTestId("agent-message");
		expect(message).toHaveTextContent("Keep the draft local until Dhruv approves.");
		expect(message).not.toHaveTextContent("[from");
		expect(within(message).getByRole("link", { name: "Orchestrator" })).toHaveAttribute("href", "ao://sessions/proj/proj-1");
	});

	it("marks the paths in its plain prose as code and links the sessions it names", () => {
		renderOrchestrator([sent("Compare /tmp/proj/.ao/shot.png with proj-7, then report.", "proj-1"), reply("t1", 2, "On it.")], vi.fn(), workspaces, "worker");

		const message = screen.getByTestId("agent-message");
		expect(within(message).getByText("/tmp/proj/.ao/shot.png").tagName).toBe("CODE");
		expect(within(message).getByRole("link", { name: "proj-7" })).toHaveAttribute("href", "ao://sessions/proj/proj-7");
		expect(message).toHaveTextContent("Compare /tmp/proj/.ao/shot.png with proj-7, then report.");
	});

	it("keeps an authored reference link to its own target", () => {
		renderOrchestrator([sent("See [proj-7][target].\n\n[target]: ao://sessions/proj/proj-1", "proj-1"), reply("t1", 2, "Ok.")], vi.fn(), workspaces, "worker");

		const links = within(screen.getByTestId("agent-message")).getAllByRole("link", { name: "proj-7" });
		expect(links).toHaveLength(1);
		expect(links[0]).toHaveAttribute("href", "ao://sessions/proj/proj-1");
	});

	it("shares one plugin list until the set of sessions changes, so session events do not re-parse messages", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, workspaces);
		// A chat reads its link workspaces once, in its link provider.
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}><ChatLinkProvider>{children}</ChatLinkProvider></QueryClientProvider>;
		const { result } = renderHook(() => ({ plugins: usePlainReferences(), workspaces: useChatLinkWorkspaces() }), { wrapper });
		const first = result.current.plugins;
		expect(renderHook(usePlainReferences, { wrapper }).result.current).toBe(first);
		const [project] = workspaces;
		act(() => queryClient.setQueryData(workspaceQueryKey, [{ ...project, sessions: project!.sessions.map((entry) => ({ ...entry, status: "idle" })) }]));
		await waitFor(() => expect(result.current.workspaces).not.toBe(workspaces));
		expect(result.current.plugins).toBe(first);
		act(() => queryClient.setQueryData(workspaceQueryKey, [{ ...project, sessions: [...project!.sessions, { ...project!.sessions[1]!, id: "proj-8" }] }]));
		await waitFor(() => expect(result.current.plugins).not.toBe(first));
	});

	it("names a sibling worker by its task", () => {
		renderOrchestrator([sent("Rebased on main.", "proj-7"), reply("t1", 2, "Noted.")], vi.fn(), workspaces, "worker");

		const message = screen.getByTestId("agent-message");
		expect(message).toHaveTextContent("Rebased on main.");
		expect(within(message).getByRole("link", { name: "Sibling worker" })).toHaveAttribute("href", "ao://sessions/proj/proj-7");
	});

	it("leaves a message whose sender this chat cannot find as it was", async () => {
		const user = userEvent.setup();
		renderOrchestrator([sent("Rebased on main.", "proj-404"), reply("t1", 2, "Noted.")], vi.fn(), workspaces, "worker");

		expect(screen.queryByTestId("agent-message")).not.toBeInTheDocument();
		const disclosure = document.querySelector<HTMLButtonElement>(".cursor-chat-origin-message button");
		expect(disclosure).not.toBeNull();
		await user.click(disclosure!);
		expect(screen.getByText("Rebased on main.")).toBeInTheDocument();
	});
});

describe("messages an outside tool relayed", () => {
	const ask = "Catch me up on what is done, what is blocked and what is next.";

	it("draws an automation message under the tool's name, without its prefix or tag", () => {
		renderOrchestrator([automation("t1", 1, `[via Grok Bot #191450] ${ask}`), reply("t1", 2, "Two PRs merged.")]);

		const message = screen.getByTestId("agent-message");
		expect(message).toHaveTextContent("Grok Bot");
		expect(message).toHaveTextContent(ask);
		expect(message).not.toHaveTextContent("[via");
		expect(message).not.toHaveTextContent("191450");
		expect(screen.queryByText("automation")).not.toBeInTheDocument();
		// The orchestrator's answer stays a full reply: the tool asked, not a worker.
		expect(screen.queryByTestId("orchestrator-reply")).not.toBeInTheDocument();
	});

	it("draws one AO stored as the human's the same way, instead of as the user's bubble", () => {
		renderOrchestrator([{ ...automation("t1", 1, `[via Grok Bot] ${ask}`), origin: "human" }, reply("t1", 2, "Two PRs merged.")]);

		expect(screen.getByTestId("agent-message")).toHaveTextContent(new RegExp(`^Grok Bot.*${ask}`));
	});

	it("draws a steer it sent into a running turn the same way", () => {
		renderOrchestrator([
			{ ...automation("t1", 0, "List the open PRs."), origin: "human" },
			command("t1", 1, "gh pr list"),
			{
				kind: "activity", id: "t1-steer", turnId: "t1", sequence: 12, revision: 0, activityKind: "system", status: "completed",
				summary: "[via Grok Bot #200733] Stop that.", detail: { event: "steer", text: "[via Grok Bot #200733] Stop that." }, createdAt: at(1),
			},
			reply("t1", 2, "Stopped."),
		]);

		expect(screen.getByTestId("agent-message")).toHaveTextContent(/^Grok Bot.*Stop that\.$/);
	});

	it("keeps the image on a steer it sent", () => {
		renderOrchestrator([
			{ ...automation("t1", 0, "List the open PRs."), origin: "human" },
			{
				kind: "activity", id: "t1-steer", turnId: "t1", sequence: 12, revision: 0, activityKind: "system", status: "completed", summary: "Look at this.", createdAt: at(1),
				detail: { event: "steer", text: "Look at this.", origin: "human", senderDisplayName: "Grok Bot", content: [{ type: "image", mimeType: "image/png", data: "eA==" }] },
			},
			reply("t1", 2, "Looked."),
		]);

		expect(screen.getByTestId("agent-message")).toHaveTextContent(/^Grok Bot.*Look at this\.$/);
		expect(screen.getByAltText("Steered attachment 1")).toBeInTheDocument();
	});

	it("names the sender of a steered command that has no text prefix", () => {
		renderOrchestrator([
			{ ...automation("t1", 0, "List the open PRs."), origin: "human" },
			{
				kind: "activity", id: "t1-steer", turnId: "t1", sequence: 12, revision: 0, activityKind: "system", status: "completed", summary: "/compact", createdAt: at(1),
				detail: { event: "steer", text: "/compact", origin: "automation", senderDisplayName: "Grok Bot" },
			},
			reply("t1", 2, "Compacted."),
		]);

		expect(screen.getByTestId("agent-message")).toHaveTextContent(/^Grok Bot.*\/compact$/);
	});

	it("names an agent ao send noted by its harness id, with that agent's logo", () => {
		renderOrchestrator([automation("t1", 1, "[via codex on Air] Ship it."), reply("t1", 2, "Shipped.")]);

		const message = screen.getByTestId("agent-message");
		expect(message).toHaveTextContent(/^Codex on Air.*Ship it\.$/);
		expect(message.querySelector("img")).not.toBeNull();
	});

	it("matches a capitalized harness token name to its logo without matching unrelated multi-word names", () => {
		renderOrchestrator([
			{ ...automation("t1", 1, "[via Perplexity] Check SEO."), senderDisplayName: "Perplexity" },
			reply("t1", 2, "Checked."),
			{ ...automation("t2", 3, "[via Claude Code] Review diff."), senderDisplayName: "Claude Code" },
			reply("t2", 4, "Reviewed."),
			{ ...automation("t3", 5, "[via Continue Bot] Ping."), senderDisplayName: "Continue Bot" },
			reply("t3", 6, "Pong."),
		]);

		const [perplexity, claude, other] = screen.getAllByTestId("agent-message");
		expect(perplexity).toHaveTextContent(/^Perplexity.*Check SEO\.$/);
		expect(perplexity!.querySelector("img")).not.toBeNull();
		expect(claude).toHaveTextContent(/^Claude Code.*Review diff\.$/);
		expect(claude!.querySelector("img")).not.toBeNull();
		expect(other).toHaveTextContent(/^Continue Bot.*Ping\.$/);
		expect(other!.querySelector("img")).toBeNull();
	});

	it("reads the sender name AO stored, with or without the prefix", () => {
		renderOrchestrator([
			{ ...automation("t1", 1, "[via ao send on mac-pro] Ship it."), senderDisplayName: "claude-code on mac-pro" },
			reply("t1", 2, "Shipped."),
			{ ...automation("t2", 3, "/compact"), origin: "human", senderDisplayName: "ao send on mac-pro" },
			reply("t2", 4, "Compacted."),
		]);

		const [named, slash] = screen.getAllByTestId("agent-message");
		expect(named).toHaveTextContent(/^Claude Code on mac-pro.*Ship it\.$/);
		expect(slash).toHaveTextContent(/^Terminal on mac-pro.*\/compact$/);
		expect(slash!.querySelector("img")).toBeNull();
	});

	it("names the automation behind a run's prompt, whether it opened the session or resumed it", () => {
		renderOrchestrator([
			{ ...automation("t1", 1, ask), origin: "human", senderDisplayName: "Nightly triage", clientMessageId: "automation-run-1" },
			reply("t1", 2, "Done."),
			{ ...automation("t2", 3, ask), clientMessageId: "automation-run-2" },
			reply("t2", 4, "Done again."),
			{ ...automation("t3", 5, ask), senderLabel: "Daily debt", clientMessageId: "automation-run-3" },
			reply("t3", 6, "Done on Cloud."),
		], vi.fn(), [], "worker");

		const [named, older, cloud] = screen.getAllByTestId("agent-message");
		expect(within(cloud!).getByRole("link", { name: "Daily debt" })).toHaveAttribute("href", "ao://automations");
		expect(within(named!).getByRole("link", { name: "Nightly triage" })).toHaveAttribute("href", "ao://automations");
		expect(named).toHaveTextContent(ask);
		expect(within(older!).getByRole("link", { name: "Automation" })).toBeInTheDocument();
		expect(named!.closest("[data-find-message-id]")?.querySelector("[data-chat-message-body]")).toHaveTextContent(ask);
		expect(older!.closest("[data-find-message-id]")).toBeNull();
	});

	it("draws a spawn brief whose orchestrator is not listed as an unlinked orchestrator row, never as its person's", () => {
		renderOrchestrator([
			{ ...automation("t1", 1, "## Task\nFix the build"), origin: "human", authorName: "Ada", senderSessionId: "orch-1", senderProjectId: "proj-1", senderDisplayName: "Juniper" },
			reply("t1", 2, "On it."),
		], vi.fn(), [], "worker");

		const row = screen.getByTestId("agent-message");
		expect(row).toHaveTextContent("Orchestrator");
		expect(row).not.toHaveTextContent("Ada");
		expect(within(row).queryByRole("link")).toBeNull();
	});

	it("leaves a named AO Cloud automation to its own row", () => {
		renderOrchestrator([{ ...automation("t1", 1, ask), senderLabel: "Orchestrator", senderDisplayName: "Orchestrator" }, reply("t1", 2, "Ok.")], vi.fn(), [], "worker");

		expect(screen.queryByTestId("agent-message")).not.toBeInTheDocument();
	});

	it("keeps a message an AO session sent as that session's, whatever its text says", () => {
		renderOrchestrator([{ ...automation("t1", 1, `[via Grok Bot] ${ask}`), senderSessionId: "proj-404" }, reply("t1", 2, "Ok.")], vi.fn(), [], "worker");

		expect(screen.queryByTestId("agent-message")).not.toBeInTheDocument();
	});
});

describe("the V1 → V2 marker", () => {
	const marker: ConversationActivity = {
		kind: "activity", id: "ao-orchestrator-v2", sequence: 10, revision: 0, activityKind: "system",
		status: "completed", summary: "V1 → V2", createdAt: at(5), detail: { event: "orchestrator.v2" },
	};
	const items = (): ConversationItem[] => [
		{ ...automation("t1", 1, "Check usage."), sequence: 1 }, { ...reply("t1", 1, "Usage is fine."), sequence: 3 },
		marker,
		{ ...automation("t2", 6, "What next?"), sequence: 11 }, { ...reply("t2", 6, "Shipping the fix."), sequence: 12 },
	];
	const chatOf = (chat: ConversationSnapshot) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		return (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatBotIdentity.Provider value={{ name: "Juno", face: <span data-testid="bot-face" /> }}>
						<BubbleReplies.Provider value>
							<ChatWorkspace snapshot={chat} sessionRole="orchestrator" />
						</BubbleReplies.Provider>
					</ChatBotIdentity.Provider>
				</TooltipProvider>
			</QueryClientProvider>
		);
	};
	const renderBotChat = (chat: ConversationItem[]) => render(chatOf(snapshot(chat, "completed")));

	it("draws the move to Orchestrator V2 as one switch line between the V1 history and what follows", () => {
		renderOrchestrator(items());
		const line = screen.getByRole("separator", { name: "Switched to bot" });
		expect(screen.getAllByRole("separator", { name: /^Switched to/ })).toHaveLength(1);
		expect(screen.queryByText("V1 → V2")).not.toBeInTheDocument();
		expect(screen.getByText("Usage is fine.").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(line.compareDocumentPosition(screen.getByText("Shipping the fix.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps what automations opened before the move, and hides it after", () => {
		expect([...daemonTurnIds({ items: items(), turns: [] })]).toEqual(["t2"]);
	});

	it("drops repeated empty round trips without changing the replies on either side", () => {
		const back: ConversationActivity = { ...marker, id: "back", sequence: 13, detail: { event: "orchestrator.v1" } };
		renderBotChat([
			...items(), back, { ...marker, id: "again", sequence: 14 },
			{ ...back, id: "back-again", sequence: 15 }, { ...marker, id: "again-2", sequence: 16 },
			{ ...reply("t3", 9, "Shipped."), sequence: 17 },
		]);
		expect(screen.queryByRole("separator", { name: "Switched back to Orchestrator" })).toBeNull();
		expect(screen.getAllByRole("separator", { name: "Switched to Juno" })).toHaveLength(1);
		expect(screen.getByText("Usage is fine.").closest(".chat-bubble")).toBeNull();
		expect(screen.getByText("Shipped.").closest(".chat-bubble")).not.toBeNull();
	});

	it("keeps the original reply style when the only switches cancel each other", () => {
		const back: ConversationActivity = { ...marker, id: "back", sequence: 11, detail: { event: "orchestrator.v1" } };
		renderBotChat([...items().slice(0, 3), back]);
		expect(screen.queryByRole("separator", { name: /^Switched/ })).toBeNull();
		expect(screen.getByText("Usage is fine.").closest(".chat-bubble")).toBeNull();
	});

	it("names the bot, and keeps the bubbles of a bot's chat below the line", () => {
		renderBotChat(items());
		const line = screen.getByRole("separator", { name: "Switched to Juno" });
		expect(within(line).getByTestId("bot-face")).toBeInTheDocument();
		// The words on the line are the bot's name alone: no "bot", no dot.
		expect(line).toHaveTextContent(/^Switched to Juno$/);
		// Above the line the V1 reply keeps its look; below it the reply is a bubble.
		expect(screen.getByText("Usage is fine.").closest(".chat-bubble")).toBeNull();
		expect(screen.getByText("Shipping the fix.").closest(".chat-bubble")).not.toBeNull();
	});

	it("puts a time over the person's messages below the line only, not over the orchestrator's history above it", () => {
		const said = (turnId: string, minute: number, text: string): ConversationMessage => ({ ...automation(turnId, minute, text), id: `${turnId}-ask`, origin: "human" });
		renderBotChat([
			{ ...said("t1", 1, "resolve conflicts here"), sequence: 1 }, { ...reply("t1", 1, "On it."), sequence: 3 },
			marker,
			{ ...said("t2", 30, "run this locally"), sequence: 11 }, { ...reply("t2", 30, "Running it."), sequence: 12 },
		]);
		const stamps = [...document.querySelectorAll("[data-message-time-stamp]")];
		expect(stamps).toHaveLength(1);
		const line = screen.getByRole("separator", { name: "Switched to Juno" });
		expect(line.compareDocumentPosition(stamps[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps the bot's chat as it was once Orchestrator V2 is off, with a line where it switched back", () => {
		const back: ConversationActivity = { ...marker, id: "ao-orchestrator-v1", sequence: 20, summary: "V2 → V1", createdAt: at(8), detail: { event: "orchestrator.v1" } };
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatBotIdentity.Provider value={{ name: "Juno", face: <span data-testid="bot-face" /> }}>
						<BotEraLook.Provider value={{ face: <span data-testid="era-face" />, bubbles: true }}>
							<ChatWorkspace
								snapshot={snapshot([...items(), back, { ...automation("t3", 9, "And now?"), sequence: 21 }, { ...reply("t3", 9, "Back to normal."), sequence: 22 }], "completed")}
								sessionRole="orchestrator"
							/>
						</BotEraLook.Provider>
					</ChatBotIdentity.Provider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		const toBot = screen.getByRole("separator", { name: "Switched to Juno" });
		const toOrchestrator = screen.getByRole("separator", { name: "Switched back to Orchestrator" });
		// Only the stretch between the two lines is the bot's: bubbles there, the orchestrator's look around it.
		expect(screen.getByText("Usage is fine.").closest(".chat-bubble")).toBeNull();
		expect(screen.getByText("Shipping the fix.").closest(".chat-bubble")).not.toBeNull();
		expect(screen.getByText("Back to normal.").closest(".chat-bubble")).toBeNull();
		expect(toBot.compareDocumentPosition(screen.getByText("Shipping the fix.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("Shipping the fix.").compareDocumentPosition(toOrchestrator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(toOrchestrator.compareDocumentPosition(screen.getByText("Back to normal.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps the V1 look on a turn drawn above the line whose reply came after it", () => {
		renderBotChat([
			{ ...automation("t1", 1, "Check usage."), sequence: 1 },
			marker,
			{ ...reply("t1", 1, "Usage is fine."), sequence: 11 },
			{ ...automation("t2", 6, "What next?"), sequence: 12 }, { ...reply("t2", 6, "Shipping the fix."), sequence: 13 },
		]);
		const line = screen.getByRole("separator", { name: "Switched to Juno" });
		expect(screen.getByText("Usage is fine.").compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("Usage is fine.").closest(".chat-bubble")).toBeNull();
		expect(screen.getByText("Shipping the fix.").closest(".chat-bubble")).not.toBeNull();
	});

	it("says V2 starts after the turn the switch found running, until that turn ends", () => {
		const cut: ConversationItem[] = [{ ...automation("t1", 1, "Check usage."), sequence: 1 }, marker];
		const { rerender } = render(chatOf(snapshot(cut, "running")));
		const pending = screen.getByRole("separator", { name: "Orchestrator V2 starts after this turn" });
		const working = screen.getByTestId("live-working-label");
		expect(working.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.queryByTestId("bot-face")).toBeNull();
		rerender(chatOf(snapshot(cut, "completed")));
		expect(screen.getByRole("separator", { name: "Switched to Juno" })).toBeInTheDocument();
		rerender(chatOf(snapshot([marker, { ...automation("t2", 6, "What next?"), sequence: 12 }], "running")));
		expect(screen.getByRole("separator", { name: "Switched to Juno" })).toBeInTheDocument();
	});

	it("opens the bot's name on a line only seconds old, once, and not on one stamped ahead of this clock", async () => {
		const withLine = (line: ConversationActivity) => items().map((item) => (item === marker ? line : item));
		const reveal = () => screen.getByText("Switched to Juno").closest(".grid");
		const fresh = { ...marker, id: "v2-fresh", createdAt: new Date(Date.now() - 1000).toISOString() };
		const first = renderBotChat(withLine(fresh));
		expect(reveal()).toHaveClass("grid-cols-[0fr]");
		await waitFor(() => expect(reveal()).toHaveClass("grid-cols-[1fr]"));
		first.unmount();
		// Mounted again, as a windowed chat does on scrolling back, it stays open.
		const again = renderBotChat(withLine(fresh));
		expect(reveal()).toHaveClass("grid-cols-[1fr]");
		again.unmount();
		renderBotChat(withLine({ ...marker, id: "v2-ahead", createdAt: new Date(Date.now() + 60_000).toISOString() }));
		expect(reveal()).toHaveClass("grid-cols-[1fr]");
	});
});

describe("Orchestrator V2 chat", () => {
	const human = (turnId: string, minute: number, text: string): ConversationMessage => ({ ...automation(turnId, minute, text), id: `${turnId}-ask`, origin: "human" });
	const items: ConversationItem[] = [
		human("t1", 1, "What is happening?"), reply("t1", 1, "All quiet so far."),
		report("t2", 2, "[done] [Audit usage](ao://sessions/proj/proj-288)\nusage audit merged"), reply("t2", 2, "Noted the merge."),
		automation("t3", 3, "Your follow-up fu_1 is due: check CI"), reply("t3", 3, "CI is green."),
	];
	function renderInMode(orchestratorMode: "v1" | "v2", list: ConversationItem[] = items, bubbles = false) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<BubbleReplies.Provider value={bubbles}>
						<ChatWorkspace snapshot={snapshot(list)} sessionRole="orchestrator" orchestratorV2={orchestratorMode === "v2"} />
					</BubbleReplies.Provider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
	}

	it("shows only the user's turns: no reports, wakes or replies to them", () => {
		renderInMode("v2");
		expect(screen.getByText("All quiet so far.")).toBeInTheDocument();
		for (const hidden of ["Noted the merge.", "usage audit merged", "Your follow-up fu_1 is due: check CI", "CI is green."]) {
			expect(screen.queryByText(hidden)).not.toBeInTheDocument();
		}
	});

	it("never shows a wake turn's own reply, even one that asks or concerns a worker needing the user; a turn that failed on the user's account still shows", () => {
		const needing: ConversationItem[] = [
			report("t4", 4, "[done] [Audit usage](ao://sessions/proj/proj-288)\nmerged"), reply("t4", 4, "Merged. Should I start the release now?"),
			report("t5", 5, "[needs_input] [Checkout](ao://sessions/proj/proj-290)\nwhich region?"), reply("t5", 5, "Checkout is waiting on a region."),
			automation("t6", 6, "Your follow-up fu_2 is due: check the deploy"), reply("t6", 6, "Looked at the deploy."),
			automation("t7", 7, "Your follow-up fu_3 is due: nothing to say"), reply("t7", 7, "Nothing new."),
		];
		const value = snapshot(needing);
		value.turns = value.turns.map((turn) => turn.id === "t6" ? { ...turn, state: "failed", failureCode: "auth_required", error: "Sign in again" } : turn);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace snapshot={value} sessionRole="orchestrator" orchestratorV2 />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.queryByText("Merged. Should I start the release now?")).not.toBeInTheDocument();
		expect(screen.queryByText("Checkout is waiting on a region.")).not.toBeInTheDocument();
		expect(screen.getByText("Looked at the deploy.")).toBeInTheDocument();
		expect(screen.queryByText("Nothing new.")).not.toBeInTheDocument();
	});

	describe("quick replies", () => {
		const replies = [{ label: "Merge it", text: "Yes, merge the links fix.", recommended: true }, { label: "Not yet", text: "Not yet" }];
		const session = { id: "s1", workspaceId: "p1", workspaceName: "p", title: "Nova", provider: "claude-code", kind: "orchestrator", mode: "chat", status: "idle", updatedAt: at(1), prs: [], cloud: { orgId: "o1", orchestratorV2: true } } as unknown as WorkspaceSession;
		const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({ sessionId: "s1", sequence, type, payload, createdAt: at(sequence) });
		const offer = (turnId: string, detail: unknown = { replies }) => ({ turnId, activity: { id: "quick-replies", kind: "quick_replies", status: "completed", summary: "", detail } });
		const asked = "The links fix is ready. Merge it?";
		const cloudEvents = [
			event(1, "chat.user_message", { turnId: "you", text: "How is it going?" }),
			event(2, "chat.turn_started", { turnId: "you" }),
			event(3, "chat.activity", offer("you")),
			event(4, "chat.assistant_delta", { turnId: "you", itemId: "a", text: asked, attempt: 1 }),
			event(5, "chat.turn_completed", { turnId: "you" }),
		];
		const localChat = (): ConversationSnapshot => {
			const value = snapshot([{ ...automation("you", 1, "How is it going?"), origin: "human" }, reply("you", 1, asked)]);
			value.turns[0]!.quickReplies = { replies, sequence: 11 };
			return value;
		};
		const later = (item: ConversationItem, state: ConversationTurn["state"] = "completed"): ConversationSnapshot => {
			const value = localChat();
			return { ...value, latestSequence: item.sequence, items: [...value.items, item], turns: [...value.turns, { id: item.turnId!, state, requestedAt: item.createdAt }] };
		};
		const show = (value: ConversationSnapshot, props: Partial<ComponentProps<typeof ChatWorkspace>> = {}) => {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			queryClient.setQueryData(workspaceQueryKey, []);
			const chat = (next: ConversationSnapshot, more = props) => (
				<QueryClientProvider client={queryClient}>
					<TooltipProvider>
						<BubbleReplies.Provider value>
							<ChatWorkspace snapshot={{ ...next, items: botChatItems(next.items) }} wakeTurnIds={daemonTurnIds(next)} sessionRole="orchestrator" orchestratorV2 onSend={vi.fn()} {...more} />
						</BubbleReplies.Provider>
					</TooltipProvider>
				</QueryClientProvider>
			);
			const view = render(chat(value));
			return (next: ConversationSnapshot, more?: typeof props) => view.rerender(chat(next, { ...props, ...more }));
		};
		const strip = () => screen.queryByRole("group", { name: "Suggested replies" });

		it.each([
			["a local or remote chat", localChat],
			["a Cloud chat", () => toSnapshot(session, cloudEvents)],
		])("sends a pick once as the user's message in %s", async (_name, chat) => {
			let accept = () => {};
			const onSend = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
			show(chat(), { onSend });
			const chips = within(strip()!).getAllByRole("button");
			expect(chips.map((chip) => chip.textContent)).toEqual(["Merge it, Recommended", "Not yet"]);
			expect(strip()!.closest("[data-chat-message-role='assistant']")).toHaveTextContent(asked);
			fireEvent.click(chips[0]!);
			fireEvent.click(chips[0]!);
			fireEvent.click(chips[1]!);
			expect(chips.every((chip) => (chip as HTMLButtonElement).disabled)).toBe(true);
			await act(async () => accept());
			expect(onSend).toHaveBeenCalledTimes(1);
			expect((onSend.mock.calls as unknown[][])[0]!.slice(0, 2)).toEqual(["Yes, merge the links fix.", undefined]);
			expect(strip()).not.toBeInTheDocument();
		});

		it("offers the replies again under the same message id when a send fails", async () => {
			const onSend = vi.fn().mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"))
				.mockRejectedValueOnce(Object.assign(new Error("switching"), { code: "CHAT_INTERFACE_TRANSITION" })).mockResolvedValueOnce(undefined);
			show(localChat(), { onSend });
			const pick = async (name: RegExp, sends: number) => {
				await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
				fireEvent.click(screen.getByRole("button", { name }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(sends));
			};
			await pick(/Merge it/, 1);
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t send your message");
			await pick(/Not yet/, 2);
			await pick(/Merge it/, 3);
			await pick(/Merge it/, 4);
			await waitFor(() => expect(strip()).not.toBeInTheDocument());
			const [merge, notYet, ...mergeAgain] = onSend.mock.calls.map((call) => call[2] as string);
			expect(merge).toMatch(/\S/);
			expect(notYet).toMatch(/\S/);
			expect(notYet).not.toBe(merge);
			expect(mergeAgain).toEqual([merge, merge]);
		});

		it("shows them only under the orchestrator's latest message, until the user writes", () => {
			const update = show(localChat());
			expect(strip()).toBeInTheDocument();
			update(localChat(), { localEchos: [{ clientMessageId: "c1", text: "Hold on", createdAt: at(2) }] });
			expect(strip()).not.toBeInTheDocument();
			update(later({ ...automation("next", 2, "Hold on"), origin: "human" }, "queued"));
			expect(strip()).not.toBeInTheDocument();
			update(later(automation("wake", 2, "Why you woke: the audit finished.")));
			expect(strip()).toBeInTheDocument();
			update(later({ kind: "activity", id: "told", turnId: "wake", sequence: 23, revision: 0, activityKind: "system", status: "completed", summary: "Audit is clean.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Audit is clean." } }, createdAt: at(2) }));
			expect(strip()).not.toBeInTheDocument();
		});

		it("sits under a wake's message, and not under one the user never sees", () => {
			const wake = [
				event(6, "chat.user_message", { turnId: "wake", origin: "automation", text: "Why you woke: Audit finished." }),
				event(7, "chat.turn_started", { turnId: "wake" }),
				event(8, "chat.activity", offer("wake")),
				event(9, "chat.assistant_delta", { turnId: "wake", itemId: "b", text: "[ask] Audit is clean. Merge it?", attempt: 1 }),
				event(10, "chat.turn_completed", { turnId: "wake" }),
			];
			const told = event(11, "chat.activity", { turnId: "wake", activity: { id: "t", kind: "system", status: "completed", summary: "Audit is clean. Merge it?", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Audit is clean. Merge it?", wakeKey: "w" } } } });
			const update = show(toSnapshot(session, wake));
			expect(strip()).not.toBeInTheDocument();
			update(toSnapshot(session, [...wake, told]));
			expect(strip()!.closest("[data-orchestrator-message='tell']")).toHaveTextContent("Audit is clean. Merge it?");
		});

		it("goes once the turn that offered them works on or takes in another message", () => {
			const update = show(localChat());
			const since = (item: Partial<ConversationActivity>, text = "The audit failed. Delete the old branch?"): ConversationSnapshot => {
				const value = localChat();
				const step = { kind: "activity", id: "step", turnId: "you", sequence: 13, revision: 0, status: "completed", createdAt: at(1), ...item } as ConversationActivity;
				return { ...value, latestSequence: 14, items: [...value.items, step, { ...reply("you", 1, text), id: "last", sequence: 14 }] };
			};
			expect(strip()).toBeInTheDocument();
			update(since({ activityKind: "command", summary: "git branch" }));
			expect(screen.getByText("The audit failed. Delete the old branch?")).toBeInTheDocument();
			expect(strip()).not.toBeInTheDocument();
			update(since({ activityKind: "system", summary: "The audit failed.", detail: { event: "steer", senderSessionId: "w1", text: "The audit failed." } }));
			expect(strip()).not.toBeInTheDocument();
			const answered = (sequence: number, ...more: ConversationItem[]): ConversationSnapshot => {
				const value = localChat();
				value.turns[0]!.quickReplies = { replies, sequence };
				return { ...value, latestSequence: 14, items: [...value.items, ...more] };
			};
			const asks = localChat().items.at(-1)!.sequence;
			const late = (activityKind: ConversationActivity["activityKind"], summary: string) =>
				answered(asks, { kind: "activity", id: "step", turnId: "you", sequence: 13, revision: 0, activityKind, status: "completed", summary, createdAt: at(1) });
			for (const summary of ["mcp__ao__suggest_replies", "ao: suggest_replies"]) {
				update(late("mcp_tool", summary));
				expect(strip()).toBeInTheDocument();
			}
			update(late("mcp_tool", "Inspect suggest_replies validation"));
			expect(strip()).not.toBeInTheDocument();
			update(late("reasoning", "Thinking"));
			expect(strip()).toBeInTheDocument();
			update(answered(asks - 1, { ...reply("you", 1, "Actually, delete the old branch?"), id: "last", sequence: 14 }));
			expect(strip()).not.toBeInTheDocument();
		});

		it("stays under its message when a later wake offers replies the user never sees", () => {
			const update = show(localChat());
			const silent = later(automation("wake", 2, "Why you woke: the audit finished."));
			silent.items = [...silent.items, reply("wake", 2, "[silent] Nothing new.")];
			silent.turns[1]!.quickReplies = { replies: [{ label: "Yes", text: "Yes" }, { label: "No", text: "No" }], sequence: 21 };
			update(silent);
			expect(within(strip()!).getByRole("button", { name: /Merge it/ })).toBeInTheDocument();
		});

		it("can't be picked while messages can't be sent, as when the host is away", () => {
			const onSend = vi.fn();
			show(localChat(), { onSend, hostAway: true, sendBlockedReason: "Can't reach the host" });
			const chip = screen.getByRole("button", { name: /Merge it/ });
			expect(chip).toBeDisabled();
			fireEvent.click(chip);
			expect(onSend).not.toHaveBeenCalled();
		});

		it("ignores replies it cannot draw", () => {
			const events = (detail: unknown) => cloudEvents.map((entry) => (entry.sequence === 3 ? event(3, "chat.activity", offer("you", detail)) : entry));
			const update = show(toSnapshot(session, events({ replies: [{ label: "Only one", text: "Only one" }, { label: 3 }, null] })));
			expect(screen.getByText(asked)).toBeInTheDocument();
			expect(strip()).not.toBeInTheDocument();
			update(toSnapshot(session, events("later format")));
			expect(strip()).not.toBeInTheDocument();
		});
	});

	it("draws no bubble or working row for Cloud wakes and feedback that end in an ellipsis, or for one before a reply, live or replayed", () => {
		const session = { id: "s1", workspaceId: "p1", workspaceName: "p", title: "Nova", provider: "claude-code", kind: "orchestrator", mode: "chat", status: "working", updatedAt: at(1), prs: [], cloud: { orgId: "o1", orchestratorV2: true } } as unknown as WorkspaceSession;
		const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({ sessionId: "s1", sequence, type, payload, createdAt: at(sequence) });
		const events = [
			event(1, "chat.user_message", { turnId: "you", text: "Watch CI for me." }),
			event(2, "chat.turn_started", { turnId: "you" }),
			event(2.1, "chat.assistant_delta", { turnId: "you", itemId: "dots", text: "…", attempt: 1 }),
			event(2.2, "chat.activity", { turnId: "you", activity: { id: "thought", kind: "reasoning", status: "completed", summary: "Reasoning", detail: { text: "Which checks?" } } }),
			event(3, "chat.assistant_delta", { turnId: "you", itemId: "a", text: "Watching it…", attempt: 1 }),
			event(4, "chat.turn_completed", { turnId: "you" }),
			event(5, "chat.user_message", { turnId: "ci", origin: "automation", senderLabel: "GitHub", text: "CI passed on o/r#7" }),
			event(6, "chat.turn_started", { turnId: "ci" }),
			event(7, "chat.assistant_delta", { turnId: "ci", itemId: "b", text: "..", attempt: 1 }),
			event(8, "chat.assistant_delta", { turnId: "ci", itemId: "b", text: ".", attempt: 1 }),
			event(9, "chat.turn_completed", { turnId: "ci" }),
			event(10, "chat.user_message", { turnId: "wake", origin: "automation", text: "Why you woke: Audit finished." }),
			event(11, "chat.turn_started", { turnId: "wake" }),
			event(12, "chat.assistant_delta", { turnId: "wake", itemId: "c", text: "…", attempt: 1 }),
			event(13, "chat.turn_completed", { turnId: "wake" }),
			event(14, "chat.activity", { turnId: "wake", activity: { id: "t", kind: "system", status: "completed", summary: "…", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "…", wakeKey: "w" } } } }),
			event(15, "chat.activity", { turnId: "wake", activity: { id: "t2", kind: "system", status: "completed", summary: "…", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "…", detail: "Audit is clean.", wakeKey: "w2" } } } }),
		];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const chat = (seen: CloudCpClientEvent[]) => {
			const cloud = toSnapshot(session, seen);
			return (
				<QueryClientProvider client={queryClient}>
					<TooltipProvider>
						<BubbleReplies.Provider value>
							<ChatWorkspace snapshot={{ ...cloud, items: botChatItems(cloud.items) }} wakeTurnIds={daemonTurnIds(cloud)} sessionRole="orchestrator" orchestratorV2 />
						</BubbleReplies.Provider>
					</TooltipProvider>
				</QueryClientProvider>
			);
		};
		const replies = () => [...document.querySelectorAll("[data-chat-message-role='assistant']")].map((row) => row.textContent);
		const settled = () => {
			expect(replies()[0]).toMatch(/^Watching it…/);
			expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument();
		};
		const live = render(chat(events.slice(0, 2)));
		expect(screen.getByTestId("live-working-label")).toBeInTheDocument();
		for (let seen = 3; seen <= events.length; seen += 1) {
			live.rerender(chat(events.slice(0, seen)));
			expect(screen.queryByText(/^[.…]+$/)).not.toBeInTheDocument();
			if (events[seen - 1]!.type === "chat.turn_completed") settled();
			if (events[seen - 1]!.sequence < 3) expect(screen.getByTestId("live-working-label")).toBeInTheDocument();
		}
		const all = () => {
			settled();
			expect(document.body.textContent).toContain("Audit is clean.");
			expect(document.body.textContent).not.toMatch(/…\s*Audit/);
		};
		all();
		live.unmount();
		render(chat(events));
		all();
	});

	it("shows a wake turn that told the user, as the message alone, and keeps silent wakes hidden", () => {
		const told = (turnId: string, minute: number, message: OrchestratorMessageDetail): ConversationActivity => ({
			kind: "activity", id: `${turnId}-told`, turnId, sequence: minute * 10 + 3, revision: 0, activityKind: "system",
			status: "completed", summary: message.text, detail: { event: "orchestrator_message", orchestratorMessage: message }, createdAt: at(minute),
		});
		renderInMode("v2", [
			...items,
			automation("t4", 4, "Why you woke: B needs input.\nWake key: wk_1"), reply("t4", 4, "Telling the user."),
			told("t4", 4, { kind: "tell", text: "B needs a database choice. I recommend Postgres.", detail: "The schema needs JSON columns.", wakeKey: "wk_1" }),
			automation("t5", 5, "Why you woke: Timer 'check CI' fired.\nWake key: wk_2"), reply("t5", 5, "CI is still green."),
			automation("t6", 6, "Why you woke: Routine 'brief' is due.\nWake key: wk_3"),
			told("t6", 6, { kind: "digest", text: "While you were away", items: ["A merged the schema", "C started on the API"] }),
		]);
		expect(screen.getByText("B needs a database choice. I recommend Postgres.")).toBeInTheDocument();
		expect(screen.getByText(/The schema needs JSON columns/)).toBeInTheDocument();
		for (const told of ["B needs a database choice. I recommend Postgres.", "A merged the schema"]) {
			expect(screen.getByText(told).closest("[data-chat-message-role='assistant']")).not.toBeNull();
		}
		expect(screen.getByText("C started on the API")).toBeInTheDocument();
		expect(screen.queryByText("While you were away")).not.toBeInTheDocument();
		for (const hidden of ["Telling the user.", "CI is still green.", "Why you woke: B needs input.", "Why you woke: Timer 'check CI' fired."]) {
			expect(screen.queryByText(hidden, { exact: false })).not.toBeInTheDocument();
		}
	});

	it.each([
		["an approval", { kind: "activity", id: "t4-approval", turnId: "t4", sequence: 41, revision: 0, activityKind: "approval", status: "completed", summary: "Run ao spawn", createdAt: at(4) }],
		["the user's steer", { kind: "activity", id: "t4-steer", turnId: "t4", sequence: 41, revision: 0, activityKind: "system", status: "completed", summary: "Also check the docs.", createdAt: at(4), detail: { event: "steer", text: "Also check the docs." } }],
	] satisfies [string, ConversationActivity][])("shows the reply of a wake turn once when %s keeps the turn whole, and still shows a digest there", (_, yours) => {
		const told = (id: string, sequence: number, message: OrchestratorMessageDetail): ConversationActivity => ({
			kind: "activity", id, turnId: "t4", sequence, revision: 0, activityKind: "system", status: "completed", summary: message.text,
			detail: { event: "orchestrator_message", orchestratorMessage: message }, createdAt: at(4),
		});
		renderInMode("v2", [
			...items,
			automation("t4", 4, "Why you woke: Audit usage finished.\nWake key: wk_1"), yours,
			reply("t4", 4, "The audit is merged. Nothing else needs you."),
			told("t4-told", 43, { kind: "tell", text: "The audit is merged. Nothing else needs you.", wakeKey: "wk_1" }),
			told("t4-digest", 44, { kind: "digest", text: "While you were away", items: ["C started on the API"] }),
		]);
		expect(screen.getAllByText("The audit is merged. Nothing else needs you.")).toHaveLength(1);
		expect(screen.getByText("C started on the API")).toBeInTheDocument();
	});

	it("keeps a tell that says more than the reply of a whole wake turn, and one no reply matches", () => {
		const approval = (turnId: string, minute: number): ConversationActivity => ({
			kind: "activity", id: `${turnId}-approval`, turnId, sequence: minute * 10 + 1, revision: 0, activityKind: "approval", status: "completed", summary: "Run ao spawn", createdAt: at(minute),
		});
		const told = (turnId: string, minute: number, message: OrchestratorMessageDetail): ConversationActivity => ({
			kind: "activity", id: `${turnId}-told`, turnId, sequence: minute * 10 + 3, revision: 0, activityKind: "system", status: "completed", summary: message.text,
			detail: { event: "orchestrator_message", orchestratorMessage: message }, createdAt: at(minute),
		});
		renderInMode("v2", [
			...items,
			automation("t4", 4, "Why you woke: Routine 'brief' is due.\nWake key: wk_1"), approval("t4", 4), reply("t4", 4, "The brief is ready."),
			told("t4", 4, { kind: "tell", text: "The brief is ready.", detail: "Three pull requests merged overnight.", wakeKey: "wk_1" }),
			automation("t5", 5, "Why you woke: Deploy finished.\nWake key: wk_2"), approval("t5", 5), reply("t5", 5, "Checking the deploy."),
			told("t5", 5, { kind: "tell", text: "The audit from the earlier chat is merged.", wakeKey: "wk_0" }),
		]);
		expect(screen.getAllByText("The brief is ready.")).toHaveLength(1);
		expect(screen.getByText("Three pull requests merged overnight.")).toBeInTheDocument();
		expect(screen.getByText("Checking the deploy.")).toBeInTheDocument();
		expect(screen.getByText("The audit from the earlier chat is merged.")).toBeInTheDocument();
	});

	it.each([false, true])("hides the reply of a wake turn that started a worker and ended in a digest (bubbles %s)", (bubbles) => {
		const turn = "t9";
		renderInMode("v2", [
			...items,
			automation(turn, 9, "Why you woke: Allow seconds finished. Your watch on Allow seconds was waiting for this.\nWake key: wk_9\n\nWhat's new:\n\n[Allow seconds](ao://sessions/proj/proj-8):\n- [done] Fixed run duration seconds bug.\n  pr_created: https://github.com/o/r/pull/28\n\nStatus:\n- [Allow seconds](ao://sessions/proj/proj-8): working; last report done 1m ago\nRepos: web\n\nWhat you write after your last command reaches the user as a notification. Start it with [digest] to put it in their digest instead, or end with no text if nothing here needs them."),
			{ kind: "activity", id: "t9-spawn-cmd", turnId: turn, sequence: 91, revision: 0, activityKind: "command", status: "completed", summary: "ao spawn --orchestrator proj --name 'Green preview'", detail: { command: "ao spawn --orchestrator proj --name 'Green preview'", output: "spawned session proj-9" }, createdAt: at(9) },
			{ kind: "activity", id: "ao-action:session.spawned:proj-9", turnId: turn, sequence: 92, revision: 0, activityKind: "ao_action", status: "completed", summary: "Spawned an agent", detail: { action: "session.spawned", operationId: "proj-9", targetSessionId: "proj-9" }, createdAt: at(9) },
			{ ...reply(turn, 9, "The seconds fix is ready for review in PR #28. Phone keypads have no colon key."), sequence: 93 },
			{ kind: "activity", id: "t9-told", turnId: turn, sequence: 94, revision: 0, activityKind: "system", status: "completed", summary: "While you were away", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "digest", text: "While you were away", items: ["Seconds fix is up for review."] } }, createdAt: at(10) },
		], bubbles);
		expect(screen.getByText("Seconds fix is up for review.")).toBeInTheDocument();
		expect(screen.queryByText(/The seconds fix is ready for review/)).not.toBeInTheDocument();
	});

	it("draws the link of a tell that an older daemon cut inside it", () => {
		const turn = "t8";
		const orchestratorMessage = { kind: "tell" as const, text: "Nothing merged: [before and…", detail: "after](ao://sessions/demo/demo-13/artifacts/pr-12322-before-after.png).\n\nThe V2 pickers changed." };
		const all: ConversationItem[] = [
			...items,
			automation(turn, 8, "Why you woke: Green preview finished. Your watch was waiting for this.\nWake key: wk_8"),
			{ kind: "activity", id: "t8-told", turnId: turn, sequence: 82, revision: 0, activityKind: "system", status: "completed", summary: orchestratorMessage.text, detail: { event: "orchestrator_message", orchestratorMessage }, createdAt: at(8) },
		];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		const { container } = render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatWorkspace snapshot={snapshot(botChatItems(all))} wakeTurnIds={daemonTurnIds({ items: all, turns: [] })} sessionRole="orchestrator" orchestratorV2 />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		const told = container.querySelector("[data-orchestrator-message]")!;
		expect(told.textContent).toContain("before and after");
		expect(told.textContent).not.toMatch(/\]\(|ao:\/\/|…/);
		expect(screen.getByText("The V2 pickers changed.")).toBeInTheDocument();
	});

	it("hides a wake's reply in the orchestrator page's chat, which drops AO's prompts before grouping", () => {
		const turn = "t8";
		const all: ConversationItem[] = [
			...items,
			automation(turn, 8, "Why you woke: Green preview finished. Your watch was waiting for this.\nWake key: wk_8"),
			{ kind: "activity", id: "t8-told", turnId: turn, sequence: 82, revision: 0, activityKind: "system", status: "completed", summary: "Green preview is ready.", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Green preview is ready. Add more colors?" } }, createdAt: at(8) },
			{ ...reply(turn, 8, "The green preview is ready to compare with the current blue."), sequence: 83 },
		];
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<BubbleReplies.Provider value>
						<ChatWorkspace snapshot={snapshot(botChatItems(all))} wakeTurnIds={daemonTurnIds({ items: all, turns: [] })} sessionRole="orchestrator" orchestratorV2 />
					</BubbleReplies.Provider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		expect(screen.getByText("Green preview is ready. Add more colors?")).toBeInTheDocument();
		expect(screen.queryByText(/ready to compare with the current blue/)).not.toBeInTheDocument();
	});

	describe("while it works", () => {
		const running = (turnId: string, list: ConversationItem[], queued: string[] = []): ConversationSnapshot => {
			const value = snapshot(list);
			return {
				...value,
				controller: { ...value.controller, state: "busy" },
				turns: value.turns.map((turn) => turn.id === turnId ? { ...turn, state: "running", completedAt: undefined } : queued.includes(turn.id) ? { ...turn, state: "queued", completedAt: undefined } : turn),
			};
		};
		const show = (value: ConversationSnapshot, props: Partial<ComponentProps<typeof ChatWorkspace>> = {}, bubbles = true) => {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			queryClient.setQueryData(workspaceQueryKey, []);
			return render(
				<QueryClientProvider client={queryClient}>
					<TooltipProvider>
						<LiveWorkingMarkOverride.Provider value={bubbles ? <i data-testid="bot-face" /> : undefined}>
							<BubbleReplies.Provider value={bubbles}>
								<ChatWorkspace snapshot={value} sessionRole="orchestrator" orchestratorV2 {...props} />
							</BubbleReplies.Provider>
						</LiveWorkingMarkOverride.Provider>
					</TooltipProvider>
				</QueryClientProvider>,
			);
		};
		const wake = automation("t3", 3, "Your follow-up fu_1 is due: check CI");
		const busy: ConversationActivity = { ...command("t3", 3, "gh pr checks"), status: "running" };
		const typed = (turnId: string, text: string): ConversationMessage => ({ ...reply(turnId, 4, text), id: `${turnId}-typing`, streaming: true });
		const workingRows = () => [...screen.queryAllByTestId("bot-working-bubble"), ...screen.queryAllByTestId("live-working-label")];
		const cloudSession = {
			id: "session-1", workspaceId: "project-1", workspaceName: "agent-orchestrator", title: "Orchestrator", provider: "claude-code", kind: "orchestrator",
			mode: "chat", status: "working", updatedAt: at(4), activity: { state: "active", lastActivityAt: at(4) }, prs: [], cloud: { orgId: "org-1" },
		} satisfies WorkspaceSession;

		const joinedBy = (sequence: number): ConversationActivity => ({
			kind: "activity", id: "steer-1", turnId: "t3", sequence, revision: 0, activityKind: "system", status: "completed",
			summary: "What is the status?", createdAt: at(5), detail: { event: "steer", origin: "human", text: "What is the status?" },
		});
		const question = (turnId: string, sequence: number, action?: "accept" | "cancel"): ConversationActivity => ({
			kind: "activity", id: `${turnId}-question`, turnId, sequence, revision: 0, activityKind: "user_input", status: action ? "resolved" : "pending",
			summary: "Which one?", createdAt: at(5), requestId: "ask:1", detail: {}, inputResponse: action ? { action, content: { q: "A" } } : undefined,
		});
		const later = (sequence: number, item: ConversationItem): ConversationItem => ({ ...item, id: `${item.id}-${sequence}`, sequence });

		it.each([["bubbles", true], ["plain", false]])("stays quiet for work it opened by itself (%s)", (_name, bubbles) => {
			for (const items of [
				[wake, busy],
				[wake, typed("t3", "CI is green.")],
				[wake, question("t3", 50, "cancel"), later(60, busy)],
				[wake, busy, joinedBy(50), later(60, reply("t3", 6, "All green.")), later(70, busy)],
			]) {
				const view = show(running("t3", items), {}, bubbles);
				expect(workingRows()).toHaveLength(0);
				view.unmount();
			}
			show(running("t3", [wake, busy, joinedBy(50), later(60, reply("t3", 6, "All green.")), { ...typed("t3", "One more thing."), sequence: 70 }]), {}, bubbles);
			expect(workingRows()).toHaveLength(1);
			expect(workingRows()[0]).toHaveTextContent("Typing");
		});

		it.each([["bubbles", true], ["plain", false]])("says it is working while the user waits for an answer (%s)", (_name, bubbles) => {
			const interim = reply("t3", 4, "I am working on it.");
			for (const items of [
				[human("t3", 3, "Check CI")],
				[human("t3", 3, "Check CI"), busy],
				[human("t3", 3, "Check CI"), interim, later(60, busy)],
				[human("t3", 3, "Check CI"), question("t3", 50, "accept"), later(60, reply("t3", 6, "I am working on it.")), later(70, busy)],
				[wake, question("t3", 50, "accept"), later(60, reply("t3", 6, "I am working on it.")), later(70, busy)],
				[wake, busy, joinedBy(50)],
				[wake, busy, joinedBy(50), later(60, busy)],
			]) {
				const view = show(running("t3", items), {}, bubbles);
				expect(workingRows()).toHaveLength(1);
				view.unmount();
			}
			const ended = snapshot([human("t3", 3, "Fix it"), reply("t3", 4, "I gave it to a worker.")]);
			show(ended, {}, bubbles);
			expect(workingRows()).toHaveLength(0);
		});

		it("says it is working under the user's queued message, not the turn it waits for", () => {
			show(running("t3", [human("t3", 3, "Run the tests"), busy, { ...human("t4", 4, "What is the status?"), delivery: "queued" }], ["t4"]));
			expect(workingRows()).toHaveLength(1);
			expect(workingRows()[0]!.closest("[data-chat-turn]")).toBe(screen.getByText("What is the status?").closest("[data-chat-turn]"));
		});

		it("says it is working under what the turn the user's message waits behind tells them", () => {
			const told: ConversationActivity = {
				kind: "activity", id: "told", turnId: "t3", sequence: 60, revision: 0, activityKind: "system", status: "completed", summary: "CI is green.", createdAt: at(6),
				detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "CI is green." } },
			};
			const all = [wake, { ...human("t4", 4, "What is the status?"), delivery: "queued" as const }, told];
			show(running("t3", botChatItems(all), ["t4"]), { wakeTurnIds: daemonTurnIds({ items: all, turns: [] }) });
			expect(workingRows()).toHaveLength(1);
			expect(screen.getByText("CI is green.").compareDocumentPosition(workingRows()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		});

		it("keeps the reply's copy and undo in a turn stopped for a newer message, without a stop notice or the message's old place", () => {
			const returned: ConversationActivity = { ...joinedBy(50), detail: { ...joinedBy(50).detail, event: "steer_returned" } };
			const value = running("t5", [human("t3", 3, "Run the tests"), reply("t3", 4, "Lint passes."), returned, human("t4", 51, "What is the status?"), reply("t4", 52, "Two left."), { ...automation("t5", 60, "Run the tests"), continuation: true }]);
			show({ ...value, turns: value.turns.map((turn) => turn.id === "t5" ? { ...turn, retryOfTurnId: "t3" } : { ...turn, providerTurnId: `p-${turn.id}`, state: turn.id === "t3" ? "interrupted" : "completed" }) }, { onRollback: vi.fn() }, false);
			const stopped = screen.getByText("Lint passes.").closest("[data-chat-turn]") as HTMLElement;
			expect(within(stopped).getAllByRole("button", { name: /copy/i })).toHaveLength(2);
			expect(within(stopped).getByRole("button", { name: /undo|roll back/i })).toBeInTheDocument();
			expect(stopped).not.toHaveTextContent(/stopped|interrupted/i);
			expect(screen.getAllByText("What is the status?")).toHaveLength(1);
		});

		it("keeps an answered wake quiet when a newer message made it run again", () => {
			const again = { ...automation("t5", 5, "Your follow-up fu_1 is due: check CI"), continuation: true };
			const value = running("t5", [wake, joinedBy(50), later(60, reply("t3", 6, "All green.")), later(80, again), later(90, { ...busy, turnId: "t5" })]);
			show({ ...value, turns: value.turns.map((turn) => turn.id === "t5" ? { ...turn, retryOfTurnId: "t3" } : { ...turn, state: "interrupted" }) });
			expect(workingRows()).toHaveLength(0);
		});

		it("still says a worker chat is working", () => {
			show(running("t3", [human("t3", 3, "Check CI"), busy]), { sessionRole: "worker", orchestratorV2: false }, false);
			expect(workingRows()).toHaveLength(1);
		});

		it("offers Stop with no loader", () => {
			show(running("t3", [wake, busy]), { onInterrupt: vi.fn(), onSend: vi.fn(), stoppingTurn: true });
			expect(screen.getByRole("button", { name: "Stopping turn" }).querySelector(".animate-spin")).toBeNull();
		});

		it("shows a message the agent may not have received as failed", () => {
			const value = running("t3", [wake, busy, human("t4", 4, "What is the status?")]);
			show({ ...value, turns: value.turns.map((turn) => turn.id === "t4" ? { ...turn, state: "failed", errorMessage: "The agent may not have received this message." } : turn) });
			expect(screen.getByText("What is the status?")).toBeInTheDocument();
			expect(screen.getByText(/may not have received this message/)).toBeInTheDocument();
		});

		it("adds the user's latest message under the last one in bubbles, and keeps room under it in the full chat", () => {
			const heights = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
			const range = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
			const scrolled = vi.spyOn(Element.prototype, "scrollTop", "get").mockReturnValue(0);
			const tops = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
				return new DOMRect(0, this.dataset.chatFocusId === "steer-1" ? 900 : this.hasAttribute("data-chat-scroll-anchor") ? 700 : 0, 480, 40);
			});
			const joined: ConversationActivity = {
				kind: "activity", id: "steer-1", turnId: "t3", sequence: 50, revision: 0, activityKind: "system", status: "completed",
				summary: "What is the status?", createdAt: at(5), detail: { event: "steer", origin: "human", text: "What is the status?" },
			};
			const room = () => Number.parseFloat(screen.getByTestId("chat-prompt-spacer").style.height || "0");
			const sent = show(running("t3", [human("t3", 3, "Check CI")]));
			expect(room()).toBe(0);
			sent.unmount();
			const joinedBubbles = show(running("t3", [wake, busy, joined]));
			expect(room()).toBe(0);
			joinedBubbles.unmount();
			const full = show(running("t3", [human("t3", 3, "Check CI")]), {}, false);
			expect(room()).toBe(800 - 160 - 300);
			full.unmount();
			show(running("t3", [wake, busy, joined]), {}, false);
			expect(room()).toBe(800 - 160 - 100);
			for (const spy of [heights, range, scrolled, tops]) spy.mockRestore();
		});

		it("shows a message sent during background work in the chat, not the queue, and its answer once it joins", () => {
			const ask = { ...human("t4", 4, "What is the status?"), clientMessageId: "ask-1", delivery: "queued" as const };
			const waiting = show(running("t3", [wake, busy, ask], ["t4"]));
			expect(screen.getByText("What is the status?").closest("[data-chat-turn]")).not.toBeNull();
			expect(screen.queryByText(/Queued/)).not.toBeInTheDocument();
			waiting.unmount();

			const cloud = show(running("t3", [wake, busy, ask], ["t4"]), { session: cloudSession });
			expect(screen.getByText("What is the status?").closest("[data-chat-turn]")).not.toBeNull();
			expect(screen.queryByText(/Queued/)).not.toBeInTheDocument();
			expect(screen.getByText("after this turn")).toBeInTheDocument();
			expect(workingRows()).toHaveLength(1);
			cloud.unmount();
			const own = show(running("t3", [human("t3", 3, "Check CI"), busy, typed("t3", "Reading the log."), ask], ["t4"]), { session: cloudSession });
			expect(screen.getByText("after this turn")).toBeInTheDocument();
			expect(workingRows()).toHaveLength(1);
			own.unmount();
			const quiet = show(running("t3", [human("t3", 3, "Check CI"), busy, ask], ["t4"]), { session: cloudSession });
			expect(workingRows()).toHaveLength(1);
			quiet.unmount();
			const joined = show(running("t3", [wake, busy, joinedBy(50), later(60, reply("t3", 6, "All green.")), { ...typed("t3", "One more thing."), sequence: 70 }, later(80, ask)], ["t4"]), { session: cloudSession });
			expect(workingRows()).toHaveLength(1);
			joined.unmount();
			const hidden = show(running("t3", [wake, busy, typed("t3", "Noted privately."), later(80, ask)], ["t4"]), { session: cloudSession });
			expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
			expect(workingRows()).toHaveLength(1);
			hidden.unmount();
			const sending = { ...human("local:ask-2", 9, "And the open PRs?"), id: "local:ask-2", delivery: "sending" as const };
			const unsent = show(running("t3", [human("t3", 3, "Check CI"), busy, sending], ["local:ask-2"]), { session: cloudSession });
			expect(screen.getByText("after this turn")).toBeInTheDocument();
			expect(workingRows()).toHaveLength(1);
			unsent.unmount();
			const twice = show(running("t3", [wake, busy, sending, { ...sending, ...human("local:ask-3", 10, "And the failing ones?"), id: "local:ask-3" }], ["local:ask-2", "local:ask-3"]), { session: cloudSession });
			expect(workingRows()).toHaveLength(1);
			twice.unmount();
			const retry: ConversationActivity = { ...busy, id: "t3-retry", activityKind: "system", summary: "Reconnecting", detail: { event: "provider.failure" } };
			const retrying = show(running("t3", [wake, busy, joinedBy(50), later(60, reply("t3", 6, "All green.")), later(70, retry), later(80, ask)], ["t4"]), { session: cloudSession });
			expect(workingRows()).toHaveLength(1);
			retrying.unmount();
			const unjoined = show(running("t3", [wake, busy, later(70, retry), later(80, ask)], ["t4"]), { session: cloudSession });
			expect(workingRows()).toHaveLength(1);
			unjoined.unmount();

			const steer: ConversationActivity = {
				kind: "activity", id: "steer-1", turnId: "t3", sequence: 50, revision: 0, activityKind: "system", status: "completed",
				summary: "What is the status?", createdAt: at(5), detail: { event: "steer", origin: "human", text: "What is the status?", clientMessageId: "ask-1" },
			};
			const echo = { clientMessageId: "ask-1", text: "What is the status?", createdAt: at(4), queued: true, turnId: "t4" };
			show(running("t3", [wake, busy, reply("t3", 3, "Noted privately."), steer, { ...typed("t3", "All green."), sequence: 60 }]), { localEchos: [echo] });
			expect(screen.getAllByText("What is the status?")).toHaveLength(1);
			expect(screen.getByText("All green.")).toBeInTheDocument();
			expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
		});

		describe("an answer to an earlier question that joins background work", () => {
			const asked = { ...question("t2", 25, "accept"), createdAt: at(2) };
			const answered = (sequence: number, requestId = "ask:1"): ConversationActivity => ({
				...joinedBy(sequence), id: `answer-${sequence}`, summary: "Which one?: A",
				detail: { event: "steer", origin: "human", text: "Which one?: A", clientMessageId: `input-answer:${requestId}` },
			});
			const chat = [human("t2", 2, "Pick a database"), asked, wake, busy, { ...reply("t3", 3, "Noted privately."), sequence: 40 }];
			const settled = (list: ConversationItem[]) => snapshot(list);

			it("keeps the answered bot card and one separate bubble without exposing the wake's earlier work", () => {
				const card: ConversationActivity = {
					...asked,
					detail: { message: "Which one?", schema: { properties: {
						question_0: { type: "string", oneOf: [{ const: "a", title: "Option A" }, { const: "b", title: "Option B" }] },
					} } },
					inputResponse: { action: "accept", content: { question_0: "a" } },
				};
				const list = [chat[0]!, card, ...chat.slice(2), answered(50)];
				const live = show(running("t3", list));
				expect(workingRows()).toHaveLength(1);
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
				live.unmount();
				show(settled([...list, later(60, reply("t3", 6, "Using A from here."))]));
				expect(screen.getByTestId("bot-question-answered").querySelector("[data-history-answer]")).toHaveTextContent("Option A");
				expect(screen.getByText("Which one?: A").closest("[data-chat-focus-id]")).toHaveAttribute("data-chat-focus-id", "answer-50");
				expect(screen.getByText("Using A from here.")).toBeInTheDocument();
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
			});

			it.each([["bubbles", true], ["plain", false]])("shows what follows it, live and settled, with the answer only under its question (%s)", (_name, bubbles) => {
				const view = show(running("t3", [...chat, answered(50)]), {}, bubbles);
				expect(workingRows()).toHaveLength(1);
				expect(screen.getByText("A").closest("[data-history-answer]")).toBeInTheDocument();
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
				expect(screen.queryByText("Which one?: A")).not.toBeInTheDocument();
				view.unmount();
				for (const value of [
					running("t3", [...chat, answered(50), { ...typed("t3", "Using A from here."), sequence: 60 }]),
					settled([...chat, answered(50), later(60, reply("t3", 6, "Using A from here."))]),
				]) {
					const next = show(value, {}, bubbles);
					expect(screen.getAllByText("Using A from here.")).toHaveLength(1);
					expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
					expect(screen.queryByText("Which one?: A")).not.toBeInTheDocument();
					next.unmount();
				}
			});

			it("says it is working before the wake has any other row, and in a turn the answer opened", () => {
				const wakeOnly = show(running("t3", [human("t2", 2, "Pick a database"), asked, { ...reply("t3", 3, "Noted privately."), sequence: 40 }, answered(50)]), { wakeTurnIds: new Set(["t3"]) });
				expect(workingRows()).toHaveLength(1);
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
				wakeOnly.unmount();
				const opener: ConversationMessage = { ...human("t4", 4, "Which one?: A"), revision: 0, clientMessageId: "input-answer:ask:1" };
				show(running("t4", [human("t2", 2, "Pick a database"), asked, opener]));
				expect(workingRows()).toHaveLength(1);
				expect(screen.queryByText("Which one?: A")).not.toBeInTheDocument();
			});

			it("draws nothing for a wake that ended without a reply to it", () => {
				show(settled([...chat, answered(50)]));
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
				expect([...document.querySelectorAll("[data-chat-turn]")].map((turn) => turn.getAttribute("data-chat-turn"))).toEqual(["t2-20"]);
			});

			it.each([["bubbles", true], ["plain", false]])("changes nothing in a turn the answer did not make the user's (%s)", (_name, bubbles) => {
				const own = question("t3", 45, "accept");
				let rendered = 0;
				const told: ConversationActivity = { kind: "activity", id: "t3-told", turnId: "t3", sequence: 42, revision: 0, activityKind: "system", status: "completed", summary: "CI is green.", createdAt: at(4), detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "CI is green." } } };
				const interim = later(60, reply("t3", 6, "I am working on it."));
				const mine = [human("t3", 3, "Check CI"), { ...reply("t3", 3, "Two ways."), sequence: 40 }];
				const drawn = (items: ConversationItem[], state: "completed" | "interrupted" | "running", list = items) => {
					const value = { ...(state === "running" ? running("t3", list) : snapshot(list)), items, sessionId: `joined-${rendered += 1}` };
					const view = show({ ...value, turns: value.turns.map((turn) => ({ ...turn, providerTurnId: `p-${turn.id}`, ...(turn.id === "t3" ? { state } : {}) })) }, { onRollback: vi.fn() }, bubbles);
					if (items.some((item) => item.id === "answer-50")) {
						const answer = view.container.querySelector("[data-history-answer]")?.closest("[data-chat-focus-id]");
						expect(answer).toHaveAttribute("data-chat-focus-id", "answer-50");
						answer?.removeAttribute("data-chat-focus-id");
					}
					const html = [...view.container.querySelectorAll("[data-chat-turn]")].map((turn) => turn.outerHTML.replace(/_r_\w+_/g, "")).join("\n");
					view.unmount();
					return html;
				};
				for (const [before, after] of [
					[[...mine, own], []],
					[[...mine, own], [interim]],
					[[...chat.slice(0, 2), ...mine], []],
					[[...chat.slice(0, 2), ...mine], [interim, later(70, busy)]],
					[[wake, { ...reply("t3", 3, "Two ways."), sequence: 40 }, own], []],
					[[wake, { ...reply("t3", 3, "Two ways."), sequence: 40 }, own], [interim, later(70, busy)]],
				] as [ConversationItem[], ConversationItem[]][]) {
					for (const state of ["completed", "interrupted", "running"] as const) expect(drawn([...before, answered(50), ...after], state, [...before, ...after])).toBe(drawn([...before, ...after], state));
				}
				for (const state of ["completed", "interrupted"] as const) expect(drawn([...chat, told, answered(50)], state, [...chat, told])).toBe(drawn([...chat, told], state));
			});

			it("keeps a wake that several answers joined in one piece, and says it is working after each", () => {
				const second = { ...question("t2", 26, "accept"), id: "t2-question-2", requestId: "ask:2" };
				const list = [...chat.slice(0, 2), second, ...chat.slice(2), answered(50), later(55, reply("t3", 5, "Using A from here.")), answered(60, "ask:2")];
				const live = show(running("t3", list));
				expect(workingRows()).toHaveLength(1);
				live.unmount();
				const value = settled(list);
				show({ ...value, turns: value.turns.map((turn) => ({ ...turn, providerTurnId: `p-${turn.id}` })) }, { onRollback: vi.fn() }, false);
				const turns = [...document.querySelectorAll<HTMLElement>("[data-chat-turn]")];
				expect(turns).toHaveLength(2);
				expect(within(turns[1]!).getByText("Using A from here.")).toBeInTheDocument();
				expect(within(turns[1]!).getByRole("button", { name: /undo|roll back/i })).toBeInTheDocument();
			});

			it("shows the reply to an answer given while the wake that asked still runs", () => {
				const unanswered = { ...busy, id: "t3-ask", sequence: 41, activityKind: "mcp_tool", status: "completed", summary: "ao: ask_user", detail: { content: [{ type: "content", content: { type: "text", text: "The user has not answered yet." } }] } } as ConversationActivity;
				const asking = [wake, unanswered, question("t3", 45, "accept")];
				const view = show(settled([...asking, later(60, reply("t3", 6, "Which one should I use?"))]));
				expect(screen.queryByText("Which one should I use?")).not.toBeInTheDocument();
				view.unmount();
				show(settled([...asking, answered(50), later(60, reply("t3", 6, "Using A from here."))]));
				expect(screen.getByText("Using A from here.")).toBeInTheDocument();
			});

			it("goes quiet again once the answer has its reply", () => {
				show(running("t3", [...chat, answered(50), later(60, reply("t3", 6, "Using A from here.")), later(70, busy)]));
				expect(screen.getByText("Using A from here.")).toBeInTheDocument();
				expect(workingRows()).toHaveLength(0);
			});

			it("shows the wake from the first of several answers on, and keeps other wakes hidden", () => {
				const second = { ...question("t2", 26, "accept"), id: "t2-question-2", requestId: "ask:2" };
				show(settled([
					...chat.slice(0, 2), second, ...chat.slice(2),
					answered(50), later(55, reply("t3", 5, "Using A from here.")), answered(56, "retry:2:ask:2"), later(60, reply("t3", 6, "And B for the cache.")),
					automation("t5", 7, "Your follow-up fu_2 is due: check CI"), reply("t5", 8, "Still green."),
				]));
				expect(screen.getByText("Using A from here.")).toBeInTheDocument();
				expect(screen.getByText("And B for the cache.")).toBeInTheDocument();
				expect(screen.queryByText("Noted privately.")).not.toBeInTheDocument();
				expect(screen.queryByText("Still green.")).not.toBeInTheDocument();
			});
		});

		it("lets the user edit or delete a message that waits in the chat", async () => {
			const user = userEvent.setup();
			const ask = { ...human("t4", 4, "What is the status?"), delivery: "queued" as const };
			const onCancelQueuedTurn = vi.fn().mockRejectedValueOnce(new Error("It is already running.")).mockResolvedValue(undefined);
			const value = running("t3", [human("t3", 3, "Check CI"), busy, ask], ["t4"]);
			const view = show(value, { onCancelQueuedTurn, onEditQueuedTurn: vi.fn(), onSend: vi.fn() });
			await user.click(screen.getByRole("button", { name: "Edit queued message" }));
			expect(await screen.findByLabelText("Message the agent")).toHaveTextContent("What is the status?");
			expect(screen.queryByRole("button", { name: "Delete queued message" })).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Cancel edit" }));
			await waitFor(() => expect(screen.getByLabelText("Message the agent")).not.toHaveTextContent("What is the status?"));
			await user.click(await screen.findByRole("button", { name: "Delete queued message" }));
			expect(await screen.findByText("It is already running.")).toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Delete queued message" }));
			expect(onCancelQueuedTurn).toHaveBeenLastCalledWith("t4");
			view.unmount();
			show(running("t4", [human("t3", 3, "Check CI"), human("t4", 4, "What is the status?")]), { onCancelQueuedTurn, onEditQueuedTurn: vi.fn(), onSend: vi.fn() });
			expect(screen.queryByRole("button", { name: /queued message/ })).not.toBeInTheDocument();
		});

		it("keeps the queue dock for a message a failed turn of the user's own holds", () => {
			const value = snapshot([human("t3", 3, "Check CI"), { ...human("t4", 4, "What is the status?"), delivery: "queued" }]);
			value.turns = value.turns.map((turn) => turn.id === "t3" ? { ...turn, state: "failed", error: "boom" } : { ...turn, state: "queued", completedAt: undefined });
			const local = show(value);
			expect(screen.getByText("What is the status?").closest("[data-chat-turn]")).toBeNull();
			local.unmount();

			value.turns = value.turns.map((turn) => turn.id === "t3" ? { ...turn, errorMessage: "You've hit your usage limit.", usageLimit: { autoResume: false } } : turn);
			show(value, { session: cloudSession });
			expect(screen.getByText("What is the status?").closest("[data-chat-turn]")).toBeNull();
			expect(screen.getByText("1 Queued Message")).toBeInTheDocument();
			expect(workingRows()).toHaveLength(0);
		});
	});

	it("keeps today's view in V1", async () => {
		const user = userEvent.setup();
		renderInMode("v1");
		expect(screen.getByText("All quiet so far.")).toBeInTheDocument();
		const disclosure = document.querySelector<HTMLButtonElement>(".cursor-chat-origin-message button");
		expect(disclosure).not.toBeNull();
		await user.click(disclosure!);
		expect(screen.getByText("Your follow-up fu_1 is due: check CI")).toBeInTheDocument();
	});

	it("opens each file chip separately when a worker update separates an extensionless rooted path and a relative path with a Japanese comma", () => {
		const onFileOpen = vi.fn();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(workspaceQueryKey, []);
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ChatLinkProvider onFileOpen={onFileOpen} workspacePaths={["docs/README", "src/app.ts"]}>
						<AgentProse text="参照：./docs/README、src/app.ts:42" />
					</ChatLinkProvider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Open docs/README in Files" }));
		fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts in Files" }));
		expect(onFileOpen.mock.calls).toEqual([["docs/README"], ["src/app.ts", 42]]);
	});
});
