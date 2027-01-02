import { upgradeExcerpt } from "../../lib/chat-excerpt-snapshot";
import { claimArtifactFind, registerArtifactFindRoot } from "../../lib/artifact-find-focus";
import { CLOUD_CHAT_MESSAGE_BYTES } from "../../../shared/chat-excerpt";
import * as sessionSwitch from "../../hooks/useSessionSwitchSnap";
import * as dictationUpgrade from "./DictationUpgradeDialog";
import { dictationClient } from "../../lib/dictation-client";
import type { DictationEvent } from "../../../shared/dictation";
import { appI18n } from "../../i18n/instance";
import { purgeFileAttachmentsForSession } from "../../hooks/useFileAttachments";
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { Activity, Profiler, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { $getRoot, $isTextNode, CONTROLLED_TEXT_INSERTION_COMMAND, type LexicalEditor } from "lexical";
import { useUiStore } from "../../stores/ui-store";
import {
	ChatComposer,
	clearFailedInactiveDraftWritesForTest,
	EarlyTypingSessionContext,
	pendingDraftFlushCountForTest,
	type ChatComposerHandle,
} from "./ChatComposer";
import { SendsDirectly } from "./chatBubble";
import { captureFileReference } from "../../../shared/chat-file-reference";
import { sendDesktopAnnotationToChat, sendReferenceToChat } from "../../lib/chat-context-bus";
import { attachmentURL } from "./messageAttachments";
import { getApiBaseUrl } from "../../lib/api-client";
import { TooltipProvider } from "../ui/tooltip";
import type { ChatSkill } from "../../types/conversation";
import {
	type ChatDraftExcerptReference,
	activateChatDraftScope,
	chatDraftScopeKey,
	markChatComposerDeliveryAccepted,
	parkChatComposerDelivery,
	prepareChatComposerDelivery,
	readChatSessionDraft,
	writeChatComposerText,
	writeChatAttachments,
	writeChatExcerptReferences,
	writeChatFileReferences,
} from "../../lib/chat-drafts";
import {
	flushAndGetWindowChatDraftRisks,
	getChatDraftBoundaries,
	getChatDraftBoundary,
	getWindowChatDraftRisks,
	pendingChatDraftFlusherCountForTest,
} from "../../lib/chat-draft-boundary";
import {
	lexicalEditorText,
	placeLexicalCaret,
	placeLexicalCaretAtEnd,
	placeLexicalCaretInLine,
	selectFirstLineText,
	typeAndPressInLexicalEditor,
	typeInLexicalEditor,
	clearLexicalEditor,
	drawnComposerPlaceholder as drawnPlaceholder,
} from "../../test/lexical";

// Every button in the composer relies on the shared styled Tooltip, which needs
// a TooltipProvider ancestor. `wrapper` survives `rerender`, so every render call
// in this file — direct or through renderComposer/renderSteerable — gets one.
function render(ui: ReactElement, options?: Parameters<typeof rtlRender>[1]) {
	return rtlRender(ui, { wrapper: TooltipProvider, ...options });
}

const SKILLS: ChatSkill[] = [
	{ name: "code-review", displayName: "code-review", description: "Review the diff", source: "user" },
	{ name: "review", displayName: "review", description: "Look it over", source: "repo" },
	{ name: "ship", displayName: "ship", description: "Open a PR", source: "user" },
];

const EXCERPTS: ChatDraftExcerptReference[] = [
	{ id: "excerpt", conversationId: "conversation-1", messageId: "source-1", revision: 1, text: "selected context", role: "assistant" },
];

const FILES = [
	"AGENTS.md",
	"backend/internal/ports/chat.go",
	"frontend/src/renderer/components/chat/ChatComposer.tsx",
];

function renderComposer(props: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
	const onSend = vi.fn();
	render(<ChatComposer onSend={onSend} {...props} />);
	return { onSend, field: screen.getByLabelText("Message the agent") as HTMLElement };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

async function typeInComposer(field: HTMLElement, text: string) {
	await typeInLexicalEditor(field, text);
}

function composerWireText(field: HTMLElement): string {
	return lexicalEditorText(field);
}

function clipboardData(files: File[]) {
	return {
		files,
		items: [],
		getData: () => "",
		setData: () => undefined,
	};
}

function textClipboard(text: string) {
	return {
		files: [],
		items: [],
		getData: (type: string) => (type === "text/plain" ? text : ""),
		setData: () => undefined,
	};
}

const png = (name = "shot.png") =>
	new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
const textFile = (name = "notes.txt") => new File(["hello"], name, { type: "text/plain" });

beforeEach(() => {
	clearFailedInactiveDraftWritesForTest();
	useUiStore.setState({ chatSendKeyMode: "enter", chatFollowUpMode: "queue" });
});
afterEach(() => clearFailedInactiveDraftWritesForTest());

describe("send key preference", () => {
	it("inserts a newline on Enter in the Cmd/Ctrl+Enter mode", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const { onSend, field } = renderComposer();
		await typeInComposer(field, "one");
		await userEvent.keyboard("{Enter}");
		await typeInComposer(field, "two");

		expect(onSend).not.toHaveBeenCalled();
		expect(composerWireText(field)).toBe("one\ntwo");
	});

	it.each(["Meta", "Control"])("sends/queues with %s+Enter in newline mode, even when steering is available", async (modifier) => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const onSteer = vi.fn();
		const { onSend, field } = renderComposer({ willQueue: true, canSteer: true, onSteer });
		await typeInComposer(field, "queue this draft");
		await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("queue this draft"));
		expect(onSteer).not.toHaveBeenCalled();
	});

	// Cmd/Ctrl is held to send in newline mode, so the send control must not flip
	// to a steer while the user reaches for Enter.
	it("keeps the send control queueing while a modifier is held in newline mode", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const onSteer = vi.fn();
		const { onSend, field } = renderComposer({ willQueue: true, canSteer: true, onSteer });
		await typeInComposer(field, "queue this click");
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
		});

		expect(screen.queryByRole("button", { name: "Steer message" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Queue message" }));

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("queue this click"));
		expect(onSteer).not.toHaveBeenCalled();
	});

	it("keeps Shift+Enter as a newline in newline mode", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const { onSend, field } = renderComposer();
		await typeInComposer(field, "one");
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		await typeInComposer(field, "two");

		expect(onSend).not.toHaveBeenCalled();
		expect(composerWireText(field)).toBe("one\ntwo");
	});

	it("inserts a newline instead of selecting an open suggestion on bare Enter", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		expect(screen.getByRole("listbox")).toBeInTheDocument();
		await userEvent.keyboard("{Enter}");

		expect(onSend).not.toHaveBeenCalled();
		expect(field.querySelector("[data-composer-token]")).toBeNull();
		expect(composerWireText(field)).toBe("/rev\n");
	});

	it.each(["Meta", "Control"])("selects an open suggestion on %s+Enter in newline mode", async (modifier) => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}`);

		expect(onSend).not.toHaveBeenCalled();
		expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("Review");
	});

	it("accepts a next-message suggestion with Tab and sends it with Cmd+Enter in newline mode", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const { onSend, field } = renderComposer({ promptSuggestion: { id: "suggestion", text: "Run the tests" } });
		await userEvent.keyboard("{Tab}");
		expect(composerWireText(field)).toBe("Run the tests");
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
		expect(composerWireText(field)).toBe("Run the tests\n");

		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("Run the tests"));
	});

	it.each([
		{ action: "send", button: "Send message", props: {} },
		{ action: "queue", button: "Queue message", props: { willQueue: true } },
		{ action: "save edit", button: "Send message", props: { editingQueuedTurnId: "queued-1" } },
		{ action: "insert", button: "Send message", props: { skills: SKILLS } },
	])("updates the $action hint immediately when the preference changes", async ({ action, button, props }) => {
		const user = userEvent.setup();
		const { field } = renderComposer(props);
		await typeInComposer(field, action === "insert" ? "/rev" : "hello");
		await user.hover(screen.getByRole("button", { name: button }));
		expect(await screen.findByRole("tooltip")).toHaveTextContent(`Enter to ${action}; Shift+Enter for newline`);

		act(() => useUiStore.getState().setChatSendKeyMode("mod-enter"));
		expect(screen.getByRole("tooltip")).toHaveTextContent(`Cmd/Ctrl+Enter to ${action}; Enter for newline`);

		act(() => useUiStore.getState().setChatSendKeyMode("enter"));
		expect(screen.getByRole("tooltip")).toHaveTextContent(`Enter to ${action}; Shift+Enter for newline`);
	});
});

/* ---- the keyboard contract the composer already had ---------------------- */

describe("send keys", () => {
	it("enables the Send button for a file-only draft and sends the capture once", async () => {
		const sessionId = "file-only-send-button";
		const { onSend } = renderComposer({ draftSessionId: sessionId, fileReferencesEnabled: true });
		const ref = captureFileReference({ path: "src/a.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "captured();" }] }, sessionId);
		act(() => { expect(sendReferenceToChat(sessionId, ref)).toBe(true); });
		const send = screen.getByRole("button", { name: "Send message" });
		await waitFor(() => expect(send).toBeEnabled());
		await userEvent.click(send);
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0][5]).toEqual([expect.objectContaining({ id: ref.id })]);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.fileReferences ?? []).toEqual([]));
	});

	it("refuses a new selection during slow staging, then accepts it for the next draft", async () => {
		const sessionId = "selection-during-staging";
		const staging = deferred<string[]>();
		const stage = vi.fn(() => staging.promise);
		const { onSend, field } = renderComposer({ draftSessionId: sessionId, fileReferencesEnabled: true, onStageAttachments: stage });
		await typeInComposer(field, "first question");
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		await userEvent.keyboard("{Enter}");
		const ref = captureFileReference({ path: "src/a.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "next context();" }] }, sessionId);
		act(() => { expect(sendReferenceToChat(sessionId, ref)).toBe(false); });
		expect(readChatSessionDraft(sessionId).composer.fileReferences ?? []).toEqual([]);
		staging.resolve([".ao/attachments/a.png"]);
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled());
		act(() => { expect(sendReferenceToChat(sessionId, ref)).toBe(true); });
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.fileReferences).toEqual([expect.objectContaining({ id: ref.id })]));
		expect(onSend.mock.calls[0][5]).toBeUndefined();
	});
	it("holds a pasted picture's place with a square and any other file's with a card", async () => {
		const staging = deferred<string[]>();
		const { field } = renderComposer({ draftSessionId: "pending-tile-shape", onStageAttachments: vi.fn(() => staging.promise) });
		fireEvent.paste(field, { clipboardData: clipboardData([png("shot.png"), textFile("notes.txt")]) });
		// The placeholder is already the size its tile will be, so nothing shifts when the file lands.
		expect(await screen.findByRole("status", { name: "Attaching shot.png" })).toHaveClass("size-14");
		expect(screen.getByRole("status", { name: "Attaching notes.txt" })).toHaveClass("w-50");
		staging.resolve([".ao/attachments/shot.png", ".ao/attachments/notes.txt"]);
		expect((await screen.findByRole("button", { name: "Remove shot.png" })).closest("li")).toHaveClass("size-14");
		expect(screen.getByRole("button", { name: "Remove notes.txt" }).closest("li")).toHaveClass("w-50");
	});
	it("keeps a slow picture ahead of a Cloud upload that finishes first", async () => {
		const first = deferred<string[]>();
		const stage = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce([".ao/attachments/b.png"]);
		const { field } = renderComposer({ onStageAttachments: stage, cloudAttachments: { maxBytes: 1024 } });
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png"), png("b.png")]) });
		const ready = await screen.findByLabelText("Remove b.png");
		const pending = screen.getByLabelText("Attaching a.png");
		expect(pending.compareDocumentPosition(ready) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		first.resolve([".ao/attachments/a.png"]);
		const landed = await screen.findByLabelText("Remove a.png");
		expect(landed.compareDocumentPosition(ready) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(stage).toHaveBeenCalledTimes(2);
	});

	it("cancels a Cloud upload from its chip, never holds the page for it, and lets the message go", async () => {
		const sessionId = "composer-cloud-cancel";
		const signals: AbortSignal[] = [];
		const stage = vi.fn((_payloads: unknown, signal?: AbortSignal) => new Promise<string[]>((_resolve, reject) => {
			signals.push(signal!);
			signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
		}));
		const { onSend, field } = renderComposer({ draftSessionId: sessionId, onStageAttachments: stage, cloudAttachments: { maxBytes: 25 * 1024 * 1024 } });
		fireEvent.paste(field, { clipboardData: clipboardData([textFile("stalled.txt")]) });
		expect(await screen.findByRole("status", { name: "Attaching stalled.txt" })).toBeInTheDocument();
		await waitFor(() => expect(stage).toHaveBeenCalled());
		// Main carries the upload: a reload must not raise a confirmation that blocks it.
		expect(getChatDraftBoundaries(sessionId)).not.toContain("pending-attachments");
		await userEvent.click(screen.getByRole("button", { name: "Cancel attaching stalled.txt" }));
		expect(signals[0]?.aborted).toBe(true);
		await waitFor(() => expect(screen.queryByRole("status", { name: "Attaching stalled.txt" })).not.toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Remove stalled.txt" })).not.toBeInTheDocument();
		await typeInComposer(field, "without the file");
		await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("without the file", undefined, expect.any(String)));
	});
	it("sends the remaining text when a pending upload is explicitly cancelled after Enter", async () => {
		const stage = vi.fn(() => new Promise<string[]>(() => undefined));
		const { field, onSend } = renderComposer({ onStageAttachments: stage, cloudAttachments: { maxBytes: 1024 } });
		await typeInComposer(field, "keep this");
		fireEvent.paste(field, { clipboardData: clipboardData([textFile("cancel.txt")]) });
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		fireEvent.keyDown(field, { key: "Enter" });
		fireEvent.click(screen.getByLabelText("Cancel attaching cancel.txt"));
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]![0]).toBe("keep this");
		expect(onSend.mock.calls[0]![1]).toBeUndefined();
	});
	it("still asks before leaving while a local file is staged", async () => {
		const sessionId = "composer-local-pending";
		const stage = vi.fn(() => new Promise<string[]>(() => undefined));
		const { field } = renderComposer({ draftSessionId: sessionId, onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: clipboardData([textFile("slow.txt")]) });
		await waitFor(() => expect(getChatDraftBoundaries(sessionId)).toContain("pending-attachments"));
		expect(screen.getByRole("button", { name: "Cancel attaching slow.txt" })).toBeInTheDocument();
	});
	it("shows the control plane's reason a Cloud file was not attached", async () => {
		const stage = vi.fn(async (payloads: { name?: string }[]) => {
			if (payloads[0]?.name === "gone.txt") throw new Error("This session was deleted. Restore it to continue.");
			return ["ao-cloud-attachment:6f1c2a8e-0b1d-4c3e-9f5a-2d7e8b9c0a11/kept.txt"];
		});
		const { field } = renderComposer({ draftSessionId: "composer-cloud-reason", onStageAttachments: stage, cloudAttachments: { maxBytes: 25 * 1024 * 1024 } });
		fireEvent.paste(field, { clipboardData: clipboardData([textFile("gone.txt"), textFile("kept.txt")]) });
		expect(await screen.findByText("Couldn’t attach gone.txt: This session was deleted. Restore it to continue.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove kept.txt" })).toBeInTheDocument();
		expect(screen.queryByText(/Nothing was attached/)).not.toBeInTheDocument();
	});
	it("refuses a file over AO Cloud's limit before it uploads", async () => {
		const stage = vi.fn().mockResolvedValue(["ao-cloud-attachment:a/big.bin"]);
		const { field } = renderComposer({ draftSessionId: "composer-cloud-limit", onStageAttachments: stage, cloudAttachments: { maxBytes: 25 * 1024 * 1024 } });
		const big = new File([new Uint8Array(25 * 1024 * 1024 + 1)], "big.bin", { type: "application/octet-stream" });
		fireEvent.paste(field, { clipboardData: clipboardData([big]) });
		expect(await screen.findByText("Each file must be under 25 MB.")).toBeInTheDocument();
		expect(stage).not.toHaveBeenCalled();
	});
	it("stages a file far over the old 50 MB cap without reading it", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-x.mov"]);
		const { field } = renderComposer({ draftSessionId: "composer-large-file", onStageAttachments: stage });
		const huge = new File([new Uint8Array(1)], "clip.mov", { type: "video/quicktime" });
		Object.defineProperty(huge, "size", { value: 3 * 1024 * 1024 * 1024 });
		fireEvent.paste(field, { clipboardData: clipboardData([huge]) });
		expect(await screen.findByRole("button", { name: "Remove clip.mov" })).toBeInTheDocument();
		expect(stage).toHaveBeenCalledWith([{ mimeType: "video/quicktime", data: "", file: huge, name: "clip.mov" }], expect.anything());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
	it("attaches a long text paste as a text file instead of putting it in the box", async () => {
		const stage = vi.fn()
			.mockResolvedValueOnce([".ao/attachments/attachment-a.txt"])
			.mockResolvedValueOnce([".ao/attachments/attachment-b.txt"]);
		const { field } = renderComposer({ draftSessionId: "composer-long-paste", onStageAttachments: stage });
		const log = `\n   \n[12:01]  build\tstarted/ok\n${"line\n".repeat(1000)}`;
		fireEvent.paste(field, { clipboardData: textClipboard(log) });
		expect(await screen.findByRole("button", { name: "Remove [12:01] build started ok.txt" })).toBeInTheDocument();
		expect(stage).toHaveBeenCalledWith([expect.objectContaining({ mimeType: "text/plain", name: "[12:01] build started ok.txt" })], expect.anything());
		expect(composerWireText(field)).toBe("");

		fireEvent.paste(field, { clipboardData: textClipboard(log) });
		expect(await screen.findByRole("button", { name: "Remove [12:01] build started ok 2.txt" })).toBeInTheDocument();
	});
	it("names a long paste with no words in it pasted-text.txt, and caps a long first line", async () => {
		const stage = vi.fn()
			.mockResolvedValueOnce([".ao/attachments/attachment-a.txt"])
			.mockResolvedValueOnce([".ao/attachments/attachment-b.txt"]);
		const { field } = renderComposer({ draftSessionId: "composer-paste-names", onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: textClipboard(" \n".repeat(3000)) });
		expect(await screen.findByRole("button", { name: "Remove pasted-text.txt" })).toBeInTheDocument();
		fireEvent.paste(field, { clipboardData: textClipboard("x".repeat(5000)) });
		expect(await screen.findByRole("button", { name: `Remove ${"x".repeat(60)}.txt` })).toBeInTheDocument();
	});
	it("holds a send made while a long paste stages, and puts the text in the box when that paste fails", async () => {
		let fail: (error: Error) => void = () => undefined;
		const stage = vi.fn(() => new Promise<string[]>((_, reject) => { fail = reject; }));
		const { field, onSend } = renderComposer({ draftSessionId: "composer-paste-fails", onStageAttachments: stage });
		await typeInComposer(field, "what failed?");
		fireEvent.paste(field, { clipboardData: textClipboard("line\n".repeat(1000)) });
		await waitFor(() => expect(stage).toHaveBeenCalled());
		fireEvent.keyDown(field, { key: "Enter" });
		const typed = field.querySelector("[data-lexical-text]")?.firstChild;
		if (!typed) throw new Error("Expected composer text");
		window.getSelection()?.setBaseAndExtent(typed, 0, typed, 4);
		fireEvent(document, new Event("selectionchange"));
		fail(new Error("disk full"));
		expect(await screen.findByText(/Nothing was attached/)).toBeInTheDocument();
		await waitFor(() => expect(composerWireText(field)).toBe(`what failed?${"line\n".repeat(1000)}`));
		expect(onSend).not.toHaveBeenCalled();
	});
	it("leaves a long paste out of the box when its upload is cancelled, and sends without it", async () => {
		let finish: (paths: string[]) => void = () => undefined;
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve; }));
		const { field, onSend } = renderComposer({ draftSessionId: "composer-paste-cancel", onStageAttachments: stage });
		await typeInComposer(field, "go");
		fireEvent.paste(field, { clipboardData: textClipboard("line\n".repeat(1000)) });
		await userEvent.click(await screen.findByRole("button", { name: "Cancel attaching line.txt" }));
		fireEvent.keyDown(field, { key: "Enter" });
		finish([".ao/attachments/attachment-late.txt"]);
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("go", undefined, expect.any(String)));
		expect(composerWireText(field)).not.toContain("line");
	});
	it("keeps a cancelled long paste out of the box after another paste takes its name", async () => {
		const stages: Array<(paths: string[]) => void> = [];
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { stages.push(resolve); }));
		const { field } = renderComposer({ draftSessionId: "composer-paste-reuse", onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: textClipboard(`log\n${"a".repeat(5000)}`) });
		await userEvent.click(await screen.findByRole("button", { name: "Cancel attaching log.txt" }));
		fireEvent.paste(field, { clipboardData: textClipboard(`log\n${"b".repeat(5000)}`) });
		expect(await screen.findByRole("status", { name: "Attaching log.txt" })).toBeInTheDocument();
		stages[0]!([".ao/attachments/attachment-a.txt"]);
		await waitFor(() => expect(stage).toHaveBeenCalledTimes(2));
		stages[1]!([".ao/attachments/attachment-b.txt"]);
		expect(await screen.findByRole("button", { name: "Remove log.txt" })).toBeInTheDocument();
		expect(composerWireText(field)).toBe("");
	});
	it("leaves a cancelled long paste out of the box when the image beside it fails", async () => {
		let fail: (error: Error) => void = () => undefined;
		const stage = vi.fn(() => new Promise<string[]>((_, reject) => { fail = reject; }));
		const { field } = renderComposer({ draftSessionId: "composer-sheet-cancel", onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: { ...textClipboard("a\tb\n".repeat(2000)), files: [png()] } });
		await userEvent.click(await screen.findByRole("button", { name: "Cancel attaching a b.txt" }));
		fail(new Error("disk full"));
		expect(await screen.findByText(/Nothing was attached/)).toBeInTheDocument();
		expect(composerWireText(field)).toBe("");
	});
	it("puts a long paste over a Cloud chat's file limit in the box", async () => {
		const stage = vi.fn();
		const { field } = renderComposer({ draftSessionId: "composer-cloud-cap", onStageAttachments: stage, cloudAttachments: { maxBytes: 6000 } });
		fireEvent.paste(field, { clipboardData: textClipboard("x".repeat(7000)) });
		expect(await screen.findByText(/Each file must be under/)).toBeInTheDocument();
		await waitFor(() => expect(composerWireText(field)).toBe("x".repeat(7000)));
		expect(stage).not.toHaveBeenCalled();
	});
	it("attaches a long text that comes with an image as a file beside the image", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-a.png", ".ao/attachments/attachment-b.txt"]);
		const { field } = renderComposer({ draftSessionId: "composer-sheet-paste", onStageAttachments: stage });
		const rows = "a\tb\tc\n".repeat(1000);
		fireEvent.paste(field, { clipboardData: { ...textClipboard(rows), files: [png()] } });
		expect(await screen.findByRole("button", { name: "Remove a b c.txt" })).toBeInTheDocument();
		expect(stage).toHaveBeenCalledWith([
			expect.objectContaining({ mimeType: "image/png", name: "shot.png" }),
			expect.objectContaining({ mimeType: "text/plain", name: "a b c.txt" }),
		], expect.anything());
		expect(composerWireText(field)).toBe("");
	});
	it("leaves a shorter text paste, or one pasted as plain text, to the box", async () => {
		const stage = vi.fn();
		const { field } = renderComposer({ draftSessionId: "composer-inline-paste", onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: textClipboard("a".repeat(4999)) });
		await waitFor(() => expect(composerWireText(field)).toBe("a".repeat(4999)));
		fireEvent.keyDown(field, { key: "◊", code: "KeyV", metaKey: true, altKey: true, shiftKey: true });
		fireEvent.paste(field, { clipboardData: textClipboard("b".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toBe("a".repeat(4999) + "b".repeat(5000)));
		fireEvent.keyDown(field, { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
		fireEvent.paste(field, { clipboardData: textClipboard("c".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toBe("a".repeat(4999) + "b".repeat(5000) + "c".repeat(5000)));
		expect(stage).not.toHaveBeenCalled();
	});
	it("keeps a long pasted brief in a new task's box", async () => {
		const { field } = renderComposer({ draftSessionId: "composer-held-paste", holdAttachments: true });
		fireEvent.paste(field, { clipboardData: textClipboard("e".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toBe("e".repeat(5000)));
		expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument();
	});
	it("puts a long text paste in the box while a send waits, so that send doesn't take it", async () => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-x.txt"]);
		const view = render(<ChatComposer busy onSend={onSend} onStageAttachments={stage} willQueue />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "follow up");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));

		fireEvent.paste(field, { clipboardData: textClipboard("d".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toContain("d".repeat(5000)));
		view.rerender(<ChatComposer onSend={onSend} onStageAttachments={stage} willQueue />);
		await act(async () => {});

		expect(stage).not.toHaveBeenCalled();
		expect(onSend).not.toHaveBeenCalled();
	});
	it("puts a long text paste in the box when no attachment slot is left", async () => {
		const names = Array.from({ length: 8 }, (_, index) => `f${index}.txt`);
		const stage = vi.fn().mockResolvedValue(names.map((name) => `.ao/attachments/${name}`));
		const { field } = renderComposer({ draftSessionId: "composer-full-paste", onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: clipboardData(names.map((name) => textFile(name))) });
		expect(await screen.findByRole("button", { name: "Remove f7.txt" })).toBeInTheDocument();
		fireEvent.paste(field, { clipboardData: textClipboard("d".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toBe("d".repeat(5000)));
		expect(stage).toHaveBeenCalledTimes(1);
	});
	it("clears the notice about a refused file once the user types on", async () => {
		const { field } = renderComposer({ draftSessionId: "composer-notice-clears", onStageAttachments: vi.fn() });
		fireEvent.paste(field, { clipboardData: clipboardData([new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" })]) });
		expect(await screen.findByText("SVG files are not supported for security reasons.")).toBeInTheDocument();
		fireEvent.keyDown(field, { key: "a" });
		await waitFor(() => expect(screen.queryByText("SVG files are not supported for security reasons.")).not.toBeInTheDocument());
	});
	it("lays attachments beside annotations and clears only annotation references", async () => {
		const sessionId = "composer-shared-attachment-row";
		writeChatExcerptReferences(sessionId, EXCERPTS);
		writeChatComposerText(sessionId, "keep this draft");
		const { field } = renderComposer({ draftSessionId: sessionId, onStageAttachments: vi.fn().mockResolvedValue([".ao/attachments/shot.png"]) });
		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		const removeImage = await screen.findByRole("button", { name: "Remove shot.png" });
		const row = screen.getByTestId("composer-attachments-and-annotations");
		// One row that scrolls sideways and fades at an edge with more past it, never wraps.
		expect(row).toHaveClass("edge-fade", "edge-fade-x", "overflow-x-auto");
		expect(row.firstElementChild).toHaveClass("flex", "w-max", "items-start");
		expect(row.firstElementChild).not.toHaveClass("flex-wrap");
		expect(row).toContainElement(removeImage);
		expect(row).toContainElement(screen.getByRole("button", { name: "1 annotation" }));
		await userEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
		expect(screen.queryByRole("button", { name: "1 annotation" })).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.excerpts).toEqual([]);
		expect(removeImage).toBeInTheDocument();
		expect(field).toHaveTextContent("keep this draft");
	});
	it("navigates to the selected annotation from the composer popover", async () => {
		const excerpt = { id: "navigation", conversationId: "conversation-1", messageId: "source-1", revision: 2, text: "navigate here", role: "assistant" as const };
		writeChatExcerptReferences("composer-navigation", [excerpt]);
		const onSelectAnnotation = vi.fn();
		renderComposer({ draftSessionId: "composer-navigation", onSelectAnnotation });
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "1 annotation" }));
		await user.click(screen.getByRole("button", { name: "navigate here" }));
		expect(onSelectAnnotation).toHaveBeenCalledWith(excerpt);
	});
	it("sends the exact durable transcript excerpts with the next message", async () => {
		const sessionId = "composer-excerpts";
		const excerpts = [{
			id: "excerpt-1",
			conversationId: "conversation-1",
			messageId: "message-1",
			revision: 4,
			text: "selected transcript text",
			role: "assistant" as const,
		}];
		writeChatExcerptReferences(sessionId, excerpts);
		const { onSend, field } = renderComposer({ draftSessionId: sessionId });
		await typeInComposer(field, "use this context");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith(
			"use this context",
			undefined,
			expect.any(String),
			undefined,
			excerpts.map(upgradeExcerpt),
		));
	});

	it("adds what was typed while its session was opening to the saved draft", () => {
		writeChatComposerText("session-1", "draft ");
		vi.spyOn(sessionSwitch, "takeEarlyTyping").mockImplementationOnce((sessionId) => (sessionId === "session-1" ? "hel" : ""));
		const { field } = renderComposer({ autoFocusKey: "session-1", draftSessionId: "session-1" });
		expect(document.activeElement).toBe(field);
		expect(composerWireText(field)).toBe("draft hel");
	});

	it("keeps what was typed while its session was opening when an approval stands in the editor's place", () => {
		vi.spyOn(sessionSwitch, "takeEarlyTyping").mockImplementationOnce(() => "hel");
		const composer = (approval?: ReactNode) => <ChatComposer onSend={vi.fn()} autoFocusKey="approval-session" draftSessionId="approval-session" approval={approval} />;
		const { rerender, unmount } = render(composer(<button>Approve</button>));
		rerender(composer());
		expect(composerWireText(screen.getByLabelText("Message the agent"))).toBe("hel");
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
		unmount();
		expect(readChatSessionDraft("approval-session").composer.text).toBe("hel");
	});

	it("gives early typing to the chat on top, and to one that stayed mounted when its switch ends", () => {
		let end = () => {};
		vi.spyOn(sessionSwitch, "onSessionSwitchDone").mockImplementation((listener) => { end = listener; return () => {}; });
		const take = vi.spyOn(sessionSwitch, "takeEarlyTyping").mockReturnValue(undefined);
		for (const id of ["early-parent", "early-child"]) writeChatComposerText(id, "draft ");
		const composer = (id: string, session: string | null) => (
			<EarlyTypingSessionContext.Provider value={session}><ChatComposer onSend={vi.fn()} autoFocusKey={id} draftSessionId={id} /></EarlyTypingSessionContext.Provider>
		);
		render(<>{composer("early-parent", null)}{composer("early-child", "early-parent")}</>);
		const [parent, child] = screen.getAllByLabelText("Message the agent");
		child.blur();
		end();
		expect(document.activeElement).not.toBe(child);

		take.mockImplementation((id) => (id === "early-parent" ? "hel" : undefined));
		act(() => end());
		expect(document.activeElement).toBe(child);
		expect([composerWireText(parent), composerWireText(child)]).toEqual(["draft ", "draft hel"]);

		const other = document.body.appendChild(document.createElement("input"));
		other.focus();
		act(() => end());
		expect(document.activeElement).toBe(other);
		expect(child.contains(window.getSelection()!.anchorNode)).toBe(false);
		expect(composerWireText(child)).toBe("draft helhel");
		other.remove();
		vi.restoreAllMocks();
	});

	it("focuses the message field when the chat composer opens", () => {
		const { field } = renderComposer({ autoFocusKey: "session-1" });
		expect(document.activeElement).toBe(field);
	});

	it("refocuses the message field when the active chat session changes", () => {
		const { rerender } = render(
			<>
				<button type="button">Outside</button>
				<ChatComposer onSend={vi.fn()} autoFocusKey="session-1" />
			</>,
		);
		const field = screen.getByLabelText("Message the agent");
		expect(document.activeElement).toBe(field);

		screen.getByRole("button", { name: "Outside" }).focus();
		expect(document.activeElement).not.toBe(field);

		rerender(
			<>
				<button type="button">Outside</button>
				<ChatComposer onSend={vi.fn()} autoFocusKey="session-2" />
			</>,
		);
		expect(document.activeElement).toBe(field);
	});

	async function settleWindowFocus() {
		await act(async () => {
			await new Promise<void>(resolve => window.setTimeout(resolve, 0));
		});
	}

	it("refocuses the message field when returning to the chat window", async () => {
		const { field } = renderComposer({ autoFocusKey: "session-1" });
		field.blur();
		expect(document.activeElement).not.toBe(field);

		act(() => {
			window.dispatchEvent(new Event("focus"));
		});

		await settleWindowFocus();
		expect(document.activeElement).toBe(field);
	});
	describe("window focus next to an artifact reader", () => {
		function reader() {
			const element = document.createElement("div"); element.dataset.artifactFindScope = "";
			element.getClientRects = () => [{}] as unknown as DOMRectList;
			document.body.append(element);
			const unregister = registerArtifactFindRoot(element);
			return { element, dispose: () => { unregister(); element.remove(); } };
		}
		it("leaves typing in the artifact comment textarea when focus returns from its iframe", async () => {
			const { field } = renderComposer({ autoFocusKey: "session-1" });
			const { element, dispose } = reader();
			try {
				const frame = document.createElement("iframe");
				const comment = document.createElement("textarea");
				element.append(frame, comment);
				frame.focus();
				expect(frame).toHaveFocus();
				frame.blur();
				expect(document.body).toHaveFocus();

				act(() => window.dispatchEvent(new Event("focus")));
				expect(field).not.toHaveFocus();
				comment.focus();
				await settleWindowFocus();

				await userEvent.keyboard("test123");
				expect(comment).toHaveValue("test123");
				expect(field).toHaveTextContent(/^$/);
			} finally {
				dispose();
			}
		});
		it("does not recover composer focus during an artifact frame's Find handoff", async () => {
			const { field } = renderComposer({ autoFocusKey: "session-1" });
			const { element, dispose } = reader();
			try {
				const frame = document.createElement("iframe"); element.append(frame);
				frame.focus(); claimArtifactFind(element);
				expect(document.activeElement).toBe(frame);
				act(() => window.dispatchEvent(new Event("focus")));
				await settleWindowFocus();
				expect(document.activeElement).not.toBe(field);
			} finally { dispose(); }
		});
		it("does not recover composer focus while the artifact Find bar is open", async () => {
			const { field } = renderComposer({ autoFocusKey: "session-1" });
			const { element, dispose } = reader();
			try {
				const bar = document.createElement("div"); bar.setAttribute("role", "search"); element.append(bar);
				field.blur(); claimArtifactFind(element);
				act(() => window.dispatchEvent(new Event("focus")));
				await settleWindowFocus();
				expect(document.activeElement).not.toBe(field);
			} finally { dispose(); }
		});
		it("recovers composer focus after the reader was only clicked", async () => {
			const { field } = renderComposer({ autoFocusKey: "session-1" });
			const { element, dispose } = reader();
			try {
				field.blur(); claimArtifactFind(element);
				act(() => window.dispatchEvent(new Event("focus")));
				await settleWindowFocus();
				expect(document.activeElement).toBe(field);
			} finally { dispose(); }
		});
	});

 it("does not steal selection when the same composer becomes enabled", () => {
  const view=render(<ChatComposer onSend={vi.fn()} autoFocusKey="same-session" disabled />);
  const field=screen.getByLabelText("Message the agent");
  const host=document.createElement("diffs-container");const root=host.shadowRoot??host.attachShadow({mode:"open"});root.textContent="selected file text";document.body.append(host);
  Object.assign(root,{getSelection:()=>({anchorNode:root.firstChild,anchorOffset:0,focusNode:root.firstChild,focusOffset:8})});
  view.rerender(<ChatComposer onSend={vi.fn()} autoFocusKey="same-session" />);
  expect(document.activeElement).not.toBe(field);host.remove();
 });

 it.each(["focus", "visibilitychange"])("preserves a native shadow selection on passive %s", async event => {
  const {field} = renderComposer({autoFocusKey:"session-1"});field.blur();
  const host=document.createElement("diffs-container");const root=host.shadowRoot??host.attachShadow({mode:"open"});
  root.textContent="selected file text";document.body.append(host);
  Object.assign(root,{getSelection:()=>({isCollapsed:true,anchorNode:root.firstChild,anchorOffset:0,focusNode:root.firstChild,focusOffset:8})});
  act(()=>{if(event==="focus")window.dispatchEvent(new Event(event));else document.dispatchEvent(new Event(event));});
  await settleWindowFocus();
  expect(document.activeElement).not.toBe(field);host.remove();
 });
 it("preserves selected transcript text when the window regains focus", async () => {
  const {field}=renderComposer({autoFocusKey:"session-1"});
  await settleWindowFocus();
  field.blur();
  const text=document.createElement("p");text.textContent="selected transcript";document.body.append(text);
  const range=document.createRange();range.selectNodeContents(text);window.getSelection()!.addRange(range);
  act(()=>window.dispatchEvent(new Event("focus")));
  await settleWindowFocus();
  expect(document.activeElement).not.toBe(field);expect(window.getSelection()!.toString()).toBe("selected transcript");
  window.getSelection()!.removeAllRanges();text.remove();
 });

	it.each([
		["the Browser address bar", () => Object.assign(document.createElement("input"), { type: "text" })],
		["a terminal", () => document.createElement("textarea")],
		["a rich text field", () => {
			const div = Object.assign(document.createElement("div"), { tabIndex: 0 });
			div.setAttribute("contenteditable", "true");
			return div;
		}],
	])("leaves focus in %s when the window regains focus", async (_, makeField) => {
		const { field } = renderComposer({ autoFocusKey: "session-1" });
		const other = makeField();
		document.body.append(other);
		other.focus();
		expect(document.activeElement).toBe(other);

		act(() => {
			window.dispatchEvent(new Event("focus"));
			document.dispatchEvent(new Event("visibilitychange"));
		});

		await settleWindowFocus();
		expect(document.activeElement).toBe(other);
		expect(document.activeElement).not.toBe(field);
		other.remove();
	});

	it("still refocuses the message field when a button held focus", async () => {
		const { field } = renderComposer({ autoFocusKey: "session-1" });
		const button = document.createElement("button");
		document.body.append(button);
		button.focus();

		act(() => {
			window.dispatchEvent(new Event("focus"));
		});

		await settleWindowFocus();
		expect(document.activeElement).toBe(field);
		button.remove();
	});

	it("does not focus the hidden or inactive chat composer", () => {
		const { field } = renderComposer({ autoFocus: false, autoFocusKey: "session-1" });
		expect(document.activeElement).not.toBe(field);
	});

	it("applies the natural-growth and scroll-cap styles", () => {
		const { field } = renderComposer();
		expect(field).toHaveClass(
			"chat-composer-scrollbar",
			"min-h-14",
			"max-h-40",
			"overflow-y-auto",
		);
	});

	it("separates secondary message tools from the primary send action", async () => {
		const user = userEvent.setup();
		render(
			<ChatComposer
				onSend={vi.fn()}
				onStageAttachments={vi.fn().mockResolvedValue([])}
				settings={<button type="button">Model</button>}
			/>,
		);

		const tools = screen.getByRole("group", { name: "Message tools" });
		expect(within(tools).getByRole("button", { name: "Attach a file" })).toBeInTheDocument();
		expect(within(tools).getByRole("button", { name: "Model" })).toBeInTheDocument();

		const actions = screen.getByRole("group", { name: "Send message controls" });
		// The destination Enter is armed with rides on the send control's tooltip
		// rather than as a line of prose beside it.
		const send = within(actions).getByRole("button", { name: "Send message" });
		await user.hover(send);
		expect(await screen.findByRole("tooltip")).toHaveTextContent("Enter to send");
	});


	it("reserves two lines for the editable draft", () => {
		const { field } = renderComposer();
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(field).toHaveClass("min-h-14");
	});

	it("insets the draft and the toolbar's ends the same from both sides", () => {
		const { field } = renderComposer();
		// Equal padding on both sides, with any classic scrollbar gutter reserved only on the scrollbar edge.
		expect(field).toHaveClass("px-[7px]", "[scrollbar-gutter:stable]");
		expect(field.className).not.toMatch(/(^|\s)(pl|pr|ps|pe)-/);
		// The placeholder reserves the same gutter, so typing starts where it began.
		const placeholder = field.parentElement?.querySelector<HTMLElement>(".pointer-events-none.text-muted-foreground");
		expect(placeholder).toHaveClass("px-[7px]", "overflow-hidden", "chat-composer-scrollbar", "[scrollbar-gutter:stable]");
		// The send circle sits on the form padding like the + does, so its right and bottom insets match.
		expect(screen.getByRole("group", { name: "Send message controls" }).className).not.toMatch(/(^|\s)(me|mr|pe|pr)-/);
	});

	it("uses a circular primary send control that enables when armed", async () => {
		const { field } = renderComposer();
		const send = screen.getByRole("button", { name: "Send message" });
		expect(send).toHaveClass("rounded-full", "button-raised", "[--button-color:var(--primary)]", "text-primary-foreground");
		expect(send).toBeDisabled();

		await typeInComposer(field, "hello");
		expect(send).toBeEnabled();
		expect(send).toHaveClass("rounded-full", "button-raised", "[--button-color:var(--primary)]", "text-primary-foreground");
	});

	it("keeps ordinary typing local after the draft becomes nonempty", async () => {
		const onRender = vi.fn();
		render(
			<Profiler id="composer" onRender={onRender}>
				<ChatComposer onSend={vi.fn()} />
			</Profiler>,
		);
		const field = screen.getByLabelText("Message the agent");

		await typeInComposer(field, "a");
		const commitsAfterFirstCharacter = onRender.mock.calls.length;
		await typeInComposer(field, "b");
		await typeInComposer(field, "c");

		expect(field.textContent).toBe("abc");
		expect(onRender).toHaveBeenCalledTimes(commitsAfterFirstCharacter);
	});

	it("turns the empty send action into Stop while the agent is working", async () => {
		const onInterrupt = vi.fn();
		const { field } = renderComposer({ willQueue: true, onInterrupt });

		const stop = screen.getByRole("button", { name: "Stop turn" });
		expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
		await userEvent.click(stop);
		expect(onInterrupt).toHaveBeenCalledOnce();

		await typeInComposer(field, "queue this next");
		expect(screen.queryByRole("button", { name: "Stop turn" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();
	});

	// Stop already landed and the agent is winding the turn down. Another press
	// would only repeat the request, so the button shows progress instead.
	it("shows Stop in progress without firing again, and still takes a draft", async () => {
		const onInterrupt = vi.fn();
		const { field } = renderComposer({ willQueue: true, onInterrupt, stopping: true });

		const stopping = screen.getByRole("button", { name: "Stopping turn" });
		expect(stopping).toBeDisabled();
		expect(onInterrupt).not.toHaveBeenCalled();

		await typeInComposer(field, "next question");
		expect(field.textContent).toBe("next question");
		expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();
	});

	it("turns the empty send action into Continue after a stop, and back into Send once typed", async () => {
		const onContinue = vi.fn();
		const { onSend, field } = renderComposer({ onContinue });

		const resume = screen.getByRole("button", { name: "Continue turn" });
		expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
		await userEvent.click(resume);
		expect(onContinue).toHaveBeenCalledOnce();
		expect(onSend).not.toHaveBeenCalled();

		// Asking something else instead: a draft turns the same button into Send.
		await typeInComposer(field, "a different question");
		expect(screen.queryByRole("button", { name: "Continue turn" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		expect(onSend).toHaveBeenCalledWith("a different question");
	});

	it("sends waiting notes with a plain Enter while a queued message could be steered", async () => {
		const onSteer = vi.fn();
		const { onSend, field } = renderComposer({ willQueue: true, canSteer: true, onSteer, queuedDock: <div>Queued message</div>, contextSendable: true });
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSteer).not.toHaveBeenCalled();
	});

	it("does nothing on a plain Enter in an empty box with a queued message and no notes", async () => {
		const onSteer = vi.fn();
		const { onSend, field } = renderComposer({ willQueue: true, canSteer: true, onSteer, queuedDock: <div>Queued message</div> });
		fireEvent.keyDown(field, { key: "Enter" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(onSend).not.toHaveBeenCalled();
		expect(onSteer).not.toHaveBeenCalled();
	});

	it("offers Send, not Continue, after a stop while notes wait to go on their own", async () => {
		const onContinue = vi.fn();
		const { onSend } = renderComposer({ onContinue, contextSendable: true });
		expect(screen.queryByRole("button", { name: "Continue turn" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		expect(onSend).toHaveBeenCalledOnce();
		expect(onContinue).not.toHaveBeenCalled();
	});

	it("keeps Stop while the agent is working, even when a stopped turn could be continued", () => {
		renderComposer({ willQueue: true, onInterrupt: vi.fn(), onContinue: vi.fn() });
		expect(screen.getByRole("button", { name: "Stop turn" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Continue turn" })).not.toBeInTheDocument();
	});

	it.each(["rejected promise", "synchronous throw"])("recovers from a Continue failure: %s", async (failure) => {
		const error = new Error("Cannot continue now");
		const onContinue = vi.fn(() => {
			if (failure === "synchronous throw") throw error;
			return Promise.reject(error);
		});
		renderComposer({ onContinue });
		await userEvent.click(screen.getByRole("button", { name: "Continue turn" }));
		expect(await screen.findByText(error.message)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue turn" })).toBeEnabled();
	});

	it("disables Continue until the request settles and prevents duplicate clicks", async () => {
		const request = deferred<void>();
		const onContinue = vi.fn(() => request.promise);
		renderComposer({ onContinue });
		const button = screen.getByRole("button", { name: "Continue turn" });
		await userEvent.click(button);
		expect(button).toBeDisabled();
		await userEvent.click(button);
		expect(onContinue).toHaveBeenCalledOnce();
		await act(async () => request.resolve());
		expect(button).toBeEnabled();
	});

	it("sends on Enter", async () => {
		const { onSend, field } = renderComposer();
		await typeInComposer(field, "hello");
		expect(field).toHaveTextContent("hello");
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("hello");
	});

	it("joins rapid duplicate Enter submissions without showing a false retry error", async () => {
		const provider = deferred<void>();
		const onSend = vi
			.fn()
			.mockImplementationOnce(() => provider.promise)
			.mockRejectedValueOnce(new Error("A message is already being sent for this session."));
		render(<ChatComposer onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInComposer(field, "only send this once");

		fireEvent.keyDown(field, { key: "Enter" });
		fireEvent.keyDown(field, { key: "Enter" });

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		provider.resolve();
		await act(async () => {
			await provider.promise;
		});
		await waitFor(() => expect(field).toHaveTextContent(""));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText(/draft.*kept|retry/i)).not.toBeInTheDocument();
	});

	it("makes a newline on Shift+Enter and does not send", async () => {
		const { onSend, field } = renderComposer();
		await typeInComposer(field, "one");
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		await typeInComposer(field, "two");
		expect(onSend).not.toHaveBeenCalled();
		expect(composerWireText(field)).toBe("one\ntwo");
	});

	it("refuses to send an empty message: there is no keystroke concept here", async () => {
		const { onSend, field } = renderComposer();
		await typeInComposer(field, "   ");
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("clears the field after a send", async () => {
		const { field } = renderComposer();
		await typeInComposer(field, "hello");
		await userEvent.keyboard("{Enter}");
		expect(field.textContent).toBe("");
	});

	it("reports when the draft turns non-empty and empty again", async () => {
		const onDraftEmptyChange = vi.fn();
		const { field } = renderComposer({ onDraftEmptyChange });
		expect(onDraftEmptyChange).toHaveBeenLastCalledWith(true);
		await typeInComposer(field, "hello");
		expect(onDraftEmptyChange).toHaveBeenLastCalledWith(false);
		await userEvent.keyboard("{Enter}");
		expect(onDraftEmptyChange).toHaveBeenLastCalledWith(true);
	});

	it("does not restore a sent draft through undo", async () => {
		const { field } = renderComposer();
		await typeInComposer(field, "already sent");
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard("{Meta>}z{/Meta}");

		expect(field.textContent).toBe("");
	});

	it("does not undo an external draft seed into the previous draft", async () => {
		const onSend = vi.fn();
		const view = render(
			<ChatComposer onSend={onSend} draftSeed={{ id: "first", text: "first draft" }} />,
		);
		const field = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(field).toHaveTextContent("first draft"));

		view.rerender(
			<ChatComposer onSend={onSend} draftSeed={{ id: "second", text: "replacement draft" }} />,
		);
		await waitFor(() => expect(field).toHaveTextContent("replacement draft"));
		field.focus();
		await userEvent.keyboard("{Meta>}z{/Meta}");

		expect(field).toHaveTextContent("replacement draft");
		expect(field).not.toHaveTextContent("first draft");
	});

	it("persists a trailing-whitespace edit made after restoring a session draft", async () => {
		const sessionId = "composer-trailing-whitespace";
		writeChatComposerText(sessionId, "restored draft");
		const onDraftInput = vi.fn();
		const firstView = render(
			<ChatComposer onSend={vi.fn()} onDraftInput={onDraftInput} draftSessionId={sessionId} />,
		);
		const field = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(composerWireText(field)).toBe("restored draft"));

		await typeInComposer(field, " ");
		await waitFor(() =>
			expect(readChatSessionDraft(sessionId).composer.text).toBe("restored draft "),
		);
		expect(onDraftInput).toHaveBeenCalledWith("restored draft ", expect.anything(), true);
		firstView.unmount();

		render(<ChatComposer onSend={vi.fn()} draftSessionId={sessionId} />);
		await waitFor(() =>
			expect(composerWireText(screen.getByLabelText("Message the agent"))).toBe(
				"restored draft ",
			),
		);
	});

	it("keeps the draft and reports the error when sending fails", async () => {
		const onSend = vi.fn().mockRejectedValue(new Error("daemon unavailable"));
		render(<ChatComposer onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		await typeInComposer(field, "do not lose this task");
		await userEvent.keyboard("{Enter}");

		expect(await screen.findByRole("alert")).toHaveTextContent("Your draft was kept");
		expect(field.textContent).toBe("do not lose this task");
	});

	it("clears and locks a memory-only draft during delivery and restores it after rejection", async () => {
		let rejectSend!: (error: unknown) => void;
		const pending = new Promise<void>((_resolve, reject) => { rejectSend = reject; });
		const onSend = vi.fn().mockReturnValue(pending);
		render(<ChatComposer onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		await typeInComposer(field, "show this immediately");
		await userEvent.keyboard("{Enter}");

		expect(onSend).toHaveBeenCalledWith("show this immediately");
		expect(field).toHaveTextContent("");
		expect(field).toHaveAttribute("contenteditable", "false");
		await act(async () => rejectSend({ code: "CHAT_RESUME_FAILED", message: "Could not resume" }));
		expect(field).toHaveTextContent("show this immediately");
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(screen.getByRole("alert")).toHaveTextContent("Your draft was kept");
	});

	it("hides an excerpt draft while its send is in flight and shows it again if the send fails", async () => {
		const sessionId = "composer-conceal-in-flight";
		writeChatExcerptReferences(sessionId, EXCERPTS);
		let fail!: (error: Error) => void;
		const pending = new Promise<void>((_resolve, reject) => { fail = reject; });
		const onSend = vi.fn().mockReturnValue(pending);
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		await typeInComposer(field, "sent but not yet accepted");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(field).toHaveClass("invisible");
		expect(field).toHaveAttribute("contenteditable", "false");
		expect(readChatSessionDraft(sessionId).composer.delivery?.draft).toBeUndefined();

		await act(async () => {
			fail(new Error("daemon unreachable"));
			await pending.catch(() => undefined);
		});
		await waitFor(() => expect(field).not.toHaveClass("invisible"));
		expect(field.textContent).toBe("sent but not yet accepted");
	});

	it("brings a hidden excerpt draft back if the send never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const sessionId = "composer-conceal-hung";
			writeChatExcerptReferences(sessionId, EXCERPTS);
			const onSend = vi.fn().mockReturnValue(new Promise<void>(() => {}));
			render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
			const field = screen.getByLabelText("Message the agent") as HTMLElement;

			await typeInComposer(field, "never answered");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(field).toHaveClass("invisible"));
			expect(field).toHaveAttribute("contenteditable", "false");

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3100);
			});

			expect(field).not.toHaveClass("invisible");
			expect(field.textContent).toBe("never answered");
		} finally {
			vi.useRealTimers();
		}
	});


 it("keeps a file annotation out of prompt text and sends its captured rows durably", async () => {
  const sessionId = "composer-file-annotation";
  const onSend = vi.fn().mockResolvedValue(undefined);
  render(<ChatComposer draftSessionId={sessionId} onSend={onSend} fileReferencesEnabled />);
  const field = screen.getByLabelText("Message the agent");
  const reference = captureFileReference({ path: "src/retry.ts", side: "new", line: 3, endLine: 3,
   lines: [{kind: "add", oldNo: null, newNo: 3, text: "await retry();"}] }, sessionId);
  act(() => { expect(sendReferenceToChat(sessionId, reference)).toBe(true); });
  await waitFor(() => expect(screen.getByRole("button", { name: "1 annotation" })).toBeInTheDocument());
  expect(field).not.toHaveTextContent("retry.ts");
  expect(readChatSessionDraft(sessionId).composer.fileReferences?.[0].lines).toEqual(reference.lines);
  await typeInComposer(field, "why twice?");
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe("why twice?");
  expect(onSend.mock.calls[0][5]).toEqual([expect.objectContaining({id: reference.id, lines: reference.lines})]);
  await waitFor(() => expect(readChatSessionDraft(sessionId).composer.fileReferences ?? []).toEqual([]));
 });

	it.each([false, true])("clears the composer during delivery and preserves a repeated next draft (queued: %s)", async (willQueue) => {
		const sessionId = `composer-live-send-acceptance-${willQueue}`;
		const pending = deferred<void>();
		const onSend = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} willQueue={willQueue} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "send this once");
		fireEvent.keyDown(field, { key: "Enter" });

		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(field.textContent).toBe("");
		expect(field).not.toHaveClass("invisible");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		await typeInComposer(field, "send this once");
		await act(async () => pending.resolve());
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field).toHaveTextContent("send this once");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("send this once");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();

		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1][0]).toBe("send this once");
		expect(onSend.mock.calls[1][2]).not.toBe(onSend.mock.calls[0][2]);
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("keeps the next draft when its storage write fails before acceptance", async () => {
		const sessionId = "composer-optimistic-next-draft-storage-failure";
		const storage = window.localStorage;
		const pending = deferred<void>();
		const onSend = vi.fn(() => pending.promise);
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "original request");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		let failWrite = true;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue({
			getItem: storage.getItem.bind(storage),
			removeItem: storage.removeItem.bind(storage),
			setItem: (key: string, value: string) => {
				if (failWrite && JSON.parse(value).composer?.text === "next draft") {
					throw new DOMException("full", "QuotaExceededError");
				}
				storage.setItem(key, value);
			},
		} as Storage);
		await typeInComposer(field, "next draft");
		await act(async () => pending.resolve());
		expect(field).toHaveTextContent("next draft");
		expect(screen.getByRole("alert")).toHaveTextContent("couldn’t be cleared");
		expect(onSend).toHaveBeenCalledOnce();
		failWrite = false;
		await userEvent.click(screen.getByRole("button", { name: "Finish clearing accepted message" }));
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(readChatSessionDraft(sessionId).composer.text).toBe("next draft");
		expect(onSend).toHaveBeenCalledOnce();
		localStorage.mockRestore();
	});

	it.each(["CHAT_EXCERPT_STALE", "CHAT_EXCERPT_INVALID"])("returns a rejected excerpt send (%s) to the draft instead of an uncertain retry", async (code) => {
		const sessionId = `composer-excerpt-refused-${code}`;
		const excerpts = [{ id: "stale", conversationId: "conversation-1", messageId: "source-1", revision: 1, text: "old text", role: "assistant" as const }];
		writeChatExcerptReferences(sessionId, excerpts);
		const onSend = vi.fn().mockRejectedValueOnce({ code, message: "source message changed; reselect it" });
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "explain this");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("reselect it"));
		const draft = readChatSessionDraft(sessionId).composer;
		expect(draft.delivery).toBeUndefined();
		expect(draft.excerpts).toEqual(excerpts.map(upgradeExcerpt));
		expect(screen.queryByRole("button", { name: "Retry message safely" })).not.toBeInTheDocument();
	});

	it("queues instead of steering when excerpts are attached and the steer cannot carry them", async () => {
		const sessionId = "composer-excerpt-no-steer";
		const excerpts = [{ id: "keep", conversationId: "conversation-1", messageId: "source-1", revision: 1, text: "keep me", role: "assistant" as const }];
		writeChatExcerptReferences(sessionId, excerpts);
		const onSend = vi.fn().mockResolvedValue(undefined);
		const onSteer = vi.fn();
		render(<ChatComposer onSend={onSend} onSteer={onSteer} canSteer willQueue draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "about this");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSteer).not.toHaveBeenCalled();
		expect(onSend.mock.calls[0]?.[4]).toEqual(excerpts.map(upgradeExcerpt));
	});

	it("steers a reply with its excerpt where the steer carries excerpts", async () => {
		const sessionId = "composer-reply-steers";
		const excerpts = [{ id: "bot-reply:assistant:1", conversationId: "conversation-1", messageId: "source-1", revision: 1, text: "use the cache", role: "assistant" as const }];
		writeChatExcerptReferences(sessionId, excerpts);
		const onSend = vi.fn();
		const onSteer = vi.fn().mockResolvedValue({ status: "accepted" });
		render(<ChatComposer onSend={onSend} onSteer={onSteer} steerTakesExcerpts canSteer willQueue draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "not that one");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSteer).toHaveBeenCalledOnce());
		expect(onSend).not.toHaveBeenCalled();
		expect(onSteer.mock.calls[0]?.[0]).toBe("not that one");
		expect(onSteer.mock.calls[0]?.[5]).toEqual(excerpts.map(upgradeExcerpt));
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.excerpts ?? []).toEqual([]));
	});

	it("keeps a reply's excerpt in the draft when its steer is refused", async () => {
		const sessionId = "composer-reply-steer-refused";
		const excerpts = [{ id: "bot-reply:assistant:1", conversationId: "conversation-1", messageId: "source-1", revision: 1, text: "use the cache", role: "assistant" as const }];
		writeChatExcerptReferences(sessionId, excerpts);
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "source message changed; reselect it", code: "CHAT_EXCERPT_STALE" });
		render(<ChatComposer onSend={vi.fn()} onSteer={onSteer} steerTakesExcerpts canSteer willQueue draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "not that one");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(screen.getByText("source message changed; reselect it")).toBeInTheDocument());
		const draft = readChatSessionDraft(sessionId).composer;
		expect(draft.delivery).toBeUndefined();
		expect(draft.excerpts).toEqual(excerpts.map(upgradeExcerpt));
		expect(field.textContent).toBe("not that one");
	});

	it.each(["/goal pause", "/GOAL pause"])("sends the Orchestrator command %s instead of steering it into the running turn", async (command) => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		const onSteer = vi.fn();
		const skills = [{ name: "goal", displayName: "goal", description: "Set a goal", source: "AO" }];
		render(<ChatComposer onSend={onSend} onSteer={onSteer} canSteer willQueue skills={skills} draftSessionId={`composer-own-command-no-steer-${command}`} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, command);
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSteer).not.toHaveBeenCalled();
		expect(onSend.mock.calls[0]?.[0]).toBe(command);
	});

	it("still steers an Orchestrator command that only runs bare, such as /compact with text after it", async () => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		const onSteer = vi.fn().mockResolvedValue(undefined);
		render(<ChatComposer onSend={onSend} onSteer={onSteer} onCompact={vi.fn()} canSteer willQueue draftSessionId="composer-bare-command-steers" />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "/compact the logs first");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSteer).toHaveBeenCalledOnce());
		expect(onSteer.mock.calls[0]?.[0]).toBe("/compact the logs first");
		expect(onSend).not.toHaveBeenCalled();
	});

	it.each<[string, string, string?]>([
		["CHAT_CONTROLLER_NOT_READY", "Request was rejected"],
		["validation_error", "Request was rejected"],
		["CHAT_RESUME_FAILED", "The provider could not reopen the saved conversation"],
		// A refused /btw or /side launch must not lock the main draft.
		["CHAT_SIDE_UNSUPPORTED", "side chats support Codex, Claude Code, and OpenCode"],
		["CHAT_SIDE_UNAVAILABLE", "side chats are unavailable"],
		["CHAT_OPEN_ELSEWHERE", "open in another process", "This chat is open in another Claude Code session, such as a terminal or an IDE. Quit it there, then send your message again."],
		// A rollback the agent has not settled refuses the send with the way out.
		["CHAT_ROLLBACK_UNCONFIRMED", "the agent may have discarded this turn, but AO could not confirm it; roll back the same turn again to finish"],
		["CHAT_ROLLBACK_DIVERGED", "the agent's history no longer matches this chat; roll back to an earlier turn to bring them back in line"],
	])("unlocks a definitively rejected first send (%s) and gives the edited send a new identity", async (code, message, shown = message) => {
		const sessionId = `composer-first-send-refused-${code}`;
		const onSend = vi.fn()
			.mockRejectedValueOnce({ code, message })
			.mockResolvedValue(undefined);
		const first = render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "original request");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(screen.getByRole("alert")).toHaveTextContent(shown);
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
		first.unmount();
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		const restored = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(restored).toHaveTextContent("original request"));
		expect(restored).toHaveAttribute("contenteditable", "true");
		await typeInComposer(restored, "edited request");
		fireEvent.keyDown(restored, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[2]).not.toBe(onSend.mock.calls[0]?.[2]);
		await waitFor(() => expect(restored).toHaveTextContent(""));
	});

	it.each(["CHAT_CONTROLLER_NOT_READY", "validation_error"])("keeps an uncertain earlier send locked when its retry is definitively refused (%s)", async (code) => {
		const sessionId = `composer-recovery-send-refused-${code}`;
		const onSend = vi.fn()
			.mockRejectedValueOnce(new Error("response lost"))
			.mockRejectedValue({ code, message: "Request was rejected" });
		const first = render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={onSend} />);
		await typeInComposer(screen.getByLabelText("Message the agent"), "possibly accepted request");
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry message safely" })).toBeEnabled());
		first.unmount();
		render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={onSend} />);
		await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry message safely" })).toBeEnabled());
		expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "false");
		expect(readChatSessionDraft(sessionId).composer.delivery?.state).toBe("dispatching");
	});

	it("locks an accepted draft whose durable clear failed and clears without redispatch", async () => {
		const sessionId = "composer-accepted-clear-failure";
		const durableStorage = window.localStorage;
		let failRemoval = true;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			setItem: durableStorage.setItem.bind(durableStorage),
			removeItem: (key: string) => {
				if (failRemoval) throw new DOMException("blocked", "SecurityError");
				durableStorage.removeItem(key);
			},
		} as unknown as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const onSend = vi.fn(async () => undefined);
		const view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
		try {
			const field = screen.getByLabelText("Message the agent");
			await typeInComposer(field, "accepted but not cleared");
			fireEvent.keyDown(field, { key: "Enter" });
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			expect(await screen.findByRole("alert")).toHaveTextContent("couldn’t be cleared");
			expect(field).toHaveAttribute("contenteditable", "false");
			expect(getChatDraftBoundaries(sessionId)).toEqual([
				"persistence-failed",
			]);

			fireEvent.keyDown(field, { key: "Enter" });
			expect(onSend).toHaveBeenCalledTimes(1);

			view.rerender(
				<ChatComposer busy onSend={onSend} draftSessionId={sessionId} />,
			);
			expect(
				screen.getByRole("button", { name: "Finish clearing accepted message" }),
			).toBeEnabled();

			failRemoval = false;
			await userEvent.click(
				screen.getByRole("button", { name: "Finish clearing accepted message" }),
			);
			await waitFor(() => expect(field).toHaveTextContent(""));
			expect(onSend).toHaveBeenCalledTimes(1);
			view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);

			await typeInComposer(field, "a new message after recovery");
			fireEvent.keyDown(field, { key: "Enter" });
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it.each([false, true])("finishes a restored accepted delivery without sending again (delayed mount: %s)", async (delayedMount) => {
		const sessionId = `composer-restarted-accepted-delivery-${delayedMount}`;
		const prepared = prepareChatComposerDelivery(sessionId, {
			kind: "send",
			composerText: "already sent before restart",
			attachments: [],
			requestText: "already sent before restart",
			clientMessageId: "restarted-accepted-delivery",
		});
		if (!prepared.ok) throw new Error("Failed to prepare test delivery");
		markChatComposerDeliveryAccepted(sessionId, prepared.mutation.clientMessageId, prepared.mutation.revision);
		const onSend = vi.fn();
		const surface = (mode: "hidden" | "visible") => (
			<Activity mode={mode}>
				<ChatComposer draftSessionId={sessionId} onSend={onSend} />
			</Activity>
		);
		const view = render(surface(delayedMount ? "hidden" : "visible"));
		if (delayedMount) {
			await screen.findByLabelText("Message the agent");
			const active = render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
			active.unmount();
			view.rerender(surface("visible"));
		}

		const field = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
		expect(onSend).not.toHaveBeenCalled();
	});

	it("retries a saved /side message as ordinary agent text with its original key", async () => {
		const sessionId = "side-routing";
		writeChatComposerText(sessionId, "/side original question");
		prepareChatComposerDelivery(sessionId, {
			kind: "send",
			composerText: "/side original question",
			requestText: "/side original question",
			attachments: [],
			clientMessageId: "original-key",
		});
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={onSend} />);
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend).toHaveBeenCalledWith("/side original question", undefined, "original-key");
	});
	it.each(["read", "write"])("preserves safe retry when recording acceptance fails to %s storage", async (failure) => {
		const sessionId = `composer-live-acceptance-storage-failure-${failure}`;
		const durableStorage = window.localStorage;
		let failAcceptance = false;
		const storage = {
			getItem: (key: string) => {
				if (failAcceptance && failure === "read") throw new DOMException("blocked", "SecurityError");
				return durableStorage.getItem(key);
			},
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (failAcceptance && failure === "write" && key.includes(sessionId) && JSON.parse(value).composer?.delivery?.state === "accepted") {
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const onSend = vi.fn().mockImplementationOnce(async () => { failAcceptance = true; }).mockResolvedValue(undefined);
		const view = render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		try {
			const field = screen.getByLabelText("Message the agent");
			await typeInComposer(field, "accepted but not recorded");
			fireEvent.keyDown(field, { key: "Enter" });
			expect(await screen.findByRole("alert")).toHaveTextContent("acceptance couldn’t be recorded");
			await waitFor(() => expect(field).toHaveAttribute("contenteditable", "false"));

			failAcceptance = false;
			expect(readChatSessionDraft(sessionId).composer.delivery?.state).toBe("dispatching");
			await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
			await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(onSend).toHaveBeenCalledTimes(2);
			expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it("keeps a restored delivery recoverable without blocking navigation", async () => {
		const sessionId = "composer-restored-delivery-boundary";
		prepareChatComposerDelivery(sessionId, {
			kind: "send",
			composerText: "recover this message",
			attachments: [],
			requestText: "recover this message",
			clientMessageId: "composer-restored-delivery-id",
		});

		render(<ChatComposer parkUnsentSends={false} onSend={vi.fn()} draftSessionId={sessionId} />);

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Message delivery wasn’t confirmed before Chat restarted",
		);
		await waitFor(() => expect(getChatDraftBoundaries(sessionId)).toEqual([]));
	});

	// Signed out, nothing can be sent: a restored delivery waits for the login
	// rather than offering a retry whose send would be dropped.
	it.each([
		["the send button", false, "Retry message safely"],
		["the unsent strip", true, "Retry"],
	])("holds a restored delivery's retry on %s while typing is locked", async (_where, parkUnsentSends, name) => {
		const sessionId = `composer-restored-delivery-locked-${parkUnsentSends}`;
		prepareChatComposerDelivery(sessionId, {
			kind: "send",
			composerText: "wait for the login",
			attachments: [],
			requestText: "wait for the login",
			clientMessageId: `composer-restored-delivery-locked-${parkUnsentSends}-id`,
		});
		const onSend = vi.fn(async () => undefined);
		const view = render(<ChatComposer parkUnsentSends={parkUnsentSends} onSend={onSend} draftSessionId={sessionId} typingLocked />);

		expect(await screen.findByRole("button", { name })).toBeDisabled();
		expect(onSend).not.toHaveBeenCalled();

		view.rerender(<ChatComposer parkUnsentSends={parkUnsentSends} onSend={onSend} draftSessionId={sessionId} />);
		await waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
	});

	it.each([false, true])("preserves a newer draft when an old surface accepts before replacement mount: %s", async (acceptBeforeMount) => {
		const sessionId = `composer-later-revision-${acceptBeforeMount}`;
		let acceptSend!: () => void;
		const onSend = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptSend = resolve;
				}),
		);
		const first = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
		const firstField = screen.getByLabelText("Message the agent");
		await typeInComposer(firstField, "submitted revision");
		fireEvent.keyDown(firstField, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		await typeInComposer(firstField, "draft before leaving");
		first.unmount();
		writeChatComposerText(sessionId, "later revision");
		if (acceptBeforeMount) await act(async () => acceptSend());

		render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
		const restored = screen.getByLabelText("Message the agent");
		expect(restored).toHaveTextContent("later revision");
		expect(restored).toHaveAttribute("contenteditable", "true");

		if (!acceptBeforeMount) await act(async () => acceptSend());
		await waitFor(() => expect(restored).toHaveAttribute("contenteditable", "true"));
		expect(restored).toHaveTextContent("later revision");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("later revision");
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await waitFor(() => expect(getChatDraftBoundary(sessionId)).toBeUndefined());
	});

	it("does not resurrect an accepted draft when a same-session replacement rendered before settlement", async () => {
		const sessionId = "composer-rendered-replacement-before-settlement";
		let acceptSend!: () => void;
		const onSend = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptSend = resolve;
				}),
		);
		const surfaces = (
			showOriginal: boolean,
			replacementMode?: "hidden" | "visible",
		) => (
			<>
				{showOriginal ? (
					<div data-testid="original-composer-surface">
						<ChatComposer onSend={onSend} draftSessionId={sessionId} />
					</div>
				) : null}
				{replacementMode ? (
					<Activity key="replacement" mode={replacementMode}>
						<div data-testid="replacement-composer-surface">
							<ChatComposer onSend={onSend} draftSessionId={sessionId} />
						</div>
					</Activity>
				) : null}
			</>
		);

		const view = render(surfaces(true));
		const original = within(screen.getByTestId("original-composer-surface")).getByLabelText(
			"Message the agent",
		);
		await typeInComposer(original, "send exactly once across the render gap");
		fireEvent.keyDown(original, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

		// Activity renders the replacement state but keeps its effects disconnected.
		// This is the render-to-commit window: the original surface remains the sole
		// subscriber that can observe and acknowledge settlement.
		view.rerender(surfaces(true, "hidden"));
		const renderedReplacement = within(
			await screen.findByTestId("replacement-composer-surface"),
		).getByLabelText("Message the agent");
		expect(renderedReplacement).toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.text).toBe("");
		expect(readChatSessionDraft(sessionId).composer.delivery?.draft?.text).toBe(
			"send exactly once across the render gap",
		);

		await act(async () => acceptSend());
		await waitFor(() => expect(composerWireText(original)).toBe(""));
		expect(readChatSessionDraft(sessionId).composer.text).toBe("");

		// Commit the already-rendered replacement only after the original subscriber
		// consumed the receipt. Accepted text must not come back unlocked and resendable.
		view.rerender(surfaces(false, "visible"));
		const committedReplacement = within(
			screen.getByTestId("replacement-composer-surface"),
		).getByLabelText("Message the agent");
		expect(composerWireText(committedReplacement)).toBe("");
		fireEvent.keyDown(committedReplacement, { key: "Enter" });
		expect(onSend).toHaveBeenCalledTimes(1);
	});

	it("does not resurrect accepted attachments when a same-session replacement rendered before settlement", async () => {
		const sessionId = "composer-attachment-replacement-before-settlement";
		let acceptSend!: () => void;
		const onSend = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						acceptSend = resolve;
					}),
			)
			.mockResolvedValue(undefined);
		const common = {
			onSend,
			draftSessionId: sessionId,
			nativeImages: true,
			onStageAttachments: vi
				.fn()
				.mockResolvedValue([".ao/attachments/accepted-once.png"]),
		};
		const surfaces = (
			showOriginal: boolean,
			replacementMode?: "hidden" | "visible",
		) => (
			<>
				{showOriginal ? (
					<div data-testid="original-attachment-composer-surface">
						<ChatComposer {...common} />
					</div>
				) : null}
				{replacementMode ? (
					<Activity key="attachment-replacement" mode={replacementMode}>
						<div data-testid="replacement-attachment-composer-surface">
							<ChatComposer {...common} />
						</div>
					</Activity>
				) : null}
			</>
		);

		const view = render(surfaces(true));
		const originalSurface = screen.getByTestId("original-attachment-composer-surface");
		const original = within(originalSurface).getByLabelText("Message the agent");
		fireEvent.paste(original, {
			clipboardData: clipboardData([png("accepted-once.png")]),
		});
		await within(originalSurface).findByLabelText("Remove accepted-once.png");
		await typeInComposer(original, "inspect this once");
		fireEvent.keyDown(original, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toContain(".ao/attachments/accepted-once.png");
		expect(onSend.mock.calls[0]?.[1]).toEqual([
			{ mimeType: "image/png", data: expect.any(String) },
		]);

		view.rerender(surfaces(true, "hidden"));
		const renderedReplacementSurface = await screen.findByTestId(
			"replacement-attachment-composer-surface",
		);
		expect(
			within(renderedReplacementSurface).queryByLabelText("Remove accepted-once.png"),
		).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.delivery?.draft?.attachments).toMatchObject([
			{ path: ".ao/attachments/accepted-once.png" },
		]);

		await act(async () => acceptSend());
		await waitFor(() =>
			expect(readChatSessionDraft(sessionId).composer).toMatchObject({
				text: "",
				attachments: [],
			}),
		);
		await waitFor(() =>
			expect(
				within(originalSurface).queryByLabelText("Remove accepted-once.png"),
			).not.toBeInTheDocument(),
		);

		view.rerender(surfaces(false, "visible"));
		const committedReplacementSurface = screen.getByTestId(
			"replacement-attachment-composer-surface",
		);
		const committedReplacement = within(committedReplacementSurface).getByLabelText(
			"Message the agent",
		);
		expect(
			within(committedReplacementSurface).queryByLabelText("Remove accepted-once.png"),
		).not.toBeInTheDocument();
		fireEvent.keyDown(committedReplacement, { key: "Enter" });
		expect(onSend).toHaveBeenCalledTimes(1);

		await typeInComposer(committedReplacement, "fresh follow-up");
		fireEvent.keyDown(committedReplacement, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[0]).toBe("fresh follow-up");
		expect(onSend.mock.calls[1]?.[0]).not.toContain(".ao/attachments/accepted-once.png");
		expect(onSend.mock.calls[1]?.[1]).toBeUndefined();
	});

	it("leaves Cloud disclosure mouse events and focus alone", () => {
		const { field } = renderComposer({ commandError: "Cloud failed", commandErrorDetail: "raw request: req-1" });
		const summary = screen.getByText("Details");
		summary.focus();
		expect(fireEvent.mouseDown(summary, { button: 0 })).toBe(true);
		expect(summary).toHaveFocus();
		expect(fireEvent.mouseDown(screen.getByText("raw request: req-1"), { button: 0 })).toBe(true);
		expect(field).not.toHaveFocus();
		fireEvent.mouseDown(field.closest("form")!, { button: 0 });
		expect(field).toHaveFocus();
	});

	it("keeps focus on a Cloud error disclosure when the window regains focus", async () => {
		const { field } = renderComposer({ autoFocus: true, commandError: "Cloud failed", commandErrorDetail: "raw request: req-1" });
		const summary = screen.getByText("Details");
		summary.focus();
		act(() => window.dispatchEvent(new Event("focus")));
		await settleWindowFocus();
		expect(summary).toHaveFocus();
		expect(field).not.toHaveFocus();
	});

	it("shows one alert: a newer local send failure takes the Cloud failure's place, details included", async () => {
		const send = vi.fn().mockRejectedValue(new Error("local send failed"));
		const { field } = renderComposer({ onSend: send, commandError: "Cloud failed", commandErrorDetail: "raw request: req-1" });
		expect(screen.getByText("Cloud failed")).toBeInTheDocument();
		expect(screen.getByText("raw request: req-1")).toBeInTheDocument();
		await typeInComposer(field, "hello");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(send).toHaveBeenCalled());
		await waitFor(() => expect(screen.queryByText("Cloud failed")).not.toBeInTheDocument());
		expect(screen.queryByText("raw request: req-1")).not.toBeInTheDocument();
		expect(screen.getAllByRole("alert")).toHaveLength(1);
	});

	it("hides the drawn placeholder while describing the editor", () => {
		const { field } = renderComposer({ emptyPlaceholder: "Write a message", promptSuggestion: { id: "a11y", text: "Explain the fix." } });
		expect(field).toHaveAttribute("aria-description", "Write a message");
		expect(field).toHaveAccessibleDescription(expect.stringContaining("Explain the fix."));
		expect(field).toHaveAccessibleDescription(expect.stringContaining("Write a message"));
		expect(screen.getByTestId("prompt-suggestion").closest('[aria-hidden="true"]')).not.toBeNull();
	});

	it("describes the field with its hint only while it is empty", async () => {
		const { field } = renderComposer({ emptyPlaceholder: "Write a message" });
		expect(field).toHaveAccessibleDescription("Write a message");
		await typeInComposer(field, "hello");
		await waitFor(() => expect(field).not.toHaveAttribute("aria-description"));
	});

	it("keeps the placeholder description when there is no suggestion", () => {
		const { field } = renderComposer({ emptyPlaceholder: "Write a message" });
		expect(field).toHaveAttribute("aria-description", "Write a message");
		expect(field).not.toHaveAttribute("aria-describedby");
	});

	it("renders command failures from the live surface", () => {
		render(<ChatComposer onSend={vi.fn()} commandError="The approval could not be submitted" />);
		expect(screen.getByRole("alert")).toHaveTextContent("The approval could not be submitted");
	});
});

/* ---- steering -------------------------------------------------------------
   Queueing and steering are different promises to the user: a queued message
   waits for a cold start, a steer lands in the turn already running. The chord
   is the only way to pick the second one now, so each path that can reach it —
   Cmd, Ctrl, and the send control while a modifier is held — is pinned here.
--------------------------------------------------------------------------- */

describe("queued message edit", () => {
	it("saves a queued edit while the composer is busy", async () => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatComposer
				onSend={onSend}
				busy
				willQueue
				editingQueuedTurnId="queued-1"
				draftSeed={{ id: "queued-1", text: "hi" }}
			/>,
		);
		await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent("hi"));
		await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(onSend).toHaveBeenCalledWith("hi", undefined, undefined, []));
	});
});

describe("sent message recall", () => {
	const SENT = ["first question", "second question", "latest question"];
	/** Fires one arrow key; true means the composer claimed it rather than moving the caret. */
	const press = (field: HTMLElement, key: "ArrowUp" | "ArrowDown", init: KeyboardEventInit = {}) =>
		!fireEvent.keyDown(field, { key, ...init });

	it("walks sent messages newest first from an empty composer and back to the empty draft", async () => {
		const { field, onSend } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "");

		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("latest question");
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("second question");
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("first question");
		// The oldest message is the end of the walk; the key falls through untouched.
		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("first question");

		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("second question");
		press(field, "ArrowDown");
		expect(composerWireText(field)).toBe("latest question");
		press(field, "ArrowDown");
		expect(composerWireText(field)).toBe("");
		expect(press(field, "ArrowDown")).toBe(false);
		expect(onSend).not.toHaveBeenCalled();
	});

	it("starts from a typed draft only at its start and brings the draft back", async () => {
		const { field } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "my draft");

		// Mid-text, Up is still caret movement.
		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("my draft");

		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("latest question");
		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("my draft");
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
	});

	it("pastes a long text into a recalled message, which then becomes the draft", async () => {
		const stage = vi.fn();
		const { field } = renderComposer({ sentMessages: SENT, draftSessionId: "composer-recall-paste", onStageAttachments: stage });
		await typeInComposer(field, "my draft");
		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowUp")).toBe(true);
		fireEvent.paste(field, { clipboardData: textClipboard("x".repeat(5000)) });
		await waitFor(() => expect(composerWireText(field)).toBe("x".repeat(5000) + "latest question"));
		expect(stage).not.toHaveBeenCalled();
		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowDown")).toBe(false);
	});

	it("leaves the arrows to a text selection, even one starting at the very start", async () => {
		const { field } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "my draft");
		const text = field.querySelector("[data-lexical-text]")?.firstChild;
		if (!text) throw new Error("Expected composer text");
		window.getSelection()?.setBaseAndExtent(text, 0, text, 2);

		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("my draft");
	});

	it("preserves a native caret move when composer padding is pressed before selectionchange", async () => {
		const { field } = renderComposer();
		await typeInComposer(field, "abcdef");
		const text = field.querySelector("[data-lexical-text]")?.firstChild;
		const form = field.closest("form");
		if (!text || !form) throw new Error("Expected composer text and form");
		window.getSelection()?.collapse(text, 4);
		expect(fireEvent.mouseDown(form, { button: 0 })).toBe(false);
		fireEvent.click(form);
		expect(document.activeElement).toBe(field);
		expect(window.getSelection()?.anchorOffset).toBe(4);
	});

	it("reads the caret the browser shows before Lexical has caught up with it", async () => {
		const { field } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "my draft");
		// A native Up on the only line moves the caret to its start; Lexical adopts that
		// on a later selectionchange, which the next key can beat.
		const text = field.querySelector("[data-lexical-text]")?.firstChild;
		if (!text) throw new Error("Expected composer text");
		window.getSelection()?.collapse(text, 0);

		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("latest question");
	});

	it("keeps the arrows moving the caret inside multiline text", async () => {
		const sessionId = "composer-history-multiline";
		writeChatComposerText(sessionId, "line one\nline two");
		const { field } = renderComposer({
			draftSessionId: sessionId,
			sentMessages: ["older\nmultiline ask", "newest ask"],
		});

		await placeLexicalCaretInLine(field, 1, 3);
		expect(press(field, "ArrowUp")).toBe(false);
		expect(press(field, "ArrowDown")).toBe(false);
		await placeLexicalCaretAtEnd(field);
		expect(press(field, "ArrowUp")).toBe(false);
		expect(press(field, "ArrowDown")).toBe(false);
		expect(composerWireText(field)).toBe("line one\nline two");

		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("older\nmultiline ask");
		// Reading down a recalled message is caret movement; from its end, Down continues.
		await placeLexicalCaretInLine(field, 1, 2);
		expect(press(field, "ArrowDown")).toBe(false);
		expect(press(field, "ArrowUp")).toBe(false);
		await placeLexicalCaretAtEnd(field);
		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("newest ask");
	});

	it("leaves the arrows to an open completion menu", async () => {
		const { field } = renderComposer({ skills: SKILLS, sentMessages: ["older", "ask /rev"] });
		await typeInComposer(field, "");
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("ask /rev");

		await placeLexicalCaretAtEnd(field);
		const listbox = await screen.findByRole("listbox");
		const before = within(listbox).getAllByRole("option").findIndex((option) => option.getAttribute("aria-selected") === "true");
		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("ask /rev");
		expect(within(listbox).getAllByRole("option").findIndex((option) => option.getAttribute("aria-selected") === "true")).toBe(before + 1);
	});

	it("ignores modified arrows and IME composition", async () => {
		const { field } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "");

		for (const modifier of ["shiftKey", "altKey", "metaKey", "ctrlKey"] as const) {
			expect(press(field, "ArrowUp", { [modifier]: true })).toBe(false);
		}
		expect(press(field, "ArrowUp", { isComposing: true })).toBe(false);
		fireEvent.compositionStart(field);
		expect(press(field, "ArrowUp")).toBe(false);
		fireEvent.compositionEnd(field);
		expect(composerWireText(field)).toBe("");

		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("latest question");
	});

	it("keeps the saved draft while browsing and saves a recalled message once it is edited", async () => {
		const sessionId = "composer-history-durable";
		writeChatComposerText(sessionId, "saved draft");
		const { field } = renderComposer({ draftSessionId: sessionId, sentMessages: SENT });

		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("latest question");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("saved draft");

		await typeInComposer(field, " again");
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe("latest question again"));
		// Edited, it is the draft now: the walk is over and Down at its end is a no-op.
		expect(press(field, "ArrowDown")).toBe(false);
		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowDown")).toBe(false);
		expect(composerWireText(field)).toBe("latest question again");
	});

	it("sends a recalled message only on Enter, then starts the next walk afresh", async () => {
		const { field, onSend } = renderComposer({ sentMessages: SENT });
		await typeInComposer(field, "");
		press(field, "ArrowUp");
		press(field, "ArrowUp");
		expect(onSend).not.toHaveBeenCalled();

		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("second question"));
		await waitFor(() => expect(composerWireText(field)).toBe(""));
		expect(press(field, "ArrowDown")).toBe(false);
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("latest question");
	});

	it("stays out of a queued message edit", async () => {
		const { field } = renderComposer({
			sentMessages: SENT,
			editingQueuedTurnId: "turn-queued",
			draftSeed: { id: "turn-queued:owner", text: "" },
		});
		await typeInComposer(field, "");
		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("");
	});

	it("stays out of a disabled composer", async () => {
		const { field } = renderComposer({ sentMessages: SENT, disabled: true });
		await typeInComposer(field, "");
		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("");
	});

	it("stays out of a delivery still settling", async () => {
		const sessionId = "composer-history-delivery";
		prepareChatComposerDelivery(sessionId, {
			kind: "steer",
			composerText: "still settling",
			attachments: [],
			requestText: "still settling",
			clientMessageId: "composer-history-delivery-id",
		});
		const { field } = renderComposer({ draftSessionId: sessionId, sentMessages: SENT });
		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowUp")).toBe(false);
		expect(composerWireText(field)).toBe("still settling");
	});

	it("never completes a recalled skill as the caret moves through it, so the saved draft stays", async () => {
		const sessionId = "composer-history-skill";
		writeChatComposerText(sessionId, "my saved draft");
		const { field } = renderComposer({ draftSessionId: sessionId, skills: SKILLS, sentMessages: ["ask /review"] });
		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("ask /review");

		// The caret now sits after an exact `/review`, which typing would auto-complete.
		await placeLexicalCaretAtEnd(field);
		await screen.findByRole("listbox");
		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		expect(composerWireText(field)).toBe("ask /review");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("my saved draft");

		// The open menu keeps the arrows; once dismissed, Down walks back to the draft.
		fireEvent.keyDown(field, { key: "Escape" });
		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("my saved draft");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("my saved draft");
	});

	it("treats a completion the user accepts in a recalled message as an edit", async () => {
		const sessionId = "composer-history-skill-accepted";
		writeChatComposerText(sessionId, "my saved draft");
		const { field } = renderComposer({ draftSessionId: sessionId, skills: SKILLS, sentMessages: ["ask /rev"] });
		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		await placeLexicalCaretAtEnd(field);
		await screen.findByRole("listbox");

		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(field.querySelector('[data-composer-token="skill"]')).not.toBeNull());
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe(composerWireText(field)));
		expect(composerWireText(field)).not.toBe("my saved draft");
	});

	it("takes an image removed while browsing out of the saved draft as well", async () => {
		const sessionId = "composer-history-removed-image";
		const path = ".ao/attachments/attachment-history-removed.png";
		const { field, onSend } = renderComposer({
			draftSessionId: sessionId,
			sentMessages: ["earlier ask"],
			onStageAttachments: vi.fn().mockResolvedValue([path]),
		});
		await typeInComposer(field, "compare");
		fireEvent.paste(field, { clipboardData: clipboardData([png("removed.png")]) });
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());
		expect(readChatSessionDraft(sessionId).composer.text).toContain(path);

		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		expect(composerWireText(field)).toBe("earlier ask");
		await userEvent.click(screen.getByLabelText("Remove removed.png"));
		await waitFor(() => expect(screen.queryByLabelText("Remove removed.png")).toBeNull());
		// Still browsing, and leaving now would bring back a draft without the image.
		expect(composerWireText(field)).toBe("earlier ask");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("compare ");

		expect(press(field, "ArrowDown")).toBe(true);
		expect(composerWireText(field)).toBe("compare ");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]?.[0]).toBe("compare");
		expect(onSend.mock.calls[0]?.[1]).toBeUndefined();
	});

	it("puts an image pasted right after typing inline, before the typed text is published", async () => {
		const path = ".ao/attachments/attachment-fast-paste.png";
		const { field } = renderComposer({ onStageAttachments: vi.fn().mockResolvedValue([path]) });
		await act(async () => {
			field.focus();
			(field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor?.dispatchCommand(
				CONTROLLED_TEXT_INSERTION_COMMAND,
				"compare",
			);
		});
		fireEvent.paste(field, { clipboardData: clipboardData([png("fast.png")]) });
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());
		expect(composerWireText(field)).toBe(`compare ${path} `);
	});

	it("waits for a pasted image to finish staging before recalling, so its chip survives", async () => {
		const path = ".ao/attachments/attachment-history-staging.png";
		const staging = deferred<string[]>();
		const { field } = renderComposer({ sentMessages: ["earlier ask"], onStageAttachments: vi.fn(() => staging.promise) });
		await typeInComposer(field, "compare");
		fireEvent.paste(field, { clipboardData: clipboardData([png("staging.png")]) });
		expect(field.querySelector('[data-composer-token="image-pending"]')).not.toBeNull();

		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowUp")).toBe(false);
		expect(field.querySelector('[data-composer-token="image-pending"]')).not.toBeNull();

		await act(async () => staging.resolve([path]));
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());
		await placeLexicalCaret(field, 0);
		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("earlier ask");
		expect(press(field, "ArrowDown")).toBe(true);
		expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull();
		expect(composerWireText(field)).toBe(`compare ${path} `);
	});

	it("recalls with Up while a Tab suggestion is offered, which temporarily hides it", async () => {
		const onDismiss = vi.fn();
		const { field, onSend } = renderComposer({
			sentMessages: SENT,
			promptSuggestion: { id: "suggestion", text: "Run the tests", onDismiss },
		});
		await typeInComposer(field, "");
		expect(press(field, "ArrowUp")).toBe(true);
		expect(composerWireText(field)).toBe("latest question");
		expect(onDismiss).not.toHaveBeenCalled();
		expect(onSend).not.toHaveBeenCalled();
	});

	it("makes a recalled message the draft when an image is pasted into it", async () => {
		const sessionId = "composer-history-pasted-into-recall";
		const path = ".ao/attachments/attachment-history-pasted.png";
		writeChatComposerText(sessionId, "my draft");
		const { field } = renderComposer({
			draftSessionId: sessionId,
			sentMessages: ["earlier ask"],
			onStageAttachments: vi.fn().mockResolvedValue([path]),
		});
		await placeLexicalCaret(field, 0);
		press(field, "ArrowUp");
		await placeLexicalCaretAtEnd(field);
		fireEvent.paste(field, { clipboardData: clipboardData([png("pasted.png")]) });
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());

		expect(composerWireText(field)).toBe(`earlier ask ${path} `);
		expect(readChatSessionDraft(sessionId).composer.text).toBe(`earlier ask ${path} `);
		// The walk ended with the edit, so Down at the end no longer replaces the text.
		expect(press(field, "ArrowDown")).toBe(false);
	});
});

describe("steering", () => {
	function renderSteerable(props: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
		const onSend = vi.fn();
		const onSteer = vi.fn().mockResolvedValue(undefined);
		render(<ChatComposer onSend={onSend} onSteer={onSteer} canSteer willQueue {...props} />);
		return {
			onSend,
			onSteer,
			field: screen.getByLabelText("Message the agent") as HTMLElement,
		};
	}

	it("steers on Cmd+Enter rather than queueing, and trims the body first", async () => {
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "  change course  ");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("change course"));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("steers on Ctrl+Enter, so the chord exists off macOS too", async () => {
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "change course");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("change course"));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("queues on a bare Enter even while a turn is running", async () => {
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "wait your turn");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("wait your turn"));
		expect(onSteer).not.toHaveBeenCalled();
	});

	it("sends straight to the agent in a chat that sends directly, with no queue on offer", async () => {
		const onSend = vi.fn();
		const onSteer = vi.fn().mockResolvedValue(undefined);
		render(<SendsDirectly.Provider value><ChatComposer onSend={onSend} onSteer={onSteer} canSteer willQueue /></SendsDirectly.Provider>);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		expect(document.body.textContent).not.toMatch(/queue/i);

		await typeInComposer(field, "first");
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: /queue/i })).toBeNull();
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("first"));

		// The modifier does not turn it into a queued message either.
		await typeInComposer(field, "second");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("second"));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("steers on bare Enter and queues on Cmd/Ctrl+Enter when steer is the default", async () => {
		useUiStore.getState().setChatFollowUpMode("steer");
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "adjust course");
		expect(screen.getByRole("button", { name: "Steer message" })).toBeEnabled();
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("adjust course"));
		expect(onSend).not.toHaveBeenCalled();

		await typeInComposer(field, "handle next");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("handle next"));
		expect(onSteer).toHaveBeenCalledTimes(1);
	});

	it("steers on Cmd/Ctrl+Enter in newline mode when steer is the default", async () => {
		useUiStore.setState({ chatSendKeyMode: "mod-enter", chatFollowUpMode: "steer" });
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "redirect now");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("redirect now"));
		expect(onSend).not.toHaveBeenCalled();
	});

	// The modifier is a request, not a guarantee: a harness that cannot steer must
	// still deliver the message rather than swallow the keystroke.
	it("falls back to queueing on Cmd+Enter when the harness cannot steer", async () => {
		const onSend = vi.fn();
		render(<ChatComposer onSend={onSend} willQueue />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		await typeInComposer(field, "no steering here");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("no steering here"));
	});

	// The indicator beside the send control is painted from a window-level view of
	// the modifier, so clicking has to read that same state or the button would
	// contradict the label sitting next to it.
	it("steers when the send control is clicked with a modifier held", async () => {
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "pointer agrees with the chip");
		expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
		});

		await userEvent.click(screen.getByRole("button", { name: "Steer message" }));

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("pointer agrees with the chip"));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("releasing the modifier returns the send control to queueing", async () => {
		const { onSend, onSteer, field } = renderSteerable();

		await typeInComposer(field, "back to the queue");
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
		});
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", metaKey: false }));
		});

		await userEvent.click(screen.getByRole("button", { name: "Queue message" }));

		await waitFor(() => expect(onSend).toHaveBeenCalledWith("back to the queue"));
		expect(onSteer).not.toHaveBeenCalled();
	});

	// A refused steer is an ordinary outcome — the turn may have ended mid-keystroke —
	// so the draft has to survive for the user to send it the other way.
	it("keeps the draft when the provider refuses the steer", async () => {
		const onSend = vi.fn();
		const onSteer = vi.fn().mockRejectedValue(new Error("the turn already finished"));
		render(<ChatComposer onSend={onSend} onSteer={onSteer} canSteer willQueue />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		await typeInComposer(field, "do not lose this");
		await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

		await waitFor(() => expect(onSteer).toHaveBeenCalledWith("do not lose this"));
		expect(field.textContent).toBe("do not lose this");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("durably unlocks a typed refused steer without offering delivery retry after remount", async () => {
		const sessionId = "steer-definitive-refusal";
		const onSteer = vi.fn().mockResolvedValue({
			status: "not-accepted",
			reason: "The turn finished before this landed. Send it as a message instead.",
		});
		const first = render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
			/>,
		);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "send this normally instead");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });

		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field).toHaveTextContent("send this normally instead");
		expect(screen.queryByRole("button", { name: "Retry message safely" })).not.toBeInTheDocument();
		const restored = readChatSessionDraft(sessionId);
		expect(restored.composer.text).toBe("send this normally instead");
		expect(restored.composer.delivery).toBeUndefined();

		first.unmount();
		render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
			/>,
		);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent(
			"send this normally instead",
		);
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "true");
		expect(screen.queryByRole("button", { name: "Retry message safely" })).not.toBeInTheDocument();
		expect(onSteer).toHaveBeenCalledTimes(1);
	});

	it("restores an unresolved steer and retries with its original client id", async () => {
		const sessionId = "steer-stable-retry";
		const onSteer = vi
			.fn()
			.mockRejectedValueOnce(new Error("outcome unknown"))
			.mockResolvedValueOnce(undefined);
		const first = render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
			/>,
		);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "persist this steer");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		const clientMessageId = onSteer.mock.calls[0]?.[2];
		expect(clientMessageId).toEqual(expect.any(String));
		first.unmount();

		render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
			/>,
		);
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute(
			"contenteditable",
			"false",
		);
		await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(2));
		expect(onSteer.mock.calls[1]?.[2]).toBe(clientMessageId);
		await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent(""));
	});

	it("warns before explicitly abandoning uncertain steer recovery across a remount", async () => {
		const sessionId = "steer-explicit-abandon";
		const incarnation = "2026-08-26T10:00:00.000Z";
		const onSteer = vi.fn().mockRejectedValue(new Error("outcome unknown"));
		const props = {
			onSend: vi.fn(),
			onSteer,
			canSteer: true,
			willQueue: true,
			draftSessionId: sessionId,
			draftSessionIncarnation: incarnation,
		};
		const first = render(<ChatComposer {...props} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "possibly delivered guidance");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });

		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent(
				"may already have received this guidance",
			),
		);
		expect(screen.getByRole("alert")).toHaveTextContent("may duplicate it");
		expect(field).toHaveAttribute("contenteditable", "false");
		first.unmount();

		render(<ChatComposer {...props} />);
		const restored = screen.getByLabelText("Message the agent");
		expect(restored).toHaveTextContent("possibly delivered guidance");
		expect(restored).toHaveAttribute("contenteditable", "false");
		expect(onSteer).toHaveBeenCalledTimes(1);

		await userEvent.click(screen.getByRole("button", { name: "Abandon recovery" }));

		await waitFor(() => expect(restored).toHaveAttribute("contenteditable", "true"));
		expect(restored).toHaveTextContent("possibly delivered guidance");
		expect(onSteer).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("button", { name: "Retry message safely" })).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("may already have been delivered");
		const draft = readChatSessionDraft({ sessionId, incarnation });
		expect(draft.composer.text).toBe("possibly delivered guidance");
		expect(draft.composer.delivery).toBeUndefined();
	});

	it("tells the workspace when abandoning recovery lets the held delivery go", async () => {
		const sessionId = "steer-abandon-notifies";
		const incarnation = "2026-08-26T10:00:00.000Z";
		const onUnsentChange = vi.fn();
		render(<ChatComposer onSend={vi.fn()} onSteer={vi.fn().mockRejectedValue(new Error("outcome unknown"))} canSteer willQueue draftSessionId={sessionId} draftSessionIncarnation={incarnation} onUnsentChange={onUnsentChange} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "possibly delivered guidance");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await screen.findByRole("button", { name: "Abandon recovery" });
		const before = onUnsentChange.mock.calls.length;
		await userEvent.click(screen.getByRole("button", { name: "Abandon recovery" }));
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(onUnsentChange.mock.calls.length).toBeGreaterThan(before);
	});

	it.each([false, true])("keeps live steer completion owned until its response settles (response lost: %s)", async (responseLost) => {
		const sessionId = `steer-live-snapshot-${responseLost}`;
		const pending = deferred<void>();
		const onSteer = vi.fn(async () => {
			await pending.promise;
			if (responseLost) throw new Error("response lost");
		});
		const props = {
			onSend: vi.fn().mockResolvedValue(undefined),
			onSteer,
			canSteer: true,
			willQueue: true,
			draftSessionId: sessionId,
		};
		const view = render(<ChatComposer {...props} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "steer exactly once");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSteer).toHaveBeenCalledOnce());
		const clientMessageId = readChatSessionDraft(sessionId).composer.delivery!.clientMessageId;

		view.rerender(<ChatComposer {...props} acceptedClientMessageIds={new Set([clientMessageId])} />);
		expect(field).toHaveAttribute("contenteditable", "false");
		expect(readChatSessionDraft(sessionId).composer.delivery?.state).toBe("dispatching");
		await act(async () => pending.resolve());

		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
		expect(onSteer).toHaveBeenCalledOnce();
	});

	it("reconciles a restored steer from the daemon snapshot without redispatch", async () => {
		const sessionId = "steer-snapshot-reconciliation";
		const onSteer = vi.fn().mockRejectedValue(new Error("response lost"));
		const first = render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
			/>,
		);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "snapshot-confirmed steer");
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		const clientMessageId = onSteer.mock.calls[0]?.[2] as string;
		first.unmount();

		render(
			<ChatComposer
				onSend={vi.fn()}
				onSteer={onSteer}
				canSteer
				willQueue
				draftSessionId={sessionId}
				acceptedClientMessageIds={new Set([clientMessageId])}
			/>,
		);
		await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent(""));
		expect(onSteer).toHaveBeenCalledTimes(1);
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
	});

	it("clears a restored send the chat already holds, without the restart notice", async () => {
		const sessionId = "send-snapshot-reconciliation";
		// The answer is lost, as when the app restarts mid-send.
		const onSend = vi.fn().mockRejectedValue(new Error("response lost"));
		const first = render(<ChatComposer parkUnsentSends={false} onSend={onSend} draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "sent before the restart");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery?.state).toBe("dispatching"));
		const clientMessageId = onSend.mock.calls[0]?.[2] as unknown as string;
		first.unmount();

		render(<ChatComposer parkUnsentSends={false} onSend={onSend} draftSessionId={sessionId} acceptedClientMessageIds={new Set([clientMessageId])} />);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("");
		expect(screen.queryByText(/wasn.t confirmed before Chat restarted/)).not.toBeInTheDocument();
		expect(onSend).toHaveBeenCalledTimes(1);
	});
});

/* ---- slash commands ------------------------------------------------------ */

describe("slash commands", () => {
	// A bare slash is a tree: Skills is a group, Orchestrator's features sit beside it.
	it("opens the skill menu on a leading slash as a tree", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		expect(screen.getByRole("listbox")).toBeTruthy();
		const [skills] = screen.getAllByRole("option");
		expect(skills?.textContent).toMatch(/^Skills/);
		expect(skills).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByRole("option", { name: /^Browser/ })).toBeInTheDocument();
		// → opens Skills: a back row, then each skill.
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getAllByRole("option")).toHaveLength(SKILLS.length + 1);
		expect(screen.getByRole("option", { name: /^Ship/ })).toBeInTheDocument();
		// ← goes back with Skills highlighted again.
		await userEvent.keyboard("{ArrowLeft}");
		expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
		expect(field.textContent).toBe("/");
	});

	it("offers canvas on local sessions and leaves computer use out unless turned on", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		expect(screen.getByRole("option", { name: /^Canvas/ })).toBeInTheDocument();
		expect(screen.queryByRole("option", { name: /^Computer use/ })).toBeNull();
	});

	it("leaves canvas out of the tree on remote sessions", async () => {
		const { field } = renderComposer({ skills: SKILLS, remoteHost: true });
		await typeInComposer(field, "/");
		expect(screen.queryByRole("option", { name: /^Canvas/ })).toBeNull();
	});

	it("leaves canvas out of the tree on Cloud sessions", async () => {
		const { field } = renderComposer({ skills: SKILLS, cloud: true });
		await typeInComposer(field, "/");
		expect(screen.queryByRole("option", { name: /^Canvas/ })).toBeNull();
	});

	it("labels no row with where it came from", async () => {
		const { field } = renderComposer({
			skills: [
				{ name: "built-in", displayName: "built-in", source: "agent" },
				{ name: "compact", displayName: "compact", source: "ao" },
			],
		});
		await typeInComposer(field, "/");
		await userEvent.keyboard("{ArrowRight}");

		expect(screen.queryByText("agent", { exact: true })).toBeNull();
		expect(screen.queryByText("Orchestrator", { exact: true })).toBeNull();
	});

	it("filters as the user types", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		const options = screen.getAllByRole("option");
		expect(options).toHaveLength(3);
		expect(options[0]?.textContent).toMatch(/^Review.*pull request/);
		expect(options[1]?.textContent).toMatch(/^ReviewLook it over/);
		expect(options[2]?.textContent).toMatch(/^Code Review/);
	});

	// The whole point of gating on the provider's answer: with nothing to offer,
	// the menu must not appear and the slash must behave like a character.
	it("leaves the slash an ordinary character when the provider reported no skills", async () => {
		const { onSend, field } = renderComposer({ skills: [] });
		await typeInComposer(field, "/rev");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(field.textContent).toBe("/rev");
		// And Enter still sends, rather than being consumed by a menu that is not there.
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("/rev");
	});

	// While the agent's list is still on its way, `/` says so instead of looking broken.
	it("says the skills are loading, without taking Enter, while they are on their way", async () => {
		const { onSend, field } = renderComposer({ skills: [], skillsLoading: true });
		await typeInComposer(field, "/rev");
		expect(screen.getByText("Loading skills…")).toBeInTheDocument();
		// A note, not a row: nothing to pick, so Enter still sends.
		expect(screen.queryByRole("option")).toBeNull();
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("/rev");
	});

	it("shows the loading note under the commands that already match", async () => {
		const { field } = renderComposer({ skills: SKILLS, skillsLoading: true });
		await typeInComposer(field, "/");
		expect(screen.getByRole("option", { name: /^Skills/ })).toBeInTheDocument();
		expect(screen.getByText("Loading skills…")).toBeInTheDocument();
	});

	it("closes the loading note with Escape", async () => {
		const { field } = renderComposer({ skills: [], skillsLoading: true });
		await typeInComposer(field, "/");
		expect(screen.getByText("Loading skills…")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByText("Loading skills…")).toBeNull();
	});

	it("closes the skills failure note with Escape and keeps the key from stopping the turn", async () => {
		const { field } = renderComposer({ skills: [], skillsFailed: true });
		await typeInComposer(field, "/zzzz");
		expect(screen.getByText("Couldn't load this session's skills.")).toBeInTheDocument();
		const reachedPage = vi.fn();
		document.addEventListener("keydown", reachedPage);
		try {
			await userEvent.keyboard("{Escape}");
		} finally {
			document.removeEventListener("keydown", reachedPage);
		}
		expect(screen.queryByText("Couldn't load this session's skills.")).toBeNull();
		expect(reachedPage).not.toHaveBeenCalled();
	});

	it("says why the skills failed, without a spinner, and asks again from Retry", async () => {
		const onRetrySkills = vi.fn();
		const { field } = renderComposer({ skills: [], skillsFailed: true, skillsError: "The session is busy or still starting.", onRetrySkills });
		await typeInComposer(field, "/");
		const note = screen.getByRole("status");
		expect(note).toHaveTextContent("Couldn't load this session's skills. The session is busy or still starting.");
		expect(within(note).queryByRole("button")).toBeNull();
		expect(note.parentElement?.querySelector(".animate-spin")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(onRetrySkills).toHaveBeenCalledTimes(1);
	});

	it("says the files are loading on the first @, and closes with Escape", async () => {
		const { field } = renderComposer({ filePaths: [], filePathsLoading: true });
		await typeInComposer(field, "@src");
		expect(screen.getByText("Loading files…")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByText("Loading files…")).toBeNull();
	});

	it("opens on a slash after existing text", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "look here /rev");
		expect(screen.getByRole("listbox")).toBeInTheDocument();
		expect(screen.getByRole("option", { name: /^ReviewLook it over/ })).toBeInTheDocument();
	});

	it("moves the highlight with the arrow keys and wraps", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");

		const selected = () =>
			screen.getAllByRole("option").findIndex((node) => node.getAttribute("aria-selected") === "true");
		expect(selected()).toBe(0);
		await userEvent.keyboard("{ArrowDown}");
		expect(selected()).toBe(1);
		await userEvent.keyboard("{ArrowUp}{ArrowUp}");
		expect(selected()).toBe(screen.getAllByRole("option").length - 1);
	});

	it("does not let mouse movement change keyboard selection", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		await userEvent.keyboard("{ArrowDown}");
		fireEvent.mouseEnter(screen.getAllByRole("option")[0]!);

		const selected = screen
			.getAllByRole("option")
			.findIndex((node) => node.getAttribute("aria-selected") === "true");
		expect(selected).toBe(1);
	});

	it("returns to the first result when the search changes", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		await userEvent.keyboard("{ArrowDown}{ArrowDown}");
		await typeInComposer(field, "r");

		const selected = screen
			.getAllByRole("option")
			.findIndex((node) => node.getAttribute("aria-selected") === "true");
		expect(selected).toBe(0);
	});

	it("does not force-scroll when filtering keeps the visible first result selected", async () => {
		const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		scrollIntoView.mockClear();
		await typeInComposer(field, "r");

		expect(scrollIntoView).not.toHaveBeenCalled();
		scrollIntoView.mockRestore();
	});

	it.each(["Enter", "Tab"])("finds /btw through /side and completes with %s before sending the prompt", async key => {
		const {onSend,field}=renderComposer({skills:[{name:"btw",displayName:"btw",description:"Open a new side chat",source:"AO"}]});
		await typeInComposer(field,"/side");
		expect(screen.getByRole("option",{name: /^BTW/})).toBeInTheDocument();
		expect(screen.queryByRole("option",{name: /^Side/})).not.toBeInTheDocument();
		await userEvent.keyboard(`{${key}}`);
		expect(composerWireText(field)).toBe("/btw ");
		expect(onSend).not.toHaveBeenCalled();
		await typeInComposer(field,"explain this");
		await userEvent.keyboard("{Enter}");
		await waitFor(()=>expect(onSend).toHaveBeenCalledWith(expect.stringContaining("/btw explain this")));
	});
	it("can still select the same-named skill below the built-in", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard("{ArrowDown}{Enter}");

		expect(onSend).not.toHaveBeenCalled();
		const token = field.querySelector('[data-composer-token="skill"]');
		expect(token).toHaveTextContent("/review");
		expect(token).toHaveClass("text-logo-accent-text");
		expect(token).not.toHaveClass("text-accent");
		expect(field.textContent).toBe("/review ");
		// The trigger is finished, so the menu closes rather than re-filtering what was
		// just inserted.
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("inserts instead of sending when Enter follows typing before React rerenders", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeAndPressInLexicalEditor(field, "/rev", "Enter");

		expect(onSend).not.toHaveBeenCalled();
		await waitFor(() => {
			expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("Review");
		});
		expect(field.querySelectorAll('[data-composer-token="skill"]')).toHaveLength(1);
	});

	it("does not complete or send when Enter confirms IME composition", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		fireEvent.keyDown(field, { key: "Enter", isComposing: true });

		expect(onSend).not.toHaveBeenCalled();
		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
	});

	it("does not auto-complete an exact skill during IME composition", async () => {
		const onSend = vi.fn();
		const view = render(<ChatComposer onSend={onSend} skills={[]} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "/ship");
		fireEvent.compositionStart(field);
		view.rerender(<ChatComposer onSend={onSend} skills={SKILLS} />);

		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		fireEvent.compositionEnd(field);

		await waitFor(() => {
			expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/ship");
		});
	});

	it("keeps Shift+Enter as a newline while the skill menu is open", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");

		expect(onSend).not.toHaveBeenCalled();
		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		expect(composerWireText(field)).toBe("/rev\n");
	});

	it("turns a fully typed unambiguous skill into a chip and closes the menu", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/ship");

		await waitFor(() => {
			expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/ship");
		});
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("keeps an exact skill editable when it prefixes another skill", async () => {
		const { field } = renderComposer({
			skills: [
				{ name: "review", displayName: "review", source: "user" },
				{ name: "review-pr", displayName: "review-pr", source: "user" },
			],
		});
		await typeInComposer(field, "/review");

		expect(field.querySelector('[data-composer-token="skill"]')).toBeNull();
		expect(screen.getByRole("listbox")).toBeInTheDocument();
		await typeInComposer(field, "-pr");
		await waitFor(() => {
			expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/review-pr");
		});
	});

	it("does not duplicate existing whitespace after an accepted completion", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/shi x");
		await placeLexicalCaret(field, 4);
		await userEvent.keyboard("{Enter}");

		expect(composerWireText(field)).toBe("/ship x");
	});

	it("keeps /review selectable and sends the built-in instruction by default", async () => {
		const { onSend, field } = renderComposer({
			skills: [...SKILLS, { name: "rev", displayName: "rev", source: "user" }],
		});
		await typeInComposer(field, "/rev");
		await typeInComposer(field, "iew");
		expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
		await userEvent.keyboard("{Enter}{Enter}");

		expect(onSend).toHaveBeenCalledWith("Start Orchestrator's built-in review of this session's pull request.");
	});

	it("sends a skill chip as its plain slash command", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard("{ArrowDown}{Enter}{Enter}");

		expect(onSend).toHaveBeenCalledWith("/review");
	});

	it("inserts on Tab as well", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/ship");
		await userEvent.keyboard("{Tab}");
		expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/ship");
		expect(field.textContent).toBe("/ship ");
	});

	it("closes on Escape and leaves the typed text alone", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(field.textContent).toBe("/rev");
	});

	// After a dismissal the composer must behave like a plain field again, or Enter
	// would appear to do nothing.
	it("sends on Enter after the menu was dismissed", async () => {
		const { onSend, field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/rev");
		await userEvent.keyboard("{Escape}");
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("/rev");
	});

	it("selects with the mouse", async () => {
		const { field } = renderComposer({ skills: SKILLS });
		await typeInComposer(field, "/");
		await userEvent.click(screen.getByText("Skills"));
		await userEvent.click(screen.getByText("Ship"));
		expect(field.querySelector('[data-composer-token="skill"]')).toHaveTextContent("/ship");
	});

	describe("/model", () => {
		// Stands in for the settings row's model menu: openComposerModelPicker
		// opens it with an Enter keydown, which a Radix trigger answers.
		function renderWithModelMenu(props: Partial<Parameters<typeof ChatComposer>[0]> = {}) {
			const opened = vi.fn();
			const rendered = renderComposer({
				skills: SKILLS,
				settings: (
					<button type="button" data-shortcut-target="model-picker" onKeyDown={(event) => { if (event.key === "Enter") opened(); }}>
						Opus 5.5
					</button>
				),
				...props,
			});
			return { ...rendered, opened };
		}

		it("opens the model menu on Enter instead of sending", async () => {
			const { field, onSend, opened } = renderWithModelMenu();
			await typeInComposer(field, "/model");
			// Typing the name only selects it; the menu waits for Enter.
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(opened).not.toHaveBeenCalled();

			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(opened).toHaveBeenCalledOnce());
			expect(onSend).not.toHaveBeenCalled();
			expect(composerWireText(field)).toBe("");
		});

		it("still opens the menu when /model is sent with the suggestions dismissed", async () => {
			const sessionId = "model-command-dismissed";
			const { field, onSend, opened } = renderWithModelMenu({ draftSessionId: sessionId });
			await typeInComposer(field, "/model");
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe("/model"));
			await userEvent.keyboard("{Escape}");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(opened).toHaveBeenCalledOnce());
			expect(onSend).not.toHaveBeenCalled();
			expect(composerWireText(field)).toBe("");
			// The saved draft is cleared too, so /model does not return on remount.
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.text).toBe(""));
		});

		it("still opens the menu instead of steering when steer is the default", async () => {
			useUiStore.getState().setChatFollowUpMode("steer");
			const onSteer = vi.fn().mockResolvedValue(undefined);
			const { field, onSend, opened } = renderWithModelMenu({ willQueue: true, canSteer: true, onSteer });
			await typeInComposer(field, "/model");
			await userEvent.keyboard("{Escape}");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(opened).toHaveBeenCalledOnce());
			expect(onSteer).not.toHaveBeenCalled();
			expect(onSend).not.toHaveBeenCalled();
			expect(composerWireText(field)).toBe("");
		});

		it("leaves /model as text in a queued message being edited", async () => {
			const onSend = vi.fn();
			const opened = vi.fn();
			render(
				<ChatComposer
					onSend={onSend}
					skills={SKILLS}
					editingQueuedTurnId="queued-model"
					draftSeed={{ id: "queued-model", text: "/model" }}
					settings={<button type="button" data-shortcut-target="model-picker" onKeyDown={(event) => { if (event.key === "Enter") opened(); }}>Opus 5.5</button>}
				/>,
			);
			fireEvent.submit(screen.getByLabelText("Message the agent").closest("form")!);
			await waitFor(() => expect(onSend).toHaveBeenCalledWith("/model", undefined, undefined, []));
			expect(opened).not.toHaveBeenCalled();
		});

		it.each(["Enter", "Tab"])("is not AO's while a queued message is edited (%s)", async (key) => {
			const { field, onSend, opened } = renderWithModelMenu({
				editingQueuedTurnId: "queued-model-key",
				draftSeed: { id: "queued-model-key", text: "" },
			});
			await typeInComposer(field, "/mod");
			expect(screen.queryAllByRole("option").some((option) => /^Model/.test(option.textContent ?? ""))).toBe(false);
			await typeInComposer(field, "el");
			await userEvent.keyboard(`{${key}}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(opened).not.toHaveBeenCalled();
			if (key === "Enter") await waitFor(() => expect(onSend).toHaveBeenCalledWith("/model", undefined, undefined, []));
			else expect(composerWireText(field)).toBe("/model");
		});

		const unusableMenus = {
			"a settings row with no model menu": <span>Context 12%</span>,
			"a disabled model menu": <button type="button" disabled data-shortcut-target="model-picker">Opus 5.5</button>,
		};
		it.each(Object.entries(unusableMenus))("keeps /model in the box with %s", async (_, settings) => {
			const { field, onSend } = renderComposer({ skills: SKILLS, settings });
			await typeInComposer(field, "/mod");
			expect(screen.queryAllByRole("option").some((option) => /^Model/.test(option.textContent ?? ""))).toBe(false);
			await typeInComposer(field, "el");
			await userEvent.keyboard("{Escape}");
			await userEvent.keyboard("{Enter}");
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(onSend).not.toHaveBeenCalled();
			expect(composerWireText(field)).toBe("/model");
		});

		it("replaces an agent's own /model with AO's", async () => {
			const { field } = renderWithModelMenu({
				skills: [...SKILLS, { name: "model", displayName: "model", description: "Set the AI model", source: "agent" }],
			});
			await typeInComposer(field, "/mode");
			const options = screen.getAllByRole("option").filter((option) => /^Model/.test(option.textContent ?? ""));
			expect(options).toHaveLength(1);
			expect(options[0]?.textContent).toContain("Choose the agent, model and effort");
		});

		it("is not offered where the composer has no model menu", async () => {
			const { field } = renderComposer({ skills: SKILLS });
			await typeInComposer(field, "/");
			expect(screen.getAllByRole("option").some((option) => /^Model/.test(option.textContent ?? ""))).toBe(false);
		});
	});
});

