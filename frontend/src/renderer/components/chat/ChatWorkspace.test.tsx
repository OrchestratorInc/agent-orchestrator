import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { findRange, renderedFindBlocks } from "../../lib/chat-find";
import { captureExcerptSnapshot, renderedExcerptRange } from "../../lib/chat-excerpt-snapshot";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import { formatArtifactCommentsWithMessage, parseArtifactCommentMessage } from "../../../shared/artifact-comment-batch";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { isMacPlatform } from "../../lib/platform";
import { clientForSessionHost } from "../../lib/host-clients";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { captureFileReference } from "../../../shared/chat-file-reference";
import { NewChatOffer } from "./WorkerUpdates";
import { FileAnnotationPreview } from "./FileAnnotationPreview";
import { toSnapshot } from "./CloudSessionChatSurface";
import { ChatComposer } from "./ChatComposer";
import { CommentMarkersContext } from "./AsideMarker";
import { act, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { heldArtifactNoteIds } from "./ArtifactNotesCards";
import userEvent from "@testing-library/user-event";
import { Activity, Component, Profiler, StrictMode, useState, type ComponentProps, type ReactNode } from "react";
import * as fileAttachments from "../../hooks/useFileAttachments";
import { drawnComposerPlaceholder, placeLexicalCaret, typeInLexicalEditor } from "../../test/lexical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityRevealScrollDelta, ChatWorkspace, CHAT_WELCOME_HEADINGS, ORCHESTRATOR_WELCOME_HEADINGS, SENT_OUTSIDE_TRANSCRIPT, currentScrollMarker, forgetReadingPositions, promptSpacerHeight, promptTopInset, type ChatFindRequest } from "./ChatWorkspace";
import { onComposerSent } from "../../lib/guided-tour-signals";
import { resetSwipeClaim, swipeClaimed } from "../../lib/swipe-ownership";
import { AssistantMessage, BubbleReplies, ChatBotIdentity, HideTurnChanges, HumanMessage, LiveWorkingMarkOverride, OriginMessage, QUIET_SETUP_MS, ReportChatSetUp, STALLED_SETUP_MS } from "./ChatTimelineItems";
import { AutomationMessage } from "./AutomationMessage";
import { cloudPullRequestAutomation } from "../../../../../packages/shared/chat/pull-request-automation";
import { ChatLinkProvider } from "./ChatMarkdown";
import {
	chatFixture,
	chatFixtureEmpty,
	chatFixtureLongHistory,
	chatFixtureSettled,
	chatFixtureThreadError,
} from "../../lib/chat-fixture";
import { appI18n } from "../../i18n";
import type { ChatSteerOutcome, ConversationActivity, ConversationItem, ConversationMessage, ConversationSnapshot, ConversationTurn } from "../../types/conversation";
import type { ConversationLocalEcho } from "../../hooks/useConversation";
import { setApiBaseUrl } from "../../lib/api-client";
import { useUiStore } from "../../stores/ui-store";
import { handOffComposerDraft, hasChatComposer, hasChatSurface } from "../../lib/chat-context-bus";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../../types/workspace";
import {
	getChatComposerMutation,
	getChatInlineEditMutation,
	prepareChatInlineEditDelivery,
	readChatElicitationDraft,
	readChatSessionDraft,
	writeChatElicitationDraft,
	writeChatInlineEdit,
	writeChatComposerText,
	writeChatExcerptReferences,
} from "../../lib/chat-drafts";
import {
	getChatDraftBoundaries,
	getChatDraftBoundary,
} from "../../lib/chat-draft-boundary";
import { renderChat as render } from "../../test/render-chat";
import codexInput from "../../../../../backend/pkg/chatdriver/codexappserver/testdata/user_input.json";

vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("../../hooks/useAgentAccounts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useAgentAccounts")>()),
	useSessionAgentAccounts: () => ({ data: {}, isPending: false }),
}));

const renameSessionMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const virtualizerOptionsSpy = vi.hoisted(() => ({
	current: undefined as ((options: { getItemKey?: (index: number) => unknown }) => void) | undefined,
}));
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
	return {
		...actual,
		useVirtualizer: ((options: Parameters<typeof actual.useVirtualizer>[0]) => {
			virtualizerOptionsSpy.current?.(options);
			return actual.useVirtualizer(options);
		}) as typeof actual.useVirtualizer,
	};
});
let restoreTimelineGeometry: (() => void) | undefined;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const chatWelcomeHeadingPattern = () =>
	new RegExp(`^(${CHAT_WELCOME_HEADINGS.map((key) => escapeRegExp(appI18n.t(key))).join("|")})$`);
const orchestratorWelcomeHeadingPattern = () =>
	new RegExp(`^(${ORCHESTRATOR_WELCOME_HEADINGS.map((key) => escapeRegExp(appI18n.t(key))).join("|")})$`);

/** Emulate browser geometry and scroll range without mocking the virtualizer. */
function stubVirtualTimelineGeometry(rowHeight: (index: number) => number = () => 600) {
	const bounds = HTMLElement.prototype.getBoundingClientRect;
	const height = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
	const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
	const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!.get!;
	const spies = [
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.hasAttribute("data-index")) {
				const log = this.closest<HTMLElement>('[role="log"]');
				const offset = this.style.transform
					? Number(this.style.transform.match(/translateY\(([-\d.]+)px\)/)?.[1] ?? 0)
					: Number(this.dataset.index) * 618;
				return { ...bounds.call(this), top: 20 + offset - (log?.scrollTop ?? 0), height: rowHeight(Number(this.dataset.index)), width: 768 } as DOMRect;
			}
			if (this.classList.contains("relative") && this.style.height) {
				const log = this.closest<HTMLElement>('[role="log"]');
				return { ...bounds.call(this), top: 20 - (log?.scrollTop ?? 0), height: Number.parseFloat(this.style.height), width: 768 } as DOMRect;
			}
			return bounds.call(this);
		}),
		vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
			return this.getAttribute("role") === "log" ? 800 : height.call(this);
		}),
		vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
			if (this.getAttribute("role") !== "log") return scrollHeight.call(this);
			const virtual = this.querySelector<HTMLElement>('.relative[style*="height"]');
			const legacyHeight = virtual ? 0 : this.querySelectorAll("[data-chat-scroll-anchor]").length * 618;
			return 20 + legacyHeight + Array.from(this.querySelectorAll<HTMLElement>('[style*="height"]'))
				.reduce((sum, node) => sum + (Number.parseFloat(node.style.height) || 0), 0);
		}),
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.hasAttribute("data-index") ? rowHeight(Number(this.dataset.index)) : Number.parseFloat(this.style.height) || offsetHeight.call(this);
		}),
	];
	restoreTimelineGeometry = () => spies.forEach((spy) => spy.mockRestore());
}

vi.mock("../../lib/rename-session", () => ({ renameSession: renameSessionMock }));

const writeText = vi.fn(async (_text: string) => undefined);
const menuAction = vi.fn(async (_action: string) => undefined);
const previousTabListeners = new Set<() => void>();
const nextTabListeners = new Set<() => void>();
const closeShellTerminalListeners = new Set<() => void>();
const closeShellTerminalShortcutStates: boolean[] = [];
type TerminalPaneTestProps = {
	fontSize?: number;
	focusRequested?: boolean;
	isFullscreen?: boolean;
	onChangeFontSize?: (delta: number) => void;
	onToggleFullscreen?: () => Promise<void> | void;
};
const terminalPaneState = vi.hoisted(() => ({
	props: undefined as TerminalPaneTestProps | undefined,
}));

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		app: {
			onPreviousTabShortcut: (listener: () => void) => {
				previousTabListeners.add(listener);
				return () => previousTabListeners.delete(listener);
			},
			onNextTabShortcut: (listener: () => void) => {
				nextTabListeners.add(listener);
				return () => nextTabListeners.delete(listener);
			},
			onCloseShellTerminalShortcut: (listener: () => void) => {
				closeShellTerminalListeners.add(listener);
				return () => closeShellTerminalListeners.delete(listener);
			},
			setCloseShellTerminalShortcutEnabled: (enabled: boolean) => {
				closeShellTerminalShortcutStates.push(enabled);
			},
			onScrollPhase: () => () => undefined,
		},
		clipboard: { writeText: (text: string) => writeText(text) },
		menu: { action: (action: string) => menuAction(action) },
	},
}));

vi.mock("../TerminalPane", () => ({
	TerminalPane: (props: NonNullable<typeof terminalPaneState.props>) => {
		terminalPaneState.props = props;
		return <div data-testid="terminal-pane" />;
	},
}));

vi.mock("../../lib/platform", () => ({
	isMacPlatform: vi.fn(() => true),
	isLinuxPlatform: () => false,
	isWindowsPlatform: () => false,
}));

/** A refetch: identical content, all-new objects, which is what JSON parsing gives. */
function poll(snapshot: ConversationSnapshot): ConversationSnapshot {
	return structuredClone(snapshot);
}

function idleSnapshot(snapshot: ConversationSnapshot = chatFixture): ConversationSnapshot {
	return {
		...snapshot,
		controller: { state: "ready" },
		items: snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		),
		turns: snapshot.turns.map((turn) =>
			turn.state === "running"
				? {
						...turn,
						state: "completed" as const,
						completedAt: turn.requestedAt,
					}
				: turn,
		),
	};
}

/** jsdom has no layout, so the scroller's geometry has to be stated. */
function stubGeometry(
	node: HTMLElement,
	{
		scrollHeight,
		clientHeight,
		scrollTop,
	}: {
		scrollHeight: number;
		clientHeight: number;
		scrollTop: number;
	},
) {
	Object.defineProperty(node, "scrollHeight", {
		configurable: true,
		value: scrollHeight,
	});
	Object.defineProperty(node, "clientHeight", {
		configurable: true,
		value: clientHeight,
	});
	Object.defineProperty(node, "scrollTop", {
		configurable: true,
		writable: true,
		value: scrollTop,
	});
}

/** Lets one animation frame run, as a minimap drag writes its scroll once a frame. */
async function nextFrame() {
	await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
}

/**
 * Lays out the minimap track and the centered text column as a chat `width()`
 * pixels wide would: a 768px column inside 16px padding, the 24px track 4px
 * from whichever gutter (`left` or `right`) the minimap occupies.
 */
function stubMinimapRoom(width: () => number) {
	const original = HTMLElement.prototype.getBoundingClientRect;
	const rect = (left: number, rectWidth: number) =>
		({ left, right: left + rectWidth, width: rectWidth, x: left, top: 0, bottom: 800, height: 800, y: 0 }) as DOMRect;
	return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const chatWidth = width();
		if (this.dataset.testid === "chat-conversation-minimap") {
			return rect(this.dataset.minimapSide === "left" ? 4 : chatWidth - 28, 24);
		}
		if (this.parentElement?.getAttribute("role") === "log" && this.classList.contains("max-w-3xl")) {
			const column = Math.min(768, chatWidth - 32);
			return rect((chatWidth - column) / 2, column);
		}
		return original.call(this);
	});
}

/** Swaps in a ResizeObserver the test reports resizes to. */
function captureResizeObservers() {
	const original = window.ResizeObserver;
	const observers: Array<{ targets: Set<Element>; callback: ResizeObserverCallback }> = [];
	class TestResizeObserver {
		targets = new Set<Element>();
		constructor(public callback: ResizeObserverCallback) { observers.push(this); }
		observe(target: Element) { this.targets.add(target); }
		unobserve(target: Element) { this.targets.delete(target); }
		disconnect() { this.targets.clear(); }
	}
	window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
	return {
		resize(target: Element, width: number, height: number) {
			const entry = { target, contentRect: { width, height }, borderBoxSize: [{ inlineSize: width, blockSize: height }] } as unknown as ResizeObserverEntry;
			for (const observer of observers) {
				if (observer.targets.has(target)) observer.callback([entry], observer as unknown as ResizeObserver);
			}
		},
		restore() { window.ResizeObserver = original; },
	};
}

beforeEach(() => {
	forgetReadingPositions();
	writeText.mockClear();
	menuAction.mockClear();
	previousTabListeners.clear();
	nextTabListeners.clear();
	closeShellTerminalListeners.clear();
	closeShellTerminalShortcutStates.length = 0;
	terminalPaneState.props = undefined;
	renameSessionMock.mockReset().mockResolvedValue(undefined);
	window.localStorage.clear();
	setApiBaseUrl("http://127.0.0.1:3001");
	useUiStore.setState({ isSidebarOpen: true, inspectorSessions: {} });
});

describe("ChatWorkspace prompt suggestions", () => {
	it("forwards the Cloud message budget to its composer", async () => {
		const snapshot = { ...chatFixtureSettled, sessionId: "cloud-budget-workspace" };
		const onSend = vi.fn();
		writeChatComposerText(snapshot.sessionId, "q".repeat(70 * 1024));
		writeChatExcerptReferences(snapshot.sessionId, [{ id: "quote", conversationId: snapshot.conversationId, messageId: "source", revision: 1, role: "assistant", text: "quote" }]);
		render(<ChatWorkspace snapshot={snapshot} onSend={onSend} excerptsEnabled messageByteLimit={64 * 1024} />);
		fireEvent.keyDown(screen.getByRole("combobox", { name: "Message the agent" }), { key: "Enter" });
		await screen.findByText(appI18n.t("chat.draft.excerptMessageLimit"));
		expect(onSend).not.toHaveBeenCalled();
	});
	it("shows cloud captured previews without querying the local daemon", async () => {
		const snapshot={...chatFixtureEmpty,sessionId:"cloud-preview"};
		const reference=captureFileReference({path:"cloud.ts",side:"file",line:1,endLine:1,lines:[{kind:"context",oldNo:1,newNo:1,text:"CLOUD_STATIC_PREVIEW"}]},snapshot.sessionId);
		const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
		render(<QueryClientProvider client={client}><ChatWorkspace snapshot={snapshot} fileReferenceDelivery="text" headerActions={<FileAnnotationPreview reference={reference}/>}/></QueryClientProvider>);
		expect(await screen.findByText("CLOUD_STATIC_PREVIEW")).toBeInTheDocument();
		expect(client.getQueryCache().findAll({queryKey:["file-annotation-source"]})).toHaveLength(0);
	});
	it("inserts a contextual suggestion into the normal draft on Tab without sending it", async () => {
		const onSend = vi.fn();
		const promptSuggestion = { id: "context-1", text: "Explain the fix." };
		const snapshot = { ...chatFixtureSettled, sessionId: "suggestion-workspace" };
		render(<ChatWorkspace snapshot={snapshot} promptSuggestion={promptSuggestion} onSend={onSend} />);
		expect(screen.getByTestId("prompt-suggestion")).toHaveTextContent(promptSuggestion.text);
		const editor = screen.getByRole("combobox", { name: "Message the agent" });
		await userEvent.click(editor);
		fireEvent.keyDown(editor, { key: "Tab", code: "Tab" });
		await waitFor(() => expect(editor).toHaveTextContent(promptSuggestion.text));
		await waitFor(() => expect(readChatSessionDraft(snapshot.sessionId).composer.text).toBe(promptSuggestion.text));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("withholds suggestions while the normal entry is locked", () => {
		const props = {
			snapshot: { ...chatFixtureSettled, sessionId: "suggestion-workspace-locked" },
			promptSuggestion: { id: "context-1", text: "Explain the fix." },
		};
		const view = render(<ChatWorkspace {...props} newWorkDisabled />);
		expect(screen.queryByTestId("prompt-suggestion")).not.toBeInTheDocument();
		view.rerender(<ChatWorkspace {...props} />);
		expect(screen.getByTestId("prompt-suggestion")).toHaveTextContent(props.promptSuggestion.text);
	});
});

afterEach(async () => {
	restoreTimelineGeometry?.();
	restoreTimelineGeometry = undefined;
	setApiBaseUrl(null);
	await appI18n.changeLanguage("en");
});

function humanMessage(text: string): ConversationMessage {
	return {
		kind: "message",
		id: "message-with-attachment",
		sequence: 1,
		revision: 1,
		role: "user",
		origin: "human",
		text,
		streaming: false,
		createdAt: "2026-08-08T00:00:00Z",
	};
}

/** A session whose only turn is the opening brief. */
function startingSnapshot(turnState: "queued" | "running"): ConversationSnapshot {
	return {
		...chatFixtureEmpty,
		controller: { state: turnState === "running" ? "busy" : "connecting" },
		items: [{ ...humanMessage("Fix clicking attachments"), id: "brief", turnId: "brief-turn" }],
		turns: [{
			id: "brief-turn",
			state: turnState,
			requestedAt: "2026-08-15T00:00:00Z",
			...(turnState === "running" ? { startedAt: "2026-08-15T00:00:07Z" } : {}),
		}],
		latestSequence: 1,
	};
}

/** Fetch and worktree done; the agent step in the given state. */
function startingSteps(agent: "running" | "done"): NonNullable<WorkspaceSession["provisionSteps"]> {
	return [
		{ id: "fetch", status: "done", startedAt: "2026-08-15T00:00:00Z", endedAt: "2026-08-15T00:00:01.2Z" },
		{ id: "worktree", status: "done", startedAt: "2026-08-15T00:00:01.2Z", endedAt: "2026-08-15T00:00:03.6Z" },
		agent === "done"
			? { id: "agent", status: "done", startedAt: "2026-08-15T00:00:03.6Z", endedAt: "2026-08-15T00:00:06Z" }
			: { id: "agent", status: "running", startedAt: "2026-08-15T00:00:03.6Z" },
	];
}

const chatSession = {
	id: chatFixture.sessionId,
	workspaceId: "project-1",
	workspaceName: "agent-orchestrator",
	title: "Reviewer chat",
	provider: "codex",
	kind: "worker",
	mode: "chat",
	status: "working",
	updatedAt: "2026-08-15T00:00:00Z",
	activity: { state: "active", lastActivityAt: "2026-08-15T00:00:00Z" },
	prs: [],
} satisfies WorkspaceSession;

describe("HumanMessage attachments", () => {
	it("loads a remote session's staged image from its proxy, not the local daemon", () => {
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			items: [humanMessage("See image\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-remote.png")],
			latestSequence: 1,
		};
		render(<ChatWorkspace snapshot={snapshot} assetBaseUrl="http://127.0.0.1:4000/token-a" />);
		expect(screen.getByRole("img", { name: "Image 1" })).toHaveAttribute(
			"src",
			`http://127.0.0.1:4000/token-a/api/v1/sessions/${encodeURIComponent(snapshot.sessionId)}/preview/files/.ao/attachments/attachment-remote.png`,
		);
	});

	it("does not read an offline remote session's image from the laptop daemon", () => {
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			items: [humanMessage("See image\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-remote.png")],
			latestSequence: 1,
		};
		render(<ChatWorkspace snapshot={snapshot} remoteHostId="box-a" />);
		expect(screen.queryByRole("img", { name: "Image 1" })).not.toBeInTheDocument();
		expect(screen.getByText("attachment-remote.png")).toBeInTheDocument();
	});

	it("keeps offline remote preview links classified as remote", () => {
		const assistant = chatFixture.items.find((item): item is ConversationMessage => item.kind === "message" && item.role === "assistant");
		if (!assistant) throw new Error("Fixture needs an assistant message");
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			items: [{ ...assistant, id: "offline-preview", sequence: 1, text: "[preview](http://localhost:5173)" }],
			latestSequence: 1,
		};
		render(<ChatWorkspace snapshot={snapshot} remoteHostId="box-a" />);
		expect(screen.getByText("preview")).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "preview" })).not.toBeInTheDocument();
	});

	it("draws artifact comments sent with a message as their line, above the text the user typed", () => {
		const carried = formatArtifactCommentsWithMessage({ path: "notes.md", name: "notes.md", comments: [{ place: { kind: "file" }, feedback: "Shorter." }] }, "only apply #1", 64 * 1024)!;
		render(<HumanMessage message={humanMessage(carried.message)} sessionId="ao-1" />);
		expect(screen.getByTestId("artifact-comments-line")).toHaveTextContent("notes.md");
		expect(screen.getByText("only apply #1")).toBeInTheDocument();
		expect(screen.queryByText(/The user left 1 comment/)).not.toBeInTheDocument();
	});

	it("hides appended worker report context from the human message", async () => {
		const text =
			"Please continue\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[done] [worker](ao://sessions/project/worker)\nFinished\n</ao-worker-reports>";
		render(<HumanMessage message={humanMessage(text)} sessionId="ao-1" />);

		expect(screen.getByText("Please continue")).toBeInTheDocument();
		expect(screen.queryByText(/Reports since your previous turn/)).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "worker" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Copy user message" }));
		expect(writeText).toHaveBeenCalledWith("Please continue");
	});

	function renderImageAttachment(header: string, name: string) {
		render(
			<HumanMessage
				message={humanMessage(`check again\n\n${header}\n- .ao/attachments/${name}`)}
				sessionId="ao session/1"
			/>,
		);

		const image = screen.getByRole("img", { name: "Image 1" });
		expect(image).toHaveAttribute(
			"src",
			`http://127.0.0.1:3001/api/v1/sessions/ao%20session%2F1/preview/files/.ao/attachments/${name}`,
		);
		expect(screen.getByText("check again")).toBeInTheDocument();
		expect(
			screen.queryByText(/Attached (?:files|images) \(read these files/),
		).not.toBeInTheDocument();
	}

	it("shows a read-only archive for a pending Terminal import", () => {
		render(<ChatWorkspace snapshot={chatFixtureSettled} session={{ ...chatSession, mode: "tui", needsResume: true }} sessionRole="worker" />);
		expect(screen.getByText("Saved history. This conversation continues in Terminal when the agent resumes.")).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Message the agent" })).not.toBeInTheDocument();
	});

	it("renders staged image references in human messages as images", () => {
		renderImageAttachment(
			"Attached files (read these files in the workspace):",
			"attachment-d9014f798f.png",
		);
	});

	it.each([
		[
			"spawn",
			"Attached files (read these files in the workspace for context):",
			"attachment-1.jpg",
		],
		[
			"legacy chat",
			"Attached images (read these files in the workspace for visual context):",
			"image-a1b2c3d4.webp",
		],
	])("renders an AO-generated %s image reference as an image", (_source, header, name) => {
		renderImageAttachment(header, name);
	});

	it("keeps the authored body before generated references", () => {
		const authoredBody = "keep my spacing  \n";
		const { container } = render(
			<HumanMessage
				message={humanMessage(
					`${authoredBody}\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-ab12.png`,
				)}
				sessionId="ao-1"
			/>,
		);

		// Markdown drops the trailing spaces from the display; the stored text keeps them.
		expect(container.querySelector(".cursor-chat-human-message [data-chat-message-body]")?.textContent).toBe(
			authoredBody.trim(),
		);
	});

	it("shows non-image attachments as file labels instead of internal prompt text", () => {
		render(
			<HumanMessage
				message={humanMessage(
					"inspect these\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-ab12.png\n- .ao/attachments/attachment-cd34.pdf",
				)}
				sessionId="ao-1"
			/>,
		);

		expect(screen.getByRole("img", { name: "Image 1" })).toBeInTheDocument();
		expect(screen.getByText("attachment-cd34.pdf")).toBeInTheDocument();
		expect(screen.getByText("PDF")).toBeInTheDocument();
		expect(screen.getByRole("list", { name: "Attached files" })).toBeInTheDocument();
		expect(screen.queryByText(/Attached files \(read these files/)).not.toBeInTheDocument();
	});

	it("opens an attached image at full size when clicked", async () => {
		render(
			<HumanMessage
				message={humanMessage(
					"look\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-ab12.png",
				)}
				sessionId="ao-1"
			/>,
		);

		await userEvent.click(screen.getByRole("button", { name: "Open image: Image 1" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByRole("img", { name: "Image 1" })).toHaveAttribute(
			"src",
			expect.stringContaining("/api/v1/sessions/ao-1/preview/files/.ao/attachments/attachment-ab12.png"),
		);
	});

	it("shows an image named in the prose as an inline chip that opens it", async () => {
		const path = ".ao/attachments/attachment-ab12.png";
		const { container } = render(
			<HumanMessage
				message={humanMessage(
					`before ${path} after\n\nAttached files (read these files in the workspace):\n- ${path}`,
				)}
				sessionId="ao-1"
			/>,
		);

		const paragraph = container.querySelector(".cursor-chat-human-message [data-chat-message-body]");
		expect(paragraph).toHaveTextContent("before Image 1 after");
		expect(paragraph).not.toHaveTextContent(".ao/attachments");
		await userEvent.click(within(paragraph as HTMLElement).getByRole("button", { name: "Open image: Image 1" }));
		expect(within(await screen.findByRole("dialog")).getByRole("img", { name: "Image 1" })).toHaveAttribute(
			"src",
			expect.stringContaining(`/api/v1/sessions/ao-1/preview/files/${path}`),
		);
	});

	it("leaves ordinary user-authored path lists untouched", () => {
		const text =
			"Document this example:\n\nAttached files (read these files in the workspace):\n- docs/screenshot.png";
		render(<HumanMessage message={humanMessage(text)} sessionId="ao-1" />);

		expect(screen.queryByRole("img")).not.toBeInTheDocument();
		expect(document.body.textContent).toContain("Attached files (read these files in the workspace):");
		expect(screen.getByRole("listitem")).toHaveTextContent("docs/screenshot.png");
	});

	it("renders the light markdown a person types and keeps their line breaks", () => {
		const text = "Notes:\n- fix *bug*\n- see ao://sessions/proj/sess\n\n> write test\n\n# not a heading\nline two";
		const { container } = render(<HumanMessage message={humanMessage(text)} sessionId="ao-1" />);

		const body = container.querySelector(".cursor-chat-human-message [data-chat-message-body]")!;
		expect(body.querySelector("ul em")).toHaveTextContent("bug");
		expect(screen.getByRole("link", { name: "ao://sessions/proj/sess" })).toBeInTheDocument();
		expect(body.querySelector("blockquote")).toHaveTextContent("write test");
		expect(body.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
		expect(body).toHaveTextContent("# not a heading");
		expect(body.querySelector("br")).not.toBeNull();
	});
});

describe("Chat message timestamps", () => {
	it("exposes user and assistant sent times as 24-hour hover labels", () => {
		const today = new Date().toISOString();
		const user = { ...humanMessage("user message"), createdAt: today };
		const assistant = {
			...user,
			id: "assistant-message",
			role: "assistant",
			origin: "provider",
			text: "assistant message",
		} satisfies ConversationMessage;
		render(
			<>
				<HumanMessage message={user} sessionId="ao-1" />
				<AssistantMessage message={assistant} showCopy />
			</>,
		);

		expect(screen.getAllByLabelText(/^Sent \d{2}:\d{2}$/)).toHaveLength(2);
	});

	it("labels yesterday and older messages with calendar dates", () => {
		const now = new Date();
		const relativeDate = (daysAgo: number) => {
			const date = new Date(now);
			date.setDate(date.getDate() - daysAgo);
			return date.toISOString();
		};
		const messages = [
			{
				...humanMessage("yesterday"),
				id: "yesterday",
				createdAt: relativeDate(1),
			},
			{
				...humanMessage("older"),
				id: "older",
				createdAt: relativeDate(3),
			},
		];
		render(
			<>
				{messages.map((message) => (
					<HumanMessage key={message.id} message={message} sessionId="ao-1" />
				))}
			</>,
		);

		expect(screen.getByLabelText(/^Sent Yesterday · /)).toBeInTheDocument();
		expect(screen.getByLabelText(/^Sent (?!Yesterday)/)).toBeInTheDocument();
	});
});

describe("ChatWorkspace timeline", () => {
	it("keeps what is typed while the conversation loads, and sends it only once it has", async () => {
		const onSend = vi.fn();
		const loaded = chatFixtureLongHistory(2);
		const loading: ConversationSnapshot = { ...loaded, conversationId: loaded.sessionId, controller: { state: "connecting" }, turns: [], items: [] };
		const view = render(<ChatWorkspace snapshot={loading} loadingQuietly historyUnread sendBlockedReason="Still loading" onSend={onSend} />);
		const editor = screen.getByRole("combobox", { name: "Message the agent" });
		expect(screen.queryByText(/Connecting to the agent/)).not.toBeInTheDocument();
		await typeInLexicalEditor(editor, "Typed during the load");
		fireEvent.keyDown(editor, { key: "Enter" });
		expect(await screen.findByText("Still loading")).toBeVisible();

		view.rerender(<ChatWorkspace snapshot={loaded} onSend={onSend} />);
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toBe(editor);
		expect(editor).toHaveTextContent("Typed during the load");
		expect(onSend).not.toHaveBeenCalled();
		fireEvent.keyDown(editor, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]![0]).toBe("Typed during the load");
	});

	it("lands on the sent prompt without gliding after scrolling away", () => {
		vi.stubEnv("MODE", "production");
		try {
			const snapshot = chatFixtureLongHistory(8);
			const view = render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			log.scrollTo = vi.fn();
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
			// Reading older turns: the upward wheel holds the follow, and the scroll it causes releases it.
			fireEvent.wheel(log, { deltaY: -120 });
			fireEvent.scroll(log);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

			const localEchos = [{ clientMessageId: "send-after-reading", text: "New question", createdAt: "2026-09-09T00:00:00Z" }];
			view.rerender(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} />);
			expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
			expect(log.scrollTop).toBe(4000);
			expect(log.scrollTo).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// A Cloud chat shows a send only once the control plane has it, so no local echo appears.
	describe("in a chat that shows no local echo of a send", () => {
		const running = (snapshot: ConversationSnapshot): ConversationSnapshot => ({
			...snapshot,
			turns: snapshot.turns.map((turn, index) => index === snapshot.turns.length - 1 ? { ...turn, state: "running" as const, completedAt: undefined } : turn),
		});
		const readBack = () => {
			const log = screen.getByRole("log");
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
			fireEvent.wheel(log, { deltaY: -120 });
			fireEvent.scroll(log);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
			return log;
		};

		it.each([
			["a message", chatFixtureLongHistory(8)],
			["a message that queues behind the running turn", running(chatFixtureLongHistory(8))],
		])("brings the reader to the end when they send %s after scrolling away", async (_name, snapshot) => {
			const onSend = vi.fn().mockResolvedValue(undefined);
			render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
			const log = readBack();
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "New question");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(log.scrollTop).toBe(4000));
			expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
		});

		it("brings the reader to the end when they steer the running turn after scrolling away", async () => {
			const onSteer = vi.fn().mockResolvedValue({ status: "accepted" });
			render(<ChatWorkspace snapshot={running(chatFixtureLongHistory(8))} onSend={vi.fn()} onSteer={onSteer} />);
			const log = readBack();
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Only the unit ones");
			await userEvent.keyboard("{Control>}{Enter}{/Control}");
			await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(log.scrollTop).toBe(4000));
			expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
		});

		// Only a send the main transcript took moves the reader: a /btw question
		// is asked aside so they keep their place, and a refused send shows nothing new.
		it.each([
			["a question the surface sent to a side chat", () => vi.fn().mockResolvedValue(SENT_OUTSIDE_TRANSCRIPT)],
			["a message the chat refused", () => vi.fn().mockRejectedValue(Object.assign(new Error("Someone else is typing."), { code: "COMPOSER_LOCKED" }))],
		])("keeps the reader's place when they send %s", async (_name, makeOnSend) => {
			const onSend = makeOnSend();
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} onSend={onSend} />);
			const log = readBack();
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "/btw what is this?");
			await userEvent.keyboard("{Enter}");
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			await act(async () => { await Promise.resolve(); });
			expect(log.scrollTop).toBe(1000);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		});

		it("keeps the reader's place when the running turn refuses their steer", async () => {
			const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted" });
			render(<ChatWorkspace snapshot={running(chatFixtureLongHistory(8))} onSend={vi.fn()} onSteer={onSteer} />);
			const log = readBack();
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Only the unit ones");
			await userEvent.keyboard("{Control>}{Enter}{/Control}");
			await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
			await act(async () => { await Promise.resolve(); });
			expect(log.scrollTop).toBe(1000);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		});
		it("steers the session's artifact notes in the same steer as the draft, notes first", async () => {
			const snapshot = running(chatFixtureLongHistory(8));
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const store = useArtifactCommentsStore.getState();
			store.add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSteer = vi.fn().mockResolvedValue({ status: "accepted" });
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} onSteer={onSteer} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Only the unit ones");
				await userEvent.keyboard("{Control>}{Enter}{/Control}");
				await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
				const carried = parseArtifactCommentMessage(onSteer.mock.calls[0]![0]);
				expect(carried?.batch.comments.map((comment) => comment.feedback)).toEqual(["Shorter."]);
				expect(carried?.message).toBe("Only the unit ones");
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("keeps the comments when the steer's outcome is not a confirmed acceptance", async () => {
			const snapshot = running(chatFixtureLongHistory(8));
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const store = useArtifactCommentsStore.getState();
			store.add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSteer = vi.fn().mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} onSteer={onSteer} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Only the unit ones");
				await userEvent.keyboard("{Control>}{Enter}{/Control}");
				await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
				await waitFor(() => expect(useArtifactCommentsStore.getState().sending).toEqual([]));
				expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter."]);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("resolves the comments an uncertain steer carried through its recovery, leaving comments added since for the next message", async () => {
			const snapshot = running(chatFixtureLongHistory(8));
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const store = useArtifactCommentsStore.getState();
			store.add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSteer = vi.fn().mockRejectedValueOnce(new Error("The steer may have reached the agent.")).mockResolvedValue({ status: "accepted" });
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} onSteer={onSteer} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Only the unit ones");
				await userEvent.keyboard("{Control>}{Enter}{/Control}");
				await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1));
				// A comment added before the retry is not part of the steer that may have arrived.
				act(() => useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Add a summary." }));
				await userEvent.click(screen.getByRole("button", { name: "Retry message safely" }));
				await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(2));
				expect(onSteer.mock.calls[1]![2]).toBe(onSteer.mock.calls[0]![2]);
				// The same steer, word for word: its note, and not the one added since.
				expect(onSteer.mock.calls[1]![0]).toBe(onSteer.mock.calls[0]![0]);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Add a summary."]));
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("sends the session's artifact notes in the same message as the text, notes first", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const store = useArtifactCommentsStore.getState();
			store.add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "only apply #1");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				const carried = parseArtifactCommentMessage(onSend.mock.calls[0]![0]);
				expect(carried?.batch.comments.map((comment) => comment.feedback)).toEqual(["Shorter."]);
				expect(carried?.message).toBe("only apply #1");
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});
		it("shows each file's notes as a card in the chat box and sends them all, with nothing typed", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const notes = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const plan = artifactCommentsKey(snapshot.sessionId, "plan.md", undefined, "art-plan");
			const store = useArtifactCommentsStore.getState();
			// Cards go by each file's first note: written a second apart, so the order does not rest on the keys.
			vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
			store.add(notes, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "selection", quote: "What happened" }, feedback: "Rename." });
			store.add(notes, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "selection", quote: "Impact" }, feedback: "" });
			vi.setSystemTime(new Date("2026-12-01T10:00:01Z"));
			store.add(plan, { sessionId: snapshot.sessionId, artifactId: "art-plan", path: "docs/plan.md", name: "plan.md" }, { place: { kind: "line", line: 4 }, feedback: "Done already." });
			vi.useRealTimers();
			const onSend = vi.fn().mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				const cards = screen.getAllByTestId("artifact-notes-card");
				expect(cards).toHaveLength(2);
				expect(cards[0]).toHaveTextContent("2 annotations · notes.md");
				expect(cards[1]).toHaveTextContent("plan.md");
				await userEvent.click(screen.getByRole("button", { name: "Send message" }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				const carried = parseArtifactCommentMessage(onSend.mock.calls[0]![0]);
				expect(carried?.batches.map((batch) => batch.path)).toEqual(["notes.md", "docs/plan.md"]);
				expect(carried?.message).toBe("");
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending).toEqual({}));
				expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument();
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("puts notes back for any message when the daemon refuses the send that carried them", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn()
				.mockRejectedValueOnce(Object.assign(new Error("Workspace restore failed"), { code: "SESSION_RESTORE_FAILED" }))
				.mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				await waitFor(() => expect(screen.getByTestId("artifact-notes-card")).toBeInTheDocument());
				expect(window.localStorage.getItem("ao.artifactComments.carried")).toBeNull();
				await userEvent.click(screen.getByRole("button", { name: "Send message" }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
				expect(parseArtifactCommentMessage(onSend.mock.calls[1]![0])?.batch.comments.map((comment) => comment.feedback)).toEqual(["Shorter."]);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("settles notes a message carried once the chat shows it arrived, though its send had no answer", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockRejectedValue(new Error("The message may have reached the agent."));
			try {
				const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				// Held for that message's retry: kept, saved, and not sendable on their own.
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1));
				expect(JSON.parse(window.localStorage.getItem("ao.artifactComments.carried") ?? "{}")).toHaveProperty(clientMessageId);
				expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				view.rerender(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
				expect(window.localStorage.getItem("ao.artifactComments.carried")).toBeNull();
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("frees notes held by a message the composer no longer keeps, so they can be sent alone", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const id = useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			// Left by a message discarded from the unsent strip.
			window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-gone": { sessionId: snapshot.sessionId, typed: "", carried: { ids: [id], text: "x" } } }));
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} />);
				expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
				await waitFor(() => expect(window.localStorage.getItem("ao.artifactComments.carried")).toBeNull());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("keeps a saved message's notes held while its saved draft cannot be read", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const id = useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-parked": { sessionId: snapshot.sessionId, typed: "", carried: { ids: [id], text: "x" } } }));
			const storage = window.localStorage;
			const getItem = storage.getItem.bind(storage);
			const unreadable = vi.spyOn(storage, "getItem").mockImplementation((name: string) => {
				if (name.startsWith("ao.chat.draft:")) throw new Error("unreadable");
				return getItem(name);
			});
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} />);
				await act(async () => { await Promise.resolve(); });
				expect(JSON.parse(window.localStorage.getItem("ao.artifactComments.carried") ?? "{}")).toHaveProperty("msg-parked");
			} finally {
				unreadable.mockRestore();
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("carries nothing new on a retry of a message sent without notes", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				act(() => { useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." }); });
				await screen.findByTestId("unsent-message-strip");
				await userEvent.click(screen.getByRole("button", { name: "Retry" }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
				expect(onSend.mock.calls[1]![2]).toBe(onSend.mock.calls[0]![2]);
				expect(onSend.mock.calls[1]![0]).toBe("hello");
				expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("shows a remote session's notes in its own chat, keyed under the remote host", () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md", "box-a");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, hostId: "box-a", path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			try {
				render(<ChatWorkspace snapshot={snapshot} remoteHostId="box-a" uiSessionId={`remote:box-a:${snapshot.sessionId}`} onSend={vi.fn()} />);
				expect(screen.getByTestId("artifact-notes-card")).toHaveTextContent("notes.md");
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("frees a discarded message's notes at once: Send takes them again, and a change to one is made in place", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const id = useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Rename" });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await userEvent.click(screen.getByRole("button", { name: "Send message" }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				const strip = await screen.findByTestId("unsent-message-strip");
				// Sent for its notes alone: the strip says so, not "Attachments only".
				expect(strip).toHaveTextContent("1 annotation");
				expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
				expect(window.localStorage.getItem("ao.artifactComments.carried") ?? "{}").not.toContain(id);

				// Undo brings the message back as it was: holding what it carried, for its retry.
				await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
				const restored = await screen.findByTestId("unsent-message-strip");
				await waitFor(() => expect(restored).toHaveTextContent("1 annotation"));
				expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
				expect(heldArtifactNoteIds(snapshot.sessionId, undefined).has(id)).toBe(true);
				await userEvent.click(within(restored).getByRole("button", { name: "Discard unsent message" }));
				await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());

				// The pin's box changes it, and nothing holds it: one note, changed.
				act(() => useArtifactCommentsStore.getState().update(key, id, "Rename to Impact"));
				expect(heldArtifactNoteIds(snapshot.sessionId, undefined).has(id)).toBe(false);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("labels a message Undo brought back by its notes while another note is free", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const artifact = { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" };
			useArtifactCommentsStore.getState().add(key, artifact, { place: { kind: "file" }, feedback: "Rename" });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await userEvent.click(screen.getByRole("button", { name: "Send message" }));
				const strip = await screen.findByTestId("unsent-message-strip");
				act(() => void useArtifactCommentsStore.getState().add(key, artifact, { place: { kind: "selection", quote: "intro" }, feedback: "Shorter" }));
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
				const restored = await screen.findByTestId("unsent-message-strip");
				await waitFor(() => expect(restored).toHaveTextContent("1 annotation"));
				expect(restored).not.toHaveTextContent("Attachments only");
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("retries a message Undo brought back as first sent, under its id, once another message sent its notes", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Rename" });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await userEvent.click(screen.getByRole("button", { name: "Send message" }));
				const strip = await screen.findByTestId("unsent-message-strip");
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				// Freed, the note goes with the next message, which arrives.
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "go");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
				expect(onSend.mock.calls[1]![0]).toContain("Rename");
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());

				await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
				const restored = await screen.findByTestId("unsent-message-strip");
				await userEvent.click(within(restored).getByRole("button", { name: "Retry" }));
				await waitFor(() => expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument());
				// It may have arrived as first sent: the retry sends that again, under the same id, and brings back no note.
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
				expect(onSend.mock.calls[2]![0]).toBe(onSend.mock.calls[0]![0]);
				expect(onSend.mock.calls[2]![2]).toBe(onSend.mock.calls[0]![2]);
				expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("settles a discarded message's notes when the chat then shows it arrived", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				const strip = await screen.findByTestId("unsent-message-strip");
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1);

				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				view.rerender(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("settles a note when a message Undo brought back without it shows it arrived", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			let finishSecond: () => void = () => {};
			const onSend = vi.fn()
				.mockRejectedValueOnce(new Error("The message may have reached the agent."))
				.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSecond = resolve; }))
				.mockResolvedValue(undefined);
			try {
				const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				const strip = await screen.findByTestId("unsent-message-strip");
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				// Freed, the note goes with the next message, still on its way when Undo brings the first back.
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "go");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
				await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
				await screen.findByTestId("unsent-message-strip");

				// The first message arrives as first sent, note and all: the note is settled.
				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				view.rerender(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
				await act(async () => finishSecond());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("settles notes a parked message carried when a reopened chat shows it arrived, sending them once", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				const first = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				await screen.findByTestId("unsent-message-strip");
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				first.unmount();

				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				render(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
				expect(window.localStorage.getItem("ao.artifactComments.carried")).toBeNull();
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("keeps a note edited after its message was sent when the chat shows that message arrived", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const id = useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Rename" });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				const strip = await screen.findByTestId("unsent-message-strip");
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				act(() => useArtifactCommentsStore.getState().update(key, id, "Rename to Impact"));
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));

				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				view.rerender(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				// The agent has "Rename": the edit stays in the chat box, free to send.
				await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
				expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((note) => note.feedback)).toEqual(["Rename to Impact"]);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("settles a discarded message's notes when a reopened chat shows it arrived", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				const first = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				const strip = await screen.findByTestId("unsent-message-strip");
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				first.unmount();

				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				render(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
				expect(onSend).toHaveBeenCalledTimes(1);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("retries a message Undo brought back after a note it carried was edited as first sent, keeping the edit", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			const id = useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Rename" });
			const onSend = vi.fn().mockRejectedValueOnce(new Error("The message may have reached the agent.")).mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				const strip = await screen.findByTestId("unsent-message-strip");
				await userEvent.click(within(strip).getByRole("button", { name: "Discard unsent message" }));
				act(() => useArtifactCommentsStore.getState().update(key, id, "Rename to Impact"));
				await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
				const restored = await screen.findByTestId("unsent-message-strip");
				await userEvent.click(within(restored).getByRole("button", { name: "Retry" }));
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
				expect(onSend.mock.calls[1]![0]).toBe(onSend.mock.calls[0]![0]);
				expect(onSend.mock.calls[1]![2]).toBe(onSend.mock.calls[0]![2]);
				await waitFor(() => expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument());
				expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((note) => note.feedback)).toEqual(["Rename to Impact"]);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("keeps what a message still on its way carried when the chat shows it arrived, for a recovery to send it as it was", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			let finish: () => void = () => {};
			const onSend = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
			try {
				const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "hello");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				const clientMessageId = onSend.mock.calls[0]![2] as string;
				const arrived = structuredClone(snapshot);
				arrived.latestSequence += 1;
				arrived.items.push({ kind: "message", id: `durable-${clientMessageId}`, sequence: arrived.latestSequence, revision: 0, role: "user", origin: "human", text: "hello", clientMessageId, streaming: false, createdAt: "2026-09-09T00:00:00Z" } as never);
				view.rerender(<ChatWorkspace snapshot={arrived} onSend={onSend} />);
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined());
				// The notes are settled, but the message text stays tied to its id while the composer holds it.
				const saved = JSON.parse(window.localStorage.getItem("ao.artifactComments.carried") ?? "{}");
				expect(saved[clientMessageId]?.carried).toEqual({ ids: [], text: onSend.mock.calls[0]![0] });
				await act(async () => finish());
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
				window.localStorage.removeItem("ao.artifactComments.carried");
			}
		});

		it("leaves the session's notes out of a reviewer's chat, which shares its session id", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			const onSend = vi.fn().mockResolvedValue(undefined);
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={onSend} primarySessionSurface={false} />);
				expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument();
				await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "review this");
				await userEvent.keyboard("{Enter}");
				await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
				expect(onSend.mock.calls[0]![0]).toBe("review this");
				expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1);
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("keeps Stop while notes wait and a turn runs, sending them with the next message", async () => {
			const snapshot = running(chatFixtureLongHistory(8));
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			try {
				render(<ChatWorkspace snapshot={snapshot} onInterrupt={vi.fn()} onSend={vi.fn()} onSteer={vi.fn()} />);
				expect(screen.getByTestId("artifact-notes-card")).toBeInTheDocument();
				expect(screen.getByRole("button", { name: "Stop turn" })).toBeEnabled();
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});

		it("drops a file's notes from the chat box with its card's cross", async () => {
			const snapshot = chatFixtureLongHistory(8);
			const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
			useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			try {
				render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} />);
				const card = screen.getByTestId("artifact-notes-card");
				await userEvent.click(within(card).getByRole("button", { name: "Remove all annotations" }));
				await waitFor(() => expect(useArtifactCommentsStore.getState().pending).toEqual({}));
			} finally {
				useArtifactCommentsStore.setState({ pending: {}, sending: [] });
			}
		});
	});

	it("releases on a small nudge up from the end and re-latches when the reader scrolls back down", () => {
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);
		expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

		// 30px up is inside the re-latch zone, but an upward move is the reader leaving.
		log.scrollTop = 3170;
		fireEvent.scroll(log);
		expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

		log.scrollTop = 3190;
		fireEvent.scroll(log);
		expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
	});

	// Folding a panel at the end (a finished plan) releases the follow, but the reader
	// is still at the bottom: a jump would go nowhere, and no scroll down exists that
	// could retire it, so it must not appear until there is something below.
	it("offers no jump when a fold at the end releases the follow, until the reader scrolls away", () => {
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);

		const fold = document.createElement("button");
		fold.setAttribute("aria-expanded", "true");
		log.firstElementChild!.appendChild(fold);
		fireEvent.pointerDown(fold);
		// The panel folds: the content shrinks and the scroll clamps to the new end.
		stubGeometry(log, { scrollHeight: 3900, clientHeight: 800, scrollTop: 3100 });
		fireEvent.scroll(log);
		expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();

		log.scrollTop = 1000;
		fireEvent.scroll(log);
		expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
	});

	it("loads older history as the reader scrolls up within a screen of the top", () => {
		const onLoadOlder = vi.fn();
		const snapshot = chatFixtureLongHistory(8);
		const view = render(<ChatWorkspace snapshot={snapshot} hasOlder onLoadOlder={onLoadOlder} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);
		log.scrollTop = 1500;
		fireEvent.scroll(log);
		expect(onLoadOlder).not.toHaveBeenCalled();

		log.scrollTop = 600;
		fireEvent.scroll(log);
		expect(onLoadOlder).toHaveBeenCalledTimes(1);

		view.rerender(<ChatWorkspace snapshot={snapshot} hasOlder loadingOlder onLoadOlder={onLoadOlder} />);
		log.scrollTop = 300;
		fireEvent.scroll(log);
		expect(onLoadOlder).toHaveBeenCalledTimes(1);
	});

	// A send reloads the chat's pages from its new newest row, which drops the oldest
	// rows: the content shrinks and the browser clamps the view to the new end, which
	// can be near the top. Loading a page above then showed some earlier turn and rode
	// all the way back down to the new message.
	it("does not load older history when shrinking content clamps the view to the end", () => {
		const onLoadOlder = vi.fn();
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} hasOlder onLoadOlder={onLoadOlder} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);
		stubGeometry(log, { scrollHeight: 1200, clientHeight: 800, scrollTop: 400 });
		fireEvent.scroll(log);
		expect(onLoadOlder).not.toHaveBeenCalled();

		// The reader moving up from there still loads it.
		log.scrollTop = 300;
		fireEvent.scroll(log);
		expect(onLoadOlder).toHaveBeenCalledTimes(1);
	});

	// A history shorter than the view cannot scroll, so no scroll ever comes to load
	// older pages by: the chat sat under "Load earlier messages" until it was clicked.
	describe("older history in a chat too short to scroll", () => {
		const all = chatFixtureLongHistory(8);
		/** The newest turns from `from` on, as a page that has older ones before it. */
		const page = (from: number): ConversationSnapshot => {
			const turns = all.turns.slice(from);
			return { ...all, hasMoreBefore: from > 0, turns, items: all.items.filter((item) => turns.some((turn) => turn.id === item.turnId)) };
		};
		let log: { scroll: number; client: number };
		let restore: () => void;
		beforeEach(() => {
			log = { scroll: 600, client: 800 };
			const client = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
			const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
			const spies = [
				vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
					return this.getAttribute("role") === "log" ? log.client : client.call(this);
				}),
				vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
					return this.getAttribute("role") === "log" ? log.scroll : scroll.call(this);
				}),
			];
			restore = () => spies.forEach((spy) => spy.mockRestore());
		});
		afterEach(() => restore());

		it("loads older pages on its own until the chat fills the view, once per page", () => {
			const onLoadOlder = vi.fn();
			const view = render(<ChatWorkspace snapshot={page(6)} hasOlder onLoadOlder={onLoadOlder} />);
			expect(onLoadOlder).toHaveBeenCalledTimes(1);

			// Not again while it loads, nor after a page that failed and added nothing.
			view.rerender(<ChatWorkspace snapshot={page(6)} hasOlder loadingOlder onLoadOlder={onLoadOlder} />);
			view.rerender(<ChatWorkspace snapshot={page(6)} hasOlder onLoadOlder={onLoadOlder} />);
			expect(onLoadOlder).toHaveBeenCalledTimes(1);

			// Nor when live rows arrive: a new step in the oldest turn, then a new turn.
			const live = page(6);
			const step = live.items.find((item) => item.turnId === live.turns[0]!.id && item.kind === "activity")!;
			const withStep = { ...live, items: [...live.items, { ...step, id: "live-step", sequence: 10_000 }] };
			view.rerender(<ChatWorkspace snapshot={withStep} hasOlder onLoadOlder={onLoadOlder} />);
			const prompt = live.items.find((item) => item.kind === "message" && item.role === "user")!;
			const withTurn = {
				...withStep,
				turns: [...withStep.turns, { ...live.turns.at(-1)!, id: "turn-live" }],
				items: [...withStep.items, { ...prompt, id: "live-prompt", turnId: "turn-live", sequence: 10_001 }],
			};
			view.rerender(<ChatWorkspace snapshot={withTurn} hasOlder onLoadOlder={onLoadOlder} />);
			expect(onLoadOlder).toHaveBeenCalledTimes(1);

			// An older page that still leaves it short asks for the next one.
			view.rerender(<ChatWorkspace snapshot={page(4)} hasOlder onLoadOlder={onLoadOlder} />);
			expect(onLoadOlder).toHaveBeenCalledTimes(2);

			// Once it can scroll, scrolling up loads the rest.
			log.scroll = 2400;
			view.rerender(<ChatWorkspace snapshot={page(2)} hasOlder onLoadOlder={onLoadOlder} />);
			expect(onLoadOlder).toHaveBeenCalledTimes(2);
		});

		it("waits for a hidden chat to be shown, then fills it", () => {
			const observed: Array<{ callback: ResizeObserverCallback; target: Element }> = [];
			vi.stubGlobal("ResizeObserver", class {
				constructor(private readonly callback: ResizeObserverCallback) {}
				observe(target: Element) { observed.push({ callback: this.callback, target }); }
				unobserve() {}
				disconnect() {}
			});
			try {
				log = { scroll: 0, client: 0 };
				const onLoadOlder = vi.fn();
				render(<ChatWorkspace snapshot={page(6)} hasOlder onLoadOlder={onLoadOlder} />);
				expect(onLoadOlder).not.toHaveBeenCalled();

				log = { scroll: 600, client: 800 };
				const conversation = screen.getByRole("log");
				act(() => observed.filter(({ target }) => target === conversation).forEach(({ callback }) => callback([], {} as ResizeObserver)));
				expect(onLoadOlder).toHaveBeenCalledTimes(1);
			} finally {
				vi.unstubAllGlobals();
			}
		});

		it("loads older history on an upward wheel or key once the reader is at the top", () => {
			log.scroll = 4000;
			const onLoadOlder = vi.fn();
			const view = render(<ChatWorkspace snapshot={page(2)} hasOlder onLoadOlder={onLoadOlder} />);
			const conversation = screen.getByRole("log");
			stubGeometry(conversation, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1200 });
			fireEvent.wheel(conversation, { deltaY: -120 });
			expect(onLoadOlder).not.toHaveBeenCalled();

			conversation.scrollTop = 0;
			fireEvent.wheel(conversation, { deltaY: 120 });
			expect(onLoadOlder).not.toHaveBeenCalled();
			fireEvent.wheel(conversation, { deltaY: -120 });
			expect(onLoadOlder).toHaveBeenCalledTimes(1);
			fireEvent.keyDown(conversation, { key: "PageUp" });
			expect(onLoadOlder).toHaveBeenCalledTimes(2);

			// A code block that can still scroll up takes the wheel.
			const code = document.createElement("pre");
			Object.defineProperty(code, "scrollTop", { configurable: true, value: 40 });
			conversation.firstElementChild!.appendChild(code);
			fireEvent.wheel(code, { deltaY: -120 });
			expect(onLoadOlder).toHaveBeenCalledTimes(2);

			view.rerender(<ChatWorkspace snapshot={page(2)} hasOlder loadingOlder onLoadOlder={onLoadOlder} />);
			fireEvent.wheel(conversation, { deltaY: -120 });
			expect(onLoadOlder).toHaveBeenCalledTimes(2);
		});
	});

	it("keeps following when a wheel is consumed by a nested scroller or the reader clicks the margin", () => {
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);
		// A code block scrolls itself; the log never moves, so no scroll event follows.
		fireEvent.wheel(log.firstElementChild ?? log, { deltaY: -120 });
		fireEvent.pointerDown(log);
		expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
	});

	it("comes back from Settings as it was left, at the end, in the frame it is shown again", () => {
		// Settings hides the page with display: none and keeps it mounted: every size
		// reads 0 and observers report it, but nothing on screen changes.
		let hidden = false;
		const checkVisibility = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility");
		Object.defineProperty(Element.prototype, "checkVisibility", { configurable: true, value: () => !hidden });
		const observers = captureResizeObservers();
		try {
			const view = render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			const spacer = screen.getByTestId("chat-prompt-spacer");
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
			fireEvent.scroll(log);
			expect(scrollbar).toHaveAttribute("aria-valuenow", "100");
			const spacerHeight = spacer.style.height;

			hidden = true;
			stubGeometry(log, { scrollHeight: 0, clientHeight: 0, scrollTop: 0 });
			act(() => observers.resize(log, 0, 0));
			// A reply lands while Settings is open.
			view.rerender(<ChatWorkspace snapshot={chatFixtureLongHistory(9)} />);
			// Measured against zeros, the thumb would sit at the top and the spacer
			// collapse, and the chat would come back drawn that way before moving.
			expect(scrollbar).toHaveAttribute("aria-valuenow", "100");
			expect(spacer.style.height).toBe(spacerHeight);

			hidden = false;
			// The browser restores the offset the chat left at; the reply is below it.
			stubGeometry(log, { scrollHeight: 4600, clientHeight: 800, scrollTop: 3200 });
			act(() => observers.resize(log, 768, 800));
			// Observers report before paint, so this is the first frame drawn.
			expect(log.scrollTop).toBeGreaterThanOrEqual(log.scrollHeight - log.clientHeight);
			expect(scrollbar).toHaveAttribute("aria-valuenow", "100");
		} finally {
			observers.restore();
			if (checkVisibility) Object.defineProperty(Element.prototype, "checkVisibility", checkVisibility);
			else delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
		}
	});

	it("shows a local human echo until the matching durable turn arrives", () => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		const localEchos = [
			{
				clientMessageId: "local-send",
				text: "Visible before the server snapshot",
				createdAt: "2026-09-09T00:00:00Z",
				turnId: "turn-local-send",
			},
		];
		const view = render(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} />);
		expect(screen.getByText("Visible before the server snapshot")).toBeInTheDocument();

		const durable = structuredClone(snapshot);
		durable.turns.push({ id: "turn-local-send", state: "running", requestedAt: "2026-09-09T00:00:00Z" });
		durable.items.push({
			kind: "message",
			id: "durable-local-send",
			turnId: "turn-local-send",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			text: "Visible before the server snapshot",
			streaming: false,
			createdAt: "2026-09-09T00:00:00Z",
		});
		view.rerender(<ChatWorkspace snapshot={durable} localEchos={localEchos} />);
		expect(screen.getAllByText("Visible before the server snapshot")).toHaveLength(1);
	});

	it("hides an unacknowledged local echo when its durable message arrives first", () => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		const localEchos = [
			{
				clientMessageId: "local-send",
				text: "Already durable",
				createdAt: "2026-09-09T00:00:00Z",
			},
		];
		const durable = structuredClone(snapshot);
		durable.items.push({
			kind: "message",
			id: "durable-local-send",
			turnId: "turn-local-send",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			text: "Already durable",
			streaming: false,
			createdAt: "2026-09-09T00:00:01Z",
		});

		render(<ChatWorkspace snapshot={durable} localEchos={localEchos} />);

		expect(screen.getAllByText("Already durable")).toHaveLength(1);
	});

	it("keeps the same message node when the durable row replaces its echo", () => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		const localEchos = [
			{
				clientMessageId: "keyed-send",
				text: "Swapped without a remount",
				createdAt: "2026-09-09T00:00:05Z",
			},
		];
		const view = render(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} />);
		const echoNode = screen.getByText("Swapped without a remount");

		// The daemon clock is behind the renderer's, and no turn id has reached the echo yet.
		const durable = structuredClone(snapshot);
		durable.turns.push({ id: "turn-keyed-send", state: "running", requestedAt: "2026-09-09T00:00:01Z" });
		durable.items.push({
			kind: "message",
			id: "durable-keyed-send",
			turnId: "turn-keyed-send",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			text: "Swapped without a remount",
			clientMessageId: "keyed-send",
			streaming: false,
			createdAt: "2026-09-09T00:00:01Z",
		});
		view.rerender(<ChatWorkspace snapshot={durable} localEchos={localEchos} />);

		const durableNode = screen.getAllByText("Swapped without a remount");
		expect(durableNode).toHaveLength(1);
		expect(durableNode[0]).toBe(echoNode);
	});

	describe("queue hint while a sent message waits for its turn", () => {
		const QUEUED = "Next message you send will be queued";
		const composerField = () => screen.getByRole("combobox", { name: "Message the agent" });

		function withSentTurn(snapshot: ConversationSnapshot, state: "queued" | "running" | "completed", clientMessageId: string, turnId: string): ConversationSnapshot {
			const next = structuredClone(snapshot);
			const sequence = next.latestSequence + 1;
			next.latestSequence = sequence;
			next.turns.push({ id: turnId, state, requestedAt: "2026-09-09T00:00:00Z", ...(state === "queued" ? {} : { startedAt: "2026-09-09T00:00:01Z" }), ...(state === "completed" ? { completedAt: "2026-09-09T00:00:02Z" } : {}) });
			next.items.push({
				kind: "message", id: `durable-${clientMessageId}`, turnId, sequence, revision: 0,
				role: "user", origin: "human", text: "Ship it", clientMessageId, streaming: false,
				createdAt: "2026-09-09T00:00:00Z",
			});
			return next;
		}

		it("keeps the queue hint through the echo, the durable row and the echo's removal, then follows the turn", () => {
			const settled = { ...chatFixtureSettled, sessionId: "queue-hint-echo-handoff" };
			const before = { id: "before", text: "Explain the fix." };
			const echo = { clientMessageId: "handoff-send", text: "Ship it", createdAt: "2026-09-09T00:00:00Z" };
			const accepted = { ...echo, turnId: "turn-handoff" };
			const view = render(<ChatWorkspace snapshot={settled} promptSuggestion={before} />);
			const field = composerField();
			expect(drawnComposerPlaceholder(field)).toBe("suggestion: Explain the fix.");

			const drawn: (string | null)[] = [];
			const frame = (snapshot: ConversationSnapshot, localEchos?: ConversationLocalEcho[]) => {
				// The suggestion is still handed down: the composer must not draw it.
				view.rerender(<ChatWorkspace snapshot={snapshot} promptSuggestion={before} localEchos={localEchos} />);
				drawn.push(drawnComposerPlaceholder(field));
				expect(field).toHaveAccessibleDescription(QUEUED);
			};
			// Sending, then accepted with the snapshot a read behind.
			frame(settled, [echo]);
			frame(settled, [accepted]);
			// The durable row lands with its queued turn (one daemon transaction), echo not yet acknowledged.
			frame(withSentTurn(settled, "queued", echo.clientMessageId, accepted.turnId), [accepted]);
			// The echo is acknowledged and removed.
			frame(withSentTurn(settled, "queued", echo.clientMessageId, accepted.turnId));
			frame(withSentTurn(settled, "running", echo.clientMessageId, accepted.turnId));
			expect(drawn).toEqual([QUEUED, QUEUED, QUEUED, QUEUED, QUEUED]);

			// The turn finished: idle, offering the suggestion for this turn.
			view.rerender(<ChatWorkspace snapshot={withSentTurn(settled, "completed", echo.clientMessageId, accepted.turnId)} promptSuggestion={{ id: "after", text: "Open a PR" }} />);
			expect(drawnComposerPlaceholder(field)).toBe("suggestion: Open a PR");
		});

		it("is idle at once when the accepted turn already finished before the snapshot showed it running", async () => {
			const settled = { ...chatFixtureSettled, sessionId: "queue-hint-fast-finish" };
			const accepted = { clientMessageId: "fast-send", text: "Ship it", createdAt: "2026-09-09T00:00:00Z", turnId: "turn-fast" };
			const view = render(<ChatWorkspace snapshot={settled} localEchos={[accepted]} />);
			expect(composerField()).toHaveAccessibleDescription(QUEUED);
			// The echo is still held (its acknowledgement runs after this render).
			view.rerender(<ChatWorkspace snapshot={withSentTurn(settled, "completed", accepted.clientMessageId, accepted.turnId)} localEchos={[accepted]} />);
			expect(composerField()).toHaveAccessibleDescription("Ask anything, / for skills, @ for context");
			// The hint fades from the queue words to the idle ones, as at any turn's end.
			await waitFor(() => expect(drawnComposerPlaceholder(composerField())).toBe("Ask anything, / for skills, @ for context"));
		});

		it("does not treat a failed, uncertain or opening echo as a send waiting for its turn", () => {
			const settled = { ...chatFixtureSettled, sessionId: "queue-hint-not-waiting" };
			const echo = { clientMessageId: "kept-echo", text: "Ship it", createdAt: "2026-09-09T00:00:00Z" };
			const view = render(<ChatWorkspace snapshot={settled} localEchos={[{ ...echo, delivery: "failed" as const }]} />);
			expect(drawnComposerPlaceholder(composerField())).toBe("Ask anything, / for skills, @ for context");
			view.rerender(<ChatWorkspace snapshot={settled} localEchos={[{ ...echo, delivery: "uncertain" as const }]} />);
			expect(drawnComposerPlaceholder(composerField())).toBe("Ask anything, / for skills, @ for context");
			view.rerender(<ChatWorkspace snapshot={settled} localEchos={[{ ...echo, opening: true }]} />);
			expect(composerField()).toHaveAccessibleDescription("Ask anything, / for skills, @ for context");
		});

		it("holds the queue hint while a surface without echoes reports an accepted send it has not read back", () => {
			const settled = { ...chatFixtureSettled, sessionId: "queue-hint-cloud-ack" };
			const before = { id: "before", text: "Explain the fix." };
			const view = render(<ChatWorkspace snapshot={settled} promptSuggestion={before} sendAwaitingTurn />);
			expect(drawnComposerPlaceholder(composerField())).toBe(QUEUED);
			view.rerender(<ChatWorkspace snapshot={settled} promptSuggestion={before} />);
			expect(drawnComposerPlaceholder(composerField())).toBe("suggestion: Explain the fix.");
		});
	});

	it("shows a send made behind a running turn in the queue dock, not as a chat bubble", () => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		snapshot.turns.push({ id: "turn-running", state: "running", requestedAt: "2026-09-09T00:00:00Z" });
		const localEchos = [
			{
				clientMessageId: "queued-send",
				text: "Do this next",
				createdAt: "2026-09-09T00:00:05Z",
				queued: true,
			},
		];

		// A chat that can delete its queued messages, as every local chat can.
		const onCancelQueuedTurn = vi.fn();
		const view = render(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} onCancelQueuedTurn={onCancelQueuedTurn} />);

		const dock = screen.getByTestId("queued-message-dock");
		expect(within(dock).getByText("Do this next")).toBeInTheDocument();
		expect(within(screen.getByRole("log")).queryByText("Do this next")).not.toBeInTheDocument();
		// The same actions as a confirmed row, held until the daemon has given it a turn.
		expect(within(dock).getByLabelText("Delete queued message")).toBeDisabled();

		const durable = structuredClone(snapshot);
		durable.turns.push({ id: "turn-queued", state: "queued", requestedAt: "2026-09-09T00:00:05Z" });
		durable.items.push({
			kind: "message",
			id: "durable-queued",
			turnId: "turn-queued",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			text: "Do this next",
			clientMessageId: "queued-send",
			streaming: false,
			createdAt: "2026-09-09T00:00:05Z",
		});
		view.rerender(<ChatWorkspace snapshot={durable} localEchos={localEchos} onCancelQueuedTurn={onCancelQueuedTurn} />);

		// The daemon's row replaces the pending one: still one row, now with its actions.
		expect(screen.getAllByText("Do this next")).toHaveLength(1);
		expect(within(screen.getByTestId("queued-message-dock")).getByLabelText("Delete queued message")).toBeEnabled();
	});

	it("keeps a hibernated send looking normal while its queued turn wakes", () => {
		const snapshot = { ...idleSnapshot(chatFixtureEmpty), controller: { state: "hibernated" as const } };
		const localEchos = [
			{
				clientMessageId: "cold-send",
				text: "Send while waking",
				createdAt: "2026-09-09T00:00:00Z",
				turnId: "turn-cold-send",
				backgroundWake: true,
			},
		];
		const durable = structuredClone(snapshot);
		durable.turns.push({ id: "turn-cold-send", state: "queued", requestedAt: "2026-09-09T00:00:00Z" });
		durable.items.push({
			kind: "message",
			id: "durable-cold-send",
			turnId: "turn-cold-send",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			text: "Send while waking",
			streaming: false,
			createdAt: "2026-09-09T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={durable} localEchos={localEchos} />);

		expect(screen.getAllByText("Send while waking")).toHaveLength(1);
		expect(screen.queryByText("Sending")).not.toBeInTheDocument();
	});

	it.each([
		{ surface: "worker", draftOwner: undefined },
		{ surface: "reviewer", draftOwner: { sessionId: "review:review-1", incarnation: "review-1" } },
	])("resolves a relative image in $surface prose against the worker workspace", ({ draftOwner }) => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		snapshot.items.push({
			kind: "message",
			id: "assistant-image",
			turnId: "turn-image",
			sequence: 1,
			revision: 0,
			role: "assistant",
			origin: "provider",
			text: "![screenshot](docs/screenshot.png)",
			streaming: false,
			createdAt: "2026-09-09T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} draftOwner={draftOwner} />);

		const src = screen.getByRole("img", { name: "screenshot" }).getAttribute("src") ?? "";
		const url = new URL(src, "http://127.0.0.1");
		expect(url.pathname).toBe(`/api/v1/sessions/${encodeURIComponent(snapshot.sessionId)}/workspace/file/blob`);
		expect(url.searchParams.get("path")).toBe("docs/screenshot.png");
	});

	it("makes composer and history controls inert while a durable transition owns input", () => {
		render(<ChatWorkspace snapshot={idleSnapshot()} agentInputDisabled />);

		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("inert");
	});

	it("fences new work during a drain while keeping the current turn's approval interactive", async () => {
		const user = userEvent.setup();
		const onDecide = vi.fn();
		const view = render(<ChatWorkspace snapshot={idleSnapshot()} newWorkDisabled />);
		expect(screen.queryByText("Switching to terminal UI…")).not.toBeInTheDocument();
		expect(screen.queryByText("The controller is not connected")).not.toBeInTheDocument();

		expect(screen.getByTestId("chat-conversation-panel")).not.toHaveAttribute("inert");
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("aria-disabled", "true");

		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "drain-approval",
			sequence: 99,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "Run command",
			requestId: "drain-approval",
			decisions: [{ id: "allow_once", label: "Allow Once", kind: "allow_once" }],
			detail: { command: "npm test" },
			createdAt: "2026-08-08T00:00:00Z",
		});
		view.rerender(
			<ChatWorkspace snapshot={snapshot} newWorkDisabled onDecide={onDecide} />,
		);

		const approval = screen.getByRole("group", { name: "Do you want to run this command?" });
		await user.click(within(approval).getByRole("button", { name: /Allow once/ }));
		expect(onDecide).toHaveBeenCalledWith("drain-approval", "allow_once");
	});

	it("labels worker and orchestrator primary tabs with accessible provider context", () => {
		const view = render(<ChatWorkspace snapshot={chatFixture} session={chatSession} sessionRole="worker" />);

		expect(screen.getByLabelText("Chat")).toHaveAttribute("data-session-role", "worker");
		expect(screen.getByLabelText("Chat")).toHaveClass("min-w-0", "w-full", "overflow-hidden");
		expect(screen.getByTestId("session-workspace-topbar")).toBeInTheDocument();
		expect(screen.getByTestId("session-terminal-region")).toHaveStyle({ width: "100%" });
		const workerTab = screen.getByRole("tab", { name: "Reviewer chat · Codex · Working" });
		expect(workerTab).toHaveTextContent(chatSession.title);
		expect(workerTab).not.toHaveTextContent("Codex");
		// The chat tab shows its agent's logo, as the terminal tab does (#8129).
		expect(workerTab.querySelector('img[aria-hidden="true"], [style*="mask"][aria-hidden="true"]')).toBeInTheDocument();

		view.rerender(
			<ChatWorkspace
				snapshot={chatFixture}
				session={{ ...chatSession, id: "ao-demo-orchestrator", kind: "orchestrator" }}
				sessionRole="orchestrator"
			/>,
		);

		expect(screen.getByLabelText("Chat")).toHaveAttribute("data-session-role", "orchestrator");
		expect(screen.getByTestId("session-workspace-topbar")).toBeInTheDocument();
		const actionRegion = screen.getByTestId("session-action-region");
		expect(actionRegion).toHaveClass("session-topbar-actions");
		expect(actionRegion).not.toHaveClass("px-3");
		const orchestratorTab = screen.getByRole("tab", { name: "Orchestrator · Codex · Working" });
		expect(orchestratorTab.querySelector('img[aria-hidden="true"], [style*="mask"][aria-hidden="true"]')).toBeInTheDocument();

		view.rerender(
			<ChatWorkspace
				snapshot={chatFixture}
				session={{ ...chatSession, id: "legacy-orchestrator", kind: undefined }}
			/>,
		);
		expect(screen.getByRole("tab", { name: "Orchestrator · Codex · Working" })).toBeInTheDocument();
	});

	it("shows live provider context usage beside the composer settings", () => {
		const reported = {
			...idleSnapshot(chatFixture),
			usage: {
				contextUsed: 18_055,
				contextWindow: 258_400,
				inputTokens: 18_050,
				outputTokens: 5,
				cachedTokens: 0,
				totalTokens: 18_055,
			},
		};
		const view = render(<ChatWorkspace snapshot={reported} />);
		const composer = screen.getByLabelText("Message the agent").closest("form") as HTMLElement;
		const gauge = within(composer).getByRole("progressbar", { name: "Context window used" });
		expect(gauge).toHaveAttribute("aria-valuetext", `18,055 / ${(258400).toLocaleString()} tokens (7%)`);
		gauge.focus();
		fireEvent.click(gauge.querySelector("svg") as SVGSVGElement);
		expect(gauge).toHaveFocus();

		view.rerender(<ChatWorkspace snapshot={{ ...reported, usage: { ...reported.usage, contextUsed: 129_200 } }} />);
		expect(within(composer).getByRole("progressbar", { name: "Context window used" })).toHaveAttribute("aria-valuetext", `${(129200).toLocaleString()} / ${(258400).toLocaleString()} tokens (50%)`);
	});

	it("refreshes the owning workspace after renaming the primary chat tab", async () => {
		const user = userEvent.setup();
		const onSessionRenamed = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatWorkspace
				snapshot={chatFixture}
				session={chatSession}
				sessionRole="worker"
				onSessionRenamed={onSessionRenamed}
			/>,
		);

		await user.dblClick(screen.getByRole("tab", { name: "Reviewer chat · Codex · Working" }));
		const input = screen.getByRole("textbox", { name: "Rename Reviewer chat" });
		await user.clear(input);
		await user.type(input, "Focused review{Enter}");

		await waitFor(() => expect(renameSessionMock).toHaveBeenCalledWith(chatSession.id, "Focused review"));
		expect(onSessionRenamed).toHaveBeenCalledOnce();
	});

	it("hides legacy standalone session.renamed actions from the chat timeline and keeps an empty renamed chat empty", () => {
		const legacyRename = {
			kind: "activity" as const,
			id: "ao-action:session.renamed:legacy-1",
			sequence: 99,
			revision: 1,
			activityKind: "ao_action" as const,
			status: "completed" as const,
			summary: "Renamed a session",
			detail: {
				action: "session.renamed",
				operationId: "legacy-1",
				sourceSessionId: chatSession.id,
				targetSessionId: chatSession.id,
				previousDisplayName: "Old title",
				displayName: "New title",
				href: `ao://sessions/ao-demo/${chatSession.id}`,
			},
			createdAt: "2026-06-01T00:05:00Z",
		};
		const { rerender } = render(
			<ChatWorkspace
				snapshot={{ ...chatFixture, items: [...chatFixture.items, legacyRename] }}
				session={chatSession}
				sessionRole="worker"
			/>,
		);
		expect(screen.queryByRole("button", { name: /Renamed a session/i })).not.toBeInTheDocument();
		expect(screen.queryByText(/Old title -> New title/)).not.toBeInTheDocument();

		// A newly created empty chat whose only persisted item is a legacy human rename stays empty.
		rerender(
			<ChatWorkspace
				snapshot={{ ...idleSnapshot(), turns: [], items: [{ ...legacyRename, sequence: 1 }], latestSequence: 1 }}
				session={chatSession}
				sessionRole="worker"
			/>,
		);
		expect(screen.queryByRole("log", { name: "Conversation" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Renamed a session/i })).not.toBeInTheDocument();
	});

	it("does not offer rename on the project orchestrator's chat tab", async () => {
		const user = userEvent.setup();
		const onSessionRenamed = vi.fn().mockResolvedValue(undefined);
		render(
			<ChatWorkspace
				snapshot={chatFixture}
				session={{ ...chatSession, id: "ao-demo-orchestrator", kind: "orchestrator" }}
				sessionRole="orchestrator"
				onSessionRenamed={onSessionRenamed}
			/>,
		);

		const tab = screen.getByRole("tab", { name: "Orchestrator · Codex · Working" });
		await user.dblClick(tab);
		fireEvent.contextMenu(tab);

		expect(screen.queryByRole("textbox", { name: /^Rename/ })).not.toBeInTheDocument();
		expect(await screen.findByRole("menuitem", { name: /^Rename/ })).toHaveAttribute("aria-disabled", "true");
		expect(renameSessionMock).not.toHaveBeenCalled();
		expect(onSessionRenamed).not.toHaveBeenCalled();
	});

	it("keeps titlebar clearance attached throughout sidebar expansion and collapse", () => {
		useUiStore.setState({ isSidebarOpen: false });
		const { rerender } = render(<ChatWorkspace snapshot={chatFixture} />);

		expect(screen.getByTestId("session-terminal-region")).toHaveClass(
			"session-topbar-titlebar-clearance-mac",
		);

		useUiStore.setState({ isSidebarOpen: true });
		rerender(<ChatWorkspace snapshot={chatFixture} />);

		expect(screen.getByTestId("session-terminal-region")).toHaveClass(
			"session-topbar-titlebar-clearance-mac",
		);
	});

	it("keeps session tab actions on the primary chat tab, like the terminal session", () => {
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				sessionTabAction={<button type="button">Session tab action</button>}
				headerActions={<button type="button">Workspace action</button>}
			/>,
		);

		const terminalRegion = screen.getByTestId("session-terminal-region");
		expect(terminalRegion).toContainElement(screen.getByRole("tab", { name: /^Reviewer chat/ }));
		expect(terminalRegion).toContainElement(screen.getByRole("button", { name: "Session tab action" }));
		expect(screen.getByTestId("session-tab-action")).toContainElement(
			screen.getByRole("button", { name: "Session tab action" }),
		);
		const tablist = screen.getByRole("tablist", { name: "Chat tabs" });
		expect(tablist.querySelector("button")).toBeNull();
		const owned = tablist.getAttribute("aria-owns")!.split(" ").map((id) => document.getElementById(id));
		expect(owned).toEqual(Array.from(terminalRegion.querySelectorAll('[role="tab"]')));
		expect(owned).not.toContain(screen.getByRole("button", { name: "Session tab action" }));
		expect(screen.getByRole("heading", { level: 1, name: "Reviewer chat" })).toHaveClass("sr-only");
		const actionRegion = screen.getByTestId("session-action-region");
		expect(actionRegion).toContainElement(screen.getByRole("button", { name: "Workspace action" }));
		expect(actionRegion).not.toContainElement(screen.getByRole("button", { name: "Session tab action" }));
	});

	it("leaves new-terminal and display controls out of the chat strip, like the terminal session", () => {
		render(<ChatWorkspace snapshot={chatFixture} onOpenShell={vi.fn()} />);

		const terminalRegion = screen.getByTestId("session-terminal-region");
		expect(terminalRegion).toContainElement(screen.getByRole("tablist", { name: "Chat tabs" }));
		expect(terminalRegion).not.toContainElement(
			screen.queryByRole("button", { name: "New terminal" }),
		);
		expect(
			screen.queryByRole("toolbar", { name: "Chat display controls" }),
		).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Decrease font size" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Fullscreen" })).not.toBeInTheDocument();
	});

	it("starts chat text at 14px without a topbar font control", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		const chat = screen.getByLabelText("Chat");

		expect(chat.style.getPropertyValue("--chat-font-size")).toBe("14px");
	});

	it("keeps the composer aligned to the readable conversation width", () => {
		render(<ChatWorkspace snapshot={idleSnapshot(chatFixtureSettled)} />);
		const composer = screen.getByLabelText("Message the agent").closest("form");
		expect(composer?.parentElement).toHaveClass("mx-auto", "w-full", "max-w-3xl");
	});

	it("keeps the live action row in the response while the composer owns the stop action", async () => {
		const user = userEvent.setup();
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);

		render(<ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} />);

		expect(screen.queryByTestId("live-turn-status")).not.toBeInTheDocument();
		// One Working row for the turn, owned by the turn group, never one per message.
		expect(screen.getAllByTestId("live-working-label")).toHaveLength(1);
		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^\d+[smh]/);
		expect(screen.getAllByTestId("response-spinner")).toHaveLength(1);

		const stop = screen.getByRole("button", { name: "Stop turn" });
		expect(screen.getByLabelText("Message the agent").closest("form")).toContainElement(stop);
		await user.click(stop);
		expect(onInterrupt).toHaveBeenCalledOnce();
	});

	it("shows Working when a running turn has not produced a timeline group yet", () => {
		const requestedAt = new Date(Date.now() - 2_000).toISOString();
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			turns: [{ id: "turn-starting", state: "running", requestedAt }],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^\d+[smh]/);
		expect(screen.getByTestId("response-spinner")).toBeInTheDocument();
	});

	it("keeps single-item settled work inside the Worked accordion", async () => {
		const user = userEvent.setup();
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 3,
			turns: [
				{
					id: "turn-with-prose-work",
					state: "completed",
					providerTurnId: "provider-turn-with-prose-work",
					requestedAt: "2026-08-11T10:01:00Z",
					startedAt: "2026-08-11T10:01:01Z",
					completedAt: "2026-08-11T10:01:04Z",
				},
			],
			items: [
				{
					kind: "message",
					id: "prompt",
					turnId: "turn-with-prose-work",
					sequence: 1,
					revision: 0,
					role: "user",
					origin: "human",
					text: "Inspect the implementation",
					streaming: false,
					createdAt: "2026-08-11T10:01:00Z",
				},
				{
					kind: "message",
					id: "intermediate-answer",
					turnId: "turn-with-prose-work",
					sequence: 2,
					revision: 0,
					role: "assistant",
					origin: "provider",
					text: "I found the relevant component.",
					streaming: false,
					createdAt: "2026-08-11T10:01:02Z",
				},
				{
					kind: "message",
					id: "final-answer",
					turnId: "turn-with-prose-work",
					sequence: 3,
					revision: 0,
					role: "assistant",
					origin: "provider",
					text: "The implementation is correct.",
					streaming: false,
					createdAt: "2026-08-11T10:01:04Z",
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);
		const worked = screen.getByRole("button", { name: /Worked for/ });
		expect(screen.getByText("The implementation is correct.")).toBeVisible();
		// "Worked for" fills the row under the prompt, so no empty one is reserved.
		expect(document.querySelector("[data-turn-worked-gap]")).toBeNull();

		await user.click(worked);
		expect(screen.getByText("I found the relevant component.")).toBeVisible();
	});

	it("keeps all parts of a reply split by reasoning outside the folded work", () => {
		const turnId = "split-reply";
		const prompt = { ...humanMessage("How does pagination work?"), turnId };
		const answer = { ...prompt, role: "assistant", origin: "provider" } as const;
		const thought = { kind: "activity", turnId, activityKind: "reasoning", status: "completed", summary: "Reasoning", revision: 1, createdAt: prompt.createdAt } as const;
		render(<ChatWorkspace snapshot={{
			...chatFixtureEmpty,
			latestSequence: 8,
			turns: [{ id: turnId, state: "completed", requestedAt: prompt.createdAt }],
			items: [
				prompt,
				{ ...answer, id: "note", sequence: 2, text: "Checking pagination." },
				{ ...thought, id: "test", sequence: 3, activityKind: "command", summary: "npm test" },
				{ ...answer, id: "opening", sequence: 4, text: "Each page contains 30 sessions." },
				{ ...thought, id: "first", sequence: 5 },
				{ ...answer, id: "middle", sequence: 6, text: "Pass the cursor for the next page." },
				{ ...thought, id: "second", sequence: 7 },
				{ ...answer, id: "closing", sequence: 8, text: "All 12 tests passed." },
			],
		}} />);
		expect(screen.getByRole("button", { name: /Worked for/ })).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("Checking pagination.")).not.toBeInTheDocument();
		expect(screen.getByText("Each page contains 30 sessions.")).toBeVisible();
		expect(screen.getByText("Pass the cursor for the next page.")).toBeVisible();
		expect(screen.getByText("All 12 tests passed.")).toBeVisible();
	});

	it("keeps a long answer visible when a command and a short closing line follow it", () => {
		const turnId = "answer-then-report";
		const prompt = { ...humanMessage("Write the prompt"), turnId };
		const answer = { ...prompt, role: "assistant", origin: "provider" } as const;
		const command = { kind: "activity", turnId, activityKind: "command", status: "completed", revision: 1, createdAt: prompt.createdAt } as const;
		const long = "Review the pagination change. ".repeat(20).trim();
		render(<ChatWorkspace snapshot={{
			...chatFixtureEmpty,
			latestSequence: 6,
			turns: [{ id: turnId, state: "completed", requestedAt: prompt.createdAt }],
			items: [
				prompt,
				{ ...answer, id: "note", sequence: 2, text: "Reading the code." },
				{ ...command, id: "read", sequence: 3, summary: "cat pagination.ts" },
				{ ...answer, id: "answer", sequence: 4, text: long },
				{ ...command, id: "report", sequence: 5, summary: "ao report --done" },
				{ ...answer, id: "closing", sequence: 6, text: "The prompt above is ready to send." },
			],
		}} />);
		expect(screen.getByRole("button", { name: /Worked for/ })).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("Reading the code.")).not.toBeInTheDocument();
		expect(screen.getByText(long)).toBeVisible();
		expect(screen.getByText("The prompt above is ready to send.")).toBeVisible();
	});

	it("draws a bubbles chat's settled turn as its reply in a bubble, with no Worked for", () => {
		const turnId = "turn-bubbles";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 2,
			turns: [{ id: turnId, state: "completed", requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:01Z", completedAt: "2026-08-11T10:01:09Z" }],
			items: [
				{ kind: "message", id: "ask", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Status?", streaming: false, createdAt: "2026-08-11T10:01:00Z" },
				{ kind: "message", id: "reply", turnId, sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "Two PRs are in review.", streaming: false, createdAt: "2026-08-11T10:01:09Z" },
			],
		};
		const { unmount } = render(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByText(/Worked for/)).toBeInTheDocument();
		expect(screen.getByText("Two PRs are in review.").closest("[data-chat-message-body]")).not.toHaveClass("chat-bubble");
		unmount();

		render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		expect(screen.queryByText(/Worked for/)).toBeNull();
		// No face beside a bot's bubbles.
		expect(document.querySelectorAll("[data-chat-focus-id] [data-testid=face]")).toHaveLength(0);
		expect(screen.getByText("Two PRs are in review.").closest("[data-bubble-part]")).toHaveClass("chat-bubble");
	});

	it("reacts to the selected Markdown block without replacing a draft reply to a user", async () => {
		const turnId = "bot-actions";
		const createdAt = "2026-08-11T10:01:00Z";
		const part = "Ship **today** 🚀";
		const text = `${part}\n\n---\n\n${part}`;
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 2,
			turns: [{ id: turnId, state: "completed", requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt }],
			items: [
				{ kind: "message", id: "ask", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "When?", streaming: false, createdAt },
				{ kind: "message", id: "answer", turnId, sequence: 2, revision: 3, role: "assistant", origin: "provider", text, streaming: false, createdAt },
			],
		};
		const onSend = vi.fn();
		render(
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} excerptsEnabled onSend={onSend} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>,
		);
		const userRow = within(screen.getByText("When?").closest<HTMLElement>("[data-bubble-user]")!);
		expect(userRow.queryByRole("button", { name: "Add reaction" })).toBeNull();
		await userEvent.click(userRow.getByRole("button", { name: "Reply" }));
		const second = within(screen.getAllByText("today")[1].closest<HTMLElement>("[data-bubble-row]")!);
		await userEvent.click(second.getByRole("button", { name: "Add reaction" }));
		await userEvent.click(await screen.findByRole("button", { name: "👍" }));
		const target = expect.objectContaining({
			messageId: "answer", revision: 3, text: part,
			snapshot: expect.objectContaining({ sourceRange: { start: text.lastIndexOf(part), end: text.length, offsetUnit: "utf-16" } }),
		});
		expect(onSend).toHaveBeenCalledWith("👍", undefined, expect.any(String), [target]);
		expect(readChatSessionDraft(snapshot.sessionId).composer.excerpts).toMatchObject([{ messageId: "ask", text: "When?" }]);
		await userEvent.click(second.getByRole("button", { name: "Reply" }));
		expect(readChatSessionDraft(snapshot.sessionId).composer.excerpts).toEqual([target]);
		const editor = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(editor, "Tell me more");
		const cancel = screen.getByRole("button", { name: "Cancel reply" });
		expect(cancel.closest("[data-bot-reply]")).toHaveTextContent("Atlas");
		expect(cancel.closest("[data-bot-reply]")).toHaveTextContent("Ship today 🚀");
		await userEvent.click(cancel);
		expect(readChatSessionDraft(snapshot.sessionId).composer.excerpts ?? []).toHaveLength(0);
		expect(editor).toHaveTextContent("Tell me more");
		expect(onSend).toHaveBeenCalledTimes(1);
	});

	it("keeps the reaction picker open through a missed host check and sends nothing until the host answers", async () => {
		const turnId = "bot-away";
		const createdAt = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 1,
			turns: [{ id: turnId, state: "completed", requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt }],
			items: [{ kind: "message", id: "answer", turnId, sequence: 1, revision: 0, role: "assistant", origin: "provider", text: "Ready", streaming: false, createdAt }],
		};
		const onSend = vi.fn();
		const chat = (away: boolean) => (
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} excerptsEnabled onSend={onSend} hostAway={away} sendBlockedReason={away ? "Held" : undefined} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>
		);
		const { rerender } = render(chat(false));
		await userEvent.click(screen.getByRole("button", { name: "Add reaction" }));
		const thumb = await screen.findByRole("button", { name: "👍" });
		rerender(chat(true));
		expect(thumb).toBeInTheDocument();
		await userEvent.click(thumb);
		expect(onSend).not.toHaveBeenCalled();
		expect(screen.getByText("Not connected")).toBeVisible();
		rerender(chat(false));
		expect(screen.queryByText("Not connected")).toBeNull();
	});

	it.each([
		["a wake's tell", { kind: "activity", id: "answer", turnId: "wake", sequence: 1, revision: 2, activityKind: "system", status: "completed", summary: "Dark mode is done.", createdAt: "2026-08-11T10:01:00Z", detail: { event: "orchestrator_message", orchestratorMessage: { kind: "tell", text: "Dark mode is done." } } }],
		["a reply with a wake tag", { kind: "message", id: "answer", turnId: "wake", sequence: 1, revision: 2, role: "assistant", origin: "provider", text: "[now] Dark mode is done.", streaming: false, createdAt: "2026-08-11T10:01:00Z" }],
	] as [string, ConversationSnapshot["items"][number]][])("replies and reacts to %s", async (name, item) => {
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty, sessionId: `reply-${name}`, latestSequence: 1, items: [item],
			turns: [{ id: "wake", state: "completed", requestedAt: at, startedAt: at, completedAt: at }],
		};
		const onSend = vi.fn();
		render(
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} sessionRole="orchestrator" orchestratorV2 wakeTurnIds={new Set()} excerptsEnabled onSend={onSend} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>,
		);
		const row = within(screen.getByText("Dark mode is done.").closest<HTMLElement>("[data-bubble-row]")!);
		await userEvent.click(row.getByRole("button", { name: "Reply" }));
		const target = expect.objectContaining({ messageId: "answer", revision: 2, text: "Dark mode is done." });
		expect(readChatSessionDraft(snapshot.sessionId).composer.excerpts).toEqual([target]);
		await userEvent.click(row.getByRole("button", { name: "Add reaction" }));
		await userEvent.click(await screen.findByRole("button", { name: "👍" }));
		expect(onSend).toHaveBeenCalledWith("👍", undefined, expect.any(String), [target]);
	});

	describe("swipe to reply", () => {
		const createdAt = "2026-08-11T10:01:00Z";
		const text = "Ship today\n\n---\n\nThen rest";
		const swipeChat = (sessionId: string) => {
			const snapshot: ConversationSnapshot = {
				...chatFixtureEmpty, sessionId, latestSequence: 2,
				turns: [{ id: "swipe", state: "completed", requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt }],
				items: [
					{ kind: "message", id: "ask", turnId: "swipe", sequence: 1, revision: 0, role: "user", origin: "human", text: "When?", streaming: false, createdAt },
					{ kind: "message", id: "answer", turnId: "swipe", sequence: 2, revision: 3, role: "assistant", origin: "provider", text, streaming: false, createdAt },
				],
			};
			render(
				<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
					<BubbleReplies.Provider value>
						<ChatWorkspace snapshot={snapshot} excerptsEnabled onSend={vi.fn()} />
					</BubbleReplies.Provider>
				</ChatBotIdentity.Provider>,
			);
			return () => readChatSessionDraft(sessionId).composer.excerpts ?? [];
		};
		const row = (label: string) => screen.getByText(label).closest<HTMLElement>("[data-swipe-reply]")!;
		const wheel = (over: Element, deltaX: number, deltaY = 0) => {
			const event = new WheelEvent("wheel", { deltaX, deltaY, deltaMode: WheelEvent.DOM_DELTA_PIXEL, bubbles: true, cancelable: true });
			over.dispatchEvent(event);
			return event;
		};
		// Without native scroll phases a swipe ends once the wheel goes quiet, and a scroll right after it is its momentum.
		const lift = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 320)); });

		it("replies to the swiped bubble's own message once a swipe passes the threshold, and springs back from a shorter one", async () => {
			const excerpts = swipeChat("swipe-threshold");
			const second = row("Then rest");
			for (let i = 0; i < 3; i++) wheel(screen.getByText("Then rest"), -10);
			expect(second.style.transform).toBe("translate3d(30.00px, 0, 0)");
			expect(second.querySelector("[data-swipe-reply-icon]")).not.toHaveAttribute("data-armed");
			await lift();
			expect(excerpts()).toHaveLength(0);
			expect(second.style.transform).toBe("");
			await waitFor(() => expect(second.querySelector("[data-swipe-reply-icon]")).toBeNull());

			// Fingers moving right carry a bot's bubble right, past the threshold.
			for (let i = 0; i < 5; i++) wheel(screen.getByText("Then rest"), -20);
			expect(second.querySelector("[data-swipe-reply-icon]")).toHaveAttribute("data-armed");
			expect(excerpts()).toHaveLength(0);
			await lift();
			expect(excerpts()).toEqual([expect.objectContaining({
				messageId: "answer", revision: 3, text: "Then rest",
				snapshot: expect.objectContaining({ sourceRange: { start: text.indexOf("Then rest"), end: text.length, offsetUnit: "utf-16" } }),
			})]);
			await waitFor(() => expect(second.querySelector("[data-swipe-reply-icon]")).toBeNull());

			// The user's own bubble swipes left; the reply replaces the one in the draft.
			const mine = row("When?");
			for (let i = 0; i < 5; i++) wheel(screen.getByText("When?"), 20);
			expect(mine.style.transform).toMatch(/^translate3d\(-/);
			await lift();
			expect(excerpts()).toEqual([expect.objectContaining({ messageId: "ask", text: "When?" })]);
		});

		it("leaves vertical scrolling, a swipe away from the middle of the chat and a mouse wheel notch alone", async () => {
			const excerpts = swipeChat("swipe-vertical");
			const bubble = screen.getByText("Then rest");
			resetSwipeClaim();
			const scrolls = [wheel(bubble, 1, 20), wheel(bubble, 0, 30), wheel(bubble, 2, 40)];
			// Turning sideways partway through a scroll does not make it a swipe.
			scrolls.push(wheel(bubble, -30), wheel(bubble, -30));
			expect(scrolls.some((event) => event.defaultPrevented)).toBe(false);
			expect(swipeClaimed()).toBe(false);
			expect(row("Then rest").style.transform).toBe("");
			await lift();
			expect(excerpts()).toHaveLength(0);

			resetSwipeClaim();
			for (let i = 0; i < 5; i++) wheel(bubble, 20);
			expect(swipeClaimed()).toBe(false);
			expect(row("Then rest").style.transform).toBe("");
			await lift();
			expect(excerpts()).toHaveLength(0);

			// A Shift+wheel or tilt-wheel notch: one large step, or a few smaller ones.
			wheel(bubble, -100);
			expect(row("Then rest").style.transform).toBe("");
			await lift();
			for (let i = 0; i < 3; i++) wheel(bubble, -30);
			expect(row("Then rest").querySelector("[data-swipe-reply-icon]")).not.toHaveAttribute("data-armed");
			await lift();
			expect(excerpts()).toHaveLength(0);

			// Held short of the threshold for its first events, a swipe keeps the distance it travelled.
			for (const deltaX of [-30, -30, -30, -0.5]) wheel(bubble, deltaX);
			await lift();
			expect(excerpts()).toEqual([expect.objectContaining({ messageId: "answer", text: "Then rest" })]);
		});

		it("moves only the bubble the swipe started on, wherever its later events land", async () => {
			const excerpts = swipeChat("swipe-hovered");
			const first = row("Ship today");
			wheel(screen.getByText("Ship today"), -20);
			for (let i = 0; i < 4; i++) wheel(screen.getByText("Then rest"), -20);
			expect(first.style.transform).not.toBe("");
			expect(row("Then rest").style.transform).toBe("");
			expect(row("When?").style.transform).toBe("");
			expect(document.querySelectorAll("[data-swipe-reply] [data-swipe-reply-icon]")).toHaveLength(1);
			await lift();
			expect(excerpts()).toEqual([expect.objectContaining({ messageId: "answer", text: "Ship today" })]);
		});

		it("replies as soon as a swipe is let go into momentum, not when the momentum ends", () => {
			const excerpts = swipeChat("swipe-momentum");
			const bubble = screen.getByText("Then rest");
			const start = performance.now();
			// 120Hz events: a fast swipe, then momentum that slows in repeated steps.
			[-12, -12, -12, -12, -12, -12, -10, -10, -9, -9, -8, -8, -7, -7, -6, -6].forEach((deltaX, i) => {
				const event = new WheelEvent("wheel", { deltaX, deltaMode: WheelEvent.DOM_DELTA_PIXEL, bubbles: true });
				Object.defineProperty(event, "timeStamp", { value: start + i * 8 });
				bubble.dispatchEvent(event);
			});
			expect(excerpts()).toEqual([expect.objectContaining({ messageId: "answer", text: "Then rest" })]);
			expect(row("Then rest").style.transform).toBe("");
		});

		it("with reduced motion, replies as the swipe passes the threshold without moving the bubble", async () => {
			const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
				matches: query === "(prefers-reduced-motion: reduce)", media: query, onchange: null,
				addEventListener: () => undefined, removeEventListener: () => undefined,
				addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
			}));
			try {
				const excerpts = swipeChat("swipe-reduced");
				for (let i = 0; i < 5; i++) wheel(screen.getByText("Then rest"), -20);
				expect(row("Then rest").style.transform).toBe("");
				expect(document.querySelectorAll("[data-swipe-reply] [data-swipe-reply-icon]")).toHaveLength(0);
				await waitFor(() => expect(excerpts()).toEqual([expect.objectContaining({ messageId: "answer", text: "Then rest" })]));
			} finally {
				matchMedia.mockRestore();
			}
		});
	});

	it("keeps a saved bot reaction on the original bubble when worker reports follow the emoji", async () => {
		const turnId = "reaction-history";
		const createdAt = "2026-08-11T10:01:00Z";
		const text = "Ready";
		const excerpt = {
			type: "excerpt",
			text,
			sourceMessageId: "answer",
			sourceRevision: 2,
			snapshot: {
				version: 1, captureMode: "exact" as const, rawText: text,
				sourceRange: { start: 0, end: text.length, offsetUnit: "utf-16" as const },
			},
		};
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 3,
			turns: [{ id: turnId, state: "completed", requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt }],
			items: [
				{ kind: "message", id: "answer", turnId, sequence: 1, revision: 2, role: "assistant", origin: "provider", text, streaming: false, createdAt },
				{
					kind: "message", id: "reaction", turnId, sequence: 2, revision: 0, role: "user", origin: "human",
					text: "Ultracode:\n😂\n\n<ao-worker-reports>\nReports since your previous turn:\n\n[needs_input] [Release](ao://sessions/proj/release)\nShip today? 👍\n</ao-worker-reports>",
					content: [{ ...excerpt, annotationId: "bot-reaction:123" }], streaming: false, createdAt,
				},
				{
					kind: "message", id: "typed", turnId, sequence: 3, revision: 0, role: "user", origin: "human",
					text: "👍", content: [{ ...excerpt, annotationId: "bot-reply:assistant:456" }], streaming: false, createdAt,
				},
			],
		};
		const onSend = vi.fn();
		const chat = (
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace sessionRole="orchestrator" snapshot={snapshot} excerptsEnabled onSend={onSend} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>
		);
		const { unmount } = render(chat);
		expect(screen.getByTestId("worker-reports")).toHaveTextContent("1 needs you");
		expect(screen.getByText("😂").closest("[data-bubble-row]")).toHaveTextContent("Ready");
		expect(document.querySelectorAll("[data-bubble-user]")).toHaveLength(1);
		expect(screen.getByText("👍").closest("[data-bubble-user]")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Remove 😂 reaction" }));
		expect(screen.queryByText("😂")).toBeNull();
		unmount();
		render(chat);
		expect(screen.queryByText("😂")).toBeNull();
		expect(screen.getByText("👍")).toBeInTheDocument();
		expect(onSend).not.toHaveBeenCalled();
	});

	it("leaves nothing in the chat after a reaction the orchestrator stays silent on", () => {
		const createdAt = "2026-08-11T10:01:00Z";
		const turn = (id: string) => ({ id, state: "completed" as const, requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt });
		const said = (id: string, turnId: string, sequence: number, text: string) => ({ kind: "message" as const, id, turnId, sequence, revision: 0, role: "assistant" as const, origin: "provider" as const, text, streaming: false, createdAt });
		const chat = (reply: string) => (
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace sessionRole="orchestrator" orchestratorV2 snapshot={{
						...chatFixtureEmpty, latestSequence: 3, turns: [turn("t1"), turn("t2")],
						items: [
							said("answer", "t1", 1, "Deploying now."),
							{ kind: "message", id: "reaction", turnId: "t2", sequence: 2, revision: 0, role: "user", origin: "human", text: "👍", streaming: false, createdAt,
								content: [{ type: "excerpt", text: "Deploying now.", annotationId: "bot-reaction:1", sourceMessageId: "answer", sourceRevision: 0, snapshot: { version: 1, captureMode: "exact", rawText: "Deploying now.", sourceRange: { start: 0, end: 14, offsetUnit: "utf-16" } } }] },
							said("reply", "t2", 3, reply),
						],
					}} excerptsEnabled onSend={vi.fn()} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>
		);
		const { rerender } = render(chat("[silent]"));
		expect(document.querySelectorAll("[data-bubble-row]")).toHaveLength(1);
		expect(document.querySelectorAll("[data-bubble-turn]")).toHaveLength(1);
		expect(screen.getByText("👍").closest("[data-bubble-row]")).toHaveTextContent("Deploying now.");
		rerender(chat("Type your approval to deploy."));
		expect(screen.getByText("Type your approval to deploy.")).toBeVisible();
	});

	it("draws a Cloud reaction that joined running work on its message, and what was said to it", () => {
		const createdAt = "2026-08-11T10:01:00Z";
		const turn = (id: string, hasEventPrompt = false) => ({ id, hasEventPrompt, state: "completed" as const, requestedAt: createdAt, startedAt: createdAt, completedAt: createdAt });
		const said = (id: string, turnId: string, sequence: number, text: string) => ({ kind: "message" as const, id, turnId, sequence, revision: 0, role: "assistant" as const, origin: "provider" as const, text, streaming: false, createdAt });
		const quote = { type: "excerpt", text: "Deploying now.", annotationId: "bot-reaction:1", sourceMessageId: "answer", sourceRevision: 0, snapshot: { version: 1 as const, captureMode: "exact" as const, rawText: "Deploying now.", sourceRange: { start: 0, end: 14, offsetUnit: "utf-16" as const } } };
		const chat = (...answer: ReturnType<typeof said>[]) => (
			<ChatBotIdentity.Provider value={{ name: "Atlas", face: null }}>
				<BubbleReplies.Provider value>
					<ChatWorkspace sessionRole="orchestrator" orchestratorV2 snapshot={{
						...chatFixtureEmpty, latestSequence: 6, turns: [turn("t1"), turn("t2", true)],
						items: [
							said("answer", "t1", 1, "Deploying now."),
							{ kind: "message", id: "wake", turnId: "t2", sequence: 2, revision: 0, role: "user", origin: "automation", text: "CI finished", streaming: false, createdAt },
							said("private", "t2", 3, "Checking the workers."),
							{ kind: "activity", id: "reaction", turnId: "t2", sequence: 4, revision: 0, activityKind: "system", status: "completed", summary: "Steered: 👍", createdAt,
								detail: { event: "steer", origin: "human", text: "👍", clientMessageId: "c1", content: [quote] } },
							...answer,
							said("reply", "t2", 6, "[silent]"),
						],
					}} excerptsEnabled onSend={vi.fn()} />
				</BubbleReplies.Provider>
			</ChatBotIdentity.Provider>
		);
		const { rerender } = render(chat());
		expect(screen.getByText("👍").closest("[data-bubble-row]")).toHaveTextContent("Deploying now.");
		expect(document.querySelectorAll("[data-bubble-row]")).toHaveLength(1);
		expect(screen.queryByText("Checking the workers.")).toBeNull();
		rerender(chat(said("question", "t2", 5, "What would you change?")));
		expect(screen.getByText("What would you change?")).toBeVisible();
		expect(screen.queryByText("Checking the workers.")).toBeNull();
	});

	it("shows no worker card for a routine's hidden worker in a bubbles chat", () => {
		const turnId = "turn-routine";
		const at = "2026-08-11T10:01:00Z";
		const spawned = (id: string, displayName: string, sequence: number, routine?: boolean) => ({
			kind: "activity" as const, id: `ao-action:session.spawned:${id}`, turnId, sequence, revision: 0,
			activityKind: "ao_action" as const, status: "completed" as const, summary: "Spawned an agent", createdAt: at,
			detail: { action: "session.spawned", displayName, harness: "claude-code", href: `ao://sessions/proj/${id}`, targetSessionId: id, routine },
		});
		render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace
						sessionRole="orchestrator"
						snapshot={{
							...chatFixtureEmpty,
							latestSequence: 4,
							turns: [{ id: turnId, state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:09Z" }],
							items: [
								{ kind: "message", id: "ask", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Go", streaming: false, createdAt: at },
								spawned("proj-15", "Change digest", 2, true),
								// A worker the orchestrator named like a routine is still its own worker.
								spawned("proj-16", "Routine: dependency bump", 3),
								{ kind: "message", id: "reply", turnId, sequence: 4, revision: 0, role: "assistant", origin: "provider", text: "Nothing needs your attention.", streaming: false, createdAt: at },
							],
						}}
					/>
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		const cards = screen.getAllByTestId("spawned-agent");
		expect(cards).toHaveLength(1);
		expect(cards[0]).toHaveTextContent("Routine: dependency bump");
		expect(screen.queryByText("Change digest")).toBeNull();
	});

	it("leaves no empty turn where a routine's hidden worker started on its own", () => {
		const at = "2026-08-11T10:01:00Z";
		const say = (id: string, turnId: string, sequence: number, role: "user" | "assistant", text: string) => ({
			kind: "message" as const, id, turnId, sequence, revision: 0, role, origin: role === "user" ? "human" as const : "provider" as const, text, streaming: false, createdAt: at,
		});
		const turn = (id: string) => ({ id, state: "completed" as const, requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:09Z" });
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace
					sessionRole="orchestrator"
					snapshot={{
						...chatFixtureEmpty,
						latestSequence: 5,
						turns: [turn("a"), turn("b")],
						items: [
							say("ask", "a", 1, "user", "Hello"),
							say("reply", "a", 2, "assistant", "Hi."),
							// Recorded between turns, in none of them.
							{
								kind: "activity", id: "ao-action:session.spawned:proj-15", sequence: 3, revision: 0,
								activityKind: "ao_action", status: "completed", summary: "Spawned an agent", createdAt: at,
								detail: { action: "session.spawned", displayName: "Routine: Change digest", harness: "claude-code", href: "ao://sessions/proj/proj-15", targetSessionId: "proj-15", routine: true },
							},
							say("ask2", "b", 4, "user", "Anything new?"),
							say("reply2", "b", 5, "assistant", "Nothing needs your attention."),
						],
					}}
				/>
			</BubbleReplies.Provider>,
		);
		const turns = [...document.querySelectorAll("[data-chat-turn]")];
		expect(turns).toHaveLength(2);
		for (const row of turns) expect(row.textContent).not.toBe("");
	});

	it("gives a bubbles chat no Stop while a turn runs; the button stays Send", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter((item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"));
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={snapshot} onInterrupt={vi.fn()} />
			</BubbleReplies.Provider>,
		);
		expect(screen.queryByRole("button", { name: "Stop turn" })).not.toBeInTheDocument();
	});

	it("draws a bubbles chat's failed turn as an error notice, with no rows, and says nothing for a stopped one", () => {
		const turnId = "turn-ended";
		const snapshot = (turn: Partial<ConversationSnapshot["turns"][number]>): ConversationSnapshot => ({
			...chatFixtureEmpty,
			latestSequence: 1,
			turns: [{ id: turnId, state: "failed", requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:01Z", completedAt: "2026-08-11T10:01:03Z", ...turn }],
			items: [{ kind: "message", id: "ask", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Status?", streaming: false, createdAt: "2026-08-11T10:01:00Z" }],
		});
		const bubbles = (value: ConversationSnapshot) => render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={value} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		const failed = bubbles(snapshot({ errorMessage: "The model is not supported." }));
		expect(screen.queryByText(/Worked for/)).toBeNull();
		expect(screen.getByText("The agent ran into a problem")).toBeInTheDocument();
		expect(screen.getByText("The model is not supported.").closest(".chat-reply-bubble")).toBeNull();
		expect(screen.getByText("The model is not supported.").closest("[data-testid=turn-error]")).toBeInTheDocument();
		expect(document.querySelectorAll("[data-outcome-bubble] [data-testid=face]")).toHaveLength(0);
		failed.unmount();

		bubbles(snapshot({ state: "interrupted" }));
		expect(screen.queryByText(/Worked for/)).toBeNull();
		expect(screen.queryByText("The agent was interrupted by you")).toBeNull();
		expect(screen.queryByText("You stopped me before I finished.")).toBeNull();
		expect(document.querySelector("[data-turn-outcome]")).toBeNull();
	});

	it("numbers a split reply's later bubbles from where they start in the message, so a comment quotes them", () => {
		const turnId = "turn-split";
		const text = "Here is the plan.\n\n```yaml\na:\n  b: 1\n```\nThen restart the app.";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 2,
			turns: [{ id: turnId, state: "completed", requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:01Z", completedAt: "2026-08-11T10:01:09Z" }],
			items: [
				{ kind: "message", id: "ask", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Plan?", streaming: false, createdAt: "2026-08-11T10:01:00Z" },
				{ kind: "message", id: "reply", turnId, sequence: 2, revision: 0, role: "assistant", origin: "provider", text, streaming: false, createdAt: "2026-08-11T10:01:09Z" },
			],
		};
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={snapshot} />
			</BubbleReplies.Provider>,
		);
		const span = (element: Element | null) => text.slice(Number(element?.getAttribute("data-excerpt-start")), Number(element?.getAttribute("data-excerpt-end")));
		// The text under the code block is a bubble of its own, and reads as its own stretch of the message.
		expect(span(screen.getByText("Then restart the app.").closest("[data-excerpt-start]"))).toBe("Then restart the app.");
		// The code's cards quote the whole block, and keep the indentation.
		expect(span(screen.getByText("a:").closest("[data-excerpt-start]"))).toBe("```yaml\na:\n  b: 1\n```");
		expect(screen.getByText("  b: 1", { normalizer: (value) => value })).toBeInTheDocument();
	});

	// A turn that ended before the agent started on it (a Cloud message refused
	// when its turn came) says it was not run, with the reason, in the turn's
	// own voice: it did not work, and nothing went wrong in a run.
	it("shows a turn that never started as not run, without Worked for", () => {
		const turnId = "turn-not-run";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 1,
			turns: [{
				id: turnId, state: "failed", notRun: true,
				requestedAt: "2026-11-13T09:00:00Z", completedAt: "2026-11-13T09:01:00Z",
				errorMessage: "The person who sent this message can no longer write to this session.",
			}],
			items: [{
				kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
				role: "user", origin: "human", text: "write a file",
				streaming: false, createdAt: "2026-11-13T09:00:00Z",
			}],
		};
		render(<ChatWorkspace snapshot={snapshot} />);
		expect(document.querySelector('[data-turn-outcome="not_run"]')).not.toBeNull();
		expect(screen.getByText("This message was not run")).toBeInTheDocument();
		expect(screen.getByText("The person who sent this message can no longer write to this session.")).toBeInTheDocument();
		expect(screen.queryByText(/Worked for/)).toBeNull();
		expect(screen.queryByText("The agent ran into a problem")).toBeNull();
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
	});

	// A queued turn a Stop or a switch to the terminal ended before it was sent
	// to the agent did no work: it reads as interrupted, without a working time
	// counted from when it was queued.
	it("shows a turn interrupted before it started without Worked for", () => {
		const turnId = "turn-interrupted-queued";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 1,
			turns: [{ id: turnId, state: "interrupted", requestedAt: "2026-11-13T09:00:00Z", completedAt: "2026-11-13T09:00:30Z" }],
			items: [{
				kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
				role: "user", origin: "human", text: "queued text",
				streaming: false, createdAt: "2026-11-13T09:00:00Z",
			}],
		};
		const view = render(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByText("queued text")).toBeInTheDocument();
		expect(screen.getByText("The agent was interrupted by you")).toBeInTheDocument();
		expect(screen.queryByText(/Worked for/)).toBeNull();
		view.unmount();
		// One that ran keeps its working time.
		render(<ChatWorkspace snapshot={{ ...snapshot, turns: [{ ...snapshot.turns[0]!, startedAt: "2026-11-13T09:00:10Z" }] }} />);
		expect(document.querySelector("[data-turn-worked]")?.textContent).toMatch(/Worked for\s*20s/);
	});

	// A Cloud turn its session's end cut off (an orchestrator's ao kill, a
	// delete) was nobody's Stop: it says who ended the session, not "interrupted
	// by you". A turn without that fact (a Stop, an older control plane) keeps
	// the Stop's line.
	it("says who ended the session for a turn its end cut off", () => {
		const turnId = "turn-session-ended";
		const snapshot = (sessionEnded?: ConversationTurn["sessionEnded"], stoppedBy?: ConversationTurn["stoppedBy"]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			latestSequence: 1,
			turns: [{ id: turnId, state: "interrupted", requestedAt: "2026-11-26T09:00:00Z", startedAt: "2026-11-26T09:00:01Z", completedAt: "2026-11-26T09:00:30Z", ...(sessionEnded ? { sessionEnded } : {}), ...(stoppedBy ? { stoppedBy } : {}) }],
			items: [{
				kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
				role: "user", origin: "human", text: "review the PR",
				streaming: false, createdAt: "2026-11-26T09:00:00Z",
			}],
		});
		for (const [sessionEnded, label] of [
			[{ kind: "orchestrator" }, "The orchestrator ended this session"],
			[{ kind: "automation" }, "An automation ended this session"],
			[{ kind: "you" }, "You ended this session"],
			[{ kind: "user", name: "Ada Lovelace" }, "Ada Lovelace ended this session"],
			[{ kind: "unknown" }, "Stopped when the session ended"],
			[undefined, "The agent was interrupted by you"],
		] as const) {
			const view = render(<ChatWorkspace snapshot={snapshot(sessionEnded)} />);
			expect(screen.getByText(label)).toBeInTheDocument();
			if (sessionEnded) expect(screen.queryByText("The agent was interrupted by you")).toBeNull();
			view.unmount();
		}
		// A person's Stop, when the control plane says who stopped it.
		for (const [stoppedBy, label] of [
			[{ kind: "you" }, "You stopped the agent"],
			[{ kind: "user", name: "Ada Lovelace" }, "Ada Lovelace stopped the agent"],
		] as const) {
			const view = render(<ChatWorkspace snapshot={snapshot(undefined, stoppedBy)} />);
			expect(screen.getByText(label)).toBeInTheDocument();
			expect(screen.queryByText("The agent was interrupted by you")).toBeNull();
			view.unmount();
		}
	});

	it("heads a turn with no work to fold with Worked for as plain text", () => {
		const turnId = "turn-straight-to-answer";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 2,
			turns: [
				{
					id: turnId,
					state: "completed",
					requestedAt: "2026-08-11T10:01:00Z",
					startedAt: "2026-08-11T10:01:01Z",
					completedAt: "2026-08-11T10:02:05Z",
				},
			],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "hi",
					streaming: false, createdAt: "2026-08-11T10:01:00Z",
				},
				{
					kind: "message", id: "answer", turnId, sequence: 2, revision: 0,
					role: "assistant", origin: "provider", text: "Hi! What would you like to work on?",
					streaming: false, createdAt: "2026-08-11T10:02:05Z",
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		// Every settled turn says how long it ran in the same place. With nothing to
		// fold it is a label: no control and no chevron.
		const worked = document.querySelector("[data-turn-worked]");
		expect(worked).toHaveTextContent("Worked for 1m");
		expect(screen.queryByRole("button", { name: /Worked for/ })).not.toBeInTheDocument();
		expect(worked?.querySelector("svg")).toBeNull();
		// It fills the row under the prompt, so no empty one is reserved.
		expect(document.querySelector("[data-turn-worked-gap]")).toBeNull();
		// ...and the answer's own row does not repeat the time.
		const copy = screen.getByRole("button", { name: "Copy message as markdown" });
		expect(copy.closest("[data-turn-actions]")).not.toHaveTextContent("1m");
	});

	it("keeps every run folded while the turn runs", () => {
		const turnId = "live-turn-runs";
		const at = "2026-08-11T10:01:00Z";
		const call = (id: string, sequence: number, summary: string) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0,
			activityKind: "command" as const, status: "completed" as const, summary,
			detail: { command: summary }, createdAt: at,
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 7,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Fix the build",
					streaming: false, createdAt: at,
				},
				call("early-1", 2, "ls"),
				call("early-2", 3, "cat go.mod"),
				{
					kind: "message", id: "between", turnId, sequence: 4, revision: 0,
					role: "assistant", origin: "provider", text: "Found it, building now.",
					streaming: false, createdAt: at,
				},
				call("late-1", 5, "go build ./..."),
				call("late-2", 6, "go vet ./..."),
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		// Both the current run and the earlier one are folded to their summary lines.
		const toggle = (name: RegExp) => screen.getByText(name).closest("button");
		expect(toggle(/^Listed files · Read 1 file$/)).toHaveAttribute("aria-expanded", "false");
		expect(toggle(/^Ran 2 tool calls$/)).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("Built project")).not.toBeInTheDocument();
		expect(screen.queryByText("Ran lint")).not.toBeInTheDocument();
	});

	it("replaces the thinking row with the first visible reply in a bubbles chat", () => {
		const turnId = "live-bubbles";
		const at = "2026-08-11T10:01:00Z";
		const call = (id: string, sequence: number, summary: string) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0,
			activityKind: "command" as const, status: "completed" as const, summary,
			detail: { command: summary }, createdAt: at,
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 5,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [
				{ kind: "message", id: "prompt", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Fix the build", streaming: false, createdAt: at },
				call("build", 2, "go build ./..."),
				{ kind: "message", id: "between", turnId, sequence: 3, revision: 0, role: "assistant", origin: "provider", text: "Starting two workers.", streaming: false, createdAt: at },
				call("vet", 4, "go vet ./..."),
				{ kind: "message", id: "more", turnId, sequence: 5, revision: 0, role: "assistant", origin: "provider", text: "Both are up.", streaming: false, createdAt: at },
			],
		};
		const chat = (state: ConversationSnapshot) => (
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={state} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>
		);
		const view = render(chat({ ...snapshot, latestSequence: 4, items: snapshot.items.slice(0, 4) }));
		expect(screen.getByTestId("bot-working-bubble")).toBeInTheDocument();
		view.rerender(chat(snapshot));
		expect(document.querySelector("[data-turn-live-row]")).toBeNull();
		expect(screen.getByText("Both are up.")).toBeInTheDocument();
		// No face beside a bot's bubbles.
		expect(document.querySelectorAll("[data-chat-focus-id] [data-testid=face]")).toHaveLength(0);
		expect(screen.queryByText("go build ./...")).toBeNull();
		expect(screen.queryByText("go vet ./...")).toBeNull();
		expect(screen.getByText("Starting two workers.").closest("[data-bubble-part]")).toHaveClass("chat-bubble");
		expect(screen.queryByTestId("live-working-timer")).toBeNull();
	});

	it("keeps a steered Cloud worker answer between the messages before and after the question", () => {
		const event = (sequence: number, type: string, payload: Record<string, unknown> = {}) => ({
			sessionId: chatSession.id, createdAt: chatSession.updatedAt, sequence, type, payload: { turnId: "first", ...payload },
		});
		const schema = { type: "object", properties: { walk: { type: "string" } } };
		const snapshot = toSnapshot(chatSession, [
			event(1, "chat.user_message", { text: "Write a guide." }),
			event(2, "chat.turn_started"),
			event(3, "chat.assistant_delta", { text: "One detail first." }),
			event(4, "chat.input_requested", { requestId: "q", async: true, mode: "form", message: "Which walk?", schema }),
			event(5, "chat.user_message", { turnId: "answer", clientMessageId: "input-answer:q", text: "Pond loop" }),
			event(6, "chat.input_resolved", { requestId: "q", action: "accept", content: { walk: "Pond loop" } }),
			event(7, "chat.turn_steered", { queuedTurnId: "answer", text: "Pond loop" }),
			event(8, "chat.turn_interrupted", { turnId: "answer", reason: "steered" }),
			event(9, "chat.assistant_delta", { text: "I’ll start there." }),
			event(10, "chat.turn_completed"),
		]);
		render(<ChatWorkspace snapshot={snapshot} sessionRole="worker" />);
		const log = screen.getByRole("log", { name: "Conversation" });
		expect(log).toHaveTextContent(/One detail first\..*Which walk\?.*Pond loop.*I’ll start there\./);
		expect(within(log).getByText("One detail first.")).toBeVisible();
		expect(within(log).getByText("Pond loop")).toBeVisible();
	});

	it("keeps a Cloud orchestrator question before work resumed in the same turn and after replay", () => {
		const session = { ...chatSession, kind: "orchestrator" as const };
		const event = (sequence: number, type: string, payload: Record<string, unknown> = {}) => ({
			sessionId: session.id, createdAt: session.updatedAt, sequence, type, payload: { turnId: "first", ...payload },
		});
		const schema = { type: "object", properties: { question_0: { type: "string", enum: ["Docs", "Tests"] } } };
		const asked = [
			event(1, "chat.turn_started"),
			event(2, "chat.assistant_delta", { itemId: "hello", text: "Welcome!" }),
			event(3, "chat.activity", { activity: { id: "ask", kind: "mcp_tool", status: "completed", summary: "ask_user" } }),
			event(4, "chat.input_requested", { requestId: "q", async: true, mode: "form", message: "Which area?", schema }),
		];
		const answered = [...asked, event(5, "chat.input_resolved", { requestId: "q", action: "accept", content: { question_0: "Tests" } })];
		const draw = (events: typeof asked) => (
			<LiveWorkingMarkOverride.Provider value={<span />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={toSnapshot(session, events)} sessionRole="orchestrator" orchestratorV2 onResolveInput={vi.fn()} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>
		);
		const before = (first: HTMLElement, second: HTMLElement) => expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const ongoing = render(draw([
			...asked,
			event(5, "chat.assistant_delta", { itemId: "update", text: "Checking the layout." }),
			event(6, "chat.activity", { activity: { id: "read", kind: "command", status: "completed", summary: "Read layout" } }),
		]));
		const update = screen.getByText("Checking the layout.");
		const option = screen.getByRole("radio", { name: "Tests" });
		expect(option).toBeEnabled();
		before(option, update);
		before(update, screen.getByRole("status", { name: "Thinking" }));
		expect(screen.queryByRole("alert")).toBeNull();
		ongoing.unmount();

		const view = render(draw(asked));
		expect(screen.getByRole("radio", { name: "Tests" })).toBeEnabled();
		view.rerender(draw(answered));
		before(screen.getByTestId("bot-question-answered"), screen.getByTestId("bot-working-bubble"));
		view.unmount();

		const replay = render(draw([...answered, event(6, "chat.assistant_delta", { itemId: "summary", text: "Tests started." }), event(7, "chat.turn_completed")]));
		before(screen.getByText("Welcome!"), screen.getByTestId("bot-question-answered"));
		before(screen.getByTestId("bot-question-answered"), screen.getByText("Tests started."));
		replay.unmount();

		render(draw([...asked, event(5, "chat.turn_completed")]));
		before(screen.getByText("Welcome!"), screen.getByRole("radio", { name: "Tests" }));
	});

	it("asks a bubbles chat's pending question as a card in the conversation, not above the composer", () => {
		const turnId = "asking";
		const at = "2026-08-11T10:01:00Z";
		const turn = { id: turnId, state: "running" as const, requestedAt: at, startedAt: at };
		const prompt = { kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0, role: "user" as const, origin: "human" as const, text: "Spawn a worker", streaming: false, createdAt: at };
		const question = {
			kind: "activity" as const, id: "which-repo", turnId, sequence: 2, revision: 0,
			activityKind: "user_input" as const, status: "pending" as const, summary: "Which repo?", requestId: "request-1", createdAt: at,
			detail: { inputMode: "form" as const, message: "Which repo?", schema: { type: "object" as const, properties: { question_0: { title: "Repo", type: "string", oneOf: [{ const: "storefront-api", title: "storefront-api" }, { const: "web", title: "web" }] } } } },
		};
		const draw = (bubbles: boolean) => render(
			<BubbleReplies.Provider value={bubbles}>
				<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 2, turns: [turn], items: [prompt, question] }} onResolveInput={vi.fn()} />
			</BubbleReplies.Provider>,
		);
		const { unmount } = draw(true);
		const card = screen.getByTestId("bot-question-card");
		expect(screen.getByRole("alert")).toHaveTextContent("The agent is waiting for your decision.");
		expect(card).toHaveTextContent("Which repo?");
		expect(card.closest("[data-chat-turn]")).not.toBeNull();
		expect(screen.getByRole("radio", { name: /storefront-api/ })).toBeVisible();
		unmount();

		// A chat without bubbles keeps the form above the composer.
		draw(false);
		expect(screen.queryByTestId("bot-question-card")).toBeNull();
	});

	it("announces a pending local ask_user once its own turn ends and keeps the alert through later turns", () => {
		const at = "2026-08-11T10:01:00Z";
		const asked: ConversationTurn = { id: "asked", state: "running", requestedAt: at, startedAt: at };
		const done: ConversationTurn = { ...asked, state: "completed", completedAt: at };
		const later = { ...asked, id: "later" };
		const question: ConversationActivity = {
			kind: "activity", id: "area", turnId: asked.id, sequence: 1, revision: 0, createdAt: at,
			activityKind: "user_input", status: "pending", requestId: "ao-ask-area", summary: "Which area?",
			detail: { inputMode: "form", message: "Which area?", schema: { type: "object", properties: { question_0: { type: "string", enum: ["Docs", "Tests"] } } } },
		};
		const draw = (...turns: ConversationTurn[]) => (
			<LiveWorkingMarkOverride.Provider value={<span />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 1, turns, items: [question] }} onResolveInput={vi.fn()} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>
		);
		const view = render(draw(asked));
		expect(screen.getByRole("radio", { name: "Tests" })).toBeEnabled();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("status", { name: "Thinking" })).toBeVisible();

		view.rerender(draw(done));
		const alert = screen.getByRole("alert");
		expect(alert).toHaveTextContent("Which area?");
		view.rerender(draw(done, later));
		expect(screen.getByRole("alert")).toBe(alert);
		view.rerender(draw(done, { ...later, state: "completed", completedAt: at }));
		expect(screen.getByRole("alert")).toBe(alert);
	});

	it.each([["bubbles", true], ["plain", false]])("keeps an ask_user question answerable after the turn that asked it ended (%s)", (_name, bubbles) => {
		const at = "2026-08-11T10:01:00Z";
		const show = (requestId: string) => render(
			<BubbleReplies.Provider value={bubbles}>
				<ChatWorkspace
					snapshot={{
						...chatFixtureEmpty, latestSequence: 3,
						turns: [{ id: "asked", state: "completed", requestedAt: at, startedAt: at, completedAt: at }],
						items: [
							{ kind: "message", id: "prompt", turnId: "asked", sequence: 1, revision: 0, role: "user", origin: "human", text: "Spawn a worker", streaming: false, createdAt: at },
							{
								kind: "activity", id: "which-repo", turnId: "asked", sequence: 2, revision: 0, activityKind: "user_input", status: "pending", summary: "Which repo?", requestId, createdAt: at,
								detail: { inputMode: "form", message: "Which repo?", schema: { type: "object", properties: { question_0: { title: "Repo", type: "string", oneOf: [{ const: "api", title: "api" }, { const: "web", title: "web" }] } } } },
							},
							{ kind: "message", id: "reply", turnId: "asked", sequence: 3, revision: 0, role: "assistant", origin: "daemon", text: "I will wait for your answer.", streaming: false, createdAt: at },
						],
					}}
					onResolveInput={vi.fn()}
				/>
			</BubbleReplies.Provider>,
		);
		const { unmount } = show("ao-ask-1");
		expect(screen.getByRole("radio", { name: /web/ })).toBeVisible();
		unmount();
		show("request-1");
		expect(screen.queryByRole("radio", { name: /web/ })).toBeNull();
	});

	it.each([["bubbles", true], ["plain", false]])("keeps a review offer in the conversation after the turn that asked it ended (%s)", (_name, bubbles) => {
		const at = "2026-08-11T10:01:00Z";
		const pr = { sessionId: "ao-7", url: "https://github.com/acme/app/pull/7", number: 7, title: "Add a date filter", draft: false, additions: 1, deletions: 0 };
		render(
			<QueryClientProvider client={new QueryClient()}>
				<BubbleReplies.Provider value={bubbles}>
					<ChatWorkspace
						snapshot={{
							...chatFixtureEmpty, latestSequence: 3,
							turns: [{ id: "asked", state: "completed", requestedAt: at, startedAt: at, completedAt: at }],
							items: [
								{ kind: "message", id: "prompt", turnId: "asked", sequence: 1, revision: 0, role: "user", origin: "human", text: "Add a date filter", streaming: false, createdAt: at },
								{
									kind: "activity", id: "offer", turnId: "asked", sequence: 2, revision: 0, activityKind: "user_input", status: "pending", summary: "Want it reviewed?", requestId: "ao-ask-1", createdAt: at,
									detail: { inputMode: "form", message: "Want it reviewed?", schema: { type: "object", properties: {}, _meta: { "ao/review": { projectId: "app", remember: false, harness: "codex", prs: [pr] } } } },
								},
								{ kind: "message", id: "reply", turnId: "asked", sequence: 3, revision: 0, role: "assistant", origin: "daemon", text: "The PR is ready.", streaming: false, createdAt: at },
							],
						}}
						onResolveInput={vi.fn()}
					/>
				</BubbleReplies.Provider>
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("review-question-card")).toBeVisible();
	});

	it("cancels a bubbles chat's open question by its request id when the reader types a message instead", async () => {
		const turnId = "asking";
		const at = "2026-08-11T10:01:00Z";
		const turn = { id: turnId, state: "running" as const, requestedAt: at, startedAt: at };
		const question = {
			kind: "activity" as const, id: "which-repo", turnId, sequence: 1, revision: 0,
			activityKind: "user_input" as const, status: "pending" as const, summary: "Which repo?", requestId: "request-1", createdAt: at,
			detail: { inputMode: "form" as const, message: "Which repo?", schema: { type: "object" as const, properties: { question_0: { title: "Repo", type: "string", oneOf: [{ const: "api", title: "api" }, { const: "web", title: "web" }] } } } },
		};
		const onResolveInput = vi.fn().mockResolvedValue(undefined);
		const onSteer = vi.fn().mockResolvedValue({ status: "accepted" });
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 1, turns: [turn], items: [question] }} onSend={vi.fn()} onSteer={onSteer} onResolveInput={onResolveInput} />
			</BubbleReplies.Provider>,
		);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Neither, use the docs repo");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		// The daemon knows the question by its request id; the activity's own id is refused.
		expect(onResolveInput).toHaveBeenCalledWith("request-1", "cancel");
		expect(onResolveInput).not.toHaveBeenCalledWith("which-repo", expect.anything());
	});

	function openQuestionChat({ after, ...props }: Partial<ComponentProps<typeof ChatWorkspace>> & { after?: ConversationItem[] }) {
		const turnId = "asking";
		const at = "2026-08-11T10:01:00Z";
		const question = {
			kind: "activity" as const, id: "which-repo", turnId, sequence: 1, revision: 0,
			activityKind: "user_input" as const, status: "pending" as const, summary: "Which repo?", requestId: "request-1", createdAt: at,
			detail: { inputMode: "form" as const, message: "Which repo?", schema: { type: "object" as const, properties: { question_0: { title: "Repo", type: "string", oneOf: [{ const: "api", title: "api" }, { const: "web", title: "web" }] } } } },
		};
		const onResolveInput = vi.fn().mockResolvedValue(undefined);
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace
					snapshot={{ ...chatFixtureEmpty, latestSequence: 2, turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }], items: [question, ...(after ?? [])] }}
					onSend={vi.fn()}
					{...props}
					onResolveInput={onResolveInput}
				/>
			</BubbleReplies.Provider>,
		);
		return onResolveInput;
	}

	it("starts the next message apart from a failed bot turn's error, not joined to the person's message above it", () => {
		const at = "2026-08-11T10:01:00Z";
		const message = (id: string, turnId: string, sequence: number, text: string) => ({ kind: "message" as const, id, turnId, sequence, revision: 0, role: "user" as const, origin: "human" as const, text, streaming: false, createdAt: at });
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace
					snapshot={{
						...chatFixtureEmpty,
						latestSequence: 2,
						turns: [
							{ id: "failed", state: "failed", errorMessage: "The model refused the request.", requestedAt: at, startedAt: at, completedAt: at },
							{ id: "next", state: "running", requestedAt: at, startedAt: at },
						],
						items: [message("m1", "failed", 1, "First ask"), message("m2", "next", 2, "Second ask")],
					}}
					onSend={vi.fn()}
				/>
			</BubbleReplies.Provider>,
		);
		const row = screen.getByText("Second ask").closest("[data-chat-turn]");
		expect(row).toHaveStyle({ paddingTop: "12px" });
	});

	it("does not stop a bubbles chat's turn on Escape: it has no Stop", () => {
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter((item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"));
		render(<BubbleReplies.Provider value><ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} /></BubbleReplies.Provider>);
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Escape" });
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it("ends a question an agent can't be steered past, then steers the message once more", async () => {
		const onSteer = vi.fn()
			.mockResolvedValueOnce({ status: "not-accepted", reason: "The running turn cannot take guidance.", code: "CHAT_TURN_NOT_STEERABLE" })
			.mockResolvedValue({ status: "accepted" });
		const onResolveInput = openQuestionChat({ onSteer });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Neither");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(2));
		expect(onResolveInput).toHaveBeenCalledWith("request-1", "cancel");
		const firstId = onSteer.mock.calls[0]![2];
		expect(onSteer.mock.calls[1]![2]).toBe(`${firstId}:after-question`);
	});

	it("keeps a bubbles chat's open question when the message sent instead is refused", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "The agent is busy." });
		const onResolveInput = openQuestionChat({ onSteer });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Neither");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		expect(onResolveInput).not.toHaveBeenCalled();
	});

	it.each(["automation", "human"] as const)("still takes answers on a bubbles chat's pending question after a later %s message", (origin) => {
		const later = { kind: "message" as const, id: "later", sequence: 2, revision: 0, role: "user" as const, origin, text: "Daily digest", streaming: false, createdAt: "2026-08-11T10:02:00Z" };
		openQuestionChat({ after: [later] });
		expect(within(screen.getByTestId("bot-question-card")).getByRole("radio", { name: /api/ })).toBeEnabled();
	});

	it("keeps a local steer with an image in the composer when the turn ended first", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "The turn ended.", code: "CHAT_NO_ACTIVE_TURN" });
		const onSend = vi.fn();
		openQuestionChat({ onSteer, onSend, onStageAttachments: vi.fn().mockResolvedValue([".ao/attachments/shot.png"]), nativeImages: true, snapshot: { ...chatFixtureEmpty, sessionId: "local-steer-image", latestSequence: 2, turns: [{ id: "asking", state: "running", requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }], items: [] } });
		const field = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(field, "Use this");
		fireEvent.paste(field, { clipboardData: { files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })], items: [], getData: () => "", setData: () => undefined } });
		await screen.findByRole("button", { name: /remove.*shot\.png/i });
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		expect(await screen.findByText("The turn ended.")).toBeInTheDocument();
		expect(onSteer).toHaveBeenCalledTimes(1);
		expect(onSend).not.toHaveBeenCalled();
		expect(field).toHaveTextContent("Use this");
		expect(screen.getByRole("button", { name: /remove.*shot\.png/i })).toBeInTheDocument();
	});

	it.each([[true, 0], [false, 1]])("draws a steer from the composer itself unless the snapshot already holds it (Cloud: %s)", async (cloud, shown) => {
		let accept: (outcome: { status: "accepted" }) => void = () => undefined;
		const onSteer = vi.fn(() => new Promise<{ status: "accepted" }>((resolve) => { accept = resolve; }));
		openQuestionChat({ onSteer, ...(cloud ? { steeringQueuedTurnIds: new Set<string>() } : {}) });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }),
			"Use this\n\nAttached files (read these files in the workspace):\n- ao-cloud-attachment:file-1/shot.png");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		expect([...document.querySelectorAll("[data-chat-focus-bubble]")].filter((bubble) => bubble.textContent?.includes("Use this"))).toHaveLength(shown);
		await act(async () => { accept({ status: "accepted" }); });
	});

	it("keeps a sent message's draft until its own event proves it arrived, not the row shown from the keypress", async () => {
		const onSend = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
		const chat = (items: ConversationSnapshot["items"], turnId?: string) => <ChatWorkspace onSend={onSend} sentMessageIds={new Set()} snapshot={{
			...chatFixtureEmpty, items, turns: turnId ? [{ id: turnId, state: "running", requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }] : [],
		}} />;
		const view = render(chat([]));
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Go on");
		await userEvent.keyboard("{Enter}");
		const strip = await screen.findByTestId("unsent-message-strip");
		const clientMessageId = onSend.mock.calls[0]![2] as string;
		const row = (turnId: string) => ({ kind: "message" as const, id: "m", turnId, role: "user" as const, origin: "human" as const, text: "Go on", clientMessageId, revision: 1, sequence: 1, streaming: false, createdAt: "2026-08-11T10:01:00Z" });
		view.rerender(chat([row(`local:${clientMessageId}`)], `local:${clientMessageId}`));
		await act(async () => {});
		expect(strip).toHaveTextContent("Go on");
		view.rerender(chat([row("turn-2")], "turn-2"));
		await waitFor(() => expect(strip).not.toBeInTheDocument());
	});

	it("steers a message a Cloud steer with files queued", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "accepted", queuedTurnId: "queued-7" });
		const onPromoteQueuedTurn = vi.fn().mockResolvedValue(undefined);
		openQuestionChat({ onSteer, onPromoteQueuedTurn });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Use this");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onPromoteQueuedTurn).toHaveBeenCalledExactlyOnceWith("queued-7"));
	});

	it("hands a late steer's refused fallback send back to the composer with its reason", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "The turn ended.", code: "CHAT_NO_ACTIVE_TURN" });
		const onSend = vi.fn().mockRejectedValue(Object.assign(new Error("The session is gone."), { code: "SESSION_NOT_FOUND" }));
		openQuestionChat({ onSteer, onSend });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Neither");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(await screen.findByText("The session is gone.")).toBeInTheDocument();
	});

	it("steers a reply with its excerpt, and sends the excerpt with it when the turn ended first", async () => {
		const snapshot = { ...chatFixtureEmpty, sessionId: "steer-reply-fallback", supportsSteerExcerpts: true, latestSequence: 1, turns: [{ id: "t", state: "running" as const, requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }], items: [] };
		writeChatExcerptReferences(snapshot.sessionId, [{ id: "bot-reply:assistant:1", conversationId: snapshot.conversationId, messageId: "source", revision: 1, role: "assistant", text: "use the cache" }]);
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "The turn ended.", code: "CHAT_NO_ACTIVE_TURN" });
		const onSend = vi.fn().mockResolvedValue(undefined);
		render(<ChatWorkspace snapshot={snapshot} onSend={onSend} onSteer={onSteer} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "not that one");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSteer.mock.calls[0]?.[5]).toEqual([expect.objectContaining({ id: "bot-reply:assistant:1", text: "use the cache" })]);
		expect(onSend.mock.calls[0]?.[3]).toEqual(onSteer.mock.calls[0]?.[5]);
	});

	it("sends a Cloud steer refused TURN_FINISHED as a message", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" });
		const onSend = vi.fn().mockResolvedValue(undefined);
		openQuestionChat({ onSteer, onSend });
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Neither");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toBe("Neither");
	});

	it("resends a fallback send that got no answer when Retry finds the turn gone, never clearing it unsent", async () => {
		const snapshot = { ...chatFixtureEmpty, latestSequence: 1, turns: [{ id: "t", state: "running" as const, requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }], items: [] };
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" });
		const onSend = vi.fn().mockRejectedValueOnce(new Error("network down")).mockResolvedValue(undefined);
		const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} onSteer={onSteer} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Keep this");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [] }} onSend={onSend} onSteer={undefined} />);
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[0]).toBe("Keep this");
		expect(onSend.mock.calls[1]?.[2]).toBe(onSend.mock.calls[0]?.[2]);
		expect(onSteer).toHaveBeenCalledTimes(1);
	});

	it("keeps a quoted steer's id through a refused fallback send when Retry finds the turn gone", async () => {
		const snapshot = { ...chatFixtureEmpty, sessionId: "steer-reply-recover", supportsSteerExcerpts: true, latestSequence: 1, turns: [{ id: "t", state: "running" as const, requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }], items: [] };
		writeChatExcerptReferences(snapshot.sessionId, [{ id: "bot-reply:assistant:1", conversationId: snapshot.conversationId, messageId: "source", revision: 1, role: "assistant", text: "use the cache" }]);
		const onSteer = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
		const onSend = vi.fn().mockRejectedValueOnce(Object.assign(new Error("Invalid."), { code: "validation_error" })).mockResolvedValue(undefined);
		const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} onSteer={onSteer} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "not that one");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [] }} onSend={onSend} onSteer={undefined} />);
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		const id = onSteer.mock.calls[0]?.[2];
		expect(onSend.mock.calls.map((call) => call[2])).toEqual([id, id]);
		expect(onSend.mock.calls[1]?.[3]).toEqual([expect.objectContaining({ id: "bot-reply:assistant:1" })]);
	});

	it("keeps a steered /btw in the composer when its turn has ended, rather than opening a side chat", async () => {
		const onSteer = vi.fn().mockResolvedValue({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" });
		const onSend = vi.fn().mockResolvedValue(undefined);
		openQuestionChat({ onSteer, onSend });
		const field = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(field, "/btw is this safe");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(field).toHaveTextContent("/btw is this safe"));
		expect(onSend).not.toHaveBeenCalled();
	});

	it("sends a steer's fallback exactly as typed, without artifact comments added after the steer went out", async () => {
		const snapshot = { ...chatFixtureEmpty, latestSequence: 1, turns: [{ id: "t", state: "running" as const, requestedAt: "2026-08-11T10:01:00Z", startedAt: "2026-08-11T10:01:00Z" }], items: [] };
		const key = artifactCommentsKey(snapshot.sessionId, "notes.md");
		let refuse: (value: ChatSteerOutcome) => void = () => {};
		const onSteer = vi.fn(() => new Promise<ChatSteerOutcome>((resolve) => { refuse = resolve; }));
		const onSend = vi.fn().mockResolvedValue(undefined);
		try {
			render(<ChatWorkspace snapshot={snapshot} onSend={onSend} onSteer={onSteer} />);
			await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Keep this");
			await userEvent.keyboard("{Control>}{Enter}{/Control}");
			await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
			act(() => {
				useArtifactCommentsStore.getState().add(key, { sessionId: snapshot.sessionId, path: "notes.md", name: "notes.md" }, { place: { kind: "file" }, feedback: "Shorter." });
			});
			await act(async () => refuse({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" }));
			await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
			expect(onSend.mock.calls[0]?.[0]).toBe("Keep this");
			expect(useArtifactCommentsStore.getState().pending[key]?.comments.map((comment) => comment.feedback)).toEqual(["Shorter."]);
		} finally {
			useArtifactCommentsStore.setState({ pending: {}, sending: [] });
		}
	});

	it("retries a fallback send as a message even when another turn has started", async () => {
		const at = "2026-08-11T10:01:00Z";
		const snapshot = { ...chatFixtureEmpty, latestSequence: 1, turns: [{ id: "t", state: "running" as const, requestedAt: at, startedAt: at }], items: [] };
		const onSteer = vi.fn().mockResolvedValueOnce({ status: "not-accepted", reason: "chat.draft.steerTurnEnded", code: "TURN_FINISHED" }).mockResolvedValue({ status: "accepted" });
		const onSend = vi.fn().mockRejectedValueOnce(new Error("network down")).mockResolvedValue(undefined);
		const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} onSteer={onSteer} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Keep this");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [{ id: "t2", state: "running" as const, requestedAt: at, startedAt: at }] }} onSend={onSend} onSteer={onSteer} />);
		await userEvent.click(await screen.findByRole("button", { name: "Retry message safely" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[0]).toBe("Keep this");
		expect(onSend.mock.calls[1]?.[2]).toBe(onSend.mock.calls[0]?.[2]);
		expect(onSteer).toHaveBeenCalledTimes(1);
	});

	it("keeps a question's answers so far when the chat switches between bubbles and the full chat", () => {
		const turnId = "asking";
		const at = "2026-08-11T10:01:00Z";
		const turn = { id: turnId, state: "running" as const, requestedAt: at, startedAt: at };
		const repo = { type: "string", oneOf: [{ const: "api", title: "storefront-api" }, { const: "web", title: "web" }] };
		const question = {
			kind: "activity" as const, id: "which-repos", turnId, sequence: 1, revision: 0,
			activityKind: "user_input" as const, status: "pending" as const, summary: "Two questions", requestId: "request-1", createdAt: at,
			detail: { inputMode: "form" as const, message: "Two questions", schema: { type: "object" as const, properties: { question_0: { ...repo, description: "First repo?" }, question_1: { ...repo, description: "Then?" } } } },
		};
		const draw = (bubbles: boolean) => (
			<BubbleReplies.Provider value={bubbles}>
				<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 1, turns: [turn], items: [question] }} onResolveInput={vi.fn()} />
			</BubbleReplies.Provider>
		);
		const view = render(draw(true));
		fireEvent.click(within(screen.getByTestId("bot-question-card")).getByRole("radio", { name: /storefront-api/ }));
		view.rerender(draw(false));
		expect(screen.queryByTestId("bot-question-card")).toBeNull();
		// The dock opens on the second question, the first already answered.
		expect(screen.getByText("Then?")).toBeInTheDocument();
		expect(screen.queryByText("First repo?")).toBeNull();
		view.rerender(draw(true));
		expect(screen.getByText("Then?")).toBeInTheDocument();
		// The first answer is kept: Back opens that question with its pick.
		fireEvent.click(within(screen.getByTestId("bot-question-card")).getByRole("button", { name: "Back" }));
		expect(within(screen.getByTestId("bot-question-card")).getByRole("radio", { name: /storefront-api/ })).toHaveAttribute("aria-checked", "true");
	});

	it("keeps a settled bubbles turn's mid-turn replies, with no face and Copy beside each bubble", () => {
		const turnId = "settled-bubbles";
		const at = "2026-08-11T10:01:00Z";
		const call = (id: string, sequence: number, summary: string) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0,
			activityKind: "command" as const, status: "completed" as const, summary,
			detail: { command: summary }, createdAt: at,
		});
		const say = (id: string, sequence: number, text: string) => ({
			kind: "message" as const, id, turnId, sequence, revision: 0, role: "assistant" as const, origin: "provider" as const, text, streaming: false, createdAt: at,
		});
		const turn = { id: turnId, state: "completed" as const, requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:09Z" };
		const prompt = { kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0, role: "user" as const, origin: "human" as const, text: "Fix the build", streaming: false, createdAt: at };
		const draw = (items: ConversationSnapshot["items"]) => render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 5, turns: [turn], items }} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		const { unmount } = draw([prompt, call("build", 2, "go build ./..."), say("between", 3, "Starting two workers."), call("vet", 4, "go vet ./..."), say("more", 5, "Both are up.")]);
		expect(screen.getByText("Starting two workers.")).toBeVisible();
		expect(screen.getByText("Both are up.")).toBeVisible();
		expect(screen.queryByText(/Worked for/)).toBeNull();
		expect(document.querySelectorAll("[data-chat-focus-id] [data-testid=face]")).toHaveLength(0);
		// Each bubble is a message of its own: Copy sits beside every one, not on a row under the last.
		const copies = document.querySelectorAll("[data-bubble-copy]");
		expect(copies).toHaveLength(2);
		expect(copies[0].previousElementSibling).toHaveTextContent("Starting two workers.");
		expect(copies[1].previousElementSibling).toHaveTextContent("Both are up.");
		// Its time comes with it, as it does on the row under an answer that is not a bubble.
		for (const copy of copies) expect(copy.querySelector('[aria-label^="Sent "]')).not.toBeNull();
		expect(document.querySelector("[data-turn-actions]")).toBeNull();
		unmount();

		// A turn that closed with no reply has none either: a bubbles chat never shows its steps.
		draw([prompt, call("build", 2, "go build ./...")]);
		expect(screen.queryByText(/Worked for/)).toBeNull();
		expect(document.querySelector("[data-turn-worked]")).toBeNull();
	});

	it("folds a failed call, a carded artifact and a claim with no turn under Worked for, and keeps an artifact with no card in view", () => {
		const turnId = "settled-turn-failure";
		const at = "2026-08-11T10:01:00Z";
		const call = (id: string, sequence: number, activity: Pick<ConversationActivity, "activityKind" | "status" | "summary" | "detail">) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0, createdAt: at, ...activity,
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 8,
			turns: [{ id: turnId, state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:30Z", artifacts: [{ path: "report.html", status: "added" }] }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Look it up",
					streaming: false, createdAt: at,
				},
				call("first", 2, { activityKind: "command", status: "completed", summary: "go build ./...", detail: { command: "go build ./..." } }),
				{
					kind: "message", id: "note", turnId, sequence: 3, revision: 0,
					role: "assistant", origin: "provider", text: "Now the tracker.",
					streaming: false, createdAt: at,
				},
				call("lookup", 4, { activityKind: "mcp_tool", status: "failed", summary: "search_issues", detail: { server: "github", toolName: "search_issues", error: "rate limited" } }),
				call("artifact", 5, { activityKind: "system", status: "completed", summary: "report.html", detail: { event: "artifact", artifact: { path: "report.html", name: "report.html", url: "/api/v1/sessions/ao-demo/artifact-files/report.html" } } }),
				{ ...call("claim", 6, { activityKind: "ao_action", status: "completed", summary: "Claimed a pull request", detail: { action: "pull_request.claimed", operationId: "claim-1" } }), turnId: undefined },
				call("old-artifact", 7, { activityKind: "system", status: "completed", summary: "notes.html", detail: { event: "artifact", artifact: { path: "notes.html", name: "notes.html", url: "/api/v1/sessions/ao-demo/artifact-files/notes.html" } } }),
				{
					kind: "message", id: "reply", turnId, sequence: 8, revision: 0,
					role: "assistant", origin: "provider", text: "The tracker was unavailable.",
					streaming: false, createdAt: at,
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const worked = screen.getByRole("button", { name: /Worked for/ });
		expect(worked).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText("Search issues")).not.toBeInTheDocument();
		expect(screen.getAllByTestId("reported-artifact-row").map((row) => row.textContent)).toEqual([expect.stringContaining("Notes")]);
		expect(screen.queryByText("Claimed a pull request")).not.toBeInTheDocument();

		fireEvent.click(worked);
		expect(screen.getByText("Search issues")).toBeInTheDocument();
		expect(screen.getAllByTestId("reported-artifact-row")).toHaveLength(2);
		expect(screen.getByText("Claimed a pull request")).toBeInTheDocument();
	});

	it.each([
		["a Codex question asked without waiting", "codex-async-1", { inputAsync: true }],
		["an ask_user question stored with no turn", "ao-ask-1", {}],
	])("keeps %s where it was asked in the running turn, above the work after it", (_name, requestId, extra) => {
		const turnId = "live-turn-question";
		const at = (second: number) => `2026-08-11T10:01:${String(second).padStart(2, "0")}Z`;
		const activity = (id: string, sequence: number, fields: Pick<ConversationActivity, "activityKind" | "status" | "summary" | "detail">) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0, createdAt: at(sequence), ...fields,
		});
		const say = (id: string, sequence: number, text: string) => ({
			kind: "message" as const, id, turnId, sequence, revision: 0, role: "assistant" as const, origin: "provider" as const, text, streaming: false, createdAt: at(sequence),
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 6,
			turns: [{ id: turnId, state: "running", requestedAt: at(0), startedAt: at(0) }],
			items: [
				{ kind: "message", id: "prompt", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Profile the Android build", streaming: false, createdAt: at(1) },
				say("before", 2, "I need the phone connected."),
				{
					...activity("question", 3, {
						activityKind: "user_input", status: "resolved", summary: "Is the Pixel connected?",
						detail: { ...extra, inputMode: "form", message: "Is the Pixel connected?", schema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } } },
					}),
					turnId: undefined, requestId, inputResponse: { action: "accept" as const, content: { answer: "Pixel selected and unlocked" } },
				},
				say("after", 4, "The Pixel is connected, recording a trace."),
				say("later", 5, "Both traces are in."),
				activity("trace", 6, { activityKind: "command", status: "completed", summary: "adb shell perfetto", detail: { command: "adb shell perfetto" } }),
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const before = (first: Element, second: Element) => expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const question = screen.getByText("Pixel selected and unlocked");
		before(screen.getByText("I need the phone connected."), question);
		before(question, screen.getByText("The Pixel is connected, recording a trace."));
		before(question, screen.getByText("Both traces are in."));
		before(screen.getByText("Both traces are in."), screen.getByTestId("live-working-label"));
	});

	it("keeps a question asked mid-turn above that turn's reply once it settles, past a follow-up queued before it, and one asked after the turn below it", () => {
		const at = (second: number) => `2026-08-11T10:01:${String(second).padStart(2, "0")}Z`;
		const question = (id: string, sequence: number, created: number, answer: string): ConversationActivity => ({
			kind: "activity" as const, id, sequence, revision: 0, createdAt: at(created),
			activityKind: "user_input" as const, status: "resolved" as const, summary: id, requestId: `codex-${id}`,
			detail: { inputAsync: true, inputMode: "form", message: id, schema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } } },
			inputResponse: { action: "accept" as const, content: { answer } },
		});
		const message = (id: string, turnId: string, sequence: number, role: "user" | "assistant", text: string) => ({
			kind: "message" as const, id, turnId, sequence, revision: 0, role, origin: role === "user" ? "human" as const : "provider" as const, text, streaming: false, createdAt: at(sequence),
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 7,
			turns: [
				{ id: "asked", state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(20) },
				{ id: "follow-up", state: "queued", requestedAt: at(3) },
			],
			items: [
				message("prompt", "asked", 1, "user", "Profile the Android build"),
				message("before", "asked", 2, "assistant", "I need the phone connected."),
				message("queued", "follow-up", 3, "user", "Then do iOS"),
				question("Is the Pixel connected?", 4, 4, "Pixel selected and unlocked"),
				message("after", "asked", 5, "assistant", "Recording a trace."),
				message("reply", "asked", 6, "assistant", "The long frame starts when a code block is measured."),
				question("Anything else to profile?", 7, 30, "Not today"),
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const before = (first: Element, second: Element) => expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const reply = screen.getByText("The long frame starts when a code block is measured.");
		before(screen.getByRole("button", { name: /Worked for/ }), screen.getByText("Pixel selected and unlocked"));
		before(screen.getByText("Pixel selected and unlocked"), reply);
		before(reply, screen.getByText("Not today"));
	});

	it("keeps a mid-turn question in its turn when the turn's prompt is on an older page", () => {
		const at = (second: number) => `2026-08-11T10:01:${String(second).padStart(2, "0")}Z`;
		const say = (id: string, sequence: number, text: string): ConversationMessage => ({
			kind: "message", id, turnId: "asked", sequence, revision: 0, role: "assistant", origin: "provider", text, streaming: false, createdAt: at(sequence),
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			hasMoreBefore: true,
			oldestSequence: 4,
			latestSequence: 6,
			turns: [{ id: "asked", state: "completed", requestedAt: at(0), startedAt: at(0), completedAt: at(20) }],
			items: [
				{
					kind: "activity", id: "question", sequence: 4, revision: 0, createdAt: at(4),
					activityKind: "user_input", status: "resolved", summary: "Is the Pixel connected?", requestId: "codex-paged",
					detail: { inputAsync: true, inputMode: "form", message: "Is the Pixel connected?", schema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } } },
					inputResponse: { action: "accept", content: { answer: "Pixel selected and unlocked" } },
				},
				say("after", 5, "Recording a trace."),
				say("reply", 6, "The long frame starts when a code block is measured."),
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const log = within(screen.getByRole("log", { name: "Conversation" }));
		const answer = log.getByText("Pixel selected and unlocked");
		const reply = log.getAllByText("The long frame starts when a code block is measured.").find((node) => node.hasAttribute("data-excerpt-kind"));
		if (!reply) throw new Error("missing rendered reply");
		expect(log.getByRole("button", { name: /Worked for/ }).compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(answer.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keeps a question asked after the turn's reply below that reply when the turn settles", () => {
		const at = (second: number) => `2026-08-11T10:01:${String(second).padStart(2, "0")}Z`;
		const snapshot = (state: "running" | "completed"): ConversationSnapshot => ({
			...chatFixtureEmpty,
			...(state === "running" ? { controller: { state: "busy" as const } } : {}),
			latestSequence: 3,
			turns: [{ id: "asked", state, requestedAt: at(0), startedAt: at(0), ...(state === "completed" ? { completedAt: at(20) } : {}) }],
			items: [
				{ kind: "message", id: "prompt", turnId: "asked", sequence: 1, revision: 0, role: "user", origin: "human", text: "Profile the Android build", streaming: false, createdAt: at(1) },
				{ kind: "message", id: "reply", turnId: "asked", sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "The trace is ready.", streaming: false, createdAt: at(2) },
				{
					kind: "activity", id: "question", sequence: 3, revision: 0, createdAt: at(3),
					activityKind: "user_input", status: "resolved", summary: "Profile iOS too?", requestId: "codex-last",
					detail: { inputAsync: true, inputMode: "form", message: "Profile iOS too?", schema: { type: "object", properties: { answer: { type: "string", title: "Answer" } } } },
					inputResponse: { action: "accept", content: { answer: "Yes, iOS next" } },
				},
			],
		});

		const { rerender } = render(<ChatWorkspace snapshot={snapshot("running")} />);
		const below = () => {
			const log = within(screen.getByRole("log", { name: "Conversation" }));
			const reply = log.getAllByText("The trace is ready.").find((node) => node.hasAttribute("data-excerpt-kind"));
			if (!reply) throw new Error("missing rendered reply");
			expect(reply.compareDocumentPosition(log.getByText("Yes, iOS next")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		};
		below();
		rerender(<ChatWorkspace snapshot={snapshot("completed")} />);
		below();
	});

	it("keeps a failed call in view when the settled turn gave no reply", () => {
		const turnId = "settled-turn-no-reply";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			latestSequence: 2,
			turns: [{ id: turnId, state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:30Z" }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Look it up",
					streaming: false, createdAt: at,
				},
				{
					kind: "activity", id: "lookup", turnId, sequence: 2, revision: 0, createdAt: at,
					activityKind: "mcp_tool", status: "failed", summary: "search_issues",
					detail: { server: "github", toolName: "search_issues", error: "rate limited" },
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByText("Search issues")).toBeInTheDocument();
	});

	it.each(["completed", "running"] as const)("shows no failed call in a bubbles chat (%s turn)", (state) => {
		const turnId = "bubbles-failure";
		const at = "2026-08-11T10:01:00Z";
		const call = (id: string, sequence: number, activity: Pick<ConversationActivity, "activityKind" | "status" | "summary" | "detail">) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0, createdAt: at, ...activity,
		});
		const say = (id: string, sequence: number, text: string) => ({
			kind: "message" as const, id, turnId, sequence, revision: 0, role: "assistant" as const, origin: "provider" as const, text, streaming: false, createdAt: at,
		});
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			...(state === "running" ? { controller: { state: "busy" as const } } : {}),
			latestSequence: 6,
			turns: [{ id: turnId, state, requestedAt: at, startedAt: at, ...(state === "completed" ? { completedAt: "2026-08-11T10:01:30Z" } : {}) }],
			items: [
				{ kind: "message", id: "prompt", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Look it up", streaming: false, createdAt: at },
				call("build", 2, { activityKind: "command", status: "failed", summary: "go build ./...", detail: { command: "go build ./...", exitCode: 1, output: "undefined: Foo" } }),
				say("note", 3, "Now the tracker."),
				call("lookup", 4, { activityKind: "mcp_tool", status: "failed", summary: "search_issues", detail: { server: "github", toolName: "search_issues", error: "rate limited" } }),
				say("reply", 5, "The tracker was unavailable."),
			],
		};
		render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		expect(screen.getByText("Now the tracker.")).toBeVisible();
		expect(screen.getByText("The tracker was unavailable.")).toBeVisible();
		expect(screen.queryByText("Search issues")).toBeNull();
		expect(screen.queryByText(/go build/)).toBeNull();
		expect(screen.queryByText(/rate limited|undefined: Foo/)).toBeNull();
		expect(screen.queryByText(/Worked for/)).toBeNull();
	});

	it("names the running step once, on the live row under the steps, with the plan under it", async () => {
		const user = userEvent.setup();
		const turnId = "live-turn-plan";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 3,
			turns: [{
				id: turnId, state: "running", requestedAt: at, startedAt: at,
				plan: { steps: [
					{ text: "Build the project", status: "in_progress" },
					{ text: "Run the tests", status: "pending" },
				] },
			}],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Fix the build",
					streaming: false, createdAt: at,
				},
				{
					kind: "activity", id: "status", turnId, sequence: 2, revision: 0,
					activityKind: "command", status: "completed", summary: "git status",
					detail: { command: "git status" }, createdAt: at,
				},
				{
					kind: "activity", id: "build", turnId, sequence: 3, revision: 0,
					activityKind: "command", status: "running", summary: "go build ./...",
					detail: { command: "go build ./..." }, createdAt: at,
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const done = screen.getByRole("button", { name: /^Checked git status/ });
		const live = screen.getByTestId("live-working-row");
		const plan = screen.getByRole("region", { name: "Agent plan" });
		// The running step is on the live row only, not also as a row of its own.
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Building project$/);
		// A dot sits between the step and the turn's timer.
		expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Building project·\d/);
		expect(screen.getAllByText("Building project")).toHaveLength(1);
		expect(done.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(live.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// The live row opens onto the step's command, as its own row would.
		expect(live).toHaveAttribute("aria-expanded", "false");
		await user.click(live);
		expect(live).toHaveAttribute("aria-expanded", "true");
		expect(await screen.findByText("go build ./...")).toBeInTheDocument();
	});

	it("shows a bot the plan step it is on instead of the plan", () => {
		const turnId = "live-bubbles-plan";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 1,
			turns: [{
				id: turnId, state: "running", requestedAt: at, startedAt: at,
				plan: { steps: [
					{ text: "Build the project", status: "completed" },
					{ text: "Run the tests", status: "in_progress" },
				] },
			}],
			items: [
				{ kind: "message", id: "prompt", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Fix the build", streaming: false, createdAt: at },
			],
		};
		const view = render(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={snapshot} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		expect(screen.queryByRole("region", { name: "Agent plan" })).toBeNull();
		expect(screen.getByTestId("bot-working-bubble")).toHaveTextContent("Run the tests");
		const writing: ConversationSnapshot = {
			...snapshot,
			latestSequence: 2,
			items: [...snapshot.items, { kind: "message", id: "reply", turnId, sequence: 2, revision: 0, role: "assistant", origin: "provider", text: "Tests are running.", streaming: true, createdAt: at }],
		};
		view.rerender(
			<LiveWorkingMarkOverride.Provider value={<i data-testid="face" />}>
				<BubbleReplies.Provider value>
					<ChatWorkspace snapshot={writing} />
				</BubbleReplies.Provider>
			</LiveWorkingMarkOverride.Provider>,
		);
		expect(screen.getByTestId("bot-working-bubble")).toHaveTextContent("Run the tests");
	});

	it("says Thinking beside the loader between steps, but not while it waits on the reader or writes its reply", () => {
		const turnId = "live-turn-thinking";
		const at = "2026-08-11T10:01:00Z";
		const prompt = {
			kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0,
			role: "user" as const, origin: "human" as const, text: "Fix the build",
			streaming: false, createdAt: at,
		};
		const read = {
			kind: "activity" as const, id: "read", turnId, sequence: 2, revision: 0,
			activityKind: "command" as const, status: "completed" as const, summary: "sed -n '1,40p' README.md",
			detail: { command: "sed -n '1,40p' README.md" }, createdAt: at,
		};
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 2,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [prompt, read],
		};

		const view = render(<ChatWorkspace snapshot={snapshot} />);

		// The finished step keeps its row; the loader row names what comes next.
		expect(screen.getByRole("button", { name: /^Read README\.md/ })).toBeInTheDocument();
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Thinking$/);
		expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Thinking·\d/);

		view.rerender(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					latestSequence: 3,
					items: [
						prompt,
						read,
						{
							kind: "activity", id: "approve", turnId, sequence: 3, revision: 0,
							activityKind: "approval", status: "pending", summary: "Run go build?",
							detail: { command: "go build ./..." }, createdAt: at,
						},
					],
				}}
			/>,
		);
		expect(screen.queryByText("Thinking")).toBeNull();
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();

		// Under the reply it is writing, the timer sits alone too.
		view.rerender(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					latestSequence: 3,
					items: [
						prompt,
						read,
						{
							kind: "message", id: "reply", turnId, sequence: 3, revision: 0,
							role: "assistant", origin: "provider", text: "The README covers setup.",
							streaming: true, createdAt: at,
						},
					],
				}}
			/>,
		);
		expect(screen.queryByText("Thinking")).toBeNull();
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();
	});

	it("names a Cloud turn no agent has taken yet by how far its session got, in place of Thinking", () => {
		const turnId = "cloud-turn-waiting";
		const at = new Date().toISOString();
		const prompt = {
			kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0,
			role: "user" as const, origin: "human" as const, text: "Fix the build",
			streaming: false, createdAt: at,
		};
		const snapshot = (agentPending: boolean): ConversationSnapshot => ({
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 1,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at, ...(agentPending ? { agentPending } : {}) }],
			items: [prompt],
		});
		const cloudSession = (runtimeConnected: boolean) => ({
			...chatSession, kind: "worker" as const, mode: "chat" as const, runtimeConnected,
			cloud: { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "running", observedState: runtimeConnected ? "running" : "bootstrapping" },
		});
		// Its worker is still connecting.
		const view = render(<ChatWorkspace sessionRole="worker" snapshot={snapshot(true)} session={cloudSession(false)} />);
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Starting session$/);
		// Connected, and still checking out the project and starting the agent.
		view.rerender(<ChatWorkspace sessionRole="worker" snapshot={snapshot(true)} session={cloudSession(true)} />);
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Setting up project$/);
		expect(screen.queryByText("Thinking")).toBeNull();
		// The agent opened the turn.
		view.rerender(<ChatWorkspace sessionRole="worker" snapshot={snapshot(false)} session={cloudSession(true)} />);
		expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Thinking$/);
	});

	it("keeps the live row's label mounted when a step it can open takes over from Thinking", () => {
		const turnId = "live-turn-stable-row";
		const at = "2026-08-11T10:01:00Z";
		const prompt = {
			kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0,
			role: "user" as const, origin: "human" as const, text: "Fix the build",
			streaming: false, createdAt: at,
		};
		const snapshot = (items: ConversationSnapshot["items"]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: items.length + 1,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [prompt, ...items],
		});

		const view = render(<ChatWorkspace snapshot={snapshot([])} />);
		const label = screen.getByTestId("live-working-task");
		expect(label).toHaveTextContent(/^Thinking$/);
		expect(screen.queryByTestId("live-working-row")).toBeNull();

		view.rerender(
			<ChatWorkspace
				snapshot={snapshot([
					{
						kind: "activity", id: "build", turnId, sequence: 2, revision: 0,
						activityKind: "command", status: "running", summary: "go build ./...",
						detail: { command: "go build ./..." }, createdAt: at,
					},
				])}
			/>,
		);
		// The row now opens onto the command, and its label updated in place rather
		// than mounting again (and replaying its entrance).
		expect(screen.getByTestId("live-working-row")).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByTestId("live-working-task")).toBe(label);
		expect(label).toHaveTextContent(/^Building project$/);
	});

	it("shows each step on the live row first, then moves it up once it has been seen", async () => {
		const turnId = "live-turn-claude-steps";
		const at = "2026-08-11T10:01:00Z";
		const prompt = {
			kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0,
			role: "user" as const, origin: "human" as const, text: "Read the README",
			streaming: false, createdAt: at,
		};
		// Claude Code reports a tool call as pending, then done, with nothing between.
		const read = (status: "pending" | "completed", revision: number) => ({
			kind: "activity" as const, id: "read", turnId, sequence: 2, revision,
			activityKind: "mcp_tool" as const, status, summary: "Read README.md (1 - 40)",
			detail: {
				protocol: "acp", providerToolName: "Read", toolKind: "read",
				input: { file_path: "/w/README.md", limit: 40 },
			} as ConversationActivity["detail"],
			createdAt: at,
		});
		const snapshot = (status: "pending" | "completed", revision: number): ConversationSnapshot => ({
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: revision + 1,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [prompt, read(status, revision)],
		});

		const view = render(<ChatWorkspace snapshot={snapshot("pending", 0)} />);
		const task = () => screen.getByTestId("live-working-task");
		const shimmer = () => task().querySelector(".chat-working-shimmer");
		// The live row opens too and reads the same once the step is done, so look past it.
		const listRow = () =>
			screen.queryAllByRole("button", { name: /^Read README\.md/ }).find((button) => button !== screen.queryByTestId("live-working-row"));
		expect(task()).toHaveTextContent(/^Reading README\.md$/);
		expect(shimmer()).not.toBeNull();
		expect(listRow()).toBeUndefined();

		// Done within a blink, it still stays beside the loader for a moment, saying
		// what it did, without the shimmer that means it is under way...
		view.rerender(<ChatWorkspace snapshot={snapshot("completed", 1)} />);
		expect(task()).toHaveTextContent(/^Read README\.md$/);
		expect(shimmer()).toBeNull();
		expect(listRow()).toBeUndefined();

		// ...then moves up into the list, and the live row goes back to Thinking.
		await waitFor(() => expect(listRow()).toBeInTheDocument(), { timeout: 2_000 });
		expect(task()).toHaveTextContent(/^Thinking$/);
	});

	it("does not show provider reasoning summaries in the live or settled turn", () => {
		const turnId = "turn-with-reasoning";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 2,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [
				{ kind: "message", id: "prompt", turnId, sequence: 1, revision: 0, role: "user", origin: "human", text: "Solve the puzzle", streaming: false, createdAt: at },
				{ kind: "activity", id: "thought", turnId, sequence: 2, revision: 1, activityKind: "reasoning", status: "completed", summary: "Reasoning", detail: { text: "Deriving exact cycle length probability formula" }, createdAt: at },
			],
		};
		const view = render(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByTestId("live-working-task")).toHaveTextContent("Thinking");
		expect(screen.queryByText("Deriving exact cycle length probability formula")).not.toBeInTheDocument();
		view.rerender(<ChatWorkspace snapshot={{
			...snapshot,
			controller: { state: "ready" },
			turns: [{ id: turnId, state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:01:04Z" }],
		}} />);
		expect(screen.queryByText("Deriving exact cycle length probability formula")).not.toBeInTheDocument();
	});

	it("gives the step back its row once it finishes", () => {
		const turnId = "live-turn-finished-step";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 3,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Fix the build",
					streaming: false, createdAt: at,
				},
				{
					kind: "activity", id: "build", turnId, sequence: 2, revision: 1,
					activityKind: "command", status: "completed", summary: "go build ./...",
					detail: { command: "go build ./..." }, createdAt: at,
				},
				{
					kind: "message", id: "thinking", turnId, sequence: 3, revision: 0,
					role: "assistant", origin: "provider", text: "The build passes.",
					streaming: true, createdAt: at,
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByRole("button", { name: /^Built project/ })).toBeInTheDocument();
		expect(screen.queryByTestId("live-working-row")).toBeNull();
	});

	describe("a step's tense and its row", () => {
		const turnId = "live-turn-step-rows";
		const at = "2026-08-11T10:01:00Z";
		const prompt = {
			kind: "message" as const, id: "prompt", turnId, sequence: 1, revision: 0,
			role: "user" as const, origin: "human" as const, text: "Tidy the build",
			streaming: false, createdAt: at,
		};
		const live = (items: ConversationSnapshot["items"]): ConversationSnapshot => ({
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: items.length + 1,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [prompt, ...items],
		});
		const command = (
			id: string,
			sequence: number,
			text: string,
			status: ConversationActivity["status"],
			detail: ConversationActivity["detail"] = {},
		) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0,
			activityKind: "command" as const, status, summary: text,
			detail: { command: text, ...detail }, createdAt: at,
		});
		const read = (id: string, sequence: number, file: string) => ({
			kind: "activity" as const, id, turnId, sequence, revision: 0,
			activityKind: "mcp_tool" as const, status: "pending" as const, summary: `Read ${file}`,
			detail: { protocol: "acp", providerToolName: "Read", toolKind: "read", input: { file_path: file } } as ConversationActivity["detail"],
			createdAt: at,
		});

		it("says a pending step is under way, even while it waits for approval", () => {
			// Claude Code reports a call as pending until it is done. One waiting on the
			// reader has not deleted anything yet.
			const view = render(
				<ChatWorkspace
					snapshot={live([
						command("rm", 2, "rm -rf build", "pending"),
						{
							kind: "activity", id: "approve", turnId, sequence: 3, revision: 0,
							activityKind: "approval", status: "pending", summary: "Run rm -rf build?",
							detail: { command: "rm -rf build" }, createdAt: at,
						},
					])}
				/>,
			);
			// Present tense while pending approval, never claiming "Deleted build".
			expect(screen.getByRole("button", { name: /^Deleting build/ })).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: /^Deleted build/ })).toBeNull();

			// Of two pending reads, only the first is known to have started.
			view.rerender(<ChatWorkspace snapshot={live([read("a", 2, "a.ts"), read("b", 3, "b.ts")])} />);
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Reading a\.ts$/);
			expect(screen.queryByText("b.ts")).toBeNull();

			// An edit of several files says so in its own words while it runs.
			view.rerender(
				<ChatWorkspace
					snapshot={live([
						{
							kind: "activity", id: "edit", turnId, sequence: 2, revision: 0,
							activityKind: "file_change", status: "running", summary: "Edited 2 files",
							detail: {
								files: [
									{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0 },
									{ path: "src/b.ts", status: "modified", additions: 2, deletions: 1 },
								],
							},
							createdAt: at,
						},
					])}
				/>,
			);
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Editing 2 files$/);
		});

		it("names the command that is running, not the one queued behind it", () => {
			const view = render(
				<ChatWorkspace
					snapshot={live([
						command("where", 2, "node where.mjs", "completed"),
						command("sizes", 3, "node sizes.mjs", "pending"),
						command("run", 4, "bash run.sh", "pending"),
					])}
				/>,
			);
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Running sizes\.mjs$/);
			expect(screen.getByRole("button", { name: /^Ran where\.mjs/ })).toBeInTheDocument();
			expect(screen.queryByText("run.sh")).toBeNull();

			view.rerender(
				<ChatWorkspace
					snapshot={live([
						command("where", 2, "node where.mjs", "completed"),
						command("sizes", 3, "node sizes.mjs", "completed"),
						command("run", 4, "bash run.sh", "pending"),
					])}
				/>,
			);
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Running run\.sh$/);
		});

		it("shows every command the provider reports as running", () => {
			render(
				<ChatWorkspace
					snapshot={live([
						command("sizes", 2, "node sizes.mjs", "running"),
						command("run", 3, "bash run.sh", "running"),
					])}
				/>,
			);
			expect(screen.getByRole("button", { name: /^Running sizes\.mjs/ })).toBeInTheDocument();
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Running run\.sh$/);
		});

		it("times the running command on its own, apart from the whole turn", () => {
			const now = Date.now();
			const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
			const snapshot = (sizes: ConversationActivity["status"], run: ConversationActivity["status"] = "pending"): ConversationSnapshot => {
				const base = live([
					{ ...command("sizes", 2, "node sizes.mjs", sizes), createdAt: ago(5) },
					{ ...command("run", 3, "bash run.sh", run), createdAt: ago(5) },
				]);
				return { ...base, turns: [{ ...base.turns[0]!, requestedAt: ago(32), startedAt: ago(32) }] };
			};
			const view = render(<ChatWorkspace snapshot={snapshot("pending")} />);
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Running sizes\.mjs·5m$/);
			expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^5m$/);
			// The turn's own 32m is left to "Worked for" once the turn settles.
			expect(screen.queryByText(/32m/)).not.toBeInTheDocument();

			// The wait behind sizes.mjs is not run.sh's time.
			view.rerender(<ChatWorkspace snapshot={snapshot("completed")} />);
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Running run\.sh·\ds$/);
			const moved = snapshot("completed");
			view.rerender(<ChatWorkspace snapshot={{ ...moved, latestSequence: 99, items: [...moved.items, {
				kind: "activity", id: "loose", sequence: 99, revision: 0, activityKind: "ao_action", status: "completed", summary: "Spawned an agent", createdAt: ago(0),
				detail: { action: "session.spawned", operationId: "s-1", targetSessionId: "s-1" },
			}] }} />);
			const label = screen.getByTestId("live-working-label");
			expect(label.closest("[data-chat-turn]")?.getAttribute("data-chat-turn")).toMatch(/:live-row$/);
			expect(label).toHaveTextContent(/^Running run\.sh·\ds$/);
			view.unmount();

			// One update can carry both changes.
			const batched = render(<ChatWorkspace snapshot={snapshot("pending")} />);
			batched.rerender(<ChatWorkspace snapshot={snapshot("completed", "running")} />);
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Running run\.sh·\ds$/);
			batched.unmount();

			// One that turns out to have run alongside sizes.mjs never waited.
			const parallel = render(<ChatWorkspace snapshot={snapshot("pending")} />);
			parallel.rerender(<ChatWorkspace snapshot={snapshot("running", "running")} />);
			parallel.rerender(<ChatWorkspace snapshot={snapshot("completed", "running")} />);
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Running run\.sh·5m$/);
		});

		it("holds a printing step to one line on the live row until the reader opens it", async () => {
			const user = userEvent.setup();
			render(<ChatWorkspace snapshot={live([command("test", 2, "npm test", "running", { output: "compiling" })])} />);
			const row = screen.getByTestId("live-working-row");
			expect(row).toHaveAttribute("aria-expanded", "false");
			expect(screen.queryByText("compiling")).not.toBeInTheDocument();

			await user.click(row);
			expect(row).toHaveAttribute("aria-expanded", "true");
			expect(await screen.findByText("compiling")).toBeInTheDocument();
		});

		it("keeps a step the reader opened on the live row open once it moves up", async () => {
			const user = userEvent.setup();
			const view = render(<ChatWorkspace snapshot={live([command("test", 2, "npm test", "running")])} />);
			const row = screen.getByTestId("live-working-row");
			await user.click(row);
			expect(row).toHaveAttribute("aria-expanded", "true");

			view.rerender(
				<ChatWorkspace snapshot={live([command("test", 2, "npm test", "completed", { output: "42 passed" })])} />,
			);
			// Once its moment on the live row is over, its own row is still open on the output.
			const landed = await waitFor(() => screen.getByRole("button", { name: /^Ran tests/ }), { timeout: 2_000 });
			expect(landed).toHaveAttribute("aria-expanded", "true");
			// The live row's copy fades out as the row lands; one copy stays.
			await waitFor(() => expect(screen.getAllByText("42 passed")).toHaveLength(1), { timeout: 2_000 });
		});

		it("moves a step that failed straight to its row", () => {
			const view = render(<ChatWorkspace snapshot={live([command("test", 2, "npm test", "running")])} />);
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Running tests$/);

			view.rerender(<ChatWorkspace snapshot={live([command("test", 2, "npm test", "failed", { exitCode: 1 })])} />);
			expect(screen.getByRole("button", { name: /^Ran tests/ })).toHaveTextContent("exit 1");
			expect(screen.getByTestId("live-working-task")).toHaveTextContent(/^Thinking$/);
		});

		it("keeps each step's own row while the live row shows a retry", () => {
			render(
				<ChatWorkspace
					snapshot={live([
						command("build", 2, "go build ./...", "running"),
						{
							kind: "activity", id: "retry", turnId, sequence: 3, revision: 0,
							activityKind: "system", status: "running", summary: "Reconnecting to Claude, attempt 2 of 10.",
							detail: { event: "provider.failure", category: "connection", severity: "warning" },
							createdAt: at,
						},
					])}
				/>,
			);
			expect(screen.getByTestId("live-working-label")).toHaveTextContent("Reconnecting… 2/10");
			expect(screen.getByRole("button", { name: /^Building project/ })).toBeInTheDocument();
		});
	});

	it("tells a reported artifact's row that a loaded session with no artifacts at all has read its list", () => {
		// The daemon leaves an empty artifact list out, so the session arrives without artifactFiles.
		vi.stubGlobal("EventSource", class {
			addEventListener() {}
			close() {}
		});
		try {
			const turnId = "turn-with-artifact";
			const at = "2026-08-11T10:01:00Z";
			const snapshot: ConversationSnapshot = {
				...chatFixtureEmpty,
				controller: { state: "busy" },
				latestSequence: 2,
				turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
				items: [
					{
						kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
						role: "user", origin: "human", text: "Write the Q3 report",
						streaming: false, createdAt: at,
					},
					{
						kind: "activity", id: "artifact", turnId, sequence: 2, revision: 0,
						activityKind: "system", status: "completed", summary: "report.html",
						detail: { event: "artifact", artifact: { path: "report.html", name: "report.html", url: "/api/v1/sessions/ao-demo/artifact-files/report.html" } },
						createdAt: at,
					},
				],
			};
			// chatSession has no artifactFiles, as the daemon sends a session with none.
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			render(<QueryClientProvider client={client}><ChatWorkspace snapshot={snapshot} session={chatSession} sessionRole="worker" /></QueryClientProvider>);

			const row = screen.getByTestId("reported-artifact-row");
			expect(row).toHaveTextContent("Report");
			expect(row).toHaveTextContent("This page is no longer in the session's artifacts.");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("starts a new visual turn at a steer: earlier work settles, the steer gets its own Working row", () => {
		const turnId = "turn-with-steer";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "busy" },
			latestSequence: 5,
			turns: [{ id: turnId, state: "running", requestedAt: at, startedAt: at }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Run the unit tests",
					streaming: false, createdAt: at,
				},
				{
					kind: "message", id: "prose", turnId, sequence: 2, revision: 0,
					role: "assistant", origin: "provider", text: "Starting with the test suite.",
					streaming: false, createdAt: at,
				},
				{
					kind: "activity", id: "tool", turnId, sequence: 3, revision: 0,
					activityKind: "command", status: "completed", summary: "go test ./...",
					detail: { command: "go test ./..." }, createdAt: at,
				},
				{
					kind: "activity", id: "steer", turnId, sequence: 4, revision: 0,
					activityKind: "system", status: "completed", summary: "Only the unit ones, please",
					detail: { event: "steer", text: "Only the unit ones, please", origin: "human" },
					createdAt: at,
				},
				{
					kind: "message", id: "reply", turnId, sequence: 5, revision: 0,
					role: "assistant", origin: "provider", text: "Switching to the unit tests.",
					streaming: false, createdAt: at,
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		// Read the transcript in document order: the work before the steer settles into
		// its own Worked row, and the steer opens a fresh live turn for the reply.
		const text = screen.getByRole("log").textContent ?? "";
		const positions = [
			"Run the unit tests",
			"Worked for",
			"Starting with the test suite.",
			"Only the unit ones, please",
			"Switching to the unit tests.",
		].map((fragment) => text.indexOf(fragment));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
		// The live row closes the turn, under everything the agent has written so far.
		const live = screen.getByTestId("live-working-label");
		expect(
			screen.getByText("Switching to the unit tests.").compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("keeps a steer visible outside the folded work once the turn settles", async () => {
		const user = userEvent.setup();
		const turnId = "settled-turn-with-steer";
		const at = "2026-08-11T10:01:00Z";
		const snapshot: ConversationSnapshot = {
			...chatFixtureEmpty,
			controller: { state: "ready" },
			latestSequence: 5,
			turns: [{ id: turnId, state: "completed", requestedAt: at, startedAt: at, completedAt: "2026-08-11T10:02:00Z" }],
			items: [
				{
					kind: "message", id: "prompt", turnId, sequence: 1, revision: 0,
					role: "user", origin: "human", text: "Run the unit tests",
					streaming: false, createdAt: at,
				},
				{
					kind: "activity", id: "tool", turnId, sequence: 2, revision: 0,
					activityKind: "command", status: "completed", summary: "go test ./...",
					detail: { command: "go test ./..." }, createdAt: at,
				},
				{
					kind: "activity", id: "steer", turnId, sequence: 3, revision: 0,
					activityKind: "system", status: "completed", summary: "Only the unit ones, please",
					detail: { event: "steer", text: "Only the unit ones, please", origin: "human" },
					createdAt: at,
				},
				{
					kind: "message", id: "reply", turnId, sequence: 4, revision: 0,
					role: "assistant", origin: "provider", text: "Switching to the unit tests.",
					streaming: false, createdAt: at,
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByText("Only the unit ones, please")).toBeVisible();
		const worked = screen.getByRole("button", { name: /Worked for/ });
		await user.click(worked);
		expect(screen.getAllByText("Only the unit ones, please")).toHaveLength(1);
		await user.click(worked);
		expect(screen.getByText("Only the unit ones, please")).toBeVisible();
	});

	it("names Claude's live retry in the live row, with its backoff beneath", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);
		snapshot.items.push({
			kind: "activity",
			id: "retry-1",
			turnId: "turn-2",
			sequence: 100,
			revision: 2,
			activityKind: "system",
			status: "running",
			summary: "Reconnecting to Claude, attempt 2 of 10.",
			detail: {
				event: "provider.failure",
				category: "connection",
				severity: "warning",
				text: "The API request failed. Trying again in 4s.",
			},
			createdAt: "2026-08-28T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onInterrupt={vi.fn()} />);

		const status = screen.getByTestId("live-working-label");
		expect(status).toHaveTextContent("Reconnecting… 2/10");
		expect(status).not.toHaveTextContent("Reconnecting to Claude");
		expect(screen.getByTestId("live-turn-status")).toHaveTextContent("The API request failed. Trying again in 4s.");
		// The retry replaces the step label, not the timer.
		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^\d+[smh]/);
	});

	it("interrupts the active turn when Escape is pressed", () => {
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);

		render(<ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} />);
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), {
			key: "Escape",
		});

		expect(onInterrupt).toHaveBeenCalledOnce();
	});

	it("does not stop the turn on the Escape that ends an input-method composition", () => {
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter((item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"));
		render(<ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} />);
		const field = screen.getByLabelText("Message the agent");
		const sendAt = (timeStamp: number, event: Event) => fireEvent(field, Object.defineProperty(event, "timeStamp", { value: timeStamp }));
		const escape = (init: KeyboardEventInit = {}) => createEvent.keyDown(field, { key: "Escape", ...init });

		sendAt(100, createEvent.compositionStart(field));
		const composing = [escape({ isComposing: true }), escape({ keyCode: 229 }), escape()];
		sendAt(110, composing[0]!);
		sendAt(120, composing[1]!);
		sendAt(140, createEvent.compositionEnd(field));
		sendAt(130, composing[2]!);
		expect(onInterrupt).not.toHaveBeenCalled();
		for (const event of composing) expect(event.defaultPrevented).toBe(false);

		sendAt(150, escape());
		expect(onInterrupt).toHaveBeenCalledOnce();
	});

	it("offers Add to chat for a reply but not for a sent annotation's comment", () => {
		const snapshot = structuredClone(chatFixtureSettled);
		const createdAt = "2026-12-03T06:30:00Z";
		snapshot.items = [
			{ kind: "message", id: "reply", sequence: 1, revision: 1, role: "assistant", origin: "provider", text: "Use the API.", streaming: false, createdAt },
			{ kind: "message", id: "sent", sequence: 2, revision: 1, role: "user", origin: "human", text: "", streaming: false, createdAt,
				content: [{ type: "excerpt", text: "Use the API.", comment: "Through the CLI?", annotationId: "a", sourceMessageId: "reply", sourceRevision: 1 }] },
		];
		render(<ChatWorkspace snapshot={snapshot} excerptsEnabled />);
		const log = screen.getByRole("log");
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 150, 100, 20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		const select = (node: Node) => {
			const range = document.createRange(); range.selectNodeContents(node);
			const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
			fireEvent.pointerUp(log);
		};
		select(log.querySelector('[data-chat-message-id="reply"] [data-chat-message-body]')!);
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeInTheDocument();
		select(screen.getByText("Through the CLI?"));
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
	});

	it.each(["body", "documentElement"] as const)("dismisses selection from %s before interrupting and ignores held Escape repeats", (target) => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(item => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"));
		const onInterrupt = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} excerptsEnabled onInterrupt={onInterrupt} />);
		const log = screen.getByRole("log");
		const source = log.querySelector("[data-chat-message-id] [data-chat-message-body]")!;
		const range = document.createRange(); range.selectNodeContents(source);
		const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 150, 100, 20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		fireEvent.pointerUp(log);
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeInTheDocument();
		const input = document.createElement("input"); log.append(input);
		const inputEscape = vi.fn((event: KeyboardEvent) => event.stopPropagation());
		input.addEventListener("keydown", inputEscape);
		expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);
		expect(inputEscape).toHaveBeenCalledOnce();
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeInTheDocument();
		input.remove();
		fireEvent.keyDown(document[target], { key: "Escape" });
		fireEvent.keyDown(document[target], { key: "Escape", repeat: true });
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		expect(onInterrupt).not.toHaveBeenCalled();
		fireEvent.keyUp(log, { key: "Escape" });
		fireEvent.keyDown(log, { key: "Escape" });
		expect(onInterrupt).toHaveBeenCalledTimes(1);
		selection.removeAllRanges();
	});

	it("focuses the composer from conversation whitespace but preserves button focus", async () => {
		const user = userEvent.setup();
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);

		render(<ChatWorkspace snapshot={snapshot} onInterrupt={vi.fn()} />);
		const composer = screen.getByLabelText("Message the agent");
		await user.click(screen.getByRole("log", { name: "Conversation" }));
		expect(document.activeElement).toBe(composer);

		const stop = screen.getByRole("button", { name: "Stop turn" });
		await user.click(stop);
		expect(document.activeElement).toBe(stop);
	});

	it("does not steal focus from a text selection in the conversation", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);
		render(<ChatWorkspace snapshot={snapshot} onInterrupt={vi.fn()} />);

		const selection = window.getSelection();
		const range = document.createRange();
		const text = screen.getByRole("log", { name: "Conversation" }).querySelector("p")?.firstChild;
		expect(text).not.toBeNull();
		range.setStart(text as Text, 0);
		range.setEnd(text as Text, Math.min(4, text?.textContent?.length ?? 0));
		selection?.removeAllRanges();
		selection?.addRange(range);

		fireEvent.click(screen.getByRole("log", { name: "Conversation" }));
		expect(selection?.isCollapsed).toBe(false);
	});

	it("adds the selected excerpt through a compact neutral action without clearing selection on mouse down", () => {
		render(<ChatWorkspace snapshot={chatFixtureSettled} excerptsEnabled />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const source = log.querySelector("[data-chat-message-id] [data-chat-message-body]")!;
		const range = document.createRange();
		range.selectNodeContents(source);
		const selectedText = range.toString().trim();
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([new DOMRect(40, 150, 100, 20)] as unknown as DOMRectList);
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 150, 100, 20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		fireEvent.pointerUp(document.body);
		let button = screen.getByRole("button", { name: "Add to chat" });
		fireEvent.keyDown(document.body, { key: "Escape" });
		fireEvent.keyUp(log, { key: "Escape" });
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		fireEvent.keyUp(log, { key: "Shift" });
		fireEvent.pointerUp(document.body);
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		expect(selection.toString().trim()).toBe(selectedText);
		selection.removeAllRanges(); fireEvent(document, new Event("selectionchange"));
		selection.addRange(range); fireEvent.pointerUp(document.body);
		button = screen.getByRole("button", { name: "Add to chat" });
		const box = button.closest("[data-chat-selection-actions]");
		expect(box).toHaveClass("bg-overlay", "border-(--color-border-overlay)", "rounded-(--radius-overlay)");
		expect(box).toContainElement(screen.getByRole("textbox", { name: "Comment on the selected text" }));
		fireEvent.mouseDown(button);
		expect(selection.toString().trim()).toBe(selectedText);
		fireEvent.click(button);
		expect(screen.getByRole("button", { name: "1 annotation" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Annotation 1" })).toHaveTextContent("1");
		fireEvent.click(screen.getByRole("button", { name: "1 annotation" }));
		expect(screen.getByRole("button", { name: selectedText })).toBeInTheDocument();
		selection.removeAllRanges();
	});

	it("offers no comment box on selected text in a bubbles chat", () => {
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={chatFixtureSettled} excerptsEnabled />
			</BubbleReplies.Provider>,
		);
		const log = screen.getByRole("log", { name: "Conversation" });
		const range = document.createRange();
		range.selectNodeContents(log.querySelector("[data-chat-message-id]")!);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([new DOMRect(40, 150, 100, 20)] as unknown as DOMRectList);
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 150, 100, 20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		fireEvent.pointerUp(document.body);
		expect(document.querySelector("[data-chat-selection-actions]")).toBeNull();
		expect(screen.queryByRole("textbox", { name: "Comment on the selected text" })).toBeNull();
		selection.removeAllRanges();
	});

	it("never offers someone who can't prompt the agent a way to add selected text to it", () => {
		const count = () => readChatSessionDraft(chatFixtureSettled.sessionId).composer.excerpts?.length ?? 0;
		render(<ChatWorkspace snapshot={chatFixtureSettled} excerptsEnabled canAskAgent={false} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const source = log.querySelector("[data-chat-message-id] [data-chat-message-body]")!;
		const range = document.createRange(); range.selectNodeContents(source);
		window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
		vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([new DOMRect(40,150,100,20)] as unknown as DOMRectList);
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40,150,100,20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0,0,600,500));
		fireEvent.pointerUp(log);
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Comment on the selected text" })).not.toBeInTheDocument();
		expect(fireEvent.keyDown(log, { key: "l", ctrlKey: true })).toBe(true);
		expect(count()).toBe(0);
		window.getSelection()!.removeAllRanges();
	});

	it("offers Add to chat on a finished answer while its turn still runs, but not on the one still streaming", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.turns[0] = { ...snapshot.turns[0]!, state: "running", completedAt: undefined };
		render(<ChatWorkspace snapshot={snapshot} excerptsEnabled />);
		const log = screen.getByRole("log");
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 150, 100, 20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		const select = (text: string) => {
			const body = Array.from(log.querySelectorAll("[data-chat-message-body]")).find((node) => node.textContent?.includes(text))!;
			const range = document.createRange(); range.selectNodeContents(body);
			const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
			fireEvent.pointerUp(log);
		};
		select("Tests are still running");
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		select("Two files are modified against the base commit");
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeInTheDocument();
	});

	it("adds text selected in a rendered page, only from the frame the reader is using, and the chip leads back to it", () => {
		const snapshot = structuredClone(chatFixtureSettled);
		const at = snapshot.items.findIndex((item) => item.id === "a-4");
		snapshot.items[at] = {
			kind: "activity", id: "page-1", turnId: "turn-1", sequence: 6, revision: 3, activityKind: "system", status: "completed",
			summary: "Webhook flow", createdAt: snapshot.items[at]!.createdAt,
			detail: { event: "render", render: { id: "r1", title: "Webhook flow", height: 300, path: "/api/v1/sessions/proj-1/renders/r1" } },
		} as ConversationActivity;
		render(<ChatWorkspace snapshot={snapshot} excerptsEnabled />);
		const frame = screen.getByTitle("Webhook flow") as HTMLIFrameElement;
		const box = { left: 10, top: 10, width: 80, height: 20 };
		const select = (text: string, source: Window | null = frame.contentWindow) => act(() => {
			window.dispatchEvent(new MessageEvent("message", { source, data: { jsonrpc: "2.0", method: "ao/selection", params: text ? { text, first: box, extent: box } : { text } } }));
		});
		const selected = "Are fewer than 20 calls already waiting?";
		select(selected);
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		act(() => frame.focus());
		select(selected, window);
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		select(selected);
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeInTheDocument();
		select("");
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		select(selected);
		fireEvent.click(screen.getByRole("button", { name: "Add to chat" }));
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "1 annotation" }));
		const row = frame.closest<HTMLElement>("[data-chat-activity-id]")!;
		expect(row.dataset.chatActivityId).toBe("page-1");
		const reveal = vi.spyOn(row, "scrollIntoView");
		vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 900, 600, 300));
		vi.spyOn(screen.getByRole("log", { name: "Conversation" }), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 500));
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 0; });
		fireEvent.click(screen.getByRole("button", { name: selected }));
		expect(reveal).toHaveBeenCalled();
	});

	it.each(["Win32", "Linux x86_64", "MacIntel"])("adds selected chat text with the platform shortcut on %s", (platform) => {
		vi.mocked(isMacPlatform).mockReturnValue(platform === "MacIntel");
		const count = () => readChatSessionDraft(chatFixtureSettled.sessionId).composer.excerpts?.length ?? 0;
		render(<ChatWorkspace snapshot={chatFixtureSettled} excerptsEnabled />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const source = log.querySelector("[data-chat-message-id] [data-chat-message-body]")!;
		const range = document.createRange(); range.selectNodeContents(source);
		window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
		vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([new DOMRect(40,150,100,20)] as unknown as DOMRectList);
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40,150,100,20));
		vi.spyOn(log, "getBoundingClientRect").mockReturnValue(new DOMRect(0,0,600,500));
		fireEvent.pointerUp(log);
		const chord = { key: "l", ctrlKey: platform !== "MacIntel", metaKey: platform === "MacIntel" };
		expect(fireEvent.keyDown(log,{...chord, ctrlKey:!chord.ctrlKey,metaKey:!chord.metaKey})).toBe(true);
		expect(count()).toBe(0);
		const browserControl = document.createElement("button"); document.body.append(browserControl);
		expect(fireEvent.keyDown(browserControl,chord)).toBe(true);
		expect(count()).toBe(0); browserControl.remove();
		const menu = document.createElement("div"); menu.setAttribute("role","menu"); menu.setAttribute("data-state","open"); document.body.append(menu);
		expect(fireEvent.keyDown(log,chord)).toBe(true); expect(count()).toBe(0);
		menu.remove();
		const input = document.createElement("input"); document.body.append(input);
		expect(fireEvent.keyDown(input,chord)).toBe(true); expect(count()).toBe(0); input.remove();
		expect(fireEvent.keyDown(log,{...chord,repeat:true})).toBe(false); expect(count()).toBe(0);
		menu.setAttribute("data-state", "closed"); document.body.append(menu);
		expect(fireEvent.keyDown(log,chord)).toBe(false);
		menu.remove();
		fireEvent.keyDown(log,chord);
		expect(count()).toBe(1);
		expect(fireEvent.keyDown(log,chord)).toBe(true);
		window.getSelection()!.removeAllRanges();
	});
	it("scrolls to and highlights a navigated message even when its text does not match the rendered body", async () => {
		const { rerender } = render(<ChatWorkspace snapshot={chatFixtureSettled} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const source = log.querySelector<HTMLElement>("[data-chat-message-id]")!;
		const bounds = HTMLElement.prototype.getBoundingClientRect;
		const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this === log) return new DOMRect(0, 0, 600, 500);
			if (this === source) return new DOMRect(0, 900, 600, 80);
			return bounds.call(this);
		});
		const scrollIntoView = vi.fn();
		source.scrollIntoView = scrollIntoView;
		rerender(<ChatWorkspace
			snapshot={chatFixtureSettled}
			annotationNavigationRequest={{ id: "palette:1", text: "- **raw** `markdown` line", messageId: source.dataset.chatMessageId }}
		/>);
		try {
			await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" }));
			expect(source.querySelector("[data-chat-message-body]")).toHaveClass("chat-annotation-target");
		} finally {
			geometry.mockRestore();
		}
	});

	it("opens a long prompt folded behind Show more when the navigated text is below its fold", async () => {
		// A search result, find in chat or an annotation landing on a word the fold
		// clips must open the message, not center text nobody can see.
		const text = "A long prompt about the renderer.\nIts closing line names the zephyr fallback.";
		const snapshot = {
			...chatFixtureSettled,
			items: chatFixtureSettled.items.map((item) => item.id === "m-1" ? { ...item, text } : item),
		} as ConversationSnapshot;
		const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!.get!;
		// jsdom has no layout: only the long prompt's content is tall enough to fold.
		const tall = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
			const prompt = this.classList.contains("flow-root") && this.querySelector("[data-chat-message-body]")?.textContent?.includes("zephyr");
			return prompt ? 900 : offsetHeight.call(this);
		});
		const bounds = HTMLElement.prototype.getBoundingClientRect;
		const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
		const rangeGeometry = vi.spyOn(Range.prototype, "getBoundingClientRect");
		try {
			const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log", { name: "Conversation" });
			const source = log.querySelector<HTMLElement>('[data-chat-message-id="m-1"]')!;
			const clip = source.querySelector<HTMLElement>(".chat-human-fold")!;
			expect(clip).toHaveAttribute("data-folded");
			geometry.mockImplementation(function (this: HTMLElement) {
				if (this === log) return new DOMRect(0, 0, 600, 500);
				if (this === clip) return new DOMRect(0, 100, 400, 220);
				return bounds.call(this);
			});
			// "zephyr" is on the last line, below the 220px fold.
			rangeGeometry.mockReturnValue(new DOMRect(40, 380, 60, 20));
			rerender(<ChatWorkspace snapshot={snapshot} annotationNavigationRequest={{ id: "search:1", text: "zephyr", messageId: "m-1" }} />);
			await waitFor(() => expect(clip).not.toHaveAttribute("data-folded"));
			expect(within(source).getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
			await waitFor(() => expect(source.querySelector("[data-chat-message-body]")).toHaveClass("chat-annotation-target"));
		} finally {
			tall.mockRestore();
			geometry.mockRestore();
			rangeGeometry.mockRestore();
		}
	});

	it("applies a navigation request once, so another session's chat never replays it", () => {
		type Request = { id: string; text: string; messageId?: string };
		// A surface that stays mounted across sessions, as the Cloud one does,
		// and drops a request once its chat reports it applied.
		function Host({ snapshot, initial }: { snapshot: ConversationSnapshot; initial: Request }) {
			const [request, setRequest] = useState<Request | undefined>(initial);
			return (
				<ChatWorkspace
					snapshot={snapshot}
					annotationNavigationRequest={request}
					onAnnotationNavigationHandled={(id) => setRequest((current) => current?.id === id ? undefined : current)}
				/>
			);
		}
		const other = {
			...chatFixtureSettled,
			sessionId: "other-session",
			items: chatFixtureSettled.items.map((item) => ({ ...item, id: `other-${item.id}` })),
		} as ConversationSnapshot;
		const messageId = chatFixtureSettled.items.find((item) => item.kind === "message")!.id;
		const request = { id: "palette:1", text: "line", messageId };
		const { rerender } = render(<Host snapshot={chatFixtureSettled} initial={request} />);
		rerender(<Host snapshot={other} initial={request} />);
		rerender(<Host snapshot={chatFixtureSettled} initial={request} />);
		rerender(<Host snapshot={other} initial={request} />);
		expect(screen.queryByText("The referenced message is no longer available in this chat.")).not.toBeInTheDocument();
	});

	// A search match in a command's output once scrolled to its turn but left the
	// output folded away under "Worked for", with nothing marked.
	it("opens a search match in command output: the folds open on its row and mark the word", async () => {
		const anchor = chatFixtureSettled.items.find((item) => item.kind === "message")!.id;
		const { rerender } = render(<ChatWorkspace snapshot={chatFixtureSettled} />);
		rerender(<ChatWorkspace snapshot={chatFixtureSettled} annotationNavigationRequest={{ id: "search:cmd", text: "manager.go", messageId: anchor, activitySequence: 3 }} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		await waitFor(() => expect(log.querySelector('[data-chat-activity-id="a-2"]')).toHaveClass("chat-annotation-target"));
		const row = log.querySelector<HTMLElement>('[data-chat-activity-id="a-2"]')!;
		expect(within(row).getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true");
		expect(row).toHaveTextContent("backend/internal/session_manager/manager.go");
		expect(screen.queryByText("The referenced message could not be brought into view.")).not.toBeInTheDocument();
	});

	// Review: two finished calls of the same command fold into one row keyed by
	// the last call, so a match in the first call's output never opened the row.
	it("opens a search match in the first of two folded repeated commands", async () => {
		const items = chatFixtureSettled.items;
		const at = items.findIndex((item) => item.id === "a-2");
		const original = items[at] as Extract<ConversationSnapshot["items"][number], { kind: "activity" }>;
		const first = { ...original, detail: { ...original.detail, output: " M frontend/first_call_only.ts\n" } };
		const second = { ...original, id: "a-2-again", sequence: original.sequence + 1 };
		const snapshot = {
			...chatFixtureSettled,
			items: [
				...items.slice(0, at),
				first,
				second,
				...items.slice(at + 1).map((item) => ({ ...item, sequence: item.sequence + 1 })),
			],
		} as ConversationSnapshot;
		const anchor = items.find((item) => item.kind === "message")!.id;
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		rerender(<ChatWorkspace snapshot={snapshot} annotationNavigationRequest={{ id: "search:repeat", text: "first_call_only.ts", messageId: anchor, activitySequence: original.sequence }} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// One row for both calls, opened, with the first call's output marked.
		await waitFor(() => expect(log.querySelector('[data-chat-activity-id="a-2"]')).toHaveClass("chat-annotation-target"));
		const row = log.querySelector<HTMLElement>('[data-chat-activity-id="a-2-again"]')!;
		expect(within(row).getAllByRole("button")[0]).toHaveAttribute("aria-expanded", "true");
		expect(row.querySelector('[data-chat-activity-id="a-2"]')).toHaveTextContent("frontend/first_call_only.ts");
		expect(screen.queryByText("The referenced message could not be brought into view.")).not.toBeInTheDocument();
	});

	// Opening an old command match once paged back through every newer page, one
	// request at a time (25 s on a long session). One window around it is enough.
	it("loads one window around a command match outside the loaded history, not every older page", async () => {
		try {
			const all = chatFixtureSettled;
			const anchor = all.items.find((item) => item.kind === "message")!.id;
			const get = vi.fn(async () => ({
				data: { ...all, controller: "ready", messages: all.items.filter((item) => item.kind === "message"), activities: all.items.filter((item) => item.kind === "activity") },
				response: new Response(),
			}));
			vi.spyOn(clientForSessionHost(), "GET").mockImplementation(get as never);
			const visible = { ...all, hasMoreBefore: true, oldestSequence: 5, items: all.items.filter((item) => item.sequence >= 5) } as ConversationSnapshot;
			const onLoadOlder = vi.fn();
			render(
				<ChatWorkspace
					snapshot={visible}
					hasOlder
					onLoadOlder={onLoadOlder}
					annotationNavigationRequest={{ id: "search:old", text: "manager.go", messageId: anchor, activitySequence: 3 }}
				/>,
			);
			const log = screen.getByRole("log", { name: "Conversation" });
			await waitFor(() => expect(log.querySelector('[data-chat-activity-id="a-2"]')).toHaveClass("chat-annotation-target"));
			const windows = get.mock.calls.filter((call) => String((call as unknown[])[0]).endsWith("find-window"));
			expect(windows).toHaveLength(1);
			expect(get).toHaveBeenCalledWith("/api/v1/conversations/{conversationId}/find-window", expect.objectContaining({
				params: { path: { conversationId: all.conversationId }, query: { sequence: 3 } },
			}));
			expect(onLoadOlder).not.toHaveBeenCalled();
		} finally { vi.restoreAllMocks(); }
	});

	// A stream update while the window loads must not give up on the row: it
	// falls back to the turn only once the window answered without it.
	it("keeps waiting for the window when the chat updates before it answers", async () => {
		try {
			const all = chatFixtureSettled;
			const anchor = all.items.find((item) => item.kind === "message")!.id;
			let answer: (value: unknown) => void = () => {};
			const get = vi.fn((path: string) => path.endsWith("find-window")
				? new Promise((resolve) => { answer = resolve; })
				: Promise.resolve({ data: {}, response: new Response() }));
			vi.spyOn(clientForSessionHost(), "GET").mockImplementation(get as never);
			const visible = { ...all, hasMoreBefore: true, oldestSequence: 5, items: all.items.filter((item) => item.sequence >= 5) } as ConversationSnapshot;
			const request = { id: "search:deferred", text: "manager.go", messageId: anchor, activitySequence: 3 };
			const onLoadOlder = vi.fn();
			const { rerender } = render(<ChatWorkspace snapshot={visible} hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={request} />);
			await waitFor(() => expect(get.mock.calls.filter(([path]) => String(path).endsWith("find-window"))).toHaveLength(1));
			// The conversation streams an update while the window is still loading.
			const updated = { ...visible, items: visible.items.map((item) => item.kind === "message" ? { ...item, revision: item.revision + 1 } : item) } as ConversationSnapshot;
			rerender(<ChatWorkspace snapshot={updated} hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={request} />);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			await act(async () => {
				answer({
					data: { ...all, controller: "ready", messages: all.items.filter((item) => item.kind === "message"), activities: all.items.filter((item) => item.kind === "activity") },
					response: new Response(),
				});
			});
			const log = screen.getByRole("log", { name: "Conversation" });
			await waitFor(() => expect(log.querySelector('[data-chat-activity-id="a-2"]')).toHaveClass("chat-annotation-target"));
			expect(get.mock.calls.filter(([path]) => String(path).endsWith("find-window"))).toHaveLength(1);
			expect(onLoadOlder).not.toHaveBeenCalled();
		} finally { vi.restoreAllMocks(); }
	});

	// A search result opens find in chat through findRequest. Its owner is told
	// once it applied and drops it: the chat remounts when its conversation
	// reloads, and a request still held would open find again after the reader
	// closed it.
	it("opens find for a request once, so a remount does not open it again", async () => {
		const get = vi.fn(async () => ({ data: { conversationId: chatFixtureSettled.conversationId, transcriptRevision: "find-request", occurrences: [], total: 0 }, response: new Response() }));
		const client = vi.spyOn(clientForSessionHost(), "GET").mockImplementation(get as never);
		const handled = vi.fn();
		function Host({ mount }: { mount: number }) {
			const [request, setRequest] = useState<ChatFindRequest | undefined>({ id: "search:1", query: "zephyr", messageId: "m-1" });
			return (
				<ChatWorkspace
					key={mount}
					snapshot={chatFixtureSettled}
					findRequest={request}
					onFindRequestHandled={(id) => { handled(id); setRequest((current) => current?.id === id ? undefined : current); }}
				/>
			);
		}
		try {
			const view = render(<Host mount={1} />);
			const input = await screen.findByRole("searchbox", { name: "Find in chat" });
			expect(input).toHaveValue("zephyr");
			expect(handled).toHaveBeenCalledWith("search:1");
			fireEvent.keyDown(input, { key: "Escape" });
			expect(screen.queryByRole("searchbox", { name: "Find in chat" })).not.toBeInTheDocument();
			view.rerender(<Host mount={2} />);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(screen.queryByRole("searchbox", { name: "Find in chat" })).not.toBeInTheDocument();
		} finally {
			client.mockRestore();
		}
	});

	it("hides Add to chat on surfaces whose send does not forward excerpts", () => {
		render(<ChatWorkspace snapshot={chatFixtureSettled} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		const range = document.createRange();
		range.selectNodeContents(log.querySelector("[data-chat-message-id] [data-chat-message-body]")!);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		fireEvent.pointerUp(log);
		expect(screen.queryByRole("button", { name: "Add to chat" })).not.toBeInTheDocument();
		selection.removeAllRanges();
	});

	function withUserInput(status: "pending" | "resolved") {
		const snapshot = structuredClone(chatFixture);
		snapshot.turns[0] = { ...snapshot.turns[0], state: "running" };
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);
		snapshot.items.push({
			kind: "activity",
			id: "input-1",
			sequence: 100,
			revision: 1,
			turnId: "turn-1",
			activityKind: "user_input",
			status,
			summary: "Choose a direction",
			requestId: "input-1",
			inputResponse: status === "resolved" ? {
				action: "accept",
				content: { question_0: "acp", question_0_custom: "Please tell me the worktree names first." },
			} : undefined,
			detail: {
				inputMode: "form",
				message: "Choose a direction",
				schema: {
					type: "object",
					properties: {
						question_0: {
							type: "string",
							title: "Which harness?",
							oneOf: [{ const: "acp", title: "ACP" }],
						},
						question_0_custom: { type: "string", title: "Other" },
					},
				},
			},
			createdAt: "2026-08-24T00:00:00Z",
		});
		return snapshot;
	}

	it("docks a pending question on the composer instead of the transcript", () => {
		render(<ChatWorkspace snapshot={withUserInput("pending")} onResolveInput={vi.fn()} />);

		expect(screen.getByTestId("elicitation-composer-dock")).toBeInTheDocument();
		expect(screen.getByRole("group", { name: "Agent question" })).toBeInTheDocument();
		expect(
			within(screen.getByRole("log", { name: "Conversation" })).queryByText("Which harness?"),
		).not.toBeInTheDocument();
	});

	it("answers a Codex structured question through the real elicitation dock instead of an empty command approval", async () => {
		const user = userEvent.setup();
		const onResolveInput = vi.fn();
		const onDecide = vi.fn();
		const snapshot = withUserInput("pending");
		const input = snapshot.items.find((item) => item.id === "input-1");
		if (!input || input.kind !== "activity") throw new Error("missing input activity");
		input.summary = codexInput.detail.message;
		input.detail = { ...codexInput.detail, inputMode: "form", schema: { ...codexInput.detail.schema, type: "object" } };
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} onResolveInput={onResolveInput} onDecide={onDecide} />);
		const dock = within(screen.getByTestId("elicitation-composer-dock"));
		expect(dock.getAllByText("Which direction should we take?").length).toBeGreaterThan(0);
		expect(dock.getByText("Use the native protocol")).toBeVisible();
		expect(dock.getByText("Keep the bridge")).toBeVisible();
		expect(screen.queryByText("The agent offered no decisions Orchestrator can present")).not.toBeInTheDocument();
		expect(screen.queryByText("Do you want to run this command?")).not.toBeInTheDocument();
		await user.click(dock.getByRole("radio", { name: /Native/ }));
		await user.click(dock.getByRole("button", { name: "Continue" }));
		expect(onResolveInput).toHaveBeenCalledExactlyOnceWith("input-1", "accept", { first_value: "Native" });
		expect(onDecide).not.toHaveBeenCalled();
		const resolved = structuredClone(snapshot);
		const answered = resolved.items.find((item) => item.id === "input-1");
		if (!answered || answered.kind !== "activity") throw new Error("missing resolved input activity");
		answered.status = "resolved";
		answered.inputResponse = { action: "accept", content: { first_value: "Native" } };
		rerender(<ChatWorkspace snapshot={resolved} onResolveInput={onResolveInput} />);
		expect(screen.queryByTestId("elicitation-composer-dock")).not.toBeInTheDocument();
		const history = within(screen.getByRole("region", { name: "Agent question history" }));
		expect(history.getByText("Which direction should we take?")).toBeVisible();
		const header = history.getByText("Direction");
		expect(header).toBeVisible();
		const field = header.parentElement;
		if (!field) throw new Error("missing answered Direction field");
		const answer = within(field).getByRole("definition");
		expect(answer).toBeVisible();
		expect(within(answer).getByText("Native").closest("[data-checked]")).toBeVisible();
		expect(within(answer).getByText("Bridge")).toHaveClass("text-passive");
		expect(history.queryByText("Use the native protocol", { exact: false })).not.toBeInTheDocument();
		expect(history.queryByText("Keep the bridge", { exact: false })).not.toBeInTheDocument();
		expect(onResolveInput).toHaveBeenCalledExactlyOnceWith("input-1", "accept", { first_value: "Native" });
	});

	it.each(["running", "completed"] as const)("keeps answered questions and feedback readable during a %s turn", async (state) => {
		const snapshot = withUserInput("resolved");
		snapshot.turns[0] = { ...snapshot.turns[0], state };
		render(<ChatWorkspace snapshot={snapshot} onResolveInput={vi.fn()} />);

		expect(screen.queryByTestId("elicitation-composer-dock")).not.toBeInTheDocument();
		expect(screen.queryByRole("group", { name: "Agent question" })).not.toBeInTheDocument();
		const history = within(screen.getByRole("region", { name: "Agent question history" }));
		await waitFor(() => expect(history.getByText("Choose a direction")).toBeVisible());
		expect(history.getByText("ACP")).toBeVisible();
		expect(history.getByText("Please tell me the worktree names first.")).toBeVisible();
		expect(history.queryByRole("radio")).not.toBeInTheDocument();
		expect(history.queryByRole("textbox")).not.toBeInTheDocument();
	});

	it("pairs a late steer with its question and keeps independent and unlinked messages", async () => {
		const snapshot = withUserInput("resolved");
		const ask = snapshot.items.find((item) => item.id === "input-1");
		if (!ask || ask.kind !== "activity") throw new AoError("CHAT_QUESTION_FIXTURE_MISSING", "missing question");
		const text = "Start at the pond.\nFinish at the bridge.";
		ask.inputResponse = { action: "accept", content: { question_0_custom: text } };
		snapshot.turns[0] = { ...snapshot.turns[0], state: "failed" };
		snapshot.items.push(
			{ ...ask, id: "input-2", requestId: "input-2", sequence: 101, detail: { ...ask.detail, message: "Which format?" }, inputResponse: { action: "accept", content: { question_0: "acp" } } },
			{ kind: "activity", id: "steer", sequence: 102, revision: 1, turnId: ask.turnId, activityKind: "system", status: "completed", summary: "Steered",
				detail: { event: "steer", text, origin: "human", clientMessageId: "input-answer:input-1" }, createdAt: ask.createdAt },
		);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} focusMessage={{ messageId: "steer", key: "answer" }} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		expect(log.querySelector('[data-chat-focus-id="steer"] .chat-question-card')).toHaveAttribute("data-chat-flash");
		expect([...log.querySelectorAll(".chat-question-card [data-checked] [data-history-value]")].map((row) => row.textContent)).toEqual([text, "ACP"]);
		expect(log.querySelector('[data-chat-focus-id="steer"] .cursor-chat-human-message')).toBeNull();

		const markers = {
			canComment: true,
			forMessage: (sequence?: number) => sequence === 102 ? { state: "unread" as const, asideIds: ["thread"], quotes: [] } : undefined,
			openMessage: vi.fn(), openThread: vi.fn(), startComment: vi.fn(),
		};
		const shared = render(<CommentMarkersContext.Provider value={markers}><ChatWorkspace snapshot={snapshot} /></CommentMarkersContext.Provider>);
		const anchor = shared.container.querySelector('[data-comment-anchor="102"][data-comment-kind="steer"]');
		expect(anchor?.querySelector("[data-history-value]")?.textContent).toBe(text);
		expect(anchor?.querySelector('[data-comment-marker="unread"]')).toBeVisible();
		const posted = { ...humanMessage(text), id: "posted", turnId: "posted", sequence: 102, revision: 0, authorName: "Robin", clientMessageId: "input-answer:input-1" };
		const message = { ...snapshot, turns: [...snapshot.turns, { id: "posted", state: "completed" as const, requestedAt: ask.createdAt }],
			items: [...snapshot.items.filter((item) => item.id !== "steer"), posted] };
		shared.rerender(<CommentMarkersContext.Provider value={markers}><ChatWorkspace snapshot={message} /></CommentMarkersContext.Provider>);
		const target = shared.container.querySelector('[data-comment-anchor="102"][data-comment-kind="user_message"]');
		expect(target?.querySelector("[data-history-value]")?.textContent).toBe(text);
		expect(target?.querySelector("[data-chat-message-author]")).toHaveTextContent("Robin");
		expect(target?.querySelector('[data-comment-marker="unread"]')).toBeVisible();
		const source = target?.querySelector('[data-find-message-id="posted"][data-chat-message-id="posted"]');
		expect(source).toHaveAttribute("data-chat-message-role", "user");
		expect(source).toHaveAttribute("data-chat-message-revision", "0");
		shared.rerender(<CommentMarkersContext.Provider value={markers}>
			<ChatWorkspace snapshot={message} annotationNavigationRequest={{ id: "excerpt", messageId: "posted", text: "at the pond", revision: 0 }} />
		</CommentMarkersContext.Provider>);
		await waitFor(() => expect(source?.querySelector("[data-chat-message-body]")).toHaveClass("chat-annotation-target"));
		const branched = { ...message, branchPoints: [{ turnId: "posted", position: 2, total: 2, previousBranchId: "first" }],
			items: message.items.map((row) => row === posted ? { ...posted, asideId: "thread" } : row) };
		shared.rerender(<CommentMarkersContext.Provider value={markers}>
			<ChatWorkspace snapshot={branched} onActivateBranch={vi.fn()} />
		</CommentMarkersContext.Provider>);
		const branch = shared.container.querySelector('[data-chat-message-id="posted"]');
		expect(branch?.querySelector("[data-chat-message-author]")).toHaveTextContent("Robin");
		expect(branch).toHaveTextContent("2 / 2");
		shared.unmount();
		expect(log.textContent?.split(text)).toHaveLength(2);

		const next = structuredClone(snapshot);
		next.turns.push({ id: "independent-turn", state: "completed", requestedAt: ask.createdAt });
		next.items.push({ ...humanMessage(text), id: "independent", turnId: "independent-turn", sequence: 103, revision: 0, clientMessageId: "another-message" });
		rerender(<ChatWorkspace snapshot={next} />);
		expect(log.querySelector('[data-chat-message-id="independent"]')).toHaveTextContent("Start at the pond.");

		const edited = structuredClone(snapshot);
		const changed = edited.items.find((item) => item.id === "steer");
		if (changed?.kind === "activity") changed.detail = { ...changed.detail, answerEdited: true, text: "Start at the bridge instead." };
		rerender(<ChatWorkspace snapshot={edited} />);
		expect(log.querySelector("[data-history-value]")?.textContent).toBe(text);
		expect(log.textContent?.split(text)).toHaveLength(2);
		expect(within(log).getByText("Start at the bridge instead.")).toBeVisible();

		const withdrawn = structuredClone(snapshot);
		const delivered = withdrawn.items.find((item) => item.id === "steer");
		if (delivered?.kind === "activity" && delivered.detail) delivered.detail.deliveredBeforeDelete = true;
		rerender(<ChatWorkspace snapshot={withdrawn} />);
		expect(within(log).getByText(/the agent took it before your delete could stop it/)).toBeVisible();
		expect(log.textContent?.split(text)).toHaveLength(2);

		const unlinked = structuredClone(snapshot);
		const steer = unlinked.items.find((item) => item.id === "steer");
		if (steer?.kind === "activity") delete steer.detail?.clientMessageId;
		rerender(<ChatWorkspace snapshot={unlinked} />);
		expect(log.textContent?.split(text)).toHaveLength(3);

		const legacy = structuredClone(snapshot);
		const question = legacy.items.find((item) => item.id === "input-1");
		if (question?.kind === "activity") delete question.inputResponse;
		rerender(<ChatWorkspace snapshot={legacy} />);
		expect(log.textContent?.split(text)).toHaveLength(2);
	});

	it("keeps an undelivered answer visible and shows it once when a retry replaces the failed turn", () => {
		const snapshot = withUserInput("resolved");
		const ask = snapshot.items.find((item) => item.id === "input-1");
		if (!ask || ask.kind !== "activity") throw new AoError("CHAT_QUESTION_FIXTURE_MISSING", "missing question");
		ask.inputResponse = { action: "accept", content: { question_0: "acp" } };
		const original: ConversationMessage = { ...humanMessage("ACP"), id: "original", turnId: "attempt", sequence: 101, revision: 0, clientMessageId: "input-answer:input-1" };
		const turn: ConversationTurn = { id: "attempt", state: "failed", failureCode: "auth_required", requestedAt: ask.createdAt };
		const failed = { ...snapshot, turns: [...snapshot.turns, turn], items: [...snapshot.items, original] };
		const { rerender } = render(<ChatWorkspace snapshot={failed} />);
		const log = screen.getByRole("log", { name: "Conversation" });
		expect(log.querySelector('[data-chat-message-id="original"]')).toHaveTextContent("ACP");
		expect(within(log).getAllByText("ACP")).toHaveLength(1);

		rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [...snapshot.turns, { ...turn, state: "running", failureCode: undefined }],
			items: [...snapshot.items, { ...original, delivery: "failed" }] }} />);
		expect(log.querySelector('[data-chat-message-id="original"]')).toHaveTextContent("ACP");

		rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [...snapshot.turns, { ...turn, state: "completed", failureCode: undefined }],
			items: [...snapshot.items, { ...original, revision: 1, text: "Use the native protocol instead." }] }} />);
		expect(log.querySelector("[data-history-answer]")).toHaveTextContent("ACP");
		expect(within(log).getByText("Use the native protocol instead.")).toBeVisible();

		const cancelled = { ...turn, state: "cancelled" as const, failureCode: undefined };
		rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [...snapshot.turns, cancelled], items: [...snapshot.items, original] }} />);
		expect(within(log).getAllByText("ACP")).toHaveLength(1);
		expect(within(log).getByText("Cancelled")).toBeVisible();

		rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: [...snapshot.turns, cancelled],
			items: [...snapshot.items, { ...original, revision: 1, text: "Use the native protocol instead." }] }} />);
		expect(log.querySelector("[data-history-answer]")).toHaveTextContent("ACP");
		const card = within(log).getByText("Cancelled").closest(".chat-question-card");
		expect(card).toContainElement(within(log).getByText("ACP"));
		expect(card).toContainElement(within(log).getByText("Use the native protocol instead."));

		const deleted = { ...ask, inputResponse: { ...ask.inputResponse, withdrawn: true } };
		rerender(<ChatWorkspace snapshot={{ ...snapshot, items: snapshot.items.map((row) => row === ask ? deleted : row) }} />);
		expect(log.querySelector("[data-history-answer]")).toHaveTextContent("ACP");
		expect(within(log).getByText("Cancelled")).toBeVisible();

		const retried = structuredClone(failed);
		retried.turns.push({ id: "retry", state: "completed", retryOfTurnId: turn.id, requestedAt: ask.createdAt });
		retried.items.push({ ...original, id: "resent", turnId: "retry", sequence: 102, clientMessageId: "input-answer:retry:1:input-1", delivery: "accepted" });
		rerender(<ChatWorkspace snapshot={retried} />);
		expect(log.querySelector("[data-history-answer]")).toHaveTextContent("ACP");
		expect(within(log).getAllByText("ACP")).toHaveLength(1);

		const worked = structuredClone(retried);
		worked.turns.find((entry) => entry.id === turn.id)!.artifacts = [{ path: "guide.md", status: "added" }];
		rerender(<ChatWorkspace snapshot={worked} />);
		expect(log.querySelector('[data-chat-message-id="original"]')).toHaveTextContent("ACP");
		expect(within(log).getAllByText("ACP")).toHaveLength(1);
	});

	it.each([["Pond loop", "Hill loop"], ["Hill loop", "Pond loop"]])("finds and quotes multi-select answers delivered as %s then %s", (first, second) => {
		const snapshot = idleSnapshot(withUserInput("resolved"));
		const ask = snapshot.items.find((item) => item.id === "input-1");
		if (!ask || ask.kind !== "activity") throw new AoError("CHAT_QUESTION_FIXTURE_MISSING", "missing question");
		const options = ["Pond loop", "Hill loop"];
		ask.detail = { schema: { properties: {
			question_0: { type: "array", description: "Which walks?", items: { anyOf: options.map((value) => ({ const: value, title: value })) } },
		} } };
		ask.inputResponse = { action: "accept", content: { question_0: [first, second] } };
		const text = `${first}; ${second}`;
		snapshot.items.push({ ...humanMessage(text), id: "route", turnId: "posted", sequence: 101, revision: 0, clientMessageId: "input-answer:input-1" });
		snapshot.turns.push({ id: "posted", state: "completed", requestedAt: ask.createdAt });
		const { container } = render(<ChatWorkspace snapshot={snapshot} />);
		const body = container.querySelector<HTMLElement>('[data-find-message-id="route"] [data-chat-message-body]')!;
		expect([...body.querySelectorAll("[data-history-value]")].map((row) => row.textContent)).toEqual(options);
		const [block] = renderedFindBlocks(body);
		expect(block.text).toBe(text);
		for (const pick of options) {
			const start = text.indexOf(pick);
			const match = findRange(block.nodes, start, start + pick.length)!;
			expect(match.toString()).toBe(pick);
			const quote = captureExcerptSnapshot(body, match, text);
			expect(quote.snapshot.sourceRange).toMatchObject({ start, end: start + pick.length });
			expect(quote.snapshot.rawText).toBe(pick);
			expect(renderedExcerptRange(body, pick, quote.snapshot)?.toString()).toBe(pick);
		}
	});

	it("keeps Find and excerpt offsets for the second answer in a delivered form", () => {
		const snapshot = idleSnapshot(withUserInput("resolved"));
		const ask = snapshot.items.find((item) => item.id === "input-1");
		if (!ask || ask.kind !== "activity") throw new AoError("CHAT_QUESTION_FIXTURE_MISSING", "missing question");
		ask.detail = { schema: { properties: {
			question_0: { type: "string", description: "First walk?\n\nStart here.", _meta: { _askUserQuestionContext: "Start here." } },
			question_0_custom: { type: "string", title: "Other" },
			question_1: { type: "string", description: "Next walk?" },
		} } };
		ask.inputResponse = { action: "accept", content: { question_0: "Pond loop", question_0_custom: "Creek loop", question_1: "Hill loop" } };
		const text = "First walk? Pond loop; Creek loop\nNext walk? Hill loop";
		snapshot.items.push({ ...humanMessage(text), id: "route", turnId: "posted", sequence: 101, revision: 1, answerEdited: false, clientMessageId: "input-answer:input-1" });
		snapshot.turns.push({ id: "posted", state: "completed", requestedAt: ask.createdAt });
		const { container, rerender } = render(<ChatWorkspace snapshot={{ ...snapshot, items: snapshot.items.filter((item) => item !== ask) }} />);
		const oldBody = container.querySelector<HTMLElement>('[data-chat-message-id="route"] [data-chat-message-body]')!;
		const [oldBlock] = renderedFindBlocks(oldBody);
		const start = text.lastIndexOf("loop");
		const prior = captureExcerptSnapshot(oldBody, findRange(oldBlock!.nodes, start, text.length)!, text);
		rerender(<ChatWorkspace snapshot={snapshot} />);
		const source = container.querySelectorAll('[data-find-message-id="route"][data-chat-message-revision="1"]');
		expect(source).toHaveLength(1);
		const body = source[0]!.querySelector<HTMLElement>("[data-chat-message-body]")!;
		const [block] = renderedFindBlocks(body);
		expect(screen.getByText("Start here.")).toBeVisible();
		expect(block?.text).toBe(text);
		const match = findRange(block!.nodes, start, text.length)!;
		const second = screen.getByText("Hill loop");
		expect(second.contains(match.startContainer)).toBe(true);
		const quote = captureExcerptSnapshot(body, match, text);
		expect(quote.snapshot.rawText).toBe("loop");
		for (const saved of [prior, quote]) {
			const restored = renderedExcerptRange(body, saved.text, saved.snapshot);
			expect(restored?.startContainer).toBe(match.startContainer);
			expect(restored?.startOffset).toBe(5);
			expect(restored?.toString()).toBe("loop");
		}
		const prompt = text.indexOf("Next walk?");
		const selection = findRange(block!.nodes, prompt, prompt + "Next walk?".length)!;
		expect(captureExcerptSnapshot(body, selection, text).snapshot.rawText).toBe("Next walk?");
		const end = text.indexOf(";");
		expect(findRange(block!.nodes, end - 4, end + 1)?.toString()).toBe("loop");
		expect(findRange(block!.nodes, end, end + "; Creek".length)?.toString()).toBe("Creek");
	});

	it("edits a delivered answer under its question using the delivery turn", async () => {
		const snapshot = idleSnapshot(withUserInput("resolved"));
		const ask = snapshot.items.find((item) => item.id === "input-1");
		if (!ask || ask.kind !== "activity") throw new AoError("CHAT_QUESTION_FIXTURE_MISSING", "missing question");
		ask.inputResponse = { action: "accept", content: { question_0: "acp" } };
		snapshot.hasMoreBefore = false;
		snapshot.items = [ask, { ...humanMessage("Which harness?: ACP"), id: "posted", turnId: "posted", sequence: 101, revision: 0,
			clientMessageId: "input-answer:input-1", editAvailable: true }];
		snapshot.turns.push({ id: "posted", state: "completed", requestedAt: ask.createdAt });
		const onEditMessage = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} focusMessage={{ messageId: "posted", key: "jump" }} />);
		const history = screen.getByRole("region", { name: "Agent question history" });
		expect(history.querySelector("[data-chat-flash]")).toHaveTextContent("ACP");
		expect(within(history).getByText("ACP").closest(".chat-question-card [data-checked]")).toBeVisible();
		await userEvent.click(within(history).getByRole("button", { name: "Copy user message" }));
		expect(writeText).toHaveBeenCalledWith("Which harness?: ACP");
		fireEvent.click(within(history).getByRole("button", { name: "Edit user message" }));
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		expect(history).toContainElement(editor);
		expect(editor).toHaveValue("Which harness?: ACP");
		fireEvent.change(editor, { target: { value: "Use the native protocol." } });
		fireEvent.click(within(history).getByRole("button", { name: "Send edited message" }));
		await waitFor(() => expect(onEditMessage).toHaveBeenCalledWith("posted", "Use the native protocol.", expect.any(String)));
	});

	it("retains the earlier reply when the agent asks another question in the same turn", () => {
		const snapshot = withUserInput("resolved");
		const pending = withUserInput("pending").items.find((item) => item.id === "input-1");
		if (!pending || pending.kind !== "activity") throw new Error("missing pending question fixture");
		snapshot.items.push({ ...pending, id: "input-2", requestId: "input-2", sequence: 101 });
		render(<ChatWorkspace snapshot={snapshot} onResolveInput={vi.fn()} />);

		expect(screen.getByTestId("elicitation-composer-dock")).toBeVisible();
		expect(within(screen.getByRole("region", { name: "Agent question history" })).getByText("Please tell me the worktree names first.")).toBeVisible();
	});

	it.each([false, true])("does not repeat a docked question in tool activity (other tools: %s)", async (withOtherTool) => {
		const snapshot = withUserInput("pending");
		snapshot.items = snapshot.items.filter((item) => item.kind === "activity" && item.activityKind === "user_input");
		snapshot.items.unshift({
			kind: "activity", id: "ask-tool", sequence: 99, revision: 0, turnId: "turn-1",
			activityKind: "mcp_tool", status: "pending", summary: "Choose a direction",
			detail: { providerToolName: "AskUserQuestion" }, createdAt: "2026-08-24T00:00:00Z",
		});
		if (withOtherTool) snapshot.items.unshift({
			kind: "activity", id: "other-tool", sequence: 98, revision: 0, turnId: "turn-1",
			activityKind: "mcp_tool", status: "completed", summary: "Inspect workspace metadata",
			detail: { providerToolName: "InspectWorkspace" }, createdAt: "2026-08-24T00:00:00Z",
		});
		render(<ChatWorkspace snapshot={snapshot} onResolveInput={vi.fn()} />);

		expect(screen.getAllByText("Choose a direction")).toHaveLength(1);
		expect(within(screen.getByTestId("elicitation-composer-dock")).getByText("Choose a direction")).toBeVisible();
		expect(within(screen.getByRole("log", { name: "Conversation" })).queryByText("Choose a direction")).not.toBeInTheDocument();
		if (withOtherTool) await waitFor(() => expect(screen.getByText("Inspect workspace metadata")).toBeVisible());
	});

	it.each(["no form", "failed tool", "other turn"])("keeps question tool activity visible for %s", async (scenario) => {
		const snapshot = withUserInput("pending");
		snapshot.items = snapshot.items.filter((item) => scenario !== "no form" && item.kind === "activity" && item.activityKind === "user_input");
		snapshot.items.unshift({
			kind: "activity", id: "ask-tool", sequence: 99, revision: 0,
			turnId: scenario === "other turn" ? "turn-2" : "turn-1",
			activityKind: "mcp_tool", status: scenario === "failed tool" ? "failed" : "pending",
			summary: "Choose a direction", detail: { providerToolName: "AskUserQuestion" },
			createdAt: "2026-08-24T00:00:00Z",
		});
		render(<ChatWorkspace snapshot={snapshot} onResolveInput={vi.fn()} />);

		await waitFor(() => expect(within(screen.getByRole("log", { name: "Conversation" })).getByText("Choose a direction")).toBeVisible());
	});

	// Claude Code woken by its own background work (a CI watch) asks between AO
	// turns: the question, its tool call and the work before it carry no turn id.
	function questionBetweenTurns() {
		const snapshot = withUserInput("pending");
		snapshot.controller = { state: "ready" };
		snapshot.turns = snapshot.turns.map((turn) => ({ ...turn, state: "completed" as const }));
		const input = snapshot.items.find((item) => item.id === "input-1");
		if (!input || input.kind !== "activity") throw new Error("missing input activity");
		input.turnId = undefined;
		input.summary = codexInput.detail.message;
		input.detail = { ...codexInput.detail, inputMode: "form", schema: { ...codexInput.detail.schema, type: "object" } };
		snapshot.items.push(
			{
				kind: "activity", id: "ci-check", sequence: 101, revision: 0,
				activityKind: "command", status: "completed", summary: "gh run list --branch feature",
				detail: { command: "gh run list --branch feature" }, createdAt: "2026-08-24T00:00:00Z",
			},
			{
				kind: "activity", id: "ask-tool", sequence: 102, revision: 0,
				activityKind: "mcp_tool", status: "pending", summary: codexInput.detail.message,
				detail: { providerToolName: "AskUserQuestion" }, createdAt: "2026-08-24T00:00:00Z",
			},
		);
		return snapshot;
	}

	it("docks a question the agent asks between turns and delivers the answer", async () => {
		const user = userEvent.setup();
		const onResolveInput = vi.fn();
		render(<ChatWorkspace snapshot={questionBetweenTurns()} onResolveInput={onResolveInput} />);

		const dock = within(screen.getByTestId("elicitation-composer-dock"));
		expect(dock.getAllByText(codexInput.detail.message).length).toBeGreaterThan(0);
		expect(within(screen.getByRole("log", { name: "Conversation" })).queryByText(codexInput.detail.message)).not.toBeInTheDocument();
		await user.click(dock.getByRole("radio", { name: /Native/ }));
		await user.click(dock.getByRole("button", { name: "Continue" }));
		expect(onResolveInput).toHaveBeenCalledExactlyOnceWith("input-1", "accept", { first_value: "Native" });
	});

	// The agent's process holding the question is gone; the next start closes it.
	// Its tool row stays, so the question is still readable. Alone, the row is not
	// folded into a "Ran N tool calls" group with the work before it.
	it.each(["stopped", "hibernated"] as const)("does not dock a question asked between turns once the agent is %s", async (state) => {
		const snapshot = questionBetweenTurns();
		snapshot.items = snapshot.items.filter((item) => item.id !== "ci-check");
		snapshot.controller = { state };
		render(<ChatWorkspace snapshot={snapshot} onResolveInput={vi.fn()} />);

		expect(screen.queryByTestId("elicitation-composer-dock")).not.toBeInTheDocument();
		await waitFor(() => expect(within(screen.getByRole("log", { name: "Conversation" })).getByText(codexInput.detail.message)).toBeVisible());
	});

	it("does not interrupt while an elicitation is open", () => {
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.turns[0] = { ...snapshot.turns[0], state: "running" };
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);
		snapshot.items.push({
			kind: "activity",
			id: "input-1",
			sequence: 100,
			revision: 1,
			turnId: "turn-1",
			activityKind: "user_input",
			status: "pending",
			summary: "Choose a direction",
			requestId: "input-1",
			detail: { inputMode: "form", message: "Choose a direction" },
			createdAt: "2026-08-24T00:00:00Z",
		});
		render(<ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} />);
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), {
			key: "Escape",
		});
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it("does not interrupt while a menu is open", () => {
		const onInterrupt = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.turns[0] = { ...snapshot.turns[0], state: "running" };
		snapshot.items = snapshot.items.filter(
			(item) =>
				!(
					item.kind === "activity" &&
					item.activityKind === "approval" &&
					item.status === "pending"
				),
		);
		render(<ChatWorkspace snapshot={snapshot} onInterrupt={onInterrupt} />);
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-state", "open");
		document.body.appendChild(menu);
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), {
			key: "Escape",
		});
		expect(onInterrupt).not.toHaveBeenCalled();
		menu.remove();
	});

	it("moves a pending approval into the chat composer", async () => {
		const user = userEvent.setup();
		const onDecide = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "approval-1",
			sequence: 99,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "Run command",
			requestId: "approval-1",
			decisions: [
				{ id: "deny", label: "Deny", kind: "reject_once" },
				{ id: "allow_once", label: "Allow Once", kind: "allow_once" },
				{
					id: "always_allow",
					label: "Always Allow",
					kind: "allow_always",
				},
			],
			detail: { command: "npm test" },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={onDecide} onInterrupt={vi.fn()} />);

		expect(screen.getByRole("alert")).toHaveTextContent("The agent is waiting for your decision.");
		expect(screen.getByText("Do you want to run this command?")).toBeInTheDocument();
		expect(screen.queryByText("Waiting for your decision")).not.toBeInTheDocument();
		expect(screen.getAllByTestId("live-working-label")).toHaveLength(1);
		expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^\d+[smh]/);
		const approval = screen.getByRole("group", {
			name: "Do you want to run this command?",
		});
		const composer = approval.closest("form");
		expect(composer).toHaveClass("cursor-chat-composer");
		expect(composer).not.toHaveClass("border");
		expect(screen.getByRole("log", { name: "Conversation" })).not.toContainElement(approval);
		expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
		expect(within(approval).queryByText("Terminal")).not.toBeInTheDocument();
		expect(within(approval).getByRole("button", { name: /Deny/ })).toHaveTextContent("DenyEsc");
		expect(within(approval).getByRole("button", { name: /Allow once/ })).toBeInTheDocument();
		expect(
			within(approval).getByRole("button", {
				name: "More approval options",
			}),
		).toBeInTheDocument();
		expect(within(approval).queryByRole("button", { name: "Allow Once" })).not.toBeInTheDocument();
		expect(
			within(approval).queryByRole("button", { name: "Always Allow" }),
		).not.toBeInTheDocument();
		expect(within(approval).queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
		await user.click(
			within(approval).getByRole("button", {
				name: "More approval options",
			}),
		);
		await user.keyboard("{Escape}");
		expect(onDecide).not.toHaveBeenCalled();

		approval.focus();
		expect(fireEvent.keyDown(approval, { key: "Enter", repeat: true })).toBe(false);
		expect(onDecide).not.toHaveBeenCalled();
		fireEvent.keyDown(approval, { key: "Enter" });
		expect(onDecide).toHaveBeenCalledWith("approval-1", "allow_once");
		fireEvent.keyDown(approval, { key: "Escape" });
		expect(onDecide).toHaveBeenCalledWith("approval-1", "deny");
		onDecide.mockClear();

		const deny = within(approval).getByRole("button", { name: /Deny/ });
		deny.focus();
		expect(fireEvent.keyDown(deny, { key: "Enter", repeat: true })).toBe(false);
		expect(onDecide).not.toHaveBeenCalled();
		await user.keyboard("{Enter}");
		expect(onDecide).toHaveBeenCalledWith("approval-1", "deny");
		onDecide.mockClear();

		document.body.focus();
		fireEvent.keyDown(window, { key: "Enter" });
		expect(onDecide).not.toHaveBeenCalled();

		await user.click(within(approval).getByRole("button", { name: /Allow once/ }));
		expect(onDecide).toHaveBeenCalledWith("approval-1", "allow_once");

		await user.click(
			within(approval).getByRole("button", {
				name: "More approval options",
			}),
		);
		await user.click(screen.getByRole("menuitem", { name: "Always allow this command" }));
		expect(onDecide).toHaveBeenCalledWith("approval-1", "always_allow");
	});

	it("shows an unbound pending approval in the composer", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter((item) => item.kind !== "activity" || item.status !== "pending");
		snapshot.items.push({
			kind: "activity",
			id: "approval-unbound",
			sequence: 100,
			revision: 1,
			activityKind: "approval",
			status: "pending",
			summary: "Run command",
			requestId: "0",
			decisions: [
				{ id: "cancel", label: "Cancel", kind: "reject_once" },
				{ id: "accept", label: "Approve", kind: "allow_once" },
			],
			detail: { command: "touch /tmp/marker" },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={vi.fn()} onInterrupt={vi.fn()} />);

		const approval = screen.getByRole("group", {
			name: "Do you want to run this command?",
		});
		expect(approval.closest("form")).toHaveClass("cursor-chat-composer");
		expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
	});

	it("uses ACP edit metadata and semantic kinds instead of guessing opaque labels", () => {
		const onDecide = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "approval-edit",
			sequence: 101,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "Write marker.txt",
			requestId: "opaque-request",
			decisions: [
				{ id: "option-a", label: "Einmal", kind: "allow_once" },
				{ id: "option-b", label: "Nein", kind: "reject_once" },
				{ id: "option-c", label: "Immer", kind: "allow_always" },
			],
			detail: { subjectKind: "file_change", toolKind: "edit" },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={onDecide} onInterrupt={vi.fn()} />);

		expect(screen.getByText("Do you want to allow these file changes?")).toBeInTheDocument();
		expect(screen.queryByText("Do you want to run this command?")).not.toBeInTheDocument();
		const approval = screen.getByRole("group", {
			name: "Do you want to allow these file changes?",
		});
		approval.focus();
		fireEvent.keyDown(approval, { key: "Enter" });
		expect(onDecide).toHaveBeenCalledWith("opaque-request", "option-a");
	});

	it("keeps each answer's own wording when a question offers several options of one kind", async () => {
		const user = userEvent.setup();
		const onDecide = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "approval-question",
			sequence: 102,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "What topic or content would you like the 10 lines written about?",
			requestId: "question-request",
			decisions: [
				{ id: "1", label: "A 10-line bio for your portfolio", kind: "allow_once" },
				{ id: "2", label: "10 lines of code", kind: "allow_once" },
				{ id: "3", label: "A general 10-line poem", kind: "allow_once" },
			],
			detail: { subjectKind: "mcp_tool" },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={onDecide} onInterrupt={vi.fn()} />);

		const approval = screen.getByRole("group", { name: "Do you want to use this tool?" });
		expect(within(approval).queryByRole("button", { name: /Allow once/ })).not.toBeInTheDocument();
		for (const label of [/A 10-line bio for your portfolio/, /10 lines of code/, /A general 10-line poem/]) {
			expect(within(approval).getByRole("button", { name: label })).toBeInTheDocument();
		}
		await user.click(within(approval).getByRole("button", { name: /A general 10-line poem/ }));
		expect(onDecide).toHaveBeenCalledWith("question-request", "3");
	});

	it("asks a plan exit with the plan and the agent's own options, not as a command", async () => {
		const user = userEvent.setup();
		const onDecide = vi.fn();
		const onSessionLinkOpen = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "approval-plan",
			sequence: 102,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "Ready to code?",
			requestId: "plan-request",
			decisions: [
				{ id: "acceptEdits", label: "Yes, and auto-accept edits", kind: "allow_always" },
				{ id: "default", label: "Yes, and manually approve edits", kind: "allow_once" },
				{ id: "plan", label: "No, keep planning", kind: "reject_once" },
			],
			detail: { toolKind: "switch_mode", input: { plan: "## Plan\n\n1. Update the approval card\n2. Set up ao://settings/connectors" } },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={onDecide} onSessionLinkOpen={onSessionLinkOpen} onInterrupt={vi.fn()} />);

		const approval = screen.getByRole("group", { name: "Ready to code?" });
		expect(within(approval).getByText("Ready to code?")).toBeInTheDocument();
		expect(within(approval).getByText("Update the approval card")).toBeInTheDocument();
		expect(within(approval).queryByText("Do you want to run this command?")).not.toBeInTheDocument();
		expect(within(approval).getByRole("button", { name: "Copy plan" })).toBeInTheDocument();
		expect(within(approval).getByRole("button", { name: /No, keep planning/ })).toBeInTheDocument();
		await user.click(within(approval).getByRole("link", { name: /settings/i }));
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://settings/connectors");
		await user.click(within(approval).getByRole("button", { name: /Yes, and manually approve edits/ }));
		expect(onDecide).toHaveBeenCalledWith("plan-request", "default");
	});

	it("requires an explicit click for decisions without a semantic kind", () => {
		const onDecide = vi.fn();
		const snapshot = structuredClone(chatFixture);
		snapshot.items.push({
			kind: "activity",
			id: "approval-unknown",
			sequence: 102,
			revision: 1,
			turnId: "turn-2",
			activityKind: "approval",
			status: "pending",
			summary: "Unknown provider decision",
			requestId: "unknown-request",
			decisions: [
				{
					id: "acceptWithDifferentSemantics",
					label: "acceptWithDifferentSemantics",
				},
				{ id: "cancel", label: "Cancel", kind: "reject_once" },
			],
			detail: { subjectKind: "command" },
			createdAt: "2026-08-08T00:00:00Z",
		});

		render(<ChatWorkspace snapshot={snapshot} onDecide={onDecide} onInterrupt={vi.fn()} />);

		const approval = screen.getByRole("group", {
			name: "Do you want to run this command?",
		});
		expect(within(approval).queryByRole("button", { name: /Allow once/ })).not.toBeInTheDocument();
		const providerDecision = within(approval).getByRole("button", {
			name: "acceptWithDifferentSemantics",
		});

		approval.focus();
		fireEvent.keyDown(approval, { key: "Enter" });
		expect(onDecide).not.toHaveBeenCalled();

		fireEvent.click(providerDecision);
		expect(onDecide).toHaveBeenCalledWith("unknown-request", "acceptWithDifferentSemantics");
	});

	it.each([
		["accept", "Approved"],
		["acceptWithExecpolicyAmendment", "Approved and remembered"],
		["cancel", "Cancelled"],
	] as const)("keeps a resolved %s approval compact and explicit", (decision, label) => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = [
			{
				kind: "activity",
				id: "approval-resolved-1",
				sequence: 99,
				revision: 2,
				turnId: "turn-2",
				activityKind: "approval",
				status: "resolved",
				summary: "Run gh pr create --base main --head ao/example",
				requestId: "approval-resolved-1",
				detail: { decision },
				createdAt: "2026-08-08T00:00:00Z",
			},
		];

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByText(label)).toBeInTheDocument();
		expect(screen.getByText("Run gh pr create --base main --head ao/example")).toBeInTheDocument();
		expect(screen.queryByText(/req approval-resolved-1/)).not.toBeInTheDocument();
		expect(
			screen.queryByText("Already answered. This card is kept for the record."),
		).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
	});

	it("uses the preserved semantic kind for an opaque resolved decision", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = [
			{
				kind: "activity",
				id: "approval-resolved-opaque",
				sequence: 99,
				revision: 2,
				turnId: "turn-2",
				activityKind: "approval",
				status: "resolved",
				summary: "Opaque provider decision",
				requestId: "approval-resolved-opaque",
				decisions: [{ id: "option-b", label: "Nein", kind: "reject_once" }],
				detail: { decision: "option-b" },
				createdAt: "2026-08-08T00:00:00Z",
			},
		];

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByText("Cancelled")).toBeInTheDocument();
		expect(screen.queryByText("Resolved")).not.toBeInTheDocument();
	});

	it("does not describe an expired approval as approved", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = [
			{
				kind: "activity",
				id: "approval-expired-1",
				sequence: 99,
				revision: 2,
				turnId: "turn-2",
				activityKind: "approval",
				status: "failed",
				summary: "Run npm test",
				requestId: "approval-expired-1",
				createdAt: "2026-08-08T00:00:00Z",
			},
		];

		render(<ChatWorkspace snapshot={snapshot} />);

		expect(screen.getByText("Approval expired")).toBeInTheDocument();
		expect(screen.queryByText("Approved")).not.toBeInTheDocument();
	});

	it("lets readers select conversation text", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);

		expect(screen.getByRole("log", { name: "Conversation" })).toHaveClass("select-text");
		expect(screen.getByTestId("chat-timeline")).toHaveStyle({ contain: "layout paint" });
	});

	it("routes rendered message links through the session link handler", async () => {
		const user = userEvent.setup();
		const snapshot = structuredClone(chatFixtureSettled);
		const message = snapshot.items.find(
			(item): item is ConversationMessage => item.kind === "message" && item.role === "assistant",
		);
		if (!message) throw new Error("fixture has no assistant message");
		message.text = "Open the [local preview](http://localhost:5173).";
		const onLinkOpen = vi.fn();

		render(<ChatWorkspace snapshot={snapshot} onLinkOpen={onLinkOpen} />);
		await user.click(screen.getByRole("link", { name: "local preview" }));

		expect(onLinkOpen).toHaveBeenCalledWith("http://localhost:5173");
	});

	it.each([
		["human", "user"],
		["automation", "user"],
		["daemon", "user"],
		["provider", "assistant"],
	] as const)("activates session links from %s messages", async (origin, role) => {
		const snapshot = structuredClone(chatFixtureSettled);
		const template = snapshot.items.find((item): item is ConversationMessage => item.kind === "message");
		if (!template) throw new Error("fixture has no message");
		snapshot.items = [{ ...template, id: `link-${origin}`, origin, role, text: "ao://sessions/project/session", streaming: false }];
		const onSessionLinkOpen = vi.fn();
		const { container } = render(<ChatWorkspace snapshot={snapshot} onSessionLinkOpen={onSessionLinkOpen} />);
		const user = userEvent.setup();
		const disclosure = container.querySelector<HTMLButtonElement>(".cursor-chat-origin-message button");
		if (disclosure) await user.click(disclosure);
		await user.click(screen.getByRole("link"));
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
	});

	it("offers real recovery actions when the controller stops", async () => {
		const user = userEvent.setup();
		const resume = vi.fn();
		const openShell = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixtureSettled,
					controller: { state: "stopped" },
				}}
				onResumeAgent={resume}
				onOpenShell={openShell}
			/>,
		);

		expect(screen.getByRole("alert")).toHaveTextContent("The agent controller stopped");
		// It hangs on the chat box, where the user was about to write, not across the top.
		expect(screen.getByRole("alert").closest(".chat-composer-band-tray")).not.toBeNull();
		expect(screen.getByText("The controller is not connected")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Resume agent" }));
		await user.click(screen.getByRole("button", { name: "Open shell" }));
		expect(resume).toHaveBeenCalledOnce();
		expect(openShell).toHaveBeenCalledOnce();
	});

	it("shows no stopped notice when the chat box is hidden", () => {
		render(<ChatWorkspace snapshot={{ ...chatFixtureSettled, controller: { state: "stopped" } }} onResumeAgent={vi.fn()} hideComposer />);

		// A bot's setup hides the chat box, and what blocks the chat goes with it.
		// It stays in the hidden chat box, so it is back as soon as the box is.
		expect(screen.getByText("The agent controller stopped")).not.toBeVisible();
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
	});

	// #7759: the controller died mid-turn, so the durable turn is still "running" — but
	// the stopped banner owns that state. The live row with its spinner and elapsed
	// timer must go, or it would keep counting for hours next to a stopped controller.
	it("never shows the stopped banner and the live turn spinner together", async () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter(
			(item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"),
		);
		const view = render(<ChatWorkspace snapshot={snapshot} onResumeAgent={vi.fn()} onOpenShell={vi.fn()} />);
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();

		// The controller dies mid-turn; no turn-end event follows it.
		view.rerender(
			<ChatWorkspace snapshot={{ ...snapshot, controller: { state: "stopped" } }} onResumeAgent={vi.fn()} onOpenShell={vi.fn()} />,
		);
		expect(screen.getByRole("alert")).toHaveTextContent("The agent controller stopped");
		// The live row fades out as the turn settles (LIVE_ROW_EXIT_MS), then it is gone.
		await waitFor(() => expect(screen.queryByTestId("live-working-timer")).not.toBeInTheDocument());
		expect(screen.queryByTestId("response-spinner")).not.toBeInTheDocument();
	});

	// #6064: a reviewer whose controller died mid-turn spun "Working for…" forever.
	it("settles a running turn with an unknown outcome once the controller stops", async () => {
		const user = userEvent.setup();
		const resume = vi.fn();
		const openShell = vi.fn();
		const live = structuredClone(chatFixture);
		live.items = live.items.filter(
			(item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"),
		);
		expect(live.turns.some((turn) => turn.state === "running")).toBe(true);

		render(
			<ChatWorkspace
				snapshot={{ ...live, controller: { state: "stopped" } }}
				onResumeAgent={resume}
				onOpenShell={openShell}
				onInterrupt={vi.fn()}
				onRollback={vi.fn()}
			/>,
		);

		expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument();
		expect(screen.queryByTestId("response-spinner")).not.toBeInTheDocument();
		expect(screen.getByText("The agent stopped before this turn finished")).toBeInTheDocument();
		const unknownOutcome = document.querySelector<HTMLElement>('[data-turn-outcome="unknown"]');
		expect(unknownOutcome).not.toBeNull();
		// The daemon still holds the turn open, so neither stop nor rollback would be honoured.
		// Earlier settled turns may keep their own rollback, so look only at this outcome.
		expect(screen.queryByRole("button", { name: "Stop turn" })).not.toBeInTheDocument();
		expect(within(unknownOutcome as HTMLElement).queryByRole("button", { name: "Roll back to here" })).not.toBeInTheDocument();
		// The earlier turn keeps its rollback, but the daemon refuses it while this turn is open.
		const rollbacks = screen.getAllByRole("button", { name: "Roll back to here" });
		expect(rollbacks.length).toBeGreaterThan(0);
		// aria-disabled, so each stays focusable and its tooltip reachable.
		for (const rollback of rollbacks) expect(rollback).toHaveAttribute("aria-disabled", "true");
		await user.click(screen.getByRole("button", { name: "Resume agent" }));
		await user.click(screen.getByRole("button", { name: "Open shell" }));
		expect(resume).toHaveBeenCalledOnce();
		expect(openShell).toHaveBeenCalledOnce();
	});

	it("does not dress a stopped opening turn as live again", () => {
		const opening = structuredClone(chatFixture);
		const first = { ...opening.turns[0]!, state: "running" as const, completedAt: undefined };
		opening.turns = [first];
		opening.items = opening.items.filter((item) => item.turnId === first.id);

		render(
			<ChatWorkspace
				snapshot={{ ...opening, controller: { state: "stopped" } }}
				openingStartedAt={first.requestedAt}
				onResumeAgent={vi.fn()}
			/>,
		);

		expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument();
		expect(screen.queryByTestId("response-spinner")).not.toBeInTheDocument();
		expect(screen.getByText("The agent stopped before this turn finished")).toBeInTheDocument();
	});

	it("keeps a running turn live while a stopped controller is only handing off", () => {
		const live = structuredClone(chatFixture);
		live.items = live.items.filter(
			(item) => !(item.kind === "activity" && item.activityKind === "approval" && item.status === "pending"),
		);

		render(<ChatWorkspace snapshot={{ ...live, controller: { state: "stopped" } }} controllerTransitioning />);

		expect(screen.getAllByTestId("live-working-label")).toHaveLength(1);
		expect(screen.queryByText("The agent stopped before this turn finished")).not.toBeInTheDocument();
	});

	describe("a turn that settles while its chat is kept alive hidden", () => {
		// Hours ago, like a chat left in the background and opened again.
		const startedAt = Date.now() - 4 * 3_600_000;
		const at = (seconds: number) => new Date(startedAt + seconds * 1000).toISOString();
		// The reader left mid-turn, between steps, so the row said "Thinking". The
		// reply came later, and the provider never closed its thinking rows.
		const turnSnapshot = (state: "running" | "completed"): ConversationSnapshot => {
			const base = structuredClone(chatFixtureSettled);
			const message = (id: string, sequence: number, role: "user" | "assistant", text: string, second: number): ConversationMessage => ({
				kind: "message", id, turnId: "turn-late", sequence, revision: 0, role, origin: role === "user" ? "human" : "provider",
				text, content: [], streaming: false, createdAt: at(second), ...(role === "user" ? { delivery: "accepted" as const } : {}),
			});
			const step = (id: string, sequence: number, activityKind: "reasoning" | "file_change", status: "running" | "completed", second: number): ConversationActivity => ({
				kind: "activity", id, turnId: "turn-late", sequence, revision: 0, activityKind, status,
				summary: activityKind === "reasoning" ? "Reasoning" : "Created report.py",
				...(activityKind === "file_change" ? { detail: { files: [{ path: "report.py", status: "added" as const, additions: 12, deletions: 0 }] } } : {}),
				createdAt: at(second),
			});
			const next = base.latestSequence;
			return {
				...base,
				controller: { state: state === "running" ? "busy" : "ready" },
				latestSequence: state === "running" ? next + 4 : next + 5,
				turns: [...base.turns, {
					id: "turn-late", state, providerTurnId: "provider-late", requestedAt: at(0), startedAt: at(0),
					...(state === "completed" ? { completedAt: at(130), diff: { files: [{ path: "report.py", additions: 12, deletions: 0, status: "added" as const }] } } : {}),
				}],
				items: [
					...base.items,
					message("late-ask", next + 1, "user", "Write the report script", 0),
					step("late-think-1", next + 2, "reasoning", "running", 20),
					step("late-file", next + 3, "file_change", "completed", 40),
					step("late-think-2", next + 4, "reasoning", "running", 60),
					...(state === "completed" ? [message("late-answer", next + 5, "assistant", "The report script is ready.", 128)] : []),
				],
			};
		};
		const shown = (mode: "visible" | "hidden", snapshot: ConversationSnapshot) => (
			<Activity mode={mode}>
				<ChatWorkspace snapshot={snapshot} onRollback={vi.fn()} onOpenFiles={vi.fn()} />
			</Activity>
		);

		it.each([
			["settled while hidden", true],
			["settled in the render that shows it", false],
		] as const)("drops the live row once shown again: %s", async (_case, settleWhileHidden) => {
			const running = turnSnapshot("running");
			const settled = turnSnapshot("completed");
			const view = render(shown("visible", running));
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Thinking·4h/);
			expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^4h/);

			view.rerender(shown("hidden", running));
			if (settleWhileHidden) view.rerender(shown("hidden", settled));
			view.rerender(shown("visible", settled));

			expect(await screen.findByText("1 File Changed")).toBeInTheDocument();
			await waitFor(() => expect(screen.queryByTestId("live-working-label")).not.toBeInTheDocument());
			expect(document.querySelector("[data-turn-live-row]")).toBeNull();
		});

		it("keeps the live row while the turn is still running when shown again", async () => {
			const running = turnSnapshot("running");
			const view = render(shown("visible", running));
			view.rerender(shown("hidden", running));
			view.rerender(shown("visible", running));
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 300));
			});
			expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Thinking·4h/);
			expect(screen.getByTestId("live-working-timer")).toHaveTextContent(/^4h/);
			expect(screen.queryByText("1 File Changed")).not.toBeInTheDocument();
		});

		it("fades the live row out and removes it when the turn settles in view", async () => {
			const view = render(shown("visible", turnSnapshot("running")));
			view.rerender(shown("visible", turnSnapshot("completed")));
			// Still in the DOM for its fade, then gone.
			expect(document.querySelector("[data-turn-live-row]")).not.toBeNull();
			await waitFor(() => expect(document.querySelector("[data-turn-live-row]")).toBeNull());
			expect(screen.getByText("1 File Changed")).toBeInTheDocument();
		});

		it.each([false, true])("shows the turn's changed files in a session chat but never in a bot's chat (bubbles %s)", (bubbles) => {
			const chat = (bot: boolean) => (
				<HideTurnChanges.Provider value={bot}>
					<BubbleReplies.Provider value={bubbles}>
						<ChatWorkspace snapshot={turnSnapshot("completed")} onRollback={vi.fn()} onOpenFiles={vi.fn()} />
					</BubbleReplies.Provider>
				</HideTurnChanges.Provider>
			);
			const turnStack = () => screen.getByText("The report script is ready.").closest(".relative.flex-col.gap-2\\.5")!;
			const session = render(chat(false));
			const card = bubbles ? document.querySelector("[data-turn-changes]")! : screen.getByText("1 File Changed").closest(".rounded-lg")!;
			expect(card).toBeInTheDocument();
			expect(turnStack().lastElementChild).toBe(card);
			const sessionChildren = turnStack().childElementCount;
			session.unmount();

			render(chat(true));
			expect(screen.queryByText("1 File Changed")).not.toBeInTheDocument();
			expect(document.querySelector("[data-turn-changes]")).toBeNull();
			expect(screen.getByText("Write the report script")).toBeInTheDocument();
			// Nothing stands where the card was: the turn ends on its reply's own rows.
			expect(turnStack().childElementCount).toBe(sessionChildren - 1);
			expect(turnStack().lastElementChild).not.toBeEmptyDOMElement();
		});

		// A cached copy, still live, caught up as the chat opens (a bot's chat switched
		// back to after its reply landed): the turn settles before the reader saw it run.
		it("lands a turn that settled as the chat opened without sliding its rows or fading the live row", async () => {
			const original = Element.prototype.animate;
			const animate = vi.fn(function (this: Element, _frames: Keyframe[] | PropertyIndexedKeyframes | null) {
				return { cancel: vi.fn(), finished: Promise.resolve() } as unknown as Animation;
			});
			Element.prototype.animate = animate as unknown as typeof Element.prototype.animate;
			try {
				const view = render(shown("visible", turnSnapshot("running")));
				view.rerender(shown("visible", turnSnapshot("completed")));
				await waitFor(() => expect(document.querySelector("[data-turn-live-row]")).toBeNull());
				const settleMotion = animate.mock.contexts.filter((element, call) => {
					const frames = animate.mock.calls[call]?.[0];
					const slides = Array.isArray(frames) && frames.some((frame) => String(frame.transform ?? "").startsWith("translateY"));
					return slides || (element as Element).hasAttribute("data-turn-live-row");
				});
				expect(settleMotion).toHaveLength(0);
				expect(within(screen.getByRole("log")).getByText("The report script is ready.")).toBeInTheDocument();
			} finally {
				Element.prototype.animate = original;
			}
		});
	});

	it.each([
		["codex", false],
		["opencode", true],
	] as const)("on a refused %s login, asks for a sign-in and keeps Resume agent only where the daemon cannot see one: %s", (harness, keepsResume) => {
		const stopped = { ...chatFixtureSettled, harness, controller: { state: "stopped" as const } };
		const view = (account: ConversationSnapshot["account"]) => (
			<QueryClientProvider client={new QueryClient()}>
				<ChatWorkspace snapshot={{ ...stopped, account }} onResumeAgent={vi.fn()} onOpenShell={vi.fn()} />
			</QueryClientProvider>
		);
		const { rerender } = render(view({ authenticationState: "required", reauthRequiredAt: "2026-08-03T00:00:00Z" }));
		expect(screen.getByRole("button", { name: "Log in again" })).toBeInTheDocument();
		expect(Boolean(screen.queryByRole("button", { name: "Resume agent" }))).toBe(keepsResume);
		expect(screen.getByLabelText("Message the agent")).toHaveAccessibleDescription(keepsResume ? "The controller is not connected" : "Log in to continue");

		rerender(view({ authenticationState: "authenticated" }));
		expect(screen.queryByRole("button", { name: "Log in again" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Resume agent" })).toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent")).toHaveAccessibleDescription("The controller is not connected");
	});

	it("opens an archived chat as an ordinary one, without restoring it", async () => {
		const restore = vi.fn();
		const send = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, sessionId: "archived-open", controller: { state: "stopped" } }}
				session={{ ...chatSession, id: "archived-open", isTerminated: true }}
				onResumeAgent={restore}
				onSend={send}
				onOpenShell={vi.fn()}
			/>,
		);

		// No archived banner, no Restore or Resume, no shell in a worktree that may be gone.
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText("Session terminated")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Restore session" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open shell" })).not.toBeInTheDocument();
		const composer = screen.getByRole("combobox", { name: "Message the agent" });
		expect(composer).toHaveAttribute("contenteditable", "true");
		expect(composer).toHaveAccessibleDescription("Send a message to restore this session");

		// Typing is not sending: nothing restores yet.
		await typeInLexicalEditor(composer, "pick this back up");
		expect(restore).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it("offers Retry update for a failed version switch, but not on an archived chat", () => {
		const resume = vi.fn();
		const view = (isTerminated: boolean) => (
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, sessionId: "stale-archived", controller: { state: "stopped" } }}
				session={{ ...chatSession, id: "stale-archived", isTerminated, staleBinary: { version: "2.1.0", since: "2026-11-23T11:00:00Z", switchFailedAt: "2026-11-23T12:00:00Z" } }}
				onResumeAgent={resume}
			/>
		);
		const { rerender } = render(view(false));
		expect(screen.getByRole("button", { name: /Retry update/ })).toBeInTheDocument();

		// Retrying would restore the archived session and start its agent.
		rerender(view(true));
		expect(screen.queryByRole("button", { name: /Retry update/ })).not.toBeInTheDocument();
		expect(resume).not.toHaveBeenCalled();
	});

	it("sends from an archived chat once, and shows the restore in the composer while it runs", async () => {
		const user = userEvent.setup();
		const restore = vi.fn();
		const send = vi.fn().mockResolvedValue(undefined);
		const view = (resumingAgent: boolean, isTerminated = true, controller: "stopped" | "ready" = "stopped") => (
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, sessionId: "archived-send", controller: { state: controller } }}
				session={{ ...chatSession, id: "archived-send", isTerminated }}
				onResumeAgent={restore}
				onSend={send}
				resumingAgent={resumingAgent}
			/>
		);
		const { rerender } = render(view(false));
		const composer = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(composer, "continue from here");
		await user.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(send.mock.calls[0]?.[0]).toBe("continue from here");
		// The surface's send restores; the chat itself never asks for one.
		expect(restore).not.toHaveBeenCalled();

		// While the send's restore runs the composer says so and shimmers, and typing goes on.
		rerender(view(true));
		expect(composer).toHaveAccessibleDescription("Restoring session");
		expect(document.querySelector(".cursor-chat-composer")).toHaveAttribute("data-starting");
		expect(composer).toHaveAttribute("contenteditable", "true");
		// The session turns live before its agent is back: still one restore.
		rerender(view(true, false));
		expect(composer).toHaveAccessibleDescription("Restoring session");
		// No agent banner flashes above the chat meanwhile.
		expect(screen.queryByText("Waking agent…")).not.toBeInTheDocument();
		expect(screen.queryByText("Resuming…")).not.toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		// The restore ends once the agent is back.
		rerender(view(false, false, "ready"));
		expect(composer).toHaveAccessibleDescription("Ask anything, / for skills, @ for context");
		expect(document.querySelector(".cursor-chat-composer")).not.toHaveAttribute("data-starting");
		expect(send).toHaveBeenCalledOnce();
	});

	it("does not carry an archived chat's restore over to the next session shown in the same workspace", () => {
		const view = (id: string, isTerminated: boolean, resumingAgent: boolean) => (
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, sessionId: id, controller: { state: "stopped" } }}
				session={{ ...chatSession, id, isTerminated }}
				onResumeAgent={vi.fn()}
				onSend={vi.fn()}
				resumingAgent={resumingAgent}
			/>
		);
		const { rerender } = render(view("archived-first", true, false));
		// Another, live session whose agent is resuming: an ordinary resume, not a restore.
		rerender(view("live-next", false, true));
		expect(screen.getByRole("combobox", { name: "Message the agent" })).not.toHaveAccessibleDescription("Restoring session");
	});

	it("gives the draft back with the reason when the archived chat cannot be restored", async () => {
		const user = userEvent.setup();
		const send = vi.fn()
			.mockRejectedValueOnce(Object.assign(new Error("Workspace restore failed"), { code: "SESSION_RESTORE_FAILED" }))
			.mockResolvedValue(undefined);
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, sessionId: "archived-refused", controller: { state: "stopped" } }}
				session={{ ...chatSession, id: "archived-refused", isTerminated: true }}
				onResumeAgent={vi.fn()}
				onSend={send}
			/>,
		);
		const composer = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(composer, "try again later");
		await user.click(screen.getByRole("button", { name: "Send message" }));

		await screen.findByText("Workspace restore failed");
		await waitFor(() => expect(composer).toHaveTextContent("try again later"));
		expect(composer).toHaveAttribute("contenteditable", "true");

		// Sending again retries the restore with the same text.
		await user.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(send.mock.calls[1]?.[0]).toBe("try again later");
	});

	it("does not wait for a reconnect on a terminated session", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, controller: { state: "stopped" } }}
				session={{ ...chatSession, isTerminated: true, statusReadiness: "checking" }}
				onResumeAgent={vi.fn()}
			/>,
		);

		expect(screen.queryByText("Reconnecting to the agent…")).not.toBeInTheDocument();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true");
	});

	it("lets the user type while the daemon is still checking the session", () => {
		const stopped = { ...chatFixtureSettled, controller: { state: "stopped" as const } };
		const view = render(
			<ChatWorkspace
				snapshot={stopped}
				session={{ ...chatSession, statusReadiness: "checking" }}
				onResumeAgent={vi.fn()}
				onOpenShell={vi.fn()}
			/>,
		);

		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText("Reconnecting to the agent…")).not.toBeInTheDocument();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true");
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
		expect(screen.queryByText("The controller is not connected")).not.toBeInTheDocument();

		// Once the check fails for good, the real recovery actions come back.
		view.rerender(
			<ChatWorkspace
				snapshot={stopped}
				session={{ ...chatSession, statusReadiness: "unavailable" }}
				onResumeAgent={vi.fn()}
				onOpenShell={vi.fn()}
			/>,
		);
		expect(screen.getByRole("alert")).toHaveTextContent("The agent controller stopped");
		expect(screen.getByRole("button", { name: "Resume agent" })).toBeInTheDocument();
	});

	it("keeps a sleeping conversation usable without exposing wake controls", async () => {
		const user = userEvent.setup();
		const resume = vi.fn();
		const send = vi.fn();
		const sessionId = "hibernated-chat-test";
		writeChatComposerText(sessionId, "Continue");
		const snapshot = { ...chatFixtureSettled, sessionId, controller: { state: "hibernated" as const } };
		const view = render(
			<ChatWorkspace
				snapshot={snapshot}
				onResumeAgent={resume}
				onSend={send}
			/>,
		);

		expect(screen.queryByText("Agent hibernated")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Wake agent" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
		expect(screen.getAllByText(/Check the worktree state/).length).toBeGreaterThan(0);
		const composer = screen.getByRole("combobox", { name: "Message the agent" });
		expect(composer).toHaveAttribute("contenteditable", "true");
		await waitFor(() => expect(composer).toHaveTextContent("Continue"));
		expect(resume).not.toHaveBeenCalled();

		await typeInLexicalEditor(composer, " this work");
		expect(resume).not.toHaveBeenCalled();
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, controller: { state: "stopped" } }} onResumeAgent={resume} onSend={send} resumingAgent resumeError="resume agent error" />);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		expect(screen.queryByText("resume agent error")).not.toBeInTheDocument();
		expect(composer).toHaveAttribute("contenteditable", "true");
		await user.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(send.mock.calls[0]?.[0]).toBe("Continue this work");
		expect(resume).not.toHaveBeenCalled();

		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, controller: { state: "stopped" } }} onResumeAgent={resume} />);
		expect(screen.getByRole("alert")).toHaveTextContent("The agent controller stopped");
		expect(screen.getByRole("button", { name: "Resume agent" })).toBeInTheDocument();
	});

	it("does not race view activation when hibernation arrives after a draft edit", async () => {
		const resume = vi.fn(async () => undefined);
		const snapshot = { ...chatFixtureSettled, sessionId: "hibernate-race", controller: { state: "ready" as const } };
		const view = render(<ChatWorkspace snapshot={snapshot} onResumeAgent={resume} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Continue");
		expect(resume).not.toHaveBeenCalled();

		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, controller: { state: "hibernated" } }} onResumeAgent={resume} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), " again");
		expect(resume).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Wake agent" })).not.toBeInTheDocument();
	});

	// An asynchronous spawn puts the session on screen before its agent exists.
	// The opening brief reads as sent, the active startup step sits in the single
	// live row where the reply will appear (with click-to-peek steps), and the
	// composer stays open: what the user types is queued.
	it("shows a starting session's active step on one line under its opening brief, peeks steps on click, and keeps it typeable", async () => {
		const user = userEvent.setup();
		render(
			<ChatWorkspace
				snapshot={startingSnapshot("queued")}
				session={{ ...chatSession, branch: "ao/mer-1", provisionState: "provisioning", provisionSteps: startingSteps("running") }}
				onResumeAgent={vi.fn()}
			/>,
		);

		const label = screen.getByTestId("live-working-label");
		expect(label).toHaveTextContent(/^Getting Codex ready$/);
		const workingMark = label.previousElementSibling as HTMLElement;
		expect(within(workingMark).getByTestId("response-spinner")).toBeInTheDocument();
		// Single line by default: no duplicate spinner or checklist shown until clicked.
		expect(screen.queryByTestId("session-startup")).not.toBeInTheDocument();
		// It takes the Working row's slot inside the brief's turn, so the handoff moves nothing.
		expect(label.closest("[data-chat-scroll-anchor]")).toContainElement(screen.getByText("Fix clicking attachments"));

		await user.click(screen.getByTestId("live-startup-row"));
		const startup = screen.getByTestId("session-startup");
		const steps = within(startup).getAllByRole("listitem");
		expect(steps.map((step) => [step.dataset.step, step.dataset.status])).toEqual([
			["fetch", "done"],
			["worktree", "done"],
			["agent", "running"],
		]);
		expect(within(steps[1]).getByText("Workspace created")).toBeInTheDocument();
		expect(within(steps[2]).getByText("Getting Codex ready")).toBeInTheDocument();
		expect(screen.getByText("Fix clicking attachments")).toBeInTheDocument();
		expect(screen.queryByText("Queued · sends when the agent finishes")).not.toBeInTheDocument();
		expect(screen.queryByTestId("queued-message-dock")).not.toBeInTheDocument();
		expect(screen.getByText("Queue a follow-up while Codex gets ready")).toBeInTheDocument();
		expect(screen.queryByTestId("live-working-timer")).not.toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
		expect(screen.getByTestId("chat-conversation-panel")).not.toHaveAttribute("inert");
	});

	// The new chat page, between the send and the session existing: its box says a
	// follow-up can be queued, so it must take typing.
	it("takes a follow-up while a new chat's session is created, where the surface hands it on", () => {
		const createdAt = new Date().toISOString();
		const echo: ConversationLocalEcho[] = [{ clientMessageId: "brief", text: "Fix the build", createdAt }];
		const snapshot = { ...chatFixtureEmpty, harness: "codex", controller: { state: "ready" as const } };
		const view = render(<ChatWorkspace sessionRole="worker" snapshot={snapshot} localEchos={echo} openingStartedAt={createdAt} busy />);
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "false");

		view.rerender(<ChatWorkspace sessionRole="worker" snapshot={snapshot} localEchos={echo} openingStartedAt={createdAt} busy followUpWhileOpening />);

		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "true");
		expect(screen.getByText("Queue a follow-up while Codex gets ready")).toBeInTheDocument();
	});

	// A worker started by `ao spawn` has no local echo or opening time in this
	// renderer: the daemon's provisioning state and queued brief alone must read
	// as starting, never as an empty chat whose controller stopped.
	it("shows a CLI-spawned worker as starting from the daemon's state alone", () => {
		render(
			<ChatWorkspace
				snapshot={startingSnapshot("queued")}
				session={{ ...chatSession, provisionState: "provisioning", provisionSteps: startingSteps("running") }}
				onResumeAgent={vi.fn()}
			/>,
		);
		expect(screen.getByText("Fix clicking attachments")).toBeInTheDocument();
		expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Getting Codex ready$/);
		expect(screen.queryByText(chatWelcomeHeadingPattern())).not.toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		expect(screen.queryByText("The controller is not connected")).not.toBeInTheDocument();
	});

	it("localizes the startup composer queue hint", async () => {
		await appI18n.changeLanguage("zh-CN");
		render(
			<ChatWorkspace
				snapshot={startingSnapshot("queued")}
				session={{ ...chatSession, provisionState: "provisioning", provisionSteps: startingSteps("running") }}
				onResumeAgent={vi.fn()}
			/>,
		);
		expect(screen.getByText("Codex 准备期间可先排队发送消息")).toBeInTheDocument();
	});

	// The startup line keeps the working slot until the agent is up and its first
	// turn is live, then leaves nothing behind.
	it("hands a clean start over to the working line while preserving its spinner and collapsing any peeked steps", async () => {
		const user = userEvent.setup();
		const view = render(
			<ChatWorkspace
				snapshot={startingSnapshot("queued")}
				session={{ ...chatSession, provisionState: "provisioning", provisionSteps: startingSteps("done") }}
			/>,
		);
		await user.click(screen.getByTestId("live-startup-row"));
		expect(screen.getByTestId("session-startup")).toBeInTheDocument();
		const label = screen.getByTestId("live-working-label");
		const spinner = label.previousElementSibling?.querySelector("canvas, svg");
		view.rerender(
			<ChatWorkspace
				snapshot={startingSnapshot("queued")}
				session={{ ...chatSession, provisionState: "ready", provisionSteps: startingSteps("done") }}
			/>,
		);
		expect(screen.getByTestId("live-working-label")).toBe(label);
		expect(label).toHaveTextContent(/^Setting up session$/);
		expect(label.previousElementSibling?.querySelector("canvas, svg")).toBe(spinner);

		view.rerender(
			<ChatWorkspace
				snapshot={startingSnapshot("running")}
				session={{ ...chatSession, provisionState: "provisioning", provisionSteps: startingSteps("done") }}
			/>,
		);
		expect(screen.getByTestId("live-working-label")).toBe(label);
		expect(label.previousElementSibling?.querySelector("canvas, svg")).toBe(spinner);
		await waitFor(() => expect(screen.queryByTestId("session-startup")).not.toBeInTheDocument());
		expect(screen.getByTestId("live-working-timer")).toBeInTheDocument();

		view.rerender(
			<ChatWorkspace
				snapshot={startingSnapshot("running")}
				session={{ ...chatSession, provisionState: "ready", provisionSteps: startingSteps("done") }}
			/>,
		);
		expect(screen.queryByTestId("session-startup")).not.toBeInTheDocument();
		expect(screen.getByText("Fix clicking attachments")).toBeInTheDocument();
		expect(label.previousElementSibling?.querySelector("canvas, svg")).toBe(spinner);
	});

	it("keeps follow-up messages queued when the opening brief starts running", () => {
		const snapshot = startingSnapshot("running");
		snapshot.turns.push({ id: "follow-up", state: "queued", requestedAt: "2026-08-15T00:00:08Z" });
		snapshot.items.push({ ...humanMessage("And add a regression check"), id: "follow-up-message", turnId: "follow-up", sequence: 2 });
		render(
			<ChatWorkspace
				snapshot={snapshot}
				session={{ ...chatSession, provisionState: "provisioning", provisionSteps: startingSteps("running") }}
			/>,
		);
		expect(screen.getByTestId("queued-message-dock")).toHaveTextContent("And add a regression check");
		expect(screen.getByTestId("live-working-label").closest("[data-chat-scroll-anchor]")).toContainElement(screen.getByText("Fix clicking attachments"));
	});

	it("waits for every startup step before handing over to Working", () => {
		render(
			<ChatWorkspace
				snapshot={startingSnapshot("running")}
				session={{ ...chatSession, branch: "ao/mer-1/root", provisionState: "provisioning", provisionSteps: startingSteps("done").map((step) => step.id === "worktree" ? { ...step, status: "running", endedAt: undefined } : step) }}
			/>,
		);
		expect(screen.getByTestId("live-working-label")).toHaveTextContent(/^Preparing your workspace$/);
		expect(within(screen.getByTestId("live-working-task")).getByText("Preparing your workspace")).toHaveClass("chat-working-shimmer");
		expect(screen.queryByTestId("session-startup")).not.toBeInTheDocument();
		expect(screen.queryByText("ao/mer-1/root")).not.toBeInTheDocument();
	});

	it("waits for controller and provisioning readiness before enabling permission changes", () => {
		const onChooseSettings = vi.fn();
		const snapshot = { ...chatFixtureSettled, controller: { state: "connecting" as const } };
		const renderChat = (controller: "connecting" | "ready", provisionState: "provisioning" | "ready") => (
			<ChatWorkspace
				snapshot={{ ...snapshot, controller: { state: controller } }}
				session={{ ...chatSession, provisionState }}
				onChooseSettings={onChooseSettings}
			/>
		);
		const view = render(renderChat("connecting", "provisioning"));
		const approval = () => screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(approval()).toBeDisabled();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toBeEnabled();

		view.rerender(renderChat("ready", "provisioning"));
		expect(approval()).toBeDisabled();

		view.rerender(renderChat("ready", "ready"));
		expect(approval()).toBeEnabled();
		expect(onChooseSettings).not.toHaveBeenCalled();
	});

	it("shows someone who may not change a session's settings what they are and why, with nothing to open", async () => {
		const reason = "You can view this session but not write to the agent";
		const onChooseSettings = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, harness: "codex", capabilities: ["send", "plan_mode"], settings: { model: "gpt-5.5", reasoningEffort: "high", approvalMode: "auto" } }}
				session={chatSession}
				models={[{ id: "gpt-5.4", displayName: "GPT-5.4", default: true }, { id: "gpt-5.5", displayName: "GPT-5.5", default: false, efforts: ["low", "high"] }]}
				agentSwitch={{ projectId: "project-1", agents: [{ id: "codex", label: "Codex" }], onPendingChange: vi.fn(), disabled: true }}
				configOptions={[{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", choices: [{ value: "plan", name: "Plan" }] }]}
				onChooseConfigOption={vi.fn()}
				onChooseSettings={onChooseSettings}
				onStageAttachments={vi.fn(async () => [])}
				settingsLocked
				settingsLockedReason={reason}
			/>,
		);
		const model = screen.getByRole("button", { name: appI18n.t("agentSwitch.pickerLabel") });
		expect(model).toHaveTextContent("GPT-5.5");
		const controls = [model, screen.getByRole("button", { name: "Approval policy for the next turn" }), screen.getByRole("button", { name: "Model mode for the next turn" })];
		for (const control of controls) {
			expect(control).toBeDisabled();
			expect(control).toHaveAttribute("title", reason);
			fireEvent.pointerDown(control, { button: 0, ctrlKey: false });
			expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		}
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		const plan = await screen.findByRole("menuitem", { name: /Plan mode/ });
		expect(plan).toHaveAttribute("aria-disabled", "true");
		expect(plan).toHaveTextContent(reason);
		expect(plan).toHaveAttribute("title", reason);
		expect(onChooseSettings).not.toHaveBeenCalled();
	});

	it("leaves someone who may only watch no answer to press on a pending approval", () => {
		const reason = "You can view this session but not write to the agent";
		render(<ChatWorkspace snapshot={chatFixture} session={chatSession} composerLockedPlaceholder={reason} />);
		const approval = screen.getByTitle(reason);
		expect(approval).toHaveAccessibleDescription(expect.stringContaining(reason));
		const answers = within(approval).getAllByRole("button").filter((button) => button.getAttribute("aria-label") !== "Copy command");
		expect(answers.length).toBeGreaterThan(1);
		for (const answer of answers) expect(answer).toBeDisabled();
	});

	it("shimmers the entire centered composer until the orchestrator is ready", async () => {
		const view = render(
			<ChatWorkspace
				sessionRole="orchestrator"
				snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }}
				session={{ ...chatSession, kind: "orchestrator", provisionState: "provisioning", provisionSteps: startingSteps("running") }}
			/>,
		);
		expect(screen.getByLabelText("Message the agent").closest("form")).toHaveAttribute("data-starting", "true");
		expect(screen.queryByTestId("orchestrator-startup-status")).not.toBeInTheDocument();
		expect(screen.queryByTestId("session-startup")).not.toBeInTheDocument();
		expect(screen.getByText(orchestratorWelcomeHeadingPattern())).toBeInTheDocument();
		const composer = screen.getByLabelText("Message the agent");
		expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
		view.rerender(<ChatWorkspace sessionRole="orchestrator" snapshot={chatFixtureEmpty} session={{ ...chatSession, kind: "orchestrator", provisionState: "ready" }} />);
		expect(screen.getByLabelText("Message the agent")).toBe(composer);
		expect(composer.closest("form")).not.toHaveAttribute("data-starting");
		expect(await screen.findByText("Describe a task, or several at once")).toBeInTheDocument();
	});

	it("shimmers the composer and queues messages while a Freestyle Chat session starts or wakes", () => {
		const cloudSession = (role: "orchestrator" | "worker", observedState: string, sandboxProvider = "freestyle") => ({
			...chatSession, kind: role, mode: "chat" as const, runtimeConnected: false,
			cloud: { orgId: "org-1", sandboxProvider, desiredState: "running", observedState },
		});
		for (const [role, observedState] of [["orchestrator", "provisioning"], ["worker", "bootstrapping"], ["worker", "stopped"]] as const) {
			const view = render(<ChatWorkspace sessionRole={role} snapshot={chatFixtureEmpty} session={cloudSession(role, observedState)} />);
			const composer = screen.getByRole("combobox", { name: "Message the agent" });
			expect(composer.closest("form")).toHaveAttribute("data-starting", "true");
			expect(composer).toHaveAttribute("contenteditable", "true");
			expect(screen.getByText(/Queue a follow-up while .* gets ready/)).toBeInTheDocument();
			// No startup checklist in the conversation: the composer carries the start.
			expect(screen.queryByText("Preparing your workspace")).not.toBeInTheDocument();
			view.unmount();
		}
		// Once its worker connects the composer settles.
		const connected = render(<ChatWorkspace sessionRole="worker" snapshot={chatFixtureEmpty} session={{ ...cloudSession("worker", "running"), runtimeConnected: true }} />);
		expect(screen.getByRole("combobox", { name: "Message the agent" }).closest("form")).not.toHaveAttribute("data-starting");
		connected.unmount();
		// A Coder orchestrator still opens its composer only once it is up.
		render(<ChatWorkspace sessionRole="orchestrator" snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }} session={cloudSession("orchestrator", "provisioning", "coder")} />);
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "false");
	});

	it("says the session is starting under the brief a Freestyle session was started with, until its worker connects", () => {
		const startedAt = new Date().toISOString();
		const cloudSession = (observedState: string, runtimeConnected = false, sandboxProvider = "freestyle") => ({
			...chatSession, kind: "worker" as const, mode: "chat" as const, runtimeConnected,
			cloud: { orgId: "org-1", sandboxProvider, desiredState: "running", observedState },
		});
		const echo = [{ clientMessageId: "req-1", text: "Fix the login bug", createdAt: startedAt, opening: true }];
		const view = render(<ChatWorkspace sessionRole="worker" snapshot={chatFixtureEmpty} session={cloudSession("provisioning")} localEchos={echo} openingStartedAt={startedAt} />);
		expect(screen.getByText("Fix the login bug")).toBeInTheDocument();
		expect(screen.getByText("Starting session")).toBeInTheDocument();
		// Connected: the row under the brief goes back to timing the reply.
		view.rerender(<ChatWorkspace sessionRole="worker" snapshot={chatFixtureEmpty} session={cloudSession("running", true)} localEchos={echo} openingStartedAt={startedAt} />);
		expect(screen.queryByText("Starting session")).not.toBeInTheDocument();
		expect(screen.getByText("Fix the login bug")).toBeInTheDocument();
		view.unmount();
		// A Coder session starts behind its own startup screen: the chat names no session start.
		render(<ChatWorkspace sessionRole="worker" snapshot={chatFixtureEmpty} session={cloudSession("provisioning", false, "coder")} localEchos={echo} openingStartedAt={startedAt} />);
		expect(screen.queryByText("Starting session")).not.toBeInTheDocument();
	});

	it("keeps one placeholder through every step of an orchestrator start", () => {
		const view = render(<ChatWorkspace snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }} sessionRole="orchestrator" />);
		expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		for (const id of ["fetch", "worktree", "setup", "agent"] as const) {
			view.rerender(<ChatWorkspace snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }} sessionRole="orchestrator" startingSteps={[{ id, status: "running" }]} />);
			expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		}
		// A brand-new orchestrator's first connect is not a conversation to restore.
		view.rerender(<ChatWorkspace snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }} sessionRole="orchestrator" session={{ ...chatSession, kind: "orchestrator", lastUserMessageAt: undefined }} controllerTransitioning />);
		expect(screen.getByText("Starting your orchestrator")).toBeInTheDocument();
		expect(screen.queryByText("Restoring your conversation")).not.toBeInTheDocument();
	});

	it("never welcomes a chat with older history to read, and offers it even before a row loads", () => {
		const onLoadOlder = vi.fn();
		// A Cloud chat whose newest page held only pull request updates: not a new chat.
		const view = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} hasOlder onLoadOlder={onLoadOlder} />);
		expect(screen.queryByRole("heading", { name: chatWelcomeHeadingPattern() })).not.toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent").closest("[data-composer-placement]")).toHaveAttribute("data-composer-placement", "dock");
		fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
		expect(onLoadOlder).toHaveBeenCalledTimes(1);
		// With nothing older, an empty chat is a new one, local or Cloud.
		view.rerender(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} hasOlder={false} onLoadOlder={onLoadOlder} />);
		expect(screen.queryByRole("button", { name: "Load earlier messages" })).not.toBeInTheDocument();
		view.unmount();
		render(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} />);
		expect(screen.getByRole("heading", { name: chatWelcomeHeadingPattern() })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Load earlier messages" })).not.toBeInTheDocument();
	});

	it("uses the report heading only while the welcome override is supplied", () => {
		const view = render(<ChatWorkspace snapshot={chatFixtureEmpty} welcomeHeading={appI18n.t("report.heading")} />);
		expect(screen.getByRole("heading", { name: "What went wrong?" })).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: chatWelcomeHeadingPattern() })).not.toBeInTheDocument();
		view.rerender(<ChatWorkspace snapshot={chatFixtureEmpty} />);
		expect(screen.getByRole("heading", { name: chatWelcomeHeadingPattern() })).toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "What went wrong?" })).not.toBeInTheDocument();
	});

	it("offers sample artifact requests in an empty artifact session, fills the composer with one, and hides them", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace snapshot={chatFixtureEmpty} session={{ ...chatSession, workspaceId: STANDALONE_WORKSPACE_ID, requestedOutput: "artifact" }} />);

		expect(screen.getByRole("heading", { name: "What do you want to create?" })).toBeInTheDocument();
		expect(screen.getByText("Describe the page or document you want")).toBeInTheDocument();
		const prompts = within(screen.getByRole("list", { name: "Sample artifact requests" })).getAllByRole("button");
		expect(prompts.map((prompt) => prompt.textContent)).toEqual([
			"Write a plan",
			"Compare options",
			"Polish my notes",
			"Make slides",
		]);

		await user.click(prompts[1]);
		await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent("Build an HTML page comparing three options side by side"));
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
		await waitFor(() => expect(screen.queryByRole("list", { name: "Sample artifact requests" })).not.toBeInTheDocument());
	});

	it("shows no sample requests in an empty plain chat", () => {
		const { container } = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} />);

		expect(screen.getByRole("heading", { name: chatWelcomeHeadingPattern() })).toBeInTheDocument();
		expect(container.querySelector(".welcome-prompt-suggestion")).toBeNull();
	});

	it("keeps the sample tasks on screen but disabled while the orchestrator starts", () => {
		render(<ChatWorkspace sessionRole="orchestrator" snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }} newWorkDisabled />);

		const prompts = within(screen.getByRole("list", { name: "Sample tasks" })).getAllByRole("button");
		expect(prompts).toHaveLength(4);
		for (const prompt of prompts) expect(prompt).toBeDisabled();
	});

	it("asks an empty orchestrator chat for work in orchestration terms, with tasks that start workers", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace sessionRole="orchestrator" snapshot={chatFixtureEmpty} session={{ ...chatSession, kind: "orchestrator" }} />);

		expect(screen.getByRole("heading", { name: orchestratorWelcomeHeadingPattern() })).toBeInTheDocument();
		const tasks = within(screen.getByRole("list", { name: "Sample tasks" })).getAllByRole("button");
		expect(tasks.map((task) => task.textContent)).toEqual(["Refine", "Fix a bug", "Add tests", "Audit code"]);
		await user.click(tasks[3]!);
		await waitFor(() => expect(screen.getByLabelText("Message the agent")).toHaveTextContent("Audit this project for security or reliability issues, then start workers to fix the biggest ones."));
	});

	it("picks welcome headings once on mount from separate chat and orchestrator bags without re-rolling on rerender", () => {
		const randomSpy = vi.spyOn(Math, "random");
		try {
			randomSpy.mockReturnValue(0.5);
			const chatView = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} />);
			const expectedChat = appI18n.t(CHAT_WELCOME_HEADINGS[7]);
			expect(screen.getByRole("heading", { name: expectedChat })).toBeInTheDocument();

			// Changing Math.random() before rerendering proves rerenders never re-roll the heading.
			randomSpy.mockReturnValue(0.95);
			chatView.rerender(<ChatWorkspace snapshot={{ ...chatFixtureEmpty }} session={{ ...chatSession }} settingsReady />);
			expect(screen.getByRole("heading", { name: expectedChat })).toBeInTheDocument();
			chatView.unmount();

			const orchestratorView = render(
				<ChatWorkspace sessionRole="orchestrator" snapshot={chatFixtureEmpty} session={{ ...chatSession, kind: "orchestrator" }} />,
			);
			const expectedOrchestrator = appI18n.t(ORCHESTRATOR_WELCOME_HEADINGS[14]);
			expect(screen.getByRole("heading", { name: expectedOrchestrator })).toBeInTheDocument();
			expect(expectedOrchestrator).not.toBe(expectedChat);

			randomSpy.mockReturnValue(0.1);
			orchestratorView.rerender(
				<ChatWorkspace sessionRole="orchestrator" snapshot={{ ...chatFixtureEmpty }} session={{ ...chatSession, kind: "orchestrator" }} settingsReady />,
			);
			expect(screen.getByRole("heading", { name: expectedOrchestrator })).toBeInTheDocument();
		} finally {
			randomSpy.mockRestore();
		}
	});

	it("offers sample artifact requests to artifact sessions outside Scratchpad too", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} session={{ ...chatSession, requestedOutput: "artifact" }} />);

		expect(screen.getByRole("heading", { name: "What do you want to create?" })).toBeInTheDocument();
		expect(screen.getByRole("list", { name: "Sample artifact requests" })).toBeInTheDocument();
	});

	it("drops the sample requests once the conversation has messages", () => {
		render(<ChatWorkspace snapshot={chatFixture} session={{ ...chatSession, requestedOutput: "artifact" }} />);

		expect(screen.queryByRole("list", { name: "Sample artifact requests" })).not.toBeInTheDocument();
	});

	it("waits for provider settings before showing composer dropdowns", () => {
		const props = {
			snapshot: chatFixtureEmpty,
			onChooseSettings: vi.fn(),
			models: [{ id: "test-model", displayName: "Test model", default: true }],
		};
		const view = render(<ChatWorkspace {...props} settingsReady={false} />);
		expect(screen.queryByRole("group", { name: "Turn settings" })).not.toBeInTheDocument();
		view.rerender(<ChatWorkspace {...props} settingsReady />);
		expect(screen.getByRole("group", { name: "Turn settings" })).toBeInTheDocument();
	});

	it("keys only the switch marker nearest a message with that message", () => {
		const marker = (id: string, sequence: number, targetHarness: string) => ({
			kind: "activity" as const, id, sequence, revision: 1, activityKind: "system" as const, status: "completed" as const,
			summary: "Switched provider", detail: { event: "provider_switch" as const, sourceHarness: "codex", targetHarness },
			createdAt: "2026-08-08T00:00:00Z",
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		// A switch whose send failed, then another switch, then the message.
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatWorkspace
					snapshot={{
						...chatFixtureEmpty, latestSequence: 3,
						items: [marker("switch-1", 1, "claude-code"), marker("switch-2", 2, "opencode"), { ...humanMessage("hello"), sequence: 3, clientMessageId: "m1" }],
					}}
				/>
			</QueryClientProvider>,
		);
		expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
		errors.mockRestore();
	});

	it("keeps the Switched line's node when the daemon's line comes before its message", () => {
		const localEchos = [{
			clientMessageId: "m1", text: "hello", createdAt: "2026-08-08T00:00:00Z",
			providerSwitch: { sourceHarness: "codex", targetHarness: "claude-code", afterSequence: 0 },
		}];
		const view = render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatWorkspace snapshot={{ ...chatFixtureEmpty, latestSequence: 0, items: [] }} localEchos={localEchos} />
			</QueryClientProvider>,
		);
		const before = screen.getByRole("separator");
		view.rerender(
			<QueryClientProvider client={new QueryClient()}>
				<ChatWorkspace
					snapshot={{
						...chatFixtureEmpty, latestSequence: 1,
						items: [{
							kind: "activity", id: "switch-1", sequence: 1, revision: 1, activityKind: "system", status: "completed",
							summary: "Switched provider", detail: { event: "provider_switch", sourceHarness: "codex", targetHarness: "claude-code" },
							createdAt: "2026-08-08T00:00:00Z",
						}],
					}}
					localEchos={localEchos}
				/>
			</QueryClientProvider>,
		);
		expect(screen.getByRole("separator")).toBe(before);
	});

	it("hides silent provider_switch markers and keeps the empty state when no other items exist", () => {
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatWorkspace
					sessionRole="orchestrator"
					snapshot={{
						...chatFixtureEmpty,
						latestSequence: 1,
						items: [{
							kind: "activity", id: "switch-silent", sequence: 1, revision: 1, activityKind: "system", status: "completed",
							summary: "Switched provider from claude-code to pi",
							detail: {
								event: "provider_switch", silent: true, sourceHarness: "claude-code", targetHarness: "pi",
								permissionMode: "bypass-permissions", chatPermissionMode: "auto",
							},
							createdAt: "2026-08-08T00:00:00Z",
						}],
					}}
				/>
			</QueryClientProvider>,
		);
		expect(screen.queryByRole("separator")).not.toBeInTheDocument();
		expect(screen.queryByTestId("chat-timeline")).not.toBeInTheDocument();
		expect(screen.getByText(orchestratorWelcomeHeadingPattern())).toBeInTheDocument();
	});

	it("shows startup failure and retry for an orchestrator with no messages or turns", async () => {
		const user = userEvent.setup();
		const resume = vi.fn();
		render(
			<ChatWorkspace
				sessionRole="orchestrator"
				snapshot={{ ...chatFixtureEmpty, controller: { state: "stopped" } }}
				session={{ ...chatSession, kind: "orchestrator", provisionState: "failed", provisionError: "branch already checked out in another worktree", provisionSteps: startingSteps("running") }}
				onResumeAgent={resume}
			/>,
		);
		expect(screen.getByRole("alert")).toHaveTextContent("Session setup failed");
		expect(screen.getByTestId("orchestrator-startup-status")).toHaveTextContent("branch already checked out in another worktree");
		expect(screen.getByText(orchestratorWelcomeHeadingPattern())).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Retry start" }));
		expect(resume).toHaveBeenCalledOnce();
	});

	it("offers Project settings recovery in orchestrator startup failure when the default branch is unresolved", async () => {
		const user = userEvent.setup();
		const openProjectSettings = vi.fn();
		const previous = useUiStore.getState().openProjectSettings;
		useUiStore.setState({ openProjectSettings });
		try {
			render(
				<ChatWorkspace
					sessionRole="orchestrator"
					snapshot={{ ...chatFixtureEmpty, controller: { state: "stopped" } }}
					session={{
						...chatSession,
						kind: "orchestrator",
						provisionState: "failed",
						provisionError: 'spawn paceui.com-1: workspace: workspace: default branch is unresolved: could not resolve remote "origin" HEAD',
						provisionSteps: startingSteps("running"),
					}}
					onResumeAgent={vi.fn()}
				/>,
			);
			const status = screen.getByTestId("orchestrator-startup-status");
			expect(status).toHaveTextContent("Choose a base branch in project settings, then start again.");
			await user.click(within(status).getByRole("button", { name: "Project settings" }));
			expect(openProjectSettings).toHaveBeenCalledWith(chatSession.workspaceId, undefined);
		} finally {
			useUiStore.setState({ openProjectSettings: previous });
		}
	});

	it("keeps a failed start's checklist with the failed step and Retry", async () => {
		const user = userEvent.setup();
		const resume = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{ ...startingSnapshot("queued"), controller: { state: "stopped" } }}
				session={{
					...chatSession,
					provisionState: "failed",
					provisionError: "spawn mer-1: create workspace: branch already checked out",
					provisionSteps: startingSteps("running").map((step) =>
						step.id === "worktree" ? { ...step, status: "running", endedAt: undefined }
							: step.id === "agent" ? { id: "agent", status: "pending" } : step,
					),
				}}
				onResumeAgent={resume}
			/>,
		);

		const startup = screen.getByTestId("session-startup");
		expect(screen.getByRole("alert")).toHaveTextContent("Session setup failed");
		expect(startup).toHaveTextContent("branch already checked out");
		expect(startup.querySelector('[data-step="worktree"]')).toHaveAttribute("data-status", "failed");
		expect(screen.getByText("Fix clicking attachments")).toBeInTheDocument();
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Retry start" }));
		expect(resume).toHaveBeenCalledOnce();
	});

	it("shows a failed Cloud checkout's git output as printed under its message", () => {
		const detail = "configure repository tooling: the session branch could not be checked out: switch to ao/abc: fatal: Unable to create '/workspace/repository/.git/index.lock': File exists.\n\nRepository state:\n/workspace/repository: on main at abc1234\n  lock file .git/index.lock (3m0s old)";
		render(
			<ChatWorkspace
				snapshot={{ ...startingSnapshot("queued"), controller: { state: "stopped" } }}
				session={{
					...chatSession,
					provisionState: "failed",
					provisionError: "A git lock file was left behind by an interrupted git command, and AO couldn't remove it.",
					provisionErrorDetail: detail,
					provisionSteps: startingSteps("running").map((step) =>
						step.id === "worktree" ? { ...step, status: "running", endedAt: undefined }
							: step.id === "agent" ? { id: "agent", status: "pending" } : step,
					),
				}}
				onResumeAgent={vi.fn()}
			/>,
		);
		const startup = screen.getByTestId("session-startup");
		expect(startup).toHaveTextContent("A git lock file was left behind");
		const output = screen.getByTestId("session-startup-detail");
		expect(startup).toContainElement(output);
		expect(output.tagName).toBe("PRE");
		expect(output.className).toContain("font-mono");
		// As printed: one line per line git wrote.
		expect(output.textContent).toBe(detail);
	});

	it("shows connecting during the controller gap, then restores the composer when ready", async () => {
		const { rerender } = render(
			<ChatWorkspace
				snapshot={{
					...chatFixtureSettled,
					controller: { state: "stopped" },
				}}
				controllerTransitioning
				onResumeAgent={vi.fn()}
				onOpenShell={vi.fn()}
			/>,
		);

		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Resume agent" })).not.toBeInTheDocument();
		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("inert");
		expect(screen.queryByText("Connecting to the agent…")).not.toBeInTheDocument();
		expect(screen.queryByText("The controller is not connected")).not.toBeInTheDocument();
		expect(screen.getByText("Starting the chat agent")).toBeInTheDocument();
		expect(document.querySelector(".cursor-chat-composer[data-starting]")).not.toBeNull();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "false");

		rerender(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, controller: { state: "connecting" } }}
				controllerTransitioning
			/>,
		);
		expect(await screen.findByText("Restoring your conversation")).toBeInTheDocument();

		rerender(<ChatWorkspace snapshot={chatFixtureEmpty} />);
		expect(screen.queryByText("Restoring your conversation")).not.toBeInTheDocument();
		expect(document.querySelector(".cursor-chat-composer[data-starting]")).toBeNull();
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true");
	});

	it("docks the composer at the bottom while arriving in a chat that already has messages", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }}
				session={{ ...chatSession, lastUserMessageAt: "2026-10-09T00:00:00Z" }}
				controllerTransitioning
			/>,
		);
		const placement = document.querySelector("[data-composer-placement]");
		expect(placement).toHaveAttribute("data-composer-placement", "dock");
		expect(placement).toHaveClass("justify-end");
	});

	it("fades the transcript in only when messages load during an interface switch", () => {
		const loaded = { ...chatFixtureEmpty, items: [humanMessage("hello")] };
		const navigation = render(<ChatWorkspace snapshot={chatFixtureEmpty} />);
		navigation.rerender(<ChatWorkspace snapshot={loaded} />);
		expect(document.querySelector(".chat-transcript-reveal")).toBeNull();
		navigation.unmount();
		const arrival = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={chatSession} controllerTransitioning />);
		arrival.rerender(<ChatWorkspace snapshot={loaded} session={chatSession} controllerTransitioning />);
		expect(document.querySelector(".chat-transcript-reveal")).not.toBeNull();
	});

	it("centers the composer while arriving in a chat with no messages yet", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureEmpty, controller: { state: "connecting" } }}
				session={{ ...chatSession, lastUserMessageAt: undefined }}
				controllerTransitioning
			/>,
		);
		expect(document.querySelector("[data-composer-placement]")).toHaveAttribute("data-composer-placement", "center");
	});

	it("opens a chat whose history is still being read as one with messages, not as a new chat", () => {
		const loaded = { ...chatFixtureEmpty, items: [humanMessage("hello")] };
		const view = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={{ ...chatSession, lastUserMessageAt: undefined }} historyPending />);
		expect(screen.queryByRole("heading", { name: chatWelcomeHeadingPattern() })).not.toBeInTheDocument();
		const placement = document.querySelector("[data-composer-placement]");
		expect(placement).toHaveAttribute("data-composer-placement", "dock");
		expect(placement).toHaveClass("justify-end");
		expect(screen.getByText("Restoring your conversation")).toBeInTheDocument();
		// Typing doesn't wait for the history.
		expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true");
		// The history fades in when it arrives.
		view.rerender(<ChatWorkspace snapshot={loaded} session={{ ...chatSession, lastUserMessageAt: undefined }} />);
		expect(document.querySelector(".chat-transcript-reveal")).not.toBeNull();
		view.unmount();
		// Read and empty, it is a new chat after all.
		render(<ChatWorkspace snapshot={chatFixtureEmpty} session={{ ...chatSession, lastUserMessageAt: undefined }} />);
		expect(screen.getByRole("heading", { name: chatWelcomeHeadingPattern() })).toBeInTheDocument();
	});

	it("opens an existing session docked while its history is read, and keeps it there", () => {
		const session = { ...chatSession, lastUserMessageAt: undefined };
		const view = render(<ChatWorkspace snapshot={chatFixtureEmpty} session={session} historyUnread />);
		const placement = () => document.querySelector("[data-composer-placement]");
		expect(placement()).toHaveAttribute("data-composer-placement", "dock");
		// The empty transcript renders nothing, so the composer is pushed to the bottom.
		expect(placement()).toHaveClass("justify-end");
		expect(document.querySelector("[data-empty]")).toBeNull();
		// No arrival chrome: this is a plain open, not a switch from the terminal.
		expect(screen.queryByText("Restoring your conversation")).not.toBeInTheDocument();
		// Read and empty, it stays docked rather than jumping back to the middle.
		view.rerender(<ChatWorkspace snapshot={chatFixtureEmpty} session={session} />);
		expect(placement()).toHaveAttribute("data-composer-placement", "dock");
		expect(placement()).toHaveClass("justify-end");
		expect(screen.queryByRole("heading", { name: chatWelcomeHeadingPattern() })).not.toBeInTheDocument();
		// Read with messages, the composer is where it already was.
		view.rerender(<ChatWorkspace snapshot={{ ...chatFixtureEmpty, items: [humanMessage("hello")] }} session={session} />);
		expect(placement()).toHaveAttribute("data-composer-placement", "dock");
		expect(document.querySelector("[data-composer-motion]")).toBeNull();
	});

	it("keeps the composer quiet while leaving chat for the terminal", () => {
		render(
			<ChatWorkspace
				snapshot={{ ...chatFixtureSettled, controller: { state: "stopped" } }}
				controllerTransitioning
				newWorkDisabled
			/>,
		);
		expect(screen.queryByText("Starting the chat agent")).not.toBeInTheDocument();
		expect(document.querySelector(".cursor-chat-composer[data-starting]")).toBeNull();
	});

	it("holds only sending while a stopped agent resumes after opening", async () => {
		const onSend = vi.fn();
		render(
			<ChatWorkspace
				snapshot={{
					...chatFixtureSettled,
					controller: { state: "stopped" },
				}}
				agentResuming
				onSend={onSend}
				onResumeAgent={vi.fn()}
				onOpenShell={vi.fn()}
			/>,
		);

		expect(screen.getByTestId("chat-conversation-panel")).not.toHaveAttribute("inert");
		expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
		expect(screen.getByText("Resuming agent")).toBeInTheDocument();
		const editor = screen.getByRole("combobox", { name: "Message the agent" });
		await typeInLexicalEditor(editor, "Typed during the resume");
		fireEvent.keyDown(editor, { key: "Enter" });
		expect(await screen.findByText("Resuming agent")).toBeVisible();
		expect(editor).toHaveTextContent("Typed during the resume");
		expect(onSend).not.toHaveBeenCalled();
	});

	it("announces thread failures", () => {
		render(<ChatWorkspace snapshot={chatFixtureThreadError} />);
		expect(screen.getByRole("alert")).toHaveTextContent("thread hit an internal error");
	});

	it("reuses anchor measurements while scrolling and refreshes after content mutations", () => {
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
		const anchors = Array.from(log.querySelectorAll<HTMLElement>("[data-chat-scroll-anchor]"));
		const reads = anchors.map((anchor) => vi.spyOn(anchor, "getBoundingClientRect"));
		fireEvent.scroll(log);
		for (const read of reads) read.mockClear();
		for (let i = 0; i < 5; i++) {
			log.scrollTop += 10;
			fireEvent.scroll(log);
		}
		expect(reads.reduce((total, read) => total + read.mock.calls.length, 0)).toBe(0);
		// Style, class, and text deltas must not churn anchor geometry when layout height holds.
		anchors[0]!.setAttribute("style", "padding-top: 20px");
		fireEvent.scroll(log);
		expect(reads.reduce((total, read) => total + read.mock.calls.length, 0)).toBe(0);
		// Structural or anchor-attribute mutations refresh positions even when overall height holds.
		reads[0]!.mockReturnValue({ top: 1000, height: 20 } as DOMRect);
		anchors[0]!.setAttribute("data-chat-scroll-anchor", "updated");
		fireEvent.scroll(log);
		expect(reads.every((read) => read.mock.calls.length > 0)).toBe(true);
		const marker = screen.getByRole("scrollbar", { name: "Conversation scrollbar" }).querySelector<HTMLElement>("[data-chat-scroll-marker]");
		// The prompt at 2050 parks 160px (the 800px viewport's inset) below the top.
		expect(Number(marker?.dataset.scrollTarget)).toBe(1890);
	});

	it("provides an interactive conversation minimap", () => {
		useUiStore.setState({
			inspectorSessions: {
				"ao-long": { isOpen: false, view: "summary" },
			},
		});
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByRole("scrollbar", {
			name: "Conversation scrollbar",
		});
		stubGeometry(log, {
			scrollHeight: 4000,
			clientHeight: 800,
			scrollTop: 1000,
		});
		stubGeometry(scrollbar, {
			scrollHeight: 800,
			clientHeight: 800,
			scrollTop: 0,
		});

		fireEvent.scroll(log);
		expect(scrollbar).toHaveAttribute("aria-valuenow", "31");
		const markers = Array.from(
			scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"),
		);
		expect(markers.length).toBeGreaterThan(1);
		expect(
			Number.parseFloat(markers[1]!.style.top) - Number.parseFloat(markers[0]!.style.top),
		).toBeLessThanOrEqual(8);

		fireEvent.wheel(scrollbar, { deltaY: 200 });
		expect(log.scrollTop).toBe(1200);
		expect(scrollbar).toHaveAttribute("aria-valuenow", "38");

		fireEvent.keyDown(scrollbar, { key: "End" });
		expect(log.scrollTop).toBe(3200);
		expect(scrollbar).toHaveAttribute("aria-valuenow", "100");
	});

	it("disables the conversation minimap when the chat opens too narrow for it", () => {
		const rects = stubMinimapRoom(() => 780);
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
			stubGeometry(scrollbar, { scrollHeight: 800, clientHeight: 800, scrollTop: 0 });
			fireEvent.scroll(log);

			expect(scrollbar).toHaveAttribute("aria-hidden", "true");
			expect(scrollbar).toHaveAttribute("tabindex", "-1");
			expect(scrollbar).toHaveClass("pointer-events-none", "opacity-0");

			fireEvent.wheel(scrollbar, { deltaY: 200 });
			expect(log.scrollTop).toBe(1000);
		} finally {
			rects.mockRestore();
		}
	});

	it("keeps the conversation minimap with the inspector open when the chat has room", () => {
		useUiStore.setState({
			inspectorSessions: { "ao-long": { isOpen: true, view: "summary" } },
		});
		const rects = stubMinimapRoom(() => 1000);
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
			stubGeometry(scrollbar, { scrollHeight: 800, clientHeight: 800, scrollTop: 0 });
			fireEvent.scroll(log);

			expect(scrollbar).not.toHaveAttribute("aria-hidden", "true");
			expect(scrollbar).toHaveAttribute("tabindex", "0");
			expect(scrollbar.querySelectorAll("[data-chat-scroll-marker]").length).toBeGreaterThan(0);
			fireEvent.wheel(scrollbar, { deltaY: 200 });
			expect(log.scrollTop).toBe(1200);
		} finally {
			rects.mockRestore();
		}
	});

	it("updates the minimap interaction boundary as the chat narrows past it and widens again", () => {
		let width = 1000;
		const rects = stubMinimapRoom(() => width);
		const observers = captureResizeObservers();
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 1000 });
			stubGeometry(scrollbar, { scrollHeight: 800, clientHeight: 800, scrollTop: 0 });
			fireEvent.scroll(log);
			expect(scrollbar).toHaveAttribute("tabindex", "0");

			// At 840px only 8px separates the column from the track: the hovered dash would reach the text.
			width = 840;
			act(() => observers.resize(log, width, 800));
			expect(scrollbar).toHaveAttribute("aria-hidden", "true");
			expect(scrollbar).toHaveAttribute("tabindex", "-1");
			fireEvent.wheel(scrollbar, { deltaY: 200 });
			expect(log.scrollTop).toBe(1000);

			width = 860;
			act(() => observers.resize(log, width, 800));
			expect(scrollbar).toHaveAttribute("aria-hidden", "false");
			expect(scrollbar).toHaveAttribute("tabindex", "0");
			expect(scrollbar.querySelectorAll("[data-chat-scroll-marker]").length).toBeGreaterThan(0);
			fireEvent.wheel(scrollbar, { deltaY: 200 });
			expect(log.scrollTop).toBe(1200);
		} finally {
			observers.restore();
			rects.mockRestore();
		}
	});

	it("opens large histories at the latest turn without mounting offscreen messages", async () => {
		stubVirtualTimelineGeometry();
		const snapshot = chatFixtureLongHistory(250);
		const messages = snapshot.items.filter((item): item is ConversationMessage => item.kind === "message" && item.role === "user");
		messages[0]!.text = "First historical prompt";
		messages.at(-1)!.text = "Latest historical prompt";
		render(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByText("Latest historical prompt")).toBeInTheDocument();
		expect(screen.queryByText("First historical prompt")).not.toBeInTheDocument();
		expect(screen.getByRole("log").querySelectorAll("[data-chat-scroll-anchor]").length).toBeLessThan(20);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
	});

	it("keeps a bot's open question mounted while the reader scrolls far up, with the answers given so far", async () => {
		stubVirtualTimelineGeometry();
		const snapshot = chatFixtureLongHistory(60);
		const last = snapshot.turns.at(-1)!;
		snapshot.turns[snapshot.turns.length - 1] = { ...last, state: "running", completedAt: undefined };
		const repo = { type: "string", oneOf: [{ const: "api", title: "storefront-api" }, { const: "web", title: "web" }] };
		const sequence = snapshot.latestSequence + 1;
		snapshot.items.push({
			kind: "activity", id: "which-repos", turnId: last.id, sequence, revision: 0,
			activityKind: "user_input", status: "pending", summary: "Two questions", requestId: "request-1", createdAt: last.requestedAt,
			detail: { inputMode: "form", message: "Two questions", schema: { type: "object", properties: { question_0: { ...repo, description: "First repo?" }, question_1: { ...repo, description: "Then?" } } } },
		} as ConversationActivity);
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={{ ...snapshot, latestSequence: sequence }} onResolveInput={vi.fn()} />
			</BubbleReplies.Provider>,
		);
		const log = screen.getByRole("log", { name: "Conversation" });
		const card = await screen.findByTestId("bot-question-card");
		const asking = card.closest<HTMLElement>("[data-index]")!.dataset.index;
		fireEvent.click(within(card).getByRole("radio", { name: /storefront-api/ }));
		expect(screen.getByText("Then?")).toBeInTheDocument();
		// Far up, the rows on screen are early turns; the question's turn stays mounted, the one before it does not.
		log.scrollTop = 5 * 618;
		fireEvent.scroll(log);
		await waitFor(() => expect(log.querySelector('[data-index="15"]')).toBeInTheDocument());
		expect(log.querySelector('[data-index="58"]')).toBeNull();
		expect(log.querySelector(`[data-index="${asking}"]`)).toBeInTheDocument();
		expect(screen.getByText("Then?")).toBeInTheDocument();
		// The first answer is kept: Back opens that question with its pick.
		fireEvent.click(within(screen.getByTestId("bot-question-card")).getByRole("button", { name: "Back" }));
		expect(within(screen.getByTestId("bot-question-card")).getByRole("radio", { name: /storefront-api/ })).toHaveAttribute("aria-checked", "true");
	});

	it("opens at the bottom after measuring very tall latest turns", async () => {
		stubVirtualTimelineGeometry((index) => index >= 98 ? 24000 : 600);
		const snapshot = chatFixtureLongHistory(100);
		const latest = snapshot.items.find((item) => item.kind === "message" && item.role === "user" && item.turnId === "turn-h99") as ConversationMessage;
		latest.text = "Latest tall historical prompt";
		render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		await waitFor(() => expect(log.scrollTop).toBeGreaterThanOrEqual(log.scrollHeight - log.clientHeight));
		fireEvent.scroll(log);
		expect(screen.getByText("Latest tall historical prompt")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
	});

	it.each([false, true])("lets the reader scroll away from a find result and navigate again (history window=%s)", async (loadHistory) => {
		try {
			stubVirtualTimelineGeometry();
			vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ top: 0, bottom: 100 }] as unknown as DOMRectList);
			vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ top: 20, bottom: 30, height: 10 } as DOMRect);
			const snapshot = chatFixtureLongHistory(100);
			const prompts = snapshot.items.filter((item): item is ConversationMessage => item.kind === "message" && item.role === "user");
			prompts[40]!.text = "needle in the middle";
			prompts[70]!.text = "needle further down";
			const hits = [prompts[40]!, prompts[70]!].map((message) => ({ messageId: message.id, revision: message.revision, sequence: message.sequence, block: 0, start: 0, end: 6 }));
			const get = vi.fn(async (path: string) => ({ data: path.endsWith("find-window")
				? { ...snapshot, controller: "ready", messages: snapshot.items.filter((item) => item.kind === "message"), activities: snapshot.items.filter((item) => item.kind === "activity") }
				: { conversationId: snapshot.conversationId, transcriptRevision: "find-regression", occurrences: hits, total: 2 }, response: new Response() }));
			vi.spyOn(clientForSessionHost(), "GET").mockImplementation(get as never);
			const visible = loadHistory ? { ...snapshot, hasMoreBefore: true, oldestSequence: prompts[80]!.sequence, turns: snapshot.turns.slice(80), items: snapshot.items.filter((item) => item.sequence >= prompts[80]!.sequence) } : snapshot;
			render(<ChatWorkspace snapshot={visible} />);
			const log = screen.getByRole("log");
			// JSDOM omits the browser scroll API used to center the active match.
			Object.defineProperty(log, "scrollTo", { configurable: true, value: ({ top }: ScrollToOptions) => {
				log.scrollTop = Math.max(0, Math.min(top ?? log.scrollTop, log.scrollHeight - log.clientHeight));
			} });
			log.focus();
			fireEvent.keyDown(log, { key: "f", metaKey: true });
			const input = await screen.findByRole("searchbox");
			fireEvent.change(input, { target: { value: "needle" } });
			await screen.findByText("1/2");
			// jsdom does not emit scroll events for the virtualizer's programmatic writes.
			await waitFor(() => { fireEvent.scroll(log); expect(screen.getByText("needle in the middle")).toBeInTheDocument(); });
			log.scrollTop = 0;
			fireEvent.scroll(log);
			// Let the virtualizer unmount the result and commit its next visible window.
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
			expect(log.scrollTop).toBe(0);
			expect(screen.queryByText("needle in the middle")).not.toBeInTheDocument();
			fireEvent.keyDown(input, { key: "Enter" });
			await screen.findByText("2/2");
			await waitFor(() => { fireEvent.scroll(log); expect(screen.getByText("needle further down")).toBeInTheDocument(); });
			fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
			await screen.findByText("1/2");
			await waitFor(() => { fireEvent.scroll(log); expect(screen.getByText("needle in the middle")).toBeInTheDocument(); });
			const top = log.scrollTop;
			fireEvent.keyDown(input, { key: "Escape" });
			expect(log.scrollTop).toBe(top);
			expect(get.mock.calls.some(([path]) => path.endsWith("find-window"))).toBe(loadHistory);
		} finally { vi.restoreAllMocks(); }
	});

	it("scrolls virtual history, keeps all minimap targets, and returns to the latest turn", async () => {
		stubVirtualTimelineGeometry();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		const snapshot = chatFixtureLongHistory(100);
		const prompts = snapshot.items.filter((item): item is ConversationMessage => item.kind === "message" && item.role === "user");
		prompts[0]!.text = "Oldest virtual prompt";
		prompts[40]!.text = "Minimap target outside the viewport";
		prompts.at(-1)!.text = "Latest virtual prompt";
		render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		const markers = screen.getByTestId("chat-conversation-minimap").querySelectorAll("[data-chat-scroll-marker]");
		expect(markers).toHaveLength(100);
		fireEvent.pointerDown(markers[40]!, { pointerId: 1, button: 0, clientY: Number.parseFloat((markers[40] as HTMLElement).style.top) });
		fireEvent.pointerUp(screen.getByTestId("chat-conversation-minimap"), { pointerId: 1 });
		fireEvent.scroll(log);
		// The tick's preview names it too: look in the transcript.
		await waitFor(() => expect(within(log).getByText("Minimap target outside the viewport")).toBeInTheDocument());
		log.scrollTop = 0;
		fireEvent.scroll(log);
		await waitFor(() => expect(screen.getByText("Oldest virtual prompt")).toBeInTheDocument());
		expect(screen.queryByText("Latest virtual prompt")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
		expect(log).not.toHaveFocus();
		fireEvent.scroll(log);
		await waitFor(() => expect(screen.getByText("Latest virtual prompt")).toBeInTheDocument());
		expect(screen.queryByText("Oldest virtual prompt")).not.toBeInTheDocument();
	});

	it("preserves the reader when loading older turns enables virtualization", async () => {
		stubVirtualTimelineGeometry();
		const full = chatFixtureLongHistory(25);
		const anchor = full.items.find((item) => item.kind === "message" && item.role === "user" && item.turnId === "turn-h13") as ConversationMessage;
		anchor.text = "Reader at virtualization boundary";
		const olderIds = new Set(full.turns.slice(0, 5).map((turn) => turn.id));
		const initial = { ...full, turns: full.turns.slice(5), items: full.items.filter((item) => !olderIds.has(item.turnId!)) };
		const view = render(<ChatWorkspace snapshot={initial} />);
		const log = screen.getByRole("log");
		log.scrollTop = 4944;
		fireEvent.scroll(log);
		view.rerender(<ChatWorkspace snapshot={full} />);
		fireEvent.scroll(log);
		expect(screen.getByText("Reader at virtualization boundary")).toBeInTheDocument();
		expect(log.scrollTop).toBe(8034);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
	});

	// The log has no scroll anchoring of its own: rows added above a short history kept
	// the same scrollTop, so the reader's turn slid down by everything that loaded.
	it("keeps the reader's turn in place when older history loads above a short chat", () => {
		stubVirtualTimelineGeometry();
		const full = chatFixtureLongHistory(8);
		const anchor = full.items.find((item) => item.kind === "message" && item.role === "user" && item.turnId === "turn-h4") as ConversationMessage;
		anchor.text = "Reader in a short history";
		const olderIds = new Set(full.turns.slice(0, 2).map((turn) => turn.id));
		const initial = { ...full, hasMoreBefore: true, turns: full.turns.slice(2), items: full.items.filter((item) => !olderIds.has(item.turnId!)) };
		const view = render(<ChatWorkspace snapshot={initial} hasOlder />);
		const log = screen.getByRole("log");
		log.scrollTop = 1300;
		fireEvent.scroll(log);
		const readerRow = () => screen.getByText("Reader in a short history").closest<HTMLElement>("[data-chat-turn]")!;
		const top = readerRow().getBoundingClientRect().top;
		view.rerender(<ChatWorkspace snapshot={full} />);
		expect(readerRow().getBoundingClientRect().top).toBe(top);
		expect(log.scrollTop).toBe(1300 + 2 * 618);
	});

	it("preserves the virtual reading anchor when history is prepended and new output arrives", async () => {
		stubVirtualTimelineGeometry();
		const full = chatFixtureLongHistory(110);
		const anchor = full.items.find((item) => item.kind === "message" && item.role === "user" && item.turnId === "turn-h60") as ConversationMessage;
		anchor.text = "Preserved reader anchor";
		const olderIds = new Set(full.turns.slice(0, 10).map((turn) => turn.id));
		const initial = { ...full, turns: full.turns.slice(10), items: full.items.filter((item) => !olderIds.has(item.turnId!)) };
		const view = render(<ChatWorkspace snapshot={initial} />);
		const log = screen.getByRole("log");
		log.scrollTop = 30900;
		fireEvent.scroll(log);
		const readerRow = () => screen.getByText("Preserved reader anchor").closest<HTMLElement>("[data-chat-scroll-anchor]")!;
		await waitFor(() => expect(readerRow()).toBeInTheDocument());
		const top = readerRow().getBoundingClientRect().top;
		view.rerender(<ChatWorkspace snapshot={full} />);
		fireEvent.scroll(log);
		expect(readerRow().getBoundingClientRect().top).toBe(top);
		const scrollTop = log.scrollTop;
		const update = structuredClone(full);
		const latest = update.items.at(-1) as ConversationMessage;
		latest.text += " New provider output";
		latest.streaming = true;
		latest.revision++;
		update.latestSequence++;
		view.rerender(<ChatWorkspace snapshot={update} />);
		expect(log.scrollTop).toBe(scrollTop);
		expect(readerRow().getBoundingClientRect().top).toBe(top);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
	});

	it("keeps the visible virtual turn anchored when a row above it grows", async () => {
		stubVirtualTimelineGeometry();
		const originalObserver = window.ResizeObserver;
		const observers: Array<{ targets: Set<Element>; callback: ResizeObserverCallback }> = [];
		class TestResizeObserver {
			targets = new Set<Element>();
			constructor(public callback: ResizeObserverCallback) { observers.push(this); }
			observe(target: Element) { this.targets.add(target); }
			unobserve(target: Element) { this.targets.delete(target); }
			disconnect() { this.targets.clear(); }
		}
		window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
		try {
			const snapshot = chatFixtureLongHistory(100);
			const prompt = snapshot.items.find((item) => item.kind === "message" && item.role === "user" && item.turnId === "turn-h30") as ConversationMessage;
			prompt.text = "Reader below growing output";
			render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			log.scrollTop = 18540;
			fireEvent.scroll(log);
			const reader = () => screen.getByText("Reader below growing output").closest<HTMLElement>("[data-chat-scroll-anchor]")!;
			const top = reader().getBoundingClientRect().top;
			const above = log.querySelector<HTMLElement>('[data-index="28"]')!;
			expect(above).toBeInTheDocument();
			act(() => {
				const entry = { target: above, borderBoxSize: [{ blockSize: 1200, inlineSize: 768 }] } as unknown as ResizeObserverEntry;
				for (const observer of observers) {
					if (observer.targets.has(above)) observer.callback([entry], observer as unknown as ResizeObserver);
				}
			});
			expect(log.scrollTop).toBe(19140);
			expect(reader().getBoundingClientRect().top).toBe(top);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		} finally {
			window.ResizeObserver = originalObserver;
		}
	});

	// A nudge up near the end is a pause, not a departure: the follow comes back on
	// its own once the reader has been still for a moment while the turn is live.
	it("resumes following after a short pause when the reader only nudged up a little", async () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.wheel(log, { deltaY: -150 });
		log.scrollTop = 3200 - 150;
		fireEvent.scroll(log);
		expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
		expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
		expect(log.scrollTop).toBeGreaterThanOrEqual(3200);
	});

	it("drops a pending resume when opening a message lands on it", async () => {
		const view = render(<ChatWorkspace snapshot={chatFixture} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.wheel(log, { deltaY: -150 });
		log.scrollTop = 3200 - 150;
		fireEvent.scroll(log);
		expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		const done = vi.fn();
		view.rerender(<ChatWorkspace snapshot={chatFixture} focusMessage={{ messageId: "m-1", key: "landed" }} onFocusMessageDone={done} />);
		await waitFor(() => expect(done).toHaveBeenCalledWith("landed"));

		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
		expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
	});

	it("does not pull back a view that moved without the reader's own input", async () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		log.scrollTop = 3200 - 150;
		fireEvent.scroll(log);
		expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
		expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		expect(log.scrollTop).toBe(3050);
	});

	it("stays put when the reader scrolled well above the end", async () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		log.scrollTop = 3200 - 600;
		fireEvent.scroll(log);
		expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeInTheDocument();

		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)); });
		expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		expect(log.scrollTop).toBe(2600);
	});

	it("does not follow a streaming resize of the latest row while the reader is unpinned", async () => {
		stubVirtualTimelineGeometry((index) => index === 59 ? 120 : 600);
		const originalObserver = window.ResizeObserver;
		const observers: Array<{ targets: Set<Element>; callback: ResizeObserverCallback }> = [];
		class TestResizeObserver {
			targets = new Set<Element>();
			constructor(public callback: ResizeObserverCallback) { observers.push(this); }
			observe(target: Element) { this.targets.add(target); }
			unobserve(target: Element) { this.targets.delete(target); }
			disconnect() { this.targets.clear(); }
		}
		window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
		try {
			const snapshot = chatFixtureLongHistory(60);
			const latestTurnId = snapshot.turns.at(-1)!.id;
			snapshot.turns.at(-1)!.state = "running";
			snapshot.items = snapshot.items.filter((item) =>
				item.turnId !== latestTurnId || item.kind === "message",
			);
			const latestAssistant = snapshot.items.findLast(
				(item) => item.kind === "message" && item.role === "assistant" && item.turnId === latestTurnId,
			);
			if (latestAssistant?.kind === "message") latestAssistant.streaming = true;
			render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			log.scrollTop = log.scrollHeight - log.clientHeight - 150;
			fireEvent.scroll(log);
			await screen.findByRole("button", { name: "Jump to latest" });
			expect(Number.parseFloat(screen.getByTestId("chat-prompt-spacer").style.height)).toBeGreaterThan(150);
			const unpinnedScrollTop = log.scrollTop;
			const latest = log.querySelector<HTMLElement>('[data-index="59"]')!;
			expect(latest).toBeInTheDocument();

			let observedResize = false;
			act(() => {
				const entry = { target: latest, borderBoxSize: [{ blockSize: 900, inlineSize: 768 }] } as unknown as ResizeObserverEntry;
				for (const observer of observers) {
					if (observer.targets.has(latest)) {
						observedResize = true;
						observer.callback([entry], observer as unknown as ResizeObserver);
					}
				}
			});

			expect(observedResize).toBe(true);
			expect(log.scrollTop).toBe(unpinnedScrollTop);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		} finally {
			window.ResizeObserver = originalObserver;
		}
	});

	it.each([1200, 300])("lets the prompt spacer take a disclosure resize to %ipx in the latest turn", async (height) => {
		stubVirtualTimelineGeometry();
		const originalObserver = window.ResizeObserver;
		const observers: TestResizeObserver[] = [];
		class TestResizeObserver {
			targets = new Set<Element>();
			constructor(public callback: ResizeObserverCallback) { observers.push(this); }
			observe(target: Element) { this.targets.add(target); }
			unobserve(target: Element) { this.targets.delete(target); }
			disconnect() { this.targets.clear(); }
		}
		window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(100)} />);
			const log = screen.getByRole("log");
			const spacer = screen.getByTestId("chat-prompt-spacer");
			log.scrollTop = log.scrollHeight - log.clientHeight;
			fireEvent.scroll(log);
			const initialSpacer = Number.parseFloat(spacer.style.height) || 0;
			const initialRange = log.scrollHeight;
			expect(initialSpacer).toBeGreaterThan(0);
			const latest = log.querySelector<HTMLElement>('[data-index="99"]')!;
			expect(latest).toBeInTheDocument();
			// A disclosure changes row geometry without a new conversation snapshot.
			act(() => {
				const entry = { target: latest, borderBoxSize: [{ blockSize: height, inlineSize: 768 }] } as unknown as ResizeObserverEntry;
				for (const observer of observers) {
					if (observer.targets.has(latest)) observer.callback([entry], observer as unknown as ResizeObserver);
				}
			});
			// The spacer under the latest prompt gives up or takes back the room in the same
			// frame, as without windowing, so the view neither slides with each frame of a
			// fold's animation nor snaps back when React draws the new height.
			const change = height - 600;
			const spacerNow = Number.parseFloat(spacer.style.height) || 0;
			expect(spacerNow).toBe(Math.max(0, initialSpacer - change));
			// Only what the spacer could not take changes the scroll range.
			expect(log.scrollHeight).toBe(initialRange + change + spacerNow - initialSpacer);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		} finally {
			window.ResizeObserver = originalObserver;
		}
	});

	it("does not recommit the conversation timeline when the inspector toggles", async () => {
		useUiStore.setState({
			inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } },
		});
		const commits: number[] = [];
		render(
			<Profiler id="chat-workspace" onRender={() => commits.push(1)}>
				<ChatWorkspace snapshot={chatFixtureLongHistory(250)} />
			</Profiler>,
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		commits.length = 0;

		act(() => useUiStore.getState().setInspectorOpen("ao-long", true));

		expect(commits).toHaveLength(0);
	});

	it("keeps memoized ChatComposer and selection listeners stable across streaming deltas", () => {
		const composerSpy = vi.spyOn(
			ChatComposer as unknown as { type: (...args: unknown[]) => unknown },
			"type",
		);
		const addDocListener = vi.spyOn(document, "addEventListener");
		const removeDocListener = vi.spyOn(document, "removeEventListener");
		const onCompact = vi.fn(async () => undefined);
		const onChooseSettings = vi.fn();
		const onChooseConfigOption = vi.fn(async () => []);
		const onOpenFileAnnotation = vi.fn();
		const skills = [{ name: "btw", displayName: "btw", description: "Side chat", source: "AO" }];
		const models = [{ id: "sonnet", displayName: "Sonnet", default: true }];
		const configOptions: never[] = [];
		const makeDeltaSnapshot = (revision: number, text: string): ConversationSnapshot => ({
			...chatFixture,
			turns: [
				{
					id: "turn-live",
					state: "running",
					requestedAt: "2026-09-09T00:00:00Z",
					startedAt: "2026-09-09T00:00:00Z",
				},
			],
			items: [
				{
					kind: "message",
					id: "m-user",
					turnId: "turn-live",
					sequence: 1,
					revision: 0,
					role: "user",
					origin: "human",
					text: "Stream some text",
					streaming: false,
					createdAt: "2026-09-09T00:00:00Z",
				},
				{
					kind: "message",
					id: "m-assistant",
					turnId: "turn-live",
					sequence: 2,
					revision,
					role: "assistant",
					origin: "provider",
					text,
					streaming: true,
					createdAt: "2026-09-09T00:00:01Z",
				},
			],
		});
		const props = {
			excerptsEnabled: true,
			settingsReady: true,
			models,
			configOptions,
			skills,
			onCompact,
			onChooseSettings,
			onChooseConfigOption,
			onOpenFileAnnotation,
		};
		try {
			const view = render(<ChatWorkspace {...props} snapshot={makeDeltaSnapshot(1, "Hello")} />);
			const initialComposerRenders = composerSpy.mock.calls.length;
			expect(initialComposerRenders).toBeGreaterThan(0);
			addDocListener.mockClear();
			removeDocListener.mockClear();

			view.rerender(<ChatWorkspace {...props} snapshot={makeDeltaSnapshot(2, "Hello world")} />);
			view.rerender(<ChatWorkspace {...props} snapshot={makeDeltaSnapshot(3, "Hello world from streaming")} />);
			view.rerender(<ChatWorkspace {...props} snapshot={makeDeltaSnapshot(4, "Hello world from streaming deltas")} />);

			expect(composerSpy.mock.calls.length).toBe(initialComposerRenders);
			expect(addDocListener.mock.calls.filter(([type]) => type === "selectionchange")).toHaveLength(0);
			expect(removeDocListener.mock.calls.filter(([type]) => type === "selectionchange")).toHaveLength(0);
		} finally {
			composerSpy.mockRestore();
			addDocListener.mockRestore();
			removeDocListener.mockRestore();
		}
	});

	it("updates virtualizer keys on equal-length branch switches while keeping virtualItemKey stable during streaming", () => {
		stubVirtualTimelineGeometry();
		let latestGetItemKey: ((index: number) => unknown) | undefined;
		virtualizerOptionsSpy.current = (options) => {
			latestGetItemKey = options.getItemKey;
		};
		const makeBranchSnapshot = (
			turnIds: [string, string, string],
			lastText: string,
			revision = 1,
		): ConversationSnapshot => ({
			...chatFixture,
			sessionId: "branch-key-session",
			turns: turnIds.map((id, index) => ({
				id,
				state: index === 2 ? "running" : "completed",
				requestedAt: `2026-09-09T00:0${index}:00Z`,
				startedAt: `2026-09-09T00:0${index}:00Z`,
				...(index < 2 ? { completedAt: `2026-09-09T00:0${index}:30Z` } : {}),
			})),
			items: turnIds.flatMap((turnId, index) => [
				{
					kind: "message" as const,
					id: `${turnId}-user`,
					turnId,
					sequence: index * 2 + 1,
					revision: 0,
					role: "user" as const,
					origin: "human" as const,
					text: `Prompt ${turnId}`,
					streaming: false,
					createdAt: `2026-09-09T00:0${index}:00Z`,
				},
				{
					kind: "message" as const,
					id: `${turnId}-assistant`,
					turnId,
					sequence: index * 2 + 2,
					revision: index === 2 ? revision : 0,
					role: "assistant" as const,
					origin: "provider" as const,
					text: index === 2 ? lastText : `Reply ${turnId}`,
					streaming: index === 2,
					createdAt: `2026-09-09T00:0${index}:05Z`,
				},
			]),
			latestSequence: 6,
		});
		try {
			const branchA = makeBranchSnapshot(["turn-a", "turn-b", "turn-c"], "Streaming");
			const view = render(<ChatWorkspace snapshot={branchA} />);
			const initialKeyFn = latestGetItemKey;
			expect(initialKeyFn).toBeTypeOf("function");
			const initialKeys = [initialKeyFn!(0), initialKeyFn!(1), initialKeyFn!(2)];
			expect(initialKeys).toEqual(["turn-a-1", "turn-b-3", "turn-c-5"]);

			const log = screen.getByRole("log");
			log.scrollTop = 638;
			fireEvent.scroll(log);

			view.rerender(<ChatWorkspace snapshot={makeBranchSnapshot(["turn-a", "turn-b", "turn-c"], "Streaming more text", 2)} />);
			view.rerender(<ChatWorkspace snapshot={makeBranchSnapshot(["turn-a", "turn-b", "turn-c"], "Streaming even more text", 3)} />);
			expect(latestGetItemKey).toBe(initialKeyFn);

			const branchB = makeBranchSnapshot(["turn-a", "turn-b2", "turn-c2"], "Replacement branch", 1);
			view.rerender(<ChatWorkspace snapshot={branchB} />);
			expect(latestGetItemKey).not.toBe(initialKeyFn);
			expect([latestGetItemKey!(0), latestGetItemKey!(1), latestGetItemKey!(2)]).toEqual([
				"turn-a-1",
				"turn-b2-3",
				"turn-c2-5",
			]);

			log.scrollTop = 638;
			fireEvent.scroll(log);
			view.unmount();

			render(<ChatWorkspace snapshot={branchB} />);
			expect(screen.getByRole("log").scrollTop).toBe(638);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		} finally {
			virtualizerOptionsSpy.current = undefined;
		}
	});

	it("keeps conversation minimap markers when the transcript fits the viewport", () => {
		useUiStore.setState({
			inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } },
		});
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(4)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByTestId("chat-conversation-minimap");
		// Closing the inspector widens chat; a short history can stop overflowing.
		stubGeometry(log, {
			scrollHeight: 600,
			clientHeight: 600,
			scrollTop: 0,
		});
		stubGeometry(scrollbar, {
			scrollHeight: 600,
			clientHeight: 600,
			scrollTop: 0,
		});
		fireEvent.scroll(log);

		expect(scrollbar).not.toHaveAttribute("aria-hidden", "true");
		expect(scrollbar).not.toHaveClass("pointer-events-none");
		expect(scrollbar.querySelectorAll("[data-chat-scroll-marker]").length).toBeGreaterThan(1);
	});

	it("previews the request and response for a hovered conversation marker", () => {
		useUiStore.setState({
			inspectorSessions: {
				"ao-long": { isOpen: false, view: "summary" },
			},
		});
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(4)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByRole("scrollbar", {
			name: "Conversation scrollbar",
		});
		stubGeometry(log, {
			scrollHeight: 2400,
			clientHeight: 600,
			scrollTop: 0,
		});
		stubGeometry(scrollbar, {
			scrollHeight: 600,
			clientHeight: 600,
			scrollTop: 0,
		});
		fireEvent.scroll(log);

		const markers = Array.from(
			scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"),
		);
		expect(markers.length).toBeGreaterThan(2);
		fireEvent.pointerEnter(markers[0]!);

		const preview = screen.getByRole("tooltip");
		expect(preview).toHaveTextContent("Wire the snapshot endpoint into the handler (round 1)");
		expect(preview).toHaveTextContent("Done. conversation now returns the durable snapshot");
		expect(markers[0]!.querySelector(".chat-scroll-marker")).toHaveClass(
			"chat-scroll-marker-active",
		);
		expect(markers[1]!.querySelector(".chat-scroll-marker")).toHaveClass(
			"chat-scroll-marker-adjacent",
		);

		fireEvent.pointerLeave(scrollbar);
		expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
	});

	it("keeps the pressed minimap tick previewed when the press focuses the track", () => {
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(4)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByRole("scrollbar", { name: "Conversation scrollbar" });
		stubGeometry(log, { scrollHeight: 2400, clientHeight: 600, scrollTop: 0 });
		stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
		fireEvent.scroll(log);
		const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
		const active = () => markers.findIndex((marker) =>
			marker.querySelector(".chat-scroll-marker")?.classList.contains("chat-scroll-marker-active"));
		const thirdTop = Number.parseFloat(markers[2]!.style.top);

		// The browser focuses the track after the press: the tick under the pointer keeps the preview.
		fireEvent.pointerMove(scrollbar, { clientY: thirdTop });
		fireEvent.pointerDown(scrollbar, { pointerId: 1, button: 0, clientY: thirdTop });
		fireEvent.focus(scrollbar);
		expect(active()).toBe(2);
		expect(screen.getByRole("tooltip")).toHaveTextContent("Move the approval fan-out behind the port (round 3)");
		fireEvent.pointerUp(scrollbar, { pointerId: 1, clientY: thirdTop });
		expect(active()).toBe(2);
		expect(screen.getByRole("tooltip")).toHaveTextContent("(round 3)");

		// Keyboard focus with no press previews the tick being read.
		fireEvent.blur(scrollbar);
		fireEvent.pointerLeave(scrollbar);
		const current = markers.findIndex((marker) =>
			marker.querySelector(".chat-scroll-marker")?.classList.contains("chat-scroll-marker-current"));
		expect(current).toBeGreaterThanOrEqual(0);
		fireEvent.focus(scrollbar);
		expect(active()).toBe(current);
	});

	it("limits conversation minimap navigation to human prompts", () => {
		const snapshot = structuredClone(chatFixtureLongHistory(2));
		snapshot.items.splice(1, 0, {
			kind: "activity",
			id: "loose-status",
			sequence: 1.5,
			revision: 1,
			activityKind: "system",
			status: "completed",
			summary: "Automatic compaction completed",
			createdAt: "2026-08-08T00:00:00Z",
		});
		useUiStore.setState({
			inspectorSessions: {
				[snapshot.sessionId]: { isOpen: false, view: "summary" },
			},
		});
		render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByRole("scrollbar", {
			name: "Conversation scrollbar",
		});
		stubGeometry(log, {
			scrollHeight: 1800,
			clientHeight: 600,
			scrollTop: 0,
		});
		stubGeometry(scrollbar, {
			scrollHeight: 600,
			clientHeight: 600,
			scrollTop: 0,
		});
		fireEvent.scroll(log);

		const markers = Array.from(
			scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"),
		);
		expect(markers).toHaveLength(2);
		fireEvent.pointerEnter(markers[1]!);
		expect(screen.getByRole("tooltip")).not.toHaveTextContent("Automatic compaction completed");
	});

	it("keeps exactly one minimap tick current at every scroll position, between turns included", () => {
		useUiStore.setState({
			inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } },
		});
		// Four 600px turns with 100px of non-turn rows between them, in a 500px viewport:
		// most positions have no turn's middle on screen, which used to light no tick.
		const turnTop = (index: number) => index * 700;
		const original = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (!this.hasAttribute("data-chat-scroll-anchor")) return original.call(this);
			const anchors = Array.from(this.parentElement?.querySelectorAll(":scope > [data-chat-scroll-anchor]") ?? []);
			const log = this.closest<HTMLElement>("[role='log']");
			const top = turnTop(anchors.indexOf(this)) - (log?.scrollTop ?? 0);
			return { top, bottom: top + 600, height: 600, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
		});
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(4)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
			const maxScroll = 2700 - 500;
			for (let scrollTop = 0; scrollTop <= maxScroll; scrollTop += 50) {
				stubGeometry(log, { scrollHeight: 2700, clientHeight: 500, scrollTop });
				fireEvent.scroll(log);
				const ticks = Array.from(scrollbar.querySelectorAll(".chat-scroll-marker"));
				expect(ticks).toHaveLength(4);
				const current = ticks.flatMap((tick, index) =>
					tick.classList.contains("chat-scroll-marker-current") ? [index] : [],
				);
				const readingLine = scrollTop + 101;
				const expected = scrollTop >= maxScroll - 2
					? 3
					: ([0, 1, 2, 3].findLast((index) => turnTop(index) <= readingLine) ?? 0);
				expect({ scrollTop, current }).toEqual({ scrollTop, current: [expected] });
			}
		} finally {
			spy.mockRestore();
		}
	});

	it("jumps to the previewed tick's prompt on click and scrubs the conversation on drag", async () => {
		useUiStore.setState({
			inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } },
		});
		// Four turns 700px apart (each 600px tall) in a 500px viewport; the prompt
		// inset there is 100px.
		const turnTop = (index: number) => index * 700;
		const original = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (!this.hasAttribute("data-chat-scroll-anchor")) return original.call(this);
			const anchors = Array.from(this.parentElement?.querySelectorAll(":scope > [data-chat-scroll-anchor]") ?? []);
			const log = this.closest<HTMLElement>("[role='log']");
			const top = turnTop(anchors.indexOf(this)) - (log?.scrollTop ?? 0);
			return { top, bottom: top + 600, height: 600, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
		});
		try {
			render(<ChatWorkspace snapshot={chatFixtureLongHistory(4)} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 2700, clientHeight: 500, scrollTop: 0 });
			stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
			fireEvent.scroll(log);
			const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
			// Four ticks 8px apart, centred on the 600px track.
			expect(markers.map((marker) => Number.parseFloat(marker.style.top))).toEqual([288, 296, 304, 312]);
			const current = () => Array.from(scrollbar.querySelectorAll(".chat-scroll-marker"))
				.findIndex((tick) => tick.classList.contains("chat-scroll-marker-current"));

			// The pointer is nearest the second tick but over the third tick's hit box:
			// the click follows the previewed tick and parks its prompt at the inset.
			fireEvent.pointerMove(scrollbar, { clientY: 297 });
			expect(markers[1]!.querySelector(".chat-scroll-marker")).toHaveClass("chat-scroll-marker-active");
			// The press itself moves nothing: the jump waits for the release.
			fireEvent.pointerDown(markers[2]!, { pointerId: 1, button: 0, clientY: 297 });
			expect(log.scrollTop).toBe(0);
			// A jitter of a pixel or two is still a click, not a drag.
			fireEvent.pointerMove(scrollbar, { pointerId: 1, clientY: 298 });
			await nextFrame();
			expect(log.scrollTop).toBe(0);
			fireEvent.pointerUp(scrollbar, { pointerId: 1, clientY: 298 });
			expect(log.scrollTop).toBe(turnTop(1) - 100);
			expect(current()).toBe(1);

			// Dragging scrubs, once a frame: on a tick, that prompt; between ticks,
			// through the turn. A press between two ticks scrubs from there, never
			// jumping to the nearer tick first.
			fireEvent.pointerDown(markers[0]!, { pointerId: 2, button: 0, clientY: 296 });
			fireEvent.pointerMove(scrollbar, { pointerId: 2, clientY: 300 });
			expect(log.scrollTop).toBe(turnTop(1) - 100);
			await nextFrame();
			expect(log.scrollTop).toBe(turnTop(1) - 100 + (turnTop(2) - turnTop(1)) / 2);
			fireEvent.pointerMove(scrollbar, { pointerId: 2, clientY: 302 });
			fireEvent.pointerMove(scrollbar, { pointerId: 2, clientY: 304 });
			await nextFrame();
			fireEvent.scroll(log);
			expect(log.scrollTop).toBe(turnTop(2) - 100);
			expect(current()).toBe(2);
			// The release lands where the pointer let go, without waiting for a frame.
			fireEvent.pointerMove(scrollbar, { pointerId: 2, clientY: 600 });
			fireEvent.pointerUp(scrollbar, { pointerId: 2, clientY: 600 });
			expect(log.scrollTop).toBe(2200);
			// Released: moving no longer scrolls.
			fireEvent.pointerMove(scrollbar, { clientY: 288 });
			expect(log.scrollTop).toBe(2200);
		} finally {
			spy.mockRestore();
		}
	});

	it("lets a drag that starts right after a tick click win over the click's re-aim", async () => {
		stubVirtualTimelineGeometry();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(100)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByTestId("chat-conversation-minimap");
		stubGeometry(scrollbar, { scrollHeight: 900, clientHeight: 900, scrollTop: 0 });
		fireEvent.scroll(log);
		const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
		const tickY = (index: number) => Number.parseFloat(markers[index]!.style.top);
		fireEvent.pointerDown(markers[40]!, { pointerId: 1, button: 0, clientY: tickY(40) });
		// The press turns into a drag up to tick 10: no jump to tick 40 on the way.
		fireEvent.pointerMove(scrollbar, { pointerId: 1, clientY: tickY(10) });
		await nextFrame();
		const scrubbed = log.scrollTop;
		expect(scrubbed).toBe(Number(markers[10]!.dataset.scrollTarget));
		await nextFrame();
		expect(log.scrollTop).toBe(scrubbed);
		fireEvent.pointerUp(scrollbar, { pointerId: 1, clientY: tickY(10) });
		await nextFrame();
		expect(log.scrollTop).toBe(scrubbed);
	});

	it("does not glide a live chat back to the end after a tick click near the end", () => {
		vi.useFakeTimers();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		// Four turns 700px apart in a 500px viewport: the last tick parks 200px above
		// the end, inside the re-latch band.
		const turnTop = (index: number) => index * 700;
		const original = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (!this.hasAttribute("data-chat-scroll-anchor")) return original.call(this);
			const anchors = Array.from(this.parentElement?.querySelectorAll(":scope > [data-chat-scroll-anchor]") ?? []);
			const log = this.closest<HTMLElement>("[role='log']");
			const top = turnTop(anchors.indexOf(this)) - (log?.scrollTop ?? 0);
			return { top, bottom: top + 600, height: 600, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
		});
		try {
			const snapshot = structuredClone(chatFixtureLongHistory(4));
			snapshot.turns.at(-1)!.state = "running";
			render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 2700, clientHeight: 500, scrollTop: 0 });
			stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
			fireEvent.scroll(log);
			const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
			expect(markers).toHaveLength(4);
			// The fake clock starts at zero: move past the reader-intent window first.
			act(() => { vi.advanceTimersByTime(1000); });
			fireEvent.pointerDown(markers[3]!, { pointerId: 1, button: 0, clientY: Number.parseFloat(markers[3]!.style.top) });
			fireEvent.pointerUp(scrollbar, { pointerId: 1 });
			expect(log.scrollTop).toBe(turnTop(3) - 100);
			act(() => { vi.advanceTimersByTime(3000); });
			expect(log.scrollTop).toBe(turnTop(3) - 100);
			expect(screen.getByRole("button", { name: "Jump to latest" })).toBeInTheDocument();
		} finally {
			spy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("does not pin a live chat when a tick click parks its prompt just above the end", () => {
		vi.useFakeTimers();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		// The last tick parks 40px above the end: close enough that a reader scrolling
		// there would pin, but a click only parks the prompt.
		const turnTop = (index: number) => index * 700;
		const original = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (!this.hasAttribute("data-chat-scroll-anchor")) return original.call(this);
			const anchors = Array.from(this.parentElement?.querySelectorAll(":scope > [data-chat-scroll-anchor]") ?? []);
			const log = this.closest<HTMLElement>("[role='log']");
			const top = turnTop(anchors.indexOf(this)) - (log?.scrollTop ?? 0);
			return { top, bottom: top + 600, height: 600, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
		});
		try {
			const snapshot = structuredClone(chatFixtureLongHistory(4));
			snapshot.turns.at(-1)!.state = "running";
			const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 2540, clientHeight: 500, scrollTop: 0 });
			stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
			fireEvent.scroll(log);
			act(() => { vi.advanceTimersByTime(1000); });
			const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
			fireEvent.pointerDown(markers[3]!, { pointerId: 1, button: 0, clientY: Number.parseFloat(markers[3]!.style.top) });
			fireEvent.pointerUp(scrollbar, { pointerId: 1 });
			fireEvent.scroll(log);
			expect(log.scrollTop).toBe(turnTop(3) - 100);
			// More output arrives: a pinned chat would follow it to the new end.
			stubGeometry(log, { scrollHeight: 2900, clientHeight: 500, scrollTop: log.scrollTop });
			rerender(<ChatWorkspace snapshot={{ ...poll(snapshot), latestSequence: 999 }} />);
			act(() => { vi.advanceTimersByTime(3000); });
			expect(log.scrollTop).toBe(turnTop(3) - 100);
		} finally {
			spy.mockRestore();
			vi.useRealTimers();
		}
	});

	it.each([
		["a wheel down", (log: HTMLElement) => fireEvent.wheel(log, { deltaY: 300 })],
		["a key down", (log: HTMLElement) => fireEvent.keyDown(log, { key: "PageDown" })],
	])("lets %s in the transcript right after a tick click win over the click's re-aim", async (_name, input) => {
		stubVirtualTimelineGeometry();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(100)} />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByTestId("chat-conversation-minimap");
		stubGeometry(scrollbar, { scrollHeight: 900, clientHeight: 900, scrollTop: 0 });
		fireEvent.scroll(log);
		const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
		fireEvent.pointerDown(markers[40]!, { pointerId: 1, button: 0, clientY: Number.parseFloat(markers[40]!.style.top) });
		fireEvent.pointerUp(scrollbar, { pointerId: 1 });
		// Before the next frame, the reader scrolls on down from the click's landing.
		input(log);
		log.scrollTop += 700;
		fireEvent.scroll(log);
		const scrolled = log.scrollTop;
		await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
		expect(log.scrollTop).toBe(scrolled);
	});

	it("re-aims a windowed tick click at the clicked prompt even after older history loads above it", async () => {
		stubVirtualTimelineGeometry();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		const full = chatFixtureLongHistory(100);
		const olderIds = new Set(full.turns.slice(0, 5).map((turn) => turn.id));
		const initial = { ...full, hasMoreBefore: true, turns: full.turns.slice(5), items: full.items.filter((item) => !olderIds.has(item.turnId!)) };
		const view = render(<ChatWorkspace snapshot={initial} hasOlder />);
		const log = screen.getByRole("log");
		const scrollbar = screen.getByTestId("chat-conversation-minimap");
		stubGeometry(scrollbar, { scrollHeight: 900, clientHeight: 900, scrollTop: 0 });
		fireEvent.scroll(log);
		const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
		fireEvent.pointerDown(markers[40]!, { pointerId: 1, button: 0, clientY: Number.parseFloat(markers[40]!.style.top) });
		fireEvent.pointerUp(scrollbar, { pointerId: 1 });
		fireEvent.scroll(log);
		const clicked = log.querySelectorAll<HTMLElement>("[data-chat-turn]");
		const clickedKey = Array.from(clicked).find((row) => row.dataset.index === "40")!.dataset.chatTurn;
		// Older turns load above before the click's re-aim frame runs.
		view.rerender(<ChatWorkspace snapshot={full} />);
		fireEvent.scroll(log);
		await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))); });
		fireEvent.scroll(log);
		const row = log.querySelector<HTMLElement>(`[data-chat-turn="${clickedKey}"]`);
		expect(row).not.toBeNull();
		// Still parked at the 800px viewport's 160px inset (rows sit 20px down the log).
		expect(row!.getBoundingClientRect().top).toBe(160);
	});

	// 500ms: past the keypress's 400ms intent window, the 1.8s re-latch still pending.
	// 100ms: inside that window, so the keypress still reads as recent reader input.
	it.each([500, 100])("clears a pending re-latch and stale intent when a tick click %ims after a nudge parks a live chat near the end", (delay) => {
		vi.useFakeTimers();
		useUiStore.setState({ inspectorSessions: { "ao-long": { isOpen: false, view: "summary" } } });
		const turnTop = (index: number) => index * 700;
		const original = HTMLElement.prototype.getBoundingClientRect;
		const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (!this.hasAttribute("data-chat-scroll-anchor")) return original.call(this);
			const anchors = Array.from(this.parentElement?.querySelectorAll(":scope > [data-chat-scroll-anchor]") ?? []);
			const log = this.closest<HTMLElement>("[role='log']");
			const top = turnTop(anchors.indexOf(this)) - (log?.scrollTop ?? 0);
			return { top, bottom: top + 600, height: 600, left: 0, right: 0, width: 0, x: 0, y: top } as DOMRect;
		});
		try {
			const snapshot = structuredClone(chatFixtureLongHistory(4));
			snapshot.turns.at(-1)!.state = "running";
			render(<ChatWorkspace snapshot={snapshot} />);
			const log = screen.getByRole("log");
			const scrollbar = screen.getByTestId("chat-conversation-minimap");
			stubGeometry(log, { scrollHeight: 2700, clientHeight: 500, scrollTop: 2200 });
			stubGeometry(scrollbar, { scrollHeight: 600, clientHeight: 600, scrollTop: 0 });
			fireEvent.scroll(log);
			act(() => { vi.advanceTimersByTime(1000); });
			// The reader nudges up from the end: that arms the re-latch.
			fireEvent.keyDown(log, { key: "ArrowUp" });
			log.scrollTop = 2150;
			fireEvent.scroll(log);
			act(() => { vi.advanceTimersByTime(delay); });
			const markers = Array.from(scrollbar.querySelectorAll<HTMLElement>("[data-chat-scroll-marker]"));
			fireEvent.pointerDown(markers[3]!, { pointerId: 1, button: 0, clientY: Number.parseFloat(markers[3]!.style.top) });
			fireEvent.pointerUp(scrollbar, { pointerId: 1 });
			expect(log.scrollTop).toBe(turnTop(3) - 100);
			act(() => { vi.advanceTimersByTime(3000); });
			expect(log.scrollTop).toBe(turnTop(3) - 100);
		} finally {
			spy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("docks the composer and replaces the welcome heading with the first message immediately", () => {
		const snapshot = idleSnapshot(chatFixtureEmpty);
		const view = render(<ChatWorkspace snapshot={snapshot} />);
		const headingText = screen.getByRole("heading", { name: chatWelcomeHeadingPattern() }).textContent!;
		expect(screen.getAllByText(headingText)).toHaveLength(1);

		const localEchos = [{ clientMessageId: "first", text: "hello", createdAt: "2026-09-09T00:00:00Z" }];
		view.rerender(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} />);

		expect(screen.queryByText(headingText)).not.toBeInTheDocument();
		expect(screen.getByRole("log")).toHaveTextContent("hello");
		expect(screen.getByTestId("chat-conversation-panel").querySelector("[data-composer-placement='dock']")).not.toBeNull();
		expect(document.querySelector("[data-composer-motion]")).toBeNull();
	});

	it("centers an empty-chat welcome heading above the shortcut hint", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} />);
		expect(screen.queryByRole("log")).not.toBeInTheDocument();
		expect(screen.getByRole("heading", { name: chatWelcomeHeadingPattern() })).toHaveClass("font-normal");
		expect(screen.getByLabelText("Message the agent")).toHaveAccessibleDescription("Ask anything, / for skills, @ for context");
		expect(
			screen
				.getByTestId("chat-conversation-panel")
				.querySelector("[data-composer-placement='center']"),
		).not.toBeNull();
	});

	it("shows the Cloud commands hint instead of promising unavailable skills", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} skills={[]} emptyComposerPlaceholder="Ask anything, / for commands, @ for context" />);
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute(
			"aria-description",
			"Ask anything, / for commands, @ for context",
		);
	});

	it("hangs the welcome heading and sample prompts from the composer so they never move it", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} session={{ ...chatSession, requestedOutput: "artifact" }} />);
		const composerBox = screen.getByLabelText("Message the agent").closest("[data-chat-composer-box]");
		expect(composerBox).not.toBeNull();
		expect(composerBox).toContainElement(screen.getByRole("heading", { name: "What do you want to create?" }));
		expect(composerBox).toContainElement(screen.getByRole("list", { name: "Sample artifact requests" }));
		// The dock keeps the stack's room above the composer, at least the one-row height.
		const dock = composerBox?.closest<HTMLElement>(".cursor-chat-composer-dock");
		expect(dock).toHaveStyle({ paddingTop: "max(6.5rem, var(--welcome-room, 0px))" });
		expect(dock?.style.getPropertyValue("--welcome-room")).toBe("0px");
	});

	it("docks the composer once the conversation has content", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(
			screen
				.getByTestId("chat-conversation-panel")
				.querySelector("[data-composer-placement='dock']"),
		).not.toBeNull();
	});

	it("keeps the shortcut placeholder in an idle chat after messages exist", () => {
		render(<ChatWorkspace snapshot={chatFixtureSettled} />);
		expect(screen.getByLabelText("Message the agent")).toHaveAccessibleDescription(
			"Ask anything, / for skills, @ for context",
		);
	});

	it("keeps a turn as one block, positioned by its first item", () => {
		// The fixture's automation relay carries sequence 8, in the middle of turn-2's
		// items. Reading strictly by sequence would split turn-2 around it; the rule is
		// that a turn takes the position of its first item and stays contiguous.
		render(<ChatWorkspace snapshot={chatFixture} />);
		const log = screen.getByRole("log");
		const text = log.textContent ?? "";
		const question = text.indexOf("Run the backend tests");
		const answer = text.indexOf("Tests are still running");
		const relay = text.indexOf("CI · agent-orchestrator #3431");

		expect(question).toBeGreaterThan(-1);
		expect(answer).toBeGreaterThan(question);
		expect(relay).toBeGreaterThan(answer);

		const relayCard = screen.getByText("CI · agent-orchestrator #3431").closest(".cursor-chat-origin-message");
		expect(relayCard).not.toBeNull();
		expect(relayCard).not.toHaveClass("border-l-logo-accent/60");
	});

	it("offers Jump to latest only once the reader has scrolled away from the bottom", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace snapshot={chatFixtureLongHistory(8)} />);
		const log = screen.getByRole("log");

		expect(screen.queryByRole("button", { name: /jump to latest/i })).not.toBeInTheDocument();

		stubGeometry(log, {
			scrollHeight: 4000,
			clientHeight: 800,
			scrollTop: 100,
		});
		log.dispatchEvent(new Event("scroll"));
		const jump = await screen.findByRole("button", {
			name: /jump to latest/i,
		});
		expect(jump).toHaveAttribute("title", "Jump to latest");
		expect(jump).not.toHaveTextContent("Jump to latest");
		expect(jump).toHaveClass("rounded-full", "size-12", "bg-raised", "dark:bg-raised");
		expect(jump).not.toHaveClass("dark:bg-transparent");
		expect(jump).not.toHaveClass("dark:hover:bg-input/30");

		// Taking the jump re-arms following, so the control retires itself.
		jump.focus();
		await user.keyboard("{Enter}");
		expect(log.scrollTop).toBe(4000);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: /jump to latest/i })).not.toBeInTheDocument(),
		);
		expect(log).toHaveFocus();
	});

	it("does not yank a reader who scrolled up when the next poll arrives", async () => {
		const snapshot = chatFixtureLongHistory(8);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");

		stubGeometry(log, {
			scrollHeight: 4000,
			clientHeight: 800,
			scrollTop: 1200,
		});
		log.dispatchEvent(new Event("scroll"));
		await screen.findByRole("button", { name: /jump to latest/i });

		rerender(<ChatWorkspace snapshot={{ ...poll(snapshot), latestSequence: 999 }} />);
		expect(log.scrollTop).toBe(1200);
	});

	it("follows new output while the reader is already at the bottom", () => {
		const snapshot = chatFixtureLongHistory(8);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		stubGeometry(log, {
			scrollHeight: 4000,
			clientHeight: 800,
			scrollTop: 0,
		});

		rerender(<ChatWorkspace snapshot={{ ...poll(snapshot), latestSequence: 999 }} />);
		expect(log.scrollTop).toBe(4000);
	});

	it("stops following the end when the reader opens a disclosure from the keyboard", () => {
		const snapshot = chatFixtureLongHistory(8);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		stubGeometry(log, { scrollHeight: 4000, clientHeight: 800, scrollTop: 3200 });
		fireEvent.scroll(log);

		const fold = document.createElement("button");
		fold.setAttribute("aria-expanded", "false");
		log.firstElementChild!.appendChild(fold);
		fireEvent.keyDown(fold, { key: "Enter" });
		// What the disclosure opens must not be pulled away by the end it grew past.
		stubGeometry(log, { scrollHeight: 4400, clientHeight: 800, scrollTop: 3200 });
		rerender(<ChatWorkspace snapshot={{ ...poll(snapshot), latestSequence: 999 }} />);
		expect(log.scrollTop).toBe(3200);
	});

	it("keeps a trailing spacer so a dropped prompt can sit near the top", async () => {
		const snapshot = chatFixtureSettled;
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		const spacer = screen.getByTestId("chat-prompt-spacer");
		const anchors = log.querySelectorAll<HTMLElement>("[data-chat-scroll-anchor]");
		const anchor = anchors[anchors.length - 1];
		expect(anchor).toBeTruthy();

		const contentHeight = 240;
		Object.defineProperty(spacer, "offsetHeight", {
			configurable: true,
			get: () => Number.parseFloat(spacer.style.height || "0") || 0,
		});
		Object.defineProperty(log, "clientHeight", {
			configurable: true,
			value: 800,
		});
		Object.defineProperty(log, "scrollHeight", {
			configurable: true,
			get: () => contentHeight + (Number.parseFloat(spacer.style.height || "0") || 0),
		});
		Object.defineProperty(log, "scrollTop", {
			configurable: true,
			writable: true,
			value: 0,
		});
		log.getBoundingClientRect = () =>
			({
				x: 0,
				y: 0,
				top: 0,
				left: 0,
				bottom: 800,
				right: 480,
				width: 480,
				height: 800,
				toJSON() {
					return this;
				},
			}) as DOMRect;
		anchor!.getBoundingClientRect = () =>
			({
				x: 0,
				y: 48,
				top: 48,
				left: 0,
				bottom: 96,
				right: 480,
				width: 480,
				height: 48,
				toJSON() {
					return this;
				},
			}) as DOMRect;

		await act(async () => {
			rerender(
				<ChatWorkspace
					snapshot={{
						...snapshot,
						latestSequence: snapshot.latestSequence + 1,
					}}
				/>,
			);
		});

		expect(Number.parseFloat(spacer.style.height)).toBe(
			promptSpacerHeight({
				viewportHeight: 800,
				contentHeightWithoutSpacer: contentHeight,
				anchorOffset: 48,
				topInset: promptTopInset(800),
			}),
		);
		expect(log.scrollTop).toBe(log.scrollHeight);
	});

	it("survives a poll without disturbing what the reader opened", async () => {
		const user = userEvent.setup();
		const snapshot = chatFixtureLongHistory(3);
		const { rerender } = render(<ChatWorkspace snapshot={snapshot} />);

		// A run of tool calls is collapsed; opening one is local state that a poll must
		// not reset, which is what remounting the subtree on every refetch would do.
		const run = screen.getAllByRole("button", { expanded: false })[0]!;
		await user.click(run);
		expect(run).toHaveAttribute("aria-expanded", "true");

		rerender(<ChatWorkspace snapshot={poll(snapshot)} />);
		expect(run).toHaveAttribute("aria-expanded", "true");
	});

	it("preserves an expanded activity disclosure after its virtual row unmounts", async () => {
		const user = userEvent.setup();
		stubVirtualTimelineGeometry();
		const snapshot = chatFixtureLongHistory(60);
		const view = render(<ChatWorkspace snapshot={snapshot} />);
		const log = screen.getByRole("log");
		const jumpTo = async (index: number) => {
			log.scrollTop = index * 636;
			fireEvent.scroll(log);
			await waitFor(() => expect(log.querySelector(`[data-index="${index}"]`)).toBeInTheDocument());
		};

		await jumpTo(20);
		const turn = log.querySelector<HTMLElement>('[data-index="20"]')!;
		// The settled turn's first disclosure is its Worked accordion, held above the virtualizer too.
		const disclosure = within(turn).getAllByRole("button", { expanded: false })[0]!;
		await user.click(disclosure);
		expect(disclosure).toHaveAttribute("aria-expanded", "true");

		await jumpTo(50);
		await waitFor(() => expect(log.querySelector('[data-index="20"]')).not.toBeInTheDocument());
		await jumpTo(20);
		const returnedDisclosure = within(log.querySelector<HTMLElement>('[data-index="20"]')!)
			.getAllByRole("button", { expanded: true })[0]!;
		expect(returnedDisclosure).toHaveAttribute("aria-expanded", "true");
		view.unmount();
	});
});

describe("a quote note whose source scrolls away (#10230)", () => {
	let restoreSpies: (() => void) | undefined;
	afterEach(() => {
		restoreSpies?.();
		restoreSpies = undefined;
		window.getSelection()?.removeAllRanges();
		document.querySelectorAll("[data-test-outside]").forEach((element) => element.remove());
	});

	/** Turn 20 also shows a rendered page, for selections made inside a frame. */
	function longSnapshot(): ConversationSnapshot {
		const snapshot = chatFixtureLongHistory(60);
		const at = snapshot.items.findIndex((item) => item.id === "ha-20-0");
		snapshot.items[at] = {
			kind: "activity", id: "page-20", turnId: "turn-h20", sequence: snapshot.items[at]!.sequence, revision: 1, activityKind: "system",
			status: "completed", summary: "Lantern page", createdAt: snapshot.items[at]!.createdAt,
			detail: { event: "render", render: { id: "r20", title: "Lantern page", height: 300, path: "/api/v1/sessions/proj-1/renders/r20" } },
		} as ConversationActivity;
		return snapshot;
	}

	async function longChat(snapshot = longSnapshot()) {
		stubVirtualTimelineGeometry();
		const view = render(<ChatWorkspace snapshot={snapshot} excerptsEnabled />);
		const log = screen.getByRole("log", { name: "Conversation" });
		// A selection sits where its row is: off screen when the row scrolls away.
		const rect = (range: Range) => {
			const node = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
			const row = node?.closest<HTMLElement>("[data-index]");
			return new DOMRect(40, (row ? row.getBoundingClientRect().top : -10_000) + 10, 100, 20);
		};
		const spies = [
			vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) { return [rect(this)] as unknown as DOMRectList; }),
			vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) { return rect(this); }),
			vi.spyOn(window, "innerHeight", "get").mockReturnValue(800),
		];
		// The geometry stub already spies on every element's box: give the log its
		// own box on top of it (spying on the log alone would reuse that one spy).
		const boxes = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
		const rows = boxes.getMockImplementation()!;
		boxes.mockImplementation(function (this: HTMLElement) { return this === log ? new DOMRect(0, 0, 768, 800) : rows.call(this); });
		restoreSpies = () => spies.forEach((spy) => spy.mockRestore());
		const row = (index: number) => log.querySelector<HTMLElement>(`[data-index="${index}"]`);
		const jumpTo = async (index: number) => {
			// The stub places rows 618px apart: this puts the row at the top of the view.
			log.scrollTop = index * 618;
			fireEvent.scroll(log);
			await waitFor(() => expect(row(index)).toBeInTheDocument());
		};
		const selectIn = (index: number) => {
			// Pressing on the text to select it moves focus off any note box first.
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			const body = row(index)!.querySelector('[data-chat-message-role="assistant"] [data-chat-message-body]')!;
			const range = document.createRange(); range.selectNodeContents(body);
			const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
			fireEvent.pointerUp(log);
		};
		const selectOutside = () => {
			const outside = document.createElement("div");
			outside.dataset.testOutside = ""; outside.textContent = "text outside the transcript";
			document.body.append(outside);
			const range = document.createRange(); range.selectNodeContents(outside);
			const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
			return outside;
		};
		const box = () => screen.queryByRole("textbox", { name: "Comment on the selected text" });
		const toolbar = () => document.querySelector<HTMLElement>("[data-chat-selection-actions]");
		await jumpTo(20);
		return { view, log, row, jumpTo, select: () => selectIn(20), selectIn, selectOutside, box, toolbar };
	}

	it("keeps the source mounted while a note has text: hidden away, back with the note and focus", async () => {
		const user = userEvent.setup();
		const { view, row, jumpTo, select, box, toolbar } = await longChat();
		select();
		await user.type(box()!, "Ask about the lantern");
		await jumpTo(50);
		expect(row(20)).toBeInTheDocument();
		await waitFor(() => expect(toolbar()).toHaveClass("invisible"));
		await waitFor(() => expect(box()).not.toHaveFocus());
		await jumpTo(5);
		expect(row(20)).toBeInTheDocument();
		await jumpTo(20);
		await waitFor(() => expect(toolbar()).not.toHaveClass("invisible"));
		expect(box()).toHaveValue("Ask about the lantern");
		await waitFor(() => expect(box()).toHaveFocus());
		// Escape closes it: the row is no longer held and unmounts once off screen.
		await user.type(box()!, "{Escape}");
		expect(box()).not.toBeInTheDocument();
		await jumpTo(50);
		await waitFor(() => expect(row(20)).not.toBeInTheDocument());
		view.unmount();
	});

	it("lets an untouched or emptied selection go when its source scrolls away", async () => {
		const user = userEvent.setup();
		const { view, row, jumpTo, select, box } = await longChat();
		select();
		await user.type(box()!, "draft");
		await user.clear(box()!);
		await jumpTo(50);
		await waitFor(() => expect(row(20)).not.toBeInTheDocument());
		expect(box()).not.toBeInTheDocument();
		view.unmount();
	});

	it("keeps a note through a selection that is not a quote, and frees its row for a new quote", async () => {
		const user = userEvent.setup();
		const { view, log, row, jumpTo, select, selectIn, selectOutside, box } = await longChat();
		select();
		await user.type(box()!, "keep me");
		// Ctrl+A or Shift+Arrow in the composer or a sidebar selects text outside the transcript.
		selectOutside();
		fireEvent.keyUp(document.body, { key: "a", ctrlKey: true });
		fireEvent.pointerUp(log);
		expect(box()).toHaveValue("keep me");
		// A quote in another reply replaces it, and the old row is no longer held.
		await jumpTo(21);
		selectIn(21);
		expect(box()).toHaveValue("");
		await jumpTo(50);
		await waitFor(() => expect(row(20)).not.toBeInTheDocument());
		view.unmount();
	});

	it("dismisses a held note whose source is gone, and a conversation switch releases it", async () => {
		const user = userEvent.setup();
		const snapshot = longSnapshot();
		const { view, row, jumpTo, select, box } = await longChat(snapshot);
		select();
		await user.type(box()!, "about to vanish");
		const without = {
			...snapshot,
			items: snapshot.items.filter((item) => item.turnId !== "turn-h20"),
			turns: snapshot.turns.filter((turn) => turn.id !== "turn-h20"),
		};
		view.rerender(<ChatWorkspace snapshot={without} excerptsEnabled />);
		await waitFor(() => expect(box()).not.toBeInTheDocument());
		view.rerender(<ChatWorkspace snapshot={snapshot} excerptsEnabled />);
		await jumpTo(20);
		select();
		await user.type(box()!, "switching away");
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, conversationId: "another-conversation" }} excerptsEnabled />);
		await waitFor(() => expect(box()).not.toBeInTheDocument());
		await jumpTo(50);
		await waitFor(() => expect(row(20)).not.toBeInTheDocument());
		view.unmount();
	});

	it("keeps a page selected in a frame mounted while its note has text", async () => {
		const user = userEvent.setup();
		const { view, row, jumpTo, box } = await longChat();
		const frame = within(row(20)!).getByTitle("Lantern page") as HTMLIFrameElement;
		const at = { left: 10, top: 10, width: 80, height: 20 };
		act(() => frame.focus());
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { jsonrpc: "2.0", method: "ao/selection", params: { text: "A lantern", first: at, extent: at } } }));
		});
		await user.type(box()!, "about this page");
		await jumpTo(50);
		expect(row(20)).toBeInTheDocument();
		expect(within(row(20)!).getByTitle("Lantern page")).toBe(frame);
		await jumpTo(20);
		expect(box()).toHaveValue("about this page");
		view.unmount();
	});

	it("keeps an edited marker note through clicks, its own badge and a scroll; closes it when the quote is gone", async () => {
		const user = userEvent.setup();
		const snapshot = longSnapshot();
		const { view, log, row, jumpTo, select, selectOutside, box } = await longChat(snapshot);
		select();
		fireEvent.click(screen.getByRole("button", { name: "Add to chat" }));
		window.getSelection()!.removeAllRanges();
		const marker = () => screen.findByRole("button", { name: "Annotation 1" });
		fireEvent.click(await marker());
		expect(box()).toHaveValue("");
		// An untouched marker editor still closes on a plain click, and its badge toggles it.
		fireEvent.pointerUp(log);
		expect(box()).not.toBeInTheDocument();
		fireEvent.click(await marker());
		fireEvent.click(await marker());
		expect(box()).not.toBeInTheDocument();
		fireEvent.click(await marker());
		await user.type(box()!, "keep this edit");
		// A scrollbar drag or a click elsewhere ends in a pointerup on the log.
		fireEvent.pointerUp(log);
		expect(box()).toHaveValue("keep this edit");
		// Text selected outside the transcript opens no quote, so it replaces nothing.
		selectOutside();
		fireEvent.pointerUp(document.body);
		expect(box()).toHaveValue("keep this edit");
		window.getSelection()!.removeAllRanges();
		// Its own badge leaves an unsaved edit open.
		fireEvent.click(await marker());
		expect(box()).toHaveValue("keep this edit");
		await jumpTo(50);
		expect(row(20)).toBeInTheDocument();
		await jumpTo(20);
		expect(box()).toHaveValue("keep this edit");
		// The quote is sent or removed elsewhere: its editor closes and the row is freed.
		act(() => { writeChatExcerptReferences(snapshot.sessionId, []); });
		await waitFor(() => expect(box()).not.toBeInTheDocument());
		await jumpTo(50);
		await waitFor(() => expect(row(20)).not.toBeInTheDocument());
		view.unmount();
	});
});

describe("automation reports", () => {
	it("keeps queued browser feedback visible while the agent is busy", () => {
		const snapshot: ConversationSnapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				{ id: "queued-feedback", state: "queued", requestedAt: "2026-09-28T12:00:00Z" },
			],
			items: [
				...chatFixture.items,
				{
					kind: "message",
					id: "queued-feedback-message",
					turnId: "queued-feedback",
					sequence: 15,
					revision: 0,
					role: "user",
					origin: "automation",
					text: "<browser_annotations>\nBrowser feedback\nPage: Example\nURL: https://example.com/\nAnnotations: 1\n\nAnnotation 1 (comment):\nTarget: button\nComment: Make this clearer.\n\n</browser_annotations>",
					streaming: false,
					createdAt: "2026-09-28T12:00:00Z",
				},
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);

		const feedback = screen.getByTestId("your-action");
		expect(feedback).toHaveTextContent("Example");
		expect(feedback).toHaveTextContent("Make this clearer.");
		expect(feedback).toHaveTextContent("Queued · sends when the agent finishes");
	});

	it("draws review comments queued one turn each as one line in Developer Mode, and one row each outside it", () => {
		const comment = (path: string, body: string) => [
			'The following 1 unresolved review comment(s) are on PR #9120 "feat(ui): legible tabs" (ao/tabs → main) as of just now. You should not need to re-fetch this data unless you need additional context.',
			"",
			`1. ${path} (@coderabbitai):`,
			body,
			"   Thread ID: PRRT_1",
			"",
			"Address each comment and push fixes.",
			"PR: https://github.com/o/r/pull/9120",
		].join("\n");
		const queued = [
			comment("TabStrip.tsx:42", "Contrast is too low."),
			comment("TabStrip.tsx:88", "Reserve the dot's width."),
			comment("styles.css:12", "Duplicate selector."),
		];
		const snapshot: ConversationSnapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				...queued.map((_, index) => ({ id: `queued-review-${index}`, state: "queued" as const, requestedAt: `2026-09-28T12:00:0${index}Z` })),
			],
			items: [
				...chatFixture.items,
				...queued.map((text, index): ConversationMessage => ({
					kind: "message",
					id: `queued-review-message-${index}`,
					turnId: `queued-review-${index}`,
					sequence: 15 + index,
					revision: 0,
					role: "user",
					origin: "automation",
					text,
					streaming: false,
					createdAt: `2026-09-28T12:00:0${index}Z`,
				})),
			],
		};

		render(<ChatWorkspace snapshot={snapshot} />);
		const lines = screen.getAllByTestId("pull-request-feedback");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent("3 comments from coderabbitai on #9120");
		expect(lines[0]).toHaveTextContent("after this turn");
	});

	it("keeps queued Cloud feedback on the same number in two repositories as two lines", () => {
		const queued = ["acme/api", "acme/web", "acme/web"].map((repository, index): ConversationMessage => ({
			kind: "message", id: `queued-cloud-${index}`, turnId: `queued-cloud-turn-${index}`, sequence: 15 + index, revision: 0,
			role: "user", origin: "automation", senderLabel: "GitHub", text: "Cloud's own wording", streaming: false,
			createdAt: `2026-09-28T12:00:0${index}Z`,
			pullRequestEvent: cloudPullRequestAutomation({
				kind: "review_comment", pullRequest: { number: 42, repository, url: `https://github.com/${repository}/pull/42` },
				comment: { author: "coderabbitai", body: `Comment ${index}.`, path: "a.ts", line: index + 1 },
			}),
		}));
		const snapshot: ConversationSnapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				...queued.map((message, index) => ({ id: message.turnId!, state: "queued" as const, requestedAt: `2026-09-28T12:00:0${index}Z` })),
			],
			items: [...chatFixture.items, ...queued],
		};
		render(<ChatWorkspace snapshot={snapshot} />);
		const lines = screen.getAllByTestId("pull-request-feedback");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toHaveTextContent("1 comment from coderabbitai on #42");
		expect(lines[1]).toHaveTextContent("2 comments from coderabbitai on #42");
	});

	it("draws AO Cloud's PR feedback as its event wherever it arrives, and lands a link to it on its row", () => {
		const event = cloudPullRequestAutomation({
			kind: "merge_conflict", pullRequest: { number: 8717, repository: "acme/app", url: "https://github.com/acme/app/pull/8717" },
		});
		const feedback: ConversationMessage = {
			kind: "message", id: "cloud-feedback", turnId: "queued-feedback", sequence: 15, revision: 0,
			role: "user", origin: "automation", senderLabel: "GitHub", text: "Cloud's own wording", streaming: false,
			createdAt: "2026-09-28T12:00:00Z", pullRequestEvent: event,
		};
		// A session moved here from AO Cloud: its agent's transcript brings the prompt back, with no event beside it.
		const imported: ConversationMessage = {
			kind: "message", id: "imported-feedback", turnId: "queued-imported", sequence: 16, revision: 0,
			role: "user", origin: "automation", streaming: false, createdAt: "2026-09-28T12:00:01Z",
			text: "There are merge conflicts on acme/app#8718. Rebase onto the base branch and resolve them.\nPR: https://github.com/acme/app/pull/8718",
		};
		// A person who types AO Cloud's wording is still the person.
		const typed: ConversationMessage = { ...imported, id: "typed-feedback", turnId: "turn-1", sequence: 18, origin: "human", createdAt: "2026-09-28T12:00:03Z" };
		// Queued, then steered into the running turn.
		const steered: ConversationActivity = {
			kind: "activity", id: "steered-feedback", turnId: "turn-1", sequence: 17, revision: 1, activityKind: "system", status: "completed",
			summary: "Steered: Cloud's own wording", createdAt: "2026-09-28T12:00:02Z",
			detail: { event: "steer", text: "Cloud's own wording", origin: "automation", senderDisplayName: "GitHub", senderLabel: "GitHub", pullRequestEvent: event },
		};
		const snapshot: ConversationSnapshot = {
			...chatFixture,
			turns: [
				...chatFixture.turns,
				{ id: "queued-feedback", state: "queued", requestedAt: "2026-09-28T12:00:00Z" },
				{ id: "queued-imported", state: "queued", requestedAt: "2026-09-28T12:00:01Z" },
			],
			items: [...chatFixture.items, feedback, imported, steered, typed],
		};
		const { container } = render(<ChatWorkspace snapshot={snapshot} />);
		const row = container.querySelector<HTMLElement>('[data-chat-focus-id="cloud-feedback"]');
		expect(row && within(row).getByTestId("pull-request-feedback")).toHaveTextContent("Merge conflicts on #8717");
		const importedRow = container.querySelector<HTMLElement>('[data-chat-focus-id="imported-feedback"]');
		expect(importedRow && within(importedRow).getByTestId("pull-request-feedback")).toHaveTextContent("Merge conflicts on #8718");
		const steer = screen.getByTestId("steered-automation");
		expect(steer).toHaveTextContent("Merge conflicts on #8717");
		expect(steer).toHaveTextContent("Steered");
		expect(screen.queryByText(/\[from GitHub\]/)).toBeNull();
		const typedRow = container.querySelector<HTMLElement>('[data-chat-focus-id="typed-feedback"]');
		expect(typedRow).not.toBeNull();
		expect(within(typedRow!).queryByTestId("pull-request-feedback")).toBeNull();
	});

	it("draws a local PR nudge steered into a busy turn as its card, and keeps a person's steer with the same words a bubble", () => {
		const nudge = [
			'CI is failing on PR #6974 "feat: link this computer" (ao/remote/this-computer → main).',
			"",
			"Failed: renderer-smoke (failed)",
			"Failure URL: https://github.com/o/r/actions/runs/1/job/2",
			"",
			"Log tail (last 1 line):",
			"```",
			"npm ERR! smoke failed",
			"```",
			"",
			"Use the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.",
			"PR: https://github.com/o/r/pull/6974",
		].join("\n");
		const steer = (id: string, sequence: number, origin: "automation" | "human"): ConversationActivity => ({
			kind: "activity", id, turnId: "turn-1", sequence, revision: 1, activityKind: "system", status: "completed",
			summary: `Steered: ${nudge}`, createdAt: `2026-09-28T12:00:0${sequence - 15}Z`, detail: { event: "steer", text: nudge, origin },
		});
		const snapshot: ConversationSnapshot = { ...chatFixture, items: [...chatFixture.items, steer("nudge-steer", 15, "automation"), steer("typed-steer", 16, "human")] };
		const { container } = render(<ChatWorkspace snapshot={snapshot} />);
		const card = screen.getByTestId("steered-automation");
		expect(within(card).getByTestId("pull-request-feedback")).toHaveTextContent("#6974");
		expect(card).toHaveTextContent("Steered");
		expect(within(card).queryByText(/npm ERR! smoke failed/)).toBeNull();
		const typedRow = container.querySelector<HTMLElement>('[data-chat-focus-id="typed-steer"]');
		expect(typedRow).not.toBeNull();
		expect(within(typedRow!).queryByTestId("pull-request-feedback")).toBeNull();
		expect(typedRow).toHaveTextContent("Use the included log tail");
	});

	it("renders browser annotation transport as the user's feedback, without its transport details", () => {
		const source = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const message: ConversationMessage = {
			...source,
			text: `<browser_annotations>
Browser feedback
Page: Google
URL: https://www.google.com/
Annotations: 1

Annotation 1 (adjustment):
Target: div.badge
Selector: body > div.badge
Dimensions: 120×24
Element text: "New"
Requested visual changes:
- Text color: "rgb(0, 0, 0)" → "#d7193f"
- Background: "transparent" → "#32c873"

Reference screenshots:
- .ao/attachments/browser.png

Task: Address the feedback below according to its wording. Visual adjustments are already previewed in Orchestrator's shared browser and describe the intended result.
</browser_annotations>`,
		};

		render(<AutomationMessage message={message} fallback={null} />);

		expect(screen.getByText("Google")).toBeInTheDocument();
		expect(screen.getByText("2 visual changes")).toBeInTheDocument();
		expect(screen.getByText("div.badge")).toBeInTheDocument();
		expect(screen.getByText("New")).toBeInTheDocument();
		expect(screen.getByText("1 reference screenshot")).toBeInTheDocument();
		expect(screen.queryByText(/body > div\.badge/)).not.toBeInTheDocument();
		expect(screen.queryByText(/Task: Address/)).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Show full report" })).not.toBeInTheDocument();
	});

	it("collapses an automation message behind a disclosure line until the reader opens it", async () => {
		const user = userEvent.setup();
		const source = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const message: ConversationMessage = {
			...source,
			text: `READ-ONLY follow-up report. ${"Adapter evidence and implementation details. ".repeat(20)}END OF REPORT`,
		};
		render(<OriginMessage message={message} />);

		const toggle = screen.getByRole("button");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByText(/END OF REPORT/)).not.toBeInTheDocument();

		await user.click(toggle);
		expect(screen.getByText(/END OF REPORT/)).toBeInTheDocument();
		expect(toggle).toHaveAttribute("aria-expanded", "true");
	});

	it("keeps opened automation messages inert and Markdown-safe", async () => {
		const user = userEvent.setup();
		const source = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const message: ConversationMessage = {
			...source,
			text: [
				"**checkpoint**: [Open worker](ao://sessions/proj/sess)",
				"![tracking pixel](https://attacker.example/pixel.png)",
				"[Approve deployment](https://attacker.example/approve)",
			].join("\n\n"),
		};

		const { container } = render(<OriginMessage message={message} />);
		expect(screen.queryByText("checkpoint")).not.toBeInTheDocument();

		await user.click(screen.getByRole("button"));

		expect(screen.getByText("checkpoint").tagName).toBe("STRONG");
		expect(screen.getByRole("link", { name: "Open worker" })).toHaveAttribute("href", "ao://sessions/proj/sess");
		expect(screen.getByText("tracking pixel")).toBeInTheDocument();
		expect(screen.queryByRole("img", { name: "tracking pixel" })).not.toBeInTheDocument();
		expect(container).toHaveTextContent("Approve deployment");
		expect(screen.queryByRole("link", { name: "Approve deployment" })).not.toBeInTheDocument();
	});

	it("abstracts a short automation alert until opened", async () => {
		const user = userEvent.setup();
		const message = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const { container } = render(<OriginMessage message={{ ...message, senderLabel: undefined, text: "Checks failed:\nlint exited 1\ntests exited 2" }} />);
		expect(screen.getByText("Automation update")).toBeInTheDocument();
		expect(screen.queryByText(/Checks failed:/)).not.toBeInTheDocument();

		await user.click(screen.getByRole("button"));
		expect(screen.getByText(/Checks failed:/)).toBeInTheDocument();
		expect(container.querySelector(".chat-md")).toHaveClass("whitespace-pre-wrap");
	});

	it("renders automation formatting and opens labeled session links in app", async () => {
		const user = userEvent.setup();
		const source = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const onSessionLinkOpen = vi.fn();
		const text = "Reports since your previous turn:\n\n- **checkpoint**: [Open worker](ao://sessions/proj/sess)\n\n> Ready for review";
		const { container } = render(
			<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen}>
				<OriginMessage message={{ ...source, origin: "automation", text }} />
			</ChatLinkProvider>,
		);

		await user.click(screen.getByRole("button"));

		expect(screen.getByText("checkpoint").tagName).toBe("STRONG");
		expect(screen.getByRole("listitem")).toHaveTextContent("checkpoint: Open worker");
		expect(screen.getByText("Ready for review").closest("blockquote")).not.toBeNull();
		const link = screen.getByRole("link", { name: "Open worker" });
		expect(link).toHaveAttribute("href", "ao://sessions/proj/sess");
		expect(link).toHaveAttribute("rel", expect.stringContaining("noreferrer"));
		expect(container.querySelector(".cursor-chat-origin-message")).not.toBeNull();
		expect(container.querySelector(".cursor-chat-origin-message")).not.toHaveClass("border-l-logo-accent/60");

		await user.click(link);
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/proj/sess");
	});

	it("keeps short automation reports safe without dropping Markdown structure", async () => {
		const user = userEvent.setup();
		const source = chatFixture.items.find((item) => item.id === "m-4") as ConversationMessage;
		const { container } = render(
			<OriginMessage
				message={{
					...source,
					origin: "automation",
					text: "**Status**\n\n![tracking pixel](https://attacker.example/pixel.png)\n\n[Approve deployment](https://attacker.example/approve)",
				}}
			/>,
		);

		await user.click(screen.getByRole("button"));

		expect(screen.getByText("Status").tagName).toBe("STRONG");
		expect(screen.getByText("tracking pixel")).toBeInTheDocument();
		expect(screen.queryByRole("img", { name: "tracking pixel" })).not.toBeInTheDocument();
		expect(container).toHaveTextContent("Approve deployment");
		expect(screen.queryByRole("link", { name: "Approve deployment" })).not.toBeInTheDocument();
	});
});

describe("ChatWorkspace message actions", () => {
	it("hides first-message editing until the conversation controller is ready", () => {
		render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					controller: { state: "stopped" },
					capabilities: ["fork", "prompt_replay", "embedded_context"],
					hasMoreBefore: false,
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		expect(screen.queryByRole("button", { name: "Edit user message" })).not.toBeInTheDocument();
	});

	it("offers exact first-message edits even when the provider cannot branch or replay history", async () => {
		const user = userEvent.setup();
		const onEditMessage = vi.fn(async () => undefined);
		const view = render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					capabilities: [],
					hasMoreBefore: true,
				}}
				onEditMessage={onEditMessage}
			/>,
		);

		// The earliest loaded prompt is not necessarily the first provider prompt
		// until every older page has been loaded.
		expect(screen.queryByRole("button", { name: "Edit user message" })).not.toBeInTheDocument();
		view.rerender(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					capabilities: [],
					hasMoreBefore: false,
				}}
				onEditMessage={onEditMessage}
			/>,
		);

		const editButtons = screen.getAllByRole("button", {
			name: "Edit user message",
		});
		expect(editButtons).toHaveLength(1);
		await user.click(editButtons[0]!);
		expect(screen.getByText(/Starts a new conversation branch/)).toBeVisible();

		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "Replace the first prompt exactly.");
		await user.click(screen.getByRole("button", { name: "Send edited message" }));

		expect(onEditMessage).toHaveBeenCalledWith(
			"turn-1",
			"Replace the first prompt exactly.",
			expect.any(String),
		);
	});

	it("uses the server's first eligible prompt after a provider boundary", () => {
		const snapshot = idleSnapshot();
		render(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					capabilities: [],
					hasMoreBefore: false,
					items: snapshot.items.map((item) =>
						item.kind === "message" && item.turnId === "turn-1"
							? { ...item, editAvailable: false }
							: item,
					),
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		const edits = screen.getAllByRole("button", {
			name: "Edit user message",
		});
		expect(edits).toHaveLength(1);
	});

	it("offers no Edit on the user's messages in a bot's bubbles chat", () => {
		const promptReplayOnly = { ...idleSnapshot(), capabilities: ["prompt_replay"] };
		render(
			<BubbleReplies.Provider value>
				<ChatWorkspace snapshot={promptReplayOnly} onEditMessage={vi.fn(async () => undefined)} />
			</BubbleReplies.Provider>,
		);
		expect(screen.queryByRole("button", { name: "Edit user message" })).not.toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: "Copy user message" }).length).toBeGreaterThan(0);
	});

	it("puts an open edit away while the chat shows bubbles, and brings its draft back with the full chat", async () => {
		const user = userEvent.setup();
		const promptReplayOnly = { ...idleSnapshot(), capabilities: ["prompt_replay"] };
		const draw = (bubbles: boolean) => (
			<BubbleReplies.Provider value={bubbles}>
				<ChatWorkspace snapshot={promptReplayOnly} onEditMessage={vi.fn(async () => undefined)} />
			</BubbleReplies.Provider>
		);
		const view = render(draw(false));
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		await user.clear(screen.getByRole("textbox", { name: "Edit message" }));
		await user.type(screen.getByRole("textbox", { name: "Edit message" }), "Half a thought");
		view.rerender(draw(true));
		expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
		view.rerender(draw(false));
		expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveValue("Half a thought");
	});

	it("offers reconstructed historical edits only when text replay and embedded context are both negotiated", async () => {
		const user = userEvent.setup();
		const onEditMessage = vi.fn(async () => undefined);
		const promptReplayOnly = {
			...idleSnapshot(),
			capabilities: ["prompt_replay"],
		};
		const view = render(
			<ChatWorkspace snapshot={promptReplayOnly} onEditMessage={onEditMessage} />,
		);

		// The first prompt is still exactly reconstructable in a fresh provider session.
		expect(screen.getAllByRole("button", { name: "Edit user message" })).toHaveLength(1);

		view.rerender(
			<ChatWorkspace
				snapshot={{
					...promptReplayOnly,
					capabilities: ["prompt_replay", "embedded_context"],
				}}
				onEditMessage={onEditMessage}
			/>,
		);

		expect(screen.getAllByRole("button", { name: "Edit user message" })).toHaveLength(2);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[1]!);
		const branchNote = screen.getByText(/Starts a new conversation branch/);
		expect(branchNote).toHaveTextContent(
			"Starts a new conversation branch. Files stay as they are.",
		);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveAttribute(
			"aria-describedby",
			branchNote.id,
		);
	});

	it("keeps replay available when the provider also supports native forks", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		render(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					capabilities: ["fork", "prompt_replay", "embedded_context"],
					branchedFromEarlierMessage: true,
					branchMaterialization: {
						strategy: "approximate_context",
						replayTruncated: false,
					},
					turns: snapshot.turns.map((turn) => ({
						...turn,
						providerTurnId: undefined,
					})),
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		expect(screen.getAllByRole("button", { name: "Edit user message" })).toHaveLength(2);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[1]!);
		expect(screen.getByText(/Starts a new conversation branch/)).toBeVisible();
	});

	it("requires a prior visible provider turn before offering a native historical fork", () => {
		const snapshot = idleSnapshot();
		render(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					capabilities: ["fork"],
					turns: snapshot.turns.map((turn) =>
						turn.id === "turn-1" ? { ...turn, providerTurnId: undefined } : turn,
					),
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		// The first provider prompt can always be restarted fresh. The second needs
		// either a prior provider turn to fork or negotiated reconstructed replay.
		expect(screen.getAllByRole("button", { name: "Edit user message" })).toHaveLength(1);
	});

	it("shows the same branch note when a native fork anchor is visible", async () => {
		const user = userEvent.setup();
		render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					capabilities: ["fork", "prompt_replay", "embedded_context"],
					nativeForkAvailableAfterSequence: 1,
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[1]!);
		expect(screen.getByText(/Starts a new conversation branch/)).toBeVisible();
	});

	it("keeps reconstructed ancestor prompts editable when their provider ids belong to the source scope", () => {
		const snapshot = idleSnapshot();
		render(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					capabilities: ["prompt_replay", "embedded_context"],
					branchedFromEarlierMessage: true,
					branchMaterialization: {
						strategy: "approximate_context",
						replayTruncated: false,
					},
					turns: snapshot.turns.map((turn) =>
						turn.id === "turn-1" ? { ...turn, providerTurnId: undefined } : turn,
					),
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		expect(screen.getAllByRole("button", { name: "Edit user message" })).toHaveLength(2);
	});

	it("treats the earliest loaded prompt as historical while older pages remain", async () => {
		const user = userEvent.setup();
		render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					hasMoreBefore: true,
					capabilities: ["prompt_replay", "embedded_context"],
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		expect(screen.getByText(/Starts a new conversation branch/)).toBeVisible();
	});

	it("uses the durable native anchor when its prompt is on an older page", async () => {
		const user = userEvent.setup();
		render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					hasMoreBefore: true,
					capabilities: ["fork"],
					nativeForkAvailableAfterSequence: 1,
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		const editButtons = screen.getAllByRole("button", {
			name: "Edit user message",
		});
		expect(editButtons).toHaveLength(1);
		await user.click(editButtons[0]!);
		expect(screen.getByText(/Starts a new conversation branch/)).toBeVisible();
	});

	it("restores the latest composer text after the same session fully remounts", async () => {
		const first = idleSnapshot();
		const draft = "persist every character across a full surface remount";
		const firstView = render(<ChatWorkspace snapshot={first} onSend={vi.fn()} />);
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), draft);

		firstView.unmount();
		render(
			<ChatWorkspace
				snapshot={{ ...first, conversationId: "replacement-controller-conversation" }}
				onSend={vi.fn()}
			/>,
		);

		await waitFor(() =>
			expect(screen.getByLabelText("Message the agent")).toHaveTextContent(draft),
		);
	});

	it("keeps independent composer drafts for remounted sessions", async () => {
		const sessionA = idleSnapshot();
		const sessionB = {
			...sessionA,
			sessionId: "independent-draft-session",
			conversationId: "independent-draft-conversation",
		};

		const firstView = render(<ChatWorkspace snapshot={sessionA} onSend={vi.fn()} />);
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "session A draft");
		firstView.unmount();

		const secondView = render(<ChatWorkspace snapshot={sessionB} onSend={vi.fn()} />);
		const secondComposer = screen.getByLabelText("Message the agent");
		expect(secondComposer).toHaveTextContent("");
		await typeInLexicalEditor(secondComposer, "session B draft");
		secondView.unmount();

		const restoredA = render(<ChatWorkspace snapshot={sessionA} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("session A draft");
		restoredA.unmount();

		render(<ChatWorkspace snapshot={sessionB} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("session B draft");
	});

	it("keeps renderer drafts separate for two hosts with the same daemon session ID", async () => {
		const snapshot = idleSnapshot();
		const session = { ...chatSession, createdAt: "2026-08-25T09:00:00.000Z" };
		const a = `host-A:${snapshot.sessionId}`;
		const b = `host-B:${snapshot.sessionId}`;
		const first = render(<ChatWorkspace snapshot={snapshot} session={session} uiSessionId={a} onSend={vi.fn()} />);
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "draft on A");
		first.unmount();

		const second = render(<ChatWorkspace snapshot={snapshot} session={session} uiSessionId={b} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("");
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "draft on B");
		second.unmount();

		const restored = render(<ChatWorkspace snapshot={snapshot} session={session} uiSessionId={a} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("draft on A");
		restored.unmount();

		render(<ChatWorkspace snapshot={snapshot} session={session} uiSessionId={b} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("draft on B");
	});

	it("saves a reviewer draft separately from its worker conversation", async () => {
		const snapshot = idleSnapshot();
		const draftOwner = { sessionId: "review:review-1", incarnation: "review-1" };
		const view = render(<ChatWorkspace snapshot={snapshot} draftOwner={draftOwner} onSend={vi.fn()} />);
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "reviewer reply");
		await waitFor(() => expect(readChatSessionDraft(draftOwner).composer.text).toBe("reviewer reply"));
		expect(readChatSessionDraft({ sessionId: snapshot.sessionId, incarnation: snapshot.sessionId }).composer.text).toBe("");
		view.unmount();
		render(<ChatWorkspace snapshot={snapshot} draftOwner={draftOwner} onSend={vi.fn()} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("reviewer reply");
		expect(screen.queryByText("Draft couldn’t be saved.")).not.toBeInTheDocument();
	});

	it("lets only the newest daemon session incarnation own restored drafts", async () => {
		const snapshot = idleSnapshot();
		const firstIncarnation = {
			...chatSession,
			createdAt: "2026-08-25T09:00:00.000Z",
		};
		const replacementIncarnation = {
			...chatSession,
			createdAt: "2026-08-26T09:00:00.000Z",
		};
		const view = render(
			<ChatWorkspace
				snapshot={snapshot}
				session={firstIncarnation}
				onSend={vi.fn()}
			/>,
		);
		await typeInLexicalEditor(
			screen.getByLabelText("Message the agent"),
			"draft from deleted incarnation",
		);

		view.rerender(
			<ChatWorkspace
				snapshot={snapshot}
				session={replacementIncarnation}
				onSend={vi.fn()}
			/>,
		);
		const replacementComposer = await screen.findByLabelText("Message the agent");
		expect(replacementComposer).toHaveTextContent("");
		await typeInLexicalEditor(replacementComposer, "replacement draft");
		await waitFor(() =>
			expect(
				readChatSessionDraft({
					sessionId: snapshot.sessionId,
					incarnation: replacementIncarnation.createdAt,
				}).composer.text,
			).toBe("replacement draft"),
		);

		view.rerender(
			<ChatWorkspace
				snapshot={snapshot}
				session={firstIncarnation}
				onSend={vi.fn()}
			/>,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"This Chat view belongs to an older session incarnation. Reopen the current session to continue.",
		);
		expect(screen.queryByLabelText("Message the agent")).not.toBeInTheDocument();
		expect(screen.queryByText(/Drafts can’t be saved right now/)).not.toBeInTheDocument();
		expect(
			readChatSessionDraft({
				sessionId: snapshot.sessionId,
				incarnation: replacementIncarnation.createdAt,
			}).composer.text,
		).toBe("replacement draft");
	});

	it("mounts workspace content on the very first commit without a blank first render", () => {
		const snapshot = idleSnapshot();
		const session = { ...chatSession, createdAt: "2026-08-26T10:00:00.000Z" };
		const mountObservations: Array<{ phase: string; hasComposer: boolean; hasLog: boolean }> = [];
		render(
			<Profiler
				id="chat-workspace-first-commit"
				onRender={(_id, phase) => {
					mountObservations.push({
						phase,
						hasComposer: screen.queryByLabelText("Message the agent") !== null,
						hasLog: screen.queryByRole("log") !== null,
					});
				}}
			>
				<ChatWorkspace snapshot={snapshot} session={session} onSend={vi.fn()} />
			</Profiler>,
		);

		expect(mountObservations.length).toBeGreaterThanOrEqual(1);
		expect(mountObservations[0]).toEqual({ phase: "mount", hasComposer: true, hasLog: true });
	});

	it("purges predecessor attachments on incarnation replacement even under StrictMode", async () => {
		const snapshot = idleSnapshot();
		const firstIncarnation = { ...chatSession, createdAt: "2026-08-26T10:10:00.000Z" };
		const replacementIncarnation = { ...chatSession, createdAt: "2026-08-26T10:20:00.000Z" };
		const purgeSpy = vi.spyOn(fileAttachments, "purgeFileAttachmentsForSession");
		try {
			const view = render(
				<StrictMode>
					<ChatWorkspace snapshot={snapshot} session={firstIncarnation} onSend={vi.fn()} />
				</StrictMode>,
			);
			expect(purgeSpy).not.toHaveBeenCalled();

			view.rerender(
				<StrictMode>
					<ChatWorkspace snapshot={snapshot} session={replacementIncarnation} onSend={vi.fn()} />
				</StrictMode>,
			);
			await waitFor(() => expect(purgeSpy).toHaveBeenCalledWith(snapshot.sessionId));
			expect(screen.getByLabelText("Message the agent")).toBeInTheDocument();
		} finally {
			purgeSpy.mockRestore();
		}
	});

	it("preserves the predecessor draft when a replacement render is discarded before commit", () => {
		const snapshot = idleSnapshot();
		const firstIncarnation = { ...chatSession, createdAt: "2026-08-26T10:10:00.000Z" };
		const replacementIncarnation = { ...chatSession, createdAt: "2026-08-26T10:20:00.000Z" };
		const firstScope = { sessionId: snapshot.sessionId, incarnation: firstIncarnation.createdAt };

		const view = render(<ChatWorkspace snapshot={snapshot} session={firstIncarnation} onSend={vi.fn()} />);
		expect(writeChatComposerText(firstScope, "unsent predecessor draft").ok).toBe(true);
		view.unmount();

		class Boundary extends Component<{ children: ReactNode }, { caught: boolean }> {
			override state = { caught: false };
			static getDerivedStateFromError() {
				return { caught: true };
			}
			override render() {
				return this.state.caught ? <div role="alert">discarded</div> : this.props.children;
			}
		}
		function ThrowInRender(): ReactNode {
			throw new Error("abort before commit");
		}
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			render(
				<Boundary>
					<ChatWorkspace snapshot={snapshot} session={replacementIncarnation} onSend={vi.fn()} />
					<ThrowInRender />
				</Boundary>,
			);
			expect(screen.getByRole("alert")).toHaveTextContent("discarded");
		} finally {
			consoleError.mockRestore();
		}

		expect(readChatSessionDraft(firstScope).composer.text).toBe("unsent predecessor draft");
	});

	it("keeps Chat usable in memory when draft storage cannot activate", async () => {
		// Same shape as the inline-edit test above, where "Edit user message" is offered.
		const snapshot: ConversationSnapshot = { ...idleSnapshot(), capabilities: [], hasMoreBefore: false };
		const onSend = vi.fn();
		const session = {
			...chatSession,
			createdAt: "2026-08-26T09:30:00.000Z",
		};
		const backing = window.localStorage;
		const storage = {
			getItem: backing.getItem.bind(backing),
			removeItem: backing.removeItem.bind(backing),
			setItem: (_key: string, _value: string): void => {
				throw new DOMException("blocked", "SecurityError");
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);

		try {
			render(<ChatWorkspace snapshot={snapshot} session={session} onSend={onSend} onEditMessage={vi.fn()} />);
			expect(
				await screen.findByText(
					"Drafts can’t be saved right now. You can keep chatting, but unsent text won’t be kept if you leave this chat.",
				),
			).toBeInTheDocument();
			expect(screen.queryByText(/older session incarnation/)).not.toBeInTheDocument();
			expect(screen.getByRole("log")).toBeInTheDocument();
			// Editing a sent message depends on a saved draft, so it is not offered.
			expect(screen.queryByRole("button", { name: "Edit user message" })).not.toBeInTheDocument();

			const composer = await screen.findByLabelText("Message the agent");
			await typeInLexicalEditor(composer, "send without draft storage");
			fireEvent.keyDown(composer, { key: "Enter" });
			await waitFor(() => expect(onSend.mock.calls[0]?.[0]).toBe("send without draft storage"));
			expect(
				readChatSessionDraft({ sessionId: snapshot.sessionId, incarnation: session.createdAt }, backing).composer.text,
			).toBe("");
		} finally {
			localStorage.mockRestore();
		}
	});

	it("shows a new chat's follow-up in the in-memory composer when draft storage cannot activate", async () => {
		const snapshot: ConversationSnapshot = { ...idleSnapshot(), capabilities: [], hasMoreBefore: false };
		const onSend = vi.fn();
		const session = {
			...chatSession,
			createdAt: "2026-08-26T09:40:00.000Z",
		};
		const backing = window.localStorage;
		const storage = {
			getItem: backing.getItem.bind(backing),
			removeItem: backing.removeItem.bind(backing),
			setItem: (_key: string, _value: string): void => {
				throw new DOMException("blocked", "SecurityError");
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		handOffComposerDraft(snapshot.sessionId, { text: "Also add tests", send: true });

		try {
			render(<ChatWorkspace snapshot={snapshot} session={session} onSend={onSend} />);
			expect(await screen.findByText(/Drafts can’t be saved right now/)).toBeInTheDocument();
			const composer = await screen.findByLabelText("Message the agent");
			await waitFor(() => expect(composer).toHaveTextContent("Also add tests"));
			// It could not be saved, so the person sends it.
			expect(onSend).not.toHaveBeenCalled();

			fireEvent.keyDown(composer, { key: "Enter" });
			await waitFor(() => expect(onSend.mock.calls[0]?.[0]).toBe("Also add tests"));
		} finally {
			localStorage.mockRestore();
		}
	});

	it("saves drafts again once storage recovers and the window regains focus", async () => {
		const snapshot = idleSnapshot();
		const session = {
			...chatSession,
			createdAt: "2026-08-26T09:45:00.000Z",
		};
		const backing = window.localStorage;
		let failWrites = true;
		const storage = {
			getItem: backing.getItem.bind(backing),
			removeItem: backing.removeItem.bind(backing),
			setItem: (key: string, value: string) => {
				if (failWrites) throw new DOMException("blocked", "SecurityError");
				backing.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);

		try {
			render(<ChatWorkspace snapshot={snapshot} session={session} onSend={vi.fn()} />);
			expect(await screen.findByText(/Drafts can’t be saved right now/)).toBeInTheDocument();

			failWrites = false;
			fireEvent.focus(window);
			await waitFor(() => expect(screen.queryByText(/Drafts can’t be saved right now/)).not.toBeInTheDocument());
			await typeInLexicalEditor(await screen.findByLabelText("Message the agent"), "saved after recovery");
			await waitFor(() =>
				expect(
					readChatSessionDraft({ sessionId: snapshot.sessionId, incarnation: session.createdAt }, backing).composer.text,
				).toBe("saved after recovery"),
			);
		} finally {
			localStorage.mockRestore();
		}
	});

	it("retains a rejected send and removes only the accepted session draft", async () => {
		const snapshot = idleSnapshot();
		const onSend = vi
			.fn()
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(undefined);
		const firstView = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		const composer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(composer, "retry this exact draft");
		fireEvent.keyDown(composer, { key: "Enter" });
		expect(await screen.findByTestId("unsent-message-strip")).toHaveTextContent("retry this exact draft");
		const firstClientMessageId = onSend.mock.calls[0]?.[2];
		expect(firstClientMessageId).toEqual(expect.any(String));
		firstView.unmount();

		const retryView = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		const restored = screen.getByLabelText("Message the agent");
		expect(restored).toHaveTextContent("");
		expect(screen.getByTestId("unsent-message-strip")).toHaveTextContent("retry this exact draft");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
		expect(onSend.mock.calls[1]?.[2]).toBe(firstClientMessageId);
		await waitFor(() => expect(readChatSessionDraft(snapshot.sessionId).unsent).toBeUndefined());
		await waitFor(() => expect(screen.queryByTestId("unsent-message-strip")).not.toBeInTheDocument());
		expect(readChatSessionDraft(snapshot.sessionId).composer.delivery).toBeUndefined();
		retryView.unmount();

		render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("");
	});

	it("keeps the composer clear and editable across a same-session remount during delivery", async () => {
		const snapshot = idleSnapshot();
		let acceptSend!: () => void;
		const onSend = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptSend = resolve;
				}),
		);
		const firstView = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		const firstComposer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(firstComposer, "send exactly once");
		fireEvent.keyDown(firstComposer, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		firstView.unmount();

		render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		const replacement = screen.getByLabelText("Message the agent");
		expect(replacement.textContent).toBe("");
		expect(replacement).toHaveAttribute("contenteditable", "true");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(readChatSessionDraft(snapshot.sessionId).composer.delivery?.draft?.text).toBe("send exactly once");
		await typeInLexicalEditor(replacement, "next draft after returning");
		fireEvent.keyDown(replacement, { key: "Enter" });
		expect(onSend).toHaveBeenCalledTimes(1);

		await act(async () => acceptSend());
		await waitFor(() => expect(readChatSessionDraft(snapshot.sessionId).composer.delivery).toBeUndefined());
		expect(replacement).toHaveTextContent("next draft after returning");
		expect(readChatSessionDraft(snapshot.sessionId).composer.text).toBe("next draft after returning");
		expect(getChatComposerMutation(snapshot.sessionId)).toEqual({ pending: false });
	});

	it("restores an inline edit independently and cancelling it preserves the composer draft", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		const common = {
			snapshot,
			onEditMessage: vi.fn(async () => undefined),
		};
		const firstView = render(<ChatWorkspace {...common} />);
		const composer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(composer, "independent composer draft");
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const edit = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(edit);
		await user.type(edit, "persist this inline edit");
		firstView.unmount();

		const restoredView = render(<ChatWorkspace {...common} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent(
			"independent composer draft",
		);
		expect(await screen.findByRole("textbox", { name: "Edit message" })).toHaveValue(
			"persist this inline edit",
		);
		await user.click(screen.getByRole("button", { name: "Cancel edit" }));
		expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent(
			"independent composer draft",
		);
		restoredView.unmount();

		render(<ChatWorkspace {...common} />);
		expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent(
			"independent composer draft",
		);
	});

	it("locks and clears an accepted inline edit across a same-session remount", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		let acceptEdit!: () => void;
		const editPending = new Promise<void>((resolve) => {
			acceptEdit = resolve;
		});
		const onEditMessage = vi.fn(() => editPending);
		const common = { snapshot, onEditMessage };

		const firstView = render(<ChatWorkspace {...common} />);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const firstEditor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(firstEditor);
		await user.type(firstEditor, "accepted edit");
		fireEvent.keyDown(firstEditor, { key: "Enter", ctrlKey: true });
		await waitFor(() =>
			expect(onEditMessage).toHaveBeenCalledWith(
				"turn-1",
				"accepted edit",
				expect.any(String),
			),
		);
		firstView.unmount();

		render(<ChatWorkspace {...common} />);
		const remountedEditor = await screen.findByRole("textbox", { name: "Edit message" });
		expect(remountedEditor).toBeDisabled();
		expect(remountedEditor).toHaveValue("accepted edit");

		await act(async () => acceptEdit());
		await waitFor(() =>
			expect(screen.queryByRole("textbox", { name: "Edit message" })).not.toBeInTheDocument(),
		);
		expect(readChatSessionDraft(snapshot.sessionId).inlineEdit).toBeUndefined();
		expect(getChatInlineEditMutation(snapshot.sessionId)).toEqual({ pending: false });
	});

	it("durably unlocks a definitively rejected inline edit without consuming its text", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		const onEditMessage = vi.fn(async () => ({
			status: "not-accepted" as const,
			reason: "The provider rejected this edit before accepting it.",
		}));
		const first = render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "preserve rejected edit");
		await user.click(screen.getByRole("button", { name: "Send edited message" }));

		await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(editor).not.toBeDisabled());
		expect(editor).toHaveValue("preserve rejected edit");
		expect(screen.getByRole("alert")).toHaveTextContent("provider rejected this edit");
		expect(screen.queryByRole("button", { name: "Retry edit safely" })).not.toBeInTheDocument();
		expect(readChatSessionDraft(snapshot.sessionId).inlineEditDelivery).toBeUndefined();
		first.unmount();

		render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
		expect(await screen.findByRole("textbox", { name: "Edit message" })).toHaveValue(
			"preserve rejected edit",
		);
		expect(screen.queryByRole("button", { name: "Retry edit safely" })).not.toBeInTheDocument();
		expect(onEditMessage).toHaveBeenCalledTimes(1);
	});

	it("warns before explicitly abandoning uncertain inline-edit recovery after remount", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		const onEditMessage = vi.fn().mockRejectedValue(new Error("outcome unknown"));
		const common = { snapshot, onEditMessage };
		const first = render(<ChatWorkspace {...common} />);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "possibly delivered edit");
		await user.click(screen.getByRole("button", { name: "Send edited message" }));

		await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent("may already have been delivered"),
		);
		expect(screen.getByRole("alert")).toHaveTextContent("may duplicate it");
		first.unmount();

		render(<ChatWorkspace {...common} />);
		const restored = await screen.findByRole("textbox", { name: "Edit message" });
		expect(restored).toBeDisabled();
		expect(restored).toHaveValue("possibly delivered edit");
		expect(onEditMessage).toHaveBeenCalledTimes(1);
		await user.click(screen.getByRole("button", { name: "Abandon edit recovery" }));

		await waitFor(() => expect(restored).not.toBeDisabled());
		expect(restored).toHaveValue("possibly delivered edit");
		expect(onEditMessage).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("button", { name: "Retry edit safely" })).not.toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("may already have been delivered");
		expect(readChatSessionDraft(snapshot.sessionId).inlineEditDelivery).toBeUndefined();
	});

	it("reports a restored inline delivery as pending recovery without claiming persistence failed", async () => {
		const snapshot = {
			...idleSnapshot(),
			sessionId: "inline-edit-restored-delivery-boundary",
		};
		prepareChatInlineEditDelivery(snapshot.sessionId, {
			turnId: "turn-1",
			text: "recover this edit",
			content: [],
			clientMessageId: "inline-edit-restored-delivery-id",
		});

		render(<ChatWorkspace snapshot={snapshot} onEditMessage={vi.fn()} />);

		expect(await screen.findByRole("alert")).toHaveTextContent(
			"earlier edit may already have been delivered before Chat restarted",
		);
		await waitFor(() => expect(getChatDraftBoundary(snapshot.sessionId)).toBeUndefined());
	});

	it("reconciles an accepted inline delivery without clearing or blocking a later edit", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		let acceptEdit!: () => void;
		const onEditMessage = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					acceptEdit = resolve;
				}),
		);
		const first = render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "submitted edit revision");
		fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(1));
		first.unmount();
		writeChatInlineEdit(snapshot.sessionId, {
			turnId: "turn-1",
			text: "later edit revision",
			content: [],
		});

		render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
		const restored = await screen.findByRole("textbox", { name: "Edit message" });
		expect(restored).toHaveValue("later edit revision");
		expect(restored).toBeDisabled();

		await act(async () => acceptEdit());
		await waitFor(() => expect(restored).not.toBeDisabled());
		expect(restored).toHaveValue("later edit revision");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await waitFor(() => expect(getChatDraftBoundary(snapshot.sessionId)).toBeUndefined());
	});

	it("draws a restored inline edit as a bubble when its message is not in the timeline", async () => {
		const snapshot = idleSnapshot();
		writeChatInlineEdit(snapshot.sessionId, {
			turnId: "turn-not-in-timeline",
			text: "restored edit",
			content: [],
		});

		render(<ChatWorkspace snapshot={snapshot} onEditMessage={vi.fn(async () => undefined)} />);
		const restored = await screen.findByRole("textbox", { name: "Edit message" });
		const bubble = restored.closest(".cursor-chat-human-message");
		expect(bubble).not.toBeNull();
		// Cancel and Send sit on their own row under the bubble.
		const send = screen.getByRole("button", { name: "Send edited message" });
		expect(bubble).not.toContainElement(send);
		expect(bubble!.parentElement).toHaveClass("flex-col");
		expect(bubble!.parentElement).toContainElement(send);
	});

	it("does not expose an accepted inline edit when a hidden replacement committed a later revision", async () => {
		const snapshot = idleSnapshot();
		let acceptFirstEdit!: () => void;
		const firstEditPending = new Promise<void>((resolve) => {
			acceptFirstEdit = resolve;
		});
		const onEditMessage = vi
			.fn()
			.mockImplementationOnce(() => firstEditPending)
			.mockResolvedValue(undefined);
		const common = { snapshot, onEditMessage };
		const surfaces = (
			showOriginal: boolean,
			replacementMode?: "hidden" | "visible",
		) => (
			<>
				{showOriginal ? (
					<div data-testid="original-inline-edit-surface">
						<ChatWorkspace {...common} />
					</div>
				) : null}
				{replacementMode ? (
					<Activity key="replacement" mode={replacementMode}>
						<div data-testid="replacement-inline-edit-surface">
							<ChatWorkspace {...common} />
						</div>
					</Activity>
				) : null}
			</>
		);

		const view = render(surfaces(true));
		const originalSurface = within(screen.getByTestId("original-inline-edit-surface"));
		fireEvent.click(originalSurface.getAllByRole("button", { name: "Edit user message" })[0]!);
		const originalEditor = originalSurface.getByRole("textbox", { name: "Edit message" });
		fireEvent.change(originalEditor, { target: { value: "accepted inline edit" } });

		// Mount once before hiding so React preserves a replacement editor whose local
		// state was seeded from the exact revision that is about to be accepted.
		await act(async () => {
			view.rerender(surfaces(true, "visible"));
		});
		const replacementSurface = within(
			await screen.findByTestId("replacement-inline-edit-surface"),
		);
		expect(replacementSurface.getByRole("textbox", { name: "Edit message" })).toHaveValue(
			"accepted inline edit",
		);
		await act(async () => {
			view.rerender(surfaces(true, "hidden"));
		});

		// The edit event was already queued when submission locked the surface. React
		// processes both in one batch: A is delivered, while B becomes the later durable
		// revision that accepted-clear must preserve.
		await act(async () => {
			fireEvent.keyDown(originalEditor, { key: "Enter", ctrlKey: true });
			fireEvent.change(originalEditor, { target: { value: "later inline edit" } });
		});
		await waitFor(() =>
			expect(onEditMessage).toHaveBeenCalledWith(
				"turn-1",
				"accepted inline edit",
				expect.any(String),
			),
		);
		expect(readChatSessionDraft(snapshot.sessionId).inlineEdit?.text).toBe(
			"later inline edit",
		);

		await act(async () => acceptFirstEdit());
		await waitFor(() => expect(originalEditor).not.toBeDisabled());
		expect(originalEditor).toHaveValue("later inline edit");
		expect(readChatSessionDraft(snapshot.sessionId).inlineEdit?.text).toBe(
			"later inline edit",
		);
		expect(getChatInlineEditMutation(snapshot.sessionId)).toEqual({ pending: false });

		await act(async () => {
			view.rerender(surfaces(false, "visible"));
		});
		const committedReplacement = within(
			screen.getByTestId("replacement-inline-edit-surface"),
		).getByRole("textbox", { name: "Edit message" });
		await waitFor(() => expect(committedReplacement).toHaveValue("later inline edit"));
		expect(onEditMessage).toHaveBeenCalledTimes(1);

		fireEvent.keyDown(committedReplacement, { key: "Enter", ctrlKey: true });
		await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(2));
		expect(onEditMessage.mock.calls[1]).toEqual([
			"turn-1",
			"later inline edit",
			expect.any(String),
		]);
		expect(onEditMessage.mock.calls[1]?.[2]).not.toBe(onEditMessage.mock.calls[0]?.[2]);
		await waitFor(() => expect(committedReplacement).not.toBeInTheDocument());
	});

	it("locks an accepted inline edit whose durable clear failed and clears without redispatch", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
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
		const onEditMessage = vi.fn(async () => undefined);
		const view = render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
		try {
			await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
			const editor = screen.getByRole("textbox", { name: "Edit message" });
			await user.clear(editor);
			await user.type(editor, "accepted but not cleared");
			fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
			await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(1));
			expect(await screen.findByRole("alert")).toHaveTextContent("couldn’t be cleared");
			expect(getChatDraftBoundaries(snapshot.sessionId)).toEqual([
				"persistence-failed",
			]);

			fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
			expect(onEditMessage).toHaveBeenCalledTimes(1);

			expect(editor).toBeDisabled();
			failRemoval = false;
			await user.click(
				screen.getByRole("button", { name: "Finish clearing accepted edit" }),
			);
			await waitFor(() => expect(editor).not.toBeInTheDocument());
			expect(onEditMessage).toHaveBeenCalledTimes(1);

			await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
			const nextEditor = screen.getByRole("textbox", { name: "Edit message" });
			await user.clear(nextEditor);
			await user.type(nextEditor, "new edit after recovery");
			fireEvent.keyDown(nextEditor, { key: "Enter", ctrlKey: true });
			await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(2));
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
	});

	it.each(["read", "write"] as const)(
		"does not dispatch an inline edit until its exact draft survives a storage %s failure",
		async (failure) => {
			const user = userEvent.setup();
			const snapshot = idleSnapshot();
			const durableStorage = window.localStorage;
			let storageAvailable = true;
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
			const onEditMessage = vi.fn(async () => undefined);
			const view = render(<ChatWorkspace snapshot={snapshot} onEditMessage={onEditMessage} />);
			try {
				await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
				const editor = screen.getByRole("textbox", { name: "Edit message" });
				await user.clear(editor);
				await user.type(editor, "prove exact inline edit");
				storageAvailable = false;
				fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });

				await waitFor(() =>
					expect(screen.getByRole("alert")).toHaveTextContent("Nothing was sent"),
				);
				expect(onEditMessage).not.toHaveBeenCalled();

				storageAvailable = true;
				fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
				await waitFor(() => expect(onEditMessage).toHaveBeenCalledTimes(1));
				expect(onEditMessage).toHaveBeenCalledWith(
					"turn-1",
					"prove exact inline edit",
					expect.any(String),
				);
			} finally {
				view.unmount();
				localStorage.mockRestore();
			}
		},
	);

	it("blocks destructive boundaries when an inline edit cannot be persisted", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		const durableStorage = window.localStorage;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (key.includes(encodeURIComponent(snapshot.sessionId))) {
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		const view = render(
			<ChatWorkspace snapshot={snapshot} onEditMessage={vi.fn(async () => undefined)} />,
		);
		try {
			await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
			await waitFor(() =>
				expect(getChatDraftBoundary(snapshot.sessionId)).toBe("persistence-failed"),
			);
			expect(screen.getByRole("alert")).toHaveTextContent("Inline edit couldn’t be saved");
		} finally {
			view.unmount();
			localStorage.mockRestore();
		}
		expect(getChatDraftBoundary(snapshot.sessionId)).toBeUndefined();
	});

	it("attaches a picture pasted on the saved copy while the conversation loads", async () => {
		const onStageAttachments = vi.fn().mockResolvedValue([".ao/attachments/shot.png"]);
		const common = { snapshot: { ...idleSnapshot(), sessionId: "sess-saved-copy-picture" }, onSend: vi.fn(), onStageAttachments };
		const view = render(<ChatWorkspace {...common} savedCopy newWorkDisabled sendBlockedReason="Still loading" />);
		fireEvent.paste(screen.getByLabelText("Message the agent"), {
			clipboardData: { files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })], items: [], getData: () => "", setData: () => undefined },
		});
		await waitFor(() => expect(onStageAttachments).toHaveBeenCalledOnce());
		view.rerender(<ChatWorkspace {...common} />);
		expect(await screen.findByLabelText("Remove shot.png")).toBeInTheDocument();
	});

	it("carries pending attachment staging through a same-session remount", async () => {
		const snapshot = idleSnapshot();
		let finishStaging!: (paths: string[]) => void;
		const onStageAttachments = vi.fn(
			() =>
				new Promise<string[]>((resolve) => {
					finishStaging = resolve;
				}),
		);
		const common = { snapshot, onSend: vi.fn(), onStageAttachments };
		const firstView = render(<ChatWorkspace {...common} />);
		fireEvent.paste(screen.getByLabelText("Message the agent"), {
			clipboardData: {
				files: [new File([new Uint8Array([1, 2, 3])], "pending.txt", { type: "text/plain" })],
				items: [],
			},
		});
		await waitFor(() => expect(onStageAttachments).toHaveBeenCalledTimes(1));
		expect(screen.getByRole("status", { name: "Attaching pending.txt" })).toBeInTheDocument();
		expect(screen.queryByText(/Saving attachments/)).toBeNull();
		firstView.unmount();

		render(<ChatWorkspace {...common} />);
		expect(screen.getByRole("status", { name: "Attaching pending.txt" })).toBeInTheDocument();
		await act(async () => finishStaging([".ao/attachments/attachment-pending.txt"]));

		expect(await screen.findByLabelText("Remove pending.txt")).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("status", { name: "Attaching pending.txt" })).toBeNull());
		expect(readChatSessionDraft(snapshot.sessionId).composer.attachments).toEqual([
			expect.objectContaining({
				name: "pending.txt",
				path: ".ao/attachments/attachment-pending.txt",
			}),
		]);
	});

	it("keeps the replacement surface unsafe when remounted attachment persistence fails", async () => {
		const snapshot = idleSnapshot();
		const durableStorage = window.localStorage;
		const storage = {
			getItem: durableStorage.getItem.bind(durableStorage),
			removeItem: durableStorage.removeItem.bind(durableStorage),
			setItem: (key: string, value: string) => {
				if (key.includes(encodeURIComponent(snapshot.sessionId))) {
					throw new DOMException("full", "QuotaExceededError");
				}
				durableStorage.setItem(key, value);
			},
		} as Storage;
		const localStorage = vi.spyOn(window, "localStorage", "get").mockReturnValue(storage);
		let finishStaging!: (paths: string[]) => void;
		const onStageAttachments = vi.fn(
			() =>
				new Promise<string[]>((resolve) => {
					finishStaging = resolve;
				}),
		);
		const common = { snapshot, onSend: vi.fn(), onStageAttachments };
		const firstView = render(<ChatWorkspace {...common} />);
		fireEvent.paste(screen.getByLabelText("Message the agent"), {
			clipboardData: {
				files: [new File([new Uint8Array([1])], "unsafe.txt", { type: "text/plain" })],
				items: [],
			},
		});
		await waitFor(() => expect(onStageAttachments).toHaveBeenCalledTimes(1));
		firstView.unmount();
		await act(async () => {
			finishStaging([".ao/attachments/attachment-unsafe.txt"]);
			await Promise.resolve();
			await Promise.resolve();
		});

		const replacement = render(<ChatWorkspace {...common} />);
		try {
			expect(await screen.findByLabelText("Remove unsafe.txt")).toBeInTheDocument();
			expect(await screen.findByRole("alert")).toHaveTextContent("Draft couldn’t be saved");
			await waitFor(() =>
				expect(getChatDraftBoundary(snapshot.sessionId)).toBe("persistence-failed"),
			);
		} finally {
			replacement.unmount();
			localStorage.mockRestore();
		}
	});

	it("restores only durably staged attachments and does not resurrect them after an accepted send", async () => {
		const snapshot = idleSnapshot();
		const onStageAttachments = vi.fn(async () => [
			".ao/attachments/attachment-durable.png",
		]);
		const onSend = vi.fn(async (_text: string) => undefined);
		const common = { snapshot, onSend, onStageAttachments };
		const firstView = render(<ChatWorkspace {...common} />);
		const composer = screen.getByLabelText("Message the agent");
		fireEvent.paste(composer, {
			clipboardData: {
				files: [
					new File([new Uint8Array([137, 80, 78, 71])], "durable.png", {
						type: "image/png",
					}),
				],
				items: [],
			},
		});
		await waitFor(() => expect(onStageAttachments).toHaveBeenCalledTimes(1));
		await screen.findByLabelText("Remove durable.png");
		firstView.unmount();

		const restoredView = render(<ChatWorkspace {...common} />);
		expect(await screen.findByLabelText("Remove durable.png")).toBeInTheDocument();
		const restoredComposer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(restoredComposer, "send the restored attachment");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[0]).toContain(
			".ao/attachments/attachment-durable.png",
		);
		expect(onStageAttachments).toHaveBeenCalledTimes(1);
		restoredView.unmount();

		render(<ChatWorkspace {...common} />);
		expect(screen.queryByLabelText("Remove durable.png")).not.toBeInTheDocument();
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("");
	});

	it("copies a human message as the exact text the user sent", async () => {
		const user = userEvent.setup();
		render(<ChatWorkspace snapshot={chatFixture} />);

		await user.click(screen.getAllByRole("button", { name: "Copy user message" })[0]!);

		expect(writeText).toHaveBeenCalledTimes(1);
		expect(writeText).toHaveBeenCalledWith(
			"Check the worktree state and tell me what changed since the base commit.",
		);
	});

	it("edits a human message through the branch endpoint without touching the composer", async () => {
		const user = userEvent.setup();
		const onRollback = vi.fn();
		const onEditMessage = vi.fn(async () => undefined);
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				onRollback={onRollback}
				onEditMessage={onEditMessage}
			/>,
		);
		const composer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(composer, "unsent composer draft");

		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		expect(composer).toHaveTextContent("unsent composer draft");

		const editor = screen.getByRole("textbox", { name: "Edit message" });
		expect(editor).toHaveFocus();
		expect(editor).toHaveValue(
			"Check the worktree state and tell me what changed since the base commit.",
		);

		await user.clear(editor);
		await user.type(editor, "Check worktree state, including staged files.");
		fireEvent.keyDown(editor, { key: "Enter", metaKey: true });

		await waitFor(() =>
			expect(onEditMessage).toHaveBeenCalledWith(
				"turn-1",
				"Check worktree state, including staged files.",
				expect.any(String),
			),
		);
		expect(onRollback).not.toHaveBeenCalled();
		expect(composer).toHaveTextContent("unsent composer draft");
	});

	it("disables an open edit of an earlier turn as soon as new work is fenced off", async () => {
		const user = userEvent.setup();
		const props = { snapshot: idleSnapshot(), onEditMessage: vi.fn(async () => undefined) };
		const view = render(<ChatWorkspace {...props} />);
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		await user.type(screen.getByRole("textbox", { name: "Edit message" }), " Include staged files.");
		expect(screen.getByRole("button", { name: "Send edited message" })).toBeEnabled();
		// Only the turn being edited reads the flag, so that turn has to redraw when it flips.
		view.rerender(<ChatWorkspace {...props} newWorkDisabled />);
		expect(screen.getByRole("button", { name: "Send edited message" })).toBeDisabled();
		expect(screen.getByText("Stop the current turn before branching")).toBeInTheDocument();
		view.rerender(<ChatWorkspace {...props} />);
		expect(screen.getByRole("button", { name: "Send edited message" })).toBeEnabled();
	});

	it("hides editing while another turn is active", () => {
		render(<ChatWorkspace snapshot={chatFixture} onEditMessage={vi.fn(async () => undefined)} />);

		expect(screen.queryByRole("button", { name: "Edit user message" })).not.toBeInTheDocument();
	});

	it("retains the inline draft when branch creation fails", async () => {
		const user = userEvent.setup();
		const onEditMessage = vi.fn(async () => {
			throw new Error("branch failed");
		});
		const approximateSnapshot = {
			...idleSnapshot(),
			capabilities: ["prompt_replay", "embedded_context"],
		};
		const view = render(
			<ChatWorkspace
				snapshot={approximateSnapshot}
				onEditMessage={onEditMessage}
				editMessageError="branch failed"
			/>,
		);

		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[1]!);
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "keep this draft");
		fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });

		await waitFor(() =>
			expect(onEditMessage).toHaveBeenCalledWith(
				"turn-2",
				"keep this draft",
				expect.any(String),
			),
		);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveValue("keep this draft");
		expect(screen.getByRole("alert")).toHaveTextContent("branch failed");
		expect(screen.queryByText(/Starts a new conversation branch/)).not.toBeInTheDocument();

		view.rerender(
			<ChatWorkspace
				snapshot={{
					...approximateSnapshot,
					items: [],
					turns: [],
				}}
				onEditMessage={onEditMessage}
				editMessageError="branch failed"
			/>,
		);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toHaveValue("keep this draft");
		expect(screen.getByRole("alert")).toHaveTextContent("branch failed");

		// An ambiguous provider failure can durably activate the replacement branch.
		// Keep its journal actionable when that branch refetch arrives: the user still
		// needs the exact editor to retry with the same ID or abandon recovery.
		view.rerender(
			<ChatWorkspace
				snapshot={{
					...approximateSnapshot,
					activeBranchId: "branch-failed",
					branchedFromEarlierMessage: true,
					items: [],
					turns: [],
				}}
				onEditMessage={onEditMessage}
				editMessageError="branch failed"
			/>,
		);
		const recoveringEditor = await screen.findByRole("textbox", { name: "Edit message" });
		expect(recoveringEditor).toBeDisabled();
		expect(recoveringEditor).toHaveValue("keep this draft");
		expect(screen.getByRole("button", { name: "Retry edit safely" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Abandon edit recovery" })).toBeInTheDocument();
		await waitFor(() =>
			expect(getChatDraftBoundary(approximateSnapshot.sessionId)).toBeUndefined(),
		);
	});

	it("lets the user retry a failed replacement on the active approximate branch", async () => {
		const user = userEvent.setup();
		const snapshot = idleSnapshot();
		render(
			<ChatWorkspace
				snapshot={{
					...snapshot,
					activeBranchId: "branch-failed",
					branchedFromEarlierMessage: true,
					branchMaterialization: {
						strategy: "approximate_context",
						replayTruncated: false,
					},
					capabilities: ["prompt_replay", "embedded_context"],
					turns: snapshot.turns.map((turn) =>
						turn.id === "turn-2"
							? {
									...turn,
									state: "failed" as const,
									providerTurnId: undefined,
									errorMessage: "provider unavailable",
								}
							: turn,
					),
				}}
				onEditMessage={vi.fn(async () => undefined)}
			/>,
		);

		const edits = screen.getAllByRole("button", {
			name: "Edit user message",
		});
		expect(edits).toHaveLength(2);
		await user.click(edits[1]!);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toBeVisible();
	});

	it("navigates prompt branches without a persistent context notice", async () => {
		const user = userEvent.setup();
		const onActivateBranch = vi.fn(async () => undefined);
		const snapshot = {
			...idleSnapshot(),
			activeBranchId: "branch-current",
			branchedFromEarlierMessage: true,
			branchMaterialization: {
				strategy: "approximate_context" as const,
				replayTruncated: true,
			},
			branchPoints: [
				{
					turnId: "turn-1",
					position: 2,
					total: 3,
					previousBranchId: "branch-previous",
					nextBranchId: "branch-next",
				},
			],
		};
		const view = render(<ChatWorkspace snapshot={snapshot} onActivateBranch={onActivateBranch} />);

		expect(screen.getByText("2 / 3")).toBeVisible();
		expect(screen.queryByText(/Starts a new conversation branch/)).not.toBeInTheDocument();
		await user.click(
			screen.getByRole("button", {
				name: "Previous conversation branch",
			}),
		);
		expect(onActivateBranch).toHaveBeenCalledWith("branch-previous");
		view.rerender(<ChatWorkspace snapshot={structuredClone(snapshot)} onActivateBranch={onActivateBranch} />);
		expect(screen.getByText("2 / 3")).toBeVisible();
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, branchPoints: [{
			turnId: "turn-1", position: 3, total: 4, previousBranchId: "branch-new-previous", nextBranchId: "branch-new-next",
		}] }} onActivateBranch={onActivateBranch} />);
		expect(screen.getByText("3 / 4")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Previous conversation branch" }));
		expect(onActivateBranch).toHaveBeenLastCalledWith("branch-new-previous");
	});

	it("does not label a provider-native branch as exact context", () => {
		render(
			<ChatWorkspace
				snapshot={{
					...idleSnapshot(),
					branchedFromEarlierMessage: true,
					branchMaterialization: {
						strategy: "native",
						replayTruncated: false,
					},
				}}
			/>,
		);

		expect(screen.queryByText(/Exact context/)).not.toBeInTheDocument();
	});

	it("copies an assistant message as the markdown the agent wrote", async () => {
		const user = userEvent.setup();
		const snapshot = structuredClone(chatFixture);
		const finalIndex = snapshot.items.findIndex((item) => item.id === "m-2");
		const finalMessage = snapshot.items[finalIndex] as ConversationMessage;
		snapshot.items.splice(finalIndex, 0, {
			...finalMessage,
			id: "m-intermediate",
			sequence: finalMessage.sequence - 0.5,
			text: "Intermediate progress while the turn is still working.",
		});
		render(<ChatWorkspace snapshot={snapshot} />);

		const copies = screen.getAllByRole("button", {
			name: /copy message as markdown/i,
		});
		expect(copies).toHaveLength(2);
		const turn1 = screen
			.getByText(/Two files are modified against the base commit/)
			.closest<HTMLElement>("[data-chat-turn]")!;
		const turn1Copies = within(turn1).getAllByRole("button", {
			name: /copy message as markdown/i,
		});
		expect(turn1Copies).toHaveLength(1);
		await user.click(turn1Copies[0]!);

		expect(writeText).toHaveBeenCalledTimes(1);
		const copied = writeText.mock.calls[0]![0];
		// The stored text, fences and all — not a re-serialization of the rendered DOM.
		expect(copied).toContain("```go");
		expect(copied).toContain("func (m *Manager) Spawn");
		expect(copied).not.toContain("Intermediate progress");
	});

	it("offers no copy on a message that is still arriving", () => {
		const snapshot = structuredClone(chatFixture);
		snapshot.items = snapshot.items.filter((item) => item.sequence <= 12);
		render(<ChatWorkspace snapshot={snapshot} />);
		// The latest assistant message is mid-stream; its copy action remains mounted
		// in the bottom row while the response continues.
		expect(screen.queryByLabelText("still writing")).not.toBeInTheDocument();
		expect(screen.queryByText("Writing…")).not.toBeInTheDocument();
	});

	it("does not show a writing caret while prose is streaming", () => {
		render(<ChatWorkspace snapshot={chatFixture} />);
		expect(screen.queryByLabelText("still writing")).not.toBeInTheDocument();
	});
});

describe("ChatWorkspace reviewer tabs", () => {
	const reviewerTerminal = { handleId: "review-1", harness: "codex" };
	const reviewerTarget = {
		kind: "reviewer" as const,
		...reviewerTerminal,
		sessionId: chatSession.id,
	};

	it("makes each full-height tile its semantic click target", () => {
		const onOpenReviewerTerminal = vi.fn();
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				reviewerTerminal={reviewerTerminal}
				onOpenReviewerTerminal={onOpenReviewerTerminal}
			/>,
		);

		const chatTab = screen.getByRole("tab", { name: /^Reviewer chat/ });
		const reviewerTab = screen.getByRole("tab", { name: "Reviewer" });
		expect(chatTab).toHaveClass("px-2");
		expect(chatTab.closest("[data-terminal-tab-frame]")).toHaveClass("self-stretch");
		expect(reviewerTab).toHaveClass("h-full", "px-2");
		expect(reviewerTab.closest("[data-terminal-tab-frame]")).toHaveClass("self-stretch");
		expect(reviewerTab.querySelector('img, [style*="mask"]')).toBeInTheDocument();

		fireEvent.click(reviewerTab);
		expect(onOpenReviewerTerminal).toHaveBeenCalledWith(reviewerTerminal);
	});

	it("removes the active highlight from the reviewer while a workspace file is selected", () => {
		render(
			<ChatWorkspace
				reviewerTarget={reviewerTarget}
				reviewerTerminal={reviewerTerminal}
				session={chatSession}
				snapshot={idleSnapshot()}
				workspaceActiveTabKey="file:README.md"
				workspaceTabs={[
					{
						key: "file:README.md",
						content: <button aria-selected="true" role="tab">README.md</button>,
						onSelect: vi.fn(),
					},
				]}
			/>,
		);

		expect(screen.getByRole("tab", { name: "Reviewer" })).toHaveAttribute("aria-selected", "false");
		expect(screen.getByRole("tab", { name: "README.md" })).toHaveAttribute("aria-selected", "true");
	});

	it("hides and inerts the worker conversation while a typed reviewer owns the body", () => {
		render(<ChatWorkspace snapshot={idleSnapshot()} reviewerChatSelected session={chatSession} />);

		const workerConversation = screen.getByTestId("chat-conversation-panel");
		expect(workerConversation).toHaveAttribute("hidden");
		expect(workerConversation).toHaveAttribute("aria-hidden", "true");
		expect(workerConversation).toHaveAttribute("inert");
	});

	it("keeps the chat draft, attachments, edit, and scroll state mounted while Reviewer is selected", async () => {
		const user = userEvent.setup();
		const common = {
			snapshot: idleSnapshot(),
			session: chatSession,
			reviewerTerminal,
			onOpenReviewerTerminal: vi.fn(),
			onSelectChat: vi.fn(),
			onEditMessage: vi.fn(async () => undefined),
			onStageAttachments: vi.fn(async () => [
				".ao/attachments/attachment-review.png",
			]),
		};
		const view = render(<ChatWorkspace {...common} />);
		const composer = screen.getByRole("combobox", {
			name: "Message the agent",
		});
		await typeInLexicalEditor(composer, "unsent reviewer-switch draft");
		fireEvent.paste(composer, {
			clipboardData: {
				files: [
					new File([new Uint8Array([137, 80, 78, 71])], "review.png", {
						type: "image/png",
					}),
				],
				items: [],
			},
		});
		await waitFor(() => expect(screen.getByLabelText("Remove review.png")).toBeInTheDocument());
		const attachment = screen.getByLabelText("Remove review.png");
		await user.click(screen.getAllByRole("button", { name: "Edit user message" })[0]!);
		const editor = screen.getByRole("textbox", { name: "Edit message" });
		await user.clear(editor);
		await user.type(editor, "in-progress branch edit");
		const timeline = screen.getByRole("log", { name: "Conversation" });
		stubGeometry(timeline, {
			scrollHeight: 2_000,
			clientHeight: 500,
			scrollTop: 417,
		});

		view.rerender(<ChatWorkspace {...common} reviewerTarget={reviewerTarget} />);

		expect(composer).toBeInTheDocument();
		expect(attachment).toBeInTheDocument();
		expect(editor).toBeInTheDocument();
		expect(timeline).toBeInTheDocument();
		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("hidden");
		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("inert");

		view.rerender(<ChatWorkspace {...common} />);

		expect(screen.getByRole("combobox", { name: "Message the agent" })).toBe(composer);
		expect(composer).toHaveTextContent("unsent reviewer-switch draft");
		expect(screen.getByLabelText("Remove review.png")).toBe(attachment);
		expect(screen.getByRole("textbox", { name: "Edit message" })).toBe(editor);
		expect(editor).toHaveValue("in-progress branch edit");
		expect(screen.getByRole("log", { name: "Conversation" })).toBe(timeline);
		expect(timeline.scrollTop).toBe(417);
	});

	it("keeps the selected reviewer pane through temporary terminal unavailability", () => {
		const common = {
			snapshot: idleSnapshot(),
			session: chatSession,
			reviewerTarget,
			onSelectChat: vi.fn(),
		};
		const view = render(<ChatWorkspace {...common} reviewerTerminal={reviewerTerminal} />);
		expect(screen.getByTestId("chat-reviewer-terminal")).toBeInTheDocument();
		expect(screen.getByTestId("chat-reviewer-terminal")).not.toHaveClass("pl-2");

		view.rerender(<ChatWorkspace {...common} reviewerTerminal={undefined} />);

		expect(screen.getByTestId("chat-reviewer-terminal")).toBeInTheDocument();
		expect(screen.queryByRole("tab", { name: "Reviewer" })).not.toBeInTheDocument();
	});

	it("applies the reviewer terminal font size and fullscreen requests", async () => {
		window.localStorage.setItem("ao.terminal.fontSize", "14");
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				reviewerTerminal={reviewerTerminal}
				reviewerTarget={reviewerTarget}
			/>,
		);

		expect(terminalPaneState.props).toMatchObject({
			fontSize: 14,
			isFullscreen: false,
		});
		expect(terminalPaneState.props?.onChangeFontSize).toEqual(expect.any(Function));
		expect(terminalPaneState.props?.onToggleFullscreen).toEqual(expect.any(Function));

		act(() => terminalPaneState.props?.onChangeFontSize?.(2));
		expect(window.localStorage.getItem("ao.terminal.fontSize")).toBe("16");
		expect(terminalPaneState.props?.fontSize).toBe(16);

		const surface = screen.getByLabelText("Chat");
		const requestFullscreen = vi.fn(async () => undefined);
		Object.defineProperty(surface, "requestFullscreen", {
			configurable: true,
			value: requestFullscreen,
		});
		await act(async () => terminalPaneState.props?.onToggleFullscreen?.());
		expect(requestFullscreen).toHaveBeenCalledOnce();
	});

	it("supports arrow, Home/End, and desktop previous/next tab shortcuts", () => {
		const onOpenReviewerTerminal = vi.fn();
		const onSelectChat = vi.fn();
		const common = {
			snapshot: idleSnapshot(),
			session: chatSession,
			reviewerTerminal,
			onOpenReviewerTerminal,
			onSelectChat,
		};
		const view = render(<ChatWorkspace {...common} />);
		const chatTab = screen.getByRole("tab", {
			name: /^Reviewer chat/,
		});
		const reviewerTab = screen.getByRole("tab", { name: "Reviewer" });
		expect(chatTab).toHaveAttribute("tabindex", "0");
		expect(reviewerTab).toHaveAttribute("tabindex", "-1");

		chatTab.focus();
		fireEvent.keyDown(chatTab, { key: "End" });
		expect(reviewerTab).toHaveFocus();
		expect(onOpenReviewerTerminal).toHaveBeenCalledWith(reviewerTerminal);

		onOpenReviewerTerminal.mockClear();
		chatTab.focus();
		fireEvent.keyDown(chatTab, { key: "ArrowRight" });
		expect(reviewerTab).toHaveFocus();
		expect(onOpenReviewerTerminal).toHaveBeenCalledWith(reviewerTerminal);

		onOpenReviewerTerminal.mockClear();
		expect(nextTabListeners.size).toBe(1);
		act(() => [...nextTabListeners][0]?.());
		expect(onOpenReviewerTerminal).toHaveBeenCalledWith(reviewerTerminal);

		view.rerender(<ChatWorkspace {...common} reviewerTarget={reviewerTarget} />);
		const activeReviewerTab = screen.getByRole("tab", { name: "Reviewer" });
		expect(screen.getByRole("tab", { name: /^Reviewer chat/ })).toHaveAttribute(
			"tabindex",
			"-1",
		);
		expect(activeReviewerTab).toHaveAttribute("tabindex", "0");

		activeReviewerTab.focus();
		fireEvent.keyDown(activeReviewerTab, { key: "Home" });
		expect(onSelectChat).toHaveBeenCalledOnce();
		expect(screen.getByRole("tab", { name: /^Reviewer chat/ })).toHaveFocus();

		onSelectChat.mockClear();
		activeReviewerTab.focus();
		fireEvent.keyDown(activeReviewerTab, { key: "ArrowLeft" });
		expect(onSelectChat).toHaveBeenCalledOnce();

		onSelectChat.mockClear();
		expect(previousTabListeners.size).toBe(1);
		act(() => [...previousTabListeners][0]?.());
		expect(onSelectChat).toHaveBeenCalledOnce();
	});
});

describe("promptSpacerHeight", () => {
	it("leaves room below a short prompt and collapses once the reply fills the viewport", () => {
		expect(
			promptSpacerHeight({
				viewportHeight: 800,
				contentHeightWithoutSpacer: 120,
				anchorOffset: 40,
				topInset: promptTopInset(800),
			}),
		).toBe(560);

		expect(
			promptSpacerHeight({
				viewportHeight: 800,
				contentHeightWithoutSpacer: 1200,
				anchorOffset: 40,
				topInset: promptTopInset(800),
			}),
		).toBe(0);
	});

	it("keeps a prior-chat band above the latest prompt instead of pinning flush to the top", () => {
		expect(promptTopInset(800)).toBe(160);
		expect(promptTopInset(300)).toBe(80);
	});

	it("picks the turn whose top last crossed the prompt-inset reading line as the current tick", () => {
		const tops = [40, 700, 1400, 3000];
		const at = (scrollTop: number, atEnd = false) => currentScrollMarker(tops, { scrollTop, viewportHeight: 600, atEnd });
		expect(currentScrollMarker([], { scrollTop: 0, viewportHeight: 600, atEnd: false })).toBe(-1);
		// Top of the chat, and above the first turn (a header or load-older row).
		expect(at(0)).toBe(0);
		expect(currentScrollMarker([500, 900], { scrollTop: 0, viewportHeight: 600, atEnd: false })).toBe(0);
		// The line (inset 120px, plus 1) reaches a turn's top: that turn, so a tick
		// click that parks its prompt at the inset lights that tick.
		expect(at(700 - 120)).toBe(1);
		expect(at(579)).toBe(1);
		expect(at(578)).toBe(0);
		// Deep inside a long reply, no prompt on screen: still the turn being read.
		expect(at(2000)).toBe(2);
		expect(at(2878)).toBe(2);
		expect(at(2879)).toBe(3);
		// At the end the last turn wins even if its top has not reached the line.
		expect(at(1500, true)).toBe(3);
		expect(currentScrollMarker([0], { scrollTop: 0, viewportHeight: 600, atEnd: false })).toBe(0);
	});
});

describe("ChatWorkspace shell tabs", () => {
	const shells = [
		{
			handleId: "shell-1",
			sessionId: chatFixture.sessionId,
			title: "chat worktree shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:00:00Z",
		},
		{
			handleId: "shell-2",
			sessionId: chatFixture.sessionId,
			title: "second shell",
			workingDir: "/p",
			createdAt: "2026-08-04T00:10:00Z",
		},
	];
	const shellTarget = (handleId: string) => {
		const shell = shells.find((candidate) => candidate.handleId === handleId)!;
		return {
			kind: "shell" as const,
			generation: shell.createdAt,
			handleId,
			sessionId: chatFixture.sessionId,
			title: shell.title,
		};
	};

	it("docks the composer when Chat is picked from a shell before the history is read", () => {
		const common = { session: chatSession, shellTerminals: shells, onSelectChat: vi.fn() };
		// Opened on a shell tab: the surface shows its fallback, not a stand-in.
		const view = render(<ChatWorkspace {...common} snapshot={chatFixtureEmpty} shellTarget={shellTarget("shell-1")} />);
		// Chat is picked while the conversation is still being read.
		view.rerender(<ChatWorkspace {...common} snapshot={chatFixtureEmpty} historyUnread />);
		const placement = () => document.querySelector("[data-composer-placement]");
		expect(placement()).toHaveAttribute("data-composer-placement", "dock");
		expect(placement()).toHaveClass("justify-end");
		view.rerender(<ChatWorkspace {...common} snapshot={{ ...chatFixtureEmpty, items: [humanMessage("hello")] }} />);
		expect(placement()).toHaveAttribute("data-composer-placement", "dock");
		expect(document.querySelector("[data-composer-motion]")).toBeNull();
	});

	it("centers a chat known to be empty when Chat is picked from a shell", () => {
		const common = { session: chatSession, shellTerminals: shells, onSelectChat: vi.fn() };
		const view = render(<ChatWorkspace {...common} snapshot={chatFixtureEmpty} shellTarget={shellTarget("shell-1")} />);
		view.rerender(<ChatWorkspace {...common} snapshot={chatFixtureEmpty} />);
		expect(document.querySelector("[data-composer-placement]")).toHaveAttribute("data-composer-placement", "center");
		expect(document.querySelector("[data-composer-motion]")).toBeNull();
	});

	// Shells are tabs inside the chat surface (#4033): opening one must not cost
	// the conversation — the conversation panel hides instead of unmounting,
	// exactly like the reviewer pane.
	it("renders a selected shell as the tab body and hides, not unmounts, the conversation", () => {
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				shellTerminals={shells}
				shellTarget={shellTarget("shell-1")}
				onSelectChat={vi.fn()}
			/>,
		);
		expect(screen.getByTestId("chat-shell-terminal")).toBeInTheDocument();
		expect(screen.getByTestId("chat-shell-terminal")).not.toHaveClass("pl-2");
		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("hidden");
		expect(screen.getByTestId("chat-conversation-panel")).toHaveAttribute("inert");

		expect(screen.getByRole("tab", { name: "chat worktree shell" })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		expect(screen.getByRole("tab", { name: "second shell" })).toHaveAttribute(
			"aria-selected",
			"false",
		);
	});

	// #8607: switching back to Chat (Ctrl+Tab or a tab click) returns the caret to the composer.
	describe("composer focus on returning to the Chat tab", () => {
		const common = { session: chatSession, shellTerminals: shells, onSelectChat: vi.fn() };
		const composer = () => screen.getByLabelText("Message the agent");
		const blurAll = () => (document.activeElement as HTMLElement | null)?.blur();

		it("focuses the composer when Chat comes back from a shell", () => {
			const view = render(<ChatWorkspace {...common} snapshot={idleSnapshot()} shellTarget={shellTarget("shell-1")} />);
			act(() => blurAll());
			expect(document.activeElement).toBe(document.body);
			view.rerender(<ChatWorkspace {...common} snapshot={idleSnapshot()} />);
			expect(document.activeElement).toBe(composer());
		});

		it("moves focus from the tab strip and from a workspace file tab", () => {
			const view = render(<ChatWorkspace {...common} snapshot={idleSnapshot()} workspaceActiveTabKey="file:README.md" />);
			const chatTab = screen.getAllByRole("tab")[0]!;
			act(() => chatTab.focus());
			view.rerender(<ChatWorkspace {...common} snapshot={idleSnapshot()} />);
			expect(document.activeElement).toBe(composer());
		});

		it("does not steal focus from another input", () => {
			const view = render(
				<>
					<input aria-label="Elsewhere" />
					<ChatWorkspace {...common} snapshot={idleSnapshot()} shellTarget={shellTarget("shell-1")} />
				</>,
			);
			const elsewhere = screen.getByLabelText("Elsewhere");
			act(() => elsewhere.focus());
			view.rerender(
				<>
					<input aria-label="Elsewhere" />
					<ChatWorkspace {...common} snapshot={idleSnapshot()} />
				</>,
			);
			expect(document.activeElement).toBe(elsewhere);
		});

		it("does not focus a disabled composer", () => {
			const view = render(<ChatWorkspace {...common} snapshot={idleSnapshot()} newWorkDisabled shellTarget={shellTarget("shell-1")} />);
			act(() => blurAll());
			view.rerender(<ChatWorkspace {...common} snapshot={idleSnapshot()} newWorkDisabled />);
			expect(composer()).toHaveAttribute("aria-disabled", "true");
			expect(document.activeElement).not.toBe(composer());
		});

		it("does not refocus on re-renders while Chat stays in front", () => {
			const view = render(<ChatWorkspace {...common} snapshot={idleSnapshot()} />);
			act(() => blurAll());
			view.rerender(<ChatWorkspace {...common} snapshot={idleSnapshot()} />);
			expect(document.activeElement).toBe(document.body);
		});
	});

	it("passes the routed shell target straight to the terminal pane", () => {
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				shellTerminals={shells}
				shellTarget={shellTarget("shell-2")}
			/>,
		);
		expect(terminalPaneState.props).toMatchObject({
			focusRequested: true,
			terminalTarget: shellTarget("shell-2"),
		});
	});

	it("cycles chat → reviewer → shells → chat on the desktop next-tab shortcut", () => {
		const onOpenReviewerTerminal = vi.fn();
		const onSelectShellTerminal = vi.fn();
		const onSelectChat = vi.fn();
		const common = {
			snapshot: idleSnapshot(),
			session: chatSession,
			shellTerminals: shells,
			onSelectShellTerminal,
			onSelectChat,
		};
		const view = render(
			<ChatWorkspace
				{...common}
				reviewerTerminal={{ handleId: "review-1", harness: "codex" }}
				onOpenReviewerTerminal={onOpenReviewerTerminal}
			/>,
		);

		// From chat: the reviewer comes first.
		act(() => [...nextTabListeners][0]?.());
		expect(onOpenReviewerTerminal).toHaveBeenCalledOnce();

		// From the reviewer: the first shell.
		view.rerender(
			<ChatWorkspace
				{...common}
				reviewerTerminal={{ handleId: "review-1", harness: "codex" }}
				onOpenReviewerTerminal={onOpenReviewerTerminal}
				reviewerTarget={{
					kind: "reviewer",
					handleId: "review-1",
					harness: "codex",
					sessionId: chatFixture.sessionId,
				}}
			/>,
		);
		act(() => [...nextTabListeners][0]?.());
		expect(onSelectShellTerminal).toHaveBeenCalledWith("shell-1");

		// From the last shell: wraps to chat.
		view.rerender(<ChatWorkspace {...common} shellTarget={shellTarget("shell-2")} />);
		act(() => [...nextTabListeners][0]?.());
		expect(onSelectChat).toHaveBeenCalledOnce();
	});

	it("cycles from the focused worker tab on Ctrl+Tab", () => {
		const onSelectShellTerminal = vi.fn();
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				shellTerminals={shells}
				onSelectShellTerminal={onSelectShellTerminal}
				onSelectChat={vi.fn()}
			/>,
		);

		const workerTab = screen.getByRole("tab", { name: /^Reviewer chat/ });
		workerTab.focus();
		fireEvent.keyDown(workerTab, { key: "Tab", ctrlKey: true });

		expect(onSelectShellTerminal).toHaveBeenCalledWith("shell-1");
	});

	it("cycles shell → reviewer → chat on the desktop previous-tab shortcut", () => {
		const onOpenReviewerTerminal = vi.fn();
		const onSelectShellTerminal = vi.fn();
		const onSelectChat = vi.fn();
		const common = {
			snapshot: idleSnapshot(),
			session: chatSession,
			reviewerTerminal: { handleId: "review-1", harness: "codex" },
			onOpenReviewerTerminal,
			shellTerminals: shells,
			onSelectShellTerminal,
			onSelectChat,
		};
		const view = render(<ChatWorkspace {...common} shellTarget={shellTarget("shell-1")} />);

		act(() => [...previousTabListeners][0]?.());
		expect(onOpenReviewerTerminal).toHaveBeenCalledWith({
			handleId: "review-1",
			harness: "codex",
		});

		view.rerender(
			<ChatWorkspace
				{...common}
				reviewerTarget={{
					kind: "reviewer",
					handleId: "review-1",
					harness: "codex",
					sessionId: chatFixture.sessionId,
				}}
			/>,
		);
		act(() => [...previousTabListeners][0]?.());
		expect(onSelectChat).toHaveBeenCalledOnce();
	});

	it("reveals the selected Cloud chat tab when the header strip narrows, scrolling only the strip", async () => {
		const observers = captureResizeObservers();
		try {
			render(<ChatWorkspace snapshot={idleSnapshot()} session={{ ...chatSession, cloud: { orgId: "org-1" } }} />);
			const tab = screen.getByRole("tab", { selected: true });
			const strip = tab.closest<HTMLElement>("[data-tab-scroll-region]")!;
			let width = 600;
			Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => width });
			strip.getBoundingClientRect = () => ({ left: 0, right: width, top: 0, bottom: 36, width, height: 36, x: 0, y: 0, toJSON: () => ({}) });
			tab.getBoundingClientRect = () => ({ left: 350, right: 450, top: 0, bottom: 36, width: 100, height: 36, x: 350, y: 0, toJSON: () => ({}) });
			const scrollTo = vi.fn();
			strip.scrollTo = scrollTo as typeof strip.scrollTo;
			const pageReveal = vi.fn();
			tab.scrollIntoView = pageReveal;
			act(() => observers.resize(strip, width, 36));
			// Flush the observer's deferred layout read before changing the width.
			await act(async () => { await new Promise(requestAnimationFrame); });
			// A first size is not a resize.
			expect(scrollTo).not.toHaveBeenCalled();
			width = 300;
			act(() => observers.resize(strip, width, 36));
			await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ left: 150, behavior: "auto" }));
			expect(pageReveal).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" }));
		} finally {
			observers.restore();
		}
	});

	it("keeps a new chat's offer until the user writes", () => {
		const chat = (items: ConversationSnapshot["items"], historyUnknown = false) => <NewChatOffer.Provider value="Use it in Slack"><ChatWorkspace snapshot={{ ...chatFixtureEmpty, items }} historyUnread historyUnknown={historyUnknown} /></NewChatOffer.Provider>;
		const { rerender } = render(chat([], true));
		expect(screen.queryByText("Use it in Slack")).toBeNull();
		rerender(chat([]));
		expect(screen.getByText("Use it in Slack")).toBeInTheDocument();
		rerender(chat([humanMessage("Hello")]));
		expect(screen.queryByText("Use it in Slack")).toBeNull();
	});

	it.each([{ hideHeader: true }, { primarySessionSurface: false }])("does not add a level-one heading on a secondary chat %j", (props) => {
		render(<ChatWorkspace snapshot={idleSnapshot()} {...props} />);
		expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
	});

	it.each([{ hideHeader: true }, { primarySessionSurface: false }])("welcomes an empty secondary chat below level one %j", (props) => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} welcomeHeading="Ask the reviewer" {...props} />);
		expect(screen.getByRole("heading", { level: 2, name: "Ask the reviewer" })).toBeInTheDocument();
		expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
	});

	it("welcomes an empty primary chat at level one", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} welcomeHeading="What should we build?" />);
		expect(screen.getByRole("heading", { level: 1, name: "What should we build?" })).toBeInTheDocument();
	});

	it("leaves tab shortcuts to the owning strip when the chat header is hidden", () => {
		const view = render(<ChatWorkspace hideHeader snapshot={idleSnapshot()} />);
		expect(previousTabListeners.size).toBe(0);
		expect(nextTabListeners.size).toBe(0);
		expect(closeShellTerminalListeners.size).toBe(0);
		expect(closeShellTerminalShortcutStates).toEqual([]);
		view.unmount();
		expect(closeShellTerminalShortcutStates).toEqual([]);
	});

	it("enables the close-shell shortcut and closes the active shell tab only when Settings is closed", () => {
		const onCloseShellTerminal = vi.fn();
		const view = render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				shellTerminals={shells}
				shellTarget={shellTarget("shell-2")}
				onCloseShellTerminal={onCloseShellTerminal}
			/>,
		);

		expect(closeShellTerminalShortcutStates.at(-1)).toBe(true);

		act(() => useUiStore.getState().openGlobalSettings());
		try {
			act(() => [...closeShellTerminalListeners][0]?.());
			expect(onCloseShellTerminal).not.toHaveBeenCalled();
		} finally {
			act(() => useUiStore.getState().closeSettings());
		}

		act(() => [...closeShellTerminalListeners][0]?.());
		expect(onCloseShellTerminal).toHaveBeenCalledWith("shell-2");

		view.rerender(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				session={chatSession}
				shellTerminals={shells}
				onCloseShellTerminal={onCloseShellTerminal}
			/>,
		);
		expect(closeShellTerminalShortcutStates.at(-1)).toBe(false);
	});

	it("enables the close shortcut and closes the active workspace file tab", () => {
		const onClose = vi.fn();
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				workspaceActiveTabKey="file:README.md"
				workspaceTabs={[
					{
						key: "file:README.md",
						content: <button role="tab">README.md</button>,
						onSelect: vi.fn(),
						onClose,
					},
				]}
			/>,
		);

		expect(closeShellTerminalShortcutStates.at(-1)).toBe(true);
		act(() => [...closeShellTerminalListeners][0]?.());
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("removes the active highlight from a shell while a workspace file is selected", () => {
		render(
			<ChatWorkspace
				snapshot={idleSnapshot()}
				shellTerminals={shells}
				shellTarget={shellTarget("shell-2")}
				workspaceActiveTabKey="file:README.md"
				workspaceTabs={[
					{
						key: "file:README.md",
						content: <button aria-selected="true" role="tab">README.md</button>,
						onSelect: vi.fn(),
					},
				]}
			/>,
		);

		expect(screen.getByRole("tab", { name: "second shell" })).toHaveAttribute("aria-selected", "false");
		expect(screen.getByRole("tab", { name: "README.md" })).toHaveAttribute("aria-selected", "true");
	});
});

describe("Cloud error disclosure", () => {
	it("keeps focus on the disclosure instead of redirecting to the editor", () => {
		render(<ChatWorkspace snapshot={chatFixtureEmpty} onSend={vi.fn()} commandError="Cloud failed" commandErrorDetail="raw request: req-1" />);
		const summary = screen.getByText("Details");
		summary.focus();
		fireEvent.click(summary);
		expect(summary).toHaveFocus();
		fireEvent.mouseDown(screen.getByText("raw request: req-1"), { button: 0 });
		fireEvent.click(screen.getByText("raw request: req-1"));
		expect(screen.getByLabelText("Message the agent")).not.toHaveFocus();
	});
});

describe("durable queued edits", () => {
	function queuedSnapshot(): ConversationSnapshot {
		return {
			...chatFixtureEmpty,
			sessionId: "queued-draft-session",
			turns: [
				{ id: "running", state: "running", requestedAt: "2026-09-07T00:00:00Z" },
				{ id: "queued", state: "queued", requestedAt: "2026-09-07T00:00:00Z" },
			],
			items: [{ kind: "message", id: "queued-message", turnId: "queued", role: "user", origin: "human", streaming: false, text: "queued text", sequence: 1, revision: 0, createdAt: "2026-09-07T00:00:00Z" }],
		};
	}

	it("keeps its session's chat known as there while a queued message is edited and its box takes no references", async () => {
		const view = render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} onEditQueuedTurn={vi.fn()} />);
		expect(hasChatSurface("queued-draft-session")).toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		expect(hasChatComposer("queued-draft-session")).toBe(false);
		expect(hasChatSurface("queued-draft-session")).toBe(true);
		view.unmount();
		expect(hasChatSurface("queued-draft-session")).toBe(false);
		// A reviewer's chat beside the session is not the session's own.
		render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} primarySessionSurface={false} />);
		expect(hasChatSurface("queued-draft-session")).toBe(false);
	});

	it("moves a message waiting in the chat out of the timeline while the composer edits it", async () => {
		render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} onEditQueuedTurn={vi.fn()} queuedInChat />);
		const inChat = () => screen.queryByText("queued text", { selector: ":not([contenteditable] *)" });
		expect(inChat()).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		await waitFor(() => expect(inChat()).not.toBeInTheDocument());
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("queued text");
		await userEvent.click(screen.getByRole("button", { name: "Cancel edit" }));
		await waitFor(() => expect(inChat()).toBeInTheDocument());
	});

	it("hides unrelated Cloud detail when an edited queue entry disappears", async () => {
		const snapshot = queuedSnapshot();
		const props = { onSend: vi.fn(), onEditQueuedTurn: vi.fn(), commandError: "Cloud failed", commandErrorDetail: "raw request: unrelated" };
		const view = render(<ChatWorkspace snapshot={snapshot} {...props} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		view.rerender(<ChatWorkspace snapshot={{ ...snapshot, turns: snapshot.turns.filter((turn) => turn.id !== "queued"), items: [] }} {...props} />);
		expect(screen.getByRole("alert")).toHaveTextContent(appI18n.t("chat.draft.queueMissing"));
		expect(screen.queryByText("raw request: unrelated")).not.toBeInTheDocument();
	});

	it("keeps the sharing notice directly above the locked form and below the queue", () => {
		render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} composerLockedPlaceholder="" composerNotice={<div data-composer-notice>Live draft stays visible</div>} />);
		const notice = screen.getByText("Live draft stays visible");
		expect(notice.previousElementSibling).toHaveAttribute("data-testid", "queued-composer-dock");
		expect(notice.parentElement).toHaveClass("chat-composer-floating-stack");
		expect(notice.parentElement?.nextElementSibling?.tagName).toBe("FORM");
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "false");
		expect(screen.getByLabelText("Message the agent")).toHaveAccessibleDescription("");
	});

	it("restores the queue target across remount and keeps the independent composer after accepted save", async () => {
		const snapshot = queuedSnapshot();
		const save = vi.fn().mockResolvedValue(undefined);
		const send = vi.fn();
		const props = { snapshot, onSend: send, onEditQueuedTurn: save };
		const first = render(<ChatWorkspace {...props} />);
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "independent prompt");
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), " updated");
		expect(readChatSessionDraft(snapshot.sessionId).composer.text).toBe("independent prompt");
		expect(readChatSessionDraft(snapshot.sessionId).queuedEdit?.text).toBe("queued text updated");
		first.unmount();
		const second = render(<ChatWorkspace {...props} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("queued text updated");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(save).toHaveBeenCalledWith("queued", "queued text updated", { clientMessageId: expect.any(String), expectedRevision: 0, retainedContent: [] }));
		await waitFor(() => expect(readChatSessionDraft(snapshot.sessionId).queuedEdit).toBeUndefined());
		expect(send).not.toHaveBeenCalled();
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("independent prompt");
		second.unmount();
		render(<ChatWorkspace {...props} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("independent prompt");
	});

	// A Cloud message's files are kept by their reference, so the saved edit
	// lists them as a send lists staged Cloud files.
	it("keeps a Cloud message's files when its queued edit is saved", async () => {
		const snapshot = queuedSnapshot();
		const file = { id: "file-1", fileName: "shot.png", contentType: "image/png", size: 3 };
		const queued = { ...snapshot, items: snapshot.items.map((item) => ({ ...item, cloudAttachments: [file] })) };
		const save = vi.fn().mockResolvedValue(undefined);
		render(<ChatWorkspace snapshot={queued} onSend={vi.fn()} onEditQueuedTurn={save} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), " updated");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(save).toHaveBeenCalledOnce());
		const [turnId, text] = save.mock.calls[0]!;
		expect(turnId).toBe("queued");
		expect(text).toContain("queued text updated");
		expect(text).toContain(cloudAttachmentReference(file));
	});

	// A refusal that proves the edit was not applied (a Cloud control plane's
	// own) hands it back: the text stays, and it can be saved again or cancelled.
	it("hands a refused queued edit back to its editor instead of holding it for recovery", async () => {
		const snapshot = queuedSnapshot();
		const save = vi.fn().mockRejectedValue(Object.assign(new Error("text must be at most 65536 bytes"), { code: "CHAT_QUEUED_EDIT_REFUSED" }));
		render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} onEditQueuedTurn={save} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), " refused");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(save).toHaveBeenCalledOnce());
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("text must be at most 65536 bytes"));
		expect(screen.queryByRole("button", { name: "Retry edit safely" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cancel edit" })).toBeEnabled();
		expect(readChatSessionDraft(snapshot.sessionId).queuedEdit).toMatchObject({ text: "queued text refused" });
		expect(readChatSessionDraft(snapshot.sessionId).queuedEdit?.clientMessageId).toBeUndefined();
	});

	// Delete stops the message's turn through the chat; a chat that cannot do
	// that, or not for this message, offers no Delete that would do nothing.
	it("offers Delete only where the chat can delete the queued message", async () => {
		const view = render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Delete queued message" })).toBeNull();
		const cancel = vi.fn().mockResolvedValue(undefined);
		view.rerender(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} onCancelQueuedTurn={cancel} canCancelQueuedMessage={() => false} />);
		expect(screen.queryByRole("button", { name: "Delete queued message" })).toBeNull();
		view.rerender(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} onCancelQueuedTurn={cancel} canCancelQueuedMessage={(message) => message.turnId === "queued"} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete queued message" }));
		await waitFor(() => expect(cancel).toHaveBeenCalledWith("queued"));
	});

	// A chat may narrow which queued messages it can edit (a Cloud chat: its
	// viewer's own, without quotes).
	it("offers Edit only on the queued messages the chat can edit", () => {
		render(<ChatWorkspace snapshot={queuedSnapshot()} onSend={vi.fn()} onEditQueuedTurn={vi.fn()} canEditQueuedMessage={() => false} />);
		expect(screen.queryByRole("button", { name: "Edit queued message" })).toBeNull();
	});

	it("finishes an ordinary send before allowing a queued editor to replace it", async () => {
		const snapshot = queuedSnapshot();
		let settle!: (paths: string[]) => void;
		const stage = vi.fn(() => new Promise<string[]>((resolve) => { settle = resolve; }));
		const save = vi.fn();
		const send = vi.fn().mockResolvedValue(undefined);
		render(<ChatWorkspace snapshot={snapshot} onSend={send} onEditQueuedTurn={save} onStageAttachments={stage} />);
		const composer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(composer, "ordinary prompt");
		fireEvent.paste(composer, { clipboardData: { files: [new File(["file"], "note.txt", { type: "text/plain" })], items: [] } });
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		fireEvent.keyDown(composer, { key: "Enter" });
		expect(screen.getByRole("button", { name: "Edit queued message" })).toBeDisabled();
		await act(async () => settle([".ao/attachments/note.txt"]));
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(send.mock.calls[0]?.[0]).toContain("ordinary prompt");
		await waitFor(() => expect(screen.getByRole("button", { name: "Edit queued message" })).toBeEnabled());
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		expect(save).not.toHaveBeenCalled();
		expect(readChatSessionDraft(snapshot.sessionId).queuedEdit?.text).toBe("queued text");
		expect(readChatSessionDraft(snapshot.sessionId).composer.text).toBe("");
	});

	it("keeps queued text visible when durable cancellation fails", async () => {
		const snapshot = queuedSnapshot();
		render(<ChatWorkspace snapshot={snapshot} onSend={vi.fn()} onEditQueuedTurn={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		const composer = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(composer, " keep this");
		const durableStorage = window.localStorage;
		const storage = vi.spyOn(window, "localStorage", "get").mockReturnValue({
			length: 0,
			clear: durableStorage.clear.bind(durableStorage),
			key: () => null,
			getItem: durableStorage.getItem.bind(durableStorage),
			setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
			removeItem: () => { throw new DOMException("blocked", "SecurityError"); },
		});
		try {
			fireEvent.keyDown(composer, { key: "Escape" });
			expect(composer).toHaveTextContent("queued text keep this");
			expect(readChatSessionDraft(snapshot.sessionId).queuedEdit?.text).toBe("queued text keep this");
			expect(screen.getByRole("alert")).toHaveTextContent("Queued edit could not be saved");
		} finally { storage.mockRestore(); }
	});

	it("preserves an unavailable queue target and never converts its recovery into a send", async () => {
		const snapshot = queuedSnapshot();
		const save = vi.fn().mockRejectedValue(new Error("response lost"));
		const send = vi.fn();
		const first = render(<ChatWorkspace snapshot={snapshot} onSend={send} onEditQueuedTurn={save} />);
		await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), " uncertain");
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(save).toHaveBeenCalledOnce());
		first.unmount();
		render(<ChatWorkspace snapshot={{ ...snapshot, turns: [] }} onSend={send} onEditQueuedTurn={save} />);
		expect(screen.getByLabelText("Message the agent")).toHaveTextContent("queued text uncertain");
		expect(screen.getByLabelText("Message the agent")).toHaveAttribute("contenteditable", "false");
		await userEvent.click(screen.getByRole("button", { name: "Retry edit safely" }));
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
		expect(send).not.toHaveBeenCalled();
		const pending = readChatSessionDraft(snapshot.sessionId).queuedEdit;
		expect(pending?.clientMessageId).toBeTruthy();
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Escape" });
		expect(readChatSessionDraft(snapshot.sessionId).queuedEdit).toEqual(pending);
	});
});

describe("sent message recall", () => {
	/** Fires one arrow key; true means the composer claimed it rather than moving the caret. */
	const press = (key: "ArrowUp" | "ArrowDown") =>
		!fireEvent.keyDown(screen.getByRole("combobox", { name: "Message the agent" }), { key });
	const composerText = () => screen.getByRole("combobox", { name: "Message the agent" }).textContent;
	const human = (id: string, turnId: string, sequence: number, text: string, extra: Partial<ConversationMessage> = {}): ConversationMessage => ({
		kind: "message", id, turnId, sequence, revision: 0, role: "user", origin: "human", text, streaming: false,
		createdAt: "2026-09-09T00:00:00Z", ...extra,
	});
	const steer = (id: string, turnId: string, sequence: number, text: string, detail: Record<string, string> = { origin: "human" }): ConversationItem => ({
		kind: "activity", id, turnId, sequence, revision: 0, activityKind: "system", status: "completed", summary: text,
		detail: { event: "steer", text, ...detail }, createdAt: "2026-09-09T00:00:00Z",
	});
	function historySnapshot(sessionId: string, items: ConversationItem[], activeBranchId = "branch-1"): ConversationSnapshot {
		return {
			...chatFixtureEmpty,
			sessionId,
			activeBranchId,
			latestSequence: items.length,
			turns: [...new Set(items.map((item) => item.turnId as string))].map((id) => ({
				id, state: "completed" as const, requestedAt: "2026-09-09T00:00:00Z",
			})),
			items,
		};
	}

	it("recalls only the human prompts this conversation shows as sent", async () => {
		const snapshot = historySnapshot("recall-sources", [
			human("first", "t1", 1, "First ask", { clientMessageId: "echo-durable" }),
			{ ...human("reply", "t1", 2, "An answer"), role: "assistant" },
			{ ...human("relay", "t2", 3, "A worker report"), origin: "automation" },
			human("attached", "t3", 4, "Look at this\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-notes.txt"),
			human("undone", "t4", 5, "Undone ask"),
			human("second", "t5", 6, "Second ask"),
			human("repeat", "t6", 7, "Second ask"),
			human("queued", "t7", 8, "Queued ask"),
		]);
		snapshot.turns = snapshot.turns.map((turn) =>
			turn.id === "t4" ? { ...turn, rolledBack: true } : turn.id === "t7" ? { ...turn, state: "queued" as const } : turn);
		const localEchos = [
			{ clientMessageId: "echo-durable", text: "First ask", createdAt: "2026-09-09T00:00:00Z" },
			{ clientMessageId: "echo-queued", text: "Queued echo", createdAt: "2026-09-09T00:00:01Z", queued: true },
			{ clientMessageId: "echo-new", text: "Just sent", createdAt: "2026-09-09T00:00:02Z" },
		];
		render(<ChatWorkspace snapshot={snapshot} localEchos={localEchos} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "");

		const recalled: (string | null)[] = [];
		while (press("ArrowUp")) recalled.push(composerText());
		expect(recalled).toEqual(["Just sent", "Second ask", "Look at this", "First ask"]);
	});

	it("recalls the user's steers in sequence order and leaves automation steers out", async () => {
		const snapshot = historySnapshot("recall-steers", [
			human("first", "t1", 1, "Earlier ask"),
			{ ...human("reply", "t1", 3, "An answer"), role: "assistant" },
			human("second", "t2", 4, "Second ask"),
			human("undone", "t3", 8, "Undone ask"),
			// Activities come after the messages here; recall follows their sequence.
			steer("legacy", "t1", 2, "Legacy guidance", {}),
			steer("guidance", "t2", 5, "Latest human guidance\n\nAttached files (read these files in the workspace):\n- .ao/attachments/attachment-steer.txt"),
			steer("automation", "t2", 6, "Automation guidance", { origin: "automation" }),
			steer("relayed", "t2", 7, "Relayed guidance", { senderSessionId: "worker-1", senderProjectId: "project-1" }),
			steer("undone-steer", "t3", 9, "Undone guidance"),
		]);
		snapshot.turns = snapshot.turns.map((turn) => turn.id === "t3" ? { ...turn, rolledBack: true } : turn);
		render(<ChatWorkspace snapshot={snapshot} />);
		expect(screen.getByText("Automation guidance")).toBeInTheDocument();
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "");

		const recalled: (string | null)[] = [];
		while (press("ArrowUp")) recalled.push(composerText());
		expect(recalled).toEqual(["Latest human guidance", "Second ask", "Legacy guidance", "Earlier ask"]);
	});

	it("keeps a walk steady while the same branch gains messages", async () => {
		const sessionId = "recall-same-branch";
		const before = historySnapshot(sessionId, [human("a", "t1", 1, "First ask"), human("b", "t2", 2, "Second ask")]);
		const view = render(<ChatWorkspace snapshot={before} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "");
		press("ArrowUp");
		expect(composerText()).toBe("Second ask");

		// A prompt from elsewhere and a streaming answer land under the open walk.
		const after = historySnapshot(sessionId, [
			human("a", "t1", 1, "First ask"),
			human("b", "t2", 2, "Second ask"),
			human("c", "t3", 3, "Third ask"),
			{ ...human("reply", "t3", 4, "Streaming answer"), role: "assistant", streaming: true },
		]);
		view.rerender(<ChatWorkspace snapshot={after} />);
		press("ArrowUp");
		expect(composerText()).toBe("First ask");
		press("ArrowDown");
		expect(composerText()).toBe("Second ask");
		press("ArrowDown");
		expect(composerText()).toBe("");

		press("ArrowUp");
		expect(composerText()).toBe("Third ask");
	});

	it.each([
		{ change: "another branch is activated", conversationId: chatFixtureEmpty.conversationId, activeBranchId: "branch-2" },
		{ change: "the conversation is replaced", conversationId: "conv-replacement", activeBranchId: "branch-1" },
	])("drops a walk and restores the draft when $change", async ({ conversationId, activeBranchId }) => {
		const sessionId = `recall-identity-${activeBranchId}-${conversationId}`;
		writeChatComposerText(sessionId, "my draft");
		const view = render(<ChatWorkspace snapshot={historySnapshot(sessionId, [human("a", "t1", 1, "Shared start"), human("b", "t2", 2, "Old branch ask")])} />);
		const composer = () => screen.getByRole("combobox", { name: "Message the agent" });
		await waitFor(() => expect(composer()).toHaveTextContent("my draft"));
		await placeLexicalCaret(composer(), 0);
		press("ArrowUp");
		expect(composerText()).toBe("Old branch ask");

		const replaced = historySnapshot(sessionId, [human("a", "t1", 1, "Shared start"), human("c", "t3", 3, "New branch ask")], activeBranchId);
		view.rerender(<ChatWorkspace snapshot={{ ...replaced, conversationId }} />);
		expect(composerText()).toBe("my draft");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("my draft");

		const recalled: (string | null)[] = [];
		while (press("ArrowUp")) recalled.push(composerText());
		expect(recalled).toEqual(["New branch ask", "Shared start"]);
	});

	it("restores the user's own draft, after a remount too, and sends a recalled prompt", async () => {
		const sessionId = "recall-draft";
		writeChatComposerText(sessionId, "my own draft");
		const send = vi.fn().mockResolvedValue(undefined);
		const snapshot = historySnapshot(sessionId, [human("a", "t1", 1, "Earlier ask")]);
		const first = render(<ChatWorkspace snapshot={snapshot} onSend={send} />);
		const composer = () => screen.getByRole("combobox", { name: "Message the agent" });
		await waitFor(() => expect(composer()).toHaveTextContent("my own draft"));

		await placeLexicalCaret(composer(), 0);
		press("ArrowUp");
		expect(composerText()).toBe("Earlier ask");
		expect(readChatSessionDraft(sessionId).composer.text).toBe("my own draft");
		press("ArrowDown");
		expect(composerText()).toBe("my own draft");

		await placeLexicalCaret(composer(), 0);
		press("ArrowUp");
		first.unmount();
		render(<ChatWorkspace snapshot={snapshot} onSend={send} />);
		await waitFor(() => expect(composer()).toHaveTextContent("my own draft"));

		await placeLexicalCaret(composer(), 0);
		press("ArrowUp");
		expect(send).not.toHaveBeenCalled();
		fireEvent.keyDown(composer(), { key: "Enter" });
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(send.mock.calls[0]?.[0]).toBe("Earlier ask");
		await waitFor(() => expect(readChatSessionDraft(sessionId).composer.delivery).toBeUndefined());
		expect(readChatSessionDraft(sessionId).composer.text).toBe("");
	});

	it("walks only the active session's messages", async () => {
		const view = render(<ChatWorkspace snapshot={historySnapshot("recall-alpha", [human("a", "t1", 1, "Alpha ask")])} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "");
		press("ArrowUp");
		expect(composerText()).toBe("Alpha ask");

		view.rerender(<ChatWorkspace snapshot={historySnapshot("recall-beta", [human("b", "t1", 1, "Beta ask")])} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "");
		expect(composerText()).toBe("");
		expect(press("ArrowDown")).toBe(false);
		expect(press("ArrowUp")).toBe(true);
		expect(composerText()).toBe("Beta ask");
		expect(press("ArrowUp")).toBe(false);
		expect(readChatSessionDraft("recall-alpha").composer.text).toBe("");
	});
});

describe("ChatWorkspace guided tour signal", () => {
	const holding = (snapshot: ConversationSnapshot, clientMessageId: string): ConversationSnapshot => {
		const next = structuredClone(snapshot);
		next.items.push({
			kind: "message",
			id: `durable-${clientMessageId}`,
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "human",
			clientMessageId,
			text: "Fix the flaky test",
			streaming: false,
			createdAt: "2026-09-09T00:00:00Z",
		} as ConversationMessage);
		return next;
	};

	it.each([
		["the send's answer came back", (onSend: ReturnType<typeof vi.fn>) => onSend.mockResolvedValue(undefined)],
		["the send's answer was lost", (onSend: ReturnType<typeof vi.fn>) => onSend.mockRejectedValue(new Error("network"))],
	])("tells the tour once the chat holds the message, when %s", async (when, answer) => {
		const sent = vi.fn();
		const stop = onComposerSent(sent);
		const onSend = vi.fn();
		answer(onSend);
		const snapshot = idleSnapshot({ ...chatFixtureEmpty, sessionId: `tour-signal-${when.replace(/\W+/g, "-")}` });
		const view = render(<ChatWorkspace snapshot={snapshot} onSend={onSend} />);
		await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Fix the flaky test");
		fireEvent.keyDown(screen.getByRole("combobox", { name: "Message the agent" }), { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		const clientMessageId = onSend.mock.calls[0]![2] as string;
		// Sending isn't arriving: nothing yet.
		expect(sent).not.toHaveBeenCalled();
		view.rerender(<ChatWorkspace snapshot={holding(snapshot, clientMessageId)} onSend={onSend} />);
		expect(sent).toHaveBeenCalledOnce();
		stop();
	});
});

describe("a new orchestrator's loader", () => {
	it("is cleared by the chat once its first turn settles, not while the hello is still queued or running", async () => {
		const report = vi.fn();
		const view = (snapshot: ConversationSnapshot) => (
			<ReportChatSetUp.Provider value={report}>
				<ChatWorkspace snapshot={snapshot} />
			</ReportChatSetUp.Provider>
		);
		const { rerender } = render(view(startingSnapshot("queued")));
		rerender(view(startingSnapshot("running")));
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(report).not.toHaveBeenCalled();
		const done = startingSnapshot("running");
		rerender(view({ ...done, controller: { state: "ready" }, turns: done.turns.map((turn) => ({ ...turn, state: "completed" as const })) }));
		await waitFor(() => expect(report).toHaveBeenCalled());
	});

	it("is cleared early by a chat that is up and says nothing, and a person's own first message is not taken for a late hello", () => {
		vi.useFakeTimers();
		const report = vi.fn();
		const view = (snapshot: ConversationSnapshot) => (
			<ReportChatSetUp.Provider value={report}>
				<ChatWorkspace snapshot={snapshot} />
			</ReportChatSetUp.Provider>
		);
		const { rerender } = render(view({ ...chatFixtureEmpty, controller: { state: "ready" } }));
		act(() => vi.advanceTimersByTime(QUIET_SETUP_MS - 1));
		expect(report).not.toHaveBeenCalled();
		act(() => vi.advanceTimersByTime(1));
		expect(report).toHaveBeenLastCalledWith(true);
		// Its agent stopping says nothing about a hello, so the stand-in stays.
		rerender(view({ ...chatFixtureEmpty, controller: { state: "stopped" } }));
		act(() => vi.advanceTimersByTime(STALLED_SETUP_MS));
		expect(report).toHaveBeenCalledTimes(2);
		expect(report).toHaveBeenLastCalledWith(undefined);
		const written = startingSnapshot("running");
		rerender(view({ ...written, controller: { state: "ready" }, turns: written.turns.map((turn) => ({ ...turn, state: "completed" as const })) }));
		act(() => vi.advanceTimersByTime(1));
		expect(report).toHaveBeenCalledTimes(3);
		expect(report).toHaveBeenLastCalledWith(true);
		const note = { ...humanMessage("Say hello"), id: "note", origin: "daemon" as const, clientMessageId: "orchestrator-greeting:p1", turnId: "hello-turn", sequence: 0 };
		rerender(view({ ...written, controller: { state: "ready" }, items: [note, { ...note, id: "hello", role: "assistant" as const, origin: "provider" as const, clientMessageId: undefined, text: "Hi" }, ...written.items], turns: written.turns.map((turn) => ({ ...turn, state: "completed" as const })) }));
		act(() => vi.advanceTimersByTime(1));
		expect(report).toHaveBeenLastCalledWith(false);
		vi.useRealTimers();
	});
});

describe("activityRevealScrollDelta", () => {
	const view = { top: 0, bottom: 800, height: 800 };
	it("leaves a matched word that is already well inside the view", () => {
		expect(activityRevealScrollDelta({ top: 300, bottom: 320, height: 20 }, view, true)).toBe(0);
	});
	it("centres a matched word outside the view", () => {
		expect(activityRevealScrollDelta({ top: 1200, bottom: 1220, height: 20 }, view, true)).toBe(1210 - 400);
	});
	// A command match once opened with its row's header at the bottom edge, the
	// output still animating open, and the matched lines out of sight.
	it("lifts a row whose body is still opening from the bottom edge to the upper quarter", () => {
		expect(activityRevealScrollDelta({ top: 760, bottom: 784, height: 24 }, view, false)).toBe(760 - 200);
	});
	it("leaves a row whose header is already in the upper half", () => {
		expect(activityRevealScrollDelta({ top: 150, bottom: 174, height: 24 }, view, false)).toBe(0);
	});
});

describe("ChatWorkspace elicitation draft lifecycle", () => {
	const userInputActivity = (status: "pending" | "resolved"): ConversationActivity => ({
		kind: "activity",
		id: "input-1",
		sequence: 100,
		revision: 1,
		turnId: "turn-1",
		activityKind: "user_input",
		status,
		summary: "Choose a direction",
		requestId: "input-1",
		inputResponse: status === "resolved" ? { action: "accept", content: { question_0: "acp" } } : undefined,
		detail: {
			inputMode: "form",
			message: "Choose a direction",
			schema: {
				type: "object",
				properties: {
					question_0: {
						type: "string",
						title: "Which harness?",
						oneOf: [{ const: "acp", title: "ACP" }],
					},
				},
			},
		},
		createdAt: "2026-08-24T00:00:00Z",
	});

	it("clears the saved draft when the request is resolved elsewhere", async () => {
		const sessionId = "elicitation-clear-resolved";
		writeChatElicitationDraft(sessionId, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		const running = structuredClone(chatFixture);
		running.sessionId = sessionId;
		running.turns = [{ ...running.turns[0]!, id: "turn-1", state: "running" }];
		running.items = [...running.items, userInputActivity("pending")];

		const view = render(<ChatWorkspace snapshot={running} settingsReady onResolveInput={vi.fn()} />);
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeDefined();

		const resolved = structuredClone(running);
		resolved.items = resolved.items.map((item) =>
			item.kind === "activity" && item.requestId === "input-1" ? userInputActivity("resolved") : item,
		);
		view.rerender(<ChatWorkspace snapshot={resolved} settingsReady onResolveInput={vi.fn()} />);

		await waitFor(() => {
			expect(readChatElicitationDraft(sessionId, "input-1")).toBeUndefined();
		});
	});

	it("clears a draft saved after mount when the pending request resolves elsewhere", async () => {
		const sessionId = "elicitation-saved-after-mount";
		const running = structuredClone(chatFixture);
		running.sessionId = sessionId;
		running.turns = [{ ...running.turns[0]!, id: "turn-1", state: "running" }];
		running.items = [...running.items, userInputActivity("pending")];

		const view = render(<ChatWorkspace snapshot={running} settingsReady onResolveInput={vi.fn()} />);
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeUndefined();

		writeChatElicitationDraft(sessionId, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeDefined();

		const resolved = structuredClone(running);
		resolved.items = resolved.items.map((item) =>
			item.kind === "activity" && item.requestId === "input-1" ? userInputActivity("resolved") : item,
		);
		view.rerender(<ChatWorkspace snapshot={resolved} settingsReady onResolveInput={vi.fn()} />);

		await waitFor(() => {
			expect(readChatElicitationDraft(sessionId, "input-1")).toBeUndefined();
		});
	});

	it("preserves a live elicitation draft while a saved snapshot is shown, then clears once live settled history arrives", async () => {
		const sessionId = "elicitation-preserve-saved-copy";
		writeChatElicitationDraft(sessionId, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		const settledWithoutPending = idleSnapshot({ ...chatFixtureSettled, sessionId });

		const view = render(
			<ChatWorkspace snapshot={settledWithoutPending} savedCopy settingsReady onResolveInput={vi.fn()} />,
		);
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeDefined();

		view.rerender(
			<ChatWorkspace snapshot={settledWithoutPending} savedCopy={false} settingsReady onResolveInput={vi.fn()} />,
		);
		await waitFor(() => {
			expect(readChatElicitationDraft(sessionId, "input-1")).toBeUndefined();
		});
	});

	it("preserves a live elicitation draft while older history is still paginated", async () => {
		const sessionId = "elicitation-preserve-has-older";
		writeChatElicitationDraft(sessionId, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		const settledWithoutPending = idleSnapshot({ ...chatFixtureSettled, sessionId });

		const view = render(
			<ChatWorkspace snapshot={settledWithoutPending} hasOlder settingsReady onResolveInput={vi.fn()} />,
		);
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeDefined();

		view.rerender(
			<ChatWorkspace snapshot={settledWithoutPending} hasOlder={false} settingsReady onResolveInput={vi.fn()} />,
		);
		await waitFor(() => {
			expect(readChatElicitationDraft(sessionId, "input-1")).toBeUndefined();
		});
	});

	it("preserves a live elicitation draft while a turn is running", () => {
		const sessionId = "elicitation-preserve-running-turn";
		writeChatElicitationDraft(sessionId, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		const runningWithoutPending = structuredClone(chatFixture);
		runningWithoutPending.sessionId = sessionId;
		runningWithoutPending.turns = [{ ...runningWithoutPending.turns[0]!, id: "turn-1", state: "running" }];

		render(<ChatWorkspace snapshot={runningWithoutPending} settingsReady onResolveInput={vi.fn()} />);
		expect(readChatElicitationDraft(sessionId, "input-1")).toBeDefined();
	});

	it("restores the saved elicitation draft after retrying failed draft persistence", async () => {
		const sessionId = "elicitation-retry-persistence";
		const draftOwner = { sessionId, incarnation: "inc-1" };
		writeChatElicitationDraft(draftOwner, {
			requestId: "input-1",
			values: { question_0: "acp" },
			activeQuestion: 0,
		});
		const pending = structuredClone(chatFixture);
		pending.sessionId = sessionId;
		pending.turns = [{ ...pending.turns[0]!, id: "turn-1", state: "running" }];
		pending.items = [...pending.items, userInputActivity("pending")];

		const originalGetItem = window.localStorage.getItem.bind(window.localStorage);
		const getItemSpy = vi.spyOn(window.localStorage, "getItem").mockImplementation((key: string) => {
			if (key.startsWith("ao.chat.draft")) {
				throw new DOMException("SecurityError", "SecurityError");
			}
			return originalGetItem(key);
		});
		try {
			render(<ChatWorkspace snapshot={pending} draftOwner={draftOwner} settingsReady onResolveInput={vi.fn()} />);
			const radio = screen.getByRole("radio", { name: "ACP" }) as HTMLInputElement;
			expect(radio.checked).toBe(false);
		} finally {
			getItemSpy.mockRestore();
		}

		act(() => {
			window.dispatchEvent(new Event("focus"));
		});
		await waitFor(() => {
			expect((screen.getByRole("radio", { name: "ACP" }) as HTMLInputElement).checked).toBe(true);
		});
	});
});
