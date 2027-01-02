import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CONTROLLED_TEXT_INSERTION_COMMAND, HISTORY_PUSH_TAG, type LexicalEditor, REDO_COMMAND, UNDO_COMMAND } from "lexical";
import { describe, expect, it, vi } from "vitest";
import { parkChatComposerDelivery, prepareChatComposerDelivery, readChatSessionDraft, writeChatComposerText } from "../../lib/chat-drafts";
import { clearLexicalEditor, placeLexicalCaret, typeInLexicalEditor } from "../../test/lexical";
import { TooltipProvider } from "../ui/tooltip";
import type { CloudSteerOutcomes, PreparedSend } from "../../lib/cloud-sent-messages";
import { ChatComposer } from "./ChatComposer";

function pendingSend() {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((accept, refuse) => {
		resolve = accept;
		reject = refuse;
	});
	const onSend = vi.fn().mockReturnValueOnce(promise).mockResolvedValue(undefined);
	return { onSend, resolve, reject };
}

function renderComposer(sessionId: string, onSend: Parameters<typeof ChatComposer>[0]["onSend"], attachments = false) {
	return render(
		<TooltipProvider>
			<ChatComposer
				draftSessionId={sessionId}
				onSend={onSend}
				nativeImages={attachments}
				onStageAttachments={attachments ? vi.fn().mockResolvedValue([".ao/attachments/original.png"]) : undefined}
			/>
		</TooltipProvider>,
	);
}

async function startSend(onSend: ReturnType<typeof pendingSend>["onSend"], text: string) {
	const field = screen.getByLabelText("Message the agent");
	await typeInLexicalEditor(field, text);
	fireEvent.keyDown(field, { key: "Enter" });
	await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
	await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
	return field;
}