/* ---- file mentions ------------------------------------------------------- */

describe("file mentions", () => {
	it("opens the file menu on an at-sign", async () => {
		const { field } = renderComposer({ filePaths: FILES });
		await typeInComposer(field, "@chat");
		const options = screen.getAllByRole("option");
		// Both files whose name starts with "chat" match; neither AGENTS.md does.
		expect(options).toHaveLength(2);
		// The row reads as a file name plus where it lives, not as one long path.
		expect(options[0]?.textContent).toContain("chat.go");
		expect(options[0]?.textContent).toContain("backend/internal/ports");
	});

	// The label is a name; what the agent has to resolve is the whole path.
	it("inserts the full path, without the sigil", async () => {
		const { field } = renderComposer({ filePaths: FILES });
		await typeInComposer(field, "look at @ChatComposer");
		await userEvent.keyboard("{Enter}");
		const token = field.querySelector('[data-composer-token="file"]');
		expect(token).toHaveTextContent("ChatComposer.tsx");
		expect(token).toHaveAttribute(
			"data-value",
			"frontend/src/renderer/components/chat/ChatComposer.tsx",
		);
	});

	it("inserts a file instead of sending when Enter follows typing before React rerenders", async () => {
		const { onSend, field } = renderComposer({ filePaths: FILES });
		await typeAndPressInLexicalEditor(field, "@chat", "Enter");

		expect(onSend).not.toHaveBeenCalled();
		await waitFor(() => {
			expect(field.querySelector('[data-composer-token="file"]')).toHaveAttribute(
				"data-value",
				"backend/internal/ports/chat.go",
			);
		});
		expect(field.querySelectorAll('[data-composer-token="file"]')).toHaveLength(1);
	});

	it("keeps Shift+Enter as a newline while the file menu is open", async () => {
		const { onSend, field } = renderComposer({ filePaths: FILES });
		await typeInComposer(field, "@chat");
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");

		expect(onSend).not.toHaveBeenCalled();
		expect(field.querySelector('[data-composer-token="file"]')).toBeNull();
		expect(composerWireText(field)).toBe("@chat\n");
	});

	it("sends the inserted path verbatim", async () => {
		const { onSend, field } = renderComposer({ filePaths: FILES });
		await typeInComposer(field, "@chat.go");
		await userEvent.keyboard("{Enter}");
		await userEvent.keyboard("{Enter}");
		expect(onSend).toHaveBeenCalledWith("backend/internal/ports/chat.go");
	});

	it("quotes a completed path containing spaces in the agent-facing text", async () => {
		const { onSend, field } = renderComposer({ filePaths: ["docs/product notes.md"] });
		await typeInComposer(field, "read @notes");
		await userEvent.keyboard("{Enter}{Enter}");

		expect(field.querySelector('[data-composer-token="file"]')).not.toBeInTheDocument();
		expect(onSend).toHaveBeenCalledWith('read "docs/product notes.md"');
	});

	it("leaves the at-sign ordinary when there are no paths", async () => {
		const { field } = renderComposer({ filePaths: [] });
		await typeInComposer(field, "@chat");
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(field.textContent).toBe("@chat");
	});

	// A Cloud folder's entries arrive after it opens; Enter must then pick the first, not go back.
	it("lands on a folder's first entry once its listing arrives", async () => {
		const onSend = vi.fn();
		const view = render(<ChatComposer onSend={onSend} filePaths={["README.md", "src/"]} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInComposer(field, "@");
		await userEvent.keyboard("{ArrowRight}");
		await userEvent.keyboard("{ArrowRight}");
		expect(screen.getAllByRole("option")).toHaveLength(1);
		view.rerender(<ChatComposer onSend={onSend} filePaths={["src/App.tsx"]} />);
		await waitFor(() => expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true"));
		expect(screen.getAllByRole("option")[1]?.textContent).toContain("App.tsx");
	});

	it("says so when the worktree list was capped", async () => {
		const { field } = renderComposer({ filePaths: FILES, filePathsTruncated: true });
		await typeInComposer(field, "@");
		expect(screen.getByText("Part of a large worktree")).toBeTruthy();
	});
});

/* ---- attachments --------------------------------------------------------- */

describe("attachments", () => {
	// A control that cannot deliver must not be drawn: the fixture preview has no
	// worktree to write into.
	it("offers no attach control when there is nowhere to put the bytes", () => {
		renderComposer();
		expect(screen.queryByLabelText("Attach a file")).toBeNull();
	});

	it("offers the attach control when staging is wired", () => {
		renderComposer({ onStageAttachments: vi.fn() });
		expect(screen.getByLabelText("Attach a file")).toBeTruthy();
	});

	it("holds pasted files without a workspace and sends their bytes with the message", async () => {
		const { onSend, field } = renderComposer({ draftSessionId: "composer-held-attachments", holdAttachments: true });
		expect(screen.getByLabelText("Attach a file")).toBeTruthy();
		await typeInComposer(field, "what is this");
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png"), textFile()]) });
		await screen.findByLabelText("Remove notes.txt");
		expect(screen.getByLabelText("Remove a.png")).toBeTruthy();

		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		const [text, files] = onSend.mock.calls[0] ?? [];
		expect(text).toBe("what is this");
		expect(files).toEqual([
			{ mimeType: "image/png", data: expect.any(String), name: "a.png" },
			{ mimeType: "text/plain", data: btoa("hello"), name: "notes.txt" },
		]);
	});

	// A draft keeps its files when it moves to a chat that cannot take them (a
	// new task's Cloud standalone agent): they stay as chips with that chat's
	// reason, and nothing is sent until they are removed.
	it("keeps files a chat cannot take as chips with its reason, sending nothing until they are removed", async () => {
		const reason = "Files can't start a standalone agent. Remove them to continue.";
		const held = renderComposer({ draftSessionId: "composer-files-refused", holdAttachments: true });
		fireEvent.paste(held.field, { clipboardData: clipboardData([textFile()]) });
		await screen.findByLabelText("Remove notes.txt");
		cleanup();
		const { onSend, field } = renderComposer({ draftSessionId: "composer-files-refused", attachmentsRefusal: reason });
		await screen.findByLabelText("Remove notes.txt");
		expect(screen.getByText(reason)).toBeTruthy();
		await typeInComposer(field, "start without the file");
		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
		expect(screen.queryByText("The files are not durably available. Nothing was sent.")).toBeNull();
		await userEvent.click(screen.getByLabelText("Remove notes.txt"));
		await waitFor(() => expect(screen.queryByText(reason)).toBeNull());
		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toBe("start without the file");
	});

	// A send whose answer was lost keeps its identity and its files until its
	// outcome is known: a chat that takes no new files does not hold back its
	// retry, which goes with the same id and the same files, and says nothing
	// about files while that send is pending.
	it("retries a pending send with its files even where new files are refused", async () => {
		const reason = "Files can't start a standalone agent. Remove them to continue.";
		const sessionId = "composer-files-pending-retry";
		const onSend = vi.fn().mockRejectedValueOnce(new Error("response lost")).mockResolvedValue(undefined);
		const first = render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} holdAttachments onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "read this file");
		fireEvent.paste(field, { clipboardData: clipboardData([textFile()]) });
		await screen.findByLabelText("Remove notes.txt");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(screen.getByRole("button", { name: "Retry message safely" })).toBeEnabled());
		first.unmount();
		render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} holdAttachments attachmentsRefusal={reason} onSend={onSend} />);
		await screen.findByLabelText("Remove notes.txt");
		expect(screen.queryByText(reason)).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
		expect(onSend.mock.calls[1]?.[1]).toEqual([{ mimeType: "text/plain", data: btoa("hello"), name: "notes.txt" }]);
	});

	it("keeps held file bytes available after a definitive send rejection", async () => {
		const onSend = vi.fn()
			.mockRejectedValueOnce(Object.assign(new Error("Agent not installed"), { code: "TASK_CREATE_FAILED" }))
			.mockResolvedValue(undefined);
		const { field } = renderComposer({ draftSessionId: "composer-held-retry", holdAttachments: true, onSend });
		await typeInComposer(field, "read this file");
		fireEvent.paste(field, { clipboardData: clipboardData([textFile()]) });
		await screen.findByLabelText("Remove notes.txt");
		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		await screen.findByText("Agent not installed");

		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[1]).toEqual([
			{ mimeType: "text/plain", data: btoa("hello"), name: "notes.txt" },
		]);
	});

	it("shows a removable chip per pasted image", async () => {
		const { field } = renderComposer({
			onStageAttachments: vi.fn().mockResolvedValue([
				".ao/attachments/attachment-a.png",
				".ao/attachments/attachment-b.png",
			]),
		});
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png"), png("b.png")]) });

		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
		expect(screen.getByLabelText("Remove a.png")).toBeTruthy();

		await userEvent.click(screen.getByLabelText("Remove a.png"));
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
	});

	it("shows image-only pastes once in the attachment strip", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-a.png", ".ao/attachments/attachment-b.png"]);
		const { field } = renderComposer({ onStageAttachments: stage });
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png"), png("b.png")]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
		expect(field.querySelector('[data-composer-token="image"]')).toBeNull();
		expect(field.textContent).toBe("");
	});

	it("attaches clipboard-history image items without dropping their accompanying text", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-history.png"]);
		const { field } = renderComposer({ onStageAttachments: stage });
		const image = png("history.png");
		fireEvent.paste(field, {
			clipboardData: {
				files: [],
				items: [{ kind: "file", type: "image/png", getAsFile: () => image }],
				getData: (type: string) => type === "text/plain" ? "inspect this" : "",
			},
		});
		await waitFor(() => expect(stage).toHaveBeenCalledWith(
			[expect.objectContaining({ name: "history.png", mimeType: "image/png" })],
			expect.anything(),
		));
		await waitFor(() => expect(composerWireText(field)).toContain("inspect this"));
	});

	it("keeps the selected draft text when an image is attached", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-a.png"]);
		const { field } = renderComposer({ onStageAttachments: stage });
		await typeInComposer(field, "keep this draft");
		await selectFirstLineText(field);
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });

		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());
		expect(composerWireText(field)).toContain("keep this draft");
	});

	it("places a pasted image inline at the caret and drops it with its attachment", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-a.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage });
		await typeInComposer(field, "compare");
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });

		const chip = await waitFor(() => {
			const node = field.querySelector('[data-composer-token="image"]');
			expect(node).not.toBeNull();
			return node as HTMLElement;
		});
		expect(chip).toHaveTextContent("Image 1");
		expect(chip).toHaveAttribute("title", "a.png");
		expect(field.textContent).toBe("compare Image 1 ");

		await userEvent.click(screen.getByLabelText("Remove a.png"));
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).toBeNull());
		expect(field.textContent?.trimEnd()).toBe("compare");
		expect(onSend).not.toHaveBeenCalled();
	});

	// Staging can be slow: the chip holds the paste position while the user types on,
	// and Enter during staging still sends the chip the user saw.
	it("keeps a slow image where it was pasted and sends it when Enter beats staging", async () => {
		let finishStaging!: (paths: string[]) => void;
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { finishStaging = resolve; }));
		const { onSend, field } = renderComposer({ onStageAttachments: stage });
		await typeInComposer(field, "make");
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });
		expect(field.querySelector('[data-composer-token="image-pending"]')).not.toBeNull();
		await typeInComposer(field, "shorter");
		await waitFor(() => expect(stage).toHaveBeenCalledTimes(1));

		await userEvent.keyboard("{Enter}");
		finishStaging([".ao/attachments/attachment-a.png"]);

		await waitFor(() => expect(onSend).toHaveBeenCalledWith(
			"make .ao/attachments/attachment-a.png shorter\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-a.png",
		));
	});

	it("sends a staged path the user typed exactly as written", async () => {
		const { onSend, field } = renderComposer({ onStageAttachments: vi.fn() });
		await typeInComposer(field, "No, look at .ao/attachments/attachment-old.png again");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("No, look at .ao/attachments/attachment-old.png again"));
	});

	it("does not send a chip that undo restored after its image was removed", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-a.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage });
		await typeInComposer(field, "look");
		fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });
		await screen.findByLabelText("Remove a.png");
		await userEvent.click(screen.getByLabelText("Remove a.png"));
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).toBeNull());

		await userEvent.click(field);
		await userEvent.keyboard("{Control>}z{/Control}");
		await waitFor(() => expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull());
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toBe("look");
	});

	it("ignores a paste that carries no file", async () => {
		const { field } = renderComposer({ onStageAttachments: vi.fn() });
		fireEvent.paste(field, { clipboardData: clipboardData([]) });
		await waitFor(() => expect(screen.queryByRole("listitem")).toBeNull());
	});

	// The chip has to mean something: the bytes get written and the message names
	// the path the agent can open.
	it("stages the image and names the returned path in the message", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-ab12cd34ef.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage });

		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));

		await typeInComposer(field, "what is wrong here");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(stage).toHaveBeenCalledTimes(1));
		expect(stage.mock.calls[0]?.[0]).toEqual([
			{ mimeType: "image/png", data: expect.any(String), name: "shot.png" },
		]);
		await waitFor(() =>
			expect(onSend).toHaveBeenCalledWith(
				// Pasting into an empty draft names the image only in the attachment block.
				"what is wrong here\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-ab12cd34ef.png",
			),
		);
		// Consumed, so the next message does not silently resend them.
		await waitFor(() => expect(screen.queryByRole("listitem")).toBeNull());
	});

	it("sends an image with no words, since the reference block carries the request", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-1.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage });

		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
		// Sent from the field with no text typed at all.
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toBe(
			"Attached files (read these files in the workspace):\n- .ao/attachments/attachment-1.png",
		);
	});

	it.each([false, true])("retries an ordinary send with the same ID and native bytes after a lost response (restart: %s)", async (restart) => {
		const sessionId = `composer-native-retry-${restart}`;
		const stage = vi.fn().mockResolvedValue([".ao/attachments/native-retry.png"]);
		const onSend = vi.fn().mockRejectedValueOnce(new Error("network request never arrived")).mockResolvedValue(undefined);
		let view = render(<ChatComposer parkUnsentSends={false} onSend={onSend} draftSessionId={sessionId} nativeImages onStageAttachments={stage} />);
		let field = screen.getByLabelText("Message the agent");
		fireEvent.paste(field, { clipboardData: clipboardData([png("native-retry.png")]) });
		await screen.findByLabelText("Remove native-retry.png");
		await typeInComposer(field, "inspect this image");
		fireEvent.keyDown(field, { key: "Enter" });
		await screen.findByRole("button", { name: "Retry message safely" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		const first = onSend.mock.calls[0];
		expect(first?.[1]).toEqual([{ mimeType: "image/png", data: "iVBORw==" }]);
		expect(first?.[2]).toEqual(expect.any(String));
		expect(getChatDraftBoundaries(sessionId)).toEqual([]);

		const response = new Response();
		vi.spyOn(response, "blob").mockResolvedValue(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
		try {
			if (restart) {
				view.unmount();
				purgeFileAttachmentsForSession(sessionId);
				view = render(<ChatComposer parkUnsentSends={false} onSend={onSend} draftSessionId={sessionId} nativeImages={false} onStageAttachments={stage} />);
				field = screen.getByLabelText("Message the agent");
			}
			await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
			expect(onSend.mock.calls[1]).toEqual(first);
			await waitFor(() => expect(field.textContent).toBe(""));
			expect(stage).toHaveBeenCalledTimes(1);
			if (restart) expect(fetch).toHaveBeenCalledWith(expect.stringContaining("native-retry.png"));
		} finally {
			view.unmount();
			fetch.mockRestore();
		}
	});

	it("also sends native image bytes when the provider negotiated image prompts", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-native.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage, nativeImages: true });

		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
		await typeInComposer(field, "inspect this");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toContain(".ao/attachments/attachment-native.png");
		expect(onSend.mock.calls[0]?.[1]).toEqual([
			{ mimeType: "image/png", data: expect.any(String) },
		]);
	});

	it("sends an image above the native limit by workspace path", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/large.png"]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage, nativeImages: true });
		const largeImage = png("large.png");
		Object.defineProperty(largeImage, "size", { value: 11 * 1024 * 1024 });

		fireEvent.paste(field, { clipboardData: clipboardData([largeImage]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
		await typeInComposer(field, "inspect this");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toContain(".ao/attachments/large.png");
		expect(onSend.mock.calls[0]?.[1]).toBeUndefined();
	});

	it("counts dragged text as pasted, before the editor takes it, so a shared draft hides it", () => {
		const onDraftPaste = vi.fn();
		const { field } = renderComposer({ onDraftPaste });
		fireEvent.drop(field, { dataTransfer: { files: [], items: [], types: ["text/plain"], getData: (type: string) => type === "text/plain" ? "sk-12345" : "" } });
		expect(onDraftPaste).toHaveBeenCalledWith("sk-12345");
	});

	it("stages non-images by path without sending them as native image blocks", async () => {
		const stage = vi.fn().mockResolvedValue([
			".ao/attachments/attachment-native.png",
			".ao/attachments/notes.txt",
		]);
		const { onSend, field } = renderComposer({ onStageAttachments: stage, nativeImages: true });

		fireEvent.drop(field, {
			dataTransfer: {
				files: [png(), textFile()],
				items: [{ kind: "file" }, { kind: "file" }],
				getData: () => "",
			},
		});
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
		await typeInComposer(field, "inspect these");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toContain(".ao/attachments/notes.txt");
		expect(onSend.mock.calls[0]?.[1]).toEqual([
			{ mimeType: "image/png", data: expect.any(String) },
		]);
	});

	// A message claiming an attachment the agent cannot open is worse than a refusal.
	it("does not accept a chip when durable staging fails, and says so", async () => {
		const stage = vi.fn().mockRejectedValue(new Error("disk full"));
		const { onSend, field } = renderComposer({ onStageAttachments: stage });

		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Files couldn’t be saved. Nothing was attached.",
		);
		expect(stage).toHaveBeenCalledTimes(1);
		expect(onSend).not.toHaveBeenCalled();
		expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
		expect(field.textContent).toBe("");
	});

	it("keeps attachments after a failed send and reuses their staged paths on retry", async () => {
		const stage = vi.fn().mockResolvedValue([".ao/attachments/attachment-retry.png"]);
		const onSend = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
		render(<ChatComposer onSend={onSend} onStageAttachments={stage} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;

		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
		await typeInComposer(field, "inspect this");
		await userEvent.keyboard("{Enter}");

		expect(await screen.findByRole("alert")).toHaveTextContent("attachments were kept");
		expect(field.textContent).toBe("inspect this");
		expect(screen.getAllByRole("listitem")).toHaveLength(1);

		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(stage).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByRole("listitem")).not.toBeInTheDocument());
		expect(field.textContent).toBe("");
	});

	it("opens an attached image at full size from the strip", async () => {
		const { field } = renderComposer({
			draftSessionId: "composer-strip-image",
			onStageAttachments: vi.fn().mockResolvedValue([".ao/attachments/shot.png"]),
		});
		fireEvent.paste(field, { clipboardData: clipboardData([png()]) });
		await userEvent.click(await screen.findByRole("button", { name: "Open image: shot.png" }));
		expect(within(await screen.findByRole("dialog")).getByRole("img", { name: "shot.png" })).toBeInTheDocument();
	});

	it("labels an attached file in the strip with its type and size", async () => {
		const { field } = renderComposer({
			draftSessionId: "composer-strip-file",
			onStageAttachments: vi.fn().mockResolvedValue([".ao/attachments/notes.txt"]),
		});
		fireEvent.paste(field, { clipboardData: clipboardData([textFile()]) });
		expect(await screen.findByText("TXT · 5 B")).toBeInTheDocument();
		expect(screen.getByText("notes.txt")).toBeInTheDocument();
	});

	describe("reading an attached file", () => {
		const createObjectURL = URL.createObjectURL;
		const revokeObjectURL = URL.revokeObjectURL;
		const blobs = new Map<string, Blob>();
		const revoked: string[] = [];
		const staged = ".ao/attachments/attachment-notes.txt";
		const stagedUrl = attachmentURL("http://127.0.0.1:4000", "reader", staged);

		beforeEach(() => {
			blobs.clear();
			revoked.length = 0;
			URL.createObjectURL = (blob) => {
				const url = `blob:app/${blobs.size + 1}`;
				blobs.set(url, blob as Blob);
				return url;
			};
			URL.revokeObjectURL = (url) => void revoked.push(url);
			vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.startsWith("blob:")) return revoked.includes(url) ? new Response("", { status: 404 }) : new Response(await blobs.get(url)!.text());
				return url === `${stagedUrl}?raw=true` ? new Response("staged copy") : new Response("", { status: 404 });
			}));
		});
		afterEach(() => {
			URL.createObjectURL = createObjectURL;
			URL.revokeObjectURL = revokeObjectURL;
			vi.unstubAllGlobals();
		});

		it.each(["local", "cloud"])("keeps a drop and a picker selection behind a held paste in %s chat", async (mode) => {
			const finish = deferred<string[]>();
			const path = (letter: string) => mode === "cloud"
				? `ao-cloud-attachment:6f1c2a8e-0b1d-4c3e-9f5a-2d7e8b9c0a1${letter}/${letter}.png`
				: `.ao/attachments/image-${letter}.png`;
			const stage = vi.fn().mockReturnValueOnce(finish.promise)
				.mockResolvedValueOnce([path("b")])
				.mockResolvedValueOnce([path("c")]);
			const { field, onSend } = renderComposer({
				draftSessionId: `intake-${mode}`,
				onStageAttachments: stage,
				cloudAttachments: mode === "cloud" ? { maxBytes: 1024 } : undefined,
			});
			const files = ["a.png", "b.png", "c.png"].map(png);
			const read = FileReader.prototype.readAsDataURL;
			let release!: () => void;
			const hold = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader, blob) {
				release = () => read.call(this, blob);
			});
			try {
				fireEvent.paste(field, { clipboardData: clipboardData(files.slice(0, 1)) });
				fireEvent.drop(field, { dataTransfer: clipboardData(files.slice(1, 2)) });
				fireEvent.change(field.closest("form")!.querySelector('input[type="file"]')!, { target: { files: files.slice(2) } });
				const strip = screen.getByLabelText("Attached files");
				const sources = () => Array.from(strip.querySelectorAll("img"), (img) => img.src);
				const pending = sources();
				expect(pending).toHaveLength(3);
				pending.forEach((url, index) => expect(blobs.get(url)).toBe(files[index]));
				expect(stage).not.toHaveBeenCalled();
				release();
				await waitFor(() => expect(stage).toHaveBeenCalledOnce());
				expect(screen.getByLabelText("Send message")).toBeDisabled();
				finish.resolve([path("a")]);
				await screen.findByLabelText("Remove c.png");
				expect(sources()).toEqual(pending);
				expect(stage.mock.calls.map(([batch]) => batch[0].name)).toEqual(["a.png", "b.png", "c.png"]);
				fireEvent.keyDown(field, { key: "Enter" });
				await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
				expect(onSend.mock.calls[0]![0]).toMatch(/a\.png[\s\S]*b\.png[\s\S]*c\.png/);
			} finally {
				hold.mockRestore();
			}
		});

		it("keeps the failed drop alert and stops a waiting send when the queued selection succeeds", async () => {
			const finish = deferred<string[]>();
			const stage = vi.fn().mockReturnValueOnce(finish.promise)
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValueOnce([".ao/attachments/image-c.png"]);
			const { field, onSend } = renderComposer({ onStageAttachments: stage, cloudAttachments: { maxBytes: 1024 } });
			await typeInComposer(field, "inspect");
			fireEvent.paste(field, { clipboardData: clipboardData([png("a.png")]) });
			await waitFor(() => expect(stage).toHaveBeenCalledOnce());
			fireEvent.drop(field, { dataTransfer: clipboardData([png("b.png")]) });
			fireEvent.change(field.closest("form")!.querySelector('input[type="file"]')!, { target: { files: [png("c.png")] } });
			fireEvent.keyDown(field, { key: "Enter" });
			finish.resolve([".ao/attachments/image-a.png"]);
			await screen.findByLabelText("Remove c.png");
			await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
			expect(screen.getByRole("alert")).toHaveTextContent("b.png: offline");
			expect(screen.getByLabelText("Remove a.png")).toBeInTheDocument();
			expect(onSend).not.toHaveBeenCalled();
		});

		it("shows both pasted images before the first read, keeps the survivor through staging and drops a cancelled file", async () => {
			const finish = deferred<string[]>();
			const stage = vi.fn(() => finish.promise);
			const { field, onSend } = renderComposer({ onStageAttachments: stage, cloudAttachments: { maxBytes: 1024 } });
			const first = png("first.png");
			const second = png("second.png");
			const read = FileReader.prototype.readAsDataURL;
			let release!: () => void;
			const hold = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader, blob) {
				release = () => read.call(this, blob);
			});
			try {
				fireEvent.paste(field, { clipboardData: clipboardData([first, second]) });
				const firstSrc = screen.getByLabelText("Attaching first.png").querySelector("img")!.src;
				const secondSrc = screen.getByLabelText("Attaching second.png").querySelector("img")!.src;
				expect(blobs.get(firstSrc)).toBe(first);
				expect(blobs.get(secondSrc)).toBe(second);
				expect(stage).not.toHaveBeenCalled();
				fireEvent.click(screen.getByLabelText("Cancel attaching first.png"));
				expect(revoked).toContain(firstSrc);
				release();
				await waitFor(() => expect(stage).toHaveBeenCalledOnce());
				expect(stage).toHaveBeenCalledWith([expect.objectContaining({ name: "second.png", data: expect.any(String) })], expect.any(AbortSignal));
				expect(onSend).not.toHaveBeenCalled();
				expect(screen.getByLabelText("Attaching second.png").querySelector("img")!.src).toBe(secondSrc);
				finish.resolve(["ao-cloud-attachment:6f1c2a8e-0b1d-4c3e-9f5a-2d7e8b9c0a11/second.png"]);
				const remove = await screen.findByLabelText("Remove second.png");
				expect(remove.closest("li")!.querySelector("img")!.src).toBe(secondSrc);
				expect(revoked).not.toContain(secondSrc);
				fireEvent.click(remove);
				await waitFor(() => expect(revoked).toContain(secondSrc));
			} finally {
				hold.mockRestore();
			}
		});

		it("opens an in-memory file by click, and closing keeps the draft, the file and the caret's focus", async () => {
			const { field, onSend } = renderComposer({ draftSessionId: "reader-memory", holdAttachments: true });
			await typeInComposer(field, "read this");
			fireEvent.paste(field, { clipboardData: clipboardData([textFile()]) });
			await screen.findByRole("button", { name: "Remove notes.txt" });
			field.focus();
			await userEvent.click(screen.getByRole("button", { name: "Open notes.txt" }));
			const reader = await screen.findByRole("dialog", { name: "notes.txt" });
			expect(await within(reader).findByText("hello")).toBeInTheDocument();
			await userEvent.keyboard("{Escape}");
			await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
			await waitFor(() => expect(field).toHaveFocus());
			expect(composerWireText(field)).toBe("read this");
			expect(screen.getByRole("button", { name: "Remove notes.txt" })).toBeInTheDocument();
			expect(onSend).not.toHaveBeenCalled();
		});

		it("shows nothing of an .env file until it is opened", async () => {
			const { field } = renderComposer({ draftSessionId: "reader-secret", holdAttachments: true });
			const file = new File(["KEY=made-up"], ".env");
			const slice = vi.spyOn(file, "slice");
			fireEvent.paste(field, { clipboardData: clipboardData([file]) });
			await screen.findByRole("button", { name: "Remove .env" });
			expect(slice).not.toHaveBeenCalled();
			expect(screen.queryByText("KEY=made-up")).not.toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Open .env" }));
			expect(await within(await screen.findByRole("dialog", { name: ".env" })).findByText("KEY=made-up")).toBeInTheDocument();
		});

		it.each(["{Enter}", " "])("opens the staged copy of a restored draft with the %j key", async (key) => {
			writeChatAttachments("reader", [{ id: "a", name: "notes.txt", mimeType: "text/plain", bytes: 11, path: staged }]);
			const { onSend } = renderComposer({ draftSessionId: "reader", onStageAttachments: vi.fn(), assetBaseUrl: "http://127.0.0.1:4000" });
			const open = await screen.findByRole("button", { name: "Open notes.txt" });
			open.focus();
			await userEvent.keyboard(key);
			const reader = await screen.findByRole("dialog", { name: "notes.txt" });
			expect(await within(reader).findByText("staged copy")).toBeInTheDocument();
			await userEvent.click(within(reader).getByRole("button", { name: "Close" }));
			await waitFor(() => expect(open).toHaveFocus());
			expect(onSend).not.toHaveBeenCalled();
		});

		it("opens a file still uploading, stays open when it lands, and frees its URL on close", async () => {
			const staging = deferred<string[]>();
			const { field } = renderComposer({ draftSessionId: "reader-uploading", onStageAttachments: vi.fn(() => staging.promise), assetBaseUrl: "http://127.0.0.1:4000" });
			fireEvent.paste(field, { clipboardData: clipboardData([textFile()]) });
			await userEvent.click(await screen.findByRole("button", { name: "Open notes.txt" }));
			const reader = await screen.findByRole("dialog", { name: "notes.txt" });
			expect(await within(reader).findByText("hello")).toBeInTheDocument();
			await act(async () => staging.resolve([staged]));
			await waitFor(() => expect(screen.getByLabelText("Remove notes.txt")).toBeInTheDocument());
			expect(screen.getByRole("dialog")).toBe(reader);
			expect(within(reader).getByText("hello")).toBeInTheDocument();
			expect(revoked).toEqual([]);
			await userEvent.keyboard("{Escape}");
			await waitFor(() => expect(revoked).toEqual([...blobs.keys()]));
			expect(blobs.size).toBe(1);
			await waitFor(() => expect(field).toHaveFocus());
		});

		it("opens audio in a player, and says when a Word file can't be read", async () => {
			const { field } = renderComposer({ draftSessionId: "reader-kinds", holdAttachments: true });
			fireEvent.paste(field, { clipboardData: clipboardData([
				new File(["audio"], "memo.mp3", { type: "audio/mpeg" }),
				new File(["not a zip"], "report.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
			]) });
			await screen.findByRole("button", { name: "Remove report.docx" });
			await userEvent.click(screen.getByRole("button", { name: "Open memo.mp3" }));
			expect(within(await screen.findByRole("dialog", { name: "memo.mp3" })).getByLabelText("memo.mp3")).toHaveAttribute("src", expect.stringMatching(/^blob:/));
			await userEvent.keyboard("{Escape}");
			await userEvent.click(await screen.findByRole("button", { name: "Open report.docx" }));
			const reader = await screen.findByRole("dialog", { name: "report.docx" });
			expect(await within(reader).findByRole("alert", {}, { timeout: 10_000 })).toHaveTextContent("damaged or password protected");
		}, 20_000);

		it("removes a file without opening it, and offers no reader for a type the app can't show", async () => {
			const { field } = renderComposer({ draftSessionId: "reader-remove", onStageAttachments: vi.fn(async (files: unknown[]) => files.map((_, index) => `.ao/attachments/attachment-${index}`)) });
			fireEvent.paste(field, { clipboardData: clipboardData([textFile(), new File(["zip"], "code.zip", { type: "application/zip" })]) });
			await userEvent.click(await screen.findByRole("button", { name: "Remove notes.txt" }));
			await waitFor(() => expect(screen.queryByText("notes.txt")).not.toBeInTheDocument());
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Remove code.zip" })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Open code.zip" })).not.toBeInTheDocument();
		});
	});

	it("retains retry attachments while the next draft is typed and removes them after acceptance", async () => {
		const sessionId = "composer-accepted-attachment-send";
		let acceptSend!: () => void;
		const onSend = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptSend = resolve;
				}),
		);
		const common = {
			onSend,
			draftSessionId: sessionId,
			onStageAttachments: vi.fn().mockResolvedValue([
				".ao/attachments/attachment-locked.png",
			]),
		};
		const firstView = render(<ChatComposer {...common} />);
		const field = screen.getByLabelText("Message the agent");
		fireEvent.paste(field, { clipboardData: clipboardData([png("locked.png")]) });
		await screen.findByLabelText("Remove locked.png");
		await typeInComposer(field, "send once");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

		expect(screen.queryByLabelText("Remove locked.png")).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.attachments).toEqual([]);
		expect(readChatSessionDraft(sessionId).composer.delivery?.draft?.attachments).toHaveLength(1);
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		await typeInComposer(field, "next draft");
		await act(async () => acceptSend());

		await waitFor(() =>
			expect(readChatSessionDraft(sessionId).composer).toMatchObject({
				text: "next draft",
				attachments: [],
			}),
		);
		await waitFor(() => expect(screen.queryByLabelText("Remove locked.png")).toBeNull());
		firstView.unmount();

		render(<ChatComposer {...common} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("next draft");
		expect(screen.queryByLabelText("Remove locked.png")).not.toBeInTheDocument();
	});

	it("releases the unsafe boundary before an accepted send appears cleared", async () => {
		const sessionId = "composer-accepted-boundary-order";
		let acceptSend!: () => void;
		const onSend = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptSend = resolve;
				}),
		);
		render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "accepted message");
		let boundariesWhenCleared: readonly string[] | undefined;
		const observer = new MutationObserver(() => {
			if (composerWireText(field) === "") {
				boundariesWhenCleared = [...getChatDraftBoundaries(sessionId)];
			}
		});
		observer.observe(field, { childList: true, characterData: true, subtree: true });
		try {
			await userEvent.click(screen.getByRole("button", { name: "Send message" }));
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(boundariesWhenCleared).toEqual([]));
			await act(async () => acceptSend());
			await waitFor(() => expect(composerWireText(field)).toBe(""));
			expect({
				boundariesAfterSettlement: getChatDraftBoundaries(sessionId),
				boundariesWhenCleared,
				persistedComposer: readChatSessionDraft(sessionId).composer,
			}).toEqual({
				boundariesAfterSettlement: [],
				boundariesWhenCleared: [],
				persistedComposer: expect.objectContaining({ text: "", attachments: [] }),
			});
		} finally {
			observer.disconnect();
		}
	});

	it("keeps a failed text-durability boundary after attachment persistence succeeds", async () => {
		const sessionId = "composer-text-storage-failure";
		const durableStorage = window.localStorage;
		let failTextWrite = true;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (failTextWrite && key.includes(encodeURIComponent(sessionId))) {
					failTextWrite = false;
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const view = render(
			<ChatComposer
				onSend={vi.fn()}
				draftSessionId={sessionId}
				onStageAttachments={vi.fn().mockResolvedValue([
					".ao/attachments/attachment-after-text-failure.png",
				])}
			/>,
		);
		try {
			const field = screen.getByLabelText("Message the agent");
			await typeInComposer(field, "unsafe text");
			await waitFor(() => expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed"));

			fireEvent.paste(field, { clipboardData: clipboardData([textFile("safe-attachment.txt")]) });
			await screen.findByLabelText("Remove safe-attachment.txt");
			expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed");
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	// Pasting an image writes its chip into the text, so a later successful write
	// makes the whole text durable again, chip included.
	it("makes text durable again, with the chip, when an image is pasted after a failed text save", async () => {
		const sessionId = "composer-image-after-text-failure";
		const durableStorage = window.localStorage;
		let failTextWrite = true;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (failTextWrite && key.includes(encodeURIComponent(sessionId))) {
					failTextWrite = false;
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const view = render(
			<ChatComposer
				onSend={vi.fn()}
				draftSessionId={sessionId}
				onStageAttachments={vi.fn().mockResolvedValue([".ao/attachments/attachment-after-failure.png"])}
			/>,
		);
		try {
			const field = screen.getByLabelText("Message the agent");
			await typeInComposer(field, "unsafe text");
			await waitFor(() => expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed"));

			fireEvent.paste(field, { clipboardData: clipboardData([png("after.png")]) });
			await screen.findByLabelText("Remove after.png");
			await waitFor(() => expect(getChatDraftBoundary(sessionId)).not.toBe("persistence-failed"));
			expect(readChatSessionDraft(sessionId).composer.text).toBe(
				"unsafe text .ao/attachments/attachment-after-failure.png ",
			);
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it("reports failed text persistence and pending attachment staging together", async () => {
		const sessionId = "composer-mixed-storage-failure";
		const durableStorage = window.localStorage;
		let failTextWrite = true;
		let finishStaging!: (paths: string[]) => void;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (failTextWrite && key.includes(encodeURIComponent(sessionId))) {
					failTextWrite = false;
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const view = render(
			<ChatComposer
				onSend={vi.fn()}
				draftSessionId={sessionId}
				onStageAttachments={() =>
					new Promise<string[]>((resolve) => {
						finishStaging = resolve;
					})
				}
			/>,
		);
		try {
			const field = screen.getByLabelText("Message the agent");
			await typeInComposer(field, "unsafe text");
			await waitFor(() => expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed"));

			fireEvent.paste(field, { clipboardData: clipboardData([textFile("pending.txt")]) });
			await waitFor(() => expect(finishStaging).toBeTypeOf("function"));
			expect(getChatDraftBoundaries(sessionId)).toEqual([
				"persistence-failed",
				"pending-attachments",
			]);

			await act(async () => finishStaging([".ao/attachments/pending.png"]));
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it("keeps a failed attachment-durability boundary after text persistence succeeds", async () => {
		const sessionId = "composer-attachment-storage-failure";
		const durableStorage = window.localStorage;
		let failAttachmentWrite = true;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (failAttachmentWrite && key.includes(encodeURIComponent(sessionId))) {
					failAttachmentWrite = false;
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const view = render(
			<ChatComposer
				onSend={vi.fn()}
				draftSessionId={sessionId}
				onStageAttachments={vi.fn().mockResolvedValue([
					".ao/attachments/attachment-storage-failure.png",
				])}
			/>,
		);
		try {
			const field = screen.getByLabelText("Message the agent");
			fireEvent.paste(field, { clipboardData: clipboardData([textFile("unsafe-attachment.txt")]) });
			await screen.findByLabelText("Remove unsafe-attachment.txt");
			await waitFor(() => expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed"));

			await typeInComposer(field, "safely persisted text");
			expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed");
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it.each(["read", "write"] as const)(
		"does not dispatch until the exact composer draft survives a persistent storage %s failure",
		async (failure) => {
			const sessionId = `composer-proof-${failure}-failure`;
			const durableStorage = window.localStorage;
			let storageAvailable = false;
			const storage = {
				getItem: (key: string) => {
					if (!storageAvailable && failure === "read") {
						throw new DOMException("blocked", "SecurityError");
					}
					return durableStorage.getItem(key);
				},
				setItem: (key: string, value: string) => {
					if (!storageAvailable && failure === "write") {
						throw new DOMException("full", "QuotaExceededError");
					}
					durableStorage.setItem(key, value);
				},
				removeItem: durableStorage.removeItem.bind(durableStorage),
			} as Storage;
			const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
			const onSend = vi.fn(async () => undefined);
			const view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
			try {
				const field = screen.getByLabelText("Message the agent");
				await typeInComposer(field, "prove this exact draft");
				fireEvent.keyDown(field, { key: "Enter" });

				await waitFor(() =>
					expect(screen.getByRole("alert")).toHaveTextContent("Nothing was sent"),
				);
				expect(onSend).not.toHaveBeenCalled();

				// The error can render before the async submission releases its lock.
				// Retry only once the user-facing send control is available again.
				await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
				storageAvailable = true;
				fireEvent.keyDown(field, { key: "Enter" });
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				expect(onSend).toHaveBeenCalledWith(
					"prove this exact draft",
					undefined,
					expect.any(String),
				);
			} finally {
				view.unmount();
				localStorage.mockRestore();
			}
		},
	);

	it("re-proves a restored delivery before its explicit retry can reach the API", async () => {
		const sessionId = "composer-restored-proof-failure";
		const durableStorage = window.localStorage;
		prepareChatComposerDelivery(
			sessionId,
			{
				kind: "send",
				composerText: "restored exact draft",
				attachments: [],
				requestText: "restored exact draft",
				clientMessageId: "restored-client-id",
			},
			durableStorage,
		);
		let storageAvailable = false;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (!storageAvailable) throw new DOMException("full", "QuotaExceededError");
				durableStorage.setItem(key, value);
			},
			removeItem: durableStorage.removeItem.bind(durableStorage),
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const onSend = vi.fn(async () => undefined);
		const view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} />);
		try {
			await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
			await waitFor(() =>
				expect(screen.getByRole("alert")).toHaveTextContent("Nothing was sent"),
			);
			expect(onSend).not.toHaveBeenCalled();

			storageAvailable = true;
			await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			expect(onSend).toHaveBeenCalledWith(
				"restored exact draft",
				undefined,
				"restored-client-id",
			);
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});
});

/* ---- disabled and busy states ------------------------------------------- */

describe("unavailable states", () => {
	it("keeps approval actions available below an attached notice and queue", async () => {
		const approve = vi.fn();
		render(<ChatComposer onSend={vi.fn()} disabled notice={<div data-composer-notice>Another writer</div>} queuedDock={<div>Queued message</div>} approval={<button onClick={approve}>Approve command</button>} />);
		const notice = screen.getByText("Another writer");
		expect(notice.previousElementSibling).toHaveAttribute("data-testid", "queued-composer-dock");
		expect(notice.parentElement).toHaveClass("chat-composer-floating-stack");
		expect(notice.parentElement?.nextElementSibling?.tagName).toBe("FORM");
		await userEvent.click(screen.getByRole("button", { name: "Approve command" }));
		expect(approve).toHaveBeenCalledOnce();
	});

	it("explains a stopped controller and refuses to send", async () => {
		const { onSend, field } = renderComposer({ disabled: true, skills: SKILLS });
		expect(field).toHaveAccessibleDescription(expect.stringContaining("not connected"));
		expect(field).toHaveAttribute("contenteditable", "false");
		expect(field).toHaveAttribute("aria-readonly", "true");
		expect(field).toHaveAttribute("tabindex", "-1");
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("does not show a loading spinner when no queued edit is saving", () => {
		renderComposer();
		expect(
			screen.getByRole("button", { name: "Send message" }).querySelector(".session-spinner"),
		).not.toBeInTheDocument();
	});

	it("shows a loading spinner only while the queued edit being edited is saving", () => {
		renderComposer({ editingQueuedTurnId: "turn-1", savingQueuedEditPending: true });
		expect(
			screen.getByRole("button", { name: "Send message" }).querySelector(".session-spinner"),
		).toBeInTheDocument();
	});

	it("says a mid-turn message will be held", () => {
		const { field } = renderComposer({ willQueue: true });
		expect(field).toHaveAccessibleDescription("Next message you send will be queued");
	});

	it("turns the primary composer action into stop while the agent is working and the draft is empty", async () => {
		const onSend = vi.fn();
		const onInterrupt = vi.fn();
		render(<ChatComposer onSend={onSend} willQueue onInterrupt={onInterrupt} />);

		await userEvent.click(screen.getByRole("button", { name: "Stop turn" }));

		expect(onInterrupt).toHaveBeenCalledTimes(1);
		expect(onSend).not.toHaveBeenCalled();
	});

	it("keeps the primary action as queue while the agent is working and a draft exists", async () => {
		const onSend = vi.fn();
		const onInterrupt = vi.fn();
		render(<ChatComposer onSend={onSend} willQueue onInterrupt={onInterrupt} />);

		await typeInComposer(screen.getByLabelText("Message the agent"), "follow up");
		await userEvent.click(screen.getByRole("button", { name: "Queue message" }));

		expect(onSend).toHaveBeenCalledWith("follow up");
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it("sends a message entered while the previous one is in flight as soon as that one lands", async () => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		const view = render(<ChatComposer busy onSend={onSend} willQueue />);
		const field = screen.getByLabelText("Message the agent");

		await typeInComposer(field, "follow up");
		await userEvent.keyboard("{Enter}");

		expect(onSend).not.toHaveBeenCalled();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(field).toHaveTextContent("follow up");

		view.rerender(<ChatComposer onSend={onSend} willQueue />);

		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend).toHaveBeenCalledWith("follow up");
		await waitFor(() => expect(field.textContent).toBe(""));
	});

	it("keeps a held message in the box when the previous send is parked as unsent", async () => {
		const sessionId = "composer-held-behind-parked-send";
		const onSend = vi.fn().mockResolvedValue(undefined);
		const view = render(<ChatComposer busy onSend={onSend} willQueue draftSessionId={sessionId} />);
		const field = screen.getByLabelText("Message the agent");

		await typeInComposer(field, "follow up");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(onSend).not.toHaveBeenCalled();

		// Another surface's send gets no answer and moves to the unsent strip.
		await act(async () => {
			const lost = prepareChatComposerDelivery(sessionId, {
				kind: "send",
				optimistic: true,
				composerText: "follow up",
				attachments: [],
				requestText: "the message that got no answer",
				clientMessageId: "lost-before-held",
			});
			if (!lost.ok) throw new Error("Failed to prepare test delivery");
			expect(parkChatComposerDelivery(sessionId, "lost-before-held").ok).toBe(true);
		});
		view.rerender(<ChatComposer onSend={onSend} willQueue draftSessionId={sessionId} />);
		await act(async () => {});

		expect(onSend).not.toHaveBeenCalled();
		expect(field).toHaveTextContent("follow up");
	});

	it("does not send a held message that was edited before the previous one landed", async () => {
		const onSend = vi.fn().mockResolvedValue(undefined);
		const view = render(<ChatComposer busy onSend={onSend} willQueue />);
		const field = screen.getByLabelText("Message the agent");

		await typeInComposer(field, "follow up");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		await typeInComposer(field, " and more");

		view.rerender(<ChatComposer onSend={onSend} willQueue />);
		await act(async () => {});

		expect(onSend).not.toHaveBeenCalled();
		expect(field).toHaveTextContent("follow up and more");
	});
});

it("keeps oversized excerpt sends in the draft and translates the error", async () => {
	const sessionId = "composer-excerpt-size-localized";
	const refs = [{ id: "large", conversationId: "c", messageId: "m", revision: 1, text: "文".repeat(8200), role: "assistant" as const }];
	writeChatExcerptReferences(sessionId, refs);
	const onSend = vi.fn();
	const view = render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
	try {
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "explain this");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(await screen.findByRole("alert")).toHaveTextContent("Selected text exceeds 24 KiB");
		await act(async () => { await appI18n.changeLanguage("fr"); });
		expect(screen.getByRole("alert")).toHaveTextContent("Le texte sélectionné dépasse 24 Kio");
		expect(onSend).not.toHaveBeenCalled();
		expect(readChatSessionDraft(sessionId).composer).toMatchObject({ text: "explain this", excerpts: refs });
		expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
	} finally {
		view.unmount();
		await appI18n.changeLanguage("en");
	}
});

it("shows restored composer recovery notices and actions in the selected language", async () => {
	const sessionId = "composer-localized-recovery";
	prepareChatComposerDelivery(sessionId, { kind: "send", composerText: "bonjour", attachments: [], requestText: "bonjour", clientMessageId: "fr-recovery" });
	const view = render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={vi.fn()} />);
	try {
		expect(await screen.findByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		await act(async () => { await appI18n.changeLanguage("fr"); });
		expect(await screen.findByRole("alert")).toHaveTextContent("La livraison du message n’a pas été confirmée");
		expect(screen.getByRole("button", { name: "Réessayer sans risque de doublon" })).toBeEnabled();
		expect(getChatDraftBoundaries(sessionId)).toEqual([]);
	} finally {
		view.unmount();
		await appI18n.changeLanguage("en");
	}
});

it("reserves a restored image send across remount and preserves typing during native-byte reads", async () => {
	const sessionId = "composer-reserve-before-native-read";
	writeChatComposerText(sessionId, "inspect restored image");
	writeChatAttachments(sessionId, [{ id: "restored-image", name: "restored.png", mimeType: "image/png", bytes: 4, path: ".ao/attachments/restored.png" }]);
	const pending = deferred<Response>();
	const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
	const onSend = vi.fn().mockResolvedValue(undefined);
	let view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} nativeImages />);
	try {
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		expect(onSend).not.toHaveBeenCalled();
		const delivery = readChatSessionDraft(sessionId).composer.delivery;
		expect(delivery).toMatchObject({ state: "dispatching", nativeImages: true, clientMessageId: expect.any(String) });
		view.unmount();
		view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} nativeImages />);
		const field = screen.getByLabelText("Message the agent");
		expect(field.textContent).toBe("");
		expect(field).toHaveAttribute("contenteditable", "true");
		expect(getChatDraftBoundaries(sessionId)).toEqual([]);
		await typeInComposer(field, "next draft during image read");
		const response = new Response();
		vi.spyOn(response, "blob").mockResolvedValue(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
		await act(async () => { pending.resolve(response); });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend).toHaveBeenCalledWith(
			"inspect restored image\n\nAttached files (read these files in the workspace):\n- .ao/attachments/restored.png",
			[{ mimeType: "image/png", data: "iVBORw==" }],
			delivery?.clientMessageId,
		);
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(field).toHaveTextContent("next draft during image read");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("next draft during image read");
	} finally {
		view.unmount();
		fetch.mockRestore();
	}
});

it("reserves the composer before pending staging yields to a replacement surface", async () => {
	const sessionId = "composer-stage-reservation";
	const pending = deferred<string[]>();
	const stage = vi.fn(() => pending.promise);
	const send = vi.fn().mockResolvedValue(undefined);
	let view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	let field = screen.getByLabelText("Message the agent");
	await typeInComposer(field, "original request");
	fireEvent.paste(field, { clipboardData: clipboardData([png("pending.png")]) });
	await waitFor(() => expect(stage).toHaveBeenCalledOnce());
	fireEvent.keyDown(field, { key: "Enter" });
	view.unmount();
	view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	field = screen.getByLabelText("Message the agent");
	expect(field).toHaveAttribute("contenteditable", "false");
	expect(send).not.toHaveBeenCalled();
	await act(async () => { pending.resolve([".ao/attachments/pending.png"]); });
	await waitFor(() => expect(send).toHaveBeenCalledOnce());
	await waitFor(() => expect(field).toHaveTextContent(/^$/));
	expect(readChatSessionDraft(sessionId).composer.text).toBe("");
	view.unmount();
});

it("does not let Enter omit an image still staging on the previous surface", async () => {
	const sessionId = "composer-shared-pending-image";
	const pending = deferred<string[]>();
	const stage = vi.fn(() => pending.promise);
	const send = vi.fn().mockResolvedValue(undefined);
	let view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	await typeInComposer(screen.getByLabelText("Message the agent"), "inspect the image");
	fireEvent.paste(screen.getByLabelText("Message the agent"), { clipboardData: clipboardData([png("pending.png")]) });
	await waitFor(() => expect(stage).toHaveBeenCalledOnce());
	view.unmount();
	view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
	await act(async () => { await Promise.resolve(); });
	expect(send).not.toHaveBeenCalled();
	await act(async () => { pending.resolve([".ao/attachments/pending.png"]); });
	await screen.findByLabelText("Remove pending.png");
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	await waitFor(() => expect(send).toHaveBeenCalledWith(expect.stringContaining(".ao/attachments/pending.png"), undefined, expect.any(String)));
	view.unmount();
});

it("keeps staged paths authoritative across a remount until acceptance clears the exact draft", async () => {
	const sessionId = "composer-staged-path-remount";
	const response = deferred<void>();
	const send = vi.fn(() => response.promise);
	const stage = vi.fn().mockResolvedValue([".ao/attachments/once.png"]);
	let view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	await typeInComposer(screen.getByLabelText("Message the agent"), "inspect once");
	fireEvent.paste(screen.getByLabelText("Message the agent"), { clipboardData: clipboardData([png("once.png")]) });
	await screen.findByLabelText("Remove once.png");
	fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
	await waitFor(() => expect(send).toHaveBeenCalledOnce());
	const revision = readChatSessionDraft(sessionId).composer.revision;
	view.unmount();
	view = render(<ChatComposer onSend={send} onStageAttachments={stage} draftSessionId={sessionId} />);
	expect(readChatSessionDraft(sessionId).composer).toMatchObject({
		revision,
		attachments: [],
		delivery: { draft: { attachments: [{ path: ".ao/attachments/once.png" }] } },
	});
	await act(async () => { response.resolve(); });
	await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent(/^$/));
	expect(readChatSessionDraft(sessionId).composer.text).toBe("");
	expect(send).toHaveBeenCalledOnce();
	view.unmount();
});

it("saves /compact as literal queued text without running the command", async () => {
	const onSend = vi.fn().mockResolvedValue(undefined);
	const onCompact = vi.fn();
	render(<ChatComposer onSend={onSend} onCompact={onCompact} editingQueuedTurnId="queued-command" draftSeed={{ id: "queued-command", text: "/compact" }} />);
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	await waitFor(() => expect(onSend).toHaveBeenCalledWith("/compact", undefined, undefined, []));
	expect(onCompact).not.toHaveBeenCalled();
});

it("does not dispatch a restored image after its session incarnation was replaced", async () => {
	const scope = { sessionId: "composer-obsolete-native-read", incarnation: "2026-09-07T10:00:00Z" };
	const replacement = { ...scope, incarnation: "2026-09-08T10:00:00Z" };
	expect(activateChatDraftScope(scope).ok).toBe(true);
	writeChatComposerText(scope, "old session prompt");
	writeChatAttachments(scope, [{ id: "old-image", name: "old.png", mimeType: "image/png", bytes: 4, path: ".ao/attachments/old.png" }]);
	const pending = deferred<Response>();
	const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
	const readComplete = deferred<void>();
	const readAsDataURL = FileReader.prototype.readAsDataURL;
	const reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, blob) {
		this.addEventListener("loadend", () => readComplete.resolve(), { once: true });
		readAsDataURL.call(this, blob);
	});
	const onSend = vi.fn();
	const view = render(<ChatComposer draftSessionId={scope.sessionId} draftSessionIncarnation={scope.incarnation} onSend={onSend} nativeImages />);
	try {
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
		view.unmount();
		expect(activateChatDraftScope(replacement)).toMatchObject({ ok: true, replaced: true });
		writeChatComposerText(replacement, "replacement draft");
		const response = new Response();
		vi.spyOn(response, "blob").mockResolvedValue(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }));
		await act(async () => {
			pending.resolve(response);
			await readComplete.promise;
		});
		expect(onSend).not.toHaveBeenCalled();
		expect(readChatSessionDraft(replacement).composer.text).toBe("replacement draft");
	} finally {
		view.unmount();
		fetch.mockRestore();
		reader.mockRestore();
	}
});


it.each([
	{ name: "local", draftSessionId: "composer-restored-thumbnail" },
	{ name: "remote", draftSessionId: "host-a:composer-restored-thumbnail", assetSessionId: "composer-restored-thumbnail", assetBaseUrl: "http://127.0.0.1:4000/token-a" },
])("restores a $name image thumbnail from its durable path after the composer remounts", async ({ draftSessionId, assetSessionId, assetBaseUrl }) => {
	const path = ".ao/attachments/restored-thumbnail.png";
	const props = { onSend: vi.fn(), draftSessionId, assetSessionId, assetBaseUrl,
		onStageAttachments: vi.fn().mockResolvedValue([path]) };
	const view = render(<ChatComposer {...props} />);
	fireEvent.paste(screen.getByLabelText("Message the agent"), { clipboardData: clipboardData([png()]) });
	await screen.findByLabelText("Remove shot.png");
	expect(screen.getByRole("list", { name: "Attached files" }).querySelector("img"))
		.toHaveAttribute("src", expect.stringMatching(/^blob:/));
	view.unmount();
	// A new renderer only has persisted descriptors, never cached image bytes.
	purgeFileAttachmentsForSession(draftSessionId);
	render(<ChatComposer {...props} />);
	expect(screen.getByRole("list", { name: "Attached files" }).querySelector("img"))
		.toHaveAttribute("src", attachmentURL(assetBaseUrl ?? getApiBaseUrl(), assetSessionId ?? draftSessionId, path));
	expect(props.onStageAttachments).toHaveBeenCalledOnce();
});

it.each([
	{ destination: "local", messageByteLimit: undefined, accepts: true },
	{ destination: "cloud", messageByteLimit: CLOUD_CHAT_MESSAGE_BYTES, accepts: false },
].flatMap(destination => ["excerpt", "file"].map(annotation => ({ ...destination, annotation }))))(
	"uses the $destination budget for a 70 KiB question with a captured $annotation", async ({ destination, messageByteLimit, accepts, annotation }) => {
		const sessionId = `budget-${destination}-${annotation}`;
		const text = "q".repeat(70 * 1024);
		writeChatComposerText(sessionId, text);
		if (annotation === "excerpt") writeChatExcerptReferences(sessionId, EXCERPTS);
		else writeChatFileReferences(sessionId, [captureFileReference({ path: "code.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "code();" }] }, sessionId)]);
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} messageByteLimit={messageByteLimit} fileReferencesEnabled />);
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
		if (accepts) {
			await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
			expect(onSend.mock.calls[0][0]).toBe(text);
		} else {
			await screen.findByText(appI18n.t("chat.draft.excerptMessageLimit"));
			expect(onSend).not.toHaveBeenCalled();
			expect(readChatSessionDraft(sessionId).composer.text).toBe(text);
		}
	},
);

it("keeps a frozen retry unchanged after the destination budget is lowered", async () => {
	const sessionId = "budget-frozen-retry";
	const text = "q".repeat(70 * 1024);
	writeChatComposerText(sessionId, text);
	writeChatExcerptReferences(sessionId, EXCERPTS);
	prepareChatComposerDelivery(sessionId, { kind: "send", composerText: text, requestText: text, attachments: [], excerpts: EXCERPTS, clientMessageId: "frozen-budget-receipt" });
	const onSend = vi.fn().mockResolvedValue(undefined);
	const frozen = structuredClone(readChatSessionDraft(sessionId).composer.delivery);
	render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={onSend} messageByteLimit={CLOUD_CHAT_MESSAGE_BYTES} />);
	await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
	await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
	expect(onSend.mock.calls[0][0]).toBe(frozen!.requestText);
	expect(onSend.mock.calls[0][2]).toBe(frozen!.clientMessageId);
	expect(onSend.mock.calls[0][4]).toEqual(frozen!.excerpts);
});

it("keeps cloud captures in shared drafts through reload and retries with the same delivery", async () => {
	const sessionId="cloud-file-recovery";
	const onSend=vi.fn().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValue(undefined);
	const props={draftSessionId:sessionId,onSend,fileReferenceDelivery:"text" as const};
	let view=render(<ChatComposer {...props} />);
	const ref=captureFileReference({path:"cloud.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"CLOUD_CAPTURE"}]},sessionId);
	act(()=>{expect(sendReferenceToChat(sessionId,ref)).toBe(true)});
	expect(screen.getByLabelText("Message the agent")).not.toHaveTextContent("CLOUD_CAPTURE");
	view.unmount();view=render(<ChatComposer {...props} />);
	expect(readChatSessionDraft(sessionId).composer.fileReferences?.[0].id).toBe(ref.id);
	fireEvent.keyDown(screen.getByLabelText("Message the agent"),{key:"Enter"});
	await screen.findByRole("button",{name:"Retry message safely"});
	expect(readChatSessionDraft(sessionId).composer.fileReferences?.[0].id).toBe(ref.id);
	await userEvent.click(screen.getByRole("button",{name:"Retry message safely"}));
	await waitFor(()=>expect(onSend).toHaveBeenCalledTimes(2));
	expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0]);
	expect(onSend.mock.calls[0][0]).toContain('"cloud.ts"#L1-L1');
	expect(onSend.mock.calls[0][0].match(/CLOUD_CAPTURE/g)).toHaveLength(1);
	// The captures come along for the transcript only, with the message as typed;
	// the text already carries them for the agent.
	expect(onSend.mock.calls[0][5]?.map((item: { id: string })=>item.id)).toEqual([ref.id]);
	expect(onSend.mock.calls[0][6]).not.toContain("CLOUD_CAPTURE");
	await waitFor(()=>expect(readChatSessionDraft(sessionId).composer.fileReferences ?? []).toHaveLength(0));
	view.unmount();
});

it("retries a legacy cloud receipt with its original filename format and identity", async () => {
	const sessionId="legacy-cloud-file-retry";
	const ref=captureFileReference({path:"cloud.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"LEGACY_CAPTURE"}]},sessionId);
	writeChatComposerText(sessionId,"original question");writeChatFileReferences(sessionId,[ref]);
	prepareChatComposerDelivery(sessionId,{kind:"send",composerText:"original question",requestText:"original question",attachments:[],fileReferences:[ref],clientMessageId:"legacy-receipt"});
	// Model a receipt written by the previous app version, before the format marker.
	for(let i=0;i<localStorage.length;i++){
		const key=localStorage.key(i)!;const raw=localStorage.getItem(key)!;
		if(raw.includes('"clientMessageId":"legacy-receipt"')){
			const saved=JSON.parse(raw);delete saved.composer.delivery.fileReferenceFormat;localStorage.setItem(key,JSON.stringify(saved));
		}
	}
	const onSend=vi.fn().mockResolvedValue(undefined);
	render(<ChatComposer parkUnsentSends={false} draftSessionId={sessionId} onSend={onSend} fileReferenceDelivery="text"/>);
	await userEvent.click(await screen.findByRole("button",{name:"Retry message safely"}));
	await waitFor(()=>expect(onSend).toHaveBeenCalledOnce());
	expect(onSend.mock.calls[0][0]).toContain("cloud.ts#L1-L1");
	expect(onSend.mock.calls[0][0]).not.toContain('"cloud.ts"#L1-L1');
	expect(onSend.mock.calls[0][2]).toBe("legacy-receipt");
});

// A Cloud chat's composer delivers captures as text and searches files for "@";
// the IME guard and the send-key preference hold there as in a local chat.
describe("Cloud delivery under the send-key preference", () => {
	it("sends a quoted selection and a capture only on Cmd/Ctrl+Enter in newline mode, never on an IME Enter", async () => {
		useUiStore.getState().setChatSendKeyMode("mod-enter");
		const sessionId = "cloud-send-key-capture";
		writeChatExcerptReferences(sessionId, EXCERPTS);
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} fileReferenceDelivery="text" onFileQuery={vi.fn()} />);
		const ref = captureFileReference({ path: "cloud.ts", side: "file", line: 1, endLine: 1, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "CLOUD_CAPTURE" }] }, sessionId);
		act(() => { expect(sendReferenceToChat(sessionId, ref)).toBe(true); });
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "question");

		await act(async () => { fireEvent.keyDown(field, { key: "Enter", isComposing: false, keyCode: 229, ctrlKey: true }); });
		await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
		expect(onSend).not.toHaveBeenCalled();

		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0][0]).toContain('"cloud.ts"#L1-L1');
		expect(onSend.mock.calls[0][4]?.map((item: { id: string }) => item.id)).toEqual(["excerpt"]);
		expect(onSend.mock.calls[0][5]?.map((item: { id: string }) => item.id)).toEqual([ref.id]);
		expect(onSend.mock.calls[0][6]).toContain("question");
		expect(onSend.mock.calls[0][6]).not.toContain("CLOUD_CAPTURE");
	});

	it.each(["enter", "mod-enter"] as const)("in %s mode, an IME Enter leaves a searched @ file unpicked and the send key picks it", async (mode) => {
		useUiStore.getState().setChatSendKeyMode(mode);
		const onFileQuery = vi.fn();
		const { onSend, field } = renderComposer({ filePaths: ["README.md"], onFileQuery, fileReferenceDelivery: "text" });
		await typeInComposer(field, "@REA");
		expect(onFileQuery).toHaveBeenLastCalledWith("REA");
		expect(screen.getByRole("listbox")).toBeInTheDocument();

		await act(async () => { fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 13, ctrlKey: mode === "mod-enter" }); });
		expect(field.querySelector("[data-composer-token]")).toBeNull();
		expect(composerWireText(field)).toBe("@REA");

		await act(async () => { fireEvent.keyDown(field, { key: "Enter", ctrlKey: mode === "mod-enter" }); });
		expect(field.querySelector("[data-composer-token]")).not.toBeNull();
		expect(onSend).not.toHaveBeenCalled();
	});
});

it("retains file annotations when the connected daemon lacks support", async () => {
 const sessionId="unsupported-file-annotations";
 const onSend=vi.fn();
 render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
 const ref=captureFileReference({path:"a.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"captured();"}]},sessionId);
 act(()=>{sendReferenceToChat(sessionId,ref)});
 const field=screen.getByLabelText("Message the agent");
 await typeInComposer(field,"question");
 fireEvent.keyDown(field,{key:"Enter"});
 await waitFor(()=>expect(screen.getByText(/does not support file annotations/)).toBeInTheDocument());
 expect(onSend).not.toHaveBeenCalled();
 expect(readChatSessionDraft(sessionId).composer.fileReferences?.[0].id).toBe(ref.id);
 expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined();
});

it("keeps file annotations intact when a built-in command cannot carry them",async()=>{
 const sessionId="file-compact";const onCompact=vi.fn(),onSend=vi.fn();
 render(<ChatComposer draftSessionId={sessionId} onSend={onSend} onCompact={onCompact} fileReferencesEnabled />);
 const ref=captureFileReference({path:"a.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"captured();"}]},sessionId);
 act(()=>{sendReferenceToChat(sessionId,ref)});
 const field=screen.getByLabelText("Message the agent");await typeInComposer(field,"/compact");fireEvent.keyDown(field,{key:"Enter"});
 await waitFor(()=>expect(screen.getByText("Remove file annotations before running /compact.")).toBeInTheDocument());
 expect(onCompact).not.toHaveBeenCalled();expect(onSend).not.toHaveBeenCalled();
 expect(readChatSessionDraft(sessionId).composer.fileReferences?.[0].id).toBe(ref.id);
});

describe("unsent message strip", () => {
	function restoreUnsent(sessionId: string, text = "the long paste that never arrived") {
		prepareChatComposerDelivery(sessionId, { kind: "send", composerText: text, attachments: [], requestText: text, clientMessageId: `${sessionId}-old` });
		const onSend = vi.fn().mockResolvedValue(undefined);
		const view = render(<ChatComposer draftSessionId={sessionId} onSend={onSend} />);
		return { onSend, view, field: screen.getByLabelText("Message the agent") };
	}

	it("frees the box and sends new text beside a restored unsent message", async () => {
		const { onSend, field } = restoreUnsent("unsent-free-box");
		const strip = await screen.findByTestId("unsent-message-strip");
		expect(strip).toHaveTextContent("Not sent");
		expect(strip).toHaveTextContent("the long paste that never arrived");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		await typeInComposer(field, "yo");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]?.[0]).toBe("yo");
		expect(onSend.mock.calls[0]?.[2]).not.toBe("unsent-free-box-old");
		expect(screen.getByTestId("unsent-message-strip")).toHaveTextContent("the long paste that never arrived");
	});

	it("retries the unsent message with its old ID and keeps the box text", async () => {
		const { onSend, field } = restoreUnsent("unsent-retry");
		await screen.findByTestId("unsent-message-strip");
		await typeInComposer(field, "half typed");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]?.[0]).toBe("the long paste that never arrived");
		expect(onSend.mock.calls[0]?.[2]).toBe("unsent-retry-old");
		await waitFor(() => expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument());
		expect(composerWireText(field)).toBe("half typed");
		expect(readChatSessionDraft("unsent-retry").unsent).toBeUndefined();
	});

	it("discards with an undo", async () => {
		restoreUnsent("unsent-discard");
		await screen.findByTestId("unsent-message-strip");
		await userEvent.click(screen.getByRole("button", { name: "Discard unsent message" }));
		expect(await screen.findByText("Unsent message discarded")).toBeInTheDocument();
		expect(readChatSessionDraft("unsent-discard").unsent).toBeUndefined();
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		expect(await screen.findByText("Not sent")).toBeInTheDocument();
		expect(readChatSessionDraft("unsent-discard").unsent?.clientMessageId).toBe("unsent-discard-old");
	});

	it("parks a send whose answer is lost in this session", async () => {
		const onSend = vi.fn().mockRejectedValue(new Error("response lost"));
		const { field } = renderComposer({ onSend, draftSessionId: "unsent-in-session" });
		await typeInComposer(field, "lost answer");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("lost answer");
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(onSend).toHaveBeenCalledOnce();
	});

	it("keeps a second lost send in the box with its notice while one is parked", async () => {
		const { onSend, field } = restoreUnsent("unsent-second-loss");
		await screen.findByTestId("unsent-message-strip");
		onSend.mockRejectedValue(new Error("tunnel still down"));
		await typeInComposer(field, "second message");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(await screen.findByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		await waitFor(() => expect(field.textContent).toBe("second message"));
		expect(screen.getByRole("button", { name: "Retry message safely" })).toBeEnabled();
		expect(screen.getByTestId("unsent-message-strip")).toHaveTextContent("the long paste that never arrived");
		expect(readChatSessionDraft("unsent-second-loss").unsent?.clientMessageId).toBe("unsent-second-loss-old");
	});

	it("keeps a send that fails during a discard's undo window in the box with its notice", async () => {
		const { onSend, field } = restoreUnsent("unsent-undo-window-loss");
		await screen.findByTestId("unsent-message-strip");
		const pending = deferred<void>();
		onSend.mockReturnValueOnce(pending.promise.then(() => { throw new Error("tunnel still down"); }));
		await typeInComposer(field, "sent during undo");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await userEvent.click(screen.getByRole("button", { name: "Discard unsent message" }));
		expect(await screen.findByText("Unsent message discarded")).toBeInTheDocument();
		await act(async () => pending.resolve());
		expect(await screen.findByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		await waitFor(() => expect(field.textContent).toBe("sent during undo"));

		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("the long paste that never arrived");
		expect(field.textContent).toBe("sent during undo");
		expect(screen.getByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		expect(readChatSessionDraft("unsent-undo-window-loss").unsent?.clientMessageId).toBe("unsent-undo-window-loss-old");
	});

	it("parks a send that failed during the undo window once the window ends", async () => {
		const { onSend, field } = restoreUnsent("unsent-undo-window-ends");
		await screen.findByTestId("unsent-message-strip");
		onSend.mockRejectedValueOnce(new Error("tunnel still down"));
		await userEvent.click(screen.getByRole("button", { name: "Discard unsent message" }));
		await typeInComposer(field, "sent during undo");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(await screen.findByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		await waitFor(() => expect(screen.getByTestId("unsent-message-strip")).toHaveTextContent("sent during undo"), { timeout: 8000 });
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	}, 15000);

	function restoreTwoUnsent(sessionId: string) {
		const first = { kind: "send" as const, composerText: "first message", attachments: [], requestText: "first message", clientMessageId: `${sessionId}-a` };
		if (!prepareChatComposerDelivery(sessionId, first).ok || !parkChatComposerDelivery(sessionId, first.clientMessageId).ok) throw new Error("Failed to park A");
		writeChatComposerText(sessionId, "second message");
		if (!prepareChatComposerDelivery(sessionId, { ...first, composerText: "second message", requestText: "second message", clientMessageId: `${sessionId}-b` }).ok) throw new Error("Failed to prepare B");
	}

	it("restores a second unsent send into the box with its notice while one is parked", async () => {
		restoreTwoUnsent("unsent-two-restored");
		render(<ChatComposer draftSessionId="unsent-two-restored" onSend={vi.fn()} />);
		const field = screen.getByLabelText("Message the agent");
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("first message");
		expect(await screen.findByRole("alert")).toHaveTextContent(/wasn.t confirmed/);
		await waitFor(() => expect(field.textContent).toBe("second message"));
		expect(readChatSessionDraft("unsent-two-restored").composer.delivery?.clientMessageId).toBe("unsent-two-restored-b");
	});

	it("moves the second send to the strip once the first clears", async () => {
		restoreTwoUnsent("unsent-two-clears");
		const onSend = vi.fn();
		const view = render(<ChatComposer draftSessionId="unsent-two-clears" onSend={onSend} />);
		const field = screen.getByLabelText("Message the agent");
		await screen.findByTestId("unsent-message-strip");
		view.rerender(<ChatComposer draftSessionId="unsent-two-clears" onSend={onSend} acceptedClientMessageIds={new Set(["unsent-two-clears-a"])} />);
		await waitFor(() => expect(screen.getByTestId("unsent-message-strip")).toHaveTextContent("second message"));
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(field.textContent).toBe("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(readChatSessionDraft("unsent-two-clears").unsent?.clientMessageId).toBe("unsent-two-clears-b");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("keeps a lost excerpt send in the box with its notice", async () => {
		const sessionId = "unsent-excerpt-loss";
		writeChatExcerptReferences(sessionId, EXCERPTS);
		const onSend = vi.fn().mockRejectedValue(new Error("tunnel down"));
		const { field } = renderComposer({ onSend, draftSessionId: sessionId });
		await typeInComposer(field, "about this excerpt");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(await screen.findByRole("alert")).toHaveTextContent("Message delivery wasn’t confirmed");
		await waitFor(() => expect(field.textContent).toBe("about this excerpt"));
		expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument();
		expect(readChatSessionDraft(sessionId).composer.delivery?.excerpts).toHaveLength(EXCERPTS.length);
	});

	it("drops the strip once the chat shows the message", async () => {
		const { view, onSend } = restoreUnsent("unsent-observed");
		await screen.findByTestId("unsent-message-strip");
		view.rerender(<ChatComposer draftSessionId="unsent-observed" onSend={onSend} acceptedClientMessageIds={new Set(["unsent-observed-old"])} />);
		await waitFor(() => expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument());
		expect(readChatSessionDraft("unsent-observed").unsent).toBeUndefined();
		expect(onSend).not.toHaveBeenCalled();
	});
});


describe("sending a dictated message", () => {
	beforeEach(() => {
		const chooser = vi.spyOn(dictationUpgrade, "useDictationUpgrade").mockReturnValue({
			requestStart: async (start) => start(),
			dialog: <></>,
		});
		return () => chooser.mockRestore();
	});
	it("offers the microphone without Developer Mode", async () => {
		const previous = useUiStore.getState();
		useUiStore.setState({ developerMode: false, dictation: true });
		try {
			render(<ChatComposer onSend={vi.fn()} />);
			expect(screen.getByRole("button", { name: /^Dictate$/ })).toBeEnabled();
		} finally {
			useUiStore.setState({ developerMode: previous.developerMode, dictation: previous.dictation });
		}
	});
	it("dictates into a remote session's draft without sending it, unless dictation is off", async () => {
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const previousDictation = useUiStore.getState().dictation;
		const onSend = vi.fn();
		useUiStore.setState({ dictation: true });
		const view = render(<ChatComposer onSend={onSend} remoteHost />);
		const emit = (event: DictationEvent) => act(() => { for (const listener of listeners) listener(event); });
		try {
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			emit({ type: "listening" });
			emit({ type: "end", text: "Fix the remote build." });
			expect(composerWireText(screen.getByLabelText("Message the agent"))).toBe("Fix the remote build.");
			expect(onSend).not.toHaveBeenCalled();
			act(() => useUiStore.setState({ dictation: false }));
			expect(screen.queryByRole("button", { name: /^Dictate$/ })).toBeNull();
		} finally {
			view.unmount(); subscription.mockRestore(); start.mockRestore(); useUiStore.setState({ dictation: previousDictation });
		}
	});
	it("streams dictated words and keeps each recording's words in order across restarts", async () => {
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const previous = useUiStore.getState().developerMode;
		const previousDictation = useUiStore.getState().dictation;
		useUiStore.setState({ developerMode: true, dictation: true });
		const view = render(<ChatComposer onSend={vi.fn()} />);
		const emit = (event: DictationEvent) => act(() => { for (const listener of listeners) listener(event); });
		try {
			const field = screen.getByLabelText("Message the agent");
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			emit({ type: "listening" });
			emit({ type: "text", text: "First sentence." });
			expect(composerWireText(field)).toBe("First sentence.");
			emit({ type: "text", text: "First sentence. Second sentence." });
			expect(composerWireText(field)).toBe("First sentence. Second sentence.");
			emit({ type: "end", text: "First sentence. Second sentence." });
			expect(composerWireText(field)).toBe("First sentence. Second sentence.");
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			emit({ type: "listening" });
			emit({ type: "text", text: "Third sentence." });
			expect(composerWireText(field)).toBe("First sentence. Second sentence. Third sentence.");
			emit({ type: "end", text: "Third sentence." });
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });
			expect(composerWireText(field)).toBe("First sentence. Second sentence. Third sentence.");
		} finally {
			view.unmount(); subscription.mockRestore(); start.mockRestore(); useUiStore.setState({ developerMode: previous, dictation: previousDictation });
		}
	});
	it("keeps a finished dictation in the composer without an undo row", async () => {
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const previous = useUiStore.getState().developerMode;
		const previousDictation = useUiStore.getState().dictation;
		useUiStore.setState({ developerMode: true, dictation: true });
		const view = render(<ChatComposer onSend={vi.fn()} />);
		const emit = (event: DictationEvent) => act(() => { for (const listener of listeners) listener(event); });
		try {
			const field = screen.getByLabelText("Message the agent");
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			emit({ type: "listening" });
			emit({ type: "text", text: "Hello" });
			emit({ type: "end", text: "Hello." });
			expect(composerWireText(field)).toBe("Hello.");
			expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
		} finally {
			view.unmount(); subscription.mockRestore(); start.mockRestore(); useUiStore.setState({ developerMode: previous, dictation: previousDictation });
		}
	});
	it("fills the empty box with a placeholder while listening and while finishing", async () => {
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const stop = vi.spyOn(dictationClient, "stop").mockResolvedValue();
		const previous = useUiStore.getState().developerMode;
		const previousDictation = useUiStore.getState().dictation;
		useUiStore.setState({ developerMode: true, dictation: true });
		const view = render(<ChatComposer onSend={vi.fn()} />);
		try {
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			expect(screen.getByText("Starting…")).toBeInTheDocument();
			expect(screen.queryByText("Start speaking")).not.toBeInTheDocument();
			act(() => { for (const listener of listeners) listener({ type: "listening" }); });
			expect(screen.getByText("Start speaking")).toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Stop dictation" }));
			expect(await screen.findByText("Transcribing…")).toBeInTheDocument();
			expect(screen.queryByText("Start speaking")).not.toBeInTheDocument();
		} finally {
			view.unmount(); subscription.mockRestore(); start.mockRestore(); stop.mockRestore(); useUiStore.setState({ developerMode: previous, dictation: previousDictation });
		}
	});
	it("ignores Enter pressed in another control while dictating, and still sends from the composer", async () => {
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const stop = vi.spyOn(dictationClient, "stop").mockResolvedValue();
		const previous = useUiStore.getState().developerMode;
		const previousDictation = useUiStore.getState().dictation;
		useUiStore.setState({ developerMode: true, dictation: true });
		const onSend = vi.fn();
		const view = render(<><input aria-label="Elsewhere" /><ChatComposer onSend={onSend} /></>);
		try {
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			act(() => { for (const listener of listeners) listener({ type: "listening" }); });
			fireEvent.keyDown(screen.getByLabelText("Elsewhere"), { key: "Enter" });
			expect(stop).not.toHaveBeenCalled();
			expect(onSend).not.toHaveBeenCalled();
			fireEvent.keyDown(window, { key: "Enter" });
			expect(stop).toHaveBeenCalledTimes(1);
		} finally {
			view.unmount(); subscription.mockRestore(); start.mockRestore(); stop.mockRestore(); useUiStore.setState({ developerMode: previous, dictation: previousDictation });
		}
	});
	it("waits for final corrections and sends once after repeated submission", async () => {
		const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		const listeners = new Set<(event: DictationEvent) => void>();
		const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		});
		const stop = vi.spyOn(dictationClient, "stop").mockResolvedValue();
		const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
		const previousDeveloperMode = useUiStore.getState().developerMode;
		const previousDictation = useUiStore.getState().dictation;
		useUiStore.setState({ developerMode: true, dictation: true });
		const onSend = vi.fn();
		const view = render(<ChatComposer onSend={onSend} />);
		try {
			await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
			act(() => {
				for (const listener of listeners) {
					listener({ type: "listening" });
					listener({ type: "text", text: "Change forty" });
				}
			});
			const form = screen.getByLabelText("Message the agent").closest("form");
			if (!form) throw new Error("Composer form missing");
			fireEvent.submit(form);
			fireEvent.submit(form);
			expect(stop).toHaveBeenCalledTimes(1);
			expect(onSend).not.toHaveBeenCalled();
			await act(async () => {
				for (const listener of listeners) listener({ type: "end", text: "Change 42." });
			});
			await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("Change 42."));
		} finally {
			view.unmount();
			platform.mockRestore();
			subscription.mockRestore();
			stop.mockRestore();
			start.mockRestore();
			useUiStore.setState({ developerMode: previousDeveloperMode, dictation: previousDictation });
		}
	});

it("Escape restores the draft and cancels a send waiting for dictation", async () => {
 const listeners = new Set<(event: DictationEvent) => void>();
 const subscription = vi.spyOn(dictationClient, "onEvent").mockImplementation((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; });
 const start = vi.spyOn(dictationClient, "start").mockResolvedValue();
 const stop = vi.spyOn(dictationClient, "stop").mockResolvedValue();
 const cancel = vi.spyOn(dictationClient, "cancel").mockResolvedValue();
 const previous = useUiStore.getState().developerMode;
 const previousDictation = useUiStore.getState().dictation;
 useUiStore.setState({ developerMode: true, dictation: true });
 const onSend = vi.fn();
 const view = render(<ChatComposer onSend={onSend} />);
 try {
  const field = screen.getByLabelText("Message the agent");
  await typeInComposer(field, "Keep my draft");
  expect(composerWireText(field)).toBe("Keep my draft");
  await userEvent.click(screen.getByRole("button", { name: /^Dictate$/ }));
  act(() => { for (const listener of listeners) { listener({ type: "listening" }); listener({ type: "text", text: "Discard these words" }); } });
  expect(field).toHaveAttribute("contenteditable", "false");
  fireEvent.keyDown(window, { key: "Enter" });
  expect(stop).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(field).toHaveTextContent("Keep my draft"));
  expect(field).not.toHaveTextContent("Discard these words");
  expect(cancel).toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
 } finally {
  view.unmount();subscription.mockRestore();start.mockRestore();stop.mockRestore();cancel.mockRestore();useUiStore.setState({ developerMode: previous, dictation: previousDictation });
 }
});
});

describe("queue hint while a send waits for its turn", () => {
	const QUEUED = "Next message you send will be queued";

	/** Every distinct placeholder state the box draws from now on, in order. */
	function watchPlaceholder(field: HTMLElement) {
		const drawn: (string | null)[] = [drawnPlaceholder(field)];
		const note = () => {
			const now = drawnPlaceholder(field);
			if (drawn.at(-1) !== now) drawn.push(now);
		};
		const observer = new MutationObserver(note);
		observer.observe(field.parentElement!, { subtree: true, childList: true, characterData: true, attributes: true });
		return () => {
			note();
			observer.disconnect();
			return drawn;
		};
	}

	it("draws the queue hint from the frame a send clears the box until its turn ends, never the old suggestion or the idle hint", async () => {
		const sessionId = "composer-queue-hint-through-send";
		const pending = deferred<void>();
		const onSend = vi.fn(() => pending.promise);
		const props = { draftSessionId: sessionId, onSend };
		const view = render(<ChatComposer {...props} promptSuggestion={{ id: "before", text: "Run the tests" }} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		expect(drawnPlaceholder(field)).toBe("suggestion: Run the tests");
		await typeInComposer(field, "Ship it");
		expect(drawnPlaceholder(field)).toBeNull();

		const stop = watchPlaceholder(field);
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		// The surface has not heard of the send yet: it still offers the suggestion
		// and has no turn to queue behind.
		await waitFor(() => expect(drawnPlaceholder(field)).toBe(QUEUED));
		expect(field.textContent).toBe("");
		expect(field).toHaveAccessibleDescription(QUEUED);

		// A task later the surface is busy with the send and has its echo.
		view.rerender(<ChatComposer {...props} busy sendPending willQueue />);
		expect(drawnPlaceholder(field)).toBe(QUEUED);

		// The daemon accepts before the snapshot holds the turn.
		await act(async () => pending.resolve());
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		// The surface's echo (and then the running turn) still says a next message queues.
		view.rerender(<ChatComposer {...props} willQueue />);
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));
		expect(drawnPlaceholder(field)).toBe(QUEUED);
		expect(stop()).toEqual([null, QUEUED]);

		// The turn finished: idle again, with the suggestion for the new turn.
		view.rerender(<ChatComposer {...props} promptSuggestion={{ id: "after", text: "Open a PR" }} />);
		await waitFor(() => expect(drawnPlaceholder(field)).toBe("suggestion: Open a PR"));
		view.rerender(<ChatComposer {...props} />);
		await waitFor(() => expect(drawnPlaceholder(field)).toBe("Ask anything, / for skills, @ for context"));
		expect(field).toHaveAccessibleDescription("Ask anything, / for skills, @ for context");
	});

	it("draws the queue hint from the frame a memory-only send clears the box", async () => {
		const pending = deferred<void>();
		const onSend = vi.fn(() => pending.promise);
		render(<ChatComposer onSend={onSend} promptSuggestion={{ id: "before", text: "Run the tests" }} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInComposer(field, "Ship it");

		const stop = watchPlaceholder(field);
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("Ship it"));
		await waitFor(() => expect(drawnPlaceholder(field)).toBe(QUEUED));
		expect(stop()).toEqual([null, QUEUED]);
		// With no surface here to report the echo or withdraw the suggestion, the box
		// offers it again once the send is answered: the hint does not stick.
		await act(async () => pending.resolve());
		await waitFor(() => expect(drawnPlaceholder(field)).toBe("suggestion: Run the tests"));
	});

	it("drops the queue hint when the send fails, with the draft back and nothing held over", async () => {
		const sessionId = "composer-queue-hint-failed-send";
		let rejectSend!: (error: unknown) => void;
		const pending = new Promise<void>((_resolve, reject) => { rejectSend = reject; });
		const onSend = vi.fn().mockReturnValueOnce(pending);
		const suggestion = { id: "before", text: "Run the tests" };
		render(<ChatComposer draftSessionId={sessionId} onSend={onSend} promptSuggestion={suggestion} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInComposer(field, "Ship it");

		const stop = watchPlaceholder(field);
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(drawnPlaceholder(field)).toBe(QUEUED));
		await act(async () => rejectSend({ code: "CHAT_RESUME_FAILED", message: "Could not resume" }));

		await waitFor(() => expect(field).toHaveTextContent("Ship it"));
		expect(stop()).toEqual([null, QUEUED, null]);
		// The draft is back, so no empty-field hint (queued or not) describes it.
		expect(field).not.toHaveAccessibleDescription(QUEUED);
		expect(field).not.toHaveAttribute("aria-description");
		// Nothing was sent, so emptying the box offers the earlier suggestion again.
		act(() => clearLexicalEditor(field));
		await waitFor(() => expect(drawnPlaceholder(field)).toBe("suggestion: Run the tests"));
	});

	it("returns to idle as soon as nothing is left to queue behind", async () => {
		const sessionId = "composer-queue-hint-fast-finish";
		const onSend = vi.fn().mockResolvedValue(undefined);
		const props = { draftSessionId: sessionId, onSend };
		const view = render(<ChatComposer {...props} promptSuggestion={{ id: "before", text: "Run the tests" }} />);
		const field = screen.getByLabelText("Message the agent") as HTMLElement;
		await typeInComposer(field, "Ship it");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		// Accepted and finished before the composer saw a running turn: the
		// surface reports nothing to queue behind, so the box is idle at once.
		view.rerender(<ChatComposer {...props} />);
		await waitFor(() => expect(drawnPlaceholder(field)).toBe("Ask anything, / for skills, @ for context"));
	});

	it("previews restored staged images from assetSessionId and skips bogus URLs when assetSessionId is empty", () => {
		const draftId = "new-chat:local";
		writeChatAttachments(draftId, [{
			id: "att-1",
			path: ".ao/attachments/attachment-1.png",
			name: "attachment-1.png",
			mimeType: "image/png",
			bytes: 123,
		}]);

		const view = render(
			<ChatComposer
				draftSessionId={draftId}
				assetSessionId=""
				assetBaseUrl="http://127.0.0.1:4000"
				onSend={vi.fn()}
			/>,
		);
		expect(view.container.querySelector("img")).toBeNull();

		view.rerender(
			<ChatComposer
				draftSessionId={draftId}
				assetSessionId="proj-1-42"
				assetBaseUrl="http://127.0.0.1:4000"
				onSend={vi.fn()}
			/>,
		);
		const img = view.container.querySelector("img");
		expect(img).not.toBeNull();
		expect(img?.getAttribute("src")).toBe(
			"http://127.0.0.1:4000/api/v1/sessions/proj-1-42/preview/files/.ao/attachments/attachment-1.png",
		);
	});

	it("syncs --composer-float-height on [data-composer-placement] via ResizeObserver and clears it on unmount", () => {
		const originalResizeObserver = window.ResizeObserver;
		const observers: Array<{ target?: Element; callback: ResizeObserverCallback; disconnected: boolean }> = [];
		class StubResizeObserver {
			record: { target?: Element; callback: ResizeObserverCallback; disconnected: boolean };
			constructor(callback: ResizeObserverCallback) {
				this.record = { callback, disconnected: false };
				observers.push(this.record);
			}
			observe(target: Element) { this.record.target = target; }
			unobserve() {}
			disconnect() { this.record.disconnected = true; }
		}
		window.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
		let stackHeight = 31.2;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.classList.contains("chat-composer-floating-stack")) {
				return { width: 600, height: stackHeight, top: 0, left: 0, right: 600, bottom: stackHeight, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
			}
			return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
		});

		try {
			const view = render(
				<div data-composer-placement="dock">
					<ChatComposer onSend={vi.fn()} notice={<div className="chat-composer-tasks">Running</div>} />
				</div>,
			);
			const placement = view.container.querySelector<HTMLElement>("[data-composer-placement='dock']")!;
			const stack = view.container.querySelector<HTMLElement>(".chat-composer-floating-stack")!;
			const observer = observers.find((entry) => entry.target === stack);
			expect(observer).toBeDefined();
			expect(placement.style.getPropertyValue("--composer-float-height")).toBe("32px");

			stackHeight = 84;
			act(() => { observer!.callback([], {} as ResizeObserver); });
			expect(placement.style.getPropertyValue("--composer-float-height")).toBe("84px");

			stackHeight = 0;
			act(() => { observer!.callback([], {} as ResizeObserver); });
			expect(placement.style.getPropertyValue("--composer-float-height")).toBe("");

			stackHeight = 48;
			act(() => { observer!.callback([], {} as ResizeObserver); });
			expect(placement.style.getPropertyValue("--composer-float-height")).toBe("48px");

			view.rerender(<div data-composer-placement="dock" />);
			expect(observer!.disconnected).toBe(true);
			expect(placement.style.getPropertyValue("--composer-float-height")).toBe("");
		} finally {
			rectSpy.mockRestore();
			window.ResizeObserver = originalResizeObserver;
		}
	});

	it("coordinates Cloud Desktop annotation staging with concurrent send so crop and text deliver together", async () => {
		const sessionId = "desktop-annotation-concurrent-send";
		const stage = deferred<string[]>();
		const onStageAttachments = vi.fn(() => stage.promise);
		const { onSend, field } = renderComposer({
			draftSessionId: sessionId,
			onStageAttachments,
		});

		await typeInComposer(field, "check this");
		const crop = new File([new Uint8Array([137, 80, 78, 71])], "cloud-desktop-region.png", { type: "image/png" });
		const annotationPromise = sendDesktopAnnotationToChat(sessionId, {
			text: "[Cloud Desktop region: 10,20 100x80]\nFix button alignment",
			file: crop,
		});

		await waitFor(() => expect(onStageAttachments).toHaveBeenCalledTimes(1));

		fireEvent.keyDown(field, { key: "Enter" });
		expect(onSend).not.toHaveBeenCalled();

		await act(async () => {
			stage.resolve([".ao/attachments/attachment-crop.png"]);
			await Promise.resolve();
		});

		await expect(annotationPromise).resolves.toEqual({ accepted: true });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		const [sentText] = onSend.mock.calls[0]!;
		expect(sentText).toContain("check this");
		expect(sentText).toContain("[Cloud Desktop region: 10,20 100x80]\nFix button alignment");
		expect(sentText).toContain(".ao/attachments/attachment-crop.png");
	});

	it("restores the held history draft before staging a Cloud Desktop annotation", async () => {
		const sessionId = "desktop-annotation-history-draft";
		const onStageAttachments = vi.fn(async () => [".ao/attachments/attachment-history.png"]);
		const { field } = renderComposer({
			draftSessionId: sessionId,
			sentMessages: ["old recalled message"],
			onStageAttachments,
		});

		await typeInComposer(field, "unsent work");
		await placeLexicalCaret(field, 0);
		fireEvent.keyDown(field, { key: "ArrowUp" });
		expect(composerWireText(field)).toBe("old recalled message");

		const crop = new File([new Uint8Array([137, 80, 78, 71])], "cloud-desktop-region.png", { type: "image/png" });
		const result = await sendDesktopAnnotationToChat(sessionId, {
			text: "[Cloud Desktop region: 0,0 50x50]\nInspect header",
			file: crop,
		});

		expect(result).toEqual({ accepted: true });
		expect(composerWireText(field)).toContain("unsent work");
		expect(composerWireText(field)).toContain("[Cloud Desktop region: 0,0 50x50]\nInspect header");
		expect(composerWireText(field)).not.toContain("old recalled message");
	});
});

