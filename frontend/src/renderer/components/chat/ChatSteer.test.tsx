import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "./ChatComposer";
import { BubbleReplies } from "./ChatTimelineItems";
import { ChatWorkspace } from "./ChatWorkspace";
import { QueuedMessageDock, type QueuedMessage } from "./QueuedMessageDock";
import { chatFixture } from "../../lib/chat-fixture";
import { useUiStore } from "../../stores/ui-store";
import { typeInLexicalEditor } from "../../test/lexical";
import { renderChat as render } from "../../test/render-chat";

const png = (name = "shot.png") =>
	new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

beforeEach(() => useUiStore.setState({ chatSendKeyMode: "enter", chatFollowUpMode: "queue" }));
afterEach(() => vi.unstubAllGlobals());

// Steering sends guidance INTO the running turn instead of queueing behind it. The
// thing these tests protect is that the choice is legible: Enter changing meaning
// silently would be worse than the queueing it replaces.

describe("ChatComposer steering", () => {
	const queuedMessage = (turnId: string, text: string) => ({
		turnId,
		message: {
			kind: "message" as const,
			id: `message-${turnId}`,
			turnId,
			sequence: 1,
			revision: 0,
			role: "user" as const,
			origin: "human" as const,
			text,
			streaming: false,
			createdAt: "2026-08-11T10:01:00Z",
		},
	});

	function composer(props: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
		return render(
			<ChatComposer onSend={vi.fn()} willQueue onSteer={vi.fn()} canSteer {...props} />,
		);
	}

	it("does not show delivery indicators in the composer while a turn is running", () => {
		composer();
		expect(screen.queryByRole("group", { name: /where this message goes/i })).not.toBeInTheDocument();
		expect(screen.queryByText("Queue")).not.toBeInTheDocument();
		expect(screen.queryByText("Steer")).not.toBeInTheDocument();
	});

	it("queues by default while a turn is running", async () => {
		const onSteer = vi.fn().mockResolvedValue(undefined);
		const onSend = vi.fn();
		composer({ onSteer, onSend });

		await typeInLexicalEditor(screen.getByRole("combobox"), "use the unit tests only");
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("use the unit tests only");
		expect(onSteer).not.toHaveBeenCalled();
	});

	it("surfaces the steer shortcut in the placeholder and steers on Cmd/Ctrl+Enter", async () => {
		const onSteer = vi.fn().mockResolvedValue(undefined);
		composer({ onSteer });
		const field = screen.getByRole("combobox");
		expect(field).toHaveAccessibleDescription(/to steer$/);

		await typeInLexicalEditor(field, "steer this draft");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");

		expect(onSteer).toHaveBeenCalledWith("steer this draft");
		expect(screen.queryByRole("button", { name: "Steer" })).not.toBeInTheDocument();
	});

	it("surfaces queue-on-modifier in the placeholder and steers by default when configured", async () => {
		useUiStore.getState().setChatFollowUpMode("steer");
		const onSteer = vi.fn().mockResolvedValue(undefined);
		const onSend = vi.fn();
		composer({ onSteer, onSend });
		const field = screen.getByRole("combobox");
		expect(field).toHaveAccessibleDescription(/Steer the agent, or .* to queue/);

		await typeInLexicalEditor(field, "steer by default");
		await userEvent.keyboard("{Enter}");
		expect(onSteer).toHaveBeenCalledWith("steer by default");
		expect(onSend).not.toHaveBeenCalled();

		await typeInLexicalEditor(field, "queue explicitly");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		expect(onSend).toHaveBeenCalledWith("queue explicitly");
	});

	it("steers the next queued message on Cmd/Ctrl+Enter in the empty composer, not on plain Enter", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatComposer
				onSend={vi.fn()}
				willQueue
				onSteer={vi.fn()}
				canSteer
				queuedDock={
					<QueuedMessageDock
						messages={[queuedMessage("queued-1", "first"), queuedMessage("queued-2", "next")]}
						canSteer
						onPromoteQueuedTurn={onPromoteQueuedTurn}
					/>
				}
			/>,
		);

		await userEvent.click(screen.getByRole("combobox"));
		await userEvent.keyboard("{Enter}");
		await act(async () => {});
		expect(onPromoteQueuedTurn).not.toHaveBeenCalled();

		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
	});

	it("steers the message just queued when Cmd/Ctrl+Enter follows right after sending, but ignores plain Enter", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatComposer
				onSend={onSend}
				willQueue
				onSteer={vi.fn()}
				canSteer
				queuedDock={
					<QueuedMessageDock
						messages={[queuedMessage("queued-1", "just queued")]}
						canSteer
						onPromoteQueuedTurn={onPromoteQueuedTurn}
					/>
				}
			/>,
		);
		const field = screen.getByRole("combobox");

		await typeInLexicalEditor(field, "just queued");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("just queued"));
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		await userEvent.keyboard("{Enter}");
		await act(async () => {});
		expect(onPromoteQueuedTurn).not.toHaveBeenCalled();

		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
	});

	it("keeps steering available for the running agent while another agent is picked", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const handoff = queuedMessage("queued-2", "new task");
		const queuedComposer = (messages: QueuedMessage[]) => (
			<ChatComposer
				onSend={vi.fn()}
				willQueue
				queuedDock={<QueuedMessageDock messages={messages} canSteer onPromoteQueuedTurn={onPromoteQueuedTurn} />}
			/>
		);
		const { rerender } = render(queuedComposer([queuedMessage("queued-1", "guidance"), handoff]));
		await userEvent.click(screen.getByRole("combobox"));
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
		rerender(queuedComposer([handoff]));
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-2"));
	});

	it("waits to steer a queued message when Cmd/Ctrl+Enter is pressed while it is still pending confirmation", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const pending = { ...queuedMessage("pending-1", "just queued"), pending: true };
		const { rerender } = render(
			<QueuedMessageDock
				messages={[pending]}
				canSteer
				canSteerNext
				sending
				steerNextRequest={0}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);

		rerender(
			<QueuedMessageDock
				messages={[pending]}
				canSteer
				canSteerNext
				sending
				steerNextRequest={1}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await act(async () => {});
		expect(onPromoteQueuedTurn).not.toHaveBeenCalled();

		rerender(
			<QueuedMessageDock
				messages={[pending]}
				canSteer
				canSteerNext
				sending={false}
				steerNextRequest={1}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await act(async () => {});
		expect(onPromoteQueuedTurn).not.toHaveBeenCalled();

		rerender(
			<QueuedMessageDock
				messages={[queuedMessage("queued-1", "just queued")]}
				canSteer
				canSteerNext
				sending={false}
				steerNextRequest={1}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
	});

	it("does not skip the next Cmd/Ctrl+Enter when canSteerNext toggles off during an in-flight steer", async () => {
		let resolveFirst!: () => void;
		const first = new Promise<void>((resolve) => {
			resolveFirst = resolve;
		});
		const onPromoteQueuedTurn = vi
			.fn()
			.mockImplementationOnce(() => first)
			.mockResolvedValueOnce(undefined);
		const messages = [queuedMessage("queued-1", "first"), queuedMessage("queued-2", "second")];
		const { rerender } = render(
			<QueuedMessageDock
				messages={messages}
				canSteer
				canSteerNext
				steerNextRequest={0}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);

		rerender(
			<QueuedMessageDock
				messages={messages}
				canSteer
				canSteerNext
				steerNextRequest={1}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));

		rerender(
			<QueuedMessageDock
				messages={messages}
				canSteer
				canSteerNext={false}
				steerNextRequest={1}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await act(async () => {});

		resolveFirst();
		await act(async () => {});

		rerender(
			<QueuedMessageDock
				messages={messages.slice(1)}
				canSteer
				canSteerNext
				steerNextRequest={2}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenNthCalledWith(2, "queued-2"));
	});

	it("does not steer a message written after the queue emptied with a shortcut pressed before it", async () => {
		let resolveFirst!: () => void;
		const onPromoteQueuedTurn = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; })).mockResolvedValue(undefined);
		const relays = [{ turnId: "relay-1", messages: [{ kind: "message" as const, id: "relay-message", turnId: "relay-1", sequence: 9, revision: 0, role: "user" as const, origin: "automation" as const, text: "Hold the bump.", streaming: false, createdAt: "2026-12-26T10:00:00Z" }] }];
		const dock = (messages: QueuedMessage[], steerNextRequest: number) => (
			<QueuedMessageDock messages={messages} relays={relays} canSteer canSteerNext steerNextRequest={steerNextRequest} onPromoteQueuedTurn={onPromoteQueuedTurn} />
		);
		const { rerender } = render(dock([queuedMessage("queued-1", "first")], 0));
		rerender(dock([queuedMessage("queued-1", "first")], 1));
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
		rerender(dock([queuedMessage("queued-1", "first")], 2));
		rerender(dock([], 2));
		rerender(dock([queuedMessage("queued-2", "written later")], 2));
		resolveFirst();
		await act(async () => {});
		expect(onPromoteQueuedTurn).toHaveBeenCalledTimes(1);
		rerender(dock([queuedMessage("queued-2", "written later")], 3));
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenNthCalledWith(2, "queued-2"));
	});

	it("steers a message written after the queue emptied when the shortcut is pressed for it, once the earlier steer settles", async () => {
		let resolveFirst!: () => void;
		const onPromoteQueuedTurn = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; })).mockResolvedValue(undefined);
		const relays = [{ turnId: "relay-1", messages: [{ kind: "message" as const, id: "relay-message", turnId: "relay-1", sequence: 9, revision: 0, role: "user" as const, origin: "automation" as const, text: "Hold the bump.", streaming: false, createdAt: "2026-12-26T10:00:00Z" }] }];
		const dock = (messages: QueuedMessage[], steerNextRequest: number) => (
			<QueuedMessageDock messages={messages} relays={relays} canSteer canSteerNext steerNextRequest={steerNextRequest} onPromoteQueuedTurn={onPromoteQueuedTurn} />
		);
		const { rerender } = render(dock([queuedMessage("queued-1", "first")], 0));
		rerender(dock([queuedMessage("queued-1", "first")], 1));
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
		rerender(dock([], 1));
		rerender(dock([queuedMessage("queued-2", "written later")], 2));
		await act(async () => {});
		expect(onPromoteQueuedTurn).toHaveBeenCalledTimes(1);
		resolveFirst();
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenNthCalledWith(2, "queued-2"));
	});

	it("does not steer the next queued message from a held Enter key", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatComposer
				onSend={vi.fn()}
				willQueue
				onSteer={vi.fn()}
				canSteer
				queuedDock={
					<QueuedMessageDock
						messages={[queuedMessage("queued-1", "first")]}
						canSteer
						onPromoteQueuedTurn={onPromoteQueuedTurn}
					/>
				}
			/>,
		);

		fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ctrlKey: true, repeat: true });
		await act(async () => {});

		expect(onPromoteQueuedTurn).not.toHaveBeenCalled();
	});

	it("keeps the next row's Steer button and its key hint while typing", async () => {
		render(
			<ChatComposer
				onSend={vi.fn()}
				willQueue
				onSteer={vi.fn()}
				canSteer
				queuedDock={
					<QueuedMessageDock
						messages={[queuedMessage("queued-1", "first"), queuedMessage("queued-2", "next")]}
						canSteer
						onPromoteQueuedTurn={vi.fn().mockResolvedValue(undefined)}
					/>
				}
			/>,
		);
		const nextRow = screen.getByTestId("queued-message-queued-1");
		const steerButtons = () =>
			within(nextRow).getAllByRole("button", { name: "Steer this queued message into the running turn" });
		expect(steerButtons()).toHaveLength(1);
		expect(nextRow.querySelector("[data-enter-steers]")).not.toBeNull();

		await typeInLexicalEditor(screen.getByRole("combobox"), "a draft");

		expect(steerButtons()).toHaveLength(1);
		// Still the visible button, not the hover-only one that is transparent at rest.
		expect(steerButtons()[0]).not.toHaveClass("opacity-0");
		expect(nextRow.querySelector("[data-enter-steers]")).not.toBeNull();
	});

	it("drains every queued steer request that arrives while a promotion is pending", async () => {
		let resolveFirstPromotion: (() => void) | undefined;
		const firstPromotion = new Promise<void>((resolve) => {
			resolveFirstPromotion = resolve;
		});
		const onPromoteQueuedTurn = vi
			.fn()
			.mockImplementationOnce(() => firstPromotion)
			.mockResolvedValueOnce(undefined);
		const messages = [queuedMessage("queued-1", "first"), queuedMessage("queued-2", "next")];
		const { rerender } = render(
			<QueuedMessageDock
				messages={messages}
				canSteer
				canSteerNext
				steerNextRequest={0}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);

		rerender(
			<QueuedMessageDock
				messages={messages}
				canSteer
				canSteerNext
				steerNextRequest={2}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);

		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1"));
		rerender(
			<QueuedMessageDock
				messages={messages.slice(1)}
				canSteer
				canSteerNext
				steerNextRequest={2}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);
		resolveFirstPromotion?.();
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenNthCalledWith(2, "queued-2"));
	});

	it("keeps focus on a refused steer so Enter can queue the retained draft", async () => {
		let rejectSteer!: (reason?: unknown) => void;
		const onSteer = vi.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectSteer = reject;
				}),
		);
		const onSend = vi.fn().mockResolvedValue(undefined);
		composer({ onSteer, onSend });

		const field = screen.getByRole("combobox");
		await typeInLexicalEditor(field, "actually, skip it");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(field).toHaveAttribute("aria-disabled", "true"));

		// Chromium can move focus to the document when the editor becomes non-editable.
		// Model that explicitly because jsdom leaves focus in place.
		const previousTabIndex = document.body.getAttribute("tabindex");
		try {
			document.body.tabIndex = -1;
			document.body.focus();
			expect(field).not.toHaveFocus();
			await act(async () => rejectSteer(new Error("not steerable")));
			await waitFor(() => expect(field).not.toHaveAttribute("aria-disabled"));
			expect(field).toHaveTextContent("actually, skip it");
			expect(field).toHaveFocus();

			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(onSend).toHaveBeenCalledWith("actually, skip it"));
		} finally {
			if (previousTabIndex === null) document.body.removeAttribute("tabindex");
			else document.body.setAttribute("tabindex", previousTabIndex);
		}
	});

	it("stages attachment-only drafts and includes them in steer", async () => {
		const onSteer = vi.fn().mockResolvedValue(undefined);
		const onSend = vi.fn();
		const stage = vi.fn().mockResolvedValue([".ao/attachments/shot.png"]);
		composer({ onSteer, onSend, onStageAttachments: stage, nativeImages: true });

		const field = screen.getByRole("combobox");
		await userEvent.click(field);
		fireEvent.paste(field, { clipboardData: { files: [png()], items: [] } });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));

		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		expect(onSteer).toHaveBeenCalledWith(
			"Attached files (read these files in the workspace):\n- .ao/attachments/shot.png",
			[{ mimeType: "image/png", data: expect.any(String) }],
		);
		expect(onSend).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryAllByRole("listitem")).toHaveLength(0));
	});

	it("waits for a pasted image read and ignores repeated Enter while steering", async () => {
		let finishRead!: () => void;
		class SlowFileReader {
			error: Error | null = null;
			result: string | ArrayBuffer | null = null;
			onerror: (() => void) | null = null;
			onload: (() => void) | null = null;

			readAsDataURL(file: File) {
				finishRead = () => {
					this.result = `data:${file.type};base64,iVBORw==`;
					this.onload?.();
				};
			}
		}
		vi.stubGlobal("FileReader", SlowFileReader);

		let finishSteer!: () => void;
		const steerPromise = new Promise<void>((resolve) => {
			finishSteer = resolve;
		});
		const onSteer = vi.fn(() => steerPromise);
		const stage = vi.fn().mockResolvedValue([".ao/attachments/slow.png"]);
		composer({ onSteer, onStageAttachments: stage, nativeImages: true });

		const field = screen.getByRole("combobox");
		await typeInLexicalEditor(field, "inspect this");
		fireEvent.paste(field, { clipboardData: { files: [png("slow.png")], items: [] } });
		act(() => {
			fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
			fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, repeat: true });
		});

		expect(stage).not.toHaveBeenCalled();
		expect(onSteer).not.toHaveBeenCalled();
		expect(field).toHaveTextContent("inspect this");
		expect(field).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("button", { name: "Steer message" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Attach a file" })).toBeDisabled();

		await act(async () => finishRead());
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		await waitFor(() =>
			expect(onSteer).toHaveBeenCalledWith(
				"inspect this\n\nAttached files (read these files in the workspace):\n- .ao/attachments/slow.png",
				[{ mimeType: "image/png", data: "iVBORw==" }],
			),
		);
		expect(onSteer).toHaveBeenCalledOnce();
		await act(async () => finishSteer());
	});

	it("reports the daemon's refusal without a second message of its own", () => {
		composer({ steerRefusal: "A compaction turn is running. Try again once it finishes." });
		expect(screen.getByRole("status")).toHaveTextContent(/compaction turn is running/);
	});

	it("hides delivery indicators in the composer when the harness cannot steer", () => {
		composer({ onSteer: undefined, canSteer: false });
		expect(screen.queryByText("Steer")).not.toBeInTheDocument();
	});

	it("hides delivery indicators in the composer when no turn is in flight", () => {
		composer({ canSteer: false, willQueue: false });
		expect(screen.queryByText("Steer")).not.toBeInTheDocument();
	});
});

