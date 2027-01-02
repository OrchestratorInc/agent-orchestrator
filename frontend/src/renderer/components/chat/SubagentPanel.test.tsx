import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderChat as render } from "../../test/render-chat";
import {
	subagentCommand as command,
	subagentHandback as handback,
	subagentLaunch as launch,
	subagentMessage as message,
} from "../../test/subagent-fixtures";
import type { ConversationItem } from "../../types/conversation";
import { ChatHostId, liveTaskLabel } from "./ChatTimelineItems";
import { ChatImageSourceProvider } from "./chat-image-source";
import { ChatLinkProvider } from "./ChatMarkdown";
import { SubagentPanel } from "./SubagentPanel";
import { SubagentTranscript } from "./SubagentTranscript";
import { partitionSubagentSteps, readSubagent, unloadedSubagents, withSpawnedSessions, type SubagentRef, type SubagentSession } from "./subagent-team";
import { toSnapshot } from "./CloudSessionChatSurface";
import { SubagentSourceContext } from "../../hooks/subagent-source";
import { cloudSubagentSession, useCloudSubagents, type CloudSubagentClient } from "../../hooks/useCloudSubagents";
import type { CloudCpSubagent } from "../../lib/cloud-cp/types";
import type { WorkspaceSession } from "../../types/workspace";

const child = vi.hoisted(() => ({
	calls: [] as unknown[][],
	items: undefined as unknown,
	turns: [] as unknown[],
	hasOlder: false,
	loadOlder: (() => {}) as () => void,
	unavailable: undefined as { code: string; message: string } | undefined,
}));
vi.mock("../../hooks/useConversation", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useConversation")>()),
	useConversation: (...args: unknown[]) => {
		child.calls.push(args);
		return { snapshot: child.items ? { items: child.items, turns: child.turns } : undefined, hasOlder: child.hasOlder, isLoadingOlder: false, loadOlder: child.loadOlder, unavailable: child.unavailable };
	},
}));

// Launched in this order: a finished, b still working, c refused by the provider.
const finished: SubagentRef = {
	launch: launch("a", "Audit: info pages"),
	steps: [
		command("a1", "tool-a", "cd /repo/app; git ls-files"),
		message("a2", "tool-a", "Looking at the FAQ next."),
		handback("a3", "tool-a", "The FAQ never mentions shipping."),
	],
	live: true,
};
const working: SubagentRef = {
	launch: launch("b", "Audit: testing gaps"),
	steps: [command("b1", "tool-b", "cd /repo/app; grep -rn checkout src", "running")],
	live: true,
};
const failed: SubagentRef = { launch: launch("c", "Audit: cart", "failed"), steps: [], live: true };

function panel(props: Partial<Parameters<typeof SubagentPanel>[0]> = {}) {
	const onOpen = vi.fn();
	const onBack = vi.fn();
	render(
		<SubagentPanel
			subagents={[finished, working, failed]}
			onOpen={onOpen}
			onBack={onBack}
			harness="claude-code"
			{...props}
		/>,
	);
	return { onOpen, onBack };
}