describe("fresh sessions", () => {
	it("stages /clear, permits cancellation, and keeps the reset on its next delivery", async () => {
		const onDraftInput = vi.fn();
		const { field, onSend } = renderComposer({ onDraftInput, freshSessionEnabled: true, draftSessionId: "clear-composer", promptSuggestion: { id: "old-context", text: "Remember the old secret" } });
		await typeInComposer(field, "/clear");
		fireEvent.keyDown(field, { key: "Escape" });
		fireEvent.keyDown(field, { key: "Enter" });
		await screen.findByText("Your next message starts a fresh session.");
		expect(onDraftInput).toHaveBeenLastCalledWith("", 0);
		expect(onSend).not.toHaveBeenCalled();
		expect(screen.queryByText("Remember the old secret")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Keep the current session" }));
		expect(screen.queryByText("Your next message starts a fresh session.")).not.toBeInTheDocument();
		await typeInComposer(field, "/clear");
		fireEvent.keyDown(field, { key: "Enter" });
		await screen.findByText("Your next message starts a fresh session.");
		await typeInComposer(field, "Start without earlier context");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("Start without earlier context", undefined, expect.any(String), undefined, undefined, undefined, undefined, undefined, true));
	});

	it("keeps an excerpt reset locked until its retry is accepted", async () => {
		const sessionId = "clear-excerpt";
		writeChatExcerptReferences(sessionId, EXCERPTS);
		let accept!: () => void;
		const pending = new Promise<void>((resolve) => { accept = resolve; });
		const onSend = vi.fn().mockRejectedValueOnce(new Error("Connection lost")).mockReturnValue(pending);
		const { field } = renderComposer({ freshSessionEnabled: true, draftSessionId: sessionId, onSend });
		await typeInComposer(field, "/clear");
		fireEvent.keyDown(field, { key: "Enter" });
		await screen.findByText("Your next message starts a fresh session.");
		await typeInComposer(field, "Use this selection");
		fireEvent.keyDown(field, { key: "Enter" });
		const retry = await screen.findByRole("button", { name: "Retry message safely" });
		await waitFor(() => expect(retry).toBeEnabled());
		expect(screen.getByRole("button", { name: "Keep the current session" })).toBeDisabled();
		const id = onSend.mock.calls[0][2];
		expect(id).toBeTruthy();
		fireEvent.click(retry);
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1][2]).toBe(id);
		expect(onSend.mock.calls[1][8]).toBe(true);
		expect(screen.getByRole("button", { name: "Keep the current session" })).toBeDisabled();
		await act(async () => { accept(); await pending; });
		await waitFor(() => expect(screen.queryByText("Your next message starts a fresh session.")).not.toBeInTheDocument());
		expect(readChatSessionDraft(sessionId).composer.resetContext).toBeUndefined();
	});
});