describe("steers AO Cloud records", () => {
	const setup = (sessionId: string, more: Partial<Parameters<typeof ChatComposer>[0]> = {}) => {
		const onSteer = vi.fn().mockResolvedValue({ status: "accepted", pending: true });
		const ui = (outcomes: CloudSteerOutcomes, historyRead = false) => (
			<TooltipProvider>
				<ChatComposer draftSessionId={sessionId} onSend={vi.fn()} onSteer={onSteer} canSteer steerOutcomes={outcomes} steerHistoryRead={historyRead} {...more} />
			</TooltipProvider>
		);
		const view = render(ui(new Map()));
		const answer = (id: string, outcome: { state: "pending" | "steered" } | { state: "failed"; reason?: string }) => view.rerender(ui(new Map([[id, outcome]])));
		const steer = async (text: string) => {
			const field = screen.getByLabelText("Message the agent");
			await typeInLexicalEditor(field, text);
			fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
			await waitFor(() => expect(onSteer).toHaveBeenCalled());
			return onSteer.mock.calls.at(-1)![2] as string;
		};
		const reopen = (historyRead: boolean) => view.rerender(ui(new Map(), historyRead));
		return { answer, onSteer, reopen, steer, field: () => screen.getByLabelText("Message the agent") };
	};

	it("clears the box at once, takes the next steer, and keeps each until the agent answers it", async () => {
		const chat = setup("cloud-steer-taken");
		const first = await chat.steer("keep the names");
		await waitFor(() => expect(chat.field().textContent).toBe(""));
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-taken").steering).toEqual([expect.objectContaining({ clientMessageId: first })]));
		expect(chat.field()).toHaveAttribute("contenteditable", "true");
		await chat.steer("and the tests");
		await waitFor(() => expect(chat.onSteer).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-taken").steering).toHaveLength(2));
		chat.answer(first, { state: "steered" });
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-taken").steering).toHaveLength(1));
		expect(chat.field().textContent).toBe("");
	});

	it("puts a steer the agent refused back in the box with the reason", async () => {
		const chat = setup("cloud-steer-refused");
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-refused").steering).toHaveLength(1));
		chat.answer(id, { state: "failed", reason: "The turn ended." });
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"));
		expect(await screen.findByText("The turn ended.")).toBeInTheDocument();
		expect(readChatSessionDraft("cloud-steer-refused").composer.text).toBe("keep the names");
		expect(readChatSessionDraft("cloud-steer-refused").steering).toBeUndefined();
	});

	it("keeps a refused steer beside newer text, to retry or discard", async () => {
		const chat = setup("cloud-steer-refused-newer");
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-refused-newer").steering).toHaveLength(1));
		await typeInLexicalEditor(chat.field(), "newer words");
		await waitFor(() => expect(readChatSessionDraft("cloud-steer-refused-newer").composer.text).toBe("newer words"));
		chat.answer(id, { state: "failed" });
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("keep the names");
		expect(chat.field()).toHaveTextContent("newer words");
	});

	const fillUnsent = (sessionId: string) => {
		const other = { kind: "send" as const, optimistic: true, composerText: "other", attachments: [], requestText: "other", clientMessageId: "other-unsent" };
		expect(prepareChatComposerDelivery(sessionId, other).ok).toBe(true);
		expect(parkChatComposerDelivery(sessionId, "other-unsent").ok).toBe(true);
	};

	it("returns a refused steer's file with its text, and sends it with the next message", async () => {
		const sessionId = "cloud-steer-file";
		const onSteer = vi.fn().mockResolvedValue({ status: "accepted", pending: true });
		const onSend = vi.fn().mockResolvedValue(undefined);
		const stage = vi.fn().mockResolvedValue([".ao/attachments/notes.txt"]);
		const ui = (outcomes: CloudSteerOutcomes) => <TooltipProvider><ChatComposer draftSessionId={sessionId} onSend={onSend} onSteer={onSteer} onStageAttachments={stage} canSteer steerOutcomes={outcomes} /></TooltipProvider>;
		const view = render(ui(new Map()));
		const field = screen.getByLabelText("Message the agent");
		fireEvent.paste(field, { clipboardData: { files: [new File(["x"], "notes.txt", { type: "text/plain" })], items: [], getData: () => "", setData: () => undefined } });
		await screen.findByLabelText("Remove notes.txt");
		await typeInLexicalEditor(field, "look");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		expect(screen.queryByLabelText("Remove notes.txt")).not.toBeInTheDocument();
		view.rerender(ui(new Map([[onSteer.mock.calls[0]![2] as string, { state: "failed", reason: "The turn ended." }]])));
		expect(await screen.findByLabelText("Remove notes.txt")).toBeInTheDocument();
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]![0]).toContain(".ao/attachments/notes.txt");
	});

	it("returns a saved steer with no known outcome only once the history is read, without calling it refused", async () => {
		const sessionId = "cloud-steer-unknown";
		const chat = setup(sessionId);
		await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
		chat.reopen(false);
		await act(async () => {});
		expect(chat.field().textContent).toBe("");
		chat.reopen(true);
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"));
		expect(await screen.findByText(/It may already have been delivered/)).toBeInTheDocument();
		now.mockRestore();
	});

	it("returns a saved steer with no known outcome when its time is up, with nothing else changing", async () => {
		const sessionId = "cloud-steer-unknown-timer";
		const chat = setup(sessionId);
		await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		vi.useFakeTimers();
		try {
			chat.reopen(true);
			await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
			expect(chat.field().textContent).toBe("");
			await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
			expect(chat.field()).toHaveTextContent("keep the names");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["setItem", "getItem"] as const)("tries again to return a steer whose time is up when storage failed (%s), with nothing else changing", async (call) => {
		const sessionId = `cloud-steer-unknown-retry-${call}`;
		const chat = setup(sessionId);
		await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		vi.useFakeTimers();
		const full = vi.spyOn(localStorage, call);
		try {
			chat.reopen(true);
			await act(async () => { await vi.advanceTimersByTimeAsync(80_000); });
			full.mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
			await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
			expect(chat.field().textContent).toBe("");
			full.mockRestore();
			await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
			expect(chat.field()).toHaveTextContent("keep the names");
			expect(readChatSessionDraft(sessionId).steering).toBeUndefined();
		} finally {
			full.mockRestore();
			vi.useRealTimers();
		}
	});

	it.each(["free", "taken"])("keeps a refused steer out of a box whose files are still uploading (unsent strip %s)", async (strip) => {
		const sessionId = `cloud-steer-uploading-${strip}`;
		let finish: () => void = () => {};
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finish = () => resolve([".ao/attachments/newer.txt"]); }));
		const chat = setup(sessionId, { onStageAttachments: stage });
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		if (strip === "taken") fillUnsent(sessionId);
		fireEvent.paste(chat.field(), { clipboardData: { files: [new File(["x"], "newer.txt", { type: "text/plain" })], items: [], getData: () => "", setData: () => undefined } });
		await waitFor(() => expect(stage).toHaveBeenCalled());
		chat.answer(id, { state: "failed", reason: "The turn ended." });
		if (strip === "free") expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("keep the names");
		else expect(await screen.findByText(/An earlier steer that wasn’t delivered is saved/)).toBeInTheDocument();
		await act(async () => finish());
		const remove = await screen.findByLabelText("Remove newer.txt");
		expect(chat.field().textContent).toBe("");
		expect(readChatSessionDraft(sessionId).composer.attachments).toEqual([expect.objectContaining({ name: "newer.txt" })]);
		if (strip === "free") return;
		await userEvent.click(remove);
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"), { timeout: 3_000 });
	});

	it("keeps Undo for a message just discarded when a steer is refused while files upload", async () => {
		const sessionId = "cloud-steer-undo";
		fillUnsent(sessionId);
		const stage = vi.fn(() => new Promise<string[]>(() => {}));
		const chat = setup(sessionId, { onStageAttachments: stage });
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		await userEvent.click(screen.getByRole("button", { name: "Discard unsent message" }));
		fireEvent.paste(chat.field(), { clipboardData: { files: [new File(["x"], "newer.txt", { type: "text/plain" })], items: [], getData: () => "", setData: () => undefined } });
		await waitFor(() => expect(stage).toHaveBeenCalled());
		chat.answer(id, { state: "failed", reason: "The turn ended." });
		expect(await screen.findByText(/An earlier steer that wasn’t delivered is saved/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("other");
		expect(readChatSessionDraft(sessionId)).toMatchObject({ unsent: { clientMessageId: "other-unsent" }, steering: [{ clientMessageId: id }] });
	});

	it("says a refused steer is saved while both places are taken, then returns it", async () => {
		const sessionId = "cloud-steer-no-place";
		const chat = setup(sessionId);
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		fillUnsent(sessionId);
		await typeInLexicalEditor(chat.field(), "newer words");
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe("newer words"));
		chat.answer(id, { state: "failed", reason: "The turn ended." });
		expect(await screen.findByText(/An earlier steer that wasn’t delivered is saved/)).toBeInTheDocument();
		expect(readChatSessionDraft(sessionId)).toMatchObject({ composer: { text: "newer words" }, unsent: { clientMessageId: "other-unsent" }, steering: [{ clientMessageId: id, draft: { text: "keep the names" } }] });
		act(() => clearLexicalEditor(chat.field()));
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"));
		expect(await screen.findByText("The turn ended.")).toBeInTheDocument();
	});

	it.each(["abandoned", "refused by its request"])("keeps a steer %s while both places are taken", async (how) => {
		const sessionId = `cloud-steer-kept-${how}`;
		const chat = setup(sessionId);
		await chat.steer("first");
		await waitFor(() => expect(readChatSessionDraft(sessionId).steering).toHaveLength(1));
		fillUnsent(sessionId);
		let finish: () => void = () => {};
		chat.onSteer.mockReset().mockImplementation(() => new Promise((resolve, reject) => {
			finish = () => how === "abandoned" ? reject(new TypeError("fetch failed")) : resolve({ status: "not-accepted", reason: "No." });
		}));
		await chat.steer("keep the names");
		await typeInLexicalEditor(chat.field(), "newer words");
		await act(async () => finish());
		const abandon = await screen.findByRole("button", { name: "Abandon recovery" });
		await userEvent.click(abandon);
		expect(await screen.findByText(/An earlier steer that wasn’t delivered is saved/)).toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer).toMatchObject({ text: "newer words", delivery: { draft: { text: "keep the names" } } });
	});

	it("keeps the steer in the composer when it cannot be saved for the agent's answer", async () => {
		const sessionId = "cloud-steer-hold-fails";
		const chat = setup(sessionId);
		const write = localStorage.setItem.bind(localStorage);
		const failing = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
			if (value.includes('"steering"')) throw new DOMException("full", "QuotaExceededError");
			write(key, value);
		});
		await chat.steer("keep the names");
		expect(await screen.findByText(/Draft couldn’t be saved/)).toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.delivery).toMatchObject({ draft: { text: "keep the names" } });
		failing.mockRestore();
	});

	it.each([[true, "taken"], [false, "failed"]])("shows a message at once while its file uploads (upload %s: %s)", async (uploads, name) => {
		const sessionId = `cloud-prepared-${name}`;
		let finish: () => void = () => {};
		const stage = vi.fn(() => new Promise<string[]>((resolve, reject) => { finish = () => uploads ? resolve([".ao/attachments/shot.png"]) : reject(new Error("disk full")); }));
		const [drop, onSend] = [vi.fn(), vi.fn().mockResolvedValue(undefined)];
		const onPrepareSend = vi.fn((_id: string, _preview: PreparedSend) => drop);
		render(<TooltipProvider><ChatComposer draftSessionId={sessionId} onSend={onSend} onStageAttachments={stage} onPrepareSend={onPrepareSend} steerOutcomes={new Map()} /></TooltipProvider>);
		const field = screen.getByLabelText("Message the agent");
		fireEvent.paste(field, { clipboardData: { files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })], items: [], getData: () => "", setData: () => undefined } });
		await waitFor(() => expect(stage).toHaveBeenCalled());
		await typeInLexicalEditor(field, "look at this");
		fireEvent.keyDown(field, { key: "Enter" });
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onPrepareSend).toHaveBeenCalledOnce());
		expect(onPrepareSend.mock.calls[0]![1]).toMatchObject({ text: "look at this", files: [{ name: "shot.png" }], steer: false });
		expect(onSend).not.toHaveBeenCalled();
		await act(async () => finish());
		if (uploads) {
			await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
			expect(onSend.mock.calls[0]![2]).toBe(onPrepareSend.mock.calls[0]![0]);
			expect(drop).not.toHaveBeenCalled();
		} else {
			await waitFor(() => expect(drop).toHaveBeenCalledOnce());
			expect(onSend).not.toHaveBeenCalled();
			expect(field).toHaveTextContent("look at this");
		}
	});

	it("takes back the preview of a steer refused after its file uploaded", async () => {
		const sessionId = "cloud-prepared-steer-refused";
		let finish: () => void = () => {};
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finish = () => resolve([".ao/attachments/notes.txt"]); }));
		const drop = vi.fn();
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "The turn ended." });
		const chat = setup(sessionId, { onSteer, onStageAttachments: stage, onPrepareSend: () => drop });
		fireEvent.paste(chat.field(), { clipboardData: { files: [new File(["x"], "notes.txt", { type: "text/plain" })], items: [], getData: () => "", setData: () => undefined } });
		await waitFor(() => expect(stage).toHaveBeenCalled());
		await typeInLexicalEditor(chat.field(), "keep the names");
		fireEvent.keyDown(chat.field(), { key: "Enter", ctrlKey: true });
		await act(async () => finish());
		await waitFor(() => expect(onSteer).toHaveBeenCalledOnce());
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"));
		expect(drop).toHaveBeenCalledOnce();
	});

	it("lets go of a steer whose answer was lost once the chat holds its record", async () => {
		const chat = setup("cloud-steer-lost-answer");
		chat.onSteer.mockReset().mockRejectedValue(new TypeError("fetch failed"));
		const id = await chat.steer("keep the names");
		await waitFor(() => expect(chat.field()).toHaveTextContent("keep the names"));
		chat.answer(id, { state: "pending" });
		await waitFor(() => expect(chat.field().textContent).toBe(""));
		expect(readChatSessionDraft("cloud-steer-lost-answer").steering).toEqual([expect.objectContaining({ clientMessageId: id })]);
		expect(chat.onSteer).toHaveBeenCalledOnce();
	});
});