describe("SubagentPanel", () => {
	it("shows a matching final child message only in its visible report", () => {
		const start = launch("answer", "Read the file");
		const intro = message("intro", "tool-answer", "I'll run cat hello.txt now.");
		const answer = message("answer", "tool-answer", "  It printed hello.  ");
		const report = handback("report", "tool-answer", "  It printed hello.  ");
		const finished = readSubagent(start, [intro, answer, report], false);
		const different = message("different", "tool-answer", "The command finished.");
		const grandchild = { ...different, detail: { ...different.detail, nestedChild: true } };
		const cases = [
			{ agent: finished, copies: 1, report: true },
			{ agent: readSubagent(start, [intro, answer, report, grandchild], false), copies: 1, report: true },
			{ agent: readSubagent(start, [intro, answer, different, report], false), copies: 2, report: true },
			{ agent: readSubagent(start, [intro, answer, report, command("again", "tool-answer", "pwd", "running")], true), copies: 1, report: false },
			{ agent: readSubagent(start, [intro, answer], false), copies: 1, report: false },
			{ agent: readSubagent({ ...start, status: "failed" }, [intro, answer], false), copies: 1, report: false },
			{ agent: readSubagent(start, [intro, answer, { ...report, status: "failed" }], false), copies: 2, report: false },
			{ agent: { ...finished, report: undefined }, copies: 1, report: false },
		];
		for (const entry of cases) {
			const view = render(<SubagentTranscript agent={entry.agent} disclosureKey="report-dedup" />);
			expect(screen.getAllByText("It printed hello.")).toHaveLength(entry.copies);
			expect(screen.getByText("I'll run cat hello.txt now.")).toBeInTheDocument();
			expect(Boolean(screen.queryByText("Report"))).toBe(entry.report);
			view.unmount();
		}
	});

	it("lists working children first, then finished ones, the newest at the top of each", () => {
		panel();

		// Each group is a Summary-style section: a header that folds it, then one line a child.
		const workingGroup = screen.getByRole("group", { name: "Working" });
		expect(within(workingGroup).getByRole("button", { name: "Working · 1" })).toHaveAttribute("aria-expanded", "true");
		expect(within(workingGroup).getByRole("button", { name: /Audit: testing gaps/ })).toBeInTheDocument();

		const finishedGroup = screen.getByRole("group", { name: "Finished" });
		expect(within(finishedGroup).getByRole("button", { name: "Finished · 2" })).toBeInTheDocument();
		expect(within(finishedGroup).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
			expect.stringContaining("Audit: cart"),
			expect.stringContaining("Audit: info pages"),
		]);
	});

	it("lists the newest ten of a section and folds the rest behind a counted control", async () => {
		const user = userEvent.setup();
		const many: SubagentRef[] = Array.from({ length: 12 }, (_, index) => ({
			launch: launch(`m${index}`, `Audit: page ${index}`),
			steps: [handback(`m${index}h`, `tool-m${index}`, "Done.")],
			live: false,
		}));
		panel({ subagents: many });

		const finishedGroup = screen.getByRole("group", { name: "Finished" });
		expect(within(finishedGroup).getByRole("button", { name: "Finished · 12" })).toBeInTheDocument();
		// Newest first: the two oldest wait behind the fold.
		expect(within(finishedGroup).getByRole("button", { name: /Audit: page 11/ })).toBeInTheDocument();
		expect(within(finishedGroup).queryByRole("button", { name: /Audit: page 1(?!\d)/ })).not.toBeInTheDocument();
		expect(within(finishedGroup).queryByRole("button", { name: /Audit: page 0/ })).not.toBeInTheDocument();

		// The last two shown rows fade toward the control, which says how many wait.
		const items = within(finishedGroup).getAllByRole("listitem");
		expect(items[8]).toHaveClass("opacity-60");
		expect(items[9]).toHaveClass("opacity-25");
		const more = within(finishedGroup).getByRole("button", { name: "Show 2 more agents" });
		expect(more).toHaveAttribute("aria-expanded", "false");
		await user.click(more);
		expect(within(finishedGroup).getByRole("button", { name: /Audit: page 0/ })).toBeInTheDocument();
		expect(within(finishedGroup).getByRole("button", { name: "Show fewer agents" })).toHaveAttribute("aria-expanded", "true");
		// Open, nothing fades.
		for (const item of within(finishedGroup).getAllByRole("listitem")) expect(item).not.toHaveClass("opacity-25", "opacity-60");
	});

	it("opens a child from the list", async () => {
		const user = userEvent.setup();
		const { onOpen } = panel();
		await user.click(screen.getByRole("button", { name: /Audit: info pages/ }));
		expect(onOpen).toHaveBeenCalledWith("a");
	});

	it("moves focus to Back when a row opens its child, and back to that row on Back", async () => {
		const user = userEvent.setup();
		function Host() {
			const [openId, setOpenId] = useState<string>();
			return (
				<SubagentPanel
					subagents={[finished, working, failed]}
					openId={openId}
					onOpen={setOpenId}
					onBack={() => setOpenId(undefined)}
					harness="claude-code"
				/>
			);
		}
		render(<Host />);

		await user.click(screen.getByRole("button", { name: /Audit: info pages/ }));
		expect(screen.getByRole("button", { name: "All subagents" })).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(screen.getByRole("button", { name: /Audit: info pages/ })).toHaveFocus();
	});

	it("leaves focus where it was when a child opens from the chat", () => {
		panel({ openId: "a" });
		expect(screen.getByRole("button", { name: "All subagents" })).not.toHaveFocus();
	});

	it("shows one child's whole conversation, read-only, under a header that leads back", async () => {
		const user = userEvent.setup();
		// The catalog's default is not named: this launch asked for no model.
		const { onBack } = panel({ openId: "a", models: [{ id: "opus", displayName: "Opus", default: true }] });

		expect(screen.getByRole("heading", { name: "Audit: info pages" })).toBeInTheDocument();
		// The parent's instructions open the conversation, attributed to the parent.
		expect(screen.getByText("Sent by the parent agent")).toBeInTheDocument();
		expect(screen.getByTestId("subagent-prompt")).toHaveTextContent("Read-only. Audit: info pages.");
		// What it ran and said, in order, drawn as the main chat draws them.
		expect(screen.getByText("Checked repository")).toBeInTheDocument();
		expect(screen.getByText("Looking at the FAQ next.")).toBeInTheDocument();
		// The hand-back is its report, not another step.
		expect(screen.getByText("Report")).toBeInTheDocument();
		expect(screen.getByText("The FAQ never mentions shipping.")).toBeInTheDocument();
		expect(screen.queryByText("SubagentHandback")).not.toBeInTheDocument();
		// Nothing to type into: the child answers to its parent. The composer says so in
		// place of its placeholder, over the side chat's tools, every one switched off.
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		const composer = within(screen.getByTestId("subagent-read-only-composer"));
		expect(composer.getByText(/Read-only: a subagent works on its own/)).toBeInTheDocument();
		expect(composer.getByRole("button", { name: "Attach a file" })).toBeDisabled();
		expect(composer.getByRole("button", { name: "Send message" })).toBeDisabled();
		expect(composer.queryByText("Choose a model")).not.toBeInTheDocument();
		expect(composer.queryByText("Opus")).not.toBeInTheDocument();
		for (const button of composer.getAllByRole("button")) expect(button).toBeDisabled();

		await user.click(screen.getByRole("button", { name: "All subagents" }));
		expect(onBack).toHaveBeenCalled();
	});

	it("names the model a read-only child was launched with, as text with no picker", () => {
		const base = launch("s", "Audit: search");
		const onSonnet: SubagentRef = {
			launch: { ...base, detail: { ...base.detail, input: { ...(base.detail?.input as object), model: "sonnet" } } },
			steps: [],
			live: true,
		};
		panel({
			subagents: [onSonnet],
			openId: "s",
			models: [
				{ id: "claude-opus-5-6", displayName: "Claude Opus 5.6", default: true },
				{ id: "claude-sonnet-5-6", displayName: "Claude Sonnet 5.6", default: false },
				{ id: "sonnet", displayName: "Sonnet 4.6", default: false },
			],
		});
		const composer = within(screen.getByTestId("subagent-read-only-composer"));
		expect(composer.getByTestId("subagent-read-only-model")).toHaveTextContent(/^Model\s*Sonnet$/);
		expect(composer.queryByRole("button", { name: /model/i })).not.toBeInTheDocument();
	});

	it("ends a working child's conversation with the live row naming the step it is on", () => {
		panel({ openId: "b" });
		// Named the way a turn's live row names the agent's step, with its timer.
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(liveTaskLabel(working.steps[0]!));
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();
		// At the live edge, after the work.
		const live = screen.getByTestId("live-working-label");
		expect(screen.getByTestId("subagent-prompt").compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByLabelText("Working")).toBeInTheDocument();
		expect(screen.queryByText("Report")).not.toBeInTheDocument();
	});

	it("times the step a working child is on, not the whole run", () => {
		const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
		const timed: SubagentRef = {
			...working,
			launch: { ...working.launch, createdAt: ago(10) },
			steps: [{ ...working.steps[0]!, createdAt: ago(2) }],
		};
		panel({ subagents: [finished, timed, failed], openId: "b" });
		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^2m$/);
	});

	it("folds a long prompt until the reader asks for all of it", async () => {
		const user = userEvent.setup();
		const long: SubagentRef = {
			...working,
			launch: launch("long", "Audit: everything", "completed", `Check every page.\n${"- one more page to check\n".repeat(12)}`),
		};
		panel({ subagents: [long], openId: "long" });

		const toggle = screen.getByRole("button", { name: "Show full message" });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("subagent-prompt")).toHaveClass("max-h-36");
		await user.click(toggle);
		expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByTestId("subagent-prompt")).not.toHaveClass("max-h-36");
	});

	it("opens another child fresh, not with the last one's prompt unfolded", async () => {
		const user = userEvent.setup();
		const longPrompt = (id: string, title: string): SubagentRef => ({
			...working,
			launch: launch(id, title, "completed", `Check every page.\n${"- one more page to check\n".repeat(12)}`),
		});
		const first = longPrompt("first", "Audit: everything");
		const second = longPrompt("second", "Audit: everything else");
		const props = { subagents: [first, second], onOpen: vi.fn(), onBack: vi.fn(), harness: "claude-code" };
		const { rerender } = render(<SubagentPanel {...props} openId="first" />);
		await user.click(screen.getByRole("button", { name: "Show full message" }));
		expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();

		rerender(<SubagentPanel {...props} openId="second" />);
		expect(screen.getByRole("heading", { name: "Audit: everything else" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Show full message" })).toHaveAttribute("aria-expanded", "false");
	});

	it("keeps a long path inside the prompt bubble and paints no scroll track", () => {
		const longPath: SubagentRef = {
			...finished,
			launch: launch("path", "Audit: paths", "completed", "Read-only. Repo: /Users/someone/.ao/dev/data/worktrees/market-place/orchestrator/market-place-orchestrator."),
		};
		panel({ subagents: [longPath], openId: "path" });

		// The bubble sizes to its content, so only `overflow-wrap: anywhere` lets the path break inside it.
		expect(screen.getByTestId("subagent-prompt").parentElement).toHaveClass("wrap-anywhere");
		const body = screen.getByTestId("subagent-panel").querySelector(".cursor-chat-timeline");
		expect(body).toHaveClass("scrollbar-none", "overflow-x-hidden", "overflow-y-auto");
	});

	it("states a refused launch in words", () => {
		panel({ openId: "c" });
		expect(screen.getByText("Failed")).toBeInTheDocument();
		expect(screen.getByText("Concurrent subagent limit reached. You can run 20 subagents at once.")).toBeInTheDocument();
	});

	it("falls back to the list when the open child is gone", () => {
		panel({ openId: "rolled-back" });
		expect(screen.getByRole("group", { name: "Finished" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "All subagents" })).not.toBeInTheDocument();
	});

	it("says so when the chat has no subagents", () => {
		panel({ subagents: [] });
		expect(screen.getByText("This chat has no subagents yet.")).toBeInTheDocument();
	});

	it("reads a spawned child's own chat from this chat's host, and names its assignment once the start is read", async () => {
		const spawn: ConversationItem = {
			kind: "activity",
			id: "act-kid",
			turnId: "t1",
			providerItemId: "ao-action:session.spawned:kid",
			sequence: 5,
			revision: 0,
			activityKind: "ao_action",
			status: "completed",
			summary: "Spawned an agent",
			detail: { action: "session.spawned", subagent: true, targetSessionId: "kid", displayName: "kid-helper", harness: "codex" },
			createdAt: "2026-12-08T10:00:00.000Z",
		};
		const items = withSpawnedSessions([spawn], new Map());
		const launchItem = items.find((item) => item.id === "act-kid")!;
		const ref: SubagentRef = { launch: launchItem, steps: partitionSubagentSteps(items).steps.get("act-kid") ?? [], live: true } as SubagentRef;
		const said = (id: string, text: string, sequence: number, role: "user" | "assistant" = "user", turnId?: string): ConversationItem => ({
			kind: "message",
			id,
			turnId,
			sequence,
			revision: 0,
			role,
			origin: role === "user" ? "human" : "provider",
			text,
			streaming: false,
			createdAt: "2026-12-08T10:00:00.000Z",
		});
		const sessions = new Map([["kid", { id: "kid", isTerminated: true, workspacePublished: true } as SubagentSession]]);
		const loadOlder = vi.fn();
		Object.assign(child, { calls: [], items: [said("late", "A later note", 90), said("reply", "Adding them now. ![chart](chart.png)", 91, "assistant"), said("links", "See [my change](src/app.ts) and [docs](https://example.com).", 92, "assistant")], hasOlder: true, loadOlder });
		const view = () => (
			<ChatImageSourceProvider sessionId="parent-1" assetBaseUrl="http://127.0.0.1:3001">
				<ChatLinkProvider sessionId="parent-1" onFileOpen={vi.fn()} onLinkOpen={vi.fn()} workspacePaths={["src/app.ts"]}>
					<ChatHostId.Provider value="h_b">
						<SubagentPanel subagents={[ref]} sessions={sessions} openId="act-kid" onOpen={vi.fn()} onBack={vi.fn()} harness="claude-code" />
					</ChatHostId.Provider>
				</ChatLinkProvider>
			</ChatImageSourceProvider>
		);
		const { rerender } = render(view());

		expect(child.calls).toContainEqual(["kid", "h_b"]);
		expect(screen.getByText("Adding them now.")).toBeInTheDocument();
		const chart = screen.getByRole("img", { name: "chart" }).getAttribute("src") ?? "";
		expect(chart).toContain("kid");
		expect(chart).not.toContain("parent-1");
		expect(screen.queryByRole("link", { name: /my change/ })).not.toBeInTheDocument();
		expect(screen.getByText("my change")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: /docs/ })).toBeInTheDocument();
		expect(screen.queryByTestId("subagent-prompt")).not.toBeInTheDocument();
		expect(screen.getByTestId("subagent-follow-up")).toHaveTextContent("A later note");
		await userEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
		expect(loadOlder).toHaveBeenCalledOnce();

		Object.assign(child, {
			items: [
				said("first", "Add the two numbers", 1),
				said("late", "A later note", 90),
				said("withdrawn", "Never mind, stop", 95, "user", "t-withdrawn"),
				said("undone", "Rolled back ask", 96, "user", "t-undone"),
				{ ...spawn, id: "grandchild", turnId: "t-undone", detail: { action: "session.spawned", targetSessionId: "gk", displayName: "gk-helper" } },
			],
			turns: [{ id: "t-withdrawn", state: "cancelled" }, { id: "t-undone", state: "completed", rolledBack: true }],
			hasOlder: false,
		});
		rerender(view());
		expect(screen.getByTestId("subagent-prompt")).toHaveTextContent("Add the two numbers");
		expect(screen.getAllByTestId("subagent-follow-up").map((bubble) => bubble.textContent)).toEqual(["A later note"]);
		expect(screen.getByTestId("spawned-agent")).toHaveTextContent("gk-helper");
		expect(screen.queryByText("Rolled back ask")).not.toBeInTheDocument();

		Object.assign(child, { items: undefined, unavailable: { code: "SESSION_MODE_MISMATCH", message: "This session runs in a terminal." } });
		rerender(view());
		expect(screen.getByText("This session runs in a terminal.")).toBeInTheDocument();
		Object.assign(child, { unavailable: undefined, turns: [] });
	});

	describe("on a Cloud session", () => {
		const at = "2026-12-08T10:00:00.000Z";
		const cloudSession = {
			id: "root", workspaceId: "p1", workspaceName: "project", title: "Cloud session", provider: "claude-code", kind: "worker",
			mode: "chat", status: "working", runtimeConnected: true, updatedAt: at, prs: [], cloud: { orgId: "org" },
		} as unknown as WorkspaceSession;
		const kid: CloudCpSubagent = { id: "kid", sessionId: "root", name: "Audit", agent: "codex", model: "gpt-5.5", state: "needs_input", startedByAgent: true, createdAt: at, updatedAt: at };
		const nested: CloudCpSubagent = { ...kid, id: "gk", parentId: "kid", name: "Check tests", state: "working" };
		const events = (list: [string, Record<string, unknown>][]) => list.map(([type, payload], index) => ({
			sessionId: "root", sequence: index + 1, type: `side_chat.${type}`, payload: { sideTurnId: "t1", ...payload }, createdAt: at,
		}));
		const spawnOf = (target: string, name: string) => ({
			activity: { id: `ao-action:session.spawned:${target}`, kind: "ao_action", status: "completed", summary: "Spawned an agent",
				detail: { action: "session.spawned", subagent: true, targetSessionId: target, displayName: name, harness: "codex" } },
		});

		function cloudPanel(list: ReturnType<typeof events>, viewOnly = false) {
			let disconnect: () => void;
			const client = {
				subscribeSideChatEvents: vi.fn<NonNullable<CloudSubagentClient["subscribeSideChatEvents"]>>((_org, _session, _id, options) => new Promise<void>((resolve) => {
					disconnect = resolve;
					options.signal?.addEventListener("abort", () => resolve());
				})),
				listSubagents: vi.fn(async () => ({ subagents: [kid, nested] })),
				listSideChatEvents: vi.fn(async (_org: string, _session: string, id: string, query?: { after?: number }) => {
					const page = id === "kid" ? list.filter((event) => event.sequence > (query?.after ?? 0)) : [];
					return { events: page, hasMore: false, nextAfter: page.at(-1)?.sequence ?? 0 };
				}),
				sendSideChatMessage: vi.fn(async () => ({})),
				interruptSideChat: vi.fn(async () => undefined),
				decideSideChatApproval: vi.fn(async () => undefined),
				resolveSideChatInput: vi.fn(async () => undefined),
			};
			const [ref] = unloadedSubagents([], new Map(), new Map([["kid", cloudSubagentSession(kid)]]));
			function Panel({ version }: { version?: string }) {
				const source = useCloudSubagents(client as unknown as CloudSubagentClient, cloudSession, true, viewOnly, toSnapshot, version);
				return (
					<SubagentSourceContext.Provider value={source}>
						<SubagentPanel subagents={[ref]} sessions={source.useSessions("root")} openId="kid" onOpen={vi.fn()} onBack={vi.fn()} harness="claude-code" />
					</SubagentSourceContext.Provider>
				);
			}
			const view = render(<Panel version="first" />);
			return { ...client, disconnect: () => disconnect(), refresh: () => view.rerender(<Panel version="next" />), unmount: view.unmount };
		}

		it("resumes from the last displayed event and ignores replayed text", async () => {
			const list = events([
				["user_message", { text: "Check records", fromAgent: true }],
				["turn_started", { attempt: 1 }],
				["assistant_delta", { text: "First batch.", itemId: "m1" }],
				["assistant_delta", { text: " Second batch.", itemId: "m1" }],
			]);
			const client = cloudPanel(list.slice(0, 3));
			await screen.findByText("First batch.");
			await waitFor(() => expect(client.subscribeSideChatEvents).toHaveBeenCalled());
			const stream = client.subscribeSideChatEvents.mock.calls[0][3];
			expect(stream.after).toBe(3);
			act(() => {
				stream.onOpen?.();
				stream.onEvent(list[2]);
				stream.onEvent(list[3]);
				stream.onEvent(list[3]);
			});
			expect(await screen.findByText("First batch. Second batch.")).toBeInTheDocument();
			vi.useFakeTimers();
			try {
				await act(async () => {
					client.disconnect();
					await vi.advanceTimersByTimeAsync(1_000);
				});
				const next = client.subscribeSideChatEvents.mock.calls[1][3];
				expect(next.after).toBe(4);
				client.unmount();
				expect(next.signal?.aborted).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		it("reconnects a silent stream but keeps one receiving heartbeats", async () => {
			const client = cloudPanel(events([["user_message", { text: "Check records" }]]));
			await waitFor(() => expect(client.subscribeSideChatEvents).toHaveBeenCalled());
			const stream = client.subscribeSideChatEvents.mock.calls[0][3];
			vi.useFakeTimers();
			try {
				act(() => stream.onOpen?.());
				await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
				stream.onActivity?.();
				await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
				expect(stream.signal?.aborted).toBe(false);
				await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
				expect(stream.signal?.aborted).toBe(true);
				expect(client.subscribeSideChatEvents).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it("refreshes the child model on a new list version without waiting for a poll", async () => {
			const client = cloudPanel(events([["user_message", { text: "Check records" }]]));
			await screen.findByText("gpt-5.5");
			client.listSubagents.mockResolvedValue({ subagents: [{ ...kid, model: "updated-model" }] });
			client.refresh();
			expect(await screen.findByText("updated-model")).toBeInTheDocument();
		});

		it("draws a subagent as a local one: its brief, steps, own subagents and question, answered and stopped in place", async () => {
			const user = userEvent.setup();
			Object.assign(child, { calls: [] });
			const client = cloudPanel(events([
				["user_message", { text: "Audit the checkout", fromAgent: true }],
				["turn_started", { attempt: 1 }],
				["assistant_delta", { text: "Reading the form.", itemId: "m1" }],
				["activity", spawnOf("gk", "Check tests")],
				["input_requested", { requestId: "q1", mode: "form", message: "Which database?",
					schema: { type: "object", properties: { question_1: { type: "string", title: "Which database?", enum: ["Postgres", "SQLite"] } }, required: ["question_1"] } }],
			]));

			expect(await screen.findByTestId("subagent-prompt")).toHaveTextContent("Audit the checkout");
			expect(screen.getByText("Reading the form.")).toBeInTheDocument();
			const team = await screen.findByRole("button", { name: /1 subagent/ });
			expect(screen.getByText("gpt-5.5")).toBeInTheDocument();
			expect(child.calls).toEqual([]);

			await user.click(within(screen.getByTestId("elicitation-dock")).getByText("Postgres"));
			await user.click(screen.getByRole("button", { name: "Continue" }));
			await waitFor(() => expect(client.resolveSideChatInput).toHaveBeenCalledWith("org", "root", "kid", "q1", { action: "accept", content: { question_1: "Postgres" } }));

			await user.click(screen.getByRole("button", { name: "Stop turn" }));
			await waitFor(() => expect(client.interruptSideChat).toHaveBeenCalledWith("org", "root", "kid"));

			const parent = client.subscribeSideChatEvents.mock.calls[0][3];
			await user.click(team);
			await user.click(screen.getByRole("button", { name: /Check tests/ }));
			expect(parent.signal?.aborted).toBe(true);
			expect(await screen.findByRole("button", { name: "Audit" })).toBeInTheDocument();
			expect(client.listSideChatEvents).toHaveBeenCalledWith("org", "root", "gk", expect.anything(), expect.anything());
		});

		it("sends a subagent's approval to the control plane", async () => {
			const user = userEvent.setup();
			const client = cloudPanel(events([
				["user_message", { text: "Audit the checkout", fromAgent: true }],
				["turn_started", { attempt: 1 }],
				["approval_requested", { requestId: "a1", summary: "Run npm test", decisions: [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "no", label: "Reject", kind: "reject_once" }] }],
			]));
			await user.click(await screen.findByRole("button", { name: /^Allow/ }));
			await waitFor(() => expect(client.decideSideChatApproval).toHaveBeenCalledWith("org", "root", "kid", "a1", "yes"));
		});

		it("shows a viewer the conversation without a way to write to it", async () => {
			cloudPanel(events([["user_message", { text: "Audit the checkout", fromAgent: true }], ["turn_started", { attempt: 1 }]]), true);
			expect(await screen.findByTestId("subagent-prompt")).toHaveTextContent("Audit the checkout");
			expect(screen.getByText("You can view this session but not write to the agent")).toBeInTheDocument();
			expect(screen.queryByTestId("subagent-composer")).toBeNull();
		});

		it("reads what the control plane says of a subagent as local reads its session", () => {
			const states = (["working", "needs_input", "done", "stopped", "failed", "paused"] as CloudCpSubagent["state"][]).map((state) => {
				const [ref] = unloadedSubagents([], new Map(), new Map([["kid", cloudSubagentSession({ ...kid, state })]]));
				return ref.launch.status === "cancelled" ? "stopped" : ref.steps.find((step) => step.id.endsWith(":run"))?.status;
			});
			expect(states).toEqual(["running", "pending", "completed", "stopped", "stopped", "stopped"]);
		});
	});
});