describe("debounced draft persistence", () => {
	it("flushes pending drafts synchronously on blur, unmount, scope switch, pagehide, and hidden visibilitychange", async () => {
		const s0 = "debounce-flush-blur";
		const blurred = render(<ChatComposer onSend={vi.fn()} draftSessionId={s0} />);
		const blurField = screen.getByLabelText("Message the agent");
		await typeInComposer(blurField, "before blur");
		expect(readChatSessionDraft(s0).composer.text).toBe("");
		fireEvent.blur(blurField);
		expect(readChatSessionDraft(s0).composer.text).toBe("before blur");
		blurred.unmount();

		const s1 = "debounce-flush-unmount";
		const first = render(<ChatComposer onSend={vi.fn()} draftSessionId={s1} />);
		await typeInComposer(screen.getByLabelText("Message the agent"), "before unmount");
		expect(readChatSessionDraft(s1).composer.text).toBe("");
		first.unmount();
		expect(readChatSessionDraft(s1).composer.text).toBe("before unmount");

		const s2 = "debounce-flush-scope-a";
		const s3 = "debounce-flush-scope-b";
		const switched = render(<ChatComposer onSend={vi.fn()} draftSessionId={s2} />);
		await typeInComposer(screen.getByLabelText("Message the agent"), "scope a draft");
		expect(readChatSessionDraft(s2).composer.text).toBe("");
		switched.rerender(<ChatComposer onSend={vi.fn()} draftSessionId={s3} />);
		expect(readChatSessionDraft(s2).composer.text).toBe("scope a draft");
		await typeInComposer(screen.getByLabelText("Message the agent"), "on pagehide");
		expect(readChatSessionDraft(s3).composer.text).toBe("");
		act(() => {
			window.dispatchEvent(new Event("pagehide"));
		});
		expect(readChatSessionDraft(s3).composer.text).toBe("on pagehide");

		await typeInComposer(screen.getByLabelText("Message the agent"), " hidden");
		expect(readChatSessionDraft(s3).composer.text).toBe("on pagehide");
		const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
		Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
		try {
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
			expect(readChatSessionDraft(s3).composer.text).toBe("on pagehide hidden");
		} finally {
			if (hiddenDescriptor) Object.defineProperty(document, "hidden", hiddenDescriptor);
			else delete (document as { hidden?: boolean }).hidden;
			switched.unmount();
		}
	});

	it("retains no pending flush callbacks across re-renders, typing, blurring, and unmounting", async () => {
		const sessionId = "debounce-flush-no-leak";
		const scopeKey = chatDraftScopeKey(sessionId);
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(0);

		const onSend = vi.fn();
		const view = render(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="first" />);
		const field = screen.getByLabelText("Message the agent");

		await typeInComposer(field, "hello");
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(1);

		view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="second" />);
		await typeInComposer(field, " world");
		view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="third" />);
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(1);

		fireEvent.blur(field);
		expect(readChatSessionDraft(sessionId).composer.text).toBe("hello world");
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(0);

		await typeInComposer(field, " pagehide");
		view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="fourth" />);
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(1);
		act(() => {
			window.dispatchEvent(new Event("pagehide"));
		});
		expect(readChatSessionDraft(sessionId).composer.text).toBe("hello world pagehide");
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(0);

		await typeInComposer(field, " hidden");
		view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="fifth" />);
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(1);
		const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
		Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
		try {
			act(() => {
				document.dispatchEvent(new Event("visibilitychange"));
			});
			expect(readChatSessionDraft(sessionId).composer.text).toBe("hello world pagehide hidden");
			expect(pendingDraftFlushCountForTest(scopeKey)).toBe(0);
		} finally {
			if (hiddenDescriptor) Object.defineProperty(document, "hidden", hiddenDescriptor);
			else delete (document as { hidden?: boolean }).hidden;
		}

		await typeInComposer(field, " unmount");
		view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionId} emptyPlaceholder="sixth" />);
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(1);

		view.unmount();
		expect(readChatSessionDraft(sessionId).composer.text).toBe("hello world pagehide hidden unmount");
		expect(pendingDraftFlushCountForTest(scopeKey)).toBe(0);
		expect(pendingDraftFlushCountForTest()).toBe(0);
		expect(pendingChatDraftFlusherCountForTest()).toBe(0);
	});

	it("flushes a pending debounced draft under full localStorage and surfaces persistence-failed before Close Window or beforeunload", async () => {
		const sessionId = "debounce-close-window-quota";
		writeChatComposerText(sessionId, "old saved draft");
		const unsaved = "old saved draft + unsaved";
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (JSON.parse(value).composer?.text === unsaved) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		const publishRisk = vi.spyOn(window.ao!.app, "setChatDraftRisk");
		const view = render(<ChatComposer onSend={vi.fn()} draftSessionId={sessionId} emptyPlaceholder="first" />);
		const field = screen.getByLabelText("Message the agent");
		try {
			expect(pendingChatDraftFlusherCountForTest()).toBe(1);
			await typeInComposer(field, " + unsaved");
			view.rerender(<ChatComposer onSend={vi.fn()} draftSessionId={sessionId} emptyPlaceholder="second" />);
			expect(pendingChatDraftFlusherCountForTest()).toBe(1);
			expect(getChatDraftBoundary(sessionId)).toBeUndefined();
			expect(getWindowChatDraftRisks()).toEqual([]);

			let flushedRisks: readonly string[] = [];
			act(() => {
				flushedRisks = flushAndGetWindowChatDraftRisks();
			});
			expect(flushedRisks).toEqual(["persistence-failed"]);
			expect(getChatDraftBoundary(sessionId)).toBe("persistence-failed");
			expect(screen.getByRole("alert")).toBeInTheDocument();
			expect(readChatSessionDraft(sessionId).composer.text).toBe("old saved draft");
		} finally {
			view.unmount();
			setItem.mockRestore();
			clearFailedInactiveDraftWritesForTest();
		}
		expect(pendingChatDraftFlusherCountForTest()).toBe(0);

		const unloadSessionId = "debounce-beforeunload-quota";
		writeChatComposerText(unloadSessionId, "initial draft");
		const unloadUnsaved = "initial draft + pending";
		const unloadSetItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (JSON.parse(value).composer?.text === unloadUnsaved) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		const unloadView = render(<ChatComposer onSend={vi.fn()} draftSessionId={unloadSessionId} />);
		const unloadField = screen.getByLabelText("Message the agent");
		try {
			await typeInComposer(unloadField, " + pending");
			expect(getChatDraftBoundary(unloadSessionId)).toBeUndefined();
			publishRisk.mockClear();

			const beforeUnload = new Event("beforeunload", { cancelable: true });
			act(() => {
				window.dispatchEvent(beforeUnload);
			});
			expect(beforeUnload.defaultPrevented).toBe(true);
			expect(getChatDraftBoundary(unloadSessionId)).toBe("persistence-failed");
			expect(publishRisk).toHaveBeenCalledWith(
				["persistence-failed"],
				expect.objectContaining({ detail: expect.stringContaining("could not be saved locally") }),
			);
		} finally {
			unloadView.unmount();
			unloadSetItem.mockRestore();
			publishRisk.mockRestore();
			clearFailedInactiveDraftWritesForTest();
		}
		expect(pendingChatDraftFlusherCountForTest()).toBe(0);
	});

	it("keeps persistence-failed in the window close snapshot after an unmount save fails under full localStorage until recovered and saved", async () => {
		const sessionA = "inactive-failed-draft-close-a";
		const sessionB = "inactive-failed-draft-close-b";
		const unsavedA = "draft retained after Cmd+N";
		const unsavedB = "second inactive retained draft";
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		let blockA = true;
		let blockB = true;
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			const text = JSON.parse(value).composer?.text;
			if ((blockA && text === unsavedA) || (blockB && text === unsavedB)) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		const publishRisk = vi.spyOn(window.ao!.app, "setChatDraftRisk");
		let viewA: ReturnType<typeof render> | undefined;
		let viewB: ReturnType<typeof render> | undefined;
		let remountedA: ReturnType<typeof render> | undefined;
		try {
			viewA = render(<ChatComposer onSend={vi.fn()} draftSessionId={sessionA} />);
			await typeInComposer(screen.getByLabelText("Message the agent"), unsavedA);
			expect(readChatSessionDraft(sessionA).composer.text).toBe("");

			publishRisk.mockClear();
			viewA.unmount();
			viewA = undefined;

			expect(pendingChatDraftFlusherCountForTest()).toBe(0);
			expect(getChatDraftBoundary(sessionA)).toBeUndefined();
			expect(getWindowChatDraftRisks()).toEqual(["persistence-failed"]);
			expect(flushAndGetWindowChatDraftRisks()).toEqual(["persistence-failed"]);
			expect(publishRisk).toHaveBeenLastCalledWith(
				["persistence-failed"],
				expect.objectContaining({ detail: expect.stringContaining("could not be saved locally") }),
			);

			viewB = render(<ChatComposer onSend={vi.fn()} draftSessionId={sessionB} />);
			await typeInComposer(screen.getByLabelText("Message the agent"), unsavedB);
			viewB.unmount();
			viewB = undefined;

			blockA = false;
			remountedA = render(<ChatComposer onSend={vi.fn()} draftSessionId={sessionA} />);
			await waitFor(() => expect(readChatSessionDraft(sessionA).composer.text).toBe(unsavedA));
			remountedA.unmount();
			remountedA = undefined;

			expect(getWindowChatDraftRisks()).toEqual(["persistence-failed"]);
			expect(flushAndGetWindowChatDraftRisks()).toEqual(["persistence-failed"]);

			blockB = false;
			publishRisk.mockClear();
			expect(flushAndGetWindowChatDraftRisks()).toEqual([]);
			expect(getWindowChatDraftRisks()).toEqual([]);
			expect(readChatSessionDraft(sessionB).composer.text).toBe(unsavedB);
			expect(publishRisk).toHaveBeenLastCalledWith([], expect.objectContaining({ stay: "Stay" }));
		} finally {
			viewA?.unmount();
			viewB?.unmount();
			remountedA?.unmount();
			setItem.mockRestore();
			publishRisk.mockRestore();
			clearFailedInactiveDraftWritesForTest();
		}
	});

	it("preserves a follow-up draft whose hidden Activity flush hits storage quota when the earlier optimistic send resolves", async () => {
		const sessionId = "debounce-hidden-quota-optimistic-send";
		const firstSend = deferred<void>();
		const onSend = vi.fn().mockReturnValueOnce(firstSend.promise).mockResolvedValue(undefined);
		const surface = (mode: "hidden" | "visible") => (
			<Activity mode={mode}>
				<ChatComposer onSend={onSend} draftSessionId={sessionId} />
			</Activity>
		);
		const view = render(surface("visible"));
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "original request");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));

		const followUp = "unsaved follow-up draft";
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		let failWrite = true;
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (failWrite && JSON.parse(value).composer?.text === followUp) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		try {
			await typeInComposer(field, followUp);
			expect(composerWireText(field)).toBe(followUp);
			expect(readChatSessionDraft(sessionId).composer.text).toBe("");

			view.rerender(surface("hidden"));
			expect(readChatSessionDraft(sessionId).composer.text).toBe("");

			await act(async () => {
				firstSend.resolve();
				await firstSend.promise;
			});

			view.rerender(surface("visible"));
			const resumedField = screen.getByLabelText("Message the agent");
			expect(composerWireText(resumedField)).toBe(followUp);
			expect(screen.getByRole("alert")).toHaveTextContent("couldn’t be cleared");

			failWrite = false;
			await userEvent.click(screen.getByRole("button", { name: "Finish clearing accepted message" }));
			await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
			expect(composerWireText(resumedField)).toBe(followUp);
			expect(readChatSessionDraft(sessionId).composer.text).toBe(followUp);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();

			fireEvent.keyDown(resumedField, { key: "Enter" });
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
			expect(onSend.mock.calls.map(([text]) => text)).toEqual(["original request", followUp]);
		} finally {
			setItem.mockRestore();
			view.unmount();
		}
	});

	it("retains a failed inactive-scope flush across scope switches without dirtying the active scope and recovers it on return", async () => {
		const sessionA = "debounce-scope-switch-quota-a";
		const sessionB = "debounce-scope-switch-quota-b";
		writeChatComposerText(sessionA, "saved draft A");
		writeChatComposerText(sessionB, "saved draft B");
		const composerRef = createRef<ChatComposerHandle>();
		const view = render(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
		const field = screen.getByLabelText("Message the agent");
		await waitFor(() => expect(composerWireText(field)).toBe("saved draft A"));

		const unsavedA = "saved draft A + unsaved";
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		let failWrite = true;
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (failWrite && JSON.parse(value).composer?.text === unsavedA) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		try {
			await typeInComposer(field, " + unsaved");
			expect(composerWireText(field)).toBe(unsavedA);
			expect(readChatSessionDraft(sessionA).composer.text).toBe("saved draft A");

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionB} />);
			await waitFor(() => expect(composerWireText(field)).toBe("saved draft B"));
			expect(readChatSessionDraft(sessionA).composer.text).toBe("saved draft A");
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(false);

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
			await waitFor(() => expect(composerWireText(field)).toBe(unsavedA));
			expect(screen.getByRole("alert")).toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(true);
			expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionB} />);
			await waitFor(() => expect(composerWireText(field)).toBe("saved draft B"));
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(false);

			failWrite = false;
			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
			await waitFor(() => expect(composerWireText(field)).toBe(unsavedA));
			expect(readChatSessionDraft(sessionA).composer.text).toBe(unsavedA);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(false);
		} finally {
			setItem.mockRestore();
			view.unmount();
		}
	});

	it("preserves a failed draft save across a real unmount before the debounce expires and recovers it on remount", async () => {
		const sessionId = "debounce-real-unmount-quota";
		writeChatComposerText(sessionId, "old saved draft");
		const unsaved = "old saved draft + unsaved";
		const storage = window.localStorage;
		const write = storage.setItem.bind(storage);
		let failWrite = true;
		const setItem = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
			if (failWrite && JSON.parse(value).composer?.text === unsaved) {
				throw new DOMException("full", "QuotaExceededError");
			}
			write(key, value);
		});
		const composerRef = createRef<ChatComposerHandle>();
		let mounted: ReturnType<typeof render> | undefined;
		try {
			mounted = render(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionId} />);
			const firstField = screen.getByLabelText("Message the agent");
			await typeInComposer(firstField, " + unsaved");
			expect(composerWireText(firstField)).toBe(unsaved);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(readChatSessionDraft(sessionId).composer.text).toBe("old saved draft");

			mounted.unmount();
			mounted = undefined;
			expect(readChatSessionDraft(sessionId).composer.text).toBe("old saved draft");

			mounted = render(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionId} />);
			const remountedField = screen.getByLabelText("Message the agent");
			await waitFor(() => expect(composerWireText(remountedField)).toBe(unsaved));
			expect(screen.getByRole("alert")).toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(true);
			expect(readChatSessionDraft(sessionId).composer.text).toBe("old saved draft");

			mounted.unmount();
			mounted = undefined;
			failWrite = false;

			mounted = render(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionId} />);
			const recoveredField = screen.getByLabelText("Message the agent");
			await waitFor(() => expect(composerWireText(recoveredField)).toBe(unsaved));
			expect(readChatSessionDraft(sessionId).composer.text).toBe(unsaved);
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(false);
		} finally {
			setItem.mockRestore();
			mounted?.unmount();
		}
	});

	it("keeps a failed inactive draft in unsaved recovery when retry hits a revision mismatch", async () => {
		const sessionA = "debounce-mismatch-recovery-a";
		const sessionB = "debounce-mismatch-recovery-b";
		writeChatComposerText(sessionA, "stored draft A");
		writeChatComposerText(sessionB, "stored draft B");
		const unsavedA = "stored draft A + unsaved";
		const storage = window.localStorage;
		const read = storage.getItem.bind(storage);
		let failReadA = false;
		const getItem = vi.spyOn(storage, "getItem").mockImplementation((key) => {
			if (failReadA && key.includes(sessionA)) {
				throw new DOMException("blocked", "SecurityError");
			}
			return read(key);
		});
		const composerRef = createRef<ChatComposerHandle>();
		const view = render(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
		const field = screen.getByLabelText("Message the agent");
		try {
			await typeInComposer(field, " + unsaved");
			expect(composerWireText(field)).toBe(unsavedA);
			failReadA = true;

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionB} />);
			await waitFor(() => expect(composerWireText(field)).toBe("stored draft B"));

			failReadA = false;
			expect(readChatSessionDraft(sessionA).composer.text).toBe("stored draft A");

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
			await waitFor(() => expect(composerWireText(field)).toBe(unsavedA));
			expect(screen.getByRole("alert")).toBeInTheDocument();
			expect(composerRef.current?.hasUnsavedText?.()).toBe(true);
			expect(readChatSessionDraft(sessionA).composer.text).toBe("stored draft A");

			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionB} />);
			await waitFor(() => expect(composerWireText(field)).toBe("stored draft B"));
			view.rerender(<ChatComposer focusRef={composerRef} onSend={vi.fn()} draftSessionId={sessionA} />);
			await waitFor(() => expect(composerWireText(field)).toBe(unsavedA));
			expect(screen.getByRole("alert")).toBeInTheDocument();
			expect(readChatSessionDraft(sessionA).composer.text).toBe("stored draft A");
		} finally {
			getItem.mockRestore();
			view.unmount();
		}
	});

	it("clears a retained failed inactive write when clearAcceptedDraft resets the stored draft", async () => {
		const sessionA = "debounce-clear-accepted-resets-failed-a";
		const sessionB = "debounce-clear-accepted-resets-failed-b";
		const firstSend = deferred<void>();
		const onSend = vi.fn().mockReturnValueOnce(firstSend.promise).mockResolvedValue(undefined);
		const storage = window.localStorage;
		const read = storage.getItem.bind(storage);
		let failReadA = false;
		const getItem = vi.spyOn(storage, "getItem").mockImplementation((key) => {
			if (failReadA && key.includes(sessionA)) {
				throw new DOMException("blocked", "SecurityError");
			}
			return read(key);
		});
		const view = render(<ChatComposer onSend={onSend} draftSessionId={sessionA} />);
		const field = screen.getByLabelText("Message the agent");
		try {
			await typeInComposer(field, "first request");
			fireEvent.keyDown(field, { key: "Enter" });
			await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
			await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));

			await typeInComposer(field, "stale failed draft");
			failReadA = true;
			view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionB} />);
			await waitFor(() => expect(composerWireText(field)).toBe(""));

			failReadA = false;
			await act(async () => {
				firstSend.resolve();
				await firstSend.promise;
			});
			expect(readChatSessionDraft(sessionA).composer.text).toBe("");
			expect(readChatSessionDraft(sessionA).composer.revision).toBe(0);

			view.rerender(<ChatComposer onSend={onSend} draftSessionId={sessionA} />);
			await waitFor(() => expect(composerWireText(field)).toBe(""));
			expect(readChatSessionDraft(sessionA).composer.text).toBe("");
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		} finally {
			getItem.mockRestore();
			view.unmount();
		}
	});

	it("keeps modifier tracking across steering eligibility changes without re-rendering while steering is unavailable", async () => {
		useUiStore.setState({ chatSendKeyMode: "enter", chatFollowUpMode: "queue" });
		const onSend = vi.fn().mockResolvedValue(undefined);
		const onSteer = vi.fn().mockResolvedValue(undefined);
		const onRender = vi.fn();
		const view = render(
			<Profiler id="composer-modifier-tracking" onRender={onRender}>
				<ChatComposer onSend={onSend} onSteer={onSteer} willQueue canSteer={false} />
			</Profiler>,
		);
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "steer when running");
		expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();

		onRender.mockClear();
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true }));
		});
		expect(onRender).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Queue message" })).toBeInTheDocument();

		view.rerender(
			<Profiler id="composer-modifier-tracking" onRender={onRender}>
				<ChatComposer onSend={onSend} onSteer={onSteer} willQueue canSteer />
			</Profiler>,
		);
		expect(screen.getByRole("button", { name: "Steer message" })).toBeEnabled();

		await userEvent.click(screen.getByRole("button", { name: "Steer message" }));
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		expect(onSteer.mock.calls[0]?.[0]).toBe("steer when running");
		expect(onSend).not.toHaveBeenCalled();

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", metaKey: false }));
		});
		await typeInComposer(field, "next queued");
		expect(screen.getByRole("button", { name: "Queue message" })).toBeEnabled();
		view.unmount();
	});
});