describe("optimistic message delivery", () => {
	it("keeps an unsaved next draft and its warning when a remounted Chat accepts the original message", async () => {
		const sessionId = "optimistic-remount-accepted-unsaved-next-draft";
		const pending = pendingSend();
		const original = renderComposer(sessionId, pending.onSend);
		await startSend(pending.onSend, "original request");
		original.unmount();
		renderComposer(sessionId, pending.onSend);
		const field = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		let failWrite = true;
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (failWrite && JSON.parse(value).composer?.text === "unsaved next draft") {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		try {
			await typeInLexicalEditor(field, "unsaved next draft");
			await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("couldn’t be saved"));

			await act(async () => pending.resolve());

			expect(field).toHaveTextContent("unsaved next draft");
			expect(screen.getByRole("alert")).toHaveTextContent("couldn’t be saved");
			expect(pending.onSend).toHaveBeenCalledOnce();
			failWrite = false;
			fireEvent.keyDown(field, { key: "Enter" });
			await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
			expect(pending.onSend.mock.calls[1][0]).toBe("unsaved next draft");
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
			expect(field.textContent).toBe("");
			expect(readChatSessionDraft(sessionId).composer.text).toBe("");
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(pending.onSend.mock.calls.filter(([text]) => text === "original request")).toHaveLength(1);
		} finally {
			setItem.mockRestore();
		}
	});

	it("sends a message entered while the previous one is still being sent, right after it", async () => {
		const sessionId = "optimistic-rapid-next-message";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "first message");
		await typeInLexicalEditor(field, "second message");
		fireEvent.keyDown(field, { key: "Enter" });

		expect(pending.onSend).toHaveBeenCalledOnce();
		expect(field).toHaveTextContent("second message");

		await act(async () => pending.resolve());

		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
		expect(pending.onSend.mock.calls.map(([text]) => text)).toEqual(["first message", "second message"]);
		expect(pending.onSend.mock.calls[1][2]).toEqual(expect.any(String));
		expect(pending.onSend.mock.calls[1][2]).not.toBe(pending.onSend.mock.calls[0][2]);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field.textContent).toBe("");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	function pasteImages(field: HTMLElement, ...names: string[]) {
		fireEvent.paste(field, {
			clipboardData: {
				files: names.map((name) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" })),
				items: [],
				getData: () => "",
				setData: () => undefined,
			},
		});
	}

	it("puts a failed long paste back in the box when a same-named file beside it was cancelled during a restore", async () => {
		const sessionId = "optimistic-restore-paste-same-name";
		const pending = pendingSend();
		const fail: ((error: Error) => void)[] = [];
		const stage = vi.fn(() => new Promise<string[]>((_, reject) => { fail.push(reject); }));
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId={sessionId} onSend={pending.onSend} onStageAttachments={stage} restoring />
			</TooltipProvider>,
		);
		const field = await startSend(pending.onSend, "first message");
		const log = `notes\n${"line\n".repeat(1000)}`;
		fireEvent.paste(field, { clipboardData: { files: [], items: [], getData: (type: string) => (type === "text/plain" ? log : ""), setData: () => undefined } });
		await screen.findByLabelText("Attaching notes.txt");
		fireEvent.paste(field, { clipboardData: { files: [new File(["x"], "notes.txt", { type: "text/plain" })], items: [], getData: () => "", setData: () => undefined } });
		await waitFor(() => expect(screen.getAllByLabelText("Attaching notes.txt")).toHaveLength(2));

		await userEvent.click(screen.getAllByRole("button", { name: "Cancel attaching notes.txt" })[1]!);
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		await act(async () => fail[0]!(new Error("disk full")));

		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe(log));
	});

	it("takes files for the next message during a restore and keeps them when the first message lands", async () => {
		const sessionId = "optimistic-restore-next-files";
		const pending = pendingSend();
		const finish: ((paths: string[]) => void)[] = [];
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finish.push(resolve); }));
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId={sessionId} onSend={pending.onSend} onStageAttachments={stage} restoring />
			</TooltipProvider>,
		);
		const field = await startSend(pending.onSend, "first message");
		expect(screen.getByRole("button", { name: "Attach a file" })).toBeEnabled();
		pasteImages(field, "one.png");
		await screen.findByLabelText("Attaching one.png");
		pasteImages(field, "two.png");
		await screen.findByLabelText("Attaching two.png");

		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		await act(async () => finish[0]([".ao/attachments/one.png"]));
		await screen.findByLabelText("Remove one.png");
		await waitFor(() => expect(stage).toHaveBeenCalledTimes(2));
		await act(async () => pending.resolve());
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		await act(async () => finish[1]([".ao/attachments/two.png"]));
		await screen.findByLabelText("Remove two.png");

		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
		expect(pending.onSend.mock.calls[0][0]).toBe("first message");
		expect(pending.onSend.mock.calls[1][0]).toContain(".ao/attachments/one.png");
		expect(pending.onSend.mock.calls[1][0]).toContain(".ao/attachments/two.png");
	});

	it.each([["still uploading", true], ["uploaded", false]])("sends a file entered on its own while %s right after the message being restored", async (state, uploading) => {
		const sessionId = `optimistic-restore-file-only-${state}`;
		const pending = pendingSend();
		let finishStaging!: (paths: string[]) => void;
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finishStaging = resolve; }));
		const finish = () => act(async () => finishStaging([".ao/attachments/next.png"]));
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId={sessionId} onSend={pending.onSend} onStageAttachments={stage} restoring />
			</TooltipProvider>,
		);
		const field = await startSend(pending.onSend, "first message");
		pasteImages(field, "next.png");
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		if (!uploading) {
			await finish();
			await screen.findByLabelText("Remove next.png");
		}
		fireEvent.keyDown(field, { key: "Enter" });
		expect(pending.onSend).toHaveBeenCalledOnce();
		await act(async () => pending.resolve());
		if (uploading) {
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
			expect(pending.onSend).toHaveBeenCalledOnce();
			await finish();
		}

		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
		expect(pending.onSend.mock.calls[1][0]).toContain(".ao/attachments/next.png");
	});

	it("says why a restore failed rather than that its file was not attached", async () => {
		const pending = pendingSend();
		const stage = vi.fn().mockRejectedValue(new Error("Its branch is gone"));
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId="optimistic-restore-failed" onSend={pending.onSend} onStageAttachments={stage} restoring />
			</TooltipProvider>,
		);
		const field = await startSend(pending.onSend, "first message");
		pasteImages(field, "next.png");
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());

		await act(async () => pending.reject({ code: "SESSION_RESTORE_FAILED", message: "Its branch is gone" }));

		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Its branch is gone"));
		expect(field).toHaveTextContent("first message");
	});

	it.each([
		["a send that restores nothing", false, []],
		["the restore of a message with files of its own", true, ["sent.png"]],
	])("takes no file during %s", async (_case, restoring, sent) => {
		const pending = pendingSend();
		const stage = vi.fn(async (files: unknown[]) => files.map(() => ".ao/attachments/sent.png"));
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId={`optimistic-no-files-${restoring}`} onSend={pending.onSend} onStageAttachments={stage} restoring={restoring} />
			</TooltipProvider>,
		);
		if (sent.length > 0) {
			pasteImages(screen.getByLabelText("Message the agent"), ...sent);
			await screen.findByLabelText("Remove sent.png");
		}
		const field = await startSend(pending.onSend, "first message");
		expect(screen.getByRole("button", { name: "Attach a file" })).toBeDisabled();
		expect(screen.queryByLabelText("Remove sent.png")).not.toBeInTheDocument();
		pasteImages(field, "next.png");
		await act(async () => pending.resolve());
		expect(stage).toHaveBeenCalledTimes(sent.length);
	});

	it("keeps a held file out of the strip while its own message sends", async () => {
		const pending = pendingSend();
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId="optimistic-held-file-strip" onSend={pending.onSend} holdAttachments />
			</TooltipProvider>,
		);
		pasteImages(screen.getByLabelText("Message the agent"), "held.png");
		await screen.findByLabelText("Remove held.png");
		await startSend(pending.onSend, "brief");
		expect(screen.queryByLabelText("Remove held.png")).not.toBeInTheDocument();
		await act(async () => pending.resolve());
	});

	it("hides held files during an in-memory send and keeps them for retry on failure", async () => {
		const pending = pendingSend();
		render(
			<TooltipProvider>
				<ChatComposer onSend={pending.onSend} holdAttachments />
			</TooltipProvider>,
		);
		const field = screen.getByLabelText("Message the agent");
		pasteImages(field, "held.png");
		await screen.findByLabelText("Remove held.png");
		await typeInLexicalEditor(field, "brief");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledOnce());
		expect(field.textContent).toBe("");
		expect(screen.queryByTestId("composer-attachments-and-annotations")).not.toBeInTheDocument();

		await act(async () => pending.reject(new Error("Send failed")));
		expect(await screen.findByLabelText("Remove held.png")).toBeInTheDocument();
		expect(field).toHaveTextContent("brief");
	});

	it("sends nothing extra when Enter is pressed again on the cleared box during a send", async () => {
		const sessionId = "optimistic-repeat-enter";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "only once");
		fireEvent.keyDown(field, { key: "Enter" });
		fireEvent.keyDown(field, { key: "Enter" });

		await act(async () => pending.resolve());

		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		await act(async () => {});
		expect(pending.onSend).toHaveBeenCalledOnce();
		expect(field.textContent).toBe("");
	});

	it("keeps a message entered during a send that got no answer in the box instead of sending it first", async () => {
		const sessionId = "optimistic-rapid-next-message-lost";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "first message");
		await typeInLexicalEditor(field, "second message");
		fireEvent.keyDown(field, { key: "Enter" });

		await act(async () => pending.reject(new Error("response lost")));

		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("first message");
		await act(async () => {});
		expect(pending.onSend).toHaveBeenCalledOnce();
		expect(field).toHaveTextContent("second message");
	});

	it("persists the next draft after storage reads recover before the original message is accepted", async () => {
		const sessionId = "optimistic-accepted-next-draft-read-failure";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "original request");
		const getItem = vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
			throw new DOMException("temporarily unreadable", "SecurityError");
		});
		try {
			await typeInLexicalEditor(field, "next draft during read failure");
			await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("couldn’t be saved"));
		} finally {
			getItem.mockRestore();
		}

		await act(async () => pending.resolve());

		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field).toHaveTextContent("next draft during read failure");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("next draft during read failure");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(pending.onSend).toHaveBeenCalledOnce();
	});

	it("preserves a saved next draft when draft reads fail as the original message is accepted", async () => {
		const sessionId = "optimistic-accepted-saved-next-draft-read-failure";
		const draftKey = `ao.chat.draft:${encodeURIComponent(sessionId)}`;
		const pending = pendingSend();
		expect(writeChatComposerText(sessionId, "restored original request").ok).toBe(true);
		renderComposer(sessionId, pending.onSend);
		const field = screen.getByLabelText("Message the agent");
		expect(field).toHaveTextContent("restored original request");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		await typeInLexicalEditor(field, "saved next draft");
		expect(field).toHaveTextContent("saved next draft");
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe("saved next draft"));
		const read = window.localStorage.getItem.bind(window.localStorage);
		const getItem = vi.spyOn(window.localStorage, "getItem").mockImplementation((key) => {
			if (key === draftKey) throw new DOMException("temporarily unreadable", "SecurityError");
			return read(key);
		});
		try {
			await act(async () => pending.resolve());

			expect.soft(field).toHaveTextContent("saved next draft");
			expect(JSON.parse(read(draftKey)!).composer.text).toBe("saved next draft");
			expect(screen.getByRole("alert")).toHaveTextContent("acceptance couldn’t be recorded");
		} finally {
			getItem.mockRestore();
		}
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
		expect(pending.onSend.mock.calls[1]).toEqual(pending.onSend.mock.calls[0]);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field).toHaveTextContent("saved next draft");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("saved next draft");
	});

	it.each(["selected", "dismissed"] as const)("preserves a %s skill menu when the original message is accepted", async (menuState) => {
		const sessionId = `optimistic-accepted-next-draft-skill-${menuState}`;
		const pending = pendingSend();
		render(
			<TooltipProvider>
				<ChatComposer draftSessionId={sessionId} onSend={pending.onSend} skills={[
					{ name: "alpha", displayName: "alpha", description: "first skill", source: "user" },
					{ name: "beta", displayName: "beta", description: "second skill", source: "user" },
				]} />
			</TooltipProvider>,
		);
		const field = await startSend(pending.onSend, "original request");
		await typeInLexicalEditor(field, "/");
		// Into Skills first: a bare slash opens on the tree's top level.
		if (menuState === "selected") fireEvent.keyDown(field, { key: "ArrowRight" });
		fireEvent.keyDown(field, { key: menuState === "selected" ? "ArrowDown" : "Escape" });
		if (menuState === "selected") {
			expect(screen.getByRole("option", { name: /^Beta/ })).toHaveAttribute("aria-selected", "true");
		} else {
			expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
		}

		await act(async () => pending.resolve());

		if (menuState === "selected") {
			expect.soft(screen.getByRole("option", { name: /^Beta/ })).toHaveAttribute("aria-selected", "true");
			await userEvent.keyboard("{Enter}");
			expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/beta");
			expect(pending.onSend).toHaveBeenCalledOnce();
		} else {
			expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
			await userEvent.keyboard("{Tab}");
			expect(field.textContent).toBe("/");
			expect(pending.onSend).toHaveBeenCalledOnce();
		}
	});

	it("preserves the next draft caret and undo history when the original message is accepted", async () => {
		const sessionId = "optimistic-accepted-next-draft-caret";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "original request");
		await typeInLexicalEditor(field, "draft B");
		await placeLexicalCaret(field, 2);
		const editor = (field as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;

		await act(async () => pending.resolve());
		await act(async () => {
			editor.update(() => {
				editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "Z");
			}, { discrete: true, tag: HISTORY_PUSH_TAG });
		});

		expect(field).toHaveTextContent("drZaft B");
		await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
		expect(field).toHaveTextContent("draft B");
		await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
		expect(field.textContent).toBe("");
		expect(pending.onSend).toHaveBeenCalledOnce();
	});

	it("keeps redo history for a next draft undone to empty before the original message is accepted", async () => {
		const sessionId = "optimistic-accepted-empty-next-draft-history";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "original request");
		await typeInLexicalEditor(field, "draft B");
		const editor = (field as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
		await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
		expect(field.textContent).toBe("");

		await act(async () => pending.resolve());
		await act(async () => { editor.dispatchCommand(REDO_COMMAND, undefined); });

		expect(field).toHaveTextContent("draft B");
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe("draft B"));
		expect(pending.onSend).toHaveBeenCalledOnce();
	});

	it("restores a refused message after Chat remounts without a next draft", async () => {
		const sessionId = "optimistic-remount-wake-refused";
		const pending = pendingSend();
		const original = renderComposer(sessionId, pending.onSend);
		await startSend(pending.onSend, "message to restore");
		original.unmount();
		renderComposer(sessionId, pending.onSend);
		const replacement = screen.getByLabelText("Message the agent");
		expect(replacement.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		await act(async () => pending.reject({ code: "CHAT_RESUME_FAILED", message: "Could not resume" }));

		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(readChatSessionDraft(sessionId).composer.text).toBe("message to restore");
		expect(replacement).toHaveTextContent("message to restore");
		expect(replacement).toHaveAttribute("contenteditable", "true");
	});

	it.each([
		["response lost", new Error("response lost")],
		["resume refused", { code: "CHAT_RESUME_FAILED", message: "Could not resume" }],
	])("retries the original message and image without changing the next draft (%s)", async (reason, error) => {
		const sessionId = `optimistic-rejected-image-request-${reason}`;
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend, true);
		const field = screen.getByLabelText("Message the agent");
		fireEvent.paste(field, {
			clipboardData: {
				files: [new File([new Uint8Array([137, 80, 78, 71])], "original.png", { type: "image/png" })],
				items: [],
				getData: () => "",
			},
		});
		await screen.findByLabelText("Remove original.png");
		await startSend(pending.onSend, "inspect this image");
		expect(screen.queryByTestId("composer-attachments-and-annotations")).not.toBeInTheDocument();
		await typeInLexicalEditor(field, "write a README");

		await act(async () => pending.reject(error));

		expect(field).toHaveTextContent("write a README");
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("inspect this image");
		// The parked image leaves memory with the next draft, so Retry re-reads its staged file.
		const response = new Response();
		vi.spyOn(response, "blob").mockResolvedValue(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
		fetch.mockRestore();
		expect(pending.onSend.mock.calls[1]).toEqual(pending.onSend.mock.calls[0]);
		expect(pending.onSend.mock.calls[1][1]).toEqual([{ mimeType: "image/png", stagedPath: expect.stringMatching(/^\.ao\/attachments\//), data: "iVBORw==" }]);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field).toHaveTextContent("write a README");
		expect(screen.queryByLabelText("Remove original.png")).not.toBeInTheDocument();
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(3));
		expect(pending.onSend.mock.calls[2][0]).toBe("write a README");
		expect(pending.onSend.mock.calls[2][1]).toBeUndefined();
	});

	it("keeps both drafts after a rejected send when the next draft could not be saved", async () => {
		const sessionId = "optimistic-rejected-unsaved-next-draft";
		const pending = pendingSend();
		renderComposer(sessionId, pending.onSend);
		const field = await startSend(pending.onSend, "original request");
		const storage = window.localStorage;
		let failWrite = true;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue({
			getItem: storage.getItem.bind(storage),
			removeItem: storage.removeItem.bind(storage),
			setItem: (key: string, value: string) => {
				if (failWrite && JSON.parse(value).composer?.text === "unsaved next draft") {
					throw new DOMException("full", "QuotaExceededError");
				}
				storage.setItem(key, value);
			},
		} as Storage);
		try {
			await typeInLexicalEditor(field, "unsaved next draft");
			await act(async () => pending.reject({ code: "CHAT_RESUME_FAILED", message: "Could not resume" }));
			expect(field).toHaveTextContent("unsaved next draft");
			failWrite = false;
			await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
			await waitFor(() => expect(pending.onSend).toHaveBeenCalledTimes(2));
			expect(pending.onSend.mock.calls[1]).toEqual(pending.onSend.mock.calls[0]);
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
			expect(field).toHaveTextContent("unsaved next draft");
			expect(readChatSessionDraft(sessionId).composer.text).toBe("unsaved next draft");
		} finally {
			localStorage.mockRestore();
		}
	});
});
