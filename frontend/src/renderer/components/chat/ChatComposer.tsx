import { notifyManager } from "@tanstack/react-query";
import { uiUsage, useTelemetrySurface } from "../../lib/ui-usage-telemetry";
import { CloudErrorDetails } from "../CloudErrorDetails";
import type { SendInput } from "../../lib/ui-usage-registry";
import { surfaceOf } from "../../lib/ui-surfaces";
import { isMacPlatform } from "../../lib/platform";
import { excerptSizeError, fitExcerptContext, LOCAL_CHAT_MESSAGE_BYTES } from "../../../shared/chat-excerpt";
import { upgradeExcerpt } from "../../lib/chat-excerpt-snapshot";
import { useDictationUpgrade } from "./DictationUpgradeDialog";
import { ProgressRing } from "../ui/progress-ring";
import { refreshDictationStatus, useDictationInstall } from "../../lib/dictation-install";
import { useDictationHold } from "./useDictationHold";
import { clipCodeUnits } from "../../lib/clip-code-units";
import { hasCodeSelection } from "../diffs/SelectionStableContent";
import { asideReplyBoxHasFocus, isDialogOrMenuOpen } from "../../lib/dom-selectors";
import { artifactFindEngaged } from "../../lib/artifact-find-focus";
import { useChatDraftTranslation } from "../../lib/chat-draft-messages";
import { onSessionSwitchDone, takeEarlyTyping } from "../../hooks/useSessionSwitchSnap";
import { useLatestCallback } from "../../hooks/useStable";
/**
 * The Chat composer.
 *
 * Submitting is a typed send, not a keystroke: there is no notion of "press
 * Enter at the agent" here, and an empty message is never a way to nudge it.
 *
 * A message typed mid-turn is held by the daemon and sent when the turn ends,
 * because the agent is one conversation and cannot run a second turn alongside
 * the first. The placeholder says so rather than leaving the user to guess where
 * their text went, and the queued message stays visible only in the dock.
 *
 * The model, reasoning effort and approval controls belong here rather than in
 * settings because the provider takes all three per turn: choosing one changes the
 * next message and never restarts the agent.
 *
 * Three completions live in the editor — `/` for AO commands and the agent's own
 * skills, `@` for worktree files, and pasted or dropped files. Completed skills
 * and paths are atomic inline chips but serialize to the plain text the agent
 * expects. Enter sends by default; a UI preference reserves Enter for newlines
 * and sends with Cmd/Ctrl+Enter. Ordinary typing stays local to the editor instead
 * of rerendering the surrounding chat surface.
 *
 * Every affordance is conditional on being able to deliver. The `/` menu only opens
 * when the provider actually reported skills (or, while they are still being read,
 * to say so), and the attach control only appears
 * when a caller supplied somewhere to put the bytes — a control that cannot do what
 * it says should not be drawn.
 */