describe("ChatWorkspace steering", () => {
	function withQueuedMessages() {
		return {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				{ id: "queued-1", state: "queued" as const, requestedAt: "2026-08-11T10:01:00Z" },
				{ id: "queued-2", state: "queued" as const, requestedAt: "2026-08-11T10:02:00Z" },
			],
			items: [
				...chatFixture.items,
				{
					kind: "message" as const,
					id: "queued-message-1",
					turnId: "queued-1",
					sequence: 100,
					revision: 0,
					role: "user" as const,
					origin: "human" as const,
					text: "first queued",
					streaming: false,
					createdAt: "2026-08-11T10:01:00Z",
				},
				{
					kind: "message" as const,
					id: "queued-message-2",
					turnId: "queued-2",
					sequence: 101,
					revision: 0,
					role: "user" as const,
					origin: "human" as const,
					text: "second queued",
					streaming: false,
					createdAt: "2026-08-11T10:02:00Z",
				},
			],
		};
	}

	it("docks queued messages above the composer", () => {
		render(
			<ChatWorkspace
				snapshot={withQueuedMessages()}
				onSteer={vi.fn()}
			/>,
		);
		const dock = screen.getByTestId("queued-message-dock");
		expect(within(dock).getByText("2 waiting")).toBeVisible();
		expect(within(dock).getByText("first queued")).toBeVisible();
		expect(within(dock).getByText("second queued")).toBeVisible();
		expect(screen.queryByText("Queued · sends when the agent finishes")).not.toBeInTheDocument();
	});

	it("shows drag handles when queue reordering is available", () => {
		render(
			<QueuedMessageDock
				messages={[
					{
						turnId: "queued-1",
						message: {
							kind: "message",
							id: "queued-message-1",
							turnId: "queued-1",
							sequence: 100,
							revision: 0,
							role: "user",
							origin: "human",
							text: "first queued",
							streaming: false,
							createdAt: "2026-08-11T10:01:00Z",
						},
					},
					{
						turnId: "queued-2",
						message: {
							kind: "message",
							id: "queued-message-2",
							turnId: "queued-2",
							sequence: 101,
							revision: 0,
							role: "user",
							origin: "human",
							text: "second queued",
							streaming: false,
							createdAt: "2026-08-11T10:02:00Z",
						},
					},
				]}
				onReorderQueuedTurns={vi.fn().mockResolvedValue(undefined)}
			/>,
		);
		expect(screen.getAllByRole("button", { name: "Drag to reorder queued message" })).toHaveLength(2);
	});

	it("steers, edits, and deletes queued messages from the dock", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const onBeginQueuedEdit = vi.fn();
		const onCancelQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<QueuedMessageDock
				messages={[
					{
						turnId: "queued-1",
						message: {
							kind: "message",
							id: "queued-message-1",
							turnId: "queued-1",
							sequence: 100,
							revision: 0,
							role: "user",
							origin: "human",
							text: "first queued",
							streaming: false,
							createdAt: "2026-08-11T10:01:00Z",
						},
					},
					{
						turnId: "queued-2",
						message: {
							kind: "message",
							id: "queued-message-2",
							turnId: "queued-2",
							sequence: 101,
							revision: 0,
							role: "user",
							origin: "human",
							text: "second queued",
							streaming: false,
							createdAt: "2026-08-11T10:02:00Z",
						},
					},
				]}
				canSteer
				onPromoteQueuedTurn={onPromoteQueuedTurn}
				onBeginQueuedEdit={onBeginQueuedEdit}
				onCancelQueuedTurn={onCancelQueuedTurn}
			/>,
		);

		expect(screen.queryByText("Queue")).not.toBeInTheDocument();
		expect(
			within(screen.getByTestId("queued-message-queued-1")).getAllByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		).toHaveLength(1);

		await userEvent.click(
			within(screen.getByTestId("queued-message-queued-2")).getByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		);
		expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-2");

		await userEvent.click(within(screen.getByTestId("queued-message-queued-1")).getByRole("button", { name: "Edit queued message" }));
		expect(onBeginQueuedEdit).toHaveBeenCalledWith("queued-1", "first queued");

		await userEvent.click(within(screen.getByTestId("queued-message-queued-1")).getByRole("button", { name: "Delete queued message" }));
		expect(onCancelQueuedTurn).toHaveBeenCalledWith("queued-1");
	});

	it("keeps the next queued message visible when the dock is collapsed", async () => {
		render(
			<QueuedMessageDock
				messages={[
					{
						turnId: "queued-1",
						message: {
							kind: "message",
							id: "queued-message-1",
							turnId: "queued-1",
							sequence: 100,
							revision: 0,
							role: "user",
							origin: "human",
							text: "first queued",
							streaming: false,
							createdAt: "2026-08-11T10:01:00Z",
						},
					},
					{
						turnId: "queued-2",
						message: {
							kind: "message",
							id: "queued-message-2",
							turnId: "queued-2",
							sequence: 101,
							revision: 0,
							role: "user",
							origin: "human",
							text: "second queued",
							streaming: false,
							createdAt: "2026-08-11T10:02:00Z",
						},
					},
				]}
			/>,
		);

		const dock = screen.getByTestId("queued-message-dock");
		expect(within(dock).getByText("first queued")).toBeVisible();
		expect(within(dock).getByText("second queued")).toBeVisible();

		await userEvent.click(screen.getByRole("button", { expanded: true }));
		expect(screen.getByRole("button", { expanded: false })).toBeInTheDocument();
		expect(within(dock).getByText("first queued")).toBeVisible();
		const hiddenRow = within(dock).getByTestId("queued-message-queued-2");
		expect(hiddenRow).toHaveAttribute("aria-hidden", "true");
		expect(hiddenRow).toHaveAttribute("inert");
	});

	it("hides a cancelled queued message from the timeline", () => {
		const base = withQueuedMessages();
		const snapshot = {
			...base,
			turns: base.turns.map((turn) =>
				turn.id === "queued-1"
					? {
							...turn,
							state: "cancelled" as const,
							completedAt: "2026-08-11T10:03:00Z",
						}
					: turn,
			),
			items: base.items.filter((item) => item.kind !== "message" || item.turnId !== "queued-1"),
		};
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} />);

		expect(screen.queryByText("first queued")).not.toBeInTheDocument();
		expect(within(screen.getByTestId("queued-message-dock")).getByText("second queued")).toBeVisible();
	});

	// A chat that cannot steer a queued message (a Cloud control plane without
	// queued-steer) offers no Steer on its queue. The button once called nothing
	// there, yet hid the message and drew it as steered until the next remount
	// put it back in the queue.
	it("offers no queued Steer where the chat cannot steer a queued message, and shows a recorded failure on its row", async () => {
		const snapshot = {
			...chatFixture,
			turns: [...chatFixture.turns, { id: "queued-mine", state: "queued" as const, requestedAt: "2026-08-11T10:01:00Z" }],
			items: [
				...chatFixture.items,
				{
					kind: "message" as const, id: "queued-mine-message", turnId: "queued-mine", sequence: 100, revision: 0,
					role: "user" as const, origin: "human" as const, text: "my follow-up", streaming: false, createdAt: "2026-08-11T10:01:00Z",
				},
			],
		};
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} onCancelQueuedTurn={vi.fn()} />);
		const row = screen.getByTestId("queued-message-queued-mine");
		expect(within(row).getByText("my follow-up")).toBeVisible();
		expect(within(row).queryByRole("button", { name: "Steer this queued message into the running turn" })).not.toBeInTheDocument();

		rerender(
			<ChatWorkspace
				snapshot={snapshot}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={vi.fn().mockResolvedValue(undefined)}
				onCancelQueuedTurn={vi.fn()}
				queuedSteerErrors={{ "queued-mine": "Couldn't steer: the agent finished first. It's back in the queue; select Steer to try again." }}
			/>,
		);
		const failed = screen.getByTestId("queued-message-queued-mine");
		expect(within(failed).getByText("my follow-up")).toBeVisible();
		expect(within(failed).getByText("Couldn't steer: the agent finished first. It's back in the queue; select Steer to try again.")).toBeVisible();
		expect(within(failed).getAllByRole("button", { name: "Steer this queued message into the running turn" }).length).toBeGreaterThan(0);
	});

	// A steer that fails (refused, timed out, the turn ended, the server or the
	// network failed) never fails silently: the message is back in the queue, in
	// its place, with the reason on its row, and its Steer tries again.
	it("puts a queued message whose steer failed back in its place in the queue, with the reason and a retry", async () => {
		const queued = (id: string, sequence: number, text: string) => ({
			kind: "message" as const, id: `${id}-message`, turnId: id, sequence, revision: 0,
			role: "user" as const, origin: "human" as const, text, streaming: false, createdAt: `2026-08-11T10:0${sequence - 99}:00Z`,
		});
		const snapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				{ id: "queued-a", state: "queued" as const, requestedAt: "2026-08-11T10:01:00Z" },
				{ id: "queued-b", state: "queued" as const, requestedAt: "2026-08-11T10:02:00Z" },
			],
			items: [...chatFixture.items, queued("queued-a", 100, "first"), queued("queued-b", 101, "second")],
		};
		let fail: (error: Error) => void = () => undefined;
		const onPromoteQueuedTurn = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} onPromoteQueuedTurn={onPromoteQueuedTurn} onCancelQueuedTurn={vi.fn()} />);
		const steerOf = (turnId: string) =>
			within(screen.getByTestId(`queued-message-${turnId}`)).getAllByRole("button", { name: "Steer this queued message into the running turn" })[0];

		await userEvent.click(steerOf("queued-a"));
		expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-a");
		// While the steer is in flight the message has left the queue.
		await waitFor(() => expect(screen.queryByTestId("queued-message-queued-a")).not.toBeInTheDocument());

		const reason = "Couldn't steer: the agent finished its turn first. It's back in the queue; select Steer to try again.";
		await act(async () => { fail(new Error(reason)); });
		const rows = within(screen.getByTestId("queued-message-dock")).getAllByTestId(/^queued-message-queued-/);
		expect(rows.map((row) => row.dataset.testid)).toEqual(["queued-message-queued-a", "queued-message-queued-b"]);
		expect(within(rows[0]).getByText(reason)).toBeVisible();
		expect(within(rows[1]).queryByText(reason)).not.toBeInTheDocument();

		onPromoteQueuedTurn.mockImplementation(() => Promise.resolve());
		await userEvent.click(steerOf("queued-a"));
		expect(onPromoteQueuedTurn).toHaveBeenCalledTimes(2);
	});

	it("lets the user steer or delete a queued browser annotation, but not edit it", async () => {
		const annotationText = [
			"<browser_annotations>",
			"Browser feedback",
			"Page: Download page",
			"URL: https://example.test/download",
			"Annotations: 1",
			"",
			"Annotation 1 (comment):",
			"Comment: Rename this file",
			"</browser_annotations>",
		].join("\n");
		const snapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				{ id: "queued-annotation", state: "queued" as const, requestedAt: "2026-08-11T10:01:00Z" },
				{ id: "queued-automation", state: "queued" as const, requestedAt: "2026-08-11T10:02:00Z" },
			],
			items: [
				...chatFixture.items,
				{
					kind: "message" as const,
					id: "queued-annotation-message",
					turnId: "queued-annotation",
					sequence: 100,
					revision: 0,
					role: "user" as const,
					origin: "automation" as const,
					authoredByUser: true,
					text: annotationText,
					streaming: false,
					createdAt: "2026-08-11T10:01:00Z",
				},
				{
					kind: "message" as const,
					id: "queued-automation-message",
					turnId: "queued-automation",
					sequence: 101,
					revision: 0,
					role: "user" as const,
					origin: "automation" as const,
					text: "automation follow-up",
					streaming: false,
					createdAt: "2026-08-11T10:02:00Z",
				},
			],
		};
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const onCancelQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatWorkspace
				snapshot={snapshot}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
				onEditQueuedTurn={vi.fn()}
				onCancelQueuedTurn={onCancelQueuedTurn}
			/>,
		);

		const row = screen.getByTestId("queued-message-queued-annotation");
		expect(within(row).getByText("Rename this file · 1 annotation")).toBeVisible();
		expect(within(row).queryByRole("button", { name: "Edit queued message" })).not.toBeInTheDocument();
		// The dock owns the queued annotation, as it does a typed message.
		expect(screen.queryByText("Queued · sends when the agent finishes")).not.toBeInTheDocument();
		// Ordinary automation turns stay out of the user's queue controls.
		expect(screen.queryByTestId("queued-message-queued-automation")).not.toBeInTheDocument();

		expect(within(row).getByRole("button", { name: "Delete queued message" })).toBeVisible();
		await userEvent.click(within(row).getAllByRole("button", {
			name: "Steer this queued message into the running turn",
		})[0]!);
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-annotation"));
	});

	it("tells queued annotation batches from the same page apart and steers the one clicked", async () => {
		const batch = (comment: string) => [
			"<browser_annotations>",
			"Browser feedback",
			"Page: Untitled page",
			"Annotations: 1",
			"",
			"Annotation 1 (comment):",
			`Comment: ${comment}`,
			"</browser_annotations>",
		].join("\n");
		const queued = (turnId: string, sequence: number, comment: string) => ({
			turnId,
			message: {
				kind: "message" as const,
				id: `${turnId}-message`,
				turnId,
				sequence,
				revision: 0,
				role: "user" as const,
				origin: "automation" as const,
				authoredByUser: true,
				text: batch(comment),
				streaming: false,
				createdAt: `2026-08-11T10:0${sequence - 99}:00Z`,
			},
		});
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<QueuedMessageDock
				messages={[queued("queued-older", 100, "Connect mobile from settings"), queued("queued-newer", 101, "Rename the download")]}
				canSteer
				canSteerNext
				onPromoteQueuedTurn={onPromoteQueuedTurn}
			/>,
		);

		const older = screen.getByText("Connect mobile from settings · 1 annotation").closest<HTMLElement>("[data-testid^='queued-message-']")!;
		const newer = screen.getByText("Rename the download · 1 annotation").closest<HTMLElement>("[data-testid^='queued-message-']")!;
		expect(older).toHaveAttribute("data-testid", "queued-message-queued-older");
		expect(newer).toHaveAttribute("data-testid", "queued-message-queued-newer");

		await userEvent.click(within(newer).getAllByRole("button", { name: "Steer this queued message into the running turn" })[0]!);
		expect(onPromoteQueuedTurn).toHaveBeenLastCalledWith("queued-newer");
		await userEvent.click(within(older).getAllByRole("button", { name: "Steer this queued message into the running turn" })[0]!);
		expect(onPromoteQueuedTurn).toHaveBeenLastCalledWith("queued-older");
	});

	it("deletes a queued browser annotation from the dock", async () => {
		const onCancelQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<QueuedMessageDock
				messages={[{
					turnId: "queued-annotation",
					message: {
						kind: "message",
						id: "queued-annotation-message",
						turnId: "queued-annotation",
						sequence: 100,
						revision: 0,
						role: "user",
						origin: "automation",
						authoredByUser: true,
						text: "<browser_annotations>\nPage: Download page\nAnnotations: 1\n\nAnnotation 1 (comment):\nComment: Rename this file\n</browser_annotations>",
						streaming: false,
						createdAt: "2026-08-11T10:01:00Z",
					},
				}]}
				canSteer
				onBeginQueuedEdit={vi.fn()}
				onCancelQueuedTurn={onCancelQueuedTurn}
			/>,
		);

		const row = screen.getByTestId("queued-message-queued-annotation");
		expect(within(row).queryByRole("button", { name: "Edit queued message" })).not.toBeInTheDocument();
		await userEvent.click(within(row).getByRole("button", { name: "Delete queued message" }));
		expect(onCancelQueuedTurn).toHaveBeenCalledWith("queued-annotation");
	});

	it("clears a queued edit when that message is deleted from the dock", async () => {
		const onCancelQueuedTurn = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatWorkspace
				snapshot={withQueuedMessages()}
				onSteer={vi.fn()}
				onEditQueuedTurn={vi.fn()}
				onCancelQueuedTurn={onCancelQueuedTurn}
			/>,
		);

		await userEvent.click(within(screen.getByTestId("queued-message-queued-1")).getByRole("button", { name: "Edit queued message" }));
		await waitFor(() => expect(screen.getByText(/editing/i)).toBeInTheDocument());

		await userEvent.click(within(screen.getByTestId("queued-message-queued-1")).getByRole("button", { name: "Delete queued message" }));
		await waitFor(() => expect(onCancelQueuedTurn).toHaveBeenCalledWith("queued-1"));
		await waitFor(() => expect(screen.queryByText(/editing/i)).not.toBeInTheDocument());
	});

	it("moves a queued message out of the dock while the composer edits it", async () => {
		render(
			<ChatWorkspace
				snapshot={{ ...withQueuedMessages(), items: withQueuedMessages().items.filter((item) => item.kind !== "activity" || item.activityKind !== "approval") }}
				onSend={vi.fn()}
				onSteer={vi.fn()}
				onEditQueuedTurn={vi.fn()}
				onCancelQueuedTurn={vi.fn()}
			/>,
		);

		await userEvent.click(within(screen.getByTestId("queued-message-queued-1")).getByRole("button", { name: "Edit queued message" }));
		await waitFor(() => expect(screen.queryByTestId("queued-message-queued-1")).not.toBeInTheDocument());
		expect(screen.getByTestId("queued-message-queued-2")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
		await waitFor(() => expect(screen.getByTestId("queued-message-queued-1")).toBeInTheDocument());
	});

	it("moves a steered message from the dock to the timeline before the daemon answers", async () => {
		let refuse: ((error: Error) => void) | undefined;
		const onPromoteQueuedTurn = vi.fn(() => new Promise((_resolve, reject) => { refuse = reject; }));
		const queued = withQueuedMessages();
		const snapshot = {
			...queued,
			turns: queued.turns.filter((turn) => turn.id !== "queued-2"),
			items: queued.items.filter((item) => item.turnId !== "queued-2"),
		};
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} onPromoteQueuedTurn={onPromoteQueuedTurn} />);

		await userEvent.click(
			within(screen.getByTestId("queued-message-queued-1")).getByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		);
		expect(screen.queryByTestId("queued-message-dock")).not.toBeInTheDocument();
		expect(screen.getByText("first queued")).toBeVisible();

		await act(async () => refuse?.(new Error("The running turn cannot take guidance.")));
		const row = await screen.findByTestId("queued-message-queued-1");
		expect(within(row).getByText("The running turn cannot take guidance.")).toBeVisible();
	});

	it("starts the steered segment at the click, not when the message was queued", async () => {
		const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
		const queued = withQueuedMessages();
		const snapshot = {
			...queued,
			turns: queued.turns
				.filter((turn) => turn.id !== "queued-2")
				.map((turn) => (turn.state === "running" ? { ...turn, requestedAt: minutesAgo(7), startedAt: minutesAgo(7) } : turn)),
			items: queued.items
				.filter((item) => item.turnId !== "queued-2" && item.id !== "a-steer-1")
				.map((item) => (item.id === "queued-message-1" ? { ...item, createdAt: minutesAgo(3) } : item)),
		};
		render(
			<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} onPromoteQueuedTurn={vi.fn(() => new Promise<void>(() => {}))} />,
		);

		await userEvent.click(
			within(screen.getByTestId("queued-message-queued-1")).getByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		);
		const worked = [...document.querySelectorAll("[data-turn-worked]")].map((row) => row.textContent);
		expect(worked).toEqual(expect.arrayContaining([expect.stringContaining("Worked for 7m")]));
		expect(worked).not.toEqual(expect.arrayContaining([expect.stringContaining("Worked for 4m")]));
	});

	it("keeps earlier assistant replies visible when a steer splits a running turn", () => {
		const turnId = "turn-steer-replies";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		const snapshot = {
			...chatFixture,
			turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
			items: [
				{
					kind: "message" as const,
					id: "u-1",
					turnId,
					sequence: 1,
					revision: 0,
					role: "user" as const,
					origin: "human" as const,
					text: "Investigate the failure.",
					streaming: false,
					createdAt: at(0),
				},
				{
					kind: "message" as const,
					id: "a-1",
					turnId,
					sequence: 2,
					revision: 0,
					role: "assistant" as const,
					origin: "provider" as const,
					text: "First finding before steering.",
					streaming: false,
					createdAt: at(5),
				},
				{
					kind: "activity" as const,
					id: "c-1",
					turnId,
					sequence: 3,
					revision: 0,
					activityKind: "command" as const,
					status: "completed" as const,
					summary: "Ran checks",
					detail: { command: "git status" },
					createdAt: at(6),
				},
				{
					kind: "message" as const,
					id: "a-2",
					turnId,
					sequence: 4,
					revision: 0,
					role: "assistant" as const,
					origin: "provider" as const,
					text: "Second finding before steering.",
					streaming: false,
					createdAt: at(10),
				},
				{
					kind: "activity" as const,
					id: "c-2",
					turnId,
					sequence: 5,
					revision: 0,
					activityKind: "command" as const,
					status: "completed" as const,
					summary: "Read logs",
					detail: { command: "ls" },
					createdAt: at(11),
				},
				{
					kind: "activity" as const,
					id: "steer-1",
					turnId,
					sequence: 6,
					revision: 0,
					activityKind: "system" as const,
					status: "completed" as const,
					summary: "Focus on the renderer.",
					detail: { event: "steer" as const, text: "Focus on the renderer." },
					createdAt: at(20),
				},
				{
					kind: "message" as const,
					id: "a-3",
					turnId,
					sequence: 7,
					revision: 0,
					role: "assistant" as const,
					origin: "provider" as const,
					text: "Checking the renderer now.",
					streaming: true,
					createdAt: at(25),
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} />);

		expect(screen.getByText("First finding before steering.")).toBeVisible();
		expect(screen.getByText("Second finding before steering.")).toBeVisible();
		expect(screen.getByText("Checking the renderer now.")).toBeVisible();
		expect(screen.getByRole("button", { name: /Worked for/ })).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("git status")).not.toBeInTheDocument();
	});

	it("reveals earlier assistant replies when a steer replaces a trailing beside cut", () => {
		const turnId = "turn-beside-then-steer";
		const besideTurnId = "turn-beside";
		const at = (ms: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + ms).toISOString();
		const prefixItems = [
			{
				kind: "message" as const,
				id: "u-1",
				turnId,
				sequence: 1,
				revision: 0,
				role: "user" as const,
				origin: "human" as const,
				text: "Investigate the failure.",
				streaming: false,
				createdAt: at(0),
			},
			{
				kind: "message" as const,
				id: "a-1",
				turnId,
				sequence: 2,
				revision: 0,
				role: "assistant" as const,
				origin: "provider" as const,
				text: "First finding before cut.",
				streaming: false,
				createdAt: at(100),
			},
			{
				kind: "activity" as const,
				id: "c-1",
				turnId,
				sequence: 3,
				revision: 0,
				activityKind: "command" as const,
				status: "completed" as const,
				summary: "Ran checks",
				detail: { command: "git status" },
				createdAt: at(200),
			},
			{
				kind: "message" as const,
				id: "a-2",
				turnId,
				sequence: 4,
				revision: 0,
				role: "assistant" as const,
				origin: "provider" as const,
				text: "Second finding before cut.",
				streaming: false,
				createdAt: at(300),
			},
		];
		const besideItem = {
			kind: "activity" as const,
			id: "b-1",
			turnId: besideTurnId,
			sequence: 5,
			revision: 0,
			activityKind: "command" as const,
			status: "running" as const,
			summary: "Background check",
			detail: { command: "echo hi" },
			createdAt: at(400),
		};
		const steerItem = {
			kind: "activity" as const,
			id: "steer-1",
			turnId,
			sequence: 6,
			revision: 0,
			activityKind: "system" as const,
			status: "completed" as const,
			summary: "Focus on the renderer.",
			detail: { event: "steer" as const, text: "Focus on the renderer." },
			createdAt: at(500),
		};
		const baseTurns = [
			{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) },
			{ id: besideTurnId, state: "running" as const, requestedAt: at(400), startedAt: at(400) },
		];
		const view = render(
			<ChatWorkspace
				snapshot={{ ...chatFixture, turns: baseTurns, items: [...prefixItems, besideItem] }}
				onSteer={vi.fn()}
			/>,
		);

		expect(screen.queryByText("First finding before cut.")).not.toBeInTheDocument();
		expect(screen.getByText("Second finding before cut.")).toBeVisible();

		view.rerender(
			<ChatWorkspace
				snapshot={{ ...chatFixture, turns: baseTurns, items: [...prefixItems, besideItem, steerItem] }}
				onSteer={vi.fn()}
			/>,
		);

		expect(screen.getByText("First finding before cut.")).toBeVisible();
		expect(screen.getByText("Second finding before cut.")).toBeVisible();
		expect(screen.queryByText("git status")).not.toBeInTheDocument();
	});

	it("clubs consecutive steering messages together without a stale Worked for row between them", () => {
		const turnId = "turn-consecutive-steers";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "Investigate the failure.",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "c-1", turnId, sequence: 2, revision: 0,
							activityKind: "command" as const, status: "completed" as const,
							summary: "Ran checks", detail: { command: "git status" }, createdAt: at(4),
						},
						{
							kind: "activity" as const, id: "steer-1", turnId, sequence: 3, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Focus on the renderer.",
							detail: { event: "steer" as const, text: "Focus on the renderer.", origin: "human" },
							createdAt: at(10),
						},
						{
							kind: "activity" as const, id: "steer-2", turnId, sequence: 4, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Skip the mobile package.",
							detail: { event: "steer" as const, text: "Skip the mobile package.", origin: "human" },
							createdAt: at(12),
						},
						{
							kind: "activity" as const, id: "steer-3", turnId, sequence: 5, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Keep tests minimal.",
							detail: { event: "steer" as const, text: "Keep tests minimal.", origin: "human" },
							createdAt: at(15),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		expect(document.querySelectorAll("[data-chat-turn]")).toHaveLength(2);
		expect(document.querySelectorAll("[data-turn-worked]")).toHaveLength(1);
		expect(document.querySelectorAll("[data-turn-live-row]")).toHaveLength(1);
		expect(screen.getAllByText("Steered")).toHaveLength(1);
		const turns = [...document.querySelectorAll("[data-chat-turn]")];
		expect(within(turns[1] as HTMLElement).getByText("Focus on the renderer.")).toBeVisible();
		expect(within(turns[1] as HTMLElement).getByText("Skip the mobile package.")).toBeVisible();
		expect(within(turns[1] as HTMLElement).getByText("Keep tests minimal.")).toBeVisible();
	});

	it("keeps steers sent before any agent work in the opening turn without a stale Worked for row", () => {
		const turnId = "turn-early-steers";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "Fix the login flow.",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-1", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Check signup too.",
							detail: { event: "steer" as const, text: "Check signup too.", origin: "human" },
							createdAt: at(3),
						},
						{
							kind: "activity" as const, id: "steer-2", turnId, sequence: 3, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Ignore legacy routes.",
							detail: { event: "steer" as const, text: "Ignore legacy routes.", origin: "human" },
							createdAt: at(5),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		expect(document.querySelectorAll("[data-chat-turn]")).toHaveLength(1);
		expect(document.querySelectorAll("[data-turn-worked]")).toHaveLength(0);
		expect(document.querySelectorAll("[data-turn-live-row]")).toHaveLength(1);
		expect(screen.getAllByText("Steered")).toHaveLength(1);
		const promptRow = document.querySelector<HTMLElement>('[data-chat-focus-id="u-1"]')!;
		expect(promptRow.querySelector("[data-bubble-actions]")).not.toBeNull();
		const firstSteerRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-1"]')!;
		expect(firstSteerRow).toHaveClass("-mt-1.5");
		const secondSteerRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-2"]')!;
		expect(secondSteerRow).toHaveClass("-mt-1.5");
	});

	it("clubs consecutive human messages sent across turns before any response arrives", () => {
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: "turn-1", state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId: "turn-1", sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "hello",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "message" as const, id: "u-2", turnId: "local:m2", sequence: 2, revision: 0,
							role: "user" as const, origin: "human" as const, text: "what up",
							streaming: false, delivery: "sending" as const, createdAt: at(2),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		const firstRow = document.querySelector<HTMLElement>('[data-chat-focus-id="u-1"]')!;
		expect(firstRow.querySelector("[data-bubble-actions]")).not.toBeNull();

		const secondRow = document.querySelector<HTMLElement>('[data-chat-focus-id="u-2"]')!;
		const secondTurn = secondRow.closest<HTMLElement>("[data-chat-turn]")!;
		expect(secondTurn).toHaveStyle({ paddingTop: "4px" });
		expect(secondRow).not.toHaveClass("-mt-1.5");
		expect(secondRow.querySelector("[data-bubble-actions]")).not.toBeNull();
	});

	it("does not club an opening human message with a steer from a different author", () => {
		const turnId = "turn-different-author-steer";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, authorName: "Alice", text: "hello",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-1", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "what up",
							detail: { event: "steer" as const, text: "what up", origin: "human" },
							createdAt: at(2),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		const promptRow = document.querySelector<HTMLElement>('[data-chat-focus-id="u-1"]')!;
		expect(promptRow.querySelector("[data-bubble-actions]")).toBeNull();
		const steerRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-1"]')!;
		expect(steerRow).not.toHaveClass("-mt-1.5");
	});

	it("unclubs a human message and its following steer while the human message is being edited", async () => {
		const user = userEvent.setup();
		const turnId = "turn-edit-clubbed";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				onEditMessage={vi.fn(async () => undefined)}
				snapshot={{
					...chatFixture,
					controller: { state: "ready" },
					hasMoreBefore: false,
					turns: [{ id: turnId, state: "completed" as const, providerTurnId: "provider-1", requestedAt: at(0), startedAt: at(0), completedAt: at(10) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "hello",
							streaming: false, editAvailable: true, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-1", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "what up",
							detail: { event: "steer" as const, text: "what up", origin: "human" },
							createdAt: at(2),
						},
						{
							kind: "message" as const, id: "a-1", turnId, sequence: 3, revision: 0,
							role: "assistant" as const, origin: "provider" as const, text: "Hi!",
							streaming: false, createdAt: at(8),
						},
					],
				}}
			/>,
		);

		const steerRow = () => document.querySelector<HTMLElement>('[data-chat-focus-id="steer-1"]')!;
		expect(steerRow()).toHaveClass("-mt-1.5");

		await user.click(screen.getByRole("button", { name: "Edit user message" }));
		expect(screen.getByRole("textbox", { name: "Edit message" })).toBeVisible();
		expect(steerRow()).not.toHaveClass("-mt-1.5");
	});

	it("clubs a pending steer with an opening human message without merging a delivered steer under a pending footer", () => {
		const turnId = "turn-pending-steer";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		const view = render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "hello",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-pending", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "wait a second",
							detail: { event: "steer" as const, text: "wait a second", origin: "human", pending: true, queuedTurnId: "q-1" },
							createdAt: at(2),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		const pendingRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-pending"]')!;
		expect(pendingRow).toHaveClass("-mt-1.5");

		view.rerender(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "hello",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-delivered", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "first steer",
							detail: { event: "steer" as const, text: "first steer", origin: "human" },
							createdAt: at(2),
						},
						{
							kind: "activity" as const, id: "steer-pending", turnId, sequence: 3, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "second pending",
							detail: { event: "steer" as const, text: "second pending", origin: "human", pending: true, queuedTurnId: "q-2" },
							createdAt: at(4),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		const deliveredRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-delivered"]')!;
		expect(within(deliveredRow).getByText("Steered")).toBeVisible();
		const nextPendingRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-pending"]')!;
		expect(nextPendingRow).not.toHaveClass("-mt-1.5");
	});

	it("does not flatten corners across a lower steer with lead media attachments", () => {
		const turnId = "turn-steer-lead-media";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "hello",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "steer-media", turnId, sequence: 2, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "inspect this",
							detail: {
								event: "steer" as const,
								text: "inspect this\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-steer123.png",
								origin: "human",
							},
							createdAt: at(2),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		const promptRow = document.querySelector<HTMLElement>('[data-chat-focus-id="u-1"]')!;
		expect(promptRow.querySelector("[data-bubble-actions]")).toBeNull();
		const steerRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-media"]')!;
		expect(steerRow).not.toHaveClass("-mt-1.5");
	});

	it("does not apply plain-chat clubbing classes in bubble chat", () => {
		const turnId = "turn-bubble-chat";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace
					snapshot={{
						...chatFixture,
						turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
						items: [
							{
								kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
								role: "user" as const, origin: "human" as const, text: "hello",
								streaming: false, createdAt: at(0),
							},
							{
								kind: "activity" as const, id: "steer-1", turnId, sequence: 2, revision: 0,
								activityKind: "system" as const, status: "completed" as const,
								summary: "what up",
								detail: { event: "steer" as const, text: "what up", origin: "human" },
								createdAt: at(2),
							},
						],
					}}
					onSteer={vi.fn()}
				/>
			</BubbleReplies.Provider>,
		);

		const steerRow = document.querySelector<HTMLElement>('[data-chat-focus-id="steer-1"]')!;
		expect(steerRow).not.toHaveClass("-mt-1.5");
	});

	it("clubs consecutive steers across an empty assistant placeholder while a turn is running", () => {
		const turnId = "turn-steer-empty-placeholder";
		const at = (seconds: number) => new Date(Date.parse("2026-12-25T13:00:00Z") + seconds * 1_000).toISOString();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: [{ id: turnId, state: "running" as const, requestedAt: at(0), startedAt: at(0) }],
					items: [
						{
							kind: "message" as const, id: "u-1", turnId, sequence: 1, revision: 0,
							role: "user" as const, origin: "human" as const, text: "Investigate the failure.",
							streaming: false, createdAt: at(0),
						},
						{
							kind: "activity" as const, id: "c-1", turnId, sequence: 2, revision: 0,
							activityKind: "command" as const, status: "completed" as const,
							summary: "Ran checks", detail: { command: "git status" }, createdAt: at(4),
						},
						{
							kind: "activity" as const, id: "steer-1", turnId, sequence: 3, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Focus on the renderer.",
							detail: { event: "steer" as const, text: "Focus on the renderer.", origin: "human" },
							createdAt: at(10),
						},
						{
							kind: "message" as const, id: "a-empty", turnId, sequence: 4, revision: 0,
							role: "assistant" as const, origin: "provider" as const, text: "   ",
							streaming: true, createdAt: at(11),
						},
						{
							kind: "activity" as const, id: "steer-2", turnId, sequence: 5, revision: 0,
							activityKind: "system" as const, status: "completed" as const,
							summary: "Skip the mobile package.",
							detail: { event: "steer" as const, text: "Skip the mobile package.", origin: "human" },
							createdAt: at(12),
						},
					],
				}}
				onSteer={vi.fn()}
			/>,
		);

		expect(document.querySelectorAll("[data-chat-turn]")).toHaveLength(2);
		expect(document.querySelectorAll("[data-turn-worked]")).toHaveLength(1);
		expect(document.querySelectorAll("[data-turn-live-row]")).toHaveLength(1);
		expect(screen.getAllByText("Steered")).toHaveLength(1);
	});

	it("shows the queued dock while messages are still queued between turns", () => {
		const snapshot = {
			...withQueuedMessages(),
			turns: withQueuedMessages().turns.map((turn) =>
				turn.state === "running" ? { ...turn, state: "completed" as const } : turn,
			),
		};
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} />);
		expect(screen.getByTestId("queued-message-dock")).toBeInTheDocument();
		expect(within(screen.getByTestId("queued-message-dock")).getByText("first queued")).toBeVisible();
	});

	it("keeps queued messages docked after the conversation branches", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...withQueuedMessages(), branchedFromEarlierMessage: true }}
				onSteer={vi.fn()}
			/>,
		);

		const dock = screen.getByTestId("queued-message-dock");
		expect(within(dock).getByText("first queued")).toBeVisible();
		expect(within(dock).getByText("second queued")).toBeVisible();
	});

	it("shows the same steer action on every queued row", () => {
		render(
			<ChatWorkspace
				snapshot={withQueuedMessages()}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={vi.fn()}
			/>,
		);

		const dock = screen.getByTestId("queued-message-dock");
		expect(within(dock).queryByText("Queue")).not.toBeInTheDocument();
		expect(
			within(screen.getByTestId("queued-message-queued-1")).getByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		).toBeInTheDocument();
		expect(
			within(screen.getByTestId("queued-message-queued-2")).getByRole("button", {
				name: "Steer this queued message into the running turn",
			}),
		).not.toHaveClass("opacity-0");
	});

	// A failed turn holds the queue with nothing running, so the next message is
	// sent now rather than steered, and there is no turn for Stop to stop.
	it("offers Send now on the next queued message when nothing is running", async () => {
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		const snapshot = {
			...withQueuedMessages(),
			controller: { state: "ready" as const },
			turns: withQueuedMessages().turns.map((turn) =>
				turn.state === "running" ? { ...turn, state: "failed" as const } : turn,
			),
		};
		render(
			<ChatWorkspace
				snapshot={snapshot}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={onPromoteQueuedTurn}
				onInterrupt={vi.fn()}
			/>,
		);

		const sendNow = within(screen.getByTestId("queued-message-queued-1")).getByRole("button", {
			name: "Send this queued message now",
		});
		expect(
			within(screen.getByTestId("queued-message-queued-2")).queryByRole("button", {
				name: "Send this queued message now",
			}),
		).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Steer this queued message into the running turn" }),
		).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Stop turn" })).not.toBeInTheDocument();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAccessibleDescription(
			"Send a message to resume the queue",
		);

		await userEvent.click(sendNow);
		expect(onPromoteQueuedTurn).toHaveBeenCalledWith("queued-1");
		// An agent switch can still be running, so the message stays until its turn starts.
		await act(async () => {});
		expect(within(screen.getByTestId("queued-message-dock")).getByText("first queued")).toBeVisible();
	});

	it.each([
		["failed", "Send a message to resume the queue"],
		["interrupted", "Send a message to resume the queue"],
		["completed", "Next message you send will be queued"],
	] as const)("words the composer for a queued message after a turn that %s", (state, hint) => {
		const queued = withQueuedMessages();
		const snapshot = {
			...queued,
			controller: { state: "ready" as const },
			turns: queued.turns.map((turn) => (turn.state === "running" ? { ...turn, state } : turn)),
		};
		render(<ChatWorkspace snapshot={snapshot} onPromoteQueuedTurn={vi.fn()} />);
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAccessibleDescription(hint);
	});

	// Starting the queue is an ordinary send, so it does not need an agent that can
	// steer. Joining a running turn still does.
	it.each([
		["does not support steering", { capabilities: [] as string[] }, {}],
		["refused a steer for good", {}, { steerUnsupported: true }],
	])("offers Send now only while idle when the agent %s", (_reason, snapshotPatch, props) => {
		const running = { ...withQueuedMessages(), ...snapshotPatch };
		const { rerender } = render(<ChatWorkspace snapshot={running} onPromoteQueuedTurn={vi.fn()} {...props} />);
		const queuedAction = (name: string) => screen.queryByRole("button", { name });
		expect(queuedAction("Steer this queued message into the running turn")).not.toBeInTheDocument();
		expect(queuedAction("Send this queued message now")).not.toBeInTheDocument();

		const idle = {
			...running,
			controller: { state: "ready" as const },
			turns: running.turns.map((turn) => (turn.state === "running" ? { ...turn, state: "failed" as const } : turn)),
		};
		rerender(<ChatWorkspace snapshot={idle} onPromoteQueuedTurn={vi.fn()} {...props} />);
		expect(queuedAction("Steer this queued message into the running turn")).not.toBeInTheDocument();
		expect(queuedAction("Send this queued message now")).toBeInTheDocument();
	});

	// Starting the queue sends its earliest turn. When that is an automation item the
	// dock does not show, Send now on the first docked message would send the wrong one.
	it("offers no Send now when the next turn to send is not in the dock", () => {
		const queued = withQueuedMessages();
		const snapshot = {
			...queued,
			controller: { state: "ready" as const },
			turns: [
				...queued.turns
					.filter((turn) => turn.state !== "queued")
					.map((turn) => (turn.state === "running" ? { ...turn, state: "failed" as const } : turn)),
				{ id: "queued-ci", state: "queued" as const, requestedAt: "2026-08-11T10:00:30Z" },
				...queued.turns.filter((turn) => turn.state === "queued"),
			],
			items: [
				...queued.items,
				{
					kind: "message" as const,
					id: "queued-message-ci",
					turnId: "queued-ci",
					sequence: 99,
					revision: 0,
					role: "user" as const,
					origin: "automation" as const,
					text: "ci failed",
					streaming: false,
					createdAt: "2026-08-11T10:00:30Z",
				},
			],
		};
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} onPromoteQueuedTurn={vi.fn()} />);

		expect(within(screen.getByTestId("queued-message-dock")).getByText("first queued")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Send this queued message now" })).not.toBeInTheDocument();
	});

	// While one Send now is on its way, the row under it would be offered the same
	// button for a message that is no longer next.
	it("offers no Send now while a queued message is being sent", () => {
		const snapshot = {
			...withQueuedMessages(),
			controller: { state: "ready" as const },
			turns: withQueuedMessages().turns.map((turn) =>
				turn.state === "running" ? { ...turn, state: "failed" as const } : turn,
			),
		};
		render(
			<ChatWorkspace
				snapshot={snapshot}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={vi.fn()}
				promoteQueuedTurnPendingTurnId="queued-1"
			/>,
		);

		expect(screen.queryByRole("button", { name: "Send this queued message now" })).not.toBeInTheDocument();
	});

	// The agent can still own a turn the snapshot does not show running. Stop acts
	// on that turn, and the queue goes when it ends.
	it("keeps Stop and offers no Send now while the agent is busy", () => {
		const snapshot = {
			...withQueuedMessages(),
			turns: withQueuedMessages().turns.map((turn) =>
				turn.state === "running" ? { ...turn, state: "failed" as const } : turn,
			),
		};
		render(
			<ChatWorkspace
				snapshot={snapshot}
				onSteer={vi.fn()}
				onPromoteQueuedTurn={vi.fn()}
				onInterrupt={vi.fn()}
			/>,
		);

		expect(screen.queryByRole("button", { name: "Send this queued message now" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Stop turn" })).toBeInTheDocument();
	});

	it("does not show delivery indicators in the composer for a running turn without a pending approval", () => {
		const snapshot = {
			...chatFixture,
			items: chatFixture.items.filter(
				(item) =>
					!(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"),
			),
		};
		render(<ChatWorkspace snapshot={snapshot} onSteer={vi.fn()} />);
		expect(screen.queryByText("Queue")).not.toBeInTheDocument();
		expect(screen.queryByText("Steer")).not.toBeInTheDocument();
	});

	it("does not show delivery indicator on a settled conversation", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixture, turns: chatFixture.turns.map((t) => ({ ...t, state: "completed" as const })) }}
				onSteer={vi.fn()}
			/>,
		);
		expect(screen.queryByText("Steer")).not.toBeInTheDocument();
		expect(screen.queryByTestId("queued-message-dock")).not.toBeInTheDocument();
	});

	// A queued turn has not reached the provider, so there is nothing to steer.
	it("does not offer steering into a turn that is only queued", () => {
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					turns: chatFixture.turns.map((t) =>
						t.state === "running" ? { ...t, state: "queued" as const } : t,
					),
				}}
				onSteer={vi.fn()}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Steer this turn" })).not.toBeInTheDocument();
	});

	it("renders a landed steer as the user's own words", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(screen.getByText(/Steered/)).toBeInTheDocument();
	});

	it("draws queued turns a steer carried at that steer, not after the running turn", () => {
		const at = (second: number) => `2026-08-11T10:00:${String(second).padStart(2, "0")}Z`;
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 14,
					// The carried turn is not among the snapshot's turns, as the daemon sends it.
					turns: [{ id: "run", state: "running", providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0) }],
					items: [
						{ kind: "message", id: "prompt", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human", text: "Fix the review comments", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "review", turnId: "carried", sequence: 11, revision: 0, role: "user", origin: "automation", text: "Rename the pairing helper.", streaming: false, createdAt: at(1) },
						{ kind: "activity", id: "work", turnId: "run", sequence: 12, revision: 0, activityKind: "command", status: "completed", summary: "go test ./...", detail: { command: "go test ./...", output: "ok" }, createdAt: at(2) },
						{ kind: "activity", id: "steer-1", turnId: "run", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "Write the explainer", detail: { event: "steer", origin: "human", text: "Write the explainer", clientMessageId: "steer-1" }, createdAt: at(3) },
						{ kind: "message", id: "answer", turnId: "run", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "Writing the explainer first.", streaming: false, createdAt: at(4) },
					],
					batchedDeliveries: [{ turnId: "carried", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
				}}
			/>,
		);
		const carried = screen.getByText("Automation update");
		const answer = screen.getByText("Writing the explainer first.");
		expect(carried.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("draws a steer after a subagent turn that finished before it, not above it", () => {
		const at = (minute: number) => `2026-08-11T10:${String(minute).padStart(2, "0")}:00Z`;
		render(
			<ChatWorkspace
				openingStartedAt={at(0)}
				snapshot={{
					...chatFixture,
					latestSequence: 15,
					turns: [
						{ id: "run", state: "running", providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0) },
						{ id: "child", state: "completed", providerTurnId: "provider-child", requestedAt: at(1), startedAt: at(1), completedAt: at(21) },
					],
					items: [
						{ kind: "message", id: "prompt", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human", text: "Clean up the copied code", streaming: false, createdAt: at(0) },
						{ kind: "activity", id: "work", turnId: "run", sequence: 11, revision: 0, activityKind: "command", status: "completed", summary: "go test ./...", detail: { command: "go test ./...", output: "ok" }, createdAt: at(1) },
						{ kind: "message", id: "child-report", turnId: "child", sequence: 12, revision: 0, role: "assistant", origin: "provider", text: "Four packages passed.", streaming: false, createdAt: at(21) },
						{ kind: "activity", id: "steer-1", turnId: "run", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "what are you stuck on?", detail: { event: "steer", origin: "human", text: "what are you stuck on?", clientMessageId: "steer-1" }, createdAt: at(22) },
						{ kind: "message", id: "answer", turnId: "run", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "Rebasing onto main.", streaming: false, createdAt: at(23) },
					],
				}}
			/>,
		);
		const report = screen.getByText("Four packages passed.");
		const steer = screen.getByText("what are you stuck on?");
		expect(report.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const answer = screen.getByText("Rebasing onto main.");
		expect(steer.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const live = document.querySelectorAll("[data-turn-live-row]");
		expect(live).toHaveLength(1);
		expect(answer.compareDocumentPosition(live[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	describe("turns that run beside the active one", () => {
		const at = (minute: number) => `2026-08-11T10:${String(minute).padStart(2, "0")}:00Z`;
		const said = (id: string, turnId: string, sequence: number, text: string, role: "user" | "assistant" = "assistant") =>
			({ kind: "message" as const, id, turnId, sequence, revision: 0, role, origin: role === "user" ? "human" as const : "provider" as const, text, streaming: false, createdAt: at(sequence) });
		const run = { id: "run", state: "running" as const, providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0) };
		const child = (id: string, start: number, end: number) =>
			({ id, state: "completed" as const, providerTurnId: `provider-${id}`, requestedAt: at(start), startedAt: at(start), completedAt: at(end) });
		const opening = [said("prompt", "run", 1, "Check both platforms", "user"), said("plan", "run", 2, "Starting two checks.")];
		const parallel = [said("a1", "a", 4, "Linux started."), said("b1", "b", 5, "Mac started."), said("a2", "a", 6, "Linux passed."), said("b2", "b", 7, "Mac passed.")];
		const snapshot = (turns: (typeof run | ReturnType<typeof child>)[], items: ReturnType<typeof said>[]) =>
			({ ...chatFixture, turns, items, latestSequence: items.at(-1)!.sequence });
		const expectOrder = (rows: Element[]) => rows.slice(1).forEach((row, index) =>
			expect(rows[index]!.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy());

		it("keeps a waiting turn's live row below them, in the part its next row joins", () => {
			const turns = [run, child("a", 3, 6), child("b", 3, 7)];
			const view = render(<ChatWorkspace snapshot={snapshot(turns, [...opening, ...parallel])} />);
			const live = () => [...document.querySelectorAll("[data-turn-live-row]")];
			const part = () => live()[0]!.closest("[data-chat-turn]")!.getAttribute("data-chat-turn");
			expect(live()).toHaveLength(1);
			expectOrder([screen.getByText("Check both platforms"), screen.getByText("Starting two checks."), screen.getByText("Mac passed."), live()[0]!]);

			const waiting = part();
			view.rerender(<ChatWorkspace snapshot={snapshot(turns, [...opening, ...parallel, said("next", "run", 8, "Both passed.")])} />);
			expectOrder([screen.getByText("Mac passed."), screen.getByText("Both passed."), live()[0]!]);
			expect(part()).toBe(waiting);
		});

		it("draws one working row while a turn beside the active one is still running", () => {
			const turns = [run, { ...run, id: "a", providerTurnId: "provider-a", requestedAt: at(3), startedAt: at(3) }];
			const fetching = { kind: "activity" as const, id: "fetch", turnId: "a", sequence: 4, revision: 0, activityKind: "command" as const, status: "running" as const, summary: "curl x", detail: { command: "curl x" }, createdAt: at(4) };
			const labels = () => [...document.querySelectorAll("[data-testid='live-working-label']")].map((label) => label.textContent);
			const view = render(<ChatWorkspace snapshot={{ ...chatFixture, turns, items: [...opening, fetching], latestSequence: 4 }} />);
			expect(labels()).toEqual([expect.stringContaining("Fetching URL")]);

			view.rerender(<ChatWorkspace snapshot={{ ...chatFixture, turns, items: [...opening, fetching, said("next", "run", 5, "Still checking.")], latestSequence: 5 }} />);
			expect(labels()).toHaveLength(1);
			expect(document.body).toHaveTextContent("Fetching URL");
		});

		it("leaves turns that run beside each other whole, and draws the answer last once settled", () => {
			const settled = { ...child("run", 0, 9), id: "run" };
			render(<ChatWorkspace snapshot={snapshot([settled, child("a", 3, 6), child("b", 4, 7)], [...opening, ...parallel, said("answer", "run", 8, "Both passed.")])} />);
			expect(document.querySelectorAll("[data-chat-turn]")).toHaveLength(4);
			expectOrder(["Starting two checks.", "Linux passed.", "Mac passed.", "Both passed."].map((text) => screen.getByText(text)));
		});
	});

	it("draws a queued turn that ran after a steered turn below that turn's steer and answer", () => {
		const at = (minute: number) => `2026-08-11T10:${String(minute).padStart(2, "0")}:00Z`;
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 15,
					// B was queued while A ran; C was queued after it and steered into A. B ran once A finished.
					turns: [
						{ id: "a", state: "completed", providerTurnId: "provider-a", requestedAt: at(0), startedAt: at(0), completedAt: at(5) },
						{ id: "b", state: "running", providerTurnId: "provider-b", requestedAt: at(1), startedAt: at(5) },
					],
					items: [
						{ kind: "message", id: "a-prompt", turnId: "a", sequence: 10, revision: 0, role: "user", origin: "human", text: "Fix the flaky test", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "b-prompt", turnId: "b", sequence: 11, revision: 0, role: "user", origin: "human", text: "Then update the changelog", streaming: false, createdAt: at(1) },
						{ kind: "activity", id: "steer-c", turnId: "a", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "use the unit tests only", detail: { event: "steer", origin: "human", text: "use the unit tests only", clientMessageId: "c" }, createdAt: at(3) },
						{ kind: "message", id: "a-answer", turnId: "a", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "Fixed with unit tests only.", streaming: false, createdAt: at(4) },
						{ kind: "message", id: "b-reply", turnId: "b", sequence: 15, revision: 0, role: "assistant", origin: "provider", text: "Updating the changelog.", streaming: false, createdAt: at(7) },
					],
				}}
			/>,
		);
		const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
		const answer = screen.getByText("Fixed with unit tests only.");
		const prompt = screen.getByText("Then update the changelog");
		expect(follows(screen.getByText("use the unit tests only"), answer)).toBe(true);
		expect(follows(answer, prompt)).toBe(true);
		expect(follows(prompt, screen.getByText("Updating the changelog."))).toBe(true);
		expect(follows(answer, document.querySelector("[data-turn-live-row]")!)).toBe(true);
	});

	it("draws queued turns in the order they ran after the queue was reordered", () => {
		const at = (minute: number) => `2026-08-11T10:${String(minute).padStart(2, "0")}:00Z`;
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 14,
					turns: [
						{ id: "a", state: "completed", providerTurnId: "provider-a", requestedAt: at(0), startedAt: at(0), completedAt: at(3) },
						{ id: "c", state: "completed", providerTurnId: "provider-c", requestedAt: at(1), startedAt: at(3), completedAt: at(5) },
						{ id: "b", state: "completed", providerTurnId: "provider-b", requestedAt: at(2), startedAt: at(5), completedAt: at(7) },
					],
					items: [
						{ kind: "message", id: "a-prompt", turnId: "a", sequence: 9, revision: 0, role: "user", origin: "human", text: "Fix the flaky test", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "b-prompt", turnId: "b", sequence: 10, revision: 0, role: "user", origin: "human", text: "Then update the changelog", streaming: false, createdAt: at(1) },
						{ kind: "message", id: "c-prompt", turnId: "c", sequence: 11, revision: 0, role: "user", origin: "human", text: "First bump the version", streaming: false, createdAt: at(2) },
						{ kind: "message", id: "a-answer", turnId: "a", sequence: 12, revision: 0, role: "assistant", origin: "provider", text: "Fixed the test.", streaming: false, createdAt: at(3) },
						{ kind: "message", id: "c-answer", turnId: "c", sequence: 13, revision: 0, role: "assistant", origin: "provider", text: "Bumped the version.", streaming: false, createdAt: at(5) },
						{ kind: "message", id: "b-answer", turnId: "b", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "Updated the changelog.", streaming: false, createdAt: at(7) },
					],
				}}
			/>,
		);
		const order = ["Fix the flaky test", "Fixed the test.", "First bump the version", "Bumped the version.", "Then update the changelog", "Updated the changelog."]
			.map((text) => screen.getByText(text));
		for (const [index, row] of order.slice(1).entries()) {
			expect(order[index]!.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		}
	});

	it("keeps a steered turn's first part where the turn began when its prompt is above the loaded history", () => {
		const at = (minute: number) => `2026-08-11T10:${String(minute).padStart(2, "0")}:00Z`;
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 13,
					oldestSequence: 10,
					hasMoreBefore: true,
					turns: [
						{ id: "x", state: "running", providerTurnId: "provider-x", requestedAt: at(0), startedAt: at(0), anchorSequence: 9.1 },
						{ id: "y", state: "completed", providerTurnId: "provider-y", requestedAt: at(1), startedAt: at(1), completedAt: at(5), anchorSequence: 9.5 },
					],
					items: [
						{ kind: "message", id: "x-before", turnId: "x", sequence: 10, revision: 0, role: "assistant", origin: "provider", text: "X before the steer.", streaming: false, createdAt: at(2) },
						{ kind: "message", id: "y-report", turnId: "y", sequence: 11, revision: 0, role: "assistant", origin: "provider", text: "Y report.", streaming: false, createdAt: at(5) },
						{ kind: "activity", id: "steer-1", turnId: "x", sequence: 12, revision: 0, activityKind: "system", status: "completed", summary: "keep going", detail: { event: "steer", origin: "human", text: "keep going", clientMessageId: "steer-1" }, createdAt: at(6) },
						{ kind: "message", id: "x-after", turnId: "x", sequence: 13, revision: 0, role: "assistant", origin: "provider", text: "X after the steer.", streaming: false, createdAt: at(7) },
					],
				}}
			/>,
		);
		const before = screen.getByText("X before the steer.");
		const report = screen.getByText("Y report.");
		expect(before.compareDocumentPosition(report) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(report.compareDocumentPosition(screen.getByText("keep going")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("draws a message drained behind an earlier queued report before the reply to it", () => {
		const at = (second: number) => `2026-08-11T10:00:${String(second).padStart(2, "0")}Z`;
		render(
			<ChatWorkspace
				sessionRole="orchestrator"
				snapshot={{
					...chatFixture,
					latestSequence: 13,
					turns: [{ id: "leader", state: "running", providerTurnId: "provider-leader", requestedAt: at(0), startedAt: at(2) }],
					items: [
						{ kind: "message", id: "report", turnId: "leader", sequence: 10, revision: 0, role: "user", origin: "automation", text: "Reports since your previous turn:\n\n- worker-1 (Fix login) [ready]: PR is green", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "human", turnId: "follower", sequence: 11, revision: 0, role: "user", origin: "human", text: "also check this bug", streaming: false, createdAt: at(1) },
						{ kind: "message", id: "answer", turnId: "leader", sequence: 12, revision: 0, role: "assistant", origin: "provider", text: "Looking at the bug now.", streaming: false, createdAt: at(3) },
						{ kind: "message", id: "later", turnId: "leader", sequence: 13, revision: 0, role: "assistant", origin: "provider", text: "Found it.", streaming: false, createdAt: at(4) },
					],
					batchedDeliveries: [{ turnId: "follower", deliveredWithTurnId: "leader" }],
				}}
			/>,
		);
		const human = screen.getByText("also check this bug");
		expect(human.compareDocumentPosition(screen.getByText("Looking at the bug now.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(human.compareDocumentPosition(screen.getByText("Found it.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("draws carried turns in the order the steer sent them, not the order they were queued", () => {
		const at = (second: number) => `2026-08-11T10:00:${String(second).padStart(2, "0")}Z`;
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 14,
					turns: [{ id: "run", state: "running", providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0) }],
					items: [
						{ kind: "message", id: "prompt", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human", text: "Fix the review comments", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "queued-first", turnId: "a", sequence: 11, revision: 0, role: "user", origin: "human", text: "Queued first, sent second.", streaming: false, createdAt: at(1) },
						{ kind: "message", id: "queued-second", turnId: "b", sequence: 12, revision: 0, role: "user", origin: "human", text: "Queued second, sent first.", streaming: false, createdAt: at(2) },
						{ kind: "activity", id: "steer-1", turnId: "run", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "Steer", detail: { event: "steer", origin: "human", text: "Steer", clientMessageId: "steer-1", providerInputSourceTurnIds: ["b", "a"] }, createdAt: at(3) },
						{ kind: "message", id: "answer", turnId: "run", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "On it.", streaming: false, createdAt: at(4) },
					],
					batchedDeliveries: [
						{ turnId: "a", deliveredWithTurnId: "run", steerActivityId: "steer-1" },
						{ turnId: "b", deliveredWithTurnId: "run", steerActivityId: "steer-1" },
					],
				}}
			/>,
		);
		const sentFirst = screen.getByText("Queued second, sent first.");
		const sentSecond = screen.getByText("Queued first, sent second.");
		expect(sentFirst.compareDocumentPosition(sentSecond) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps a carried message's own turn for editing after the carrying turn completes", async () => {
		const user = userEvent.setup();
		const at = (second: number) => `2026-08-11T10:00:${String(second).padStart(2, "0")}Z`;
		const onEditMessage = vi.fn(async () => undefined);
		render(
			<ChatWorkspace
				onEditMessage={onEditMessage}
				snapshot={{
					...chatFixture,
					controller: { state: "ready" },
					hasMoreBefore: false,
					latestSequence: 14,
					turns: [{ id: "run", state: "completed", providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0), completedAt: at(5) }],
					items: [
						{ kind: "message", id: "prompt", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human", text: "Fix the review comments", streaming: false, editAvailable: true, createdAt: at(0) },
						{ kind: "message", id: "queued", turnId: "carried", sequence: 11, revision: 0, role: "user", origin: "human", text: "Also bump the version", streaming: false, editAvailable: true, createdAt: at(1) },
						{ kind: "activity", id: "steer-1", turnId: "run", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "Write the explainer", detail: { event: "steer", origin: "human", text: "Write the explainer", clientMessageId: "steer-1" }, createdAt: at(3) },
						{ kind: "message", id: "answer", turnId: "run", sequence: 14, revision: 0, role: "assistant", origin: "provider", text: "Done.", streaming: false, createdAt: at(4) },
					],
					batchedDeliveries: [{ turnId: "carried", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
				}}
			/>,
		);
		const edits = screen.getAllByRole("button", { name: "Edit user message" });
		expect(edits).toHaveLength(1);
		await user.click(edits[0]!);
		expect(screen.getAllByRole("textbox", { name: "Edit message" })).toHaveLength(1);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveValue("Fix the review comments");
		expect(screen.getByText("Also bump the version")).toBeVisible();
	});

	it("keeps a carried row above a steer sent right after the steer that carried it", async () => {
		const at = (second: number) => `2026-08-11T10:00:${String(second).padStart(2, "0")}Z`;
		render(
			<ChatWorkspace
				onSteer={vi.fn(() => new Promise<void>(() => {}))}
				snapshot={{
					...chatFixture,
					latestSequence: 13,
					turns: [{ id: "run", state: "running", providerTurnId: "provider-run", requestedAt: at(0), startedAt: at(0) }],
					items: [
						{ kind: "message", id: "prompt", turnId: "run", sequence: 10, revision: 0, role: "user", origin: "human", text: "Fix the review comments", streaming: false, createdAt: at(0) },
						{ kind: "message", id: "review", turnId: "carried", sequence: 11, revision: 0, role: "user", origin: "automation", text: "Rename the pairing helper.", streaming: false, createdAt: at(1) },
						{ kind: "activity", id: "steer-1", turnId: "run", sequence: 13, revision: 0, activityKind: "system", status: "completed", summary: "Write the explainer", detail: { event: "steer", origin: "human", text: "Write the explainer", clientMessageId: "steer-1" }, createdAt: at(3) },
					],
					batchedDeliveries: [{ turnId: "carried", deliveredWithTurnId: "run", steerActivityId: "steer-1" }],
				}}
			/>,
		);
		const field = screen.getByRole("combobox");
		await typeInLexicalEditor(field, "Then update the docs");
		act(() => {
			fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		});
		const echo = await screen.findByText("Then update the docs", { selector: ":not([contenteditable] *)" });
		expect(screen.getByText("Automation update").compareDocumentPosition(echo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps each steer's carried rows before the next row when many steers carry turns", () => {
		const at = "2026-08-11T10:00:00Z";
		const message = (id: string, turnId: string, sequence: number, text: string, role: "user" | "assistant" = "user") =>
			({ kind: "message", id, turnId, sequence, revision: 0, role, origin: role === "user" ? "human" : "provider", text, streaming: false, createdAt: at }) as const;
		const steer = (id: string, sequence: number) =>
			({ kind: "activity", id, turnId: "run", sequence, revision: 0, activityKind: "system", status: "completed", summary: id, detail: { event: "steer", origin: "human", text: id, clientMessageId: id }, createdAt: at }) as const;
		const early = Array.from({ length: 1000 }, (_, index) => message(`early-${index}`, `early-${index}`, 2 + index, `Early ${index}`));
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixture,
					latestSequence: 1006,
					turns: [{ id: "run", state: "running", providerTurnId: "provider-run", requestedAt: at, startedAt: at }],
					items: [
						message("prompt", "run", 1, "Fix the review comments"),
						...early,
						steer("steer-1", 1002),
						message("first-reply", "run", 1003, "First reply.", "assistant"),
						message("late", "late", 1004, "Carried by the second steer."),
						steer("steer-2", 1005),
						message("second-reply", "run", 1006, "Second reply.", "assistant"),
					],
					batchedDeliveries: [
						...early.map((item) => ({ turnId: item.turnId, deliveredWithTurnId: "run", steerActivityId: "steer-1" })),
						{ turnId: "late", deliveredWithTurnId: "run", steerActivityId: "steer-2" },
					],
				}}
			/>,
		);
		const late = screen.getByText("Carried by the second steer.");
		expect(late.compareDocumentPosition(screen.getByText("Second reply.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("Early 999").compareDocumentPosition(screen.getByText("First reply.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("renders a steered browser annotation batch as its annotation card", () => {
		const transport = [
			"<browser_annotations>",
			"Browser feedback",
			"Page: Download page",
			"URL: https://example.test/download",
			"Annotations: 1",
			"Task: Address the feedback below according to its wording.",
			"",
			"Annotation 1 (comment):",
			"Comment: Rename this file",
			"</browser_annotations>",
		].join("\n");
		const snapshot = {
			...chatFixture,
			items: chatFixture.items.map((item) =>
				item.kind === "activity" && item.id === "a-steer-1"
					? { ...item, summary: transport, detail: { ...item.detail, text: transport, origin: "automation" } }
					: item,
			),
		};
		render(<ChatWorkspace snapshot={snapshot} />);

		const card = screen.getByTestId("steered-browser-feedback");
		expect(within(card).getByText("Download page")).toBeVisible();
		expect(within(card).getByText("Rename this file")).toBeVisible();
		expect(within(card).getByText("Steered")).toBeVisible();
		expect(screen.queryByText(/<browser_annotations>/)).not.toBeInTheDocument();
		expect(screen.queryByText(/Address the feedback below/)).not.toBeInTheDocument();
	});

	it("renders a staged image reference on a landed steer in chat history", () => {
		const snapshot = {
			...chatFixture,
			items: chatFixture.items.map((item) =>
				item.kind === "activity" && item.id === "a-steer-1"
					? {
							...item,
							detail: {
								...item.detail,
								text: "inspect this\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-steer123.png",
								content: undefined,
							},
						}
					: item,
			),
		};
		render(<ChatWorkspace snapshot={snapshot} />);

		const image = screen.getByRole("img", { name: "Image 1" });
		expect(image).toBeInTheDocument();
		expect(image).toHaveAttribute(
			"src",
			expect.stringContaining(
				"/api/v1/sessions/ao-14/preview/files/.ao/attachments/attachment-steer123.png",
			),
		);
		expect(screen.getByText("inspect this")).toBeInTheDocument();
		expect(screen.queryByText(/Attached files \(read these files/)).not.toBeInTheDocument();
	});

	it("suppresses only native images matched by staged steer images", () => {
		const snapshot = {
			...chatFixture,
			items: chatFixture.items.map((item) =>
				item.kind === "activity" && item.id === "a-steer-1"
					? {
							...item,
							detail: {
								...item.detail,
								text: "inspect this\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-steer123.png",
								content: [
									{ type: "image", data: "Zmlyc3Q=", mimeType: "image/png" },
									{ type: "image", data: "c2Vjb25k", mimeType: "image/png" },
								],
							},
						}
					: item,
			),
		};
		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getAllByRole("img", { name: "Image 1" })).toHaveLength(1);
		expect(screen.getByRole("img", { name: "Steered attachment 1" })).toHaveAttribute(
			"src",
			"data:image/png;base64,c2Vjb25k",
		);
	});

	it("renders every promoted steer content block on the running turn", () => {
		const snapshot = {
			...chatFixture,
			items: chatFixture.items.map((item) =>
				item.kind === "activity" && item.id === "a-steer-1"
					? {
							...item,
							detail: {
								...item.detail,
								content: [
									{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
									{ type: "resource_link", name: "reference.md", uri: "file:///reference.md" },
									{ type: "resource", name: "notes.md", uri: "file:///notes.md", text: "details" },
								],
							},
						}
					: item,
			),
		};
		render(<ChatWorkspace snapshot={snapshot} />);
		const image = screen.getByRole("img", { name: "Steered attachment 1" });
		expect(image).toHaveAttribute("src", "data:image/png;base64,aGVsbG8=");
		const attachments = screen.getByRole("list", { name: "Steered attachments" });
		expect(within(attachments).getByTitle("file:///reference.md")).toHaveTextContent("reference.md");
		expect(within(attachments).getByTitle("file:///notes.md")).toHaveTextContent("notes.md");
	});
});