describe("post-paint snapshot deferral", () => {
	async function insertCharactersWithoutPaint(field: HTMLElement, text: string) {
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
		if (!editor) throw new Error("Expected a Lexical editor");
		await act(async () => {
			field.focus();
			editor.update(() => $getRoot().selectEnd(), { discrete: true });
			for (const character of text) {
				editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, character);
			}
		});
	}

	it("keeps what was typed just before a Cloud Desktop annotation arrives", async () => {
		const sessionId = "desktop-annotation-unpublished-text";
		const { field } = renderComposer({ draftSessionId: sessionId });
		await typeInComposer(field, "look at");
		await insertCharactersWithoutPaint(field, " this");
		await act(async () => { await sendDesktopAnnotationToChat(sessionId, { text: "[Cloud Desktop region]" }); });
		expect(composerWireText(field)).toContain("look at this");
		expect(readChatSessionDraft(sessionId).composer.text).toContain("look at this");
		await act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
	});

	it("defers snapshot publication past paint and coalesces rapid keystrokes", async () => {
		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			const onDraftInput = vi.fn();
			const { field } = renderComposer({ onDraftInput });
			frames.length = 0;
			onDraftInput.mockClear();

			await insertCharactersWithoutPaint(field, "hi");
			expect(composerWireText(field)).toBe("hi");
			expect(onDraftInput).not.toHaveBeenCalled();
			expect(frames).toHaveLength(1);

			act(() => {
				frames.shift()!(16);
			});
			expect(onDraftInput).not.toHaveBeenCalled();

			act(() => {
				vi.advanceTimersByTime(0);
			});
			expect(onDraftInput).toHaveBeenCalledTimes(1);
			expect(onDraftInput).toHaveBeenCalledWith("hi", 2, false);
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("flushes synchronously on Enter immediately after typing and submits the exact latest text", async () => {
		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			const onSend = vi.fn().mockResolvedValue(undefined);
			const onDraftInput = vi.fn();
			const { field } = renderComposer({ onSend, onDraftInput });
			frames.length = 0;
			onDraftInput.mockClear();

			await insertCharactersWithoutPaint(field, "instant send");
			expect(onDraftInput).not.toHaveBeenCalled();
			expect(frames).toHaveLength(1);

			await act(async () => {
				fireEvent.keyDown(field, { key: "Enter" });
			});
			expect(onDraftInput).toHaveBeenCalledWith("instant send", "instant send".length, false);
			expect(onSend).toHaveBeenCalledTimes(1);
			expect(onSend.mock.calls[0]?.[0]).toBe("instant send");
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("flushes an edited recalled message on unmount before paint while keeping an unedited recall out of draft storage", async () => {
		const editedSessionId = "post-paint-recall-edited";
		writeChatComposerText(editedSessionId, "saved draft");
		const editedView = render(<ChatComposer onSend={vi.fn()} draftSessionId={editedSessionId} sentMessages={["earlier question"]} />);
		const editedField = screen.getByLabelText("Message the agent");
		await placeLexicalCaret(editedField, 0);
		fireEvent.keyDown(editedField, { key: "ArrowUp" });
		expect(composerWireText(editedField)).toBe("earlier question");
		expect(readChatSessionDraft(editedSessionId).composer.text).toBe("saved draft");

		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			frames.length = 0;
			await insertCharactersWithoutPaint(editedField, " edited");
			expect(composerWireText(editedField)).toBe("earlier question edited");
			expect(frames).toHaveLength(1);
			expect(readChatSessionDraft(editedSessionId).composer.text).toBe("saved draft");

			editedView.unmount();
			expect(readChatSessionDraft(editedSessionId).composer.text).toBe("earlier question edited");
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}

		const uneditedSessionId = "post-paint-recall-unedited";
		writeChatComposerText(uneditedSessionId, "saved draft");
		const uneditedView = render(<ChatComposer onSend={vi.fn()} draftSessionId={uneditedSessionId} sentMessages={["earlier question"]} />);
		const uneditedField = screen.getByLabelText("Message the agent");
		await placeLexicalCaret(uneditedField, 0);
		fireEvent.keyDown(uneditedField, { key: "ArrowUp" });
		expect(composerWireText(uneditedField)).toBe("earlier question");

		vi.useFakeTimers();
		frames.length = 0;
		const uneditedRafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const uneditedCancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			await insertCharactersWithoutPaint(uneditedField, "!");
			const editor = (uneditedField as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
			await act(async () => {
				editor.update(() => {
					const last = $getRoot().getLastDescendant();
					if ($isTextNode(last)) last.setTextContent("earlier question");
				}, { discrete: true });
			});
			expect(composerWireText(uneditedField)).toBe("earlier question");
			expect(frames).toHaveLength(1);

			uneditedView.unmount();
			expect(readChatSessionDraft(uneditedSessionId).composer.text).toBe("saved draft");
		} finally {
			uneditedRafSpy.mockRestore();
			uneditedCancelSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("clears recall browsing when a hidden composer flushes an edited recall so ArrowDown after resuming keeps the edit", async () => {
		const sessionId = "post-paint-recall-hidden-resume";
		writeChatComposerText(sessionId, "saved draft");
		const surface = (mode: "hidden" | "visible") => (
			<Activity mode={mode}>
				<ChatComposer onSend={vi.fn()} draftSessionId={sessionId} sentMessages={["earlier question"]} />
			</Activity>
		);
		const view = render(surface("visible"));
		const field = screen.getByLabelText("Message the agent");
		await placeLexicalCaret(field, 0);
		fireEvent.keyDown(field, { key: "ArrowUp" });
		expect(composerWireText(field)).toBe("earlier question");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("saved draft");

		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			frames.length = 0;
			const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
			await act(async () => {
				editor.update(() => {
					$getRoot().getLastDescendant()?.remove();
					$getRoot().selectEnd();
				}, { discrete: true });
			});
			expect(composerWireText(field)).toBe("");
			expect(frames).toHaveLength(1);
			expect(readChatSessionDraft(sessionId).composer.text).toBe("saved draft");

			view.rerender(surface("hidden"));
			expect(readChatSessionDraft(sessionId).composer.text).toBe("");
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}

		view.rerender(surface("visible"));
		const resumedField = screen.getByLabelText("Message the agent");
		fireEvent.keyDown(resumedField, { key: "ArrowDown" });
		expect(composerWireText(resumedField)).toBe("");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("");
	});

	it("flushes a pending queued-edit keystroke to onQueuedDraftChange on unmount before paint", async () => {
		const onQueuedDraftChange = vi.fn();
		const view = render(
			<ChatComposer
				onSend={vi.fn()}
				editingQueuedTurnId="queued-unmount"
				draftSeed={{ id: "queued-unmount", text: "queued draft" }}
				onQueuedDraftChange={onQueuedDraftChange}
			/>,
		);
		const field = screen.getByLabelText("Message the agent");
		expect(composerWireText(field)).toBe("queued draft");

		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			frames.length = 0;
			onQueuedDraftChange.mockClear();

			await insertCharactersWithoutPaint(field, "!");
			expect(composerWireText(field)).toBe("queued draft!");
			expect(frames).toHaveLength(1);
			expect(onQueuedDraftChange).not.toHaveBeenCalled();

			view.unmount();
			expect(onQueuedDraftChange).toHaveBeenCalledTimes(1);
			expect(onQueuedDraftChange).toHaveBeenCalledWith("queued draft!");
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("keeps restored send text enabled on reveal when a send is rejected after a hidden erase", async () => {
		const sessionId = "post-paint-hidden-erase-rejected-send";
		let rejectSend!: (reason: unknown) => void;
		const firstSend = new Promise<void>((_, reject) => {
			rejectSend = reject;
		});
		const onSend = vi.fn().mockReturnValueOnce(firstSend).mockResolvedValue(undefined);
		const onDraftEmptyChange = vi.fn();
		const surface = (mode: "hidden" | "visible") => (
			<Activity mode={mode}>
				<ChatComposer onSend={onSend} onDraftEmptyChange={onDraftEmptyChange} draftSessionId={sessionId} />
			</Activity>
		);
		const view = render(surface("visible"));
		const field = screen.getByLabelText("Message the agent");
		await typeInComposer(field, "original request");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		await waitFor(() => expect(field).toHaveAttribute("contenteditable", "true"));

		await typeInComposer(field, "temp");
		expect(onDraftEmptyChange).toHaveBeenLastCalledWith(false);

		vi.useFakeTimers();
		const frames: FrameRequestCallback[] = [];
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			frames.push(cb);
			return frames.length;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
		try {
			frames.length = 0;
			const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
			await act(async () => {
				editor.update(() => {
					$getRoot().getLastDescendant()?.remove();
					$getRoot().selectEnd();
				}, { discrete: true });
			});
			expect(composerWireText(field)).toBe("");
			expect(frames).toHaveLength(1);

			view.rerender(surface("hidden"));
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
			vi.useRealTimers();
		}

		await act(async () => {
			rejectSend({ code: "validation_error", message: "Request was rejected" });
			await Promise.resolve();
			await Promise.resolve();
		});

		view.rerender(surface("visible"));
		const resumedField = screen.getByLabelText("Message the agent");
		expect(composerWireText(resumedField)).toBe("original request");
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
		expect(onDraftEmptyChange).toHaveBeenLastCalledWith(false);

		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls.map(([text]) => text)).toEqual(["original request", "original request"]);
		view.unmount();
	});
});