import {
	cloneElement,
	startTransition,
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	isValidElement,
	lazy,
	memo,
	Suspense,
	type ClipboardEvent,
	type ComponentProps,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	type ReactElement,
	type ReactNode,
	type Ref,
} from "react";
import { ArrowUp, AtSign, CornerUpRight, Mic, Paperclip, Play, Plus, Square } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { SendsDirectly } from "./chatBubble";
import { useDictation } from "./useDictation";
import { useComposerDraftSignal } from "./useComposerDraftSignal";
import { DictationMeter } from "./DictationMeter";
import { OptionMenu, OptionMenuContent, OptionMenuLabel, OptionMenuTrigger } from "../ui/option-menu";
import { ComposerMenuRow } from "./TurnSettingsBar";
import { ArtifactMenuEntry, ArtifactMenuLoading, type ArtifactFileReader } from "./ComposerArtifactEntry";
import { LazyChunkBoundary } from "../LazyChunkBoundary";
import { artifactTitle, type ArtifactRow } from "../../lib/artifacts";
import { Button, GHOST_PILL_CLASS } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { formatCapturedFileReferences, type ChatFileReference } from "../../../shared/chat-file-reference";
import { chatDraftAnnotations, writeChatFileReferences } from "../../lib/chat-drafts";
import { AddSecretDialog } from "./AddSecretDialog";
import { BotReplyPreview, REPLY_PREFIX } from "./BotMessageActions";
import { ChatAnnotationSummary } from "./ChatAnnotationSummary";
import { UnsentMessageStrip } from "./UnsentMessageStrip";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import type { HostId } from "../../lib/hosts";
import { apiErrorCode, apiErrorMessage, getApiBaseUrl } from "../../lib/api-client";
import { AGENT_SWITCH_FAILED, SEND_REJECTION_CODES, sendRejectionCode, type ComposerErrorCode } from "../../lib/composer-send-failure";
import { ComposerSuggestMenu } from "./ComposerSuggestMenu";
import {
	ComposerEditor,
	CONSUME_TRIGGER,
	KEEP_TRIGGER,
	type ComposerEditorHandle,
	type ComposerImage,
	type ComposerEditorSnapshot,
	type ComposerPromptSuggestion,
	type ComposerTokenValue,
	type ComposerTrigger,
} from "./ComposerEditor";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { messageTokenScope, recordSentComposerTokens, sessionTokenScope } from "./sentComposerTokens";
import { composerModelPicker, openComposerModelPicker } from "../../lib/composer-shortcuts";
import { ComposerSessionSource, type ComposerChatPlace } from "./ComposerSessionSource";
import { MAX_SUGGESTIONS, mentionedSecretNames, moveHighlight, rankFiles, rankSessions, withReferences, type ComposerReferenceSource, type ComposerSessionCandidate, type MenuLevel, type Suggestion } from "./composerSuggest";
import { composerFeatures } from "./composerFeatures";
import {
	FILES_GROUP,
	isTreeMove,
	matchArtifacts,
	mentionTree,
	peopleRows,
	sameLevel,
	slashMenu,
	type ComposerArtifactCandidate as PickerArtifactCandidate,
} from "./composerMenuTree";
import type { ComposerArtifactSourceHandle } from "./ComposerArtifactPicker";
import { useTranslation } from "react-i18next";
import { MAX_MENTIONS, isPathQuery, uniqueMentions, type ComposerMention } from "../../lib/cloud-mentions";
import type { CloudCpMentionPerson, CloudCpMentionTeam } from "../../lib/cloud-cp/types";
import { mentionSuggestions } from "./mentionSuggestions";
import { botKey, botSuggestions, type ComposerBot } from "./botMentions";
import { readDraftMentions, writeDraftMentions } from "../../lib/chat-draft-mentions";
import {
	attachmentPayload,
	isSupportedImageAttachment,
	useFileAttachments,
	type FileAttachment,
	MAX_ATTACHMENTS,
	type FileAttachmentPayload,
} from "../../hooks/useFileAttachments";
import type { ChatSkill, ChatSteerOutcome } from "../../types/conversation";
import type { CloudSteerOutcomes, PreparedSend } from "../../lib/cloud-sent-messages";
import {
	acknowledgeChatComposerMutation,
	beginChatComposerMutation,
	cancelChatComposerMutation,
	chatDraftScopeKey,
	chatQueuedAttachmentScopeKey,
	clearAcceptedChatComposer,
	clearRejectedChatComposerDelivery,
	clearUncertainChatComposerDelivery,
	holdSteeringChatComposerDelivery,
	returnSteeredChatComposerDelivery,
	settleSteeringChatComposerDeliveries,
	discardUnsentChatComposerDelivery,
	draftStagedPaths,
	finishChatComposerMutation,
	getChatComposerMutation,
	isChatComposerMutationCurrent,
	loadChatSessionDraft,
	markChatComposerDeliveryAccepted,
	isParkableChatComposerDelivery,
	parkChatComposerDelivery,
	prepareChatComposerDelivery,
	readChatSessionDraft,
	chatDraftCanvasCommentIds,
	restoreUnsentChatComposerDelivery,
	reviveUnsentChatComposerDelivery,
	subscribeChatDraftRuntime,
	writeChatAttachments,
	writeChatExcerptReferences,
	writeChatComposerText,
	writeChatComposerResetContext,
	type ChatDraftMutationToken,
	type ChatComposerDelivery,
	type ChatDraftScope,
	type ChatDraftAttachment,
	type ChatDraftExcerptReference,
	type ChatDraftRetainedAttachment,
	type ChatSessionDraft,
	type DraftClearResult,
} from "../../lib/chat-drafts";
import { attachmentPreviewKind, attachmentURL, IMAGE_ATTACHMENT_PATH, isInlineImagePath, proseBesideImages, removeInlineImagePath, withAttachmentReferences } from "./messageAttachments";
import { CanvasCommentTile, ComposerArtifactTile, ComposerAttachmentTile, ComposerPendingTile, ComposerFileReader, type ComposerFileSource, ComposerTileRemove } from "./ComposerAttachmentTile";
import { MediaGalleryProvider } from "../MediaViewer";
import { canvasCommentTile, formatCanvasCommentsWithMessage } from "../../lib/canvas-comments";
import { confirmCanvasCommentsSent, holdCanvasComments as holdComments, resolveCanvasComments, sessionCanvasQueryKey, storeCanvas, useComposerCanvas, useHeldCanvasComments, type SessionCanvas } from "../../hooks/useSessionCanvas";
import { AttachmentStrip } from "./StagedAttachmentItems";
import { rememberAttachmentName } from "../../lib/chat-attachment-names";
import { noteComposerDropTargetFocus, registerComposerDropTarget, type ComposerDropTarget } from "../../lib/composer-drop-targets";
import type { DraggedReference } from "../../lib/reference-drag";
import { artifactLink, CLOUD_LINK_HOST, parseSessionLink, sessionLink } from "../../lib/session-links";
import { ComposerChipSourcesContext } from "./ComposerChip";
import { workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { machineIdQueryOptions } from "../../hooks/useHostMove";
import type { WorkspaceSummary } from "../../types/workspace";
import { rememberSentAttachments } from "../../lib/sent-attachment-previews";
import { isCloudAttachmentReference } from "../../lib/cloud-attachment-reference";
import { aoBridge } from "../../lib/bridge";
import {
	chatDraftDialogCopy,
	flushAndGetWindowChatDraftRisks,
	getWindowChatDraftRisks,
	registerChatDraftFlusher,
	registerRetainedChatDraftFlusher,
	setChatDraftBoundary,
	setWindowChatDraftRisk,
} from "../../lib/chat-draft-boundary";
import { subscribeChatComposerDesktopAnnotation, subscribeChatComposerReferences, subscribeChatComposerText, takeComposerHandoff, watchComposerHandoff, type ComposerHandoff, type DesktopAnnotationResult } from "../../lib/chat-context-bus";
import { EASE_OUT, MOTION_S } from "@/lib/motion";

/**
 * AO's own `/model`: it opens the composer's agent and model menu instead of
 * sending text. An agent's `/model` only printed usage over chat, or switched
 * the model behind the menu, so AO's command takes its place.
 */
const MODEL_COMMAND = "model";
const SECRET_COMMAND = "secret";

const DEFINITIVE_SEND_REJECTIONS = new Set<string>(SEND_REJECTION_CODES);

// Native image blocks are persisted with the chat turn and sent to the provider.
// Larger attachments still reach the agent through their staged workspace paths.
/** How long a sent draft stays hidden before it reappears if the daemon has not answered. */
const SEND_CONCEAL_MS = 3000;
const DRAFT_PERSIST_DEBOUNCE_MS = 600;
const EMPTY_MENTIONS: ComposerMention[] = [];
const NO_SESSIONS: readonly ComposerSessionCandidate[] = [];
const NO_PULL_REQUESTS: ComposerReferenceSource["pullRequests"] = [];
/** Names have a few words; past this an `@` query is prose, and nothing is looked up for it. */
const MAX_LOOKUP_WORDS = 3;
const MENU_NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"]);
const pendingDraftFlushes = new Map<string, Set<() => void>>();

function registerPendingDraftFlush(scopeKey: string, flush: () => void): void {
	const flushes = pendingDraftFlushes.get(scopeKey);
	if (flushes) flushes.add(flush);
	else pendingDraftFlushes.set(scopeKey, new Set([flush]));
}

function unregisterPendingDraftFlush(scopeKey: string, flush: () => void): void {
	const flushes = pendingDraftFlushes.get(scopeKey);
	if (!flushes) return;
	flushes.delete(flush);
	if (flushes.size === 0) pendingDraftFlushes.delete(scopeKey);
}

function flushPendingDraftsForScope(scopeKey: string | undefined): void {
	if (!scopeKey) return;
	for (const flush of Array.from(pendingDraftFlushes.get(scopeKey) ?? [])) flush();
}

export function pendingDraftFlushCountForTest(scopeKey?: string): number {
	if (scopeKey !== undefined) return pendingDraftFlushes.get(scopeKey)?.size ?? 0;
	let total = 0;
	for (const flushes of pendingDraftFlushes.values()) total += flushes.size;
	return total;
}

const MAX_FAILED_INACTIVE_DRAFT_WRITES = 16;
const failedInactiveDraftWrites = new Map<string, { scope: ChatDraftScope; text: string; revision: number }>();

function syncFailedInactiveDraftRisk(): void {
	setWindowChatDraftRisk("persistence-failed", failedInactiveDraftWrites.size > 0);
	const risks = getWindowChatDraftRisks();
	aoBridge.app?.setChatDraftRisk?.(risks, chatDraftDialogCopy(risks));
}

function flushFailedInactiveDraftWrites(): void {
	if (failedInactiveDraftWrites.size === 0) return;
	let changed = false;
	for (const [scopeKey, entry] of Array.from(failedInactiveDraftWrites.entries())) {
		const retried = writeChatComposerText(entry.scope, entry.text, undefined, entry.revision);
		if (retried.ok && retried.draft.composer.text === entry.text) {
			failedInactiveDraftWrites.delete(scopeKey);
			changed = true;
		}
	}
	if (changed) syncFailedInactiveDraftRisk();
}
registerRetainedChatDraftFlusher(flushFailedInactiveDraftWrites);

function rememberFailedInactiveDraftWrite(scopeKey: string, scope: ChatDraftScope, text: string, revision: number): void {
	failedInactiveDraftWrites.delete(scopeKey);
	if (failedInactiveDraftWrites.size >= MAX_FAILED_INACTIVE_DRAFT_WRITES) {
		const oldest = failedInactiveDraftWrites.keys().next().value;
		if (oldest !== undefined) failedInactiveDraftWrites.delete(oldest);
	}
	failedInactiveDraftWrites.set(scopeKey, { scope, text, revision });
	syncFailedInactiveDraftRisk();
}

function clearFailedInactiveDraftWrite(scopeKey: string | undefined): void {
	if (!scopeKey || !failedInactiveDraftWrites.delete(scopeKey)) return;
	syncFailedInactiveDraftRisk();
}

export function clearFailedInactiveDraftWritesForTest(): void {
	if (failedInactiveDraftWrites.size === 0) return;
	failedInactiveDraftWrites.clear();
	setWindowChatDraftRisk("persistence-failed", false);
}

function scheduleAfterTwoFrames(callback: () => void): () => void {
	if (typeof window === "undefined") return () => {};
	let outerFrame: number | undefined;
	let innerFrame: number | undefined;
	let cancelled = false;
	outerFrame = window.requestAnimationFrame(() => {
		outerFrame = undefined;
		if (cancelled || typeof window === "undefined") return;
		innerFrame = window.requestAnimationFrame(() => {
			innerFrame = undefined;
			if (cancelled) return;
			callback();
		});
	});
	return () => {
		cancelled = true;
		if (outerFrame !== undefined && typeof window !== "undefined") window.cancelAnimationFrame(outerFrame);
		if (innerFrame !== undefined && typeof window !== "undefined") window.cancelAnimationFrame(innerFrame);
		outerFrame = undefined;
		innerFrame = undefined;
	};
}

function focusOnceRevealed(focus: () => boolean): () => void {
	let cancelled = false;
	let cancelFrames: (() => void) | undefined;
	queueMicrotask(() => {
		if (cancelled || focus()) return;
		cancelFrames = scheduleAfterTwoFrames(focus);
	});
	return () => {
		cancelled = true;
		cancelFrames?.();
	};
}

function isEmptyStoredDraft(draft: ChatSessionDraft): boolean {
	return (
		draft.composer.text === "" &&
		draft.composer.attachments.length === 0 &&
		!draft.composer.resetContext &&
		!draft.composer.delivery &&
		!draft.composer.excerpts?.length &&
		!draft.composer.fileReferences?.length &&
		!draft.unsent &&
		!draft.queuedEdit &&
		!draft.inlineEdit &&
		!draft.inlineEditDelivery
	);
}
const MAX_NATIVE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_NATIVE_IMAGES_BYTES = 25 * 1024 * 1024;
export const PASTED_TEXT_ATTACHMENT_CHARS = 5000;

export function clipboardFiles(clipboard: DataTransfer | null | undefined): File[] {
	const files = Array.from(clipboard?.files ?? []);
	if (files.length > 0) return files;
	return Array.from(clipboard?.items ?? []).flatMap((item) => {
		if (item.kind !== "file") return [];
		const file = item.getAsFile();
		return file ? [file] : [];
	});
}

// The artifact list and Browse all load on demand (the + menu starts loading
// them as it opens), so a chat that never picks an artifact never loads them.
const loadArtifactPicker = () => import("./ComposerArtifactPicker");
const ArtifactMenuPanel = lazy(() => loadArtifactPicker().then((module) => ({ default: module.ArtifactMenuPanel })));
const ArtifactBrowseDialog = lazy(() => loadArtifactPicker().then((module) => ({ default: module.ArtifactBrowseDialog })));
const ComposerArtifactSource = lazy(() => loadArtifactPicker().then((module) => ({ default: module.ComposerArtifactSource })));
const ComposerArtifactDrop = lazy(() => loadArtifactPicker().then((module) => ({ default: module.ComposerArtifactDrop })));
const ROOT_LEVEL: MenuLevel = [];
const NO_ARTIFACT_CANDIDATES: readonly PickerArtifactCandidate[] = [];
const NO_DROPPED_ARTIFACTS: readonly ArtifactRow[] = [];
const NO_RETAINED_ATTACHMENTS: StoredComposerAttachment[] = [];
const NO_COMPOSER_IMAGES: ComposerImage[] = [];
// The artifact each attachment was read from, by attachment id, so its tile shows
// the artifact while it attaches, once it is staged and after the composer remounts.
const artifactAttachmentRows = new Map<string, ArtifactRow>();
/** Artifacts a typed `@` adds after its files, sessions and pull requests. */
const TYPED_ARTIFACT_ROWS = 3;
/** The Files row's line when the daemon capped the worktree's file list. */
const PART_OF_WORKTREE = "Part of a large worktree";

function isPlainPasteShortcut(event: KeyboardEvent<HTMLDivElement>): boolean {
	const key = event.key.toLowerCase();
	const isV = /^[a-z]$/.test(key) ? key === "v" : event.code === "KeyV";
	return isV && event.shiftKey && (event.metaKey || event.ctrlKey);
}

export function pastedTextFileName(text: string, taken: string[]): string {
	const firstLine = text.split("\n").find((line) => line.trim()) ?? "";
	const base = clipCodeUnits(firstLine.replace(/[\\/\p{Cc}]/gu, " ").replace(/\s+/g, " ").trim(), 60).trim() || "pasted-text";
	for (let index = 1; ; index++) {
		const name = index === 1 ? `${base}.txt` : `${base} ${index}.txt`;
		if (!taken.includes(name)) return name;
	}
}

/**
 * The band hung on the chat box slides up out from behind it as it comes and
 * back down behind it as it goes. Only the band moves, and by transform alone:
 * its space above the box is taken at once, so nothing else is laid out again
 * while it slides, and the clip at the box's edge hides it there.
 */
function isTextEntryFocused(): boolean {
	const active = document.activeElement;
	if (!(active instanceof HTMLElement)) return false;
	return /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

function ComposerBand({ band }: { band?: ReactNode }) {
	const reducedMotion = useReducedMotion();
	return (
		<AnimatePresence initial={false}>
			{band ? (
				<div key="band" className="pointer-events-none overflow-hidden">
					<motion.div
						className="chat-composer-band-tray pointer-events-auto"
						initial={{ y: "100%" }}
						// --duration-normal (150ms), DESIGN.md's small panel movement.
						animate={{ y: 0, transition: { duration: reducedMotion ? 0 : MOTION_S.normal, ease: EASE_OUT } }}
						exit={{ y: "100%", transition: { duration: reducedMotion ? 0 : MOTION_S.normal, ease: EASE_OUT } }}
					>
						{band}
					</motion.div>
				</div>
			) : null}
		</AnimatePresence>
	);
}

/** A message entered while the previous one was still being sent. */
type HeldSubmit = {
	/** The draft as entered; it is sent only if the box still holds exactly this. */
	text: string;
	steer: boolean;
	/** The composer held its own draft (not a new one typed during another send). */
	own: boolean;
	/** The message in the unsent strip when this was held, if any. */
	unsentId?: string;
};

/** The idle composer teaches its two shortcuts: `/` opens skills, `@` adds context. */
export const DEFAULT_CHAT_PLACEHOLDER = "Ask anything, / for skills, @ for context";

/** How long a discarded unsent message can be brought back. */
const UNSENT_UNDO_MS = 5000;

/** Whether the unsent strip can take this send: the same rule parkChatComposerDelivery applies. */
function fitsUnsentSlot(delivery: ChatComposerDelivery | undefined, scope: ChatDraftScope): delivery is ChatComposerDelivery {
	return isParkableChatComposerDelivery(delivery) && !readChatSessionDraft(scope).unsent;
}

/** A send nobody is sending, which the composer moves out of the box into the unsent strip. */
function parksDelivery(delivery: ChatComposerDelivery | undefined, scope: ChatDraftScope | undefined): delivery is ChatComposerDelivery {
	return Boolean(scope && fitsUnsentSlot(delivery, scope) && !getChatComposerMutation(scope).pending);
}

function restoredDeliveryNotice(delivery: ChatComposerDelivery | undefined, parks = false): string | null {
	if (!delivery) return null;
	// The unsent strip says it instead.
	if (parks) return null;
	if (delivery.state === "accepted") {
		return "chat.draft.acceptedMessage";
	}
	return delivery.kind === "steer"
		? "chat.draft.steerRestart"
		: "chat.draft.sendRestart";
}
/** A retained server-owned attachment; image bytes stay in durable storage. */
export type StoredComposerAttachment = ChatDraftRetainedAttachment & { dataUrl?: string };
export type ChatComposerHandle = {
	hasUnsavedText?(): boolean;
	focus(): void;
	isEmpty(): boolean;
	/** Files still being read or prepared, which land in the draft once done. */
	hasPendingAttachments?(): boolean;
	/** Replaces the draft with text, saved like typed input, and focuses the editor. */
	setDraft(text: string): void;
	/**
	 * Takes the typed text for the surface that replaces this one, with whether
	 * Enter was pressed on exactly that text. The saved draft is cleared, so it
	 * does not come back here; the box itself is left for the surface to unmount.
	 */
	takeDraft(): ComposerHandoff | undefined;
};

/**
 * People and teams for the `@` menu of a shared Cloud session, beside files:
 * the people in this session first (those here now first), then the
 * workspace's teams, then its other people, then files. Only what the control
 * plane returned is offered: people who can open the session, and for a guest
 * only the people in it. A query that reads as a path offers only files.
 */
export interface ComposerMentionSource {
	/** Told what follows "@" while it is not a path (undefined once it is not), to look people and teams up. */
	onQuery: (query: string | undefined) => void;
	candidates?: { people: readonly CloudCpMentionPerson[]; teams: readonly CloudCpMentionTeam[] };
	/** The workspace's name, for "People in <workspace>"; absent reads "People in this workspace". */
	workspaceName?: string;
	/** The signed-in person, never offered. */
	selfUserId?: string;
}

/**
 * Whether a dock above the composer slides in. One already up when the composer
 * mounts (a chat switched to with a queued message, a question or an unsent
 * message waiting) was on screen before the switch, so it is drawn in place;
 * whatever takes its slot afterwards slides in. `shown` names what the dock
 * holds, or null when it is down.
 */
function useDockEntrance(shown: string | null): boolean {
	const quiet = useRef(shown);
	if (quiet.current !== null && quiet.current !== shown) quiet.current = null;
	return quiet.current === null;
}

/** A draft at least this long, erased by hand, counts as discarded. */
const DISCARDED_DRAFT_MIN_CHARS = 10;

const HELD_STEER_UNKNOWN_MS = 90_000;
const HELD_STEER_RETRY_MS = 1_000;

/**
 * Off where a composer sits beside others on screen, such as another session's
 * chat in a split pane: it then never takes the caret on its own (opening, the
 * window coming back), which would pull typing away from the chat in use. A
 * click on it, or on its chat, still puts the caret in it.
 */
export const ComposerTakesFocusContext = createContext(true);

/** The session whose early typing this composer takes, when not its own: the one a tab's chat is opened in, or null behind such a tab. */
export const EarlyTypingSessionContext = createContext<string | null | undefined>(undefined);

export const ChatComposer = memo(function ChatComposer({
	focusRef,
	onSend,
	busy,
	willQueue,
	queuePlaceholder,
	disabled,
	disabledPlaceholder,
	typingLocked = false,
	sendBlockedReason,
	starting,
	restoring = false,
	holdAttachments,
	onHeldAttachmentsChange,
	attachmentsRefusal,
	settings,
	addMenuItems,
	artifactPicker,
	artifactProjectId,
	approval,
	elicitation,
	requestAnnouncement,
	requestAnnouncementId,
	skills = [],
	skillsLoading = false,
	skillsFailed = false,
	skillsError,
	onRetrySkills,
	filePathsLoading = false,
	filePaths = [],
	filePathsTruncated,
	onFileQuery,
	onStageAttachments,
	onUpdateAttachmentLeases,
	cloudAttachments,
	nativeImages,
	onSteer,
	steerTakesExcerpts = false,
	onInterrupt,
	stopping,
	quietWork = false,
	onContinue,
	canSteer,
	sendPending,
	steerPending,
	steerRefusal,
	draftSeed,
	editingQueuedTurnId,
	onCancelQueuedEdit,
	onQueuedDraftChange,
	onDraftEmptyChange,
	onDraftInput,
	onDraftPaste,
	onDraftCleared,
	reader,
	queuedDraftScope,
	onQueuedAttachmentsChange,
	onQueuedRetainedAttachmentsChange,
	savingQueuedEditPending,
	queuedEditRecovery,
	commandError,
	commandErrorDetail,
	notice,
	trayBand,
	contextChip,
	contextSendable = false,
	unsentContextLabel,
	onUnsentChange,
	limitedNotice,
	queuedDock,
	onFloatingStackResize,
	onCompact,
	compacting,
	compactUnavailable,
	compactDescription,
	compactBlocked,
	autoFocusKey,
	autoFocus = true,
	draftSessionId,
	draftSessionIncarnation,
	handoffSessionId,
	assetBaseUrl,
	remoteHost = false,
	secretHostId,
	onSaveSecret,
	remoteHostId,
	cloud = false,
	assetSessionId,
	acceptedClientMessageIds,
	emptyPlaceholder,
	promptSuggestion,
	onSelectAnnotation,
	sentMessages,
	sentMessagesScope,
	fileReferencesEnabled = false,
	fileReferenceDelivery,
	messageByteLimit = LOCAL_CHAT_MESSAGE_BYTES,
	parkUnsentSends = true,
	steerOutcomes,
	steerHistoryRead = false,
	onPrepareSend,
	freshSessionEnabled = false,
	mentions: mentionSource,
	bots,
	references,
	sessionMentions,
}: {
	freshSessionEnabled?: boolean;
	onSelectAnnotation?: (annotation: { text: string; messageId?: string; revision?: number }) => void;
	/** This conversation's sent human messages, oldest first, recalled with Up and Down. */
	sentMessages?: readonly string[];
	/** The conversation branch `sentMessages` belongs to; changing it ends an open walk. */
	sentMessagesScope?: string;
	fileReferencesEnabled?: boolean;
	fileReferenceDelivery?: import("../../../shared/chat-file-reference").FileReferenceDelivery;
	/** Complete prepared annotation payload budget for the destination transport. */
	messageByteLimit?: number;
	focusRef?: Ref<ChatComposerHandle>;
	onSend: (
		text: string,
		attachments?: FileAttachmentPayload[],
		clientMessageId?: string,
		retainedContent?: number[],
		excerpts?: ChatDraftExcerptReference[],
	fileReferences?: ChatFileReference[],
		/** With text delivery, the message as typed, before its captures were inlined into `text`. */
		displayText?: string,
		/** The people and teams the message mentions. */
		mentions?: ComposerMention[],
		resetContext?: boolean,
	) => void | Promise<unknown>;
	/** People and teams in the `@` menu; absent, `@` offers files only. */
	mentions?: ComposerMentionSource;
	/** Other orchestrators the @ menu offers, in a V2 orchestrator chat. */
	bots?: readonly ComposerBot[];
	/** Sessions, pull requests and changed files in the `@` menu of a local session. */
	references?: ComposerReferenceSource;
	/** This chat's place, where `@` offers every active session. */
	sessionMentions?: ComposerChatPlace;
	settings?: ReactNode;
	/** Mode rows for the add menu. With them the plus button opens a menu instead of the file picker. */
	addMenuItems?: ReactNode;
	/**
	 * Offers the person's artifacts in the add menu (an Artifacts submenu and
	 * Browse all), so the plus button opens a menu even without mode rows. A
	 * picked artifact is read and attached like a file from disk.
	 */
	artifactPicker?: boolean;
	/** The project the artifact picker ranks first and offers as This project; undefined for a Scratchpad session. */
	artifactProjectId?: string;
	/** A provider decision that temporarily replaces ordinary message entry. */
	approval?: ReactNode;
	/** A provider question, docked above the composer until it is answered. */
	elicitation?: ReactNode;
	/** What the pending approval or question asks, read out as it arrives; its card may not take focus. */
	requestAnnouncement?: string;
	/** Reads the same words out again for a new request. */
	requestAnnouncementId?: string;
	/** A send is in flight. */
	busy?: boolean;
	/** The agent is mid-turn, so this message is held until the turn ends. */
	willQueue?: boolean;
	/** Replaces the default queueing hint, e.g. while the agent is still starting. */
	queuePlaceholder?: string;
	disabled?: boolean;
	/** Explains why message entry is temporarily blocked. */
	disabledPlaceholder?: string;
	/**
	 * Takes no typing and sends nothing, while the box looks exactly as usual; the
	 * tools around it (attachments, the agent and model pickers) stay usable.
	 */
	typingLocked?: boolean;
	sendBlockedReason?: string;
	starting?: boolean;
	restoring?: boolean;
	/**
	 * Files that cannot be staged yet (no workspace to write into) stay in the
	 * composer with their bytes and go to `onSend` with the message, for a chat
	 * whose session is created by that send.
	 */
	holdAttachments?: boolean;
	onHeldAttachmentsChange?: (attachments: FileAttachmentPayload[], preparing: boolean) => void;
	/**
	 * Why this chat cannot take files, for a draft that brought some along
	 * (a new task moved to a target that takes none). They stay as chips with
	 * this reason, and nothing is sent until they are removed.
	 */
	attachmentsRefusal?: string;
	/** A contextual prompt shown before an otherwise empty conversation begins. */
	emptyPlaceholder?: string;
	/** A proposed next message, kept out of the draft until accepted with Tab. */
	promptSuggestion?: ComposerPromptSuggestion;
	/** The provider's skills. Empty leaves `/` an ordinary character. */
	skills?: ChatSkill[];
	/**
	 * The agent's skills are still being read. `/` then opens on whatever already
	 * matches (AO's own commands) with a quiet note, rather than staying shut as
	 * though the agent had none. The note is not a row: Enter and the arrows still
	 * belong to the editor.
	 */
	skillsLoading?: boolean;
	/** The agent's skills could not be read; the `/` menu says so instead of looking empty. */
	skillsFailed?: boolean;
	/** Why the skills could not be read, shown after the failure note. */
	skillsError?: string;
	/** Asks for the skills again from the failure note. */
	onRetrySkills?: () => void;
	filePathsLoading?: boolean;
	/** Worktree-relative paths offered for `@`. Empty leaves `@` ordinary. */
	filePaths?: string[];
	/**
	 * Told what follows "@" as it is typed, for a workspace whose files are searched
	 * rather than listed up front (a Cloud session's): it answers through filePaths.
	 * With nothing typed, `folder` is the folder the `@` menu has open, if any.
	 */
	onFileQuery?: (query: string, folder?: string) => void;
	/** The path list was capped, so the menu says so rather than implying it is all. */
	filePathsTruncated?: boolean;
	/**
	 * Writes staged files into the worktree and answers with the paths the agent
	 * can open. Absent means files cannot be delivered, and no attach control is
	 * offered at all.
	 */
	onStageAttachments?: (attachments: FileAttachmentPayload[], signal?: AbortSignal) => Promise<string[]>;
	/**
	 * Releases staged paths this draft gave up and renews the ones it still
	 * holds, answering which renewed paths are already gone. Removing a chip or
	 * letting a discarded unsent message lapse releases its files; restoring a
	 * draft renews them. The daemon never deletes a file a sent message names.
	 */
	onUpdateAttachmentLeases?: (release: string[], renew?: string[]) => Promise<string[]>;
	/**
	 * Staged files are uploaded to AO Cloud, which takes files up to maxBytes
	 * each. Each file uploads on its own and shows its own failure, removing one
	 * while it uploads cancels it, and an upload in flight does not hold the
	 * page: it runs in the main process and is dropped on a reload.
	 */
	cloudAttachments?: { maxBytes: number };
	/** Send the same staged bytes as native ACP image blocks when negotiated. */
	nativeImages?: boolean;
	/**
	 * Deliver this text into the turn already running. Absent means the harness
	 * cannot steer and the choice is never offered.
	 */
	onSteer?: (text: string, attachments?: FileAttachmentPayload[], clientMessageId?: string, recoverOnly?: boolean, mentions?: ComposerMention[], excerpts?: ChatDraftExcerptReference[]) => Promise<ChatSteerOutcome | void>;
	/** onSteer delivers chat excerpts (a reply or quote), so a draft holding them steers instead of queueing. */
	steerTakesExcerpts?: boolean;
	/** Stop the turn already running when there is no draft to send. */
	onInterrupt?: () => void;
	/** Stop already landed; the turn is winding down, so Stop shows progress instead of firing again. */
	stopping?: boolean;
	/** The agent works out of sight and takes every message at once: no loader and no queue wording. */
	quietWork?: boolean;
	/**
	 * Pick a stopped turn back up when there is no draft to send: the same button
	 * that stopped it continues it, like play after pause. Present only while the
	 * latest turn is one the user stopped.
	 */
	onContinue?: () => Promise<unknown> | void;
	/** A turn is actually running, so there is something to steer into. */
	canSteer?: boolean;
	/** A send mutation is in flight for this session. */
	sendPending?: boolean;
	steerPending?: boolean;
	/** Why the last steer was refused. */
	steerRefusal?: string;
	/** A selected history message to load into the composer as a new draft. */
	draftSeed?: {
		id: string;
		text: string;
		attachments?: StoredComposerAttachment[];
		stagedAttachments?: ChatDraftAttachment[];
		/** The people and teams the seeded text names, drawn as chips (a draft with no saved scope). */
		mentions?: readonly ComposerMention[];
	};
	/** A queued turn being edited in the composer instead of the dock. */
	editingQueuedTurnId?: string;
	onCancelQueuedEdit?: () => void;
	onQueuedDraftChange?: (text: string) => void;
	/** Called when the draft turns empty or non-empty, including after a restore. */
	onDraftEmptyChange?: (empty: boolean) => void;
	/** Every edit of the draft text or move of its caret, with the text and caret after it. */
	onDraftInput?: (text: string, caret?: number, hadText?: boolean) => void;
	/** Text pasted into the draft, before the draft reports it. */
	onDraftPaste?: (text: string) => void;
	/** The box emptied itself: its message was sent or put away. */
	onDraftCleared?: () => void;
	/** Shown in place of the form, which stays mounted with its draft. */
	reader?: ReactNode;
	queuedDraftScope?: ChatDraftScope;
	onQueuedAttachmentsChange?: (attachments: ChatDraftAttachment[]) => void;
	onQueuedRetainedAttachmentsChange?: (attachments: ChatDraftRetainedAttachment[]) => void;
	/** The queued edit mutation is in flight for the turn being edited. */
	savingQueuedEditPending?: boolean;
	/** Keep the exact queued edit immutable until its saved delivery ID is reconciled. */
	queuedEditRecovery?: boolean;
	/** A failed send, approval, interrupt, or settings mutation. */
	commandError?: string;
	/** The raw failure behind commandError, shown folded under it. */
	commandErrorDetail?: string;
	/** A notice attached to the form, below queued messages and input requests. */
	notice?: ReactNode;
	/** A band hung on top of the chat box (a refused login's); the box itself is not moved or recolored. */
	trayBand?: ReactNode;
	/** A chip inside the chat box, first in its attachment row, for something that goes with the next message (an artifact's unsent comments). */
	contextChip?: ReactNode;
	/** What `contextChip` holds can go as a message alone, with nothing typed. */
	contextSendable?: boolean;
	/** What an unsent message carried with it, shown when it has no text or attachments (its notes, say). */
	unsentContextLabel?: (clientMessageId: string) => string | undefined;
	/** Told when the message waiting to be retried changes: parked, retried, discarded or restored. */
	onUnsentChange?: () => void;
	/** What a chat at its usage limit offers, floating at the right above the other boxes. */
	limitedNotice?: ReactNode;
	/** Queued messages rendered above the composer. */
	queuedDock?: ReactNode;
	/** Told, before paint, when the boxes floating over the transcript change height. */
	onFloatingStackResize?: () => void;
	/** Run AO's built-in `/compact` command instead of sending it to the agent. */
	onCompact?: () => void | Promise<unknown>;
	/** The provider is already compacting this conversation. */
	compacting?: boolean;
	/** A typed provider refusal from the last compaction attempt. */
	compactUnavailable?: string;
	/** The /compact command's description, when compacting is not the agent's own compaction. */
	compactDescription?: string;
	/** A running turn must be stopped before its history can be compacted. */
	compactBlocked?: boolean;
	/** Changes when the owning chat surface should reclaim composer focus. */
	autoFocusKey?: string;
	/** Whether this composer is currently visible and should take focus. */
	autoFocus?: boolean;
	/** Durable AO session identity used to scope unsent composer state. */
	draftSessionId?: string;
	/** Immutable daemon identity for this exact incarnation of the session id. */
	draftSessionIncarnation?: string;
	/**
	 * The session whose follow-up from the new chat page this composer takes
	 * (takeComposerHandoff). Set even where drafts cannot be saved, when
	 * draftSessionId is not.
	 */
	handoffSessionId?: string;
	/** Host-specific proxy origin for staged attachment reads. */
	assetBaseUrl?: string;
	/** The session belongs to a remote host, even if its proxy is disconnected. */
	remoteHost?: boolean;
	secretHostId?: string;
	onSaveSecret?: (value: string) => Promise<string>;
	/** The remote host that owns the session, told while this composer holds a draft. */
	remoteHostId?: HostId;
	/** The session runs in Cloud, so this computer's daemon has never heard of it. */
	cloud?: boolean;
	/** Daemon wire session ID when draft storage uses a host-scoped identity. */
	assetSessionId?: string;
	/** Client ids already present in daemon-authoritative conversation history. */
	acceptedClientMessageIds?: ReadonlySet<string>;
	/**
	 * Move a send that nothing is sending (after a restart or a lost answer) out of
	 * the box into the unsent strip, so typing never waits on it. Off where another
	 * flow owns that delivery, such as a new chat's pending launch.
	 */
	parkUnsentSends?: boolean;
	/** AO Cloud only: with it a steer leaves the box at once, and one the agent refuses comes back. */
	steerOutcomes?: CloudSteerOutcomes;
	/** The chat's newest history is read, so a saved steer with no outcome has none to wait for. */
	steerHistoryRead?: boolean;
	/** Shows a message whose files are still uploading; what it returns takes that back. */
	onPrepareSend?: (clientMessageId: string, preview: PreparedSend) => (() => void) | undefined;
}) {
	const translateDraft = useChatDraftTranslation();
	const draftScope = useMemo<ChatDraftScope | undefined>(
		() =>
			draftSessionId
				? {
						sessionId: draftSessionId,
						incarnation: draftSessionIncarnation ?? draftSessionId,
					}
				: undefined,
		[draftSessionId, draftSessionIncarnation],
	);
	const draftScopeKey = draftScope ? chatDraftScopeKey(draftScope) : undefined;
	// Comments pinned on the design canvas wait here as tiles until a message
	// takes them to the agent. Only a local session's own composer offers them.
	const canvasSessionId = assetSessionId ?? draftSessionId;
	const canvasEnabled = !remoteHost && !cloud;
	const { query: canvasQuery, client: queryClient } = useComposerCanvas(canvasSessionId, canvasEnabled && !queuedDraftScope && !editingQueuedTurnId);
	const heldCanvasIds = useHeldCanvasComments(canvasSessionId);
	const pendingCanvasComments = useMemo(() => {
		const unsent = (canvasQuery.data?.comments ?? []).filter((comment) => !comment.sent && !heldCanvasIds.has(comment.id));
		if (unsent.length === 0 || !draftScope) return unsent;
		// A saved message (in the composer or parked unsent) still carries these.
		const saved = new Set(chatDraftCanvasCommentIds(draftScope));
		return saved.size > 0 ? unsent.filter((comment) => !saved.has(comment.id)) : unsent;
	}, [canvasQuery.data, draftScope, heldCanvasIds]);
	const canvasFrames = canvasQuery.data?.frames ?? [];
	const setCanvas = useCallback((update: (canvas: SessionCanvas) => SessionCanvas) => {
		if (!canvasSessionId) return;
		queryClient.setQueryData<SessionCanvas>(sessionCanvasQueryKey(canvasSessionId), (current) => (current ? update(current) : current));
	}, [canvasSessionId, queryClient]);
	// Canvas comments a message carries are held (useHeldCanvasComments) until
	// the daemon accepts it: their tiles are hidden meanwhile, recorded as sent
	// only on acceptance, and shown again when the message is refused or never goes.
	const holdCanvasComments = useCallback((ids: readonly string[], held: boolean) => {
		if (canvasSessionId) holdComments(canvasSessionId, ids, held);
	}, [canvasSessionId]);
	const confirmCanvasComments = useCallback((ids: readonly string[]) => {
		if (canvasSessionId) confirmCanvasCommentsSent(queryClient, canvasSessionId, ids);
	}, [canvasSessionId, queryClient]);
	const attachmentScopeKey = queuedDraftScope
		? chatQueuedAttachmentScopeKey(queuedDraftScope, draftSeed?.id ?? "undefined")
		: draftScopeKey;
	const boundarySessionId = draftSessionId ?? queuedDraftScope?.sessionId;
	const [retainedAttachments, setRetainedAttachments] = useState<StoredComposerAttachment[]>(draftSeed?.attachments ?? []);
	const visibleRetainedAttachments = editingQueuedTurnId ? retainedAttachments : NO_RETAINED_ATTACHMENTS;
	// Seeded from the saved draft, so a remounted composer is not reported empty
	// for the moment before its editor loads that text.
	const [hasText, setHasText] = useState(() =>
		Boolean(
			draftScope &&
			!queuedDraftScope &&
			(failedInactiveDraftWrites.get(chatDraftScopeKey(draftScope))?.text ?? readChatSessionDraft(draftScope).composer.text).trim(),
		));
	const hasTextRef = useRef(hasText);
	const [resetContext, setResetContext] = useState(() => Boolean(draftScope && readChatSessionDraft(draftScope).composer.resetContext));
	const [trigger, setTrigger] = useState<ComposerTrigger>();
	/**
	 * The trigger position the user dismissed with Escape or an outside press. Held so the menu stays
	 * shut for the completion they rejected, while a new `/` or `@` still opens one.
	 */
	const [dismissedKey, setDismissedKey] = useState<string | null>(null);
	const dismissedKeyRef = useRef<string | null>(null);
	const [highlighted, setHighlighted] = useState(0);
	const highlightedRef = useRef(0);
	const [isComposing, setIsComposing] = useState(false);
	const chatSendKeyMode = useUiStore((state) => state.chatSendKeyMode);
	const enterSends = chatSendKeyMode === "enter";
	const chatFollowUpMode = useUiStore((state) => state.chatFollowUpMode);
	const [dragging, setDragging] = useState(false);
	// The code says why, for telemetry; the message is what the composer shows.
	const [sendError, setSendError] = useState<{ message: string; code: ComposerErrorCode } | null>(null);
	const [steerOutcomeNotice, setSteerOutcomeNotice] = useState<string | null>(null);
	const [deliveryRecoveryNotice, setDeliveryRecoveryNotice] = useState<string | null>(null);
	const [deliveryUncertain, setDeliveryUncertain] = useState(
		() =>
			draftScope !== undefined &&
			readChatSessionDraft(draftScope).composer.delivery?.state === "dispatching",
	);
	const [textDraftPersistenceError, setTextDraftPersistenceError] = useState<string | null>(null);
	const [attachmentDraftPersistenceError, setAttachmentDraftPersistenceError] = useState<
		string | null
	>(null);
	const [submitting, setSubmitting] = useState(false);
	const [durableDelivery, setDurableDelivery] = useState<ChatComposerDelivery | undefined>(() =>
		draftScope
			? readChatSessionDraft(draftScope).composer.delivery
			: undefined,
	);
	const [unsent, setUnsent] = useState<ChatComposerDelivery | undefined>(() =>
		draftScope ? readChatSessionDraft(draftScope).unsent : undefined);
	// The id being retried from the strip, and a just-discarded message that Undo can restore.
	const [retryingUnsent, setRetryingUnsent] = useState<string>();
	const [discardedUnsent, setDiscardedUnsent] = useState<ChatComposerDelivery>();
	// A send can fail long after submit captured its state, so it reads the undo window here.
	const discardedUnsentRef = useRef(discardedUnsent);
	discardedUnsentRef.current = discardedUnsent;
	const [steerNextRequest, setSteerNextRequest] = useState(0);
	// Cmd/Ctrl held anywhere in the window turns a send-button click into a steer.
	const [modifierHeld, setModifierHeld] = useState(false);
	// The DOM event is the source of truth while React catches up with the draft
	// transition. This keeps Enter-after-fast-typing from observing stale state.
	const textRef = useRef("");
	/**
	 * What Enter does while the agent is working.
	 *
	 * Queueing is the safe default and matches `ao send`: the daemon records the
	 * message durably and dispatches it when the current turn finishes. Steering is
	 * timing-sensitive and changes the running turn, so it stays an explicit choice.
	 */

	const editor = useRef<ComposerEditorHandle>(null);
	// A draft is saved as text; the people and teams its chips name are kept
	// beside it, so a restored draft draws them as chips again.
	const readSavedMentions = useCallback(() => (draftScopeKey ? readDraftMentions(draftScopeKey) : draftSeed?.mentions ?? []), [draftScopeKey, draftSeed?.mentions]);
	// A bot takes a message as its own turn, so a draft naming one cannot steer.
	const [draftMentionsBot, setDraftMentionsBot] = useState(() => readSavedMentions().some((mention) => mention.kind === "bot"));
	const formRef = useRef<HTMLFormElement>(null);
	const dictationUpgrade = useDictationUpgrade(attachmentScopeKey);
	const dictation = useDictation({
		ownerKey: attachmentScopeKey,
		onSubmit: (event) => {
			// Enter belongs to whatever else has it: an open dialog or menu, or a control outside this composer.
			if (isDialogOrMenuOpen()) return false;
			const origin = event.target;
			if (origin instanceof Element && origin !== document.body && !formRef.current?.contains(origin)) return false;
			if (origin instanceof Element && origin.closest("button, a, [role='button'], [role='menuitem'], [role='option']"))
				return false;
			if (event.shiftKey || (!enterSends && !event.metaKey && !event.ctrlKey)) return false;
			void submit(undefined, enterSends && (event.metaKey || event.ctrlKey) && canSteerDraft);
			return true;
		},
		onText: (text) => {
			editor.current?.dictate(text);
		},
		onEnd: (keep) => {
			editor.current?.endDictation(keep);
		},
	});
	const dictating = dictation.phase !== "idle";
	// Hold mode records only while the mic button is pressed.
	const hold = useDictationHold(dictation);
	const holdStartedHere = useRef(false);
	// A locked box takes no dictating either: a lock that comes while the user
	// speaks stops listening, keeping the words so far.
	const detachDictation = dictation.detach;
	useEffect(() => {
		if (typingLocked) detachDictation();
	}, [detachDictation, typingLocked]);
	const canDictate = useUiStore((state) => state.dictation);
	const chatRunsElsewhere = Boolean(sessionMentions?.hostId || sessionMentions?.cloud);
	// A model download carries on in the background: the mic button shows how far along it is.
	const dictationInstall = useDictationInstall();
	useEffect(() => {
		if (canDictate) void refreshDictationStatus();
	}, [canDictate]);
	const downloadingModel = canDictate && dictationInstall.model !== "" && !dictating;
	const loadingModel = canDictate && !downloadingModel && dictationInstall.preparing && !dictating;
	const downloadPercent = Math.round(dictationInstall.fraction * 100);
	const filePicker = useRef<HTMLInputElement>(null);
	const addMenuTrigger = useRef<HTMLButtonElement>(null);
	const [addMenuBox, setAddMenuBox] = useState<{ lift: number; shift: number; width: number }>();
	const [addMenuOpen, setAddMenuOpen] = useState(false);
	// The + menu shows its own rows, or the artifact list in their place.
	const [addMenuView, setAddMenuView] = useState<"root" | "artifacts">("root");
	const [artifactBrowseOpen, setArtifactBrowseOpen] = useState(false);
	// Artifacts being read before they attach, and why the last one could not be.
	const [artifactReads, setArtifactReads] = useState(0);
	const [artifactReadError, setArtifactReadError] = useState<string | null>(null);
	const artifactSessionId = assetSessionId ?? draftSessionId;
	// The `@` menu attaches an artifact with the same handler as the + menu.
	const attachArtifactsRef = useRef<(rows: ArtifactRow[], read: ArtifactFileReader) => Promise<boolean> | undefined>(() => undefined);
	// Whether an attachment can start now; the + menu's artifact entry is disabled when not.
	const acceptsFilesRef = useRef<() => boolean>(() => false);
	useLayoutEffect(() => {
		attachArtifactsRef.current = attachArtifacts;
		acceptsFilesRef.current = acceptsFiles;
	});
	// Reads of picked artifacts a send waits for, and the draft they were picked for.
	// Each resolves true once its files are attached, false when one could not be read.
	const pendingArtifactReads = useRef(new Set<Promise<boolean>>());
	// Dropped artifacts waiting for their reader, each with what hands its read to a send waiting on it.
	const queuedArtifactDrops = useRef(new Map<ArtifactRow, (landed: Promise<boolean>) => void>());
	// Reads that landed while React Activity hid this composer (another session
	// shown): attached when it shows again, never by a composer that is gone.
	const deferredArtifactFiles = useRef<{ owner: string; files: File[]; ids?: ReadonlyMap<File, string>; error?: string }[]>([]);
	const artifactOwnerKey = useRef("");
	artifactOwnerKey.current = `${artifactSessionId ?? ""}\n${editingQueuedTurnId ?? ""}`;
	// The composer's current attachFiles (a hoisted declaration below), so a read that lands later uses it.
	const attachFilesRef = useRef(attachFiles);
	attachFilesRef.current = attachFiles;
	const composerMounted = useRef(true);
	useEffect(() => {
		composerMounted.current = true;
		const deferred = deferredArtifactFiles.current.splice(0).filter((entry) => entry.owner === artifactOwnerKey.current);
		for (const entry of deferred) {
			if (entry.files.length > 0) void attachFilesRef.current(entry.files, entry.ids);
		}
		// After every replayed attach has started, since each one clears earlier errors.
		const error = [...deferred].reverse().find((entry) => entry.error)?.error;
		if (error) setArtifactReadError(error);
		return () => {
			composerMounted.current = false;
		};
	}, []);
	const submitInFlight = useRef<Promise<void> | null>(null);
	/**
	 * Messages sent in quick succession go out one after another, in order.
	 *
	 * A send clears the box before the daemon answers, so the next message is
	 * often typed and entered while the previous one is still on its way. That
	 * Enter is held here and the draft is sent the moment the previous send is
	 * accepted (or the composer is free again), instead of being dropped. Only
	 * the exact text the user entered is sent; an edit made since waits for its
	 * own Enter. A held message never overtakes a send that did not go through.
	 * The daemon then queues each one behind the running turn as usual.
	 */
	const [heldSubmit, setHeldSubmitState] = useState<HeldSubmit | null>(null);
	// Read outside render (takeDraft) before React commits the state.
	const heldSubmitRef = useRef<HeldSubmit | null>(null);
	const setHeldSubmit = useCallback((held: HeldSubmit | null) => {
		heldSubmitRef.current = held;
		setHeldSubmitState(held);
	}, []);
	// Held during a submit, and decided when that submit settles.
	const heldDuringSubmit = useRef<HeldSubmit | null>(null);
	const submitAccepted = useRef(false);
	// Counts editor clears, so an Enter during a send can tell a new draft
	// from a repeat Enter on the message being sent.
	const editorClears = useRef(0);
	const editorClearsAtSubmit = useRef(0);
	// Disabling the active editor can move focus to the document body. Remember
	// keyboard-origin submissions so focus can return once the editor is enabled.
	const restoreFocusAfterSubmission = useRef(false);
	const menuId = useId();
	const hadQueuedDockRef = useRef(Boolean(queuedDock));
	const previousTrigger = useRef<ComposerTrigger | undefined>(undefined);
	const triggerRef = useRef<ComposerTrigger | undefined>(undefined);
	const automaticDeliveryRecoveryAttempted = useRef<string | undefined>(undefined);
	/**
	 * Up/Down recall of sent messages. The history is captured newest first when
	 * browsing starts, so a message arriving meanwhile cannot shift the position, and
	 * `draft` is what the editor held before, for Down to bring back. A recalled
	 * message is never saved as the draft until it is edited: leaving mid-browse keeps
	 * the user's own text.
	 */
	// draftMentions: the draft's chips, in order, put back with its text when browsing returns to it.
	const historyBrowse = useRef<{ entries: string[]; index: number; draft: string; draftMentions: ComposerMention[]; shown: string } | null>(null);
	const sendAwaitsDictation = useRef(false);
	const plainPasteShortcut = useRef(false);
	const pendingTextPastes = useRef(new Set<Promise<boolean>>());
	const pendingDesktopAnnotations = useRef(new Set<Promise<boolean>>());
	const textPasteUploads = useRef(new Map<string, { cancelled: boolean }>());
	// Code selected in a file or diff view ("Ask in chat") arrives here as a
	// reference chip. Only the session's ordinary prompt accepts it; a queued-turn
	// edit has no draftSessionId and stays out of the way.
 useEffect(() => {
  if (!draftSessionId || !draftScope) return;
  let cancelFocus: (() => void) | undefined;
  const unsubscribe = subscribeChatComposerReferences(draftSessionId, (reference) => {
   const draft = readChatSessionDraft(draftScope);
   if (getChatComposerMutation(draftScope).pending || draft.composer.delivery) return false;
   const files = draft.composer.fileReferences ?? [];
   if(files.some(file => file.path===reference.path && file.side===reference.side && file.line===reference.line && file.endLine===reference.endLine && file.scope===reference.scope && file.commitSha===reference.commitSha && JSON.stringify(file.source)===JSON.stringify(reference.source) && JSON.stringify(file.lines)===JSON.stringify(reference.lines)))return true;
   const order = Math.max(Date.now(), ...files.map(item => item.order + 1), ...(draft.composer.excerpts ?? []).map(item => (item.order ?? 0) + 1));
   const result = writeChatFileReferences(draftScope, [...files, { ...reference, order }]);
   composerRevision.current = result.draft.composer.revision;
   setTextDraftPersistenceError(result.ok ? null : "chat.draft.saveFailed");
			if (!result.ok) return false;
			// The Chat surface may only now be coming forward from behind a file tab.
			cancelFocus?.();
			cancelFocus = focusOnceRevealed(() => {
				if (!mountedRef.current) return true;
				editor.current?.focus();
				return Boolean(formRef.current?.contains(document.activeElement));
			});
			return true;
		});
		return () => {
			cancelFocus?.();
			unsubscribe();
		};
	}, [draftSessionId, draftScope]);
	const restoredSeedKey = useRef<string | undefined>(undefined);
	const restoredSessionId = useRef<string | undefined>(undefined);
	const persistedDraft = useMemo(
		() => (draftScope ? readChatSessionDraft(draftScope) : undefined),
		[draftScope],
	);
	const subscribeComposerMutation = useCallback(
		(listener: () => void) => subscribeChatDraftRuntime(draftScope ?? "", listener),
		[draftScope],
	);
	const getComposerMutation = useCallback(
		() => getChatComposerMutation(draftScope ?? ""),
		[draftScope],
	);
	const composerMutation = useSyncExternalStore(
		subscribeComposerMutation,
		getComposerMutation,
		getComposerMutation,
	);
	const [preparingSend, setPreparingSend] = useState(false);
	const preparedSend = useRef<{ id: string; drop: () => void } | undefined>(undefined);
	const optimisticSend = Boolean(durableDelivery?.draft && composerMutation.pending);
	const sentFiles = Boolean(holdAttachments || durableDelivery?.draft?.attachments.length);
	const takesNextFiles = optimisticSend && restoring && !sentFiles;
	const chatReferences = draftScope
		? readChatSessionDraft(draftScope).composer.excerpts ?? []
		: [];
 const fileReferences = draftScope ? readChatSessionDraft(draftScope).composer.fileReferences ?? [] : [];
	const steerableReferences = fileReferences.length === 0 && (chatReferences.length === 0 || steerTakesExcerpts);
 const contextReferences = chatDraftAnnotations({ revision: 0, text: "", attachments: [], excerpts: chatReferences, fileReferences }).map(annotation => annotation.kind === "chat"
  ? annotation.reference
  : { kind: "file" as const, id: annotation.reference.id, text: annotation.reference.path, order: annotation.reference.order, fileReference: annotation.reference });
	const reply = chatReferences.find(ref => ref.id.startsWith(REPLY_PREFIX) && !ref.comment);
	const stripReferences = reply ? contextReferences.filter(ref => ref.id !== reply.id) : contextReferences;
	const reduceReplyMotion = useReducedMotion();
 const [appliedAcceptanceSequence, setAppliedAcceptanceSequence] = useState(0);
	const composerRevision = useRef(persistedDraft?.composer.revision ?? 0);
	const unsavedText = useRef<{ text: string; revision: number } | undefined>(undefined);
	const deferredPersistenceError = useRef<string | null | undefined>(undefined);
	const activeDraftScopeKeyRef = useRef(draftScopeKey);
	activeDraftScopeKeyRef.current = draftScopeKey;
	const mountedRef = useRef(true);
	const syncComposerDraftBoundaryRef = useRef<(nextTextError: string | null) => void>(() => {});
	const draftWriteSeq = useRef(0);
	const pendingDraftPersist = useRef<{ scope: ChatDraftScope | undefined; scopeKey: string | undefined; text: string; mentions: readonly ComposerMention[] } | null>(null);
	const pendingDraftPersistTimer = useRef<number | undefined>(undefined);
	const persistComposerTextForScope = useCallback((scope: ChatDraftScope | undefined, text: string, updateRefs: boolean, updateState: boolean) => {
		if (!scope) return;
		const scopeKey = chatDraftScopeKey(scope);
		draftWriteSeq.current += 1;
		const result = writeChatComposerText(scope, text);
		if (result.ok || (updateRefs && mountedRef.current)) clearFailedInactiveDraftWrite(scopeKey);
		if (!result.ok && (!updateRefs || !mountedRef.current)) {
			const baseRevision = updateRefs
				? composerRevision.current
				: Math.max(0, result.draft.composer.revision - 1);
			rememberFailedInactiveDraftWrite(scopeKey, scope, text, baseRevision);
		}
		if (!updateRefs) return;
		if (result.ok) composerRevision.current = result.draft.composer.revision;
		unsavedText.current = result.ok ? undefined : { text, revision: composerRevision.current };
		if (!result.ok || !result.draft.composer.delivery) {
			const nextError = result.ok ? null : "chat.draft.saveFailed";
			if (updateState) {
				deferredPersistenceError.current = undefined;
				setTextDraftPersistenceError(nextError);
				syncComposerDraftBoundaryRef.current(nextError);
			} else {
				deferredPersistenceError.current = nextError;
			}
		} else if (deferredPersistenceError.current === "chat.draft.saveFailed") {
			deferredPersistenceError.current = undefined;
		}
	}, []);
	const flushPendingDraftPersistRef = useRef<() => void>(() => {});
	const registeredDraftFlush = useCallback(() => flushPendingDraftPersistRef.current(), []);
	const flushPendingDraftPersist = useCallback((allowStateUpdate = true, allowEditorFlush = true) => {
		if (allowEditorFlush) editor.current?.flushPendingSnapshot();
		if (pendingDraftPersistTimer.current !== undefined) window.clearTimeout(pendingDraftPersistTimer.current);
		pendingDraftPersistTimer.current = undefined;
		const pending = pendingDraftPersist.current;
		if (!pending) return;
		pendingDraftPersist.current = null;
		if (pending.scopeKey) unregisterPendingDraftFlush(pending.scopeKey, registeredDraftFlush);
		const updateRefs = pending.scopeKey === activeDraftScopeKeyRef.current;
		const updateState = allowStateUpdate && mountedRef.current && updateRefs;
		persistComposerTextForScope(pending.scope, pending.text, updateRefs, updateState);
		if (pending.scopeKey) writeDraftMentions(pending.scopeKey, pending.mentions);
	}, [persistComposerTextForScope, registeredDraftFlush]);
	flushPendingDraftPersistRef.current = flushPendingDraftPersist;
	const cancelPendingDraftPersist = useCallback(() => {
		if (pendingDraftPersistTimer.current !== undefined) window.clearTimeout(pendingDraftPersistTimer.current);
		pendingDraftPersistTimer.current = undefined;
		const pending = pendingDraftPersist.current;
		if (!pending) return;
		if (pending.scopeKey === activeDraftScopeKeyRef.current) {
			if (pending.scopeKey) unregisterPendingDraftFlush(pending.scopeKey, registeredDraftFlush);
			pendingDraftPersist.current = null;
		} else {
			flushPendingDraftPersist(false, false);
		}
	}, [flushPendingDraftPersist, registeredDraftFlush]);
	const withoutTypedSecret = useCallback((text: string) => secretHostId ? text.replace(/^(\s*\/secret\s)[\s\S]+$/i, "$1") : text, [secretHostId]);
	const scheduleDraftPersist = useCallback((text: string, mentions: readonly ComposerMention[]) => {
		if (!draftScope && !draftScopeKey) return;
		if (pendingDraftPersist.current?.scopeKey && pendingDraftPersist.current.scopeKey !== draftScopeKey) {
			flushPendingDraftPersist(false, false);
		}
		pendingDraftPersist.current = {
			scope: draftScope,
			scopeKey: draftScopeKey,
			text: withoutTypedSecret(text),
			mentions: mentions.length > 0 ? [...mentions] : EMPTY_MENTIONS,
		};
		if (!mountedRef.current || draftScopeKey !== activeDraftScopeKeyRef.current) {
			flushPendingDraftPersist(false, false);
			return;
		}
		if (draftScopeKey) registerPendingDraftFlush(draftScopeKey, registeredDraftFlush);
		if (pendingDraftPersistTimer.current !== undefined) window.clearTimeout(pendingDraftPersistTimer.current);
		pendingDraftPersistTimer.current = window.setTimeout(() => {
			pendingDraftPersistTimer.current = undefined;
			flushPendingDraftPersist();
		}, DRAFT_PERSIST_DEBOUNCE_MS);
	}, [draftScope, draftScopeKey, flushPendingDraftPersist, registeredDraftFlush, withoutTypedSecret]);
	const persistComposerText = useCallback((text: string) => {
		if (!draftScope) return;
		const pending = pendingDraftPersist.current;
		if (pending?.scopeKey && pending.scopeKey === activeDraftScopeKeyRef.current) {
			writeDraftMentions(pending.scopeKey, pending.mentions);
		}
		cancelPendingDraftPersist();
		persistComposerTextForScope(draftScope, withoutTypedSecret(text), true, mountedRef.current);
	}, [cancelPendingDraftPersist, draftScope, persistComposerTextForScope, withoutTypedSecret]);
	const onEditorBlur = useCallback(() => flushPendingDraftPersist(true, false), [flushPendingDraftPersist]);
	useLayoutEffect(() => {
		mountedRef.current = true;
		if (unsavedText.current) {
			syncComposerDraftBoundaryRef.current("chat.draft.saveFailed");
			clearFailedInactiveDraftWrite(activeDraftScopeKeyRef.current);
		}
		setHasText(hasTextRef.current);
		if (deferredPersistenceError.current !== undefined) {
			const nextError = deferredPersistenceError.current;
			deferredPersistenceError.current = undefined;
			setTextDraftPersistenceError((current) => {
				if (nextError === null) return current === "chat.draft.saveFailed" ? null : current;
				return current ?? nextError;
			});
		}
		return () => { mountedRef.current = false; };
	}, []);
	useLayoutEffect(() => () => {
		const before = draftWriteSeq.current;
		flushPendingDraftPersist(false);
		if (
			draftWriteSeq.current === before &&
			draftScope &&
			draftScopeKey &&
			(!mountedRef.current || draftScopeKey !== activeDraftScopeKeyRef.current) &&
			unsavedText.current
		) {
			const unsaved = unsavedText.current;
			const result = writeChatComposerText(draftScope, unsaved.text, undefined, unsaved.revision);
			if (result.ok && result.draft.composer.text === unsaved.text) clearFailedInactiveDraftWrite(draftScopeKey);
			else rememberFailedInactiveDraftWrite(draftScopeKey, draftScope, unsaved.text, unsaved.revision);
		}
	}, [draftScope, draftScopeKey, flushPendingDraftPersist]);
	useEffect(() => registerChatDraftFlusher(registeredDraftFlush), [registeredDraftFlush]);
	useEffect(() => {
		const onVisibilityChange = () => { if (document.hidden) flushPendingDraftPersist(); };
		const onFlush = () => flushPendingDraftPersist();
		const onBeforeUnload = (event: BeforeUnloadEvent) => {
			flushPendingDraftPersist();
			const windowRisks = flushAndGetWindowChatDraftRisks({ unload: true });
			if (windowRisks.length === 0) return;
			aoBridge.app?.setChatDraftRisk?.(windowRisks, chatDraftDialogCopy(windowRisks));
			event.preventDefault();
			event.returnValue = "";
		};
		document.addEventListener("visibilitychange", onVisibilityChange);
		window.addEventListener("beforeunload", onBeforeUnload);
		window.addEventListener("pagehide", onFlush);
		window.addEventListener("blur", onFlush);
		return () => {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("beforeunload", onBeforeUnload);
			window.removeEventListener("pagehide", onFlush);
			window.removeEventListener("blur", onFlush);
			flushPendingDraftPersist(false);
		};
	}, [flushPendingDraftPersist]);
	// A handed-off follow-up the session's draft could not save (see the hand-off).
	const unsavedHandoff = useRef<string | undefined>(undefined);
	const synchronouslyClearedDeliveryRevision = useRef<number | undefined>(undefined);
	const restoredAttachments = useMemo<FileAttachment[]>(
		() =>
			((parkUnsentSends && parksDelivery(persistedDraft?.composer.delivery, draftScope) ? undefined : persistedDraft?.composer.delivery?.draft?.attachments) ??
				persistedDraft?.composer.attachments ?? draftSeed?.stagedAttachments)?.map((attachment) => ({
				id: attachment.id,
				name: attachment.name,
				mimeType: attachment.mimeType,
				bytes: attachment.bytes,
				stagedPath: attachment.path,
			})) ?? [],
		[persistedDraft, draftSeed?.stagedAttachments, draftScope, parkUnsentSends],
	);
	const persistAttachments = useCallback(
		(attachments: FileAttachment[]) => {
			const descriptors = attachments.flatMap((attachment) => attachment.stagedPath
				? [{ id: attachment.id, path: attachment.stagedPath, name: attachment.name, mimeType: attachment.mimeType, bytes: attachment.bytes }]
				: []);
			if (!draftScope) {
				onQueuedAttachmentsChange?.(descriptors);
				return;
			}
			const sentAttachments = readChatSessionDraft(draftScope).composer.delivery?.draft?.attachments;
			const result = writeChatAttachments(draftScope, descriptors.filter((attachment) =>
				!sentAttachments?.some((sent) => sent.id === attachment.id)));
			if (result.ok) composerRevision.current = result.draft.composer.revision;
			setAttachmentDraftPersistenceError(
				result.ok
					? null
					: "chat.draft.saveFailed",
			);
		},
		[draftScope, onQueuedAttachmentsChange],
	);
	const prepareAttachments = useCallback(
		async (attachments: FileAttachment[], signal: AbortSignal): Promise<FileAttachment[]> => {
			if (!onStageAttachments) throw new AoError("ATTACHMENT_STAGING_UNAVAILABLE", "Attachment staging is unavailable");
			// A file too large to inline goes as its handle on disk; the stager
			// streams it to the daemon (toWireAttachments).
			const paths = await onStageAttachments(attachments.flatMap(attachmentPayload), signal);
			if (paths.length !== attachments.length) {
				throw new AoError("ATTACHMENT_STAGING_INCOMPLETE", "Attachment staging returned an incomplete result");
			}
			return attachments.map((attachment, index) => {
				const stagedPath = paths[index];
				// Staging renames the file, and the sent message keeps only that path.
				if (stagedPath) rememberAttachmentName(stagedPath, attachment.name);
				return { ...attachment, stagedPath };
			});
		},
		[onStageAttachments],
	);
	useEffect(() => {
		if (restoredSessionId.current === draftScopeKey) return;
		restoredSessionId.current = draftScopeKey;
		historyBrowse.current = null;
		synchronouslyClearedDeliveryRevision.current = undefined;
		let currentDraft = draftScope ? readChatSessionDraft(draftScope) : undefined;
		composerRevision.current = currentDraft?.composer.revision ?? 0;
		unsavedText.current = undefined;
		deferredPersistenceError.current = undefined;
		let recoveredPersistenceError: string | null = null;
		const failedWrite = draftScope && draftScopeKey && !draftSeed
			? failedInactiveDraftWrites.get(draftScopeKey)
			: undefined;
		if (draftScope && failedWrite) {
			const retried = writeChatComposerText(draftScope, failedWrite.text, undefined, failedWrite.revision);
			if (retried.ok && retried.draft.composer.text === failedWrite.text) {
				clearFailedInactiveDraftWrite(draftScopeKey);
				currentDraft = retried.draft;
				composerRevision.current = retried.draft.composer.revision;
			} else {
				if (retried.ok) {
					currentDraft = retried.draft;
					composerRevision.current = retried.draft.composer.revision;
				}
				unsavedText.current = { text: failedWrite.text, revision: failedWrite.revision };
				restoredSeedKey.current = undefined;
				textRef.current = failedWrite.text;
				hasTextRef.current = failedWrite.text.trim().length > 0;
				setHasText(hasTextRef.current);
				editor.current?.setText(failedWrite.text);
				dismissedKeyRef.current = null;
				setDismissedKey(null);
				highlightedRef.current = 0;
				setHighlighted(0);
				recoveredPersistenceError = "chat.draft.saveFailed";
			}
		}
		setResetContext(Boolean(currentDraft?.composer.resetContext));
		setDurableDelivery(currentDraft?.composer.delivery);
		setUnsent(currentDraft?.unsent);
		setRetryingUnsent(undefined);
		setDiscardedUnsent(undefined);
		setAppliedAcceptanceSequence(0);
		setSendError(null);
		setSteerOutcomeNotice(null);
		setTextDraftPersistenceError(recoveredPersistenceError);
		setDeliveryRecoveryNotice(restoredDeliveryNotice(
			currentDraft?.composer.delivery,
			parkUnsentSends && parksDelivery(currentDraft?.composer.delivery, draftScope),
		));
		setDeliveryUncertain(currentDraft?.composer.delivery?.state === "dispatching");
		setAttachmentDraftPersistenceError(null);
		automaticDeliveryRecoveryAttempted.current = undefined;
	}, [draftScope, draftScopeKey, draftSeed, parkUnsentSends]);
	// A handed-off follow-up that could not be saved stays in the box and in memory,
	// like typing whose save failed: beside the save error, or under the in-memory
	// composer's own storage notice. It runs after the reset above, which starts
	// the scope with nothing unsaved, and before the restore, which then leaves the
	// unsaved text alone. Nothing sends it by itself; the person sends it.
	useEffect(() => {
		const text = unsavedHandoff.current;
		if (text === undefined) return;
		unsavedHandoff.current = undefined;
		if (draftScope) {
			unsavedText.current = { text, revision: composerRevision.current };
			setTextDraftPersistenceError("chat.draft.saveFailed");
		}
		textRef.current = text;
		hasTextRef.current = text.trim().length > 0;
		setHasText(hasTextRef.current);
		editor.current?.setText(text);
	}, [draftScope]);
	const fileAttachments = useFileAttachments({
		initialAttachments: restoredAttachments,
		initialKey: attachmentScopeKey,
		prepareAttachments: onStageAttachments ? prepareAttachments : undefined,
		onAttachmentsChange: persistAttachments,
		maxAttachmentBytes: cloudAttachments?.maxBytes,
		prepareEach: Boolean(cloudAttachments),
	});
	const { pendingAttachments } = fileAttachments;
	const fileAttachmentsRef = useRef(fileAttachments);
	fileAttachmentsRef.current = fileAttachments;
	const draftScopeRef = useRef(draftScope);
	draftScopeRef.current = draftScope;
	// Give up staged files this draft no longer holds. A path the saved draft
	// still names elsewhere (a send in flight, an unsent message, a queued edit)
	// stays leased. Best effort: an unreleased lease expires on its own.
	const releaseStagedPaths = useCallback((paths: (string | undefined)[]) => {
		if (!onUpdateAttachmentLeases) return;
		const scope = draftScopeRef.current;
		const held = scope ? draftStagedPaths(readChatSessionDraft(scope), { composer: false }) : new Set<string>();
		const release = [...new Set(paths)].filter((path): path is string =>
			Boolean(path) && !isCloudAttachmentReference(path!) && !held.has(path!));
		if (release.length > 0) void onUpdateAttachmentLeases(release).catch(() => undefined);
	}, [onUpdateAttachmentLeases]);
	const queuedDraftScopeRef = useRef(queuedDraftScope);
	queuedDraftScopeRef.current = queuedDraftScope;
	// A restored draft renews its files so they outlive the lease expiry, and
	// drops any chip whose file is already gone rather than sending a dead path.
	// A queued-edit editor has no draft scope of its own; its files live in the
	// session draft's queued edit.
	useEffect(() => {
		const scope = draftScopeRef.current ?? queuedDraftScopeRef.current;
		if (!scope || !onUpdateAttachmentLeases) return;
		const renew = [...draftStagedPaths(readChatSessionDraft(scope), { composer: true })]
			.filter((path) => !isCloudAttachmentReference(path));
		if (renew.length === 0) return;
		let current = true;
		void onUpdateAttachmentLeases([], renew).then((missing) => {
			if (!current || missing.length === 0) return;
			const gone = new Set(missing);
			for (const attachment of fileAttachmentsRef.current.getAttachments()) {
				if (attachment.stagedPath && gone.has(attachment.stagedPath)) fileAttachmentsRef.current.remove(attachment.id);
			}
		}, () => undefined);
		return () => { current = false; };
	}, [attachmentScopeKey, onUpdateAttachmentLeases]);
	const canAttach = (Boolean(onStageAttachments) || Boolean(holdAttachments)) && !queuedEditRecovery;
	useEffect(() => {
		if (!holdAttachments || !onHeldAttachmentsChange) return;
		onHeldAttachmentsChange(fileAttachments.attachments.flatMap((attachment) =>
			attachment.stagedPath ? [] : attachmentPayload(attachment)), fileAttachments.preparing);
	}, [fileAttachments.attachments, fileAttachments.preparing, holdAttachments, onHeldAttachmentsChange]);

	const { t } = useTranslation();
	// The model menu lives in the settings row, so /model is AO's where one is shown.
	// A queued message being edited keeps `/model` as text, as it does /compact.
	const offersClearCommand = freshSessionEnabled && Boolean(draftScope) && !editingQueuedTurnId;
	const offersModelCommand = Boolean(settings) && !editingQueuedTurnId;
	const offersSecretCommand = Boolean(secretHostId) && !editingQueuedTurnId;
	const typesSecret = useCallback((text: string) => offersSecretCommand && /^\s*\/secret\s/i.test(text), [offersSecretCommand]);
	const [secretDraft, setSecretDraft] = useState<string>();
	const slashCommands = useMemo<ChatSkill[]>(() => {
		const offersCompact = Boolean(onCompact) && compactUnavailable !== "This agent cannot compact its history";
		const own: ChatSkill[] = [
			...(offersClearCommand ? [{ name: "clear", displayName: "clear", description: "Start a fresh session with your next message", source: "AO" }] : []),
			...(offersCompact ? [{
				name: "compact",
				displayName: "compact",
				description: compactDescription ?? "Summarize earlier history to reclaim context",
				source: "AO",
			}] : []),
			...(offersModelCommand ? [{
				name: MODEL_COMMAND,
				displayName: MODEL_COMMAND,
				description: "Choose the agent, model and effort",
				source: "AO",
			}] : []),
			...(offersSecretCommand ? [{
				name: SECRET_COMMAND,
				displayName: SECRET_COMMAND,
				description: t("secret.command"),
				source: "AO",
			}] : []),
		];
		if (own.length === 0) return skills;
		return [...own, ...skills.filter((skill) => !own.some((command) => command.name === skill.name))];
	}, [compactDescription, compactUnavailable, offersClearCommand, offersModelCommand, offersSecretCommand, onCompact, skills, t]);
	// The tree lists Orchestrator's own commands on its top level and the rest under Skills.
	const ownCommandNames = useMemo(() => new Set(slashCommands.filter((skill) => skill.source === "AO").map((skill) => skill.name)), [slashCommands]);

	// After the key or click that chose /model has finished, so it cannot also
	// act on the menu that opens.
	const openModelMenu = useCallback(() => {
		window.setTimeout(() => {
			if (formRef.current) openComposerModelPicker(formRef.current);
		}, 0);
	}, []);
	// Read when /model is listed or used, not at render: the settings row may hold
	// no model menu yet, or show it disabled while the agent starts.
	const modelMenuUsable = useCallback(
		() => offersModelCommand && Boolean(formRef.current && composerModelPicker(formRef.current)),
		[offersModelCommand],
	);

	const mentionCandidates = mentionSource?.candidates;
	const mentionWorkspaceName = mentionSource?.workspaceName;
	const mentionSelf = mentionSource?.selfUserId;
	// A queued message's edit carries its text and files only (the control plane's
	// edit takes no mentions), so people and teams are not offered while editing one.
	const mentionsOffered = Boolean(mentionSource) && !editingQueuedTurnId;
	const offeredBots = editingQueuedTurnId ? undefined : bots;
	const changedPaths = references?.changedPaths;
	const changedAtOpen = useRef<{ key: string; paths: ReadonlySet<string> | undefined } | undefined>(undefined);
	// Orchestrator's features in the `/` menu, each offered only where it works.
	// Read from the settings cache: an observer here would hand the shared
	// settings query its own fetch function.
	const computerUseOn = useSyncExternalStore(
		useCallback((onChange: () => void) => queryClient.getQueryCache().subscribe(onChange), [queryClient]),
		() => queryClient.getQueryData<{ computerUse?: boolean }>(["settings"])?.computerUse === true,
	);
	const features = useMemo(
		() => composerFeatures(t, { canvas: canvasEnabled, computerUse: computerUseOn }),
		[canvasEnabled, computerUseOn, t],
	);
	// The artifacts `@` offers, read only while `@` is open (see ComposerArtifactSource).
	const [artifactCandidates, setArtifactCandidates] = useState<readonly PickerArtifactCandidate[]>(NO_ARTIFACT_CANDIDATES);
	const artifactSource = useRef<ComposerArtifactSourceHandle | null>(null);
	// Artifacts dropped on this chat, waiting for the reader that attaches them (see ComposerArtifactDrop).
	const [droppedArtifacts, setDroppedArtifacts] = useState<readonly ArtifactRow[]>(NO_DROPPED_ARTIFACTS);
	// Artifacts being read to attach, and the one held over this chat in a drag: shown as their tiles before they land.
	const [readingArtifacts, setReadingArtifacts] = useState<readonly ArtifactRow[]>(NO_DROPPED_ARTIFACTS);
	const [previewedArtifact, setPreviewedArtifact] = useState<ArtifactRow>();
	const [everySession, setEverySession] = useState(NO_SESSIONS);
	const listedSessions = useMemo(() => {
		if (!offeredBots?.length) return everySession;
		const bots = new Set(offeredBots.map((bot) => botKey(bot.id, bot.hostId)));
		return everySession.filter((session) => !session.bot || !bots.has(session.bot));
	}, [everySession, offeredBots]);
	// Which level of the tree a bare `/` or `@` shows, for the trigger it was opened in.
	const [menuLevel, setMenuLevel] = useState<{ key: string; level: MenuLevel }>();
	const menuLevelRef = useRef(menuLevel);
	// A level opened before its entries arrived, waiting to highlight the first of them.
	const landingRef = useRef<{ key: string; level: MenuLevel }>(undefined);
	const levelFor = useCallback(
		(currentTrigger: ComposerTrigger) => (menuLevelRef.current?.key === currentTrigger.key ? menuLevelRef.current.level : ROOT_LEVEL),
		[],
	);
	// A searched workspace lists a folder's subfolders as `name/` entries for the
	// tree; a typed search ranks the files and finds folders from their paths.
	const rankedFilePaths = useMemo(
		() => (filePaths.some((path) => path.endsWith("/")) ? filePaths.filter((path) => !path.endsWith("/")) : filePaths),
		[filePaths],
	);
	const suggestionsFor = useCallback((currentTrigger?: ComposerTrigger): Suggestion[] => {
		if (!currentTrigger || currentTrigger.key === dismissedKeyRef.current || typesSecret(textRef.current)) return [];
		// An empty candidate list is the whole reason the sigil stays ordinary: with
		// no commands or skills there is nothing to open, so `/` types a slash.
		if (currentTrigger.kind === "skill") {
			const commands = offersModelCommand && !modelMenuUsable()
				? slashCommands.filter((skill) => skill.name !== MODEL_COMMAND)
				: slashCommands;
			if (commands.length === 0) return [];
			// A bare `/` is the tree; typing more searches every level at once.
			return slashMenu(
				{
					skills: commands.filter((skill) => !ownCommandNames.has(skill.name)),
					commands: commands.filter((skill) => ownCommandNames.has(skill.name)),
					features,
					provider: references?.provider,
				},
				levelFor(currentTrigger),
				currentTrigger.query,
				{ skills: t("composerMenu.skills"), skillCount: (count) => t("composerMenu.skillCount", { count }) },
			);
		}
		// A bare `@` is the tree; typing more searches files, sessions and the rest at once.
		const botRows = botSuggestions(offeredBots ?? [], currentTrigger.query, t("mention.section.orchestrators"));
		if (currentTrigger.query === "") {
			return mentionTree(
				{
					filePaths,
					sessions: listedSessions,
					pullRequests: references?.pullRequests ?? [],
					artifacts: artifactCandidates,
					bots: botRows,
					people: mentionsOffered
						? peopleRows(mentionSuggestions(mentionCandidates, "", mentionSelf, {
							inSession: t("mention.section.inSession"),
							teams: t("mention.section.teams"),
							workspace: t("mention.section.workspaceUnnamed"),
							hereNow: t("mention.hereNow"),
						}))
						: [],
				},
				levelFor(currentTrigger),
				{
					files: t("mention.section.files"),
					filesDetail: filePathsTruncated ? PART_OF_WORKTREE : undefined,
					sessions: t("mention.section.sessions"),
					pullRequests: t("mention.section.pullRequests"),
					artifacts: t("artifacts.title"),
					people: t("composerMenu.people"),
					orchestrators: t("mention.section.orchestrators"),
					sessionCount: (count) => t("composerMenu.sessionCount", { count }),
					artifactCount: (count) => t("composerMenu.artifactCount", { count }),
				},
			);
		}
		// A menu keeps the changed files it opened with: a list that arrives while
		// it is open must not reorder the rows under the highlight.
		const opened = changedAtOpen.current?.key === currentTrigger.key
			? changedAtOpen.current
			: (changedAtOpen.current = { key: currentTrigger.key, paths: changedPaths });
		const changed = opened.paths;
		const files = rankFiles(rankedFilePaths, currentTrigger.query, changed ? { paths: changed, badge: t("mention.changed") } : undefined);
		const artifacts = matchArtifacts(artifactCandidates, currentTrigger.query, TYPED_ARTIFACT_ROWS);
		// A path query (a slash or a dot) is about files and folders, and an
		// artifact named with its extension: everything else hides, except a bot or session whose name matches.
		if (isPathQuery(currentTrigger.query)) return [...botRows, ...files, ...rankSessions(listedSessions, currentTrigger.query), ...artifacts];
		const filesAndReferences = withReferences(files, { sessions: listedSessions, pullRequests: references?.pullRequests ?? NO_PULL_REQUESTS }, currentTrigger.query, {
			files: t("mention.section.files"),
			sessions: t("mention.section.sessions"),
			pullRequests: t("mention.section.pullRequests"),
		});
		if (!mentionsOffered) return [...botRows, ...filesAndReferences, ...artifacts];
		return [
			...mentionSuggestions(mentionCandidates, currentTrigger.query, mentionSelf, {
				inSession: t("mention.section.inSession"),
				teams: t("mention.section.teams"),
				workspace: mentionWorkspaceName ? t("mention.section.workspace", { name: mentionWorkspaceName }) : t("mention.section.workspaceUnnamed"),
				hereNow: t("mention.hereNow"),
			}),
			...filesAndReferences.map((row) => ({ ...row, section: row.section ?? t("mention.section.files") })),
			...artifacts,
		].slice(0, MAX_SUGGESTIONS);
	}, [slashCommands, ownCommandNames, features, levelFor, artifactCandidates, filePaths, rankedFilePaths, filePathsTruncated, offersModelCommand, modelMenuUsable, mentionsOffered, mentionCandidates, mentionSelf, mentionWorkspaceName, references, listedSessions, changedPaths, offeredBots, t, typesSecret]);

	const suggestions: Suggestion[] = useMemo(
		() => suggestionsFor(trigger),
		[trigger, dismissedKey, suggestionsFor, menuLevel],
	);

	/**
	 * Shows another level of the tree. Going in highlights its first entry after
	 * the back row; going back highlights the row the level was opened from.
	 */
	const goToLevel = useCallback((currentTrigger: ComposerTrigger, level: MenuLevel, from?: MenuLevel) => {
		const next = { key: currentTrigger.key, level };
		menuLevelRef.current = next;
		setMenuLevel(next);
		const rows = suggestionsFor(currentTrigger);
		let index = from ? rows.findIndex((row) => !row.back && row.opens && sameLevel(row.opens, from)) : -1;
		if (index < 0) index = rows[0]?.back && rows.length > 1 ? 1 : 0;
		// A Cloud folder's entries arrive after it opens: land on the first once they do.
		landingRef.current = !from && rows.length <= 1 ? next : undefined;
		highlightedRef.current = index;
		setHighlighted(index);
	}, [suggestionsFor]);
	useEffect(() => {
		const landing = landingRef.current;
		if (!landing) return;
		const here = trigger?.key === landing.key && menuLevel?.key === landing.key && sameLevel(menuLevel.level, landing.level);
		// Gone elsewhere, or the user moved the highlight while it loaded: leave it.
		if (!here || highlightedRef.current !== 0) {
			landingRef.current = undefined;
			return;
		}
		if (suggestions.length > 1 && suggestions[0]?.back) {
			landingRef.current = undefined;
			highlightedRef.current = 1;
			setHighlighted(1);
		}
	}, [menuLevel, suggestions, trigger]);
	const fileQuery = trigger?.kind === "file" ? trigger.query : undefined;
	const looksUp = fileQuery !== undefined && fileQuery.trim().split(/\s+/).length <= MAX_LOOKUP_WORDS;
	// The folder a bare `@` has open under Files, so a searched workspace can list it.
	const openFolder = trigger?.kind === "file" && menuLevel?.key === trigger.key && menuLevel.level[0] === FILES_GROUP
		? menuLevel.level[1]
		: undefined;
	useEffect(() => {
		if (fileQuery === undefined || !looksUp) return;
		if (fileQuery === "" && openFolder) onFileQuery?.(fileQuery, openFolder);
		else onFileQuery?.(fileQuery);
	}, [fileQuery, looksUp, openFolder, onFileQuery]);
	const atOpen = fileQuery !== undefined;
	const onReferenceQuery = references?.onQuery;
	useEffect(() => {
		if (atOpen) onReferenceQuery?.();
		else changedAtOpen.current = undefined;
	}, [atOpen, onReferenceQuery]);
	const mentionQuery = mentionsOffered && looksUp && !isPathQuery(fileQuery) ? fileQuery : undefined;
	const onMentionQuery = mentionSource?.onQuery;
	useEffect(() => {
		onMentionQuery?.(mentionQuery);
	}, [mentionQuery, onMentionQuery]);

	const menuOpen = suggestions.length > 0;
	// Drawn even with nothing to pick while the skills are on their way, so `/` is
	// never answered with silence. Keyboard handling still follows `menuOpen`.
	const skillsNote = (skillsLoading || skillsFailed) && trigger?.kind === "skill" && trigger.key !== dismissedKey;
	const filesNote = filePathsLoading && trigger?.kind === "file" && !/\s/.test(trigger.query) && trigger.key !== dismissedKey;
	const menuShown = menuOpen || skillsNote || filesNote;
	const dismissTrigger = useCallback((key: string | null) => {
		dismissedKeyRef.current = key;
		setDismissedKey(key);
	}, []);
	const shownTriggerKey = menuShown ? trigger?.key : undefined;
	useEffect(() => {
		if (shownTriggerKey === undefined) return;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && formRef.current?.contains(event.target)) return;
			editor.current?.flushPendingSnapshot();
			dismissTrigger(triggerRef.current?.key ?? shownTriggerKey);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => document.removeEventListener("pointerdown", onPointerDown, true);
	}, [dismissTrigger, shownTriggerKey]);
	const markSlashPick = useTelemetrySurface("slash_menu", Boolean(menuShown && trigger?.kind === "skill"), { choice: true });
	const markMentionPick = useTelemetrySurface("mention_menu", Boolean(menuShown && trigger?.kind === "file"), { choice: true });
	const [blockedSendShown, setBlockedSendShown] = useState(false);
	useEffect(() => { if (!sendBlockedReason) setBlockedSendShown(false); }, [sendBlockedReason]);
	useTelemetrySurface("composer");
	useEffect(() => {
		if (sendError) uiUsage.errorShown("composer_send_failed", "inline", "composer", sendError.code);
	}, [sendError]);
	// Clamped rather than trusted: the list re-ranks on every keystroke, so the
	// index from the previous list can point past the end of this one.
	const activeIndex = Math.min(highlighted, suggestions.length - 1);

	const staged = fileAttachments.attachments.length > 0 || visibleRetainedAttachments.length > 0;
	// A plain send already shows its echo in the timeline. Its text stays held in the
	// editor until the daemon accepts, so a rejection or lost response can restore it,
	// but it is not drawn meanwhile: the composer reads as sent, not stranded.
	// A steer is never cleared before the daemon answers (a refusal hands it back to
	// be sent as a new message), but its echo is already in the turn too, so its text
	// and files are hidden the same way.
	const steerInFlight = Boolean(
		submitting &&
			!deliveryUncertain &&
			durableDelivery?.kind === "steer" &&
			!durableDelivery.draft &&
			durableDelivery.state === "dispatching",
	);
	const sendInFlight = steerInFlight || Boolean(
		submitting &&
			!staged &&
			!deliveryUncertain &&
			durableDelivery?.kind === "send" &&
			durableDelivery.state === "dispatching",
	);
	// The request has no timeout. If the daemon stalls, bring the text back so a stuck
	// send never reads as a vanished draft.
	const [concealExpired, setConcealExpired] = useState(false);
	useEffect(() => {
		if (!sendInFlight) {
			setConcealExpired(false);
			return;
		}
		const timer = window.setTimeout(() => setConcealExpired(true), SEND_CONCEAL_MS);
		return () => window.clearTimeout(timer);
	}, [sendInFlight]);
	const sendConcealed = sendInFlight && !concealExpired;
	const nextDraftHasChanged = Boolean(durableDelivery?.draft && composerRevision.current > durableDelivery.revision + 1);
	const sentFilesLeft = sentFiles && (optimisticSend || nextDraftHasChanged || (!draftScope && submitting && !editingQueuedTurnId));
	const stripConcealed = (steerInFlight && sendConcealed) || sentFilesLeft;
	const assetOrigin = remoteHost ? assetBaseUrl : assetBaseUrl ?? getApiBaseUrl();
	const previewSessionId = assetSessionId ?? boundarySessionId ?? "";
	const stripAttachments = useMemo(
		() => (stripConcealed ? [] : [...visibleRetainedAttachments, ...fileAttachments.attachments]).map((file) => {
			const path = "stagedPath" in file ? file.stagedPath : "path" in file ? file.path : undefined;
			// A cloud file's reference is no daemon path: it previews from its bytes
			// while they are in memory, else as a file.
			const preview = file.dataUrl ?? (path && previewSessionId && !isCloudAttachmentReference(path) && assetOrigin !== undefined && IMAGE_ATTACHMENT_PATH.test(path)
				? attachmentURL(assetOrigin, previewSessionId, path) : undefined);
			// A file the app can show previews from the staged copy once the picked file is gone.
			const mediaUrl = path && previewSessionId && !isCloudAttachmentReference(path) && assetOrigin !== undefined && (attachmentPreviewKind(file.name) ?? attachmentPreviewKind(path))
				? attachmentURL(assetOrigin, previewSessionId, path) : undefined;
			return { file, path, preview, mediaUrl };
		}),
		[assetOrigin, fileAttachments.attachments, stripConcealed, previewSessionId, visibleRetainedAttachments],
	);
	// An attached artifact opens where the chat opens its own: in this session's panel,
	// or, from another session, by its link, as an artifact link in a message does.
	const chipSources = useContext(ComposerChipSourcesContext);
	const requestWorkspaceFileOpen = useUiStore((state) => state.requestWorkspaceFileOpen);
	const [openedFile, setOpenedFile] = useState<ComposerFileSource>();
	const artifactOpener = (row: ArtifactRow): (() => void) | undefined => {
		if (row.sessionId === artifactSessionId) return () => requestWorkspaceFileOpen(row.sessionId, row.path, row.hostId, "artifact");
		const open = chipSources.openSession;
		return row.projectId && open ? () => open(artifactLink(row.projectId!, row.sessionId, row.path)) : undefined;
	};
	// Dropped or picked artifacts still being read, then the one held over the chat in a drag.
	// One whose attachment has its own tile already is left out, so the strip never holds
	// both for a render, which would grow it and scroll it on.
	const landedArtifacts = new Set([...pendingAttachments, ...stripAttachments.map(({ file }) => file)].flatMap((file) => artifactAttachmentRows.get(file.id) ?? []));
	const artifactPreviews = [...droppedArtifacts, ...readingArtifacts, ...(previewedArtifact ? [previewedArtifact] : [])].filter((row) => !landedArtifacts.has(row));
	const composerImages = useMemo<ComposerImage[]>(() => {
		const images = stripAttachments.flatMap(({ file, path, preview }) =>
			path && IMAGE_ATTACHMENT_PATH.test(path) ? [{ path, name: file.name, src: preview }] : []);
		return images.length > 0 ? images : NO_COMPOSER_IMAGES;
	}, [stripAttachments]);
	const controlsDisabled = Boolean(disabled || submitting);
	const hasDraft = hasText || staged || contextReferences.length > 0 || pendingCanvasComments.length > 0;
	useEffect(() => {
		if (!onDraftEmptyChange) return;
		startTransition(() => {
			onDraftEmptyChange(!hasDraft);
		});
	}, [hasDraft, onDraftEmptyChange]);
	const draftWireSessionId = remoteHost ? remoteHostId && assetSessionId : draftSessionId;
	useComposerDraftSignal(cloud || !draftSessionId ? undefined : draftWireSessionId, hasDraft, remoteHostId);
	const savingQueuedEdit = Boolean(editingQueuedTurnId);
	// What the chip holds can be sent on its own, but is not a draft: Stop, Continue and steering stay as they are.
	const contextOnly = contextSendable && !savingQueuedEdit;
	const acceptedMutationWaiting = Boolean(
		composerMutation.accepted &&
			composerMutation.accepted.sequence > appliedAcceptanceSequence,
	);
	const acceptedClearFailed = composerMutation.accepted?.result.ok === false;
	const draftMutationPending =
		submitting || composerMutation.pending || acceptedMutationWaiting || Boolean(durableDelivery);
	const editorDisabled = Boolean(dictating || disabled || queuedEditRecovery || (!optimisticSend && (submitting || draftMutationPending)));
	const attachBlocked = !takesNextFiles && (fileAttachments.preparing || draftMutationPending);
	const canRecoverDelivery = Boolean(
		durableDelivery &&
			(!busy || durableDelivery.state === "accepted") &&
			!disabled &&
			!typingLocked &&
			!sendBlockedReason &&
			!steerPending &&
		!savingQueuedEditPending &&
			!submitting &&
			!composerMutation.pending,
	);
	const canAbandonUncertainSteer = Boolean(
		deliveryUncertain &&
			durableDelivery?.kind === "steer" &&
			durableDelivery.state === "dispatching" &&
			draftScope &&
			!submitting,
	);
	const canSend =
		(hasText || staged || stripReferences.length > 0 || pendingCanvasComments.length > 0 || contextOnly) &&
		(savingQueuedEdit || !busy) &&
		!disabled &&
		!typingLocked &&
		!sendBlockedReason &&
		!steerPending &&
		!savingQueuedEditPending &&
		!draftMutationPending &&
			!acceptedClearFailed &&
			!durableDelivery &&
			!fileAttachments.preparing;
	const sendActionEnabled = canSend || canRecoverDelivery;
	const sendActionLoading = !quietWork && !sendActionEnabled && !starting && (submitting || steerPending || savingQueuedEditPending || sendPending);
	// A plain send while a turn runs is queued, so the button says so instead of
	// looking identical to an immediate send.
	const queuesDraft = Boolean(willQueue && !quietWork && !savingQueuedEdit && !queuedEditRecovery);
	// A send of this box is still on its way. The box clears before the surface
	// hears of the send (its echo and pending state arrive a task later), and the
	// turn it starts reaches the snapshot later still, so this is what says a next
	// message would wait, from the frame the draft clears until the surface's own
	// willQueue takes over. A failed send ends it with `submitting`.
	const ownSendInFlight = optimisticSend || (submitting && !savingQueuedEdit);
	const nextMessageQueues = Boolean(willQueue) || ownSendInFlight;
	// Cmd/Ctrl+Enter or Cmd/Ctrl+click steers the current draft into the running
	// turn; the send button only shows it while the modifier is held. When Enter
	// inserts newlines, Cmd/Ctrl+Enter is the send key, so the modifier delivers
	// through the ordinary send/queue path instead of steering.
	// A steer carries chat excerpts only where onSteer delivers them, and file
	// annotations never; a draft with what it cannot carry queues instead.
	const canSteerDraft =
		Boolean(canSteer && onSteer) && !resetContext && !savingQueuedEdit && steerableReferences && !draftMentionsBot;
	const sendsDirectly = useContext(SendsDirectly);
	const defaultSteers = (sendsDirectly || chatFollowUpMode === "steer") && canSteerDraft;
	// A chat that sends directly has no other way to send: the modifier does not turn a steer into a queue.
	const steersDraft = canSteerDraft && (!sendsDirectly && enterSends && modifierHeld ? !defaultSteers : defaultSteers);
	const showsSteer = steersDraft && !durableDelivery && !queuedEditRecovery;
	const sendActionLabel = translateDraft(durableDelivery && !submitting
		? durableDelivery.state === "accepted"
			? "chat.draft.clearMessage"
			: "chat.draft.retryMessage"
		: queuedEditRecovery
			? "chat.draft.retryEdit"
			: showsSteer && !sendsDirectly ? "Steer message" : queuesDraft && !showsSteer ? "Queue message" : "Send message");
	const canStopTurn = Boolean(
		willQueue && onInterrupt && !controlsDisabled && !hasDraft && !savingQueuedEdit,
	);
	// Typing a draft turns the button back into Send, so after a stop the user can
	// still ask something else instead.
	const canContinueTurn = Boolean(
		onContinue && !canStopTurn && !controlsDisabled && !hasDraft && !contextOnly && !savingQueuedEdit && !durableDelivery,
	);
	const [continuing, setContinuing] = useState(false);
	const continueTurn = () => {
		if (!onContinue || continuing) return;
		setSendError(null);
		setContinuing(true);
		void Promise.resolve().then(onContinue)
			.catch((error: unknown) => setSendError({ message: apiErrorMessage(error, "Couldn't continue the turn. Try again."), code: "CONTINUE_FAILED" }))
			.finally(() => setContinuing(false));
	};
	const canSteerNext =
		isValidElement<{ canSteer?: boolean }>(queuedDock) && queuedDock.props.canSteer &&
		!disabled &&
		!hasDraft &&
		!savingQueuedEdit;
	const modEnterHint = isMacPlatform() ? "⌘Enter" : "Ctrl+Enter";
	const sendKeyHint = enterSends ? "Enter" : "Cmd/Ctrl+Enter";
	const newlineHint = enterSends ? "Shift+Enter for newline" : "Enter for newline";
	const primaryActionHint = menuOpen
		? "insert"
		: savingQueuedEdit
			? "save edit"
			: showsSteer
				? "steer"
				: willQueue && !quietWork
					? "queue"
					: "send";
	const alternateHint = !sendsDirectly && !menuOpen && !savingQueuedEdit && canSteerDraft && enterSends
		? `; ${modEnterHint} to ${defaultSteers ? "queue" : "steer"}`
		: "";
	const sendHint = sendsDirectly && showsSteer
		? `${sendKeyHint} to send; ${newlineHint}`
		: showsSteer && !menuOpen && enterSends && modifierHeld
		? "Steer into running turn"
		: !showsSteer && !menuOpen && enterSends && modifierHeld && defaultSteers
			? "Queue for next turn"
			: `${sendKeyHint} to ${primaryActionHint}${alternateHint}; ${newlineHint}`;
	const runningPlaceholder = queuePlaceholder ?? (
		canSteerDraft
			? defaultSteers
				? (enterSends ? `Steer the agent, or ${modEnterHint} to queue` : "Next message you send will steer the agent")
				: (enterSends ? `Queue a follow-up, or ${modEnterHint} to steer` : "Next message you send will be queued")
			: "Next message you send will be queued"
	);
	const persistedText = persistedDraft?.composer.text;
	const draftSeedId = draftSeed?.id ?? (draftScopeKey ? `session:${draftScopeKey}` : undefined);
	const draftSeedText = draftSeed?.text ?? persistedText;
	const draftPersistenceError =
		textDraftPersistenceError ?? attachmentDraftPersistenceError;
	const syncComposerDraftBoundary = useCallback((nextTextError: string | null) => {
		if (!boundarySessionId) return;
		const deliveryWasSynchronouslyCleared = Boolean(
			durableDelivery &&
				synchronouslyClearedDeliveryRevision.current === durableDelivery.revision,
		);
		const persistenceError = nextTextError ?? attachmentDraftPersistenceError;
		setChatDraftBoundary(
			boundarySessionId,
			"composer",
			[
				...(persistenceError && !deliveryWasSynchronouslyCleared
					? (["persistence-failed"] as const)
					: []),

				// A Cloud upload runs in the main process, which a leave
				// confirmation would block, and is only repeated if lost.
				...(fileAttachments.preparing && !cloudAttachments ? (["pending-attachments"] as const) : []),
			],
		);
	}, [attachmentDraftPersistenceError, boundarySessionId, cloudAttachments, durableDelivery, fileAttachments.preparing]);
	syncComposerDraftBoundaryRef.current = syncComposerDraftBoundary;

	useEffect(() => {
		syncComposerDraftBoundary(textDraftPersistenceError);
	}, [syncComposerDraftBoundary, textDraftPersistenceError]);

	useEffect(
		() => () => {
			if (boundarySessionId) setChatDraftBoundary(boundarySessionId, "composer", undefined);
		},
		[boundarySessionId],
	);
	const queuedDockWithSteer = isValidElement<{
		canSteerNext?: boolean;
		steerNextRequest?: number;
		sending?: boolean;
	}>(queuedDock)
		? cloneElement(queuedDock, { canSteerNext, steerNextRequest, sending: submitting })
		: queuedDock;

	const focusEditor = useCallback(() => {
		if (!autoFocus || disabled) return;
		editor.current?.focus();
	}, [autoFocus, disabled]);

	// Taking the caret on its own (the session opening, the composer turning
	// enabled, the window coming back) leaves it in the aside pane's reply box:
	// opening a mention or an aside reply focuses that box. A person clicking
	// back into the conversation still moves it (the focus handle).
	const takesFocus = useContext(ComposerTakesFocusContext);
	const autoFocusEditor = useCallback(() => {
		if (!takesFocus || asideReplyBoxHasFocus()) return;
		focusEditor();
	}, [focusEditor, takesFocus]);

	const previousAutoFocusKey = useRef(autoFocusKey);
	useEffect(() => {
		const changedSession = previousAutoFocusKey.current !== autoFocusKey;
		previousAutoFocusKey.current = autoFocusKey;
		if (!changedSession && (window.getSelection()?.isCollapsed === false || hasCodeSelection(document.body))) return;
		autoFocusEditor();
	}, [autoFocusKey, autoFocusEditor]);

	const hasQueuedDock = Boolean(queuedDock);
	const restoreFocusAfterQueueAppears =
		hasQueuedDock &&
		!hadQueuedDockRef.current &&
		typeof document !== "undefined" &&
		document.activeElement?.getAttribute("aria-label") === "Message the agent" &&
		Boolean(formRef.current?.contains(document.activeElement));
	useLayoutEffect(() => {
		hadQueuedDockRef.current = hasQueuedDock;
		if (restoreFocusAfterQueueAppears) editor.current?.focus();
	}, [hasQueuedDock, restoreFocusAfterQueueAppears]);

	useEffect(() => {
		if (!autoFocus) return;

		let pendingFocus: number | undefined;
		const cancelPendingFocus = () => window.clearTimeout(pendingFocus);
		const shouldPreserveFocus = () =>
			isDialogOrMenuOpen() ||
			artifactFindEngaged() ||
			window.getSelection()?.isCollapsed === false ||
			hasCodeSelection(document.body) ||
			isTextEntryFocused() ||
			document.activeElement?.closest("details");
		const onWindowFocus = () => {
			cancelPendingFocus();
			if (shouldPreserveFocus()) return;
			// Returning from an iframe can fire window focus before the new field becomes active.
			const previousTarget = document.activeElement;
			pendingFocus = window.setTimeout(() => {
				if (document.activeElement === previousTarget && !shouldPreserveFocus()) autoFocusEditor();
			}, 0);
		};
		const onVisibilityChange = () => {
			if (document.visibilityState === "visible") onWindowFocus();
			else cancelPendingFocus();
		};

		window.addEventListener("focus", onWindowFocus);
		window.addEventListener("blur", cancelPendingFocus);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			cancelPendingFocus();
			window.removeEventListener("focus", onWindowFocus);
			window.removeEventListener("blur", cancelPendingFocus);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [autoFocus, autoFocusEditor]);

	const clearEditorView = useCallback(() => {
		cancelPendingDraftPersist();
		editorClears.current += 1;
		onDraftCleared?.();
		historyBrowse.current = null;
		textRef.current = "";
		hasTextRef.current = false;
		setHasText(false);
		setTrigger(undefined);
		triggerRef.current = undefined;
		previousTrigger.current = undefined;
		dismissedKeyRef.current = null;
		setDismissedKey(null);
		highlightedRef.current = 0;
		setHighlighted(0);
		editor.current?.clear();
		// The cleared text never reaches onEditorChange's save (textRef is already
		// empty), so the chips saved beside it go here, or a later draft revives them.
		if (draftScopeKey) writeDraftMentions(draftScopeKey, []);
	}, [cancelPendingDraftPersist, draftScopeKey, onDraftCleared]);

	const applyAcceptedDraftResult = useCallback(
		(result: DraftClearResult) => {
			setDurableDelivery(result.draft.composer.delivery);
			if (!result.ok) {
				setDeliveryRecoveryNotice(
					"chat.draft.acceptedMessage",
				);
				setTextDraftPersistenceError(
					"chat.draft.clearMessageFailed",
				);
				return false;
			}
			if (!unsavedText.current) {
				composerRevision.current = result.draft.composer.revision;
				if (result.cleared) clearFailedInactiveDraftWrite(draftScopeKey);
			}
			setResetContext(Boolean(result.draft.composer.resetContext));
			setTextDraftPersistenceError(unsavedText.current ? "chat.draft.saveFailed" : null);
			setDeliveryRecoveryNotice(null);
			// A receipt from the old surface must not clear this surface's unsaved draft.
			if (!unsavedText.current && !result.cleared) {
				textRef.current = result.draft.composer.text;
				hasTextRef.current = textRef.current.trim().length > 0;
				setHasText(hasTextRef.current);
				if (editor.current?.getSnapshot().text !== textRef.current) {
					historyBrowse.current = null;
					editor.current?.setText(textRef.current);
				}
			} else if (!unsavedText.current && editor.current?.getSnapshot().text !== "") {
				clearEditorView();
			}
			if (result.draft.composer.attachments.length === 0 && !fileAttachments.preparing) {
				fileAttachments.clear();
			} else {
				for (const attachment of fileAttachments.getAttachments()) {
					if (!result.draft.composer.attachments.some((kept) => kept.id === attachment.id)) {
						fileAttachments.remove(attachment.id);
					}
				}
			}
			return result.cleared && !unsavedText.current;
		},
		[clearEditorView, draftScopeKey, fileAttachments],
	);

	const clearAcceptedDraft = useCallback(
		(acceptedRevision: number, mutationToken?: ChatDraftMutationToken) => {
			flushPendingDraftPersist();
			flushPendingDraftsForScope(draftScopeKey);
			if (!draftScope) {
				clearEditorView();
				fileAttachments.clear();
				return true;
			}
			const isActiveScope = draftScopeKey === activeDraftScopeKeyRef.current;
			const failedForScope = isActiveScope
				? unsavedText.current
				: (draftScopeKey ? failedInactiveDraftWrites.get(draftScopeKey) : undefined);
			const saved = failedForScope
				? writeChatComposerText(draftScope, failedForScope.text, undefined, failedForScope.revision)
				: undefined;
			if (saved?.ok && saved.draft.composer.text === failedForScope?.text) {
				clearFailedInactiveDraftWrite(draftScopeKey);
				if (isActiveScope) {
					unsavedText.current = undefined;
					deferredPersistenceError.current = undefined;
				}
			}
			const result: DraftClearResult = saved?.ok === false
				? { ok: false, cleared: false, draft: saved.draft }
				: clearAcceptedChatComposer(draftScope, acceptedRevision, undefined,
					fileAttachments.getAttachments().map((attachment) => attachment.id));
			if (
				result.ok &&
				(result.cleared || isEmptyStoredDraft(result.draft)) &&
				!(isActiveScope && unsavedText.current)
			) {
				clearFailedInactiveDraftWrite(draftScopeKey);
			}
			// A successful durable clear can synchronously trigger a replacement
			// surface before React applies the acceptance receipt. Release the route
			// boundary first so cleared UI never exposes stale unsafe-draft state.
			if (result.ok && result.cleared && draftSessionId) {
				synchronouslyClearedDeliveryRevision.current = acceptedRevision;
				setChatDraftBoundary(draftSessionId, "composer", undefined);
			}
			if (mutationToken) {
				finishChatComposerMutation(
					draftScope,
					mutationToken,
					acceptedRevision,
					result,
				);
				return result.ok && result.cleared;
			}
			return applyAcceptedDraftResult(result);
		},
		[
			applyAcceptedDraftResult,
			clearEditorView,
			draftScope,
			draftScopeKey,
			draftSessionId,
			fileAttachments,
			flushPendingDraftPersist,
		],
	);

	const acceptAndClearDurableDelivery = useCallback(
		(delivery: ChatComposerDelivery, mutationToken?: ChatDraftMutationToken) => {
			flushPendingDraftPersist();
			flushPendingDraftsForScope(draftScopeKey);
			if (!draftScope) return clearAcceptedDraft(delivery.revision, mutationToken);
			const accepted = markChatComposerDeliveryAccepted(
				draftScope,
				delivery.clientMessageId,
				delivery.revision,
			);
			if (!accepted.ok) {
				if (mutationToken) cancelChatComposerMutation(draftScope, mutationToken);
				setDurableDelivery(delivery);
				setTextDraftPersistenceError(
					"chat.draft.recordMessageFailed",
				);
				return false;
			}
			return clearAcceptedDraft(delivery.revision, mutationToken);
		},
		[clearAcceptedDraft, draftScope, draftScopeKey, flushPendingDraftPersist],
	);

	const [heldSteerChecks, setHeldSteerChecks] = useState(0);
	const { hasPendingWork, restoreAttachments } = fileAttachments;
	const takeBackSteer = useCallback((clientMessageId: string, reason: string, unsentReserved = false) => {
		if (!draftScope) return false;
		flushPendingDraftPersist();
		flushPendingDraftsForScope(draftScopeKey);
		if (unsavedText.current) return false;
		const attachmentsPending = hasPendingWork() || pendingArtifactReads.current.size > 0;
		const result = returnSteeredChatComposerDelivery(draftScope, clientMessageId, crypto.randomUUID(), { attachmentsPending, unsentReserved });
		if (!result.ok) {
			const held = result.draft.composer.delivery;
			if (unsentReserved || result.draft.unsent || (held && held.clientMessageId !== clientMessageId)) setSteerOutcomeNotice("chat.draft.steerWaiting");
			else setTextDraftPersistenceError("chat.draft.saveFailed");
			return false;
		}
		holdCanvasComments(result.delivery.canvasCommentIds ?? [], false);
		setDurableDelivery(undefined);
		setDeliveryUncertain(false);
		setTextDraftPersistenceError(null);
		setDeliveryRecoveryNotice(null);
		setSteerOutcomeNotice(reason);
		composerRevision.current = result.draft.composer.revision;
		if (result.to === "unsent") {
			setUnsent(result.draft.unsent);
			return true;
		}
		textRef.current = result.draft.composer.text;
		hasTextRef.current = textRef.current.trim().length > 0;
		setHasText(hasTextRef.current);
		historyBrowse.current = null;
		editor.current?.setText(textRef.current, undefined, result.delivery.mentions ?? []);
		if (draftScopeKey) writeDraftMentions(draftScopeKey, result.delivery.mentions ?? []);
		restoreAttachments(result.draft.composer.attachments.map(({ path, ...attachment }) => ({ ...attachment, stagedPath: path })));
		return true;
	}, [draftScope, draftScopeKey, flushPendingDraftPersist, hasPendingWork, holdCanvasComments, restoreAttachments]);

	const abandonUncertainSteer = useCallback(() => {
		if (!draftScope || !durableDelivery || durableDelivery.kind !== "steer") return;
		if (durableDelivery.draft) {
			takeBackSteer(durableDelivery.clientMessageId, "chat.draft.abandonedSteer");
			return;
		}
		flushPendingDraftPersist();
		const result = clearUncertainChatComposerDelivery(
			draftScope,
			durableDelivery.clientMessageId,
			durableDelivery.revision,
		);
		setDurableDelivery(result.draft.composer.delivery);
		if (!result.ok) {
			setTextDraftPersistenceError(
				"chat.draft.abandonFailed",
			);
			return;
		}
		setDeliveryUncertain(false);
		setTextDraftPersistenceError(null);
		setDeliveryRecoveryNotice(null);
		setSteerOutcomeNotice(
			"chat.draft.abandonedSteer",
		);
	}, [draftScope, durableDelivery, flushPendingDraftPersist, takeBackSteer]);

	useEffect(() => {
		const accepted = composerMutation.accepted;
		if (!accepted || accepted.sequence <= appliedAcceptanceSequence) return;
		applyAcceptedDraftResult(accepted.result);
		setAppliedAcceptanceSequence(accepted.sequence);
		if (draftScope) acknowledgeChatComposerMutation(draftScope, accepted.sequence);
	}, [
		appliedAcceptanceSequence,
		applyAcceptedDraftResult,
		composerMutation.accepted,
		draftScope,
	]);

	useEffect(() => {
		// A concurrent replacement can render this memoized seed, remain disconnected,
		// and commit only after another surface accepted and cleared the draft. Read the
		// session record again at the effect/commit boundary so acknowledgement cannot
		// turn the runtime snapshot into an ABA that resurrects accepted text or staged
		// attachment descriptors.
		flushPendingDraftPersist();
		if (unsavedText.current || (composerMutation.pending && restoredSeedKey.current !== undefined)) return;
		const loadedDraft = draftScope ? loadChatSessionDraft(draftScope) : undefined;
		if (loadedDraft?.ok === false) return;
		const committedDraft = loadedDraft?.draft;
		// A send about to move into the unsent strip takes its text and files with it.
		const parking = parkUnsentSends && !discardedUnsentRef.current && parksDelivery(committedDraft?.composer.delivery, draftScope);
		const sentDraft = parking ? undefined : committedDraft?.composer.delivery?.draft;
		// Keep this surface's native bytes for retry; only a new surface needs descriptors.
		if (committedDraft && (!sentDraft || restoredSeedKey.current === undefined)) {
			fileAttachments.reconcilePersistedAttachments(
				(sentDraft?.attachments ?? committedDraft.composer.attachments).map((attachment) => ({
					id: attachment.id,
					name: attachment.name,
					mimeType: attachment.mimeType,
					bytes: attachment.bytes,
					stagedPath: attachment.path,
				})),
			);
		}
		const committedSeedText =
			draftSeed?.text ??
			(committedDraft
				? committedDraft.composer.text || (!getChatComposerMutation(draftScope ?? "").pending
					? sentDraft?.text ?? ""
					: "")
				: draftSeedText);
		if (committedSeedText === undefined) {
			restoredSeedKey.current = undefined;
			return;
		}
		const seedKey = editingQueuedTurnId ? draftSeedId : JSON.stringify([draftSeedId, committedSeedText]);
		if (restoredSeedKey.current === seedKey) return;
		restoredSeedKey.current = seedKey;
		textRef.current = committedSeedText;
		hasTextRef.current = committedSeedText.trim().length > 0;
		setHasText(hasTextRef.current);
		if (editor.current?.getSnapshot().text !== committedSeedText) {
			historyBrowse.current = null;
			editor.current?.setText(committedSeedText);
			dismissedKeyRef.current = null;
			setDismissedKey(null);
			highlightedRef.current = 0;
			setHighlighted(0);
		}
		if (draftSeed) {
			setSendError(null);
			setSteerOutcomeNotice(null);
		}
		// A history action intentionally creates a new draft and must be persisted.
		// A session restore is already durable; writing it again here needlessly
		// changes the accepted-send revision during mount.
		if (draftScope && draftSeed) {
			const result = writeChatComposerText(draftScope, committedSeedText);
			if (result.ok) {
				composerRevision.current = result.draft.composer.revision;
				clearFailedInactiveDraftWrite(draftScopeKey);
			}
			setTextDraftPersistenceError(
				result.ok
					? null
					: "chat.draft.saveFailed",
			);
		}
	}, [
		composerMutation.pending,
		draftScope,
		draftScopeKey,
		draftSeed,
		draftSeedId,
		draftSeedText,
		editingQueuedTurnId,
		fileAttachments.reconcilePersistedAttachments,
		flushPendingDraftPersist,
		parkUnsentSends,
	]);

	const earlyTypingContext = useContext(EarlyTypingSessionContext);
	const earlyTypingSession = autoFocusKey && (earlyTypingContext === undefined ? autoFocusKey : earlyTypingContext);
	const addEarlyTyping = useLatestCallback((typed: string) => {
		if (!typed) return;
		if (editor.current) {
			editor.current.appendText(typed);
			return;
		}
		// An approval stands in the editor's place; the editor takes this text when it returns.
		textRef.current += typed;
		hasTextRef.current = textRef.current.trim().length > 0;
		setHasText(hasTextRef.current);
		scheduleDraftPersist(textRef.current, readSavedMentions());
	});
	// Runs after the effect above, so early typing joins the restored draft instead of replacing it.
	useEffect(() => {
		if (!earlyTypingSession || !autoFocus || !takesFocus || disabled) return;
		addEarlyTyping(takeEarlyTyping(earlyTypingSession) ?? "");
		return onSessionSwitchDone(() => {
			const typed = takeEarlyTyping(earlyTypingSession);
			if (typed === undefined) return;
			if (!document.activeElement?.closest("input, textarea, [contenteditable]")) autoFocusEditor();
			addEarlyTyping(typed);
		});
	}, [addEarlyTyping, autoFocus, autoFocusEditor, disabled, earlyTypingSession, takesFocus]);

	useEffect(() => {
		if (!durableDelivery || !draftScope) return;
		// The live send owns completion until its receipt has been applied.
		if (composerMutation.pending || composerMutation.accepted) return;
		// A replacement can commit after another surface cleared its rendered seed.
		const current = loadChatSessionDraft(draftScope);
		// A failed read cannot prove that the delivery was cleared.
		const delivery = current.ok ? current.draft.composer.delivery : durableDelivery;
		if (!delivery || delivery.clientMessageId !== durableDelivery.clientMessageId) {
			setDurableDelivery(delivery);
			return;
		}
		// The chat already holds this message (or steer): it arrived though its answer was lost.
		const observed = acceptedClientMessageIds?.has(delivery.clientMessageId);
		if (delivery.state !== "accepted" && !observed) return;
		if (automaticDeliveryRecoveryAttempted.current === delivery.clientMessageId) return;
		automaticDeliveryRecoveryAttempted.current = delivery.clientMessageId;
		acceptAndClearDurableDelivery(delivery);
	}, [
		acceptAndClearDurableDelivery,
		acceptedClientMessageIds,
		composerMutation.pending,
		composerMutation.accepted,
		draftScope,
		durableDelivery,
	]);

	useEffect(() => {
		if (!draftScope || !steerOutcomes || submitting || composerMutation.pending || composerMutation.accepted) return;
		const checkAgainIn = (wait: number) => {
			const timer = window.setTimeout(() => setHeldSteerChecks((count) => count + 1), wait);
			return () => window.clearTimeout(timer);
		};
		const loaded = loadChatSessionDraft(draftScope);
		if (!loaded.ok) return checkAgainIn(HELD_STEER_RETRY_MS);
		const delivery = loaded.draft.composer.delivery;
		const recorded = delivery?.kind === "steer" && delivery.state === "dispatching" ? steerOutcomes.get(delivery.clientMessageId) : undefined;
		if (delivery && recorded && recorded.state !== "failed") {
			if (recorded.state === "steered") confirmCanvasComments(delivery.canvasCommentIds ?? []);
			else if (!holdSteeringChatComposerDelivery(draftScope, delivery.clientMessageId).ok) {
				setTextDraftPersistenceError("chat.draft.saveFailed");
				return;
			}
			setDeliveryUncertain(false);
			acceptAndClearDurableDelivery(delivery);
			return;
		}
		const steering = loaded.draft.steering ?? [];
		const taken = steering.filter((steer) => steerOutcomes.get(steer.clientMessageId)?.state === "steered");
		if (taken.length > 0) {
			confirmCanvasComments(taken.flatMap((steer) => steer.canvasCommentIds ?? []));
			settleSteeringChatComposerDeliveries(draftScope, new Set(taken.map((steer) => steer.clientMessageId)));
		}
		const unknown = steerHistoryRead ? steering.filter((steer) => !steerOutcomes.has(steer.clientMessageId)) : [];
		const waits: number[] = [];
		const takeBack = (clientMessageId: string, reason: string) => {
			if (!takeBackSteer(clientMessageId, reason, Boolean(discardedUnsent))) waits.push(HELD_STEER_RETRY_MS);
		};
		for (const { clientMessageId, sentAt } of unknown) {
			const wait = Date.parse(sentAt) + HELD_STEER_UNKNOWN_MS - Date.now();
			if (wait > 0) waits.push(wait);
			else takeBack(clientMessageId, "chat.draft.steerUnknown");
		}
		for (const { clientMessageId } of [...(delivery && recorded ? [delivery] : []), ...steering]) {
			const outcome = steerOutcomes.get(clientMessageId);
			if (outcome?.state === "failed") takeBack(clientMessageId, outcome.reason ?? "chat.draft.steerRefused");
		}
		if (waits.length === 0) return;
		return checkAgainIn(Math.min(...waits) + 250);
	}, [
		acceptAndClearDurableDelivery,
		composerMutation.accepted,
		composerMutation.pending,
		confirmCanvasComments,
		discardedUnsent,
		draftScope,
		durableDelivery,
		hasText,
		heldSteerChecks,
		steerHistoryRead,
		steerOutcomes,
		submitting,
		takeBackSteer,
		unsent,
	]);

	// A send nothing is sending moves beside the box, so typing and new sends never wait on it.
	useEffect(() => {
		if (!parkUnsentSends || !draftScope || retryingUnsent || !parksDelivery(durableDelivery, draftScope)) return;
		// submitInFlight is a ref still set on the failed send's last render; the
		// pending runtime mutation in parksDelivery already guards a live send.
		if (submitting || composerMutation.accepted) return;
		// The slot frees for this send only once a discarded one can no longer be undone.
		if (unsent || discardedUnsent) return;
		// The daemon took it; only the local record failed, so it isn't unsent.
		if (textDraftPersistenceError === "chat.draft.recordMessageFailed") return;
		// The effect above clears a send the chat already holds.
		if (acceptedClientMessageIds?.has(durableDelivery.clientMessageId)) return;
		flushPendingDraftPersist();
		flushPendingDraftsForScope(draftScopeKey);
		const result = parkChatComposerDelivery(draftScope, durableDelivery.clientMessageId);
		if (!result.ok) return;
		setDurableDelivery(undefined);
		setUnsent(result.draft.unsent);
		setDeliveryUncertain(false);
		setDeliveryRecoveryNotice(null);
		if (unsavedText.current) return;
		composerRevision.current = result.draft.composer.revision;
		if (textRef.current !== result.draft.composer.text) {
			historyBrowse.current = null;
			textRef.current = result.draft.composer.text;
			hasTextRef.current = textRef.current.trim().length > 0;
			setHasText(hasTextRef.current);
			editor.current?.setText(textRef.current);
		}
		fileAttachments.reconcilePersistedAttachments(result.draft.composer.attachments.map((attachment) => ({
			id: attachment.id,
			name: attachment.name,
			mimeType: attachment.mimeType,
			bytes: attachment.bytes,
			stagedPath: attachment.path,
		})));
	}, [
		acceptedClientMessageIds,
		composerMutation.accepted,
		composerMutation.pending,
		discardedUnsent,
		draftScope,
		draftScopeKey,
		durableDelivery,
		fileAttachments.reconcilePersistedAttachments,
		flushPendingDraftPersist,
		parkUnsentSends,
		retryingUnsent,
		submitting,
		textDraftPersistenceError,
		unsent,
	]);

	// The chat holds the unsent message after all: its answer was lost, not the message.
	useEffect(() => {
		if (!draftScope || !unsent || !acceptedClientMessageIds?.has(unsent.clientMessageId)) return;
		const discarded = discardUnsentChatComposerDelivery(draftScope, unsent.clientMessageId);
		if (discarded.ok) {
			if (isEmptyStoredDraft(discarded.draft) && !unsavedText.current) clearFailedInactiveDraftWrite(draftScopeKey);
			setUnsent(undefined);
		}
	}, [acceptedClientMessageIds, draftScope, draftScopeKey, unsent]);

	const retryUnsent = () => {
		if (!draftScope || !unsent || durableDelivery) return;
		flushPendingDraftPersist();
		const result = reviveUnsentChatComposerDelivery(draftScope, unsent.clientMessageId);
		if (!result.ok) {
			setTextDraftPersistenceError("chat.draft.unsentSaveFailed");
			return;
		}
		setSendError(null);
		setTextDraftPersistenceError(null);
		setUnsent(undefined);
		setRetryingUnsent(unsent.clientMessageId);
		setDurableDelivery(result.draft.composer.delivery);
	};
	// The retry runs once the revived delivery is what a submit would recover.
	const submitRef = useRef<() => Promise<void>>(() => Promise.resolve());
	const retryStarted = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!retryingUnsent || durableDelivery?.clientMessageId !== retryingUnsent || retryStarted.current === retryingUnsent) return;
		retryStarted.current = retryingUnsent;
		const finish = () => {
			retryStarted.current = undefined;
			setRetryingUnsent(undefined);
		};
		void submitRef.current().then(finish, finish);
	}, [durableDelivery, retryingUnsent]);

	const discardUnsent = () => {
		if (!draftScope || !unsent) return;
		flushPendingDraftPersist();
		const discarded = discardUnsentChatComposerDelivery(draftScope, unsent.clientMessageId);
		if (!discarded.ok) {
			setTextDraftPersistenceError("chat.draft.unsentSaveFailed");
			return;
		}
		if (isEmptyStoredDraft(discarded.draft) && !unsavedText.current) clearFailedInactiveDraftWrite(draftScopeKey);
		setUnsent(undefined);
		setDiscardedUnsent(unsent);
	};
	const onUnsentChangeRef = useRef(onUnsentChange);
	onUnsentChangeRef.current = onUnsentChange;
	// Also when the delivery it holds changes: one let go (sent, or recovery abandoned) frees what it held.
	const heldDeliveryId = durableDelivery?.clientMessageId;
	useEffect(() => {
		onUnsentChangeRef.current?.();
	}, [unsent, discardedUnsent, heldDeliveryId]);
	const undoDiscardUnsent = () => {
		if (!draftScope || !discardedUnsent) return;
		flushPendingDraftPersist();
		const result = restoreUnsentChatComposerDelivery(draftScope, discardedUnsent);
		if (result.ok) setUnsent(result.draft.unsent);
		setDiscardedUnsent(undefined);
	};
	useEffect(() => {
		if (!discardedUnsent) return;
		const timer = window.setTimeout(() => {
			// Undo can no longer bring it back, so its files are given up, except
			// any the composer still shows.
			const shown = new Set(fileAttachmentsRef.current.getAttachments().flatMap((attachment) => attachment.stagedPath ?? []));
			releaseStagedPaths((discardedUnsent.draft?.attachments ?? []).map((attachment) => attachment.path).filter((path) => !shown.has(path)));
			setDiscardedUnsent(undefined);
		}, UNSENT_UNDO_MS);
		return () => window.clearTimeout(timer);
	}, [discardedUnsent, releaseStagedPaths]);

	const approvalActive = Boolean(approval);
	const previousApprovalActive = useRef(approvalActive);
	useEffect(() => {
		const wasActive = previousApprovalActive.current;
		previousApprovalActive.current = approvalActive;
		if (!wasActive || approvalActive) return;
		editor.current?.setText(textRef.current);
	}, [approvalActive]);

	const previousEditingQueuedTurnIdRef = useRef(editingQueuedTurnId);
	useEffect(() => {
		const previous = previousEditingQueuedTurnIdRef.current;
		previousEditingQueuedTurnIdRef.current = editingQueuedTurnId;
		if (previous && !editingQueuedTurnId) {
			clearEditorView();
		}
	}, [clearEditorView, editingQueuedTurnId]);

	// A follow-up typed on the new chat page while this session was being created
	// becomes the draft, saved before the restore below loads it into the editor.
	// Entered there, it is held here and sent once the box can send, which queues
	// it behind the brief. A draft of the session's own keeps its place: the
	// follow-up goes below it, for the person to send.
	// Where drafts cannot be saved (an in-memory composer), it is shown as unsaved
	// typing instead.
	useLayoutEffect(() => {
		const sessionId = draftSessionId ?? handoffSessionId;
		if (!sessionId) return;
		const handoff = takeComposerHandoff(sessionId);
		if (!handoff) return;
		if (!draftScope) {
			unsavedHandoff.current = handoff.text;
			return;
		}
		const own = readChatSessionDraft(draftScope).composer;
		const kept = own.text.trim() ? own.text.replace(/\s+$/, "") : "";
		const text = kept ? `${kept}\n\n${handoff.text}` : handoff.text;
		const result = writeChatComposerText(draftScope, text);
		if (!result.ok) {
			// Shown once the scope's reset has run (see unsavedHandoff).
			unsavedHandoff.current = text;
			return;
		}
		clearFailedInactiveDraftWrite(draftScopeKey);
		composerRevision.current = result.draft.composer.revision;
		textRef.current = text;
		if (handoff.send && !kept && !own.delivery) setHeldSubmit({ text, steer: false, own: true });
	}, [draftScope, draftScopeKey, draftSessionId, handoffSessionId, setHeldSubmit]);
	// A follow-up left after this composer mounted (its session opened before the create
	// answered) joins the draft below what is typed, without taking focus or the tab.
	useEffect(() => {
		const sessionId = draftSessionId ?? handoffSessionId;
		if (!sessionId || !draftScope) return;
		return watchComposerHandoff(sessionId, () => {
			if (getChatComposerMutation(draftScope).pending || readChatSessionDraft(draftScope).composer.delivery) return;
			const handoff = takeComposerHandoff(sessionId);
			if (!handoff) return;
			flushPendingDraftPersist();
			// A recalled message is only shown: the follow-up joins the draft held aside, which Down brings back.
			const browse = historyBrowse.current;
			if (browse) {
				const saved = browse.draft.replace(/\s+$/, "");
				const draft = saved ? `${saved}\n\n${handoff.text}` : handoff.text;
				historyBrowse.current = { ...browse, draft };
				persistComposerText(draft);
				return;
			}
			const current = textRef.current.replace(/\s+$/, "");
			const next = current ? `${current}\n\n${handoff.text}` : handoff.text;
			textRef.current = next;
			editor.current?.setText(next, "end");
			hasTextRef.current = next.trim().length > 0;
			setHasText(hasTextRef.current);
			persistComposerText(next);
		});
	}, [draftScope, draftSessionId, flushPendingDraftPersist, handoffSessionId, persistComposerText]);
	// Quoted text from outside the chat (a PR comment's "Add to chat") joins the
	// draft below what is already typed, ready for the person's own words.
	useEffect(() => {
		if (!draftSessionId || !draftScope) return;
		let cancelFocus: (() => void) | undefined;
		const unsubscribe = subscribeChatComposerText(draftSessionId, (text) => {
			if (getChatComposerMutation(draftScope).pending || readChatSessionDraft(draftScope).composer.delivery) return false;
			flushPendingDraftPersist();
			const current = textRef.current.replace(/\s+$/, "");
			const next = current ? `${current}\n\n${text}\n\n` : `${text}\n\n`;
			textRef.current = next;
			editor.current?.setText(next, "end");
			persistComposerText(next);
			cancelFocus?.();
			cancelFocus = scheduleAfterTwoFrames(() => {
				if (mountedRef.current) editor.current?.focus();
			});
			return true;
		});
		return () => {
			cancelFocus?.();
			unsubscribe();
		};
	}, [draftSessionId, draftScope, flushPendingDraftPersist, persistComposerText]);

	// Cloud Desktop region selections attach the cropped screenshot file and
	// append the region coordinates + user comment so both reach the agent on send.
	const desktopAttachRef = useRef<{
		attach: (files: File[]) => Promise<FileAttachment[]>;
		remove: (id: string) => void;
		accepts: () => boolean;
		hasRoom: () => boolean;
	}>({
		attach: async () => [],
		remove: () => undefined,
		accepts: () => false,
		hasRoom: () => false,
	});
	desktopAttachRef.current = {
		attach: attachFiles,
		remove: fileAttachments.remove,
		accepts: acceptsFiles,
		hasRoom: () =>
			Math.max(0, MAX_ATTACHMENTS - visibleRetainedAttachments.length - fileAttachments.attachments.length - pendingAttachments.length - artifactReads) > 0,
	};
	useEffect(() => {
		if (!draftSessionId || !draftScope) return;
		return subscribeChatComposerDesktopAnnotation(draftSessionId, (annotation) => {
			if (getChatComposerMutation(draftScope).pending || readChatSessionDraft(draftScope).composer.delivery) {
				return Promise.resolve({ accepted: false, reason: "composer_busy" });
			}
			if (annotation.file) {
				if (!desktopAttachRef.current.accepts()) return Promise.resolve({ accepted: false, reason: "attachments_blocked" });
				if (!desktopAttachRef.current.hasRoom()) return Promise.resolve({ accepted: false, reason: "attachment_limit" });
			}
			const restoreHeldDraft = () => {
				editor.current?.flushPendingSnapshot();
				const browse = historyBrowse.current;
				if (!browse) return;
				historyBrowse.current = null;
				textRef.current = browse.draft;
				editor.current?.setText(browse.draft, "end", browse.draftMentions);
				hasTextRef.current = browse.draft.trim().length > 0;
				setHasText(hasTextRef.current);
				draftWorthDiscarding.current = false;
			};
			restoreHeldDraft();
			const run = (async (): Promise<DesktopAnnotationResult> => {
				if (annotation.file) {
					const added = await desktopAttachRef.current.attach([annotation.file]);
					if (!added.length) return { accepted: false, reason: "upload_failed" };
					const otherMutationPending = getChatComposerMutation(draftScope).pending && !submitInFlight.current;
					if (!composerMounted.current || otherMutationPending || readChatSessionDraft(draftScope).composer.delivery) {
						for (const attachment of added) desktopAttachRef.current.remove(attachment.id);
						return { accepted: false, reason: "composer_busy" };
					}
					restoreHeldDraft();
				}
				const mentions = editor.current?.getSnapshot().mentionChips ?? [];
				const current = textRef.current.replace(/\s+$/, "");
				const next = current ? `${current}\n\n${annotation.text}\n\n` : `${annotation.text}\n\n`;
				textRef.current = next;
				editor.current?.setText(next, "end", mentions);
				hasTextRef.current = next.trim().length > 0;
				setHasText(hasTextRef.current);
				persistComposerText(next);
				if (!getChatComposerMutation(draftScope).pending) {
					window.requestAnimationFrame(() => window.requestAnimationFrame(() => editor.current?.focus()));
				}
				return { accepted: true };
			})();
			const settled = run.then((result) => result.accepted, () => false);
			pendingDesktopAnnotations.current.add(settled);
			void settled.finally(() => pendingDesktopAnnotations.current.delete(settled));
			return run;
		});
	}, [draftSessionId, draftScope, persistComposerText]);

	const draftCaretRef = useRef<number | undefined>(undefined);
	const draftChipsRef = useRef("");
	// Whether the draft being typed reached DISCARDED_DRAFT_MIN_CHARS, so erasing
	// it a character at a time still counts as one discard.
	const draftWorthDiscarding = useRef(false);
	useEffect(() => {
		draftWorthDiscarding.current = false;
	}, [draftScope]);
	const onEditorChange = useCallback((snapshot: ComposerEditorSnapshot) => {
		const chips = snapshot.mentionChips ?? snapshot.mentions ?? EMPTY_MENTIONS;
		const chipKey = chips.map((chip) => `${chip.kind}:${chip.id}:${chip.at ?? ""}`).join();
		// Picking a mention can turn typed text into a chip without changing the text.
		const chipsChanged = chipKey !== draftChipsRef.current;
		draftChipsRef.current = chipKey;
		const mentionsBot = chips.some((chip) => chip.kind === "bot");
		if (!mountedRef.current || draftScopeKey !== activeDraftScopeKeyRef.current) {
			if (historyBrowse.current && snapshot.text !== historyBrowse.current.shown) historyBrowse.current = null;
			const sameScope = draftScopeKey === activeDraftScopeKeyRef.current;
			if ((snapshot.text !== textRef.current || chipsChanged) && !historyBrowse.current) {
				if (sameScope) {
					textRef.current = snapshot.text;
					hasTextRef.current = snapshot.hasText;
				}
				scheduleDraftPersist(snapshot.text, chips);
				if (!draftScopeKey) onQueuedDraftChange?.(snapshot.text);
			}
			return;
		}
		// Changing Lexical's editability can publish the optimistic visual clear.
		setDraftMentionsBot(mentionsBot);
		if (optimisticSend && !snapshot.text && !textRef.current) return;
		// Editing a recalled message makes it the draft; until then the saved draft stands.
		if (historyBrowse.current && snapshot.text !== historyBrowse.current.shown) historyBrowse.current = null;
		const previousText = textRef.current;
		textRef.current = snapshot.text;
		// A real draft erased by hand (not cleared by a send, not a recalled message) was given up on.
		const trimmed = snapshot.text.trim();
		if (submitInFlight.current || historyBrowse.current) {
			draftWorthDiscarding.current = false;
		} else if (trimmed.length >= DISCARDED_DRAFT_MIN_CHARS) {
			draftWorthDiscarding.current = true;
		} else if (!trimmed && previousText.trim() && draftWorthDiscarding.current) {
			draftWorthDiscarding.current = false;
			if (surfaceOf(document.activeElement) === "composer") uiUsage.draftDiscarded();
		}
		onQueuedDraftChange?.(snapshot.text);
		if ((snapshot.text !== previousText || chipsChanged) && !historyBrowse.current) {
			scheduleDraftPersist(snapshot.text, chips);
		}
		if (snapshot.text !== previousText || snapshot.caret !== draftCaretRef.current) {
			draftCaretRef.current = snapshot.caret;
			onDraftInput?.(withoutTypedSecret(snapshot.text), snapshot.caret, previousText !== "");
		}
		if (hasTextRef.current !== snapshot.hasText) {
			hasTextRef.current = snapshot.hasText;
			setHasText(snapshot.hasText);
		}

		const previous = previousTrigger.current;
		const next = typesSecret(snapshot.text) ? undefined : snapshot.trigger;
		triggerRef.current = next;
		if (
			previous?.key !== next?.key ||
			previous?.end !== next?.end ||
			previous?.query !== next?.query ||
			previous?.kind !== next?.kind
		) {
			highlightedRef.current = 0;
			setHighlighted(0);
			previousTrigger.current = next;
			setTrigger(next);
		}
		if (dismissedKeyRef.current && next?.key !== dismissedKeyRef.current && (next || snapshot.text !== previousText)) {
			dismissedKeyRef.current = null;
			setDismissedKey(null);
		}
	}, [draftScopeKey, onDraftInput, onQueuedDraftChange, optimisticSend, scheduleDraftPersist, typesSecret, withoutTypedSecret]);
	// A walk holds one branch's prompts. Once another branch or conversation is
	// active they are abandoned history, so put the user's own draft back.
	const walkedScope = useRef(sentMessagesScope);
	useEffect(() => {
		if (walkedScope.current === sentMessagesScope) return;
		walkedScope.current = sentMessagesScope;
		const browse = historyBrowse.current;
		if (!browse) return;
		historyBrowse.current = null;
		editor.current?.setText(browse.draft, "start", browse.draftMentions);
		const snapshot = editor.current?.getSnapshot();
		if (snapshot) onEditorChange(snapshot);
	}, [onEditorChange, sentMessagesScope]);
	useImperativeHandle(
		focusRef,
		() => ({
			focus: focusEditor,
			hasUnsavedText: () => {
				flushPendingDraftPersist();
				return Boolean(unsavedText.current);
			},
			isEmpty: () => !hasDraft,
			hasPendingAttachments: () => fileAttachments.preparing || fileAttachments.hasPendingReads(),
			setDraft: (text: string) => {
				editor.current?.setText(text);
				const snapshot = editor.current?.getSnapshot();
				if (snapshot) onEditorChange(snapshot);
				flushPendingDraftPersist();
				editor.current?.focus();
			},
			takeDraft: () => {
				flushPendingDraftPersist();
				// The saved draft, not the box: a recalled message is only shown, and a
				// draft its owner cleared (a launched brief) is not the person's text.
				const text = unsavedText.current?.text ?? (draftScope ? readChatSessionDraft(draftScope).composer.text : textRef.current);
				if (!text.trim()) return undefined;
				// Entered during a send that is still settling, or after it settled.
				const held = heldDuringSubmit.current ?? heldSubmitRef.current;
				heldDuringSubmit.current = null;
				setHeldSubmit(null);
				persistComposerText("");
				return { text, send: held?.text === text };
			},
		}),
		[draftScope, fileAttachments.hasPendingReads, fileAttachments.preparing, flushPendingDraftPersist, focusEditor, hasDraft, onEditorChange, persistComposerText, setHeldSubmit],
	);

	const mentionFromAddMenu = useRef(false);
	const startMention = useCallback(() => {
		const handle = editor.current;
		if (!handle) return;
		handle.focus();
		const { text, caret } = handle.getSnapshot();
		const before = text.slice(0, caret ?? text.length);
		// `@` opens its menu only at the start of a word.
		handle.insertText(before === "" || /\s$/.test(before) ? "@" : " @");
	}, []);

	const stageReset = useCallback(() => {
		if (!draftScope) return;
		flushPendingDraftPersist();
		const saved = writeChatComposerResetContext(draftScope, true);
		if (!saved.ok) {
			setTextDraftPersistenceError("chat.draft.saveFailed");
			return;
		}
		composerRevision.current = saved.draft.composer.revision;
		setResetContext(true);
	}, [draftScope, flushPendingDraftPersist]);
	const pick = useCallback((value: string) => {
		const previous = triggerRef.current;
		editor.current?.flushPendingSnapshot();
		const currentTrigger = editor.current?.getSnapshot().trigger;
		if (!currentTrigger) return;
		const liveMatch = suggestionsFor(currentTrigger).find((suggestion) => suggestion.value === value);
		const staleMatch = !liveMatch && previous && previous.key === currentTrigger.key && previous.kind === currentTrigger.kind
			? suggestionsFor(previous).find((suggestion) => suggestion.value === value)
			: undefined;
		if (staleMatch && (staleMatch.back || staleMatch.opens)) return;
		const chosen = liveMatch ?? staleMatch;
		if (!chosen) return;
		// Moving around the tree keeps the menu open. A click on a folder opens it;
		// Enter on one attaches it.
		if (chosen.back) {
			goToLevel(currentTrigger, chosen.back, levelFor(currentTrigger));
			return;
		}
		if (chosen.opens) {
			goToLevel(currentTrigger, chosen.opens);
			return;
		}
		// While another file stages, an artifact cannot attach yet: the `@` stays.
		if (chosen.artifact && !acceptsFilesRef.current()) return;
		if (currentTrigger.kind === "skill") markSlashPick();
		else markMentionPick();
		const clearsContext = offersClearCommand && currentTrigger.kind === "skill" && value === "clear";
		const opensModelMenu = currentTrigger.kind === "skill" && value === MODEL_COMMAND && modelMenuUsable();
		const opensSecretDialog = offersSecretCommand && currentTrigger.kind === "skill" && value === SECRET_COMMAND;
		if (clearsContext || opensModelMenu || opensSecretDialog || chosen.artifact) editor.current?.removeTrigger(currentTrigger);
		else editor.current?.insertToken(currentTrigger, chosen.feature ?? chosen.mention ?? chosen.reference ?? value);
		if (chosen.artifact) artifactSource.current?.attach(chosen.artifact, attachArtifactsRef.current);
		triggerRef.current = undefined;
		previousTrigger.current = undefined;
		setTrigger(undefined);
		highlightedRef.current = 0;
		setHighlighted(0);
		dismissedKeyRef.current = null;
		setDismissedKey(null);
		if (clearsContext) stageReset();
		if (opensModelMenu) openModelMenu();
		if (opensSecretDialog) setSecretDraft("");
	}, [goToLevel, levelFor, markMentionPick, markSlashPick, modelMenuUsable, offersClearCommand, offersSecretCommand, openModelMenu, stageReset, suggestionsFor]);

	useEffect(() => {
		if (isComposing || !trigger || trigger.kind !== "skill" || trigger.key === dismissedKey) return;
		// A recalled message is shown, not typed: moving the caret through its `/skill`
		// must not rewrite it, which would also make it the saved draft.
		if (historyBrowse.current) return;
		const query = trigger.query.toLowerCase();
		if (!query) return;
		const exact = slashCommands.find((skill) => skill.name.toLowerCase() === query);
		if (!exact || features.some((feature) => feature.id.toLowerCase().startsWith(query))) return;
		// /model and /secret run on Enter, like a sent command; typing the name only selects it.
		if ((offersModelCommand && exact.name === MODEL_COMMAND) || (offersSecretCommand && exact.name === SECRET_COMMAND) || (offersClearCommand && exact.name === "clear")) return;

		// Do not eagerly accept a skill whose full name is also the start of another
		// skill. The user must still be able to type `/review-pr` when `/review`
		// exists; Enter remains available to accept the shorter exact match.
		const hasLongerPrefix = slashCommands.some((skill) => {
			const name = skill.name.toLowerCase();
			return name.length > query.length && name.startsWith(query);
		});
		if (!hasLongerPrefix && editor.current?.getSnapshot().trigger?.query.toLowerCase() === query) pick(exact.name);
	}, [dismissedKey, features, isComposing, offersClearCommand, offersModelCommand, offersSecretCommand, pick, slashCommands, trigger]);

	useLayoutEffect(() => {
		if (submitting || !restoreFocusAfterSubmission.current) return;
		restoreFocusAfterSubmission.current = false;
		if (typeof document === "undefined") return;
		const active = document.activeElement;
		// Restore focus only when disabling the editor caused the blur. Do not steal
		// focus if the user deliberately moved to another control while awaiting.
		if (active === document.body || active === null) editor.current?.focus();
	}, [submitting]);

	const completeFromEditor = useCallback(
		(snapshot: ComposerEditorSnapshot, key: "Enter" | "Tab"): ComposerTokenValue | typeof CONSUME_TRIGGER | typeof KEEP_TRIGGER | undefined => {
			const currentTrigger = snapshot.trigger;
			if (!currentTrigger || typesSecret(snapshot.text)) return undefined;
			if (key === "Enter" && snapshot.text.trim() === "/compact" && onCompact) {
				return undefined;
			}
			const matches = suggestionsFor(currentTrigger);
			const chosen = matches[Math.min(highlightedRef.current, matches.length - 1)];
			if (!chosen) return undefined;
			// The back row, and a group or plugin, move around the tree; a folder
			// still attaches on Enter (→ opens it).
			if (chosen.back) {
				goToLevel(currentTrigger, chosen.back, levelFor(currentTrigger));
				return KEEP_TRIGGER;
			}
			if (chosen.opens && isTreeMove(chosen)) {
				goToLevel(currentTrigger, chosen.opens);
				return KEEP_TRIGGER;
			}
			if (chosen.artifact && !acceptsFilesRef.current()) return KEEP_TRIGGER;
			if (currentTrigger.kind === "skill") markSlashPick();
			else markMentionPick();
			triggerRef.current = currentTrigger;
			highlightedRef.current = 0;
			dismissedKeyRef.current = null;
			if (offersClearCommand && currentTrigger.kind === "skill" && chosen.value === "clear") {
				stageReset();
				triggerRef.current = undefined;
				setTrigger(undefined);
				return CONSUME_TRIGGER;
			}
			if (currentTrigger.kind === "skill" && chosen.value === MODEL_COMMAND && modelMenuUsable()) {
				// The editor removes the typed `/mod…`; nothing is inserted or sent.
				triggerRef.current = undefined;
				setTrigger(undefined);
				setHighlighted(0);
				openModelMenu();
				return CONSUME_TRIGGER;
			}
			if (offersSecretCommand && currentTrigger.kind === "skill" && chosen.value === SECRET_COMMAND) {
				triggerRef.current = undefined;
				setTrigger(undefined);
				setHighlighted(0);
				setSecretDraft("");
				return CONSUME_TRIGGER;
			}
			if (chosen.artifact) {
				// The typed `@` goes; the artifact attaches like one picked from the + menu.
				const key = chosen.artifact;
				triggerRef.current = undefined;
				setTrigger(undefined);
				setHighlighted(0);
				artifactSource.current?.attach(key, attachArtifactsRef.current);
				return CONSUME_TRIGGER;
			}
			return chosen.feature ?? chosen.mention ?? chosen.reference ?? chosen.value;
		},
		[goToLevel, levelFor, markMentionPick, markSlashPick, modelMenuUsable, offersClearCommand, offersSecretCommand, onCompact, openModelMenu, skills, stageReset, suggestionsFor, typesSecret],
	);

	function submit(event?: FormEvent, forceSteer?: boolean, input?: SendInput): Promise<void> {
		event?.preventDefault();
		flushPendingDraftPersist();
		if (sendBlockedReason) {
			setBlockedSendShown(Boolean(textRef.current.trim()) || hasDraft || contextOnly);
			return Promise.resolve();
		}
		// Only a person's Enter or click on a new message is counted: never a held
		// draft sent later, a repeat Enter on the message already sending, /model, /compact
		// or saving an edit to a queued message, which sends nothing new.
		const countSend = () => {
			if (savingQueuedEdit) return;
			const draft = textRef.current.trim();
			if (draft === "/compact" && onCompact) return;
			if (input && !typingLocked && (draft || fileAttachments.attachments.length > 0 || contextReferences.length > 0)) {
				uiUsage.messageSent(input, forceSteer && canSteerDraft ? "steer" : queuesDraft ? "queue" : "send", fileAttachments.attachments.length > 0);
			}
		};
		if (submitInFlight.current) {
			// React cannot publish the next busy prop until after this event returns. A
			// repeat Enter on the message being sent joins that submission instead of
			// opening a second transport whose local admission rejection would look like
			// a real provider failure. A new draft typed after the box was cleared for
			// that send is a new message: hold it and send it next.
			if (
				!savingQueuedEdit &&
				editorClears.current !== editorClearsAtSubmit.current &&
				(textRef.current.trim() || fileAttachments.hasPendingReads() ||
					(draftScope && readChatSessionDraft(draftScope).composer.attachments.length > 0))
			) {
				// A repeat Enter re-holds the same draft; count it only once.
				const alreadyHeld = heldDuringSubmit.current?.text === textRef.current;
				heldDuringSubmit.current = { text: textRef.current, steer: Boolean(forceSteer), own: false, unsentId: parkedUnsentId() };
				if (!alreadyHeld) countSend();
			}
			return submitInFlight.current;
		}
		if (typingLocked) return Promise.resolve();
		if (offersClearCommand && textRef.current.trim() === "/clear") {
			clearEditorView();
			persistComposerText("");
			draftCaretRef.current = 0;
			onDraftInput?.("", 0);
			stageReset();
			return Promise.resolve();
		}
		// `/model` typed out with the menu dismissed still opens the model menu. With no
		// usable menu it stays in the box: sent, the agent would only print its usage.
		if (offersModelCommand && textRef.current.trim() === `/${MODEL_COMMAND}`) {
			if (!modelMenuUsable()) return Promise.resolve();
			// The editor's programmatic clear publishes no change, so the composer
			// state and the saved draft are cleared here, or /model would come back.
			clearEditorView();
			persistComposerText("");
			draftCaretRef.current = 0;
			onDraftInput?.("", 0);
			openModelMenu();
			return Promise.resolve();
		}
		const typedSecret = offersSecretCommand ? /^\/secret(?:\s+([\s\S]*))?$/i.exec(textRef.current.trim()) : null;
		if (typedSecret) {
			clearEditorView();
			persistComposerText("");
			draftCaretRef.current = 0;
			onDraftInput?.("", 0);
			setSecretDraft(typedSecret[1] ?? "");
			return Promise.resolve();
		}
		// One send names at most MAX_MENTIONS people and teams; past that it waits.
		if (mentionSource && !durableDelivery && (editor.current?.getSnapshot().mentions?.length ?? 0) > MAX_MENTIONS) {
			setSendError({ message: t("mention.tooMany", { max: MAX_MENTIONS }), code: "MENTION_LIMIT" });
			return Promise.resolve();
		}
		setHeldSubmit(null);
		heldDuringSubmit.current = null;
		submitAccepted.current = false;
		editorClearsAtSubmit.current = editorClears.current;
		// Sending waits for dictation to finish, so the message carries the final words.
		const dictationCompletion = dictation.finish("send");
		if (!dictationCompletion) countSend();
		// Sending a recalled message makes it the message, not a history position.
		historyBrowse.current = null;
		restoreFocusAfterSubmission.current =
			typeof document !== "undefined" &&
			document.activeElement?.getAttribute("aria-label") === "Message the agent";
		setSubmitting(true);
		sendAwaitsDictation.current = Boolean(dictationCompletion);
		const pending = dictationCompletion
			? dictationCompletion.then((completed) => {
					sendAwaitsDictation.current = false;
					if (!completed) return undefined;
					countSend();
					return performSubmit(forceSteer);
				})
			: performSubmit(forceSteer);
		submitInFlight.current = pending;
		const release = () => {
			if (submitInFlight.current !== pending) return;
			submitInFlight.current = null;
			sendAwaitsDictation.current = false;
			const held = heldDuringSubmit.current;
			heldDuringSubmit.current = null;
			// A message entered during a send that did not go through stays in the box:
			// sending it now would put it ahead of the one being retried.
			if (held && (held.own || submitAccepted.current)) setHeldSubmit(held);
			setSubmitting(false);
		};
		void pending.then(release, release);
		return pending;
	}

	/** Wait for the previous send to settle, then send this draft. */
	function holdOwnDraft(forceSteer?: boolean) {
		if (savingQueuedEdit || !textRef.current.trim()) return false;
		heldDuringSubmit.current = { text: textRef.current, steer: Boolean(forceSteer), own: true, unsentId: parkedUnsentId() };
		return true;
	}

	function parkedUnsentId() {
		return draftScope ? readChatSessionDraft(draftScope).unsent?.clientMessageId : undefined;
	}

	async function performSubmit(forceSteer?: boolean) {
		// Own the scoped draft before file reading or staging can yield. A replacement
		// surface observes this reservation and cannot edit underneath this send.
		const mutationToken = draftScope && !savingQueuedEdit
			? beginChatComposerMutation(draftScope)
			: undefined;
		if (draftScope && !savingQueuedEdit && !mutationToken) {
			// The previous send was accepted but its receipt is applied on the next
			// commit. Until then the draft cannot be claimed; send it right after.
			// A send still pending from a replaced surface keeps this draft unsent.
			if (!getChatComposerMutation(draftScope).pending) holdOwnDraft(forceSteer);
			return;
		}
		try {
			await performClaimedSubmit(forceSteer, mutationToken);
		} finally {
			if (draftScope && mutationToken) cancelChatComposerMutation(draftScope, mutationToken);
			preparedSend.current?.drop();
			preparedSend.current = undefined;
			setPreparingSend(false);
		}
	}

	async function performClaimedSubmit(forceSteer?: boolean, mutationToken?: ChatDraftMutationToken) {
		flushPendingDraftPersist();
		let currentText = textRef.current;
		let body = currentText.trim();
		// Render state can trail an accepted send by a commit. A delivery the saved
		// draft no longer holds is finished, so this Enter is a new message and not a
		// retry that would resend the old id and clear the new text with it.
		const savedDraft = durableDelivery && draftScope ? loadChatSessionDraft(draftScope) : undefined;
		// The saved delivery is the authority: a steer that went out as a message is retried as one.
		const recoveringDelivery = savedDraft?.ok
			? savedDraft.draft.composer.delivery?.clientMessageId !== durableDelivery?.clientMessageId ? undefined : savedDraft.draft.composer.delivery
			: durableDelivery;
		const sendResetContext = recoveringDelivery?.resetContext ?? Boolean(draftScope && readChatSessionDraft(draftScope).composer.resetContext);
		const sendNativeImages = recoveringDelivery?.nativeImages ?? Boolean(nativeImages);
		// What the chips name now, every chip in order (so a refusal can put each
		// back as it was); a retry keeps the mentions it was first sent with.
		const draftMentions = editor.current?.getSnapshot().mentionChips ?? [];
		const sendMentions = recoveringDelivery ? recoveringDelivery.mentions : draftMentions.length > 0 ? draftMentions : undefined;
		setSendError(null);
		setSteerOutcomeNotice(null);
		setArtifactReadError(null);

		if (!recoveringDelivery && !savingQueuedEdit && body === "/compact" && onCompact && pendingDesktopAnnotations.current.size === 0) {
			if (fileReferences.length) { setSendError({ message: "chat.draft.fileReferencesCompactUnsupported", code: "FILE_REFERENCES_UNSUPPORTED" }); return; }
			if (draftScope && !mutationToken) return;
			let mutationFinished = false;
			setSubmitting(true);
			try {
				if (compactBlocked) {
					setSendError({ message: "Stop the current turn before compacting.", code: "COMPACT_UNAVAILABLE" });
					return;
				}
				if (compacting) {
					setSendError({ message: "Conversation history is already being compacted.", code: "COMPACT_UNAVAILABLE" });
					return;
				}
				if (compactUnavailable) {
					setSendError({ message: compactUnavailable, code: "COMPACT_UNAVAILABLE" });
					return;
				}
				await onCompact();
				clearAcceptedDraft(composerRevision.current, mutationToken);
				mutationFinished = true;
				submitAccepted.current = true;
				setDismissedKey(null);
				setHighlighted(0);
			} catch {
				setSendError({ message: "Conversation history could not be compacted. Try again.", code: "COMPACT_FAILED" });
			} finally {
				if (draftScope && mutationToken && !mutationFinished) {
					cancelChatComposerMutation(draftScope, mutationToken);
				}
				setSubmitting(false);
			}
			return;
		}

		const textPastes = [...pendingTextPastes.current];
		const desktopAnnotations = [...pendingDesktopAnnotations.current];
		const showPreparedSend = (files: PreparedSend["files"]) => {
			if (preparedSend.current || !onPrepareSend || !draftScope || recoveringDelivery || savingQueuedEdit || contextReferences.length > 0) return;
			const id = crypto.randomUUID();
			// The box empties in the commit that draws the message, never a frame before it.
			notifyManager.batch(() => {
				const drop = onPrepareSend(id, { text: body, files, mentions: sendMentions, steer: Boolean(forceSteer) });
				if (!drop) return;
				preparedSend.current = { id, drop };
				notifyManager.schedule(() => {
					if (preparedSend.current?.id === id) setPreparingSend(true);
				});
			});
		};
		// Artifacts still being read attach first, then settle with the other files.
		// One that could not be read stops the send and keeps the draft, as a file
		// that fails to stage does; its error says which.
		if (pendingArtifactReads.current.size > 0 && (await Promise.all([...pendingArtifactReads.current])).includes(false)) return;
		if (fileAttachments.hasPendingWork()) {
			const files = [...fileAttachments.attachments, ...fileAttachments.pendingAttachments];
			showPreparedSend(files);
			await fileAttachments.toSettledPayload();
			if (preparedSend.current && fileAttachments.getAttachments().length < files.length) return;
		}
		// A replacement hook can still have staging work owned by the old surface.
		if (fileAttachments.hasPendingReads()) return;
		if (textPastes.length > 0 && (await Promise.all(textPastes)).includes(false)) return;
		if (desktopAnnotations.length > 0 && (await Promise.all(desktopAnnotations)).includes(false)) return;
		const settledAttachments = fileAttachments.getAttachments();
		const settledPaths = settledAttachments.flatMap((attachment) =>
			attachment.stagedPath ? [attachment.stagedPath] : []);
		const attachedPaths = [
			...visibleRetainedAttachments.flatMap((attachment) => attachment.path ? [attachment.path] : []),
			...settledPaths,
		];
		// Staging that just settled has filled its inline chips, so read the text the
		// user sees now. First drop chips whose image is gone (an undo can restore
		// one); typed paths are the user's text and stay.
		if (editor.current?.pruneImages(attachedPaths)) await Promise.resolve();
		flushPendingDraftPersist();
		currentText = textRef.current;
		body = proseBesideImages(currentText.trim(), attachedPaths);
		// The message carries only each chip's text; remember the chips so its bubble
		// can draw them again. A first message sent before its session exists is
		// found by its text.
		if (!recoveringDelivery) {
			const tokens = editor.current?.getTokens() ?? [];
			if (tokens.length > 0) {
				recordSentComposerTokens(boundarySessionId ? sessionTokenScope(boundarySessionId) : messageTokenScope(body), tokens);
			}
		}
		const draftCommand = /^\/(\S+)/.exec(body)?.[1]?.toLowerCase();
		const handledCommand = Boolean(draftCommand && ownCommandNames.has(draftCommand) && draftCommand !== "compact" && draftCommand !== MODEL_COMMAND);
		// Canvas comments waiting as tiles go as an artifact comment batch with
		// what was typed after it, as many as fit; the rest wait for the next
		// message. A retry already carries the ones it was first sent with.
		let sentCanvasIds: string[] = [];
		if (!recoveringDelivery && !savingQueuedEdit && !handledCommand && pendingCanvasComments.length > 0) {
			const carried = formatCanvasCommentsWithMessage(pendingCanvasComments, canvasFrames, body, LOCAL_CHAT_MESSAGE_BYTES);
			if (carried) {
				body = carried.message;
				sentCanvasIds = carried.ids;
			}
		}
		const hasAttachments = settledAttachments.length > 0 || visibleRetainedAttachments.length > 0;
		// A staged file would reach the bot only as a path in the text, which the daemon cannot refuse.
		if (hasAttachments && !recoveringDelivery && sendMentions?.some((mention) => mention.kind === "bot")) {
			setSendError({ message: "chat.draft.botMentionFiles", code: "BOT_MENTION_ATTACHMENTS" });
			return;
		}
		// Files this chat cannot take stay with their reason (attachmentError);
		// nothing new goes until they are removed. A send already under way
		// keeps its identity and its files until its outcome is known, so its
		// retry goes as it was and the chat settles it.
		if (attachmentsRefusal && settledAttachments.length > 0 && !recoveringDelivery) return;
		const canSubmitNow =
			(body.length > 0 || hasAttachments || stripReferences.length > 0 || (contextOnly && !busy) || Boolean(recoveringDelivery)) &&
			(!busy || savingQueuedEdit || recoveringDelivery?.state === "accepted") &&
			!disabled && !steerPending && !savingQueuedEditPending &&
			!composerMutation.pending &&
			(!draftMutationPending || Boolean(recoveringDelivery)) &&
			(Boolean(recoveringDelivery) ||
				getChatComposerMutation(draftScope ?? "").accepted?.result.ok !== false);
		if (!canSubmitNow) {
			// The previous message is still settling. Send this one right after it
			// rather than refusing it.
			if ((busy || draftMutationPending) && !composerMutation.pending && !disabled && !recoveringDelivery) {
				holdOwnDraft(forceSteer);
			}
			return;
		}
		// A draft left open past the lease expiry can hold a chip whose file was
		// already reclaimed (by a later stage or the startup pass). Renew right
		// before sending: a file reported gone loses its chip and nothing is sent,
		// so the send is not refused, and retried, for a file that no longer exists.
		const renewPaths = settledPaths.filter((path) => !isCloudAttachmentReference(path));
		if (onUpdateAttachmentLeases && renewPaths.length > 0 && !recoveringDelivery) {
			showPreparedSend(settledAttachments);
			const missing = await onUpdateAttachmentLeases([], renewPaths).catch(() => [] as string[]);
			if (missing.length > 0) {
				const gone = new Set(missing);
				for (const attachment of fileAttachmentsRef.current.getAttachments()) {
					if (attachment.stagedPath && gone.has(attachment.stagedPath)) fileAttachmentsRef.current.remove(attachment.id);
				}
				setSendError({ message: "chat.draft.filesUnavailable", code: "ATTACHMENTS_UNAVAILABLE" });
				return;
			}
		}
		// Held files carry their bytes, or a large one its handle on disk, to the
		// send instead of a staged path.
		const heldPayloads = holdAttachments
			? settledAttachments.flatMap((attachment) => attachment.stagedPath ? [] : attachmentPayload(attachment))
			: [];
		if (hasAttachments && settledPaths.length + heldPayloads.length !== settledAttachments.length) {
			setSendError({ message: "chat.draft.filesUnavailable", code: "ATTACHMENTS_UNAVAILABLE" });
			return;
		}
		const sendPayloads = (native: FileAttachmentPayload[]) => {
			const all = [...native, ...heldPayloads];
			return all.length > 0 ? all : undefined;
		};
		const shouldSteer = Boolean(forceSteer && !sendResetContext && !savingQueuedEdit && steerableReferences && !handledCommand &&
			!sendMentions?.some((mention) => mention.kind === "bot"));
		// The bytes are still here: leave them for the sent message's tiles, which would
		// otherwise draw empty until they read each file back from the daemon.
		// A cloud file is kept under its reference, which its message's tile looks up.
		rememberSentAttachments(settledAttachments.flatMap(({ stagedPath, mimeType, bytes, file, data }) =>
			stagedPath ? [{ path: stagedPath, mimeType, bytes, file, data }] : []));
		const message =withAttachmentReferences(body, attachedPaths) || (contextReferences.length > 0 ? `Use the attached ${contextReferences.length} ${fileReferences.length ? "annotation(s)" : "chat excerpt(s)"} as context` : "");
		// Ordinary delivery reserves its exact draft before these staged reads await.
		// Queue editors use their existing owner/revision CAS before mutation.
		const attachmentScope = queuedDraftScope ?? draftScope;
		const retainedNativeImageCount = visibleRetainedAttachments.filter((item) => item.contentType === "image").length;
		let nativeImageBytes = 0;
		const deliveryAttachments = recoveringDelivery?.draft?.attachments.map<FileAttachment>((attachment) =>
			settledAttachments.find((staged) => staged.id === attachment.id) ?? {
				...attachment, stagedPath: attachment.path,
			});
		const nativeImageAttachments = (deliveryAttachments ?? settledAttachments).filter((attachment) => {
			// Retained image sizes are server-owned and unknown here. Keep new images
			// as workspace files so an edit cannot exceed the native 25 MiB budget.
			if (!sendNativeImages || retainedNativeImageCount > 0 || !isSupportedImageAttachment(attachment.mimeType) ||
				attachment.bytes > MAX_NATIVE_IMAGE_BYTES ||
				nativeImageBytes + attachment.bytes > MAX_NATIVE_IMAGES_BYTES) return false;
			nativeImageBytes += attachment.bytes;
			return true;
		});
		let nativePayloads = nativeImageAttachments.flatMap(({ mimeType, data }) =>
			data ? [{ mimeType, data }] : []);
		const needsRestoreNativePayloads =
			Boolean(attachmentScope && sendNativeImages && recoveringDelivery?.kind !== "steer" && recoveringDelivery?.state !== "accepted") &&
			nativeImageAttachments.some((attachment) => !attachment.data);
		const restoreNativePayloads = async (): Promise<boolean> => {
			if (!attachmentScope || !needsRestoreNativePayloads) return true;
			const restored: FileAttachmentPayload[] = [];
			try {
				for (const attachment of nativeImageAttachments) {
					if (attachment.data) {
						restored.push({ mimeType: attachment.mimeType, data: attachment.data });
						continue;
					}
					if (!attachment.stagedPath) throw new Error("Missing staged attachment");
					const assetOrigin = remoteHost ? assetBaseUrl : assetBaseUrl ?? getApiBaseUrl();
					const previewSessionId = assetSessionId ?? attachmentScope.sessionId;
					if (assetOrigin === undefined) throw new Error("Remote host disconnected");
					if (!previewSessionId) throw new Error("Missing staged attachment");
					const response = await fetch(attachmentURL(assetOrigin, previewSessionId, attachment.stagedPath));
					if (!response.ok) throw new Error("Could not read staged attachment");
					const blob = await response.blob();
					const data = await new Promise<string>((resolve, reject) => {
						const reader = new FileReader();
						reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
						reader.onerror = () => reject(new Error("Could not read staged attachment"));
						reader.readAsDataURL(blob);
					});
					restored.push({ mimeType: attachment.mimeType, data });
				}
				nativePayloads = restored;
				return true;
			} catch {
				setSendError({ message: "chat.draft.readAttachmentFailed", code: "ATTACHMENT_UNREADABLE" });
				return false;
			}
		};
		if ((!draftScope || savingQueuedEdit) && needsRestoreNativePayloads && !await restoreNativePayloads()) return;

		if (savingQueuedEdit && nativePayloads.length + retainedNativeImageCount > MAX_ATTACHMENTS) {
			setSendError({ message: `You can attach up to ${MAX_ATTACHMENTS} images.`, code: "TOO_MANY_ATTACHMENTS" });
			return;
		}
		if (!draftScope || savingQueuedEdit) {
			setSubmitting(true);
			holdCanvasComments(sentCanvasIds, true);
			// A plain-text send has a local timeline echo — clear the editor immediately
			// so the user sees one acknowledgement rather than their draft stranded until
			// the daemon round-trip completes. Attachments retain the retry path.
			const clearForLocalEcho = !shouldSteer && !savingQueuedEdit && nativePayloads.length === 0;
			try {
				if (clearForLocalEcho) clearEditorView();
				if (shouldSteer && onSteer) {
					const outcome = sendMentions
						? await onSteer(message, nativePayloads.length > 0 ? nativePayloads : undefined, undefined, undefined, sendMentions)
						: nativePayloads.length > 0
						? await onSteer(message, nativePayloads)
						: await onSteer(message);
					if (outcome?.status === "not-accepted") {
						holdCanvasComments(sentCanvasIds, false);
						setSteerOutcomeNotice(outcome.reason);
						return;
					}
				} else if (savingQueuedEdit) {
					const retained = visibleRetainedAttachments.flatMap((item) => item.contentIndex === undefined ? [] : [item.contentIndex]);
					// A queued message keeps the people its chips name.
					if (sendMentions) await onSend(message, nativePayloads.length ? nativePayloads : undefined, undefined, retained, undefined, undefined, undefined, sendMentions);
					else await onSend(message, nativePayloads.length ? nativePayloads : undefined, undefined, retained);
					// The parent leaves this editor only after proving durable cleanup.
					return;
				} else if (nativePayloads.length > 0 || heldPayloads.length > 0) {
					if (sendMentions) await onSend(message, sendPayloads(nativePayloads), undefined, undefined, undefined, undefined, undefined, sendMentions);
					else await onSend(message, sendPayloads(nativePayloads));
				} else if (sendMentions) {
					await onSend(message, undefined, undefined, undefined, undefined, undefined, undefined, sendMentions);
				} else {
					await onSend(message);
				}
				submitAccepted.current = true;
				confirmCanvasComments(sentCanvasIds);
				if (!clearForLocalEcho) clearEditorView();
				fileAttachments.clear();
			} catch (error) {
				holdCanvasComments(sentCanvasIds, false);
				if (clearForLocalEcho && !textRef.current) {
					textRef.current = currentText;
					hasTextRef.current = currentText.trim().length > 0;
					setHasText(hasTextRef.current);
					editor.current?.setText(currentText, undefined, sendMentions ?? []);
				}
				setSendError({
					message: savingQueuedEdit
						? apiErrorMessage(error, "chat.draft.queueSaveFailed")
						: staged
						? "chat.draft.sendAttachmentsFailed"
						: "chat.draft.sendFailed",
					code: savingQueuedEdit ? "QUEUE_SAVE_FAILED" : "SEND_FAILED",
				});
			} finally {
				setSubmitting(false);
			}
			return;
		}

  if ((recoveringDelivery?.fileReferences?.length || fileReferences.length) && (fileReferenceDelivery ?? (fileReferencesEnabled ? "structured" : "unsupported")) === "unsupported") {
   setSendError({ message: "chat.draft.fileReferencesUnsupported", code: "FILE_REFERENCES_UNSUPPORTED" });
   return;
  }
		const sizeError = !recoveringDelivery && excerptSizeError(chatReferences);
		if (sizeError) {
			setSendError({ message: sizeError, code: "EXCERPT_TOO_LONG" });
			return;
		}
		const requestText = recoveringDelivery
			? recoveringDelivery.requestText
			: message;
		const capturedFiles = recoveringDelivery?.fileReferences ?? fileReferences.map(ref => ({ ...ref, referenceFormat: "numbered-v1" as const }));
		let capturedReferences = recoveringDelivery?.excerpts ?? chatReferences.map(upgradeExcerpt);
		if (!recoveringDelivery && (capturedReferences.length || capturedFiles.length)) {
			try {
				capturedReferences = fitExcerptContext(capturedReferences, requestText, messageByteLimit, capturedFiles);
			} catch (error) {
				setSendError({ message: apiErrorMessage(error), code: "MESSAGE_TOO_LONG" });
				return;
			}
			if (draftScope && JSON.stringify(capturedReferences) !== JSON.stringify(chatReferences)) {
				const saved = writeChatExcerptReferences(draftScope, capturedReferences);
				if (!saved.ok) {
					setTextDraftPersistenceError("chat.draft.saveFailed");
					return;
				}
			}
		}
		const prepared = prepareChatComposerDelivery(draftScope, {
			resetContext: sendResetContext,
			kind: recoveringDelivery?.kind ?? (shouldSteer ? "steer" : "send"),
			optimistic: !shouldSteer || Boolean(steerOutcomes),
			nativeImages: sendNativeImages,
			composerText: currentText,
			attachments: settledAttachments.flatMap((attachment) =>
				attachment.stagedPath
					? [{
							id: attachment.id,
							path: attachment.stagedPath,
							name: attachment.name,
							mimeType: attachment.mimeType,
							bytes: attachment.bytes,
						}]
					: [],
			),
			excerpts: capturedReferences,
			fileReferences: capturedFiles,
			mentions: sendMentions,
			canvasCommentIds: sentCanvasIds,
			requestText,
			clientMessageId: recoveringDelivery?.clientMessageId ?? preparedSend.current?.id ?? crypto.randomUUID(),
		});
		if (!prepared.ok) {
			setTextDraftPersistenceError(
				"chat.draft.prepareFailed",
			);
			return;
		}
		const delivery = prepared.mutation;
		const dropPreview = preparedSend.current?.drop;
		preparedSend.current = undefined;
		setPreparingSend(false);
		setResetContext(Boolean(prepared.draft.composer.resetContext));
		const send: typeof onSend = delivery.resetContext
			? (...args) => onSend(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7], true)
			: onSend;
		// The saved delivery carries its comments' text and ids: a retry, even
		// from a remounted composer, sends them with it and marks them sent.
		const carriedCanvasIds = delivery.canvasCommentIds ?? [];
		holdCanvasComments(carriedCanvasIds, true);
		const settleCanvasComments = (accepted: boolean) => {
			if (accepted) confirmCanvasComments(carriedCanvasIds);
			else holdCanvasComments(carriedCanvasIds, false);
		};
		if (!prepared.recovered && delivery.draft) clearEditorView();
		synchronouslyClearedDeliveryRevision.current = undefined;
		setDeliveryUncertain(false);
		if (!prepared.recovered) {
			composerRevision.current = prepared.draft.composer.revision;
			unsavedText.current = undefined;
			deferredPersistenceError.current = undefined;
			clearFailedInactiveDraftWrite(draftScopeKey);
		}
		setDurableDelivery(delivery);
		setTextDraftPersistenceError(null);
		setDeliveryRecoveryNotice(
			delivery.state === "accepted"
				? "chat.draft.acceptedMessage"
				: null,
		);
		if (delivery.state === "accepted") {
			settleCanvasComments(true);
			acceptAndClearDurableDelivery(delivery);
			submitAccepted.current = true;
			return;
		}

		if (!mutationToken) return;
		let mutationFinished = false;
		setSubmitting(true);
		try {
			if ((needsRestoreNativePayloads && !await restoreNativePayloads()) || !isChatComposerMutationCurrent(draftScope, mutationToken)) {
				dropPreview?.();
				return;
			}
			if (delivery.kind === "steer") {
				if (!onSteer) throw new Error("Steering is unavailable");
				const steerAttachments = prepared.recovered || nativePayloads.length === 0 ? undefined : nativePayloads;
				// The chips go as tokens, each person or team once.
				const sentMentions = delivery.mentions?.length ? uniqueMentions(delivery.mentions) : undefined;
				const outcome = delivery.excerpts?.length
					? await onSteer(delivery.requestText, steerAttachments, delivery.clientMessageId, prepared.recovered, sentMentions, delivery.excerpts)
					: sentMentions
					? await onSteer(delivery.requestText, steerAttachments, delivery.clientMessageId, prepared.recovered, sentMentions)
					: await onSteer(delivery.requestText, steerAttachments, delivery.clientMessageId, prepared.recovered);
				if (outcome?.status === "accepted" && outcome.pending) {
					if (!holdSteeringChatComposerDelivery(draftScope, delivery.clientMessageId).ok) {
						setDeliveryUncertain(true);
						setTextDraftPersistenceError("chat.draft.saveFailed");
						return;
					}
					acceptAndClearDurableDelivery(delivery, mutationToken);
					mutationFinished = true;
					submitAccepted.current = true;
					return;
				}
				if (outcome?.status === "not-accepted") {
					dropPreview?.();
					settleCanvasComments(false);
					if (delivery.draft) {
						if (!takeBackSteer(delivery.clientMessageId, outcome.reason)) setDeliveryUncertain(true);
						return;
					}
					const cleared = clearRejectedChatComposerDelivery(
						draftScope,
						delivery.clientMessageId,
						delivery.revision,
					);
					setResetContext(Boolean(cleared.draft.composer.resetContext));
					setDurableDelivery(cleared.draft.composer.delivery);
					composerRevision.current = cleared.draft.composer.revision;
					if (cleared.ok) {
						setTextDraftPersistenceError(null);
						setDeliveryRecoveryNotice(null);
						setSteerOutcomeNotice(outcome.reason);
					} else {
						setTextDraftPersistenceError(
							"chat.draft.clearRefusedSteerFailed",
						);
					}
					return;
				}
			} else {
				const deliveryAttachments = sendPayloads(sendNativeImages ? nativePayloads : []);
				const sentMentions = delivery.mentions?.length ? uniqueMentions(delivery.mentions) : undefined;
    if (delivery.fileReferences?.length) {
     if (fileReferenceDelivery === "text") {
      // The text carries the captures for the agent; they are passed too, so the
      // surface can show the message as typed with its captures beside it.
      await send(formatCapturedFileReferences(delivery.requestText, delivery.fileReferences, delivery.fileReferenceFormat === "quoted-v1"), deliveryAttachments, delivery.clientMessageId, undefined, delivery.excerpts, delivery.fileReferences, delivery.requestText, sentMentions);
     } else {
      await send(delivery.requestText, deliveryAttachments, delivery.clientMessageId, undefined, delivery.excerpts, delivery.fileReferences, undefined, sentMentions);
     }
    } else if (sentMentions) {
     await send(delivery.requestText, deliveryAttachments, delivery.clientMessageId, undefined, delivery.excerpts?.length ? delivery.excerpts : undefined, undefined, undefined, sentMentions);
    } else if (delivery.excerpts?.length) {
     await send(delivery.requestText, deliveryAttachments, delivery.clientMessageId, undefined, delivery.excerpts);
    } else {
     await send(delivery.requestText, deliveryAttachments, delivery.clientMessageId);
    }
			}
			acceptAndClearDurableDelivery(delivery, mutationToken);
			settleCanvasComments(true);
			mutationFinished = true;
			submitAccepted.current = true;
		} catch (error) {
			flushPendingDraftPersist();
			flushPendingDraftsForScope(draftScopeKey);
			// Refusal of a retry says nothing about a previous attempt whose response
			// was lost. Only an initial, definitively unaccepted send can be edited.
			const refused = delivery.kind === "send" && !prepared.recovered &&
				DEFINITIVE_SEND_REJECTIONS.has(apiErrorCode(error) ?? "");
			// An unanswered send moves to the unsent strip instead of back into the box,
			// by the same rule the park uses; anything it would refuse (excerpts, file
			// references, a taken slot) keeps the restore and notice below.
			// An open undo window still holds the slot for the discarded message.
			const parks = parkUnsentSends && !refused && !discardedUnsentRef.current && fitsUnsentSlot(delivery, draftScope);
			if ((delivery.kind === "send" || delivery.draft) && !parks && !textRef.current) {
				textRef.current = delivery.draft?.text ?? currentText;
				hasTextRef.current = textRef.current.trim().length > 0;
				setHasText(hasTextRef.current);
				editor.current?.setText(textRef.current, undefined, delivery.mentions ?? []);
				// The chips go back beside the text too, so a remount still draws them.
				if (draftScopeKey) writeDraftMentions(draftScopeKey, delivery.mentions ?? []);
			}
			if (refused) {
				settleCanvasComments(false);
				const cleared = unsavedText.current
					? { ok: false, draft: readChatSessionDraft(draftScope) }
					: clearRejectedChatComposerDelivery(draftScope, delivery.clientMessageId, delivery.revision);
				setResetContext(Boolean(cleared.draft.composer.resetContext));
				setDurableDelivery(cleared.draft.composer.delivery);
				if (cleared.ok && !cleared.draft.composer.delivery) {
					composerRevision.current = cleared.draft.composer.revision;
					textRef.current = cleared.draft.composer.text;
					hasTextRef.current = textRef.current.trim().length > 0;
					setHasText(hasTextRef.current);
					editor.current?.setText(textRef.current, undefined, delivery.mentions ?? []);
					if (draftScopeKey) writeDraftMentions(draftScopeKey, delivery.mentions ?? []);
				}
				setDeliveryUncertain(false);
				setDeliveryRecoveryNotice(null);
				setTextDraftPersistenceError(cleared.ok ? null : "chat.draft.saveFailed");
				// A failed agent switch is reported in its own strip above the box.
				const code = apiErrorCode(error);
				setSendError(code === AGENT_SWITCH_FAILED ? null : {
					message: code === "CHAT_OPEN_ELSEWHERE" ? "chat.draft.openElsewhere" : apiErrorMessage(error),
					code: sendRejectionCode(code),
				});
				return;
			}
			console.warn("[chat] send got no answer", { sessionId: draftScope.sessionId, code: apiErrorCode(error) ?? (error instanceof Error ? error.name : "unknown"), retry: prepared.recovered });
			if (parks) {
				if (prepared.recovered) setSendError({ message: "chat.draft.unsentRetryFailed", code: "UNSENT_RETRY_FAILED" });
				return;
			}
			setDeliveryUncertain(true);
			setDeliveryRecoveryNotice(
				delivery.kind === "steer"
					? "chat.draft.steerUncertain"
					: "chat.draft.sendUncertain",
			);
		} finally {
			if (!mutationFinished) cancelChatComposerMutation(draftScope, mutationToken);
			setSubmitting(false);
		}
	}

	submitRef.current = () => submit();
	const submitLatest = useRef(submit);
	submitLatest.current = submit;
	const heldSubmitReady = Boolean(
		heldSubmit &&
			!sendBlockedReason &&
			!submitting &&
			!busy &&
			!disabled &&
			!steerPending &&
			!savingQueuedEdit &&
			!savingQueuedEditPending &&
			!draftMutationPending &&
			!acceptedClearFailed &&
			!composerMutation.pending &&
			!composerMutation.accepted &&
			!fileAttachments.preparing,
	);
	useEffect(() => {
		if (!heldSubmit || !heldSubmitReady || submitInFlight.current) return;
		setHeldSubmit(null);
		editor.current?.flushPendingSnapshot();
		// Only the message the user entered; an edit made since waits for its own Enter.
		if (textRef.current !== heldSubmit.text) return;
		// A send that got no answer since this was held is parked in the unsent strip,
		// whichever surface made it. Sending now would put this message ahead of it.
		const parked = parkedUnsentId();
		if (parked && parked !== heldSubmit.unsentId) return;
		void submitLatest.current(undefined, heldSubmit.steer && canSteerDraft);
	}, [canSteerDraft, heldSubmit, heldSubmitReady, setHeldSubmit]);

	function onEditorEnter(
		snapshot: ComposerEditorSnapshot,
		event: globalThis.KeyboardEvent,
	): boolean {
		textRef.current = snapshot.text;
		return handleEnterKey(event, snapshot);
	}

	const handleEnterKey = useCallback(
		(event: globalThis.KeyboardEvent, snapshot?: ComposerEditorSnapshot): boolean => {
			const liveSnapshot = snapshot ?? editor.current?.getSnapshot();
			if (liveSnapshot) textRef.current = liveSnapshot.text;
			const liveTrigger = liveSnapshot?.trigger;
			const liveSuggestions = suggestionsFor(liveTrigger);
			if (liveSuggestions.length > 0) {
				if (textRef.current.trim() === "/compact" && onCompact) {
					void submit();
					return true;
				}
				triggerRef.current = liveTrigger;
				const chosen = liveSuggestions[Math.min(highlightedRef.current, liveSuggestions.length - 1)];
				if (chosen) pick(chosen.value);
				return true;
			}

			// Notes in the chip and a plain Enter: they are sent, as with an empty box and no queue.
			const sendsContext = contextOnly && !event.metaKey && !event.ctrlKey;
			if (enterSends && canSteerNext && !sendsContext && !textRef.current.trim() && !fileAttachments.hasPendingReads()) {
				if ((event.metaKey || event.ctrlKey) && !event.repeat) {
					setSteerNextRequest((request) => request + 1);
				}
				return true;
			}
			const wantsSteer = canSteerDraft && (!sendsDirectly && enterSends && (event.metaKey || event.ctrlKey) ? !defaultSteers : defaultSteers);
			void submit(undefined, wantsSteer, "keyboard");
			return true;
		},
		[canSteerDraft, canSteerNext, contextOnly, defaultSteers, enterSends, sendsDirectly, fileAttachments, messageByteLimit, onCompact, pick, suggestionsFor],
	);

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		plainPasteShortcut.current = isPlainPasteShortcut(event);
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		// Typing takes over from dictation, so the next transcript update cannot overwrite it.
		const typing = !event.metaKey && !event.ctrlKey && (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete");
		if (dictating && typing) {
			dictation.detach();
		}
		// A notice about files that were not attached names files that are already
		// gone; typing on moves past it. A paste (Cmd/Ctrl+V) is not typing, so the
		// notice a paste raises stays.
		if (typing && fileAttachments.error) fileAttachments.dismissError();
		if (typing && artifactReadError) setArtifactReadError(null);
		if (!MENU_NAV_KEYS.has(event.key)) return;
		// Enter is handled in Lexical before a newline is inserted; this handler is
		// only for menu navigation and escape while a completion menu is open.
		const liveSnapshot = editor.current?.getSnapshot();
		if (liveSnapshot) textRef.current = liveSnapshot.text;
		const liveTrigger = liveSnapshot?.trigger;
		const liveSuggestions = suggestionsFor(liveTrigger);
		if (liveSuggestions.length > 0) {
			// In the tree (a bare `/` or `@`): → opens the highlighted group or folder,
			// ← goes back a level instead of moving the caret. Backspace stays an edit:
			// Lexical has deleted by the time this handler runs.
			const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
			if (liveTrigger && liveTrigger.query === "" && plainKey) {
				const row = liveSuggestions[Math.min(highlightedRef.current, liveSuggestions.length - 1)];
				if (event.key === "ArrowRight" && row?.opens && !row.back) {
					event.preventDefault();
					goToLevel(liveTrigger, row.opens);
					return;
				}
				const level = levelFor(liveTrigger);
				if (event.key === "ArrowLeft" && level.length > 0) {
					event.preventDefault();
					goToLevel(liveTrigger, liveSuggestions[0]?.back ?? ROOT_LEVEL, level);
					return;
				}
			}
			if (plainKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
				event.preventDefault();
				const next = moveHighlight(
					Math.min(highlightedRef.current, liveSuggestions.length - 1),
					event.key === "ArrowDown" ? 1 : -1,
					liveSuggestions.length,
				);
				highlightedRef.current = next;
				setHighlighted(next);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				dismissTrigger(liveTrigger?.key ?? null);
				return;
			}
		}
		// The skills note closes the same way a menu does.
		if (event.key === "Escape" && liveTrigger && (((skillsLoading || skillsFailed) && liveTrigger.kind === "skill") || (filePathsLoading && liveTrigger.kind === "file" && !/\s/.test(liveTrigger.query))) && liveTrigger.key !== dismissedKeyRef.current) {
			event.preventDefault();
			event.stopPropagation();
			dismissTrigger(liveTrigger.key);
			return;
		}

		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && recallSentMessage(event.key === "ArrowUp", event)) {
			event.preventDefault();
			return;
		}

		if (event.key === "Escape" && editingQueuedTurnId && onCancelQueuedEdit && !queuedEditRecovery && !submitInFlight.current) {
			event.preventDefault();
			onCancelQueuedEdit();
		}
	}

	/**
	 * Up walks back through sent messages and Down forward, ending on the draft the
	 * user had. Up starts a walk only with the caret at the very start of the text
	 * (always true when it is empty), so the arrows still move the caret inside a
	 * multiline draft. Every step leaves the caret at the start, where either key
	 * continues; Down also continues from the end, after reading down a long message.
	 */
	function recallSentMessage(older: boolean, event: KeyboardEvent<HTMLDivElement>): boolean {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isComposing) return false;
		// A queued edit, a delivery still settling, or a disabled controller owns the text.
		if (editingQueuedTurnId || queuedEditRecovery || disabled || typingLocked || submitInFlight.current || draftMutationPending) {
			return false;
		}
		// A pasted image holds its place in the draft until staging fills it in.
		if (fileAttachments.preparing || fileAttachments.hasPendingReads()) return false;
		const caret = editor.current?.caretBoundary();
		const browsing = historyBrowse.current;
		if (!caret || !(caret.atStart || (browsing && !older && caret.atEnd))) return false;
		const browse = browsing ?? (older && sentMessages?.length
			? { entries: [...sentMessages].reverse(), index: -1, draft: textRef.current, draftMentions: editor.current?.getSnapshot().mentionChips ?? [], shown: textRef.current }
			: null);
		if (!browse) return false;
		const index = browse.index + (older ? 1 : -1);
		if (index >= browse.entries.length) return false;
		editor.current?.setText(index < 0 ? browse.draft : browse.entries[index]!, "start", index < 0 ? browse.draftMentions : []);
		const snapshot = editor.current?.getSnapshot();
		historyBrowse.current = index < 0 || !snapshot ? null : { ...browse, index, shown: snapshot.text };
		// Stepping back to the saved draft is not erasing anything.
		draftWorthDiscarding.current = false;
		if (snapshot) onEditorChange(snapshot);
		return true;
	}

	/** The image left the draft, which is held aside while a recalled message shows. */
	function removeImageFromSavedDraft(path: string) {
		const browse = historyBrowse.current;
		if (!browse) return;
		const draft = removeInlineImagePath(browse.draft, path);
		if (draft === browse.draft) return;
		historyBrowse.current = { ...browse, draft };
		persistComposerText(draft);
	}

	function dropStripFiles(entries: Pick<(typeof stripAttachments)[number], "file" | "path">[]) {
		const ids = new Set(entries.map(({ file }) => file.id));
		const retainedIds = new Set(visibleRetainedAttachments.flatMap((attachment) => ids.has(attachment.id) ? [attachment.id] : []));
		if (retainedIds.size > 0) {
			const next = retainedAttachments.filter((attachment) => !retainedIds.has(attachment.id));
			setRetainedAttachments(next);
			onQueuedRetainedAttachmentsChange?.(next);
		}
		const removed: (string | undefined)[] = [];
		for (const { file, path } of entries) {
			if (!retainedIds.has(file.id)) {
				fileAttachments.remove(file.id);
				removed.push(path);
			}
			artifactAttachmentRows.delete(file.id);
		}
		if (removed.length === 0) return;
		const savedScope = draftScope ?? queuedDraftScope;
		const saved = savedScope ? loadChatSessionDraft(savedScope) : undefined;
		if (saved && !saved.ok) return;
		const stillSaved = saved ? draftStagedPaths(saved.draft, { composer: true }) : new Set<string>();
		releaseStagedPaths(removed.filter((path) => !path || !stillSaved.has(path)));
	}

	const dropImagesWithoutChips = useLatestCallback((paths: string[]) => {
		if (disabled || composerMutation.pending || acceptedMutationWaiting || durableDelivery || historyBrowse.current || queuedEditRecovery) return;
		if (!sendAwaitsDictation.current && (submitInFlight.current || submitting)) return;
		const retained = sendAwaitsDictation.current ? [] : visibleRetainedAttachments;
		const gone = [...retained, ...fileAttachments.getAttachments()].flatMap((file) => {
			const path = "stagedPath" in file ? file.stagedPath : "path" in file ? file.path : undefined;
			return path !== undefined && paths.includes(path) ? [{ file, path }] : [];
		});
		if (gone.length > 0) dropStripFiles(gone);
	});

	// Images get an inline chip only beside prose that can refer to them.
	// Image-only drafts already show every image in the attachment strip.
	function attachFiles(files: File[], ids?: ReadonlyMap<File, string>) {
		setArtifactReadError(null);
		// The editor reports its text a frame late: an image pasted right after typing still has prose beside it.
		editor.current?.flushPendingSnapshot();
		// Reserve the spot now: staging can take a while, and the user keeps typing.
		const reservation = proseBesideImages(textRef.current.trim(), composerImages.map((image) => image.path)) &&
			files.some((file) => file.type.startsWith("image/"))
			? editor.current?.reserveImages()
			: undefined;
		return fileAttachments.addFiles(files, ids).then((added) => {
			if (reservation) {
				editor.current?.fillImages(reservation, added.flatMap((attachment) =>
					attachment.stagedPath && isInlineImagePath(attachment.stagedPath) ? [attachment.stagedPath] : []));
				flushPendingDraftPersist();
			}
			return added;
		});
	}

	function acceptsFiles(): boolean {
		return canAttach && !attachBlocked && (takesNextFiles || !submitInFlight.current);
	}

	/**
	 * Reads picked artifacts and attaches them as files; one that can't be read
	 * says why and the rest still attach. A send waits for the reads
	 * (pendingArtifactReads). A read that finishes after its draft changed (the
	 * composer moved to another session, or a queued edit opened or closed) is
	 * dropped, so it never lands in, or overwrites, another draft's files.
	 */
	function attachArtifacts(rows: ArtifactRow[], read: ArtifactFileReader): Promise<boolean> | undefined {
		if (rows.length === 0) return undefined;
		if (disabled || !acceptsFiles()) return Promise.resolve(false);
		uiUsage.attachmentAdded("picker");
		setArtifactReadError(null);
		setArtifactReads((count) => count + rows.length);
		setReadingArtifacts((current) => [...current, ...rows]);
		const owner = artifactOwnerKey.current;
		const landed = Promise.allSettled(rows.map((row) => read(row))).then(async (results) => {
			// Settled whatever happens next, so an artifact's tile never stays "Attaching".
			setArtifactReads((count) => Math.max(0, count - rows.length));
			setReadingArtifacts((current) => current.filter((row) => !rows.includes(row)));
			if (artifactOwnerKey.current !== owner) return true;
			const ids = new Map<File, string>();
			const files = results.flatMap((result, index) => {
				if (result.status !== "fulfilled") return [];
				const id = crypto.randomUUID();
				ids.set(result.value, id);
				artifactAttachmentRows.set(id, rows[index]!);
				return [result.value];
			});
			const failed = results.findIndex((result) => result.status === "rejected");
			const error = failed >= 0
				? t("artifactPicker.readFailed", {
					name: rows[failed]?.name ?? "",
					error: (() => { const reason = (results[failed] as PromiseRejectedResult).reason; return reason instanceof Error ? reason.message : String(reason); })(),
				})
				: undefined;
			if (!composerMounted.current) {
				// Hidden by Activity, not gone: its files and error wait for it to show
				// again. A send waiting on them stops and keeps the draft, so they never
				// land in the message after it.
				if (files.length > 0 || error) deferredArtifactFiles.current.push({ owner, files, ids, ...(error ? { error } : {}) });
				return false;
			}
			// The composer's current attach, not this render's: its hook may have been replaced meanwhile.
			const attaching = files.length > 0 ? attachFilesRef.current(files, ids) : undefined;
			// After the attach, which clears earlier errors, so this batch's own failure stays shown.
			if (error) setArtifactReadError(error);
			await attaching;
			return failed < 0;
		});
		pendingArtifactReads.current.add(landed);
		void landed.finally(() => pendingArtifactReads.current.delete(landed));
		return landed;
	}

	function onPaste(event: ClipboardEvent<HTMLDivElement>) {
		const asText = plainPasteShortcut.current;
		plainPasteShortcut.current = false;
		const clipboard = event.clipboardData;
		const notePaste = () => { if (typeof clipboard?.getData === "function") onDraftPaste?.(clipboard.getData("text/plain")); };
		if (!acceptsFiles()) return notePaste();
		const files = clipboardFiles(clipboard);
		const text = typeof clipboard?.getData === "function" ? clipboard.getData("text/plain") : "";
		const taken = [...visibleRetainedAttachments, ...fileAttachments.attachments, ...pendingAttachments, ...files].map((file) => file.name);
		const textAsFile = !asText && !typesSecret(textRef.current) && !holdAttachments && !historyBrowse.current && !heldSubmitRef.current && !heldDuringSubmit.current && text.length >= PASTED_TEXT_ATTACHMENT_CHARS && taken.length < MAX_ATTACHMENTS;
		if (textAsFile) files.push(new globalThis.File([text], pastedTextFileName(text, taken), { type: "text/plain" }));
		else notePaste();
		if (files.length === 0) return;
		// A copy carrying both an image and text still pastes its text, unless that
		// text becomes a file.
		if (text === "" || textAsFile) event.preventDefault();
		uiUsage.attachmentAdded("paste");
		if (!textAsFile) {
			void attachFiles(files);
			return;
		}
		const pasted = files[files.length - 1]!;
		const pastedId = crypto.randomUUID();
		const scope = restoredSessionId.current;
		const upload = { cancelled: false };
		textPasteUploads.current.set(pastedId, upload);
		const landed = attachFiles(files, new Map([[pasted, pastedId]])).then((added) => {
			textPasteUploads.current.delete(pastedId);
			if (upload.cancelled || added.some((attachment) => attachment.name === pasted.name)) return true;
			if (restoredSessionId.current === scope) editor.current?.appendText(text);
			return false;
		});
		pendingTextPastes.current.add(landed);
		void landed.then(() => pendingTextPastes.current.delete(landed));
	}

	const stableEditorEnter = useLatestCallback(onEditorEnter);
	const stableEditorKeyDown = useLatestCallback(onKeyDown);
	const stableEditorPaste = useLatestCallback(onPaste);

	function acceptDroppedFiles(files: File[]): boolean {
		if (!acceptsFiles() || files.length === 0) return false;
		uiUsage.attachmentAdded("drop");
		void attachFiles(files);
		return true;
	}

	function onDrop(event: DragEvent<HTMLFormElement>) {
		setDragging(false);
		// No stopPropagation: the shell's window listener must still see the drop
		// to reset its drag tracking. preventDefault tells it the drop is taken.
		if (acceptDroppedFiles(Array.from(event.dataTransfer?.files ?? []))) event.preventDefault();
		else if (typeof event.dataTransfer?.getData === "function") onDraftPaste?.(event.dataTransfer.getData("text/plain"));
	}

	/**
	 * A session, pull request or artifact dragged onto this chat (see
	 * reference-drag) goes in as the `@` menu puts it: a session or pull
	 * request as its chip, an artifact as an attached file. A chat does not
	 * mention its own session.
	 */
	function acceptsReference(reference: DraggedReference): boolean {
		// An approval in the composer's place has no draft to put it in.
		if (editorDisabled || approval) return false;
		if (reference.kind === "artifact") return Boolean(artifactPicker) && acceptsFiles();
		if (reference.kind === "session") {
			if (reference.local && chatRunsElsewhere) return thisMachineId() !== undefined;
			const target = parseSessionLink(reference.href);
			if (!artifactSessionId || target?.sessionId !== artifactSessionId) return true;
			if (!target.hostId) return false;
			const chatPlace = sessionMentions?.cloud ? CLOUD_LINK_HOST : sessionMentions?.hostId ?? thisMachineId();
			return chatPlace !== undefined && target.hostId !== chatPlace;
		}
		if (reference.kind === "bot") return droppedBot(reference) !== undefined;
		return true;
	}

	// Only a bot the `@` menu offers here, so a bot's own row is not dropped into its chat.
	function droppedBot(reference: Extract<DraggedReference, { kind: "bot" }>): ComposerBot | undefined {
		return offeredBots?.find((bot) => bot.id === reference.projectId && bot.hostId === reference.hostId);
	}

	function addReference(reference: DraggedReference): void {
		if (!acceptsReference(reference)) return;
		if (reference.kind === "artifact") {
			// A send waits on the drop from now, not only once its reader has loaded and
			// started the read: it settles as that read does, or false if it never starts.
			let hand!: (landed: Promise<boolean>) => void;
			const queued = new Promise<boolean>((resolve) => {
				hand = resolve;
			});
			queuedArtifactDrops.current.set(reference.row, hand);
			pendingArtifactReads.current.add(queued);
			void queued.finally(() => pendingArtifactReads.current.delete(queued));
			setDroppedArtifacts((rows) => [...rows, reference.row]);
			return;
		}
		if (reference.kind === "bot") {
			const bot = droppedBot(reference);
			if (bot) editor.current?.insertChip({ kind: "bot", ...bot });
		} else {
			editor.current?.insertChip(reference.kind === "session" ? withMachine(withListedSession(reference)) : reference);
		}
		editor.current?.focus();
	}

	// Read only once a drag needs it: a chat that runs elsewhere asks this computer for nothing on its own.
	function thisMachineId(): string | undefined {
		const state = queryClient.getQueryState(machineIdQueryOptions.queryKey);
		// A drag asks on every move, so a failed read waits a second before the next.
		if (!state?.data && state?.fetchStatus !== "fetching" && Date.now() - (state?.errorUpdatedAt ?? 0) > 1_000) void queryClient.prefetchQuery(machineIdQueryOptions);
		return state?.data;
	}

	// In a chat that runs elsewhere, a session of this computer names it, as the `@` menu does.
	function withMachine(reference: Extract<DraggedReference, { kind: "session" }>): Extract<DraggedReference, { kind: "session" }> {
		const target = reference.local && chatRunsElsewhere ? parseSessionLink(reference.href) : undefined;
		return target ? { ...reference, href: sessionLink(target.projectId, target.sessionId, thisMachineId()) } : reference;
	}

	// A session link dragged out of a message knows its words, not its agent:
	// this computer's session list has both.
	function withListedSession(reference: Extract<DraggedReference, { kind: "session" }>): Extract<DraggedReference, { kind: "session" }> {
		if (reference.provider && reference.title && reference.title !== reference.href) return reference;
		const target = parseSessionLink(reference.href);
		const listed = target && !target.hostId
			? queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.find((workspace) => workspace.id === target.projectId)?.sessions.find((session) => session.id === target.sessionId)
			: undefined;
		if (!listed) return reference;
		const title = !reference.title || reference.title === reference.href ? listed.title?.trim() || reference.title : reference.title;
		return { ...reference, title, provider: reference.provider || listed.provider || "" };
	}

	// Files dropped anywhere in the window, outside any drop zone of their own,
	// land here when this is the nearest composer (see composer-drop-targets).
	const dropHandlersRef = useRef({ takesFiles: canAttach, accepts: acceptsFiles, attach: acceptDroppedFiles, acceptsReference, addReference });
	dropHandlersRef.current = { takesFiles: canAttach, accepts: acceptsFiles, attach: acceptDroppedFiles, acceptsReference, addReference };
	const dropTarget = useMemo<ComposerDropTarget>(() => ({
		element: () => formRef.current,
		takesFiles: () => dropHandlersRef.current.takesFiles,
		accepts: () => dropHandlersRef.current.accepts(),
		attach: (files) => dropHandlersRef.current.attach(files),
		setDragging,
		acceptsReference: (reference) => dropHandlersRef.current.acceptsReference(reference),
		addReference: (reference) => dropHandlersRef.current.addReference(reference),
		previewReference: (reference) => setPreviewedArtifact(reference?.kind === "artifact" ? reference.row : undefined),
	}), []);
	useEffect(() => registerComposerDropTarget(dropTarget), [dropTarget]);

	const trackModifierHeld = canSteerDraft && enterSends;
	const trackModifierHeldRef = useRef(trackModifierHeld);
	trackModifierHeldRef.current = trackModifierHeld;
	const modifierHeldRef = useRef(false);
	useEffect(() => {
		const setNext = (next: boolean) => {
			if (next === modifierHeldRef.current) return;
			modifierHeldRef.current = next;
			if (trackModifierHeldRef.current) setModifierHeld(next);
		};
		const onKey = (event: globalThis.KeyboardEvent) => setNext(event.metaKey || event.ctrlKey);
		const onBlur = () => setNext(false);
		window.addEventListener("keydown", onKey);
		window.addEventListener("keyup", onKey);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("keyup", onKey);
			window.removeEventListener("blur", onBlur);
			modifierHeldRef.current = false;
		};
	}, []);
	useLayoutEffect(() => {
		const next = trackModifierHeld ? modifierHeldRef.current : false;
		setModifierHeld((current) => (current === next ? current : next));
	}, [trackModifierHeld]);

	const attachmentError =
		(sendError?.code === "SESSION_RESTORE_FAILED" ? null : fileAttachments.error) ??
		artifactReadError ??
		draftPersistenceError ??
		(optimisticSend ? null : deliveryRecoveryNotice) ??
		(attachmentsRefusal && fileAttachments.attachments.length > 0 && !durableDelivery ? attachmentsRefusal : null) ??
		(blockedSendShown ? sendBlockedReason : null) ??
		sendError?.message ??
		(fileAttachments.attachments.some((file) => !file.data && !file.stagedPath && !file.file)
			? "chat.draft.filesUnavailable" : null) ??
		commandError;
	// The strip shows the unsent message, the same message while its retry runs, or a short undo after a discard.
	const retryingDelivery = retryingUnsent && durableDelivery?.clientMessageId === retryingUnsent ? durableDelivery : undefined;
	const stripDelivery = unsent ?? retryingDelivery;
	const unsentStrip = stripDelivery?.draft ? (
		<UnsentMessageStrip
			text={stripDelivery.draft.text}
			attachmentCount={stripDelivery.draft.attachments.length}
			emptyText={unsentContextLabel?.(stripDelivery.clientMessageId)}
			sending={!unsent}
			retryDisabled={Boolean(busy || disabled || typingLocked || sendBlockedReason || durableDelivery || submitting || composerMutation.pending)}
			onRetry={retryUnsent}
			onDiscard={discardUnsent}
		/>
	) : discardedUnsent ? (
		<UnsentMessageStrip discarded onUndo={undoDiscardUnsent} />
	) : null;
	const elicitationKey = elicitation ? String((isValidElement(elicitation) && elicitation.key) || "elicitation") : null;
	const elicitationEnters = useDockEntrance(elicitationKey);
	const questionHadFocus = useRef(false);
	const attachQuestion = useCallback((dock: HTMLDivElement) => () => {
		questionHadFocus.current = dock.contains(document.activeElement);
	}, []);
	useEffect(() => {
		if (questionHadFocus.current) editor.current?.focus();
		questionHadFocus.current = false;
	}, [elicitationKey]);
	const unsentEnters = useDockEntrance(unsentStrip ? (stripDelivery?.draft ? "unsent" : "discarded") : null);
	const suggestMenuOpen = !approval && Boolean(menuShown && trigger);
	useLayoutEffect(() => {
		const box = formRef.current?.closest("[data-chat-composer-box]");
		if (!box) return;
		if (suggestMenuOpen) box.setAttribute("data-suggest-open", "");
		else box.removeAttribute("data-suggest-open");
		return () => box.removeAttribute("data-suggest-open");
	}, [suggestMenuOpen]);

	const floatingStackRef = useRef<HTMLDivElement>(null);
	const onFloatingStackResizeRef = useRef(onFloatingStackResize);
	onFloatingStackResizeRef.current = onFloatingStackResize;
	useLayoutEffect(() => {
		const stack = floatingStackRef.current;
		if (!stack) return;
		const placement = stack.closest<HTMLElement>("[data-composer-placement]");
		if (!placement) return;
		let lastHeight = -1;
		const applyHeight = (rawHeight: number) => {
			const h = Math.ceil(rawHeight);
			if (h === lastHeight) return;
			lastHeight = h;
			if (h > 0) placement.style.setProperty("--composer-float-height", `${h}px`);
			else placement.style.removeProperty("--composer-float-height");
			onFloatingStackResizeRef.current?.();
		};
		const sync = () => applyHeight(stack.getBoundingClientRect().height);
		sync();
		if (typeof ResizeObserver === "undefined") {
			return () => { placement.style.removeProperty("--composer-float-height"); };
		}
		const observer = new ResizeObserver((entries) => {
			const blockSize = entries[0]?.borderBoxSize?.[0]?.blockSize;
			applyHeight(blockSize ?? stack.getBoundingClientRect().height);
		});
		observer.observe(stack);
		return () => {
			observer.disconnect();
			placement.style.removeProperty("--composer-float-height");
		};
	}, []);
	const withQueueStack = (form: ReactElement<ComponentProps<"form">>) =>
		(
			<div className="relative mx-auto flex w-full max-w-3xl flex-col" data-chat-composer-stack="">
				{requestAnnouncement ? <span key={requestAnnouncementId} role="alert" className="sr-only">{t("chat.request.waiting", { request: requestAnnouncement })}</span> : null}
				<div ref={floatingStackRef} className="chat-composer-floating-stack">
					{limitedNotice}
					{queuedDock ? (
						<div
							// The queue appears at once, like its rows: no entrance fade.
							className="cursor-chat-composer-queue relative z-10 mx-auto mb-2 w-[calc(100%-2rem)]"
							data-testid="queued-composer-dock"
							data-composer-float-card=""
						>
							{queuedDockWithSteer}
						</div>
					) : null}
					{elicitation ? (
						<div
							key={elicitationKey}
							ref={attachQuestion}
							className={cn("relative z-10 mx-auto mb-2 w-[calc(100%-2rem)]", elicitationEnters && "queue-dock-enter")}
							data-testid="elicitation-composer-dock"
							data-composer-float-card=""
							data-dock-quiet={elicitationEnters ? undefined : ""}
						>
							{elicitation}
						</div>
					) : null}
					{unsentStrip ? (
						<div className={cn("relative z-10 mx-auto mb-2 w-[calc(100%-2rem)]", unsentEnters && "queue-dock-enter")} data-composer-float-card="">
							{unsentStrip}
						</div>
					) : null}
					<ComposerBand band={trayBand} />
					{resetContext && offersClearCommand ? (
						<div className="mx-4 mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
							<div><p>Your next message starts a fresh session.</p><p>Earlier messages stay visible, but the agent will not receive them.</p></div>
							<Button variant="ghost" size="sm" disabled={submitting || Boolean(durableDelivery?.resetContext && !durableDelivery.draft)} onClick={() => {
								if (!draftScope) return;
								const saved = writeChatComposerResetContext(draftScope, false);
								if (saved.ok) { composerRevision.current = saved.draft.composer.revision; setResetContext(false); }
								else setTextDraftPersistenceError("chat.draft.saveFailed");
							}}>Keep the current session</Button>
						</div>
					) : null}
					{notice}
				</div>
				{reader}
				{reader ? cloneElement(form, { hidden: true }) : form}
				{secretHostId && secretDraft !== undefined ? (
					<AddSecretDialog
						hostId={secretHostId}
						onSaveValue={onSaveSecret}
						initialValue={secretDraft}
						takenNames={mentionedSecretNames(textRef.current)}
						onAdd={(name, wire) => {
							editor.current?.focus();
							editor.current?.insertChip({ kind: "secret", name, wire });
						}}
						onClose={() => setSecretDraft(undefined)}
					/>
				) : null}
				{openedFile ? <ComposerFileReader source={openedFile} onClose={() => setOpenedFile(undefined)} /> : null}
			</div>
		);

	if (approval) {
		return withQueueStack(
			<form
				onSubmit={(event) => event.preventDefault()}
				className="cursor-chat-composer relative flex flex-col gap-1.5 px-3 py-3"
			>
				{approval}
				{commandError ? (
					<p role="alert" className="px-1.5 text-xs leading-snug text-destructive">
						{commandError}
					</p>
				) : null}
				{commandError ? <CloudErrorDetails className="px-1.5" detail={commandErrorDetail} /> : null}
			</form>,
		);
	}

	return withQueueStack(
		<form
			ref={formRef}
			// Cmd/Ctrl steering remains available as a quiet power-user action.
			onSubmit={(event) => {
				const submitSteers = canSteerDraft && (!sendsDirectly && enterSends && modifierHeldRef.current ? !defaultSteers : defaultSteers);
				void submit(event, submitSteers, "button");
			}}
			data-telemetry-surface="composer"
				onDragOver={(event) => {
					if (!canAttach || (submitInFlight.current && !takesNextFiles)) return;
					event.preventDefault();
					setDragging(true);
				}}
				onDragLeave={() => setDragging(false)}
				onDropCapture={onDrop}
				onFocusCapture={() => noteComposerDropTargetFocus(dropTarget)}
				// The border colors for rest, hover, focus and drag are one set of states
				// on one surface, so they are declared together in CSS rather than half
				// here and half there.
				data-dragging={dragging || undefined}
				data-starting={starting || undefined}
				aria-busy={starting || undefined}
				onMouseDown={(e) => {
					if (controlsDisabled || e.button !== 0) return;
					// Portal menus still bubble mouse events here; focusing the editor would close them.
					if (!e.currentTarget.contains(e.target as Node)) return;
					if ((e.target as HTMLElement).closest('[contenteditable="true"]')) return;
					// The focusable context tooltip must keep its focus on click.
					if (
						e.target === e.currentTarget ||
						!(e.target as HTMLElement).closest("button, a, details, [role='option'], [data-context-meter], ul")
					) {
						// Preserve the live caret before the browser selects the padding.
						e.preventDefault();
						editor.current?.focus();
					}
				}}
				className="cursor-chat-composer relative flex cursor-text flex-col gap-2 p-3"
			>
				<span aria-hidden="true" className="chat-composer-startup-shimmer" />
				{menuShown && trigger ? (
					<ComposerSuggestMenu
						id={menuId}
						kind={trigger.kind}
						items={suggestions}
						highlighted={activeIndex}
						onPick={pick}
						loadingNote={skillsNote && skillsLoading ? t("chat.composer.skillsLoading") : filesNote ? t("chat.composer.filesLoading") : undefined}
						failedNote={skillsNote && !skillsLoading ? {
							text: skillsError ? t("chat.composer.skillsFailedReason", { reason: skillsError }) : t("chat.composer.skillsFailed"),
							retryLabel: t("chat.composer.skillsRetry"),
							onRetry: onRetrySkills,
						} : undefined}
					/>
				) : null}
				{sessionMentions && trigger?.kind === "file" && trigger.key !== dismissedKey ? (
					<ComposerSessionSource chat={sessionMentions} onSessions={setEverySession} />
				) : null}
				{artifactPicker && trigger?.kind === "file" && trigger.key !== dismissedKey ? (
					<LazyChunkBoundary>
						<Suspense fallback={null}>
							<ComposerArtifactSource
								ref={artifactSource}
								sessionId={artifactSessionId}
								projectId={artifactProjectId}
								onCandidates={setArtifactCandidates}
							/>
						</Suspense>
					</LazyChunkBoundary>
				) : null}
				{droppedArtifacts.length > 0 ? (
					<LazyChunkBoundary>
						<Suspense fallback={null}>
							<ComposerArtifactDrop
								rows={droppedArtifacts}
								onAdd={(rows, read) => {
									setDroppedArtifacts((current) => current.filter((row) => !rows.includes(row)));
									const landed = attachArtifactsRef.current(rows, read) ?? Promise.resolve(false);
									for (const row of rows) {
										queuedArtifactDrops.current.get(row)?.(landed);
										queuedArtifactDrops.current.delete(row);
									}
								}}
							/>
						</Suspense>
					</LazyChunkBoundary>
				) : null}

				{editingQueuedTurnId ? (
					<div className="flex items-center justify-between text-xs text-muted-foreground">
						<span>Editing queued message</span>
						<Button
							type="button"
							variant="quiet"
							size="xs"
							disabled={submitting || queuedEditRecovery}
							onClick={onCancelQueuedEdit}
						>
							Cancel edit
						</Button>
					</div>
				) : null}
				<AnimatePresence key={ownSendInFlight ? "sending" : "draft"} initial={false}>
					{reply && !ownSendInFlight ? (
						<motion.div
							key="bot-reply"
							className="-mb-2 min-w-0 overflow-hidden"
							initial={{ height: 0, opacity: 0, y: 4 }}
							animate={{ height: "auto", opacity: 1, y: 0 }}
							exit={{ height: 0, opacity: 0, y: 4 }}
							transition={{ duration: reduceReplyMotion ? 0 : MOTION_S.normal, ease: EASE_OUT }}
						>
							<div className="pb-2">
								<BotReplyPreview
									quote={reply}
									onSelect={onSelectAnnotation}
									disabled={controlsDisabled || draftMutationPending}
									onClose={() => {
										if (!draftScope || submitInFlight.current) return;
										flushPendingDraftPersist();
										const result = writeChatExcerptReferences(draftScope, chatReferences.filter(item => item.id !== reply.id));
										composerRevision.current = result.draft.composer.revision;
										setTextDraftPersistenceError(result.ok ? null : "chat.draft.saveFailed");
										editor.current?.focus();
									}}
								/>
							</div>
						</motion.div>
					) : null}
				</AnimatePresence>
				{!preparingSend && (contextChip || (staged && !stripConcealed) || pendingAttachments.length > 0 || artifactPreviews.length > 0 || stripReferences.length > 0 || pendingCanvasComments.length > 0) ? (
					<AttachmentStrip
						// The top and right padding leave room for each tile's corner remove control and its focus ring.
						// The top is pulled back by as much, so the tiles keep the composer's own padding above them.
						className="-mr-1 -mt-2.5 max-w-none pr-2.5 pt-2.5"
						itemCount={stripAttachments.length + pendingAttachments.length + artifactPreviews.length + pendingCanvasComments.length}
						data-testid="composer-attachments-and-annotations"
					>
						{contextChip}
						{(staged && !stripConcealed) || pendingAttachments.length > 0 || artifactPreviews.length > 0 ? (
							<MediaGalleryProvider>
								<ul className="contents" aria-label="Attached files">
								{stripAttachments.map(({ file, path, preview, mediaUrl }) => {
									const bytes = "bytes" in file ? file.bytes : undefined;
									const removeLabel = `Remove ${file.name}`;
									const removeDisabled = controlsDisabled || queuedEditRecovery || draftMutationPending;
									// Busy rather than disabled while another file attaches: it lasts a few frames,
									// and dimming every remove control for them made them all blink.
									const removeBusy = fileAttachments.preparing;
									const onRemove = () => {
										if (submitInFlight.current) return;
										if (path) {
											editor.current?.removeImage(path);
											removeImageFromSavedDraft(path);
										}
										dropStripFiles([{ file, path }]);
										editor.current?.focus();
									};
									const artifact = artifactAttachmentRows.get(file.id);
									if (artifact) {
										return (
											<ComposerArtifactTile key={file.id} row={artifact} name={artifactTitle(file.name)} bytes={bytes} onOpen={artifactOpener(artifact)}>
												<ComposerTileRemove label={removeLabel} disabled={removeDisabled} busy={removeBusy} onRemove={onRemove} />
											</ComposerArtifactTile>
										);
									}
									return (
										<ComposerAttachmentTile
											key={file.id}
											name={file.name}
											bytes={bytes}
											imageSrc={preview}
											file={"file" in file ? file.file : undefined}
											mediaUrl={mediaUrl}
											cloudPath={isCloudAttachmentReference(path) ? path : undefined}
											removeLabel={removeLabel}
											removeDisabled={removeDisabled}
											removeBusy={removeBusy}
											onRemove={onRemove}
											onOpenFile={setOpenedFile}
										/>
									);
								})}
								{/* Removing a file while it attaches cancels it. */}
								{pendingAttachments.map((file) => {
									const statusLabel = `Attaching ${file.name}`;
									const cancelLabel = `Cancel attaching ${file.name}`;
									const onCancel = () => {
										const upload = textPasteUploads.current.get(file.id);
										if (upload) upload.cancelled = true;
										fileAttachments.cancelPending(file.id);
										artifactAttachmentRows.delete(file.id);
										editor.current?.focus();
									};
									const artifact = artifactAttachmentRows.get(file.id);
									if (artifact) {
										return (
											<ComposerArtifactTile key={file.id} row={artifact} name={artifactTitle(file.name)} status={statusLabel}>
												<ComposerTileRemove label={cancelLabel} onRemove={onCancel} />
											</ComposerArtifactTile>
										);
									}
									return (
										<ComposerPendingTile
											key={file.id}
											name={file.name}
											mimeType={file.mimeType}
											file={file.file}
											statusLabel={statusLabel}
											cancelLabel={cancelLabel}
											onCancel={onCancel}
											onOpenFile={setOpenedFile}
										/>
									);
								})}
								{/* An artifact on its way in: held over the chat, or being read. */}
								{artifactPreviews.map((row, index) => (
									<ComposerArtifactTile key={`preview:${row.sessionId}:${row.path}:${index}`} row={row} status={`Attaching ${row.name}`} />
								))}
								</ul>
							</MediaGalleryProvider>
						) : null}
						{pendingCanvasComments.length > 0 ? (
							<ul className="contents" aria-label="Canvas comments">
								{pendingCanvasComments.map((comment) => {
									const tile = canvasCommentTile(comment, canvasFrames);
									return (
										<CanvasCommentTile
											key={comment.id}
											text={tile.text}
											frame={tile.frame}
											target={tile.target}
											removeLabel={`Remove comment “${tile.text}”`}
											onRemove={() => {
												// A send in progress has already taken this comment's text with it.
												if (!canvasSessionId || submitInFlight.current) return;
												// Removing it here deletes the comment from the canvas too.
												setCanvas((canvas) => ({ ...canvas, comments: canvas.comments.filter((item) => item.id !== comment.id) }));
												void resolveCanvasComments(canvasSessionId, [comment.id]).then(
													(canvas) => storeCanvas(queryClient, canvasSessionId, canvas),
													() => void queryClient.invalidateQueries({ queryKey: sessionCanvasQueryKey(canvasSessionId) }),
												);
												editor.current?.focus();
											}}
										/>
									);
								})}
							</ul>
						) : null}
						{stripReferences.length > 0 ? (
							<ChatAnnotationSummary
								appearance="card"
								annotations={stripReferences}
								onSelect={onSelectAnnotation}
								disabled={controlsDisabled || draftMutationPending}
								onRemoveAll={() => {
									if (!draftScope || submitInFlight.current) return;
         const removedFiles = writeChatFileReferences(draftScope, []);
         if (!removedFiles.ok) { setTextDraftPersistenceError("chat.draft.saveFailed"); return; }
         const result = writeChatExcerptReferences(draftScope, reply ? [reply] : []);
									composerRevision.current = result.draft.composer.revision;
									setTextDraftPersistenceError(result.ok ? null : "chat.draft.saveFailed");
								}}
								onRemove={(excerpt) => {
									if (!draftScope || submitInFlight.current || !excerpt.id) return;
         if (fileReferences.some(ref => ref.id === excerpt.id)) {
          const result = writeChatFileReferences(draftScope, fileReferences.filter(ref => ref.id !== excerpt.id));
          composerRevision.current = result.draft.composer.revision;
          setTextDraftPersistenceError(result.ok ? null : "chat.draft.saveFailed"); return;
         }
									const result = writeChatExcerptReferences(
										draftScope,
										chatReferences.filter((item) => item.id !== excerpt.id),
									);
									composerRevision.current = result.draft.composer.revision;
									setTextDraftPersistenceError(result.ok ? null : "chat.draft.saveFailed");
								}}
							/>
						) : null}
					</AttachmentStrip>
				) : null}

				<ComposerEditor
					ref={editor}
					dictating={dictating}
					dictationStage={dictation.stage}
					images={composerImages}
					onImagesRemoved={dropImagesWithoutChips}
					promptSuggestion={nextMessageQueues || starting || editingQueuedTurnId || resetContext || durableDelivery?.resetContext ? undefined : promptSuggestion}
					disabled={editorDisabled}
					readOnly={typingLocked}
					enterSends={enterSends}
					concealed={preparingSend || (sendConcealed && !optimisticSend)}
					label="Message the agent"
					savedMentions={readSavedMentions}
					placeholder={
						disabledPlaceholder ?? (disabled
							? "The controller is not connected"
							: nextMessageQueues && !(quietWork && !queuePlaceholder) && !(sendsDirectly && canSteerDraft)
								? runningPlaceholder
								: emptyPlaceholder ?? DEFAULT_CHAT_PLACEHOLDER)
					}
					menuOpen={menuOpen}
					menuId={menuId}
					activeIndex={activeIndex}
					trackCaret={Boolean(onDraftInput)}
					onBlur={onEditorBlur}
					onChange={onEditorChange}
					onComplete={completeFromEditor}
					onEnter={stableEditorEnter}
					onCompositionChange={setIsComposing}
					onKeyDown={stableEditorKeyDown}
					onPaste={stableEditorPaste}
				/>

				{attachmentError ? (
					<p role="alert" className="px-1.5 text-xs leading-snug text-destructive">
						{translateDraft(attachmentError)}
					</p>
				) : null}
				{/* One alert at a time: commandError is the last fallback of attachmentError,
				    and its raw details fold under it only while it is the one shown. */}
				{commandError && attachmentError === commandError ? <CloudErrorDetails className="px-1.5" detail={commandErrorDetail} /> : null}
				{canAbandonUncertainSteer ? (
					<div className="px-1.5">
						<Button
							type="button"
							variant="secondary"
							size="sm"
							onClick={abandonUncertainSteer}
						>
							{translateDraft("chat.draft.abandon")}
						</Button>
					</div>
				) : null}

				{/* A refused steer is an ordinary outcome, not a failure: the text is still
			    in the box and the message says which of "send it instead" and "try again
			    in a moment" applies. */}
				{dictation.error ? (
					<p role="status" className="px-1.5 text-xs leading-snug text-warning">
						{dictation.error}
					</p>
				) : null}
				{steerRefusal ?? steerOutcomeNotice ? (
					<p role="status" className="px-1.5 text-xs leading-snug text-warning">
						{translateDraft(steerRefusal ?? steerOutcomeNotice)}
					</p>
				) : null}

				<div className="chat-composer-footer flex h-7 items-center gap-1">
					<div role="group" aria-label="Message tools" className="flex min-w-0 flex-1 items-center gap-1">
						{canAttach ? (
							<>
								<input
									ref={filePicker}
									type="file"
									multiple
									hidden
									disabled={Boolean(disabled || (submitting && !takesNextFiles))}
									onChange={(event) => {
										if (!disabled && acceptsFiles()) {
											if (event.target.files?.length) uiUsage.attachmentAdded("picker");
											void attachFiles(Array.from(event.target.files ?? []));
										}
										// Cleared so picking the same file twice still fires a change.
										event.target.value = "";
									}}
								/>
								{artifactPicker && artifactBrowseOpen ? (
									<LazyChunkBoundary>
									<Suspense fallback={null}>
									<ArtifactBrowseDialog
										open={artifactBrowseOpen}
										onOpenChange={setArtifactBrowseOpen}
										sessionId={artifactSessionId}
										projectId={artifactProjectId}
										room={Math.max(0, MAX_ATTACHMENTS - visibleRetainedAttachments.length - fileAttachments.attachments.length - pendingAttachments.length - artifactReads)}
										onAdd={attachArtifacts}
									/>
									</Suspense>
									</LazyChunkBoundary>
								) : null}
								{addMenuItems || artifactPicker ? (
									<OptionMenu
										open={addMenuOpen}
										onOpenChange={(open) => {
											setAddMenuOpen(open);
											if (open && artifactPicker) void loadArtifactPicker();
											if (!open) setAddMenuView("root");
											// Measured on open: the panel sits on the chat box, as wide as it.
											const button = addMenuTrigger.current;
											const box = button?.closest("form")?.getBoundingClientRect();
											const origin = button?.getBoundingClientRect();
											if (open && box && origin) setAddMenuBox({ lift: origin.top - box.top + 6, shift: box.left - origin.left, width: box.width });
										}}
									>
										<OptionMenuTrigger variant="ghost"
											ref={addMenuTrigger}
											showCaret={false}
											disabled={Boolean(disabled || (submitting && !takesNextFiles))}
											aria-label="Add"
											title="Add files or change mode"
											className={cn("size-7 shrink-0 justify-center rounded-full bg-transparent p-0 text-muted-foreground hover:text-foreground data-[state=open]:text-foreground", GHOST_PILL_CLASS)}
										>
											<Plus aria-hidden="true" className="size-icon-sm" />
										</OptionMenuTrigger>
										<OptionMenuContent
											align="start"
											side="top"
											sideOffset={addMenuBox?.lift}
											alignOffset={addMenuBox?.shift}
											avoidCollisions={false}
											style={addMenuBox ? { width: addMenuBox.width } : undefined}
											className="max-w-none text-label!"
											onCloseAutoFocus={(event) => {
												if (!mentionFromAddMenu.current) return;
												mentionFromAddMenu.current = false;
												event.preventDefault();
												startMention();
											}}
										>
											{artifactPicker && addMenuView === "artifacts" ? (
												<LazyChunkBoundary>
												<Suspense fallback={<ArtifactMenuLoading onBack={() => setAddMenuView("root")} />}>
												<ArtifactMenuPanel
													sessionId={artifactSessionId}
													projectId={artifactProjectId}
													onAdd={attachArtifacts}
													onBrowse={() => setArtifactBrowseOpen(true)}
													onClose={() => {
														setAddMenuOpen(false);
														setAddMenuView("root");
													}}
													onBack={() => setAddMenuView("root")}
												/>
												</Suspense>
												</LazyChunkBoundary>
											) : (
												<>
													<OptionMenuLabel>Add</OptionMenuLabel>
													<ComposerMenuRow
														icon={Paperclip}
														title="Files"
														description="Attach files to this message"
														disabled={queuedEditRecovery || attachBlocked}
														onSelect={() => filePicker.current?.click()}
													/>
													{artifactPicker ? (
														<ArtifactMenuEntry
															disabled={queuedEditRecovery || attachBlocked}
															onOpen={() => setAddMenuView("artifacts")}
														/>
													) : null}
													{filePaths.length > 0 || references || sessionMentions || mentionSource || bots ? (
														<ComposerMenuRow
															icon={AtSign}
															title="Mention"
															description={references ? "Reference a file, session or pull request" : mentionSource ? "Reference a file, person or team" : "Reference a file"}
															disabled={typingLocked || editorDisabled}
															onSelect={() => {
																mentionFromAddMenu.current = true;
															}}
														/>
													) : null}
													{addMenuItems}
												</>
											)}
										</OptionMenuContent>
									</OptionMenu>
								) : (
								<span className="inline-flex">
									<Button
										type="button"
										variant="quiet"
										size="icon-sm"
										shape="pill"
										disabled={Boolean(disabled) || queuedEditRecovery || attachBlocked}
										onClick={() => filePicker.current?.click()}
										data-telemetry-id="composer.attach"
										aria-label="Attach a file"
										className="shrink-0"
									>
										<Plus aria-hidden="true" className="size-icon-sm" />
									</Button>
								</span>
								)}
							</>
						) : null}
						{settings}
					</div>

					<div role="group" aria-label="Send message controls" className="flex h-7 shrink-0 items-center gap-2">
						{canDictate ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span className="inline-flex" data-composer-mic={dictating ? undefined : ""}>
										<Button
											type="button"
											variant={dictating ? "primary" : "quiet"}
											size="none"
											shape="pill"
											disabled={!dictating && (controlsDisabled || typingLocked)}
											// Keep focus in the editor, where the words appear.
											onMouseDown={(event) => event.preventDefault()}
											onPointerDown={
												hold.enabled && !dictating && !downloadingModel
													? (event) => {
															event.preventDefault();
															// The release may come outside the button; the capture keeps it here.
															event.currentTarget.setPointerCapture(event.pointerId);
															holdStartedHere.current = hold.press();
															if (!holdStartedHere.current) return;
															editor.current?.focus();
															void dictationUpgrade.requestStart(dictation.toggle);
														}
													: undefined
											}
											onPointerUp={hold.enabled ? () => hold.release() : undefined}
											onPointerCancel={hold.enabled ? () => hold.release() : undefined}
											onLostPointerCapture={hold.enabled ? () => hold.release() : undefined}
											onClick={(event) => {
												// A download blocks dictation; Settings has its percentage and Cancel.
												if (downloadingModel) return useUiStore.getState().openGlobalSettings("dictation");
												// In hold mode a pointer press is handled above, but only when it started the run:
												// a click that stops a keyboard-started recording still falls through.
												if (hold.enabled && event.detail !== 0 && holdStartedHere.current) {
													holdStartedHere.current = false;
													return;
												}
												hold.reset();
												editor.current?.focus();
												if (dictating) dictation.toggle();
												else void dictationUpgrade.requestStart(dictation.toggle);
											}}
											data-shortcut-target="dictate"
											data-telemetry-id="composer.dictation"
											aria-label={
												dictating
													? "Stop dictation"
													: downloadingModel
														? `Downloading dictation model, ${downloadPercent}%. Open Dictation settings`
														: loadingModel
															? "Dictate, the model is still loading"
															: "Dictate"
											}
											aria-pressed={dictating}
											className={cn(
												"relative h-7 overflow-hidden p-0 transition-[width,background-color,color] duration-moderate ease-out motion-reduce:transition-none",
												dictating ? "w-24 justify-between pl-2.5 pr-1" : "w-7",
											)}
										>
											{dictating ? (
												<>
													<DictationMeter listening={dictation.phase === "listening"} working={dictation.phase === "finishing"} />
													{/* The whole pill stops dictation; the square shows where. */}
													<span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-current/10">
														<span className="size-2 rounded-(--radius-swatch) bg-current" />
													</span>
												</>
											) : (
												<Mic aria-hidden="true" className="size-icon-sm" />
											)}
											{/* The download's progress, drawn along the button's own border. */}
											{downloadingModel || loadingModel ? (
												<ProgressRing
													className="pointer-events-none absolute inset-0 size-full text-logo-accent"
													percent={loadingModel ? 100 : dictationInstall.fraction * 100}
												/>
											) : null}
										</Button>
									</span>
								</TooltipTrigger>
								<TooltipContent side="bottom" shortcut="dictate">{dictation.phase === "starting" ? "Starting dictation…" : dictation.phase === "finishing" ? "Finishing dictation…" : dictating ? "Stop dictation" : downloadingModel ? `Downloading dictation model… ${downloadPercent}%. Click for details.` : loadingModel ? "Getting the model ready. You can dictate now; the first result may take a few seconds." : "Dictate"}</TooltipContent>
							</Tooltip>
						) : null}
						<Tooltip>
							<TooltipTrigger asChild>
								<span className="inline-flex">
									<Button
										type={canStopTurn || canContinueTurn ? "button" : "submit"}
										variant="primary"
										size="icon-sm"
										shape="pill"
										loading={canStopTurn ? stopping && !quietWork : canContinueTurn ? continuing : sendActionLoading}
										disabled={!canStopTurn && !canContinueTurn && !sendActionEnabled}
										onClick={canStopTurn ? onInterrupt : canContinueTurn ? continueTurn : undefined}
										aria-label={canStopTurn ? (stopping ? "Stopping turn" : "Stop turn") : canContinueTurn ? "Continue turn" : sendActionLabel}
										data-telemetry-id={canStopTurn ? "composer.stop" : "composer.send"}
									>
										{canStopTurn ? (
											<Square aria-hidden="true" className="size-icon-glyph fill-current" />
										) : canContinueTurn ? (
											<Play aria-hidden="true" viewBox="1.5 0.84 17 17" className="size-icon-xs fill-current" />
										) : showsSteer ? (
											<CornerUpRight aria-hidden="true" viewBox="1.4 1.3 17 17" className="size-icon-sm" />
										) : (
											<ArrowUp aria-hidden="true" viewBox="1.5 1.6 17 17" className="size-icon-sm" />
										)}
									</Button>
								</span>
							</TooltipTrigger>
							<TooltipContent side="bottom">{canStopTurn ? (stopping ? "Stopping…" : "Stop turn") : canContinueTurn ? "Continue from where it stopped" : sendBlockedReason ?? (durableDelivery ? sendActionLabel : sendHint)}</TooltipContent>
						</Tooltip>
					</div>
				</div>
			{dictationUpgrade.dialog}
			</form>,
	);
});
