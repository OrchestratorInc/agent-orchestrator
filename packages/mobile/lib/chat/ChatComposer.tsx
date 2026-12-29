import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ServerConfig } from "../config";
import * as DocumentPicker from "expo-document-picker";
import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { switchOffersFast } from "../agentSwitch";
import { AccessibilityInfo, ActivityIndicator, Keyboard, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type TextInputInstance, type ViewInstance } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import Animated, { FadeIn, FadeOut, interpolate, measure, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useFrameCallback, useSharedValue, withSpring, withTiming, type SharedValue } from "react-native-reanimated";
import { useReanimatedFocusedInput, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import type { CardGlide } from "./cardGlide";
import { ConnectorRequestCard, type ConnectorCardActions, type ConnectorCardModel } from "./ConnectorRequestCard";
import { useComposerDockRise } from "./composerDock";
import { rememberChatSettings } from "./chatSettingsTemplate";
import { useHeldSettings } from "./useHeldSettings";
import { useKeysWithPickers } from "../useKeysWithPickers";
import { fastPendingKey, rememberFastModel, usePendingFast } from "./learnedFast";
import { turnSettingsParts } from "./turnSettingsModel";
import { KeyboardMotionScope, useKeyboardMotion } from "./keyboardMotion";
import { AppSymbol } from "../AppSymbol";
import { InlineBanner } from "../InlineBanner";
import { ConnectionRetry } from "../ConnectionRetry";
import { Spinner } from "../Spinner";
import { FreshnessDot } from "../FreshnessDot";
import { rowDividerWidth } from "../divider";
import { FLOATING_SHADOW_TIGHT } from "../floatingShadow";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import type { ComposerMachineState } from "../machineFreshness";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { Button } from "../ui";
import { useReducedMotion } from "../useReducedMotion";
import { DictationField } from "../voice/DictationField";
import { useVoiceInput } from "../voice/useVoiceInput";
import { activeTurn, sendWaitsInQueue, type ApprovalMode, type ChatConfigOption, type ChatExcerpt, type ChatImage, type ChatModel, type ChatResource, type ChatSkill, type ConversationSnapshot, type TurnSettings } from "./types";
import {
	findComposerSuggestion,
	rankComposerCatalog,
	replaceComposerSuggestion,
	type RankedSuggestion,
	type ComposerSuggestion,
} from "./composerSuggestions";
import { BOT_MENTION_FILES_COPY, mentionedBots, type ComposerBot } from "./botMentions";
import { shownReferences, withoutReference, withReferenceLinks, type ComposerReference, type ReferenceCandidates } from "./composerReferences";
import { ComposerReferenceChips } from "./ComposerReferenceChips";
import { mentionMenu, rankMentions, type MentionLevel } from "./mentionMenu";
import { ComposerSuggestionPanel } from "./ComposerSuggestionPanel";
import { ChatAttachmentMenu, ComposerMenuAnchor } from "./ChatAttachmentMenu";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray";
import { ComposerGlass, composerGlassSupported } from "./composer-glass";
import { ComposerStartingShimmer } from "./ComposerStartingShimmer";
import { COMPOSER_CORNER_COLUMN, COMPOSER_DISC, COMPOSER_FIELD_HEIGHT, COMPOSER_FONT_SCALE_CAP, COMPOSER_HEIGHT, COMPOSER_OPEN_FIELD_INSET, COMPOSER_RADIUS, composerStyleRules, stopDiscFill, useComposerFieldSize } from "./composerStyles";
import { ComposerExpandButton, useComposerDraftLong, useComposerEditor } from "./useComposerEditor";
import { ChatTurnSettingsControl } from "./ChatTurnSettingsControl";
import type { ChatTurnSettingsControlProps } from "./ChatTurnSettingsControl.types";
import { ComposerField } from "../composer-field";
import { EffortSliderHost } from "../effort-slider-host";
import { effortGaugeToggles } from "../effort-gauge";
import { ModelWheelHost } from "../model-wheel";
import type { WheelAccounts } from "../model-wheel-accounts";
import { PermissionPickerHost } from "../permission-picker";
import { PullRequestPickerOverlay } from "../pull-request-picker";
import type { SessionPullRequests } from "../sessionPullRequests";
import { usePullRequestPickerOpen } from "../usePullRequestPicker";
import { useChatEffort } from "./useChatEffort";
import { isSentDraft, ULTRACODE_HARNESS, ultracodeKey, withUltracode } from "./ultracode";
import { useChatModelWheel } from "./useChatModelWheel";
import { useChatPermissions } from "./useChatPermissions";
import { compactCount } from "../files/model";
import { useOrchestratorChat } from "./orchestratorChatContext";
import { composerDeliveryPresentation, composerDeliveryRoute, composerPrimaryAction, hardwareReturnIntent, type ComposerDeliveryIntent } from "./composerDeliveryModel";
import { HardwareReturn } from "./HardwareReturn";
import { useKeyboardSendRefocus } from "./useKeyboardSendRefocus";
import { useSettledField } from "./useSettledField";
import { contextMeterModel, quotaChipModel } from "./contextMeter";
import { RequestCard } from "./RequestCard";
import type { RequestDockModel } from "./requestDockModel";
import { createRequestGate } from "./requestGate";
import { queuedConversationMessages } from "./timelineModel";
import { userFacingError } from "../connectionError";
import type { DashboardPR } from "../api";
import { PRChipContent, prChipAccessibilityLabel } from "./PRChip";
import { isReplyId } from "./messageReactions";
import { type MessageSource, sourceOfExcerpt } from "./messageFinder";
import { ReplyPreview } from "./ReplyPreview";
import { decodeResponseDraft, encodeResponseDraft, responseReplyText, responseExcerpts, isChatExcerpt, type ResponseQuote, type ResponseQuoteRequest } from "./responseQuotes";
import { attachUploadFiles } from "./pickedDocuments";
import { pickWithPreviews } from "./pickedPhotos";
import { afterDraftWrites, deliveryUncertain } from "./pendingSend";
import { attachmentScope, composerTrayItems, forgetComposerAttachments, forgetRetriedAttachments, readComposerAttachments, restorePastedText, removeComposerAttachment, updateComposerAttachments, useComposerAttachments, type ComposerAttachment as Attachment } from "./composerAttachments";
import { attachComposerImages, MAX_ATTACHMENTS } from "./composerImages";
import { COMPOSER_MAX_CHARS, longPasteIn, pastedTextAttachment } from "./longPaste";
import { useComposerDraftSignal } from "./useComposerDraftSignal";
import { useImagePaste } from "./useImagePaste";
import { isAbortError } from "../request";

const MAX_EMBEDDED_FILE_BYTES = 500_000;

const CORNER_CONTROL = COMPOSER_CORNER_COLUMN;
/**
 * The pill opening and closing: one spring that grows the controls row under the
 * field and lets the field out from between the corner controls. Settles quickly
 * with a little life, like the system's own sheet detents.
 */
const COMPOSER_SPRING = { damping: 22, stiffness: 260, mass: 0.9 } as const;
/** How long the field row is watched after it changes: past the pill's spring and a line's layout. */
const FIELD_WATCH_MS = 500;
/** The collapsed composer's chips are this tall; their slop makes up the rest of a touch target. */
const CHIP_HEIGHT = space.xxxl;
const CHIP_SLOP = (touchTarget - CHIP_HEIGHT) / 2;
/** The people chip's circles: this much of the capsule is left around them. */
const CHIP_PEOPLE_INSET = space.xxs;
/** The circles' faces, so a ring around each still fits the capsule's height. */
export const CHIP_PERSON_SIZE = CHIP_HEIGHT - 2 * CHIP_PEOPLE_INSET - 4;
/** The chips and the card's controls fade as the composer opens and closes. */
const COMPOSER_FADE_MS = 160;
/** How far above the dock the conversation starts fading out behind it. */
const DOCK_FADE_RISE = space.xxl;
/** The fade's gradient: from that height down past the chips, `DOCK_FADE_FLOOR` below. */
const DOCK_FADE_HEIGHT = DOCK_FADE_RISE + CHIP_HEIGHT;
/** The fade's cover below the chips, the bars' frost at the screen edge (see `frost`). */
const DOCK_FADE_FLOOR = 0.92;

// The composer's one-off glyphs.
/** Redirect the running turn now. */
const steer = { ios: "arrow.turn.up.right", android: "turn_right" } as const;
/** A message waiting its turn in the queue. */
const queued = { ios: "arrow.turn.down.right", android: "subdirectory_arrow_right" } as const;
/** Sent once the running turn ends. */
const approvalGlyph = { ios: "shield", android: "shield" } as const;
const connectorGlyph = { ios: "powerplug", android: "power" } as const;
/** Dictate, filled as on the new-task sheet's round button. */
const dictateGlyph = { ios: "mic.fill", android: "mic" } as const;
const OPEN_FIELD_INSET = COMPOSER_OPEN_FIELD_INSET;
// The waveform's inset from the pill's leading edge while the mic is open.
const DICTATION_INSET = space.md;

function withSpoken(draft: string, spoken: string): string {
	return draft && !/\s$/.test(draft) ? `${draft} ${spoken}` : draft + spoken;
}

/**
 * Plain sends in flight, by draft key: the text each emptied from its field.
 * A composer opened on the same conversation while one is in flight (the
 * person left and came back) must not load that text as a draft, nor save
 * its own empty field over the stored copy; if the send fails, the text goes
 * back into whichever composer is open.
 */
const sendsInFlight = new Map<string, string>();
const failedSendListeners = new Map<string, Set<(text: string, references: ComposerReference[]) => void>>();
const SEND_AGAIN_COPY = "Send again to retry.";

function sendFailed(draftKey: string, text: string, references: ComposerReference[]) {
	for (const listener of [...(failedSendListeners.get(draftKey) ?? [])]) listener(text, references);
}

/** The chat's composer, sharing the screen's keyboard handler when there is one (see KeyboardMotionScope). */
export function ChatComposer(props: ComponentProps<typeof Composer>) {
	return <KeyboardMotionScope><Composer {...props} /></KeyboardMotionScope>;
}

// What fits one line of the closed pill after "Switching to": a second line would make the pill jump.
const SWITCHING_NAME_MAX = 21;

function Composer({
	quoteRequest,
	onQuoteHandled,
	onShowMessage,
	pullRequests,
	onOpenPullRequest,
	pullRequestListRequest,
	onExpandedChange,
	reportsDraft = false,
	sessionId,
	config,
	machine,
	changes,
	device,
	snapshot,
	skills,
	filePaths,
	filePathsTruncated,
	onLoadSkills,
	onLoadFiles,
	configOptions,
	models,
	steerUnavailable,
	pending: sending,
	resolvingSend,
	interrupting,
	disabled: disabledProp,
	lockedPlaceholder,
	settingsLocked,
	accounts,
	switchingAccount,
	notice,
	presence,
	onDraftChange,
	onSend,
	onAcknowledgeSend,
	completedRetry,
	resumedSwitch,
	discardedSend,
	heldSendId,
	heldSendError,
	onDiscardHeldSend,
	onSendStart,
	onSteer,
	onPromoteQueuedTurn,
	onCancelQueuedTurn,
	onInterrupt,
	onSettings,
	onConfigOption,
	otherAgents,
	restingInset,
	dockRiseOverride,
	openDeficit,
	openDeficitMeasured,
	fieldGrowth,
	cardGlide,
	onOpenUsage,
	request,
	requestDismissed,
	onRequestDecide,
	onRequestResolveInput,
	onShowRequest,
	onDismissRequest,
	onRestoreRequest,
	connector,
	connectorRestore,
	openingTurnId,
	startingAgentName,
	idlePlaceholder,
	starting,
	queuePlaceholder,
	fileUploads,
	attachmentsUnavailable,
	cloud = false,
	wakesOnSend = false,
	bots,
	onReferences,
	machineState,
	onRetryMachine,
	retryingMachine = false,
}: {
	quoteRequest?: ResponseQuoteRequest;
	onQuoteHandled?(id: string): void;
	/** Brings the message a reply answers into view. */
	onShowMessage?(source: MessageSource): void;
	/** Every PR the session raised, for its chip and the list the chip opens. */
	pullRequests?: SessionPullRequests;
	/** Opens one PR's review: the chip's with one PR, a picked row's with several. */
	onOpenPullRequest?(pr: DashboardPR): void;
	/** Bumped by the screen (its ⋯ menu) to open the PR list; the first value opens nothing. */
	pullRequestListRequest?: number;
	/** Told as the pill opens and closes, so the screen can clear what floats over it. */
	onExpandedChange?(expanded: boolean): void;
	/** The person has this computer's chat open: the daemon hears while a draft waits. */
	reportsDraft?: boolean;
	sessionId: string;
	config: ServerConfig | null;
	/** The store's `machine`: keys the draft and attachments, which must survive the connection dropping. */
	machine: string;
	/** What this session changed, from git. Present only when it changed something. */
	changes?: { files: number; additions: number; deletions: number; onOpen(): void };
	/** The simulator or emulator this session holds, when it holds one; opens its screen. */
	device?: { name: string; onOpen(): void };
	snapshot: ConversationSnapshot;
	skills: ChatSkill[];
	filePaths: string[];
	filePathsTruncated?: boolean;
	onLoadSkills(): Promise<ChatSkill[]>;
	onLoadFiles(): Promise<{ paths: string[]; truncated: boolean }>;
	configOptions?: ChatConfigOption[];
	models: ChatModel[];
	steerUnavailable?: boolean;
	pending?: boolean;
	resolvingSend?: boolean;
	interrupting?: boolean;
	disabled?: boolean;
	/**
	 * Locks the composer and says why in its place (a session shared with this
	 * person only to watch), as the desktop's composerLockedPlaceholder does.
	 * Empty locks it without words, where an attached notice already says why.
	 */
	lockedPlaceholder?: string;
	/**
	 * Its model and settings are someone else's to set (the owner of a shared
	 * session): they show, read-only, as the desktop's settingsLocked does.
	 */
	settingsLocked?: boolean;
	/** The running agent's accounts, for the model picker. */
	accounts?: WheelAccounts;
	/** The account the chat is switching to, by name: the field says so, and the pill shimmers, until it is done. */
	switchingAccount?: string;
	/** Drawn above the field, attached to the composer: a shared session's who-is-writing strip. */
	notice?: ReactNode;
	/**
	 * Who else has the session open, as a chip of their circles in the row over
	 * the composer (a shared Cloud session's); a tap lists them.
	 */
	presence?: { accessibilityLabel: string; onPress(): void; content: ReactNode };
	/** The draft and caret as they change, for a shared session's composer lease. */
	onDraftChange?(text: string, caret: number | undefined): void;
	/** `typed` is the draft as typed, where `text` adds Ultracode's prefix to it. */
	onSend(text: string, attachments?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[], typed?: string): Promise<string>;
	onAcknowledgeSend(id: string): Promise<void>;
	completedRetry?: { id: string; draftText: string; switchUltracode?: boolean; pastedIds?: string[] };
	/** A Resume on the picked agent, sent from the transcript: Ultracode stays as picked for it. */
	resumedSwitch?: { id: string; ultracode: boolean };
	/**
	 * A send whose delivery was uncertain, discarded from its banner: its text
	 * comes back to the field (see `deliveryUncertain`).
	 */
	discardedSend?: { id: string; text: string };
	/**
	 * A failed send this composer still holds, text and files (failedSendBanner):
	 * its error line carries Discard, so the record can always be dropped, even
	 * when the machine can't say whether it arrived and Send stays refused.
	 */
	heldSendId?: string;
	heldSendError?: string;
	onDiscardHeldSend?(id: string): void;
	/**
	 * Told just before a send or steer goes out whether it closes the keyboard
	 * (the send button does; Return on a hardware keyboard keeps it), so the
	 * timeline lays the message out for the keyboard's resting state.
	 */
	onSendStart?(closesKeyboard: boolean): void;
	/** `orSend`: goes as an ordinary message if the turn has just ended. */
	onSteer(text: string, typed?: string, orSend?: boolean): Promise<string>;
	/** Steers with a queued message. Left out where the host can't, which puts Steer on the draft instead. */
	onPromoteQueuedTurn?(turnId: string): Promise<void>;
	/** Deletes a queued message. Left out where the host can't, which hides the action. */
	onCancelQueuedTurn?(turnId: string): Promise<void>;
	/**
	 * Stops the turn under way. Left out while the host has no turn it can stop
	 * (a Cloud message no worker has taken yet), which hides Stop.
	 */
	onInterrupt?(): void;
	onSettings(settings: TurnSettings): Promise<void>;
	onConfigOption(id: string, value: { value: string } | { enabled: boolean }): Promise<ChatConfigOption[]>;
	/** The model menu's other agents; choosing one's model switches the session's agent. */
	otherAgents?: ChatTurnSettingsControlProps["otherAgents"];
	/**
	 * What the dock owes with the keyboard down — the home-indicator inset. The
	 * dock keeps it at all times and closes the difference to the keyboard by
	 * itself; see `dockRise` below.
	 */
	restingInset: number;
	/**
	 * Pins the dock's rise (0 resting, 1 against the keyboard) when the keyboard's
	 * own progress missed a transition and is stuck at the old end. Leave it
	 * unset to ride the progress. See `chatDockRiseOverride`.
	 */
	dockRiseOverride?: number;
	/** How much shorter the pill is than open, so a screen can always pad for it open. */
	openDeficit?: SharedValue<number>;
	/** Turns true once `openDeficit` is worked out: the field row has laid out, or a request card stands in for the pill. */
	openDeficitMeasured?: SharedValue<boolean>;
	/** How much taller the field row is than one empty line, on the UI thread. */
	fieldGrowth?: SharedValue<number>;
	/** The request card in the pill's place, while it changes height. */
	cardGlide?: CardGlide;
	/** Opens the context & usage sheet, from the quota chip. */
	onOpenUsage?(): void;
	/** A pending request, which takes the composer's place until it is answered. */
	request?: RequestDockModel | null;
	/** The user pushed the request aside to type instead. */
	requestDismissed?: boolean;
	onRequestDecide(requestId: string, decisionId: string): Promise<void>;
	onRequestResolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	onShowRequest(sequence: number): void;
	onDismissRequest(): void;
	onRestoreRequest(): void;
	// Data, not a render function: StableChatComposer forwards function props, so a new one never redraws.
	connector?: { model: ConnectorCardModel; actions: ConnectorCardActions; onDismiss(): void };
	connectorRestore?: { title: string; onRestore(): void };
	/** A starting session's brief, which the timeline shows as sent. */
	openingTurnId?: string;
	/** Set while the session starts, for the placeholder. */
	startingAgentName?: string;
	/** The idle placeholder, when not the default "Message this worker…" (an orchestrator's). */
	idlePlaceholder?: string;
	/**
	 * The agent is on its way (a Cloud session waking or starting): the pill
	 * shimmers, as the desktop's composer does, and a message sent now waits
	 * for it.
	 */
	starting?: boolean;
	/** What the empty field says meanwhile ("Queued until Claude Code is ready"). */
	queuePlaceholder?: string;
	/**
	 * Files of any type go with the message as uploads, up to this size each,
	 * instead of being embedded as text: an Orchestrator Cloud session takes
	 * them that way. A picked file is then sent as a resource with only its
	 * local `uri`, which the screen reads and uploads when the message is sent.
	 */
	fileUploads?: { maxBytes: number };
	/** Nothing can be attached here (an organization whose plan takes no files): attach stays in place, dimmed. */
	attachmentsUnavailable?: boolean;
	/** An Orchestrator Cloud chat, which has no Ultracode, as on desktop. */
	cloud?: boolean;
	/**
	 * The chat's machine is not answering (see composerMachineState): the pill
	 * shimmers while it reconnects, and dims once it is down or the phone is
	 * offline, keeping the draft but not sending it into a machine known gone.
	 */
	machineState?: ComposerMachineState | null;
	/** Sending wakes a stopped agent, so the composer stays open for it. */
	wakesOnSend?: boolean;
	/** The orchestrators `@` can mention. A message that mentions one never steers the running turn. */
	bots?: readonly ComposerBot[];
	/** The sessions and pull requests `@` offers, read as it opens. Left out where a chat cannot link them (Cloud), whose `@` lists files at once. */
	onReferences?(): ReferenceCandidates;
	/** Checks the machine again now: the round button's face while it can't be reached. */
	onRetryMachine?(): void;
	retryingMachine?: boolean;
}) {
	const pending = sending || resolvingSend;
	const locked = lockedPlaceholder !== undefined;
	const disabled = disabledProp || locked;
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const fieldSize = useComposerFieldSize({ followWindow: true });
	const iconFeedback = usePressFeedback("icon");
	const buttonFeedback = usePressFeedback("button");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	// The keyboard's own progress, 0 closed to 1 open. This is the same value the
	// keyboard is animating with, so the dock moves in lockstep with it.
	const keyboard = useReanimatedKeyboardAnimation();
	// Every docked composer rides the keyboard the same way (see composerDock).
	const dockRise = useComposerDockRise(restingInset, dockRiseOverride);
	const [text, setText] = useState("");
	const [quotes, setQuotes] = useState<ResponseQuote[]>([]);
	// Every one picked here; the draft links those whose words are still in the field, so a restored draft links them again.
	const pickedReferences = useRef<ComposerReference[]>([]);
	// The last send's, which leave the field with its text and come back only with it.
	const sentReferences = useRef<ComposerReference[]>([]);
	const inputRef = useRef<TextInputInstance>(null);
	const pillRef = useRef<ViewInstance>(null);
	const chatFocused = useIsFocused();
	// A blocking request takes the pill's place (requestCard), and the editor
	// would sit over it: it closes, its edits already the composer's. So does a
	// page opened over the chat (a notification's session, say).
	const requestShown = Boolean((request && !requestDismissed) || connector);
	const consumedQuote = useRef<string | undefined>(undefined);
	const [draftLoaded, setDraftLoaded] = useState(false);
	// Undefined until the field reports a selection: text set from outside (a
	// restored draft, a transcript) leaves the native caret at its end without
	// a selection event, so an unknown caret reads as the end of the text.
	const [cursor, setCursor] = useState<number>();
	const fieldSelection = useRef<{ start: number; end: number }>(undefined);
	// Every change to the draft or its caret (typing, dictation, a mention, the
	// clear after a send) reaches a shared session's composer lease.
	const draftChange = useRef(onDraftChange);
	draftChange.current = onDraftChange;
	useEffect(() => { draftChange.current?.(text, cursor); }, [text, cursor]);
	// Not component state: an Android pick can resolve after this composer has
	// unmounted (see composerAttachments.ts).
	const attachmentKey = machine ? `${machine}.${sessionId}` : sessionId;
	const { items: attachments, notice: attachmentNotice } = useComposerAttachments(attachmentKey);
	const preparing = attachments.some((item) => item.kind === "preparing");
	const trayItems = useMemo(() => composerTrayItems(attachments), [attachments]);
	const dismissAttachmentNotice = useCallback(() => updateComposerAttachments(attachmentKey, (current) => current.notice ? { items: current.items } : current), [attachmentKey]);
	const [localError, setLocalError] = useState<string>();
	const [cleanup, setCleanup] = useState<{ id: string; attempt: number; failed: boolean }>();
	const savingDraft = cleanup && cleanup.id === completedRetry?.id ? cleanup : undefined;
	const cleanupAttempt = savingDraft?.attempt ?? 0;
	// An empty match means there are restored pastes but the old send also had other files.
	const checkPastes = completedRetry?.pastedIds?.length === 0 && !cleanupAttempt;
	const [submitting, setSubmitting] = useState(false);
	const [focused, setFocused] = useState(false);
	// Three lines or more: the pill offers the full-screen editor.
	const [draftLong, onFieldLayout] = useComposerDraftLong(fieldSize.field.minHeight);
	const editor = useComposerEditor({ inputRef, pillRef, allowed: chatFocused && !requestShown, onCursor: setCursor });
	// Return on a hardware keyboard: typing carries on in the field after the send.
	const keyboardSend = useKeyboardSendRefocus(inputRef, submitting);
	const { settle, blurred } = useSettledField(inputRef);
	const [promotingQueuedTurnId, setPromotingQueuedTurnId] = useState<string>();
	const [cancellingQueuedTurnId, setCancellingQueuedTurnId] = useState<string>();
	const [hiddenQueuedTurnIds, setHiddenQueuedTurnIds] = useState<Set<string>>(() => new Set());
	const active = Boolean(activeTurn(snapshot));
	// A send now would wait in the queue: nothing shows it until the daemon has it.
	const sendWaits = sendWaitsInQueue(snapshot);
	const queuedMessages = useMemo(() => queuedConversationMessages(snapshot, openingTurnId), [openingTurnId, snapshot]);
	const visibleQueuedMessages = useMemo(() => queuedMessages.filter((entry) => !hiddenQueuedTurnIds.has(entry.turnId)), [hiddenQueuedTurnIds, queuedMessages]);
	// Absent below 70%: a permanent token gauge is chrome nobody reads.
	const contextMeter = contextMeterModel(snapshot.usage);
	// Absent below 75% of the account's usage limit, for the same reason.
	const quotaChip = quotaChipModel(snapshot.rateLimits);
	// A blocking question is the next thing to do, so it takes the input's place
	// rather than pointing at a card somewhere up the timeline.
	const requestCard = (request && !requestDismissed ? (
		<RequestCard
			key={request.sequence}
			model={request}
			growth={fieldGrowth}
			glide={cardGlide}
			onDecide={onRequestDecide}
			onResolveInput={onRequestResolveInput}
			onShow={onShowRequest}
			onDismiss={onDismissRequest}
		/>
	) : null) ?? (connector ? (
		<ConnectorRequestCard
			key={connector.model.kind === "request" ? connector.model.view.id : `${connector.model.kind}:${connector.model.key}`}
			model={connector.model}
			actions={connector.actions}
			growth={fieldGrowth}
			glide={cardGlide}
			onDismiss={connector.onDismiss}
		/>
	) : null);
	const canSteer = snapshot.capabilities?.includes("steer") && !steerUnavailable && active;
	const canEmbedFiles = snapshot.capabilities?.includes("embedded_context");
	// iOS sizes the field by its old text when code sets a new one; an empty prop change measures it again.
	const [fieldRemeasure, setFieldRemeasure] = useState(0);
	const heard = useRef("");
	const keepSpoken = useCallback((spoken: string) => {
		heard.current = "";
		setText((old) => withSpoken(old, spoken));
		setCursor(undefined);
	}, []);
	const typedOver = useRef(false);
	const voice = useVoiceInput({ onTranscript: useCallback((spoken: string) => {
		if (!typedOver.current) keepSpoken(spoken);
	}, [keepSpoken]) });
	const hasDraft = Boolean(text.trim() || quotes.length);
	/** A reply says something of its own; quotes alone can go as context. */
	const onlyReplies = !text.trim() && quotes.length > 0 && quotes.every((quote) => isReplyId(quote.source?.id));
	const listening = voice.state === "starting" || voice.state === "recording";
	const transcribing = voice.state === "transcribing";
	const dictating = listening || transcribing;
	// Started from the mic beside send: the words show in the field and the waveform takes the controls row.
	const [inlineStarted, setInlineStarted] = useState(false);
	const inlineDictation = inlineStarted && dictating;
	const slimDictation = dictating && !inlineStarted;
	const finishingInline = useRef(false);
	const spoken = inlineDictation && !typedOver.current ? voice.partial : "";
	const shownText = spoken ? withSpoken(text, spoken) : text;
	useLayoutEffect(() => {
		if (spoken) heard.current = spoken;
		if (inlineStarted && !dictating) {
			// Cut short (backgrounded, a recogniser error), the words on screen stay.
			if (heard.current && !typedOver.current) keepSpoken(heard.current);
			heard.current = "";
			typedOver.current = false;
			setInlineStarted(false);
		}
	}, [inlineStarted, dictating, spoken, keepSpoken]);
	const latestShown = useRef(shownText);
	latestShown.current = shownText;
	const followedEnd = useRef<number>(undefined);
	const placedCaret = useRef<{ start: number; end: number }>(undefined);
	useLayoutEffect(() => {
		if (!inlineStarted) {
			followedEnd.current = placedCaret.current = undefined;
			return;
		}
		if (typedOver.current) return;
		if (followedEnd.current !== undefined) {
			followedEnd.current = Math.min(followedEnd.current, shownText.length);
			// Read before the new text lands: iOS shifts the caret by what was added.
			if (fieldSelection.current && fieldSelection.current.start < followedEnd.current) placedCaret.current ??= fieldSelection.current;
		}
		const scheduledAt = fieldSelection.current;
		const frame = requestAnimationFrame(() => {
			if (typedOver.current) return;
			// Android also reports the shift from setting the text, which would pass for a tap.
			if (Platform.OS === "ios" && fieldSelection.current !== scheduledAt) placedCaret.current = fieldSelection.current;
			setFieldRemeasure((n) => n + 1);
			// A full field scrolls to its caret, not to text set from code.
			const end = latestShown.current.length;
			const caret = placedCaret.current ?? { start: end, end };
			placedCaret.current = undefined;
			followedEnd.current = end;
			fieldSelection.current = caret;
			inputRef.current?.setSelection?.(Math.min(caret.start, end), Math.min(caret.end, end));
		});
		return () => cancelAnimationFrame(frame);
	}, [inlineStarted, shownText]);
	// Collapsed, the composer is a slim pill under the session's chips. Writing
	// grows it into a card that adds the turn settings between attach and the
	// round button, and it stays open while anything waits to be sent. While the
	// mic is open it is the slim pill again with only the waveform and the stop
	// button, so the trace gets the whole width.
	// `keyboardSend.holding` keeps it open through a hardware-Return send, while the
	// draft has cleared and the field has yet to get its focus back.
	const expanded = !slimDictation && (inlineDictation || focused || keyboardSend.holding || hasDraft || attachments.length > 0);
	// 0 collapsed, 1 open. Everything that changes as the pill opens reads it, so
	// the row, the field's insets and the settings move as one.
	const reduceMotion = useReducedMotion();
	const openness = useSharedValue(expanded ? 1 : 0);
	// 1 while the mic is open: the attach button is gone and the field reaches the pill's leading edge.
	const micOpen = useSharedValue(slimDictation ? 1 : 0);
	useEffect(() => {
		micOpen.value = withTiming(slimDictation ? 1 : 0, { duration: reduceMotion ? 0 : COMPOSER_FADE_MS });
	}, [slimDictation, micOpen, reduceMotion]);
	useEffect(() => { onExpandedChange?.(expanded); }, [expanded, onExpandedChange]);
	useEffect(() => {
		openness.value = reduceMotion ? withTiming(expanded ? 1 : 0, { duration: 0 }) : withSpring(expanded ? 1 : 0, COMPOSER_SPRING);
	}, [expanded, openness, reduceMotion]);
	// How open the pill is drawn: its spring, or the keyboard's progress when
	// further along, so it opens with the keys rather than once JS hears of the
	// focus. Each worklet reads the shared values itself: Reanimated tracks only
	// the values a worklet reads directly.
	const rideKeyboard = !slimDictation;
	const shownOpenness = (open: number, keyboardProgress: number, closingWithKeyboard: boolean) => {
		"worklet";
		if (!rideKeyboard) return open;
		const ride = dockRiseOverride ?? keyboardProgress;
		return closingWithKeyboard ? ride : Math.max(open, ride);
	};
	// A tap on the conversation blurs the field and closes the keyboard; the
	// pill, open only for that focus, closes with the keys rather than on a
	// spring that waits for the blur to reach JS. Nothing else may hold it open.
	const { closedByBlur } = useKeyboardMotion();
	const { input: focusedInput } = useReanimatedFocusedInput();
	const held = !slimDictation && (inlineDictation || keyboardSend.holding || hasDraft || attachments.length > 0);
	useComposerDraftSignal(reportsDraft ? config : null, sessionId, hasDraft || attachments.length > 0);
	const heldOpen = useSharedValue(held);
	useEffect(() => { heldOpen.value = held; }, [held, heldOpen]);
	// An orchestrator has no Stop, as on the desktop: a message reaches it while it works.
	const direct = Boolean(useOrchestratorChat().face);
	// A message that switches its agent waits its turn.
	const directSteer = direct && !otherAgents?.pending?.harness;
	const primaryAction = composerPrimaryAction({ stoppable: active && !direct && Boolean(onInterrupt), hasDraft, hasAttachments: attachments.length > 0 });
	const references = useMemo(() => shownReferences(text, pickedReferences.current), [text]);
	const mentionsBot = useMemo(() => mentionedBots(withReferenceLinks(text, pickedReferences.current), bots).length > 0, [bots, text]);
	const steerEligible = Boolean(canSteer && hasDraft && attachments.length === 0 && quotes.length === 0 && !mentionsBot);
	const deliveryPresentation = composerDeliveryPresentation({ active, canSteer: Boolean(canSteer && quotes.length === 0), canSteerQueued: Boolean(onPromoteQueuedTurn), hasDraft, hasAttachments: attachments.length > 0, idlePlaceholder, direct: directSteer });
	const sendLabel = (active || starting) && !(directSteer && steerEligible) ? "Queue message" : "Send message";
	const agentStopped = snapshot.controller.state === "stopped";
	const stopped = agentStopped && !wakesOnSend;
	const draftKey = machine ? `ao.chat.draft.${machine}.${sessionId}` : null;
	const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pickerGate = useRef(createRequestGate()).current;
	const latestQuotes = useRef(quotes);
	latestQuotes.current = quotes;
	const latestText = useRef(text);
	const latestCursor = useRef(cursor);
	latestText.current = text;
	latestCursor.current = cursor;
	useEffect(() => {
		if (!quoteRequest || consumedQuote.current === quoteRequest.id) return;
		consumedQuote.current = quoteRequest.id;
		// A message answers one other, so a new reply takes the last one's place.
		const kept = isReplyId(quoteRequest.source?.id) ? latestQuotes.current.filter((quote) => !isReplyId(quote.source?.id)) : latestQuotes.current;
		const next = [...kept, { id: quoteRequest.id, text: quoteRequest.text, source: quoteRequest.source }];
		latestQuotes.current = next;
		setQuotes(next);
		onQuoteHandled?.(quoteRequest.id);
		haptics.select();
		requestAnimationFrame(() => inputRef.current?.focus());
	}, [quoteRequest, onQuoteHandled]);
	useEffect(() => () => pickerGate.invalidate(), [pickerGate]);
	useEffect(() => {
		const queuedIds = new Set(queuedMessages.map((entry) => entry.turnId));
		setHiddenQueuedTurnIds((current) => {
			const next = new Set([...current].filter((id) => queuedIds.has(id)));
			return next.size === current.size ? current : next;
		});
	}, [queuedMessages]);

	useEffect(() => {
		if (!draftKey) return;
		let mounted = true;
		void AsyncStorage.getItem(draftKey)
			.then((value) => {
				if (!mounted) return;
				const draft = decodeResponseDraft(value);
				// The stored copy of a send still in flight is not a draft (see `sendsInFlight`).
				const sending = draft.text === sendsInFlight.get(draftKey);
				const text = sending ? "" : draft.text;
				if (sending) sentReferences.current = draft.references ?? [];
				// Text typed before the read finished wins, and so does its caret.
				if (!latestText.current) {
					setCursor(undefined);
					if (!sending) pickedReferences.current = [...(draft.references ?? []), ...pickedReferences.current];
				}
				setText((current) => current || text);
				setQuotes((current) => {
					const answers = current.some((quote) => isReplyId(quote.source?.id));
					return [...draft.quotes.filter((quote) => !current.some((item) => item.id === quote.id) && !(answers && isReplyId(quote.source?.id))), ...current];
				});
			})
			.catch(() => {})
			.then(() => restorePastedText(attachmentKey))
			.catch(() => {})
			.finally(() => { if (mounted) setDraftLoaded(true); });
		return () => { mounted = false; };
	}, [attachmentKey, draftKey]);
	// A send this conversation's composer made, in this one or one since closed, failed: its text comes back.
	useEffect(() => {
		if (!draftKey) return;
		const restore = (sent: string, references: ComposerReference[]) => {
			if (latestText.current) return;
			pickedReferences.current = references;
			latestText.current = sent;
			setText(sent);
		};
		const listeners = failedSendListeners.get(draftKey) ?? new Set();
		failedSendListeners.set(draftKey, listeners);
		listeners.add(restore);
		return () => {
			listeners.delete(restore);
			if (!listeners.size) failedSendListeners.delete(draftKey);
		};
	}, [draftKey]);
	// Whether the field has held anything since a send emptied it (or since it opened).
	const heldSinceSend = useRef(false);
	useEffect(() => {
		if (text || quotes.length) heldSinceSend.current = true;
		if (!draftKey || !draftLoaded) return;
		// The field emptied by a send in flight is not a draft: saving it would
		// drop the stored message, and a send that then fails with the
		// conversation closed would leave nothing to restore. The send removes it
		// once it lands. A draft typed since and cleared again is saved as cleared.
		if (sendsInFlight.has(draftKey) && !text && quotes.length === 0 && !heldSinceSend.current) return;
		draftTimer.current = setTimeout(() => {
			const value = encodeResponseDraft(text, quotes, pickedReferences.current);
			void afterDraftWrites(draftKey, () => value ? AsyncStorage.setItem(draftKey, value) : AsyncStorage.removeItem(draftKey)).catch(() => {});
		}, 250);
		return () => { if (draftTimer.current) clearTimeout(draftTimer.current); };
	}, [draftKey, draftLoaded, text, quotes]);
	useEffect(() => {
		if (resumedSwitch) keepUltracode.current(resumedSwitch.ultracode);
	}, [resumedSwitch]);
	useEffect(() => {
		// The switch already landed, even when the user still needs to check the tray.
		if (completedRetry?.switchUltracode !== undefined) keepUltracode.current(completedRetry.switchUltracode);
	}, [completedRetry?.id, completedRetry?.switchUltracode]);
	useEffect(() => {
		if (!completedRetry || checkPastes || (draftKey && !draftLoaded)) return;
		const savingPastes = forgetRetriedAttachments(attachmentKey, completedRetry.id, completedRetry.pastedIds);
		if (draftTimer.current) clearTimeout(draftTimer.current);
		const current = latestText.current;
		const currentQuotes = latestQuotes.current;
		// A second try only saves the current draft. Even identical text may have been typed again.
		const matches = !cleanupAttempt && !readComposerAttachments(attachmentKey).items.length && currentQuotes.every((quote) => isChatExcerpt({ ...quote.source, text: quote.text })) && isSentDraft(completedRetry.draftText, responseReplyText(current, currentQuotes), responseExcerpts(currentQuotes));
		if (matches) {
			pickedReferences.current = [];
			latestText.current = "";
			setText("");
			latestQuotes.current = [];
			setQuotes([]);
		}
		void (async () => {
			await Promise.all([
				savingPastes,
				draftKey && afterDraftWrites(draftKey, () => matches ? AsyncStorage.removeItem(draftKey) : AsyncStorage.setItem(draftKey, encodeResponseDraft(current, currentQuotes, pickedReferences.current))),
			]);
			await onAcknowledgeSend(completedRetry.id);
		})().catch(() => setCleanup({ id: completedRetry.id, attempt: cleanupAttempt, failed: true }));
	}, [completedRetry, draftKey, draftLoaded, onAcknowledgeSend, attachmentKey, cleanupAttempt, checkPastes]);
	// Discarding an uncertain send from its banner gives its text back to edit,
	// unless something was typed since.
	const restoredDiscard = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!discardedSend || restoredDiscard.current === discardedSend.id) return;
		restoredDiscard.current = discardedSend.id;
		if (latestText.current || latestQuotes.current.length) return;
		pickedReferences.current = sentReferences.current;
		latestText.current = discardedSend.text;
		setText(discardedSend.text);
	}, [discardedSend]);


	// Whether a send can start now. Hardware Return is taken only then; otherwise it
	// stays the field's and inserts a newline, rather than being caught and dropped.
	const canSubmit = !preparing && !submitting && !pending && !completedRetry && !disabled && !(draftKey && !draftLoaded);
	// Down, the machine's state outranks the agent's: what the chat last heard
	// from the agent ("stopped") is as old as everything else on the page.
	const machineDown = machineState?.kind === "unreachable" || machineState?.kind === "offline";
	// The same as of the latest render, read by submit: a send deferred until the
	// field blurs (settle) can run after the machine went down.
	const latestMachineDown = useRef(machineDown);
	latestMachineDown.current = machineDown;
	// Claude Code's Ultracode, switched on over the effort slider: each message asks for it.
	const ultracodeOn = useRef<() => boolean>(() => false);
	// Sets the conversation's Ultracode once a switch lands.
	const keepUltracode = useRef<(on: boolean) => void>(() => {});
	// The agent a message goes to: the one running, or a switch picked to run
	// with it, and whether that switch asks for Ultracode.
	const receiving = useRef({ harness: snapshot.harness, switchTo: otherAgents?.pending?.harness, switchUltracode: Boolean(otherAgents?.pending?.ultracode) });
	receiving.current = { harness: snapshot.harness, switchTo: otherAgents?.pending?.harness, switchUltracode: Boolean(otherAgents?.pending?.ultracode) };
	const submit = useCallback(async (intent: ComposerDeliveryIntent = "send", from: "button" | "keyboard" = "button") => {
		if (!canSubmit || latestMachineDown.current) return;
		if (readComposerAttachments(attachmentKey).items.some((item) => item.kind === "preparing")) return;
		const text = latestText.current;
		const trimmed = responseReplyText(text, quotes);
		if (!trimmed && attachments.length === 0) return;
		const references = pickedReferences.current;
		const outgoing = withReferenceLinks(trimmed, references);
		const mentions = mentionedBots(outgoing, bots).length > 0;
		if (mentions && (attachments.length > 0 || quotes.length > 0)) {
			setLocalError(BOT_MENTION_FILES_COPY);
			haptics.error();
			return;
		}
		// This send owns these attachments and no others: it can finish after the
		// conversation was left and reopened, and the new composer may have added more.
		const sentKey = attachmentKey;
		const sent = new Set(attachments.map((item) => item.id));
		// Dismissed on the tap, not after the send lands. Waiting for the request
		// tied the keyboard's exit to the network, so it dropped whenever the
		// answer arrived — which read as the keyboard being taken away mid-sentence.
		// Return on a hardware keyboard keeps the field: the next message is typed
		// straight after, as at a desk.
		if (from === "keyboard") keyboardSend.begin();
		else Keyboard.dismiss();
		onSendStart?.(from !== "keyboard");
		setLocalError(undefined);
		dismissAttachmentNotice();
		setSubmitting(true);
		if (draftTimer.current) clearTimeout(draftTimer.current);
		// A steer stays with the agent running now, so a message that switches it waits its turn.
		const route = mentions ? "send" : composerDeliveryRoute(intent, steerEligible, direct && !receiving.current.switchTo);
		// A plain message leaves the field the moment it is sent, as the
		// conversation shows it at once (ChatTimeline's optimistic message); a send
		// that fails puts it back. One with files or quotes stays until it lands,
		// and so does one that waits in the queue, which nothing shows until then.
		const clearedAtSend = attachments.length === 0 && quotes.length === 0 && (route === "steer" || !sendWaits);
		sentReferences.current = references;
		if (clearedAtSend) {
			if (draftKey) sendsInFlight.set(draftKey, text);
			pickedReferences.current = [];
			heldSinceSend.current = false;
			latestText.current = "";
			setText("");
			setCursor(undefined);
		}
		try {
			// Submission cancels the debounce; persist before a preflight can reject.
			if (draftKey) {
				await afterDraftWrites(draftKey, () => AsyncStorage.setItem(draftKey, encodeResponseDraft(text, quotes, references)));
			}
			const excerpts = responseExcerpts(quotes);
			const images = attachments.filter((item): item is Extract<Attachment, { kind: "image" }> => item.kind === "image").map((item) => item.image);
			const resources = attachments.filter((item): item is Extract<Attachment, { kind: "resource" }> => item.kind === "resource").map((item) => item.resource);
			// With Ultracode's prefix or a reference's link added, the draft as typed goes too: a retry's
			// completion matches the composer against it, exactly.
			// Ultracode is Claude Code's. A send that switches the chat goes to the
			// agent picked, and asks for Ultracode as picked for that switch
			// (desktop's pendingSwitch.ultracode): a switch to another agent never
			// gets a prefix nobody typed. A steer stays with the agent running now.
			const { harness: running, switchTo, switchUltracode } = receiving.current;
			const switching = route === "steer" ? undefined : switchTo;
			const asksUltracode = switching
				? switching === ULTRACODE_HARNESS && switchUltracode && !cloud
				: running === ULTRACODE_HARNESS && ultracodeOn.current();
			const sentText = asksUltracode ? withUltracode(outgoing) : outgoing;
			const typed: [] | [string] = sentText === trimmed ? [] : [trimmed];
			const id = route === "steer"
				? await (direct && !switchTo ? onSteer(sentText, typed[0], true) : onSteer(sentText, ...typed))
				: await onSend(sentText, images.length ? images : undefined, resources.length ? resources : undefined, excerpts.length ? excerpts : undefined, ...typed);
			// The switch landed: Ultracode stays as picked for it for the messages
			// after it, off for any agent but Claude Code, as desktop's switched()
			// leaves it.
			if (switching) keepUltracode.current(asksUltracode);
			if (draftKey) {
				const current = latestText.current;
				const currentQuotes = latestQuotes.current;
				const unchanged = (clearedAtSend ? current === "" : current === text) && currentQuotes === quotes;
				const sentDraft = encodeResponseDraft(text, quotes, references);
				await afterDraftWrites(draftKey, async () => {
					if (await AsyncStorage.getItem(draftKey) !== sentDraft) return;
					if (!unchanged) return AsyncStorage.setItem(draftKey, encodeResponseDraft(current, currentQuotes, pickedReferences.current));
					await AsyncStorage.removeItem(draftKey);
				});
			}
			await onAcknowledgeSend(id);
			if (!clearedAtSend && latestText.current === text && latestQuotes.current === quotes) {
				pickedReferences.current = [];
				latestText.current = "";
				setText("");
				latestQuotes.current = [];
				setQuotes([]);
			}
			forgetComposerAttachments(sentKey, sent);
			haptics.success();
		} catch (cause) {
			// A send the daemon may have taken stays with its banner, whose Retry
			// resends it under the same key and whose Discard gives the text back.
			// Restoring it here as well offered a second way to send it, and one
			// sent from the field after a Discard could arrive twice.
			if (clearedAtSend && deliveryUncertain(cause)) {
				if (draftKey) {
					const sentDraft = encodeResponseDraft(text, quotes, references);
					await afterDraftWrites(draftKey, async () => {
						if (await AsyncStorage.getItem(draftKey) === sentDraft) await AsyncStorage.removeItem(draftKey);
					}).catch(() => {});
				}
			} else if (clearedAtSend && draftKey) {
				// Unless something new was typed meanwhile; a composer opened since gets it instead.
				// Only this send's entry: a composer opened since may have one in flight.
				if (sendsInFlight.get(draftKey) === text) sendsInFlight.delete(draftKey);
				sendFailed(draftKey, text, references);
			} else if (clearedAtSend && latestText.current === "") {
				pickedReferences.current = references;
				latestText.current = text;
				setText(text);
			}
			// A send that left the field is held by its banner, with Retry and
			// Discard: saying it here too showed the same error twice. One with
			// files is still here, and Send goes again (failedSendBanner).
			if (!deliveryUncertain(cause)) setLocalError(userFacingError(cause));
			else if (!clearedAtSend) setLocalError(`${userFacingError(cause)} ${SEND_AGAIN_COPY}`);
			haptics.error();
		} finally {
			if (clearedAtSend && draftKey && sendsInFlight.get(draftKey) === text) sendsInFlight.delete(draftKey);
			setSubmitting(false);
		}
	}, [quotes, attachments, steerEligible, direct, sendWaits, onSteer, onSend, onSendStart, onAcknowledgeSend, draftKey, canSubmit, keyboardSend.begin, attachmentKey, dismissAttachmentNotice, cloud, bots]);
	// The full-screen editor sends long after it opened: it calls the send that
	// matches the draft as it is then, not as it was when the editor opened.
	const latestSubmit = useRef(submit);
	latestSubmit.current = submit;

	// Pasting is a way to attach too, so it follows the same gate as the menu.
	const attachOff = stopped || machineDown || submitting || Boolean(attachmentsUnavailable);
	const pasteLayout = useImagePaste(attachOff ? null : (assets, overflow) => {
		setLocalError(undefined);
		if (attachComposerImages(attachmentKey, assets, overflow)) haptics.tap();
	});
	// The full-screen editor is where long text is worked on, so there it stays text.
	const takeTyped = (value: string) => {
		watchFieldBriefly();
		// Before the draft is read back its files are not counted, so a long paste stays text.
		const paste = attachOff || (draftKey && !draftLoaded) || !(canEmbedFiles || fileUploads) ? undefined : longPasteIn(latestText.current, value, fieldSelection.current);
		const file = paste && pastedTextAttachment(paste.pasted, readComposerAttachments(attachmentKey).items, fileUploads?.maxBytes ?? MAX_EMBEDDED_FILE_BYTES);
		const next = paste && file ? paste.rest : value;
		if (file) {
			updateComposerAttachments(attachmentKey, (current) => ({ items: [...current.items, file], notice: current.notice }));
			haptics.tap();
		}
		latestText.current = next;
		setText(next);
	};
	const takeField = (value: string) => {
		if (!inlineDictation) return takeTyped(value);
		if (value === shownText) return;
		typedOver.current = true;
		latestText.current = shownText;
		takeTyped(value);
		finishInline();
	};
	const finishInline = () => {
		if (finishingInline.current) return;
		finishingInline.current = true;
		voice.toggleLatched();
	};
	const addImage = async () => {
		// Captured now: the pick can outlive this composer, and the stored list may
		// have changed while the picker was open.
		const key = attachmentKey;
		const currentScope = attachmentScope(key);
		setLocalError(undefined);
		dismissAttachmentNotice();
		try {
			const { picked, previewed } = await pickWithPreviews({ mediaTypes: ["images"], base64: true, quality: 0.82, allowsMultipleSelection: true, selectionLimit: 4 }, (assets) => {
				if (currentScope()) attachComposerImages(key, assets);
			});
			if (!picked.canceled && !previewed && currentScope()) attachComposerImages(key, picked.assets);
		} catch (cause) {
			const notice = userFacingError(cause, "Couldn't open your photo library.");
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: current.items, notice }));
		}
	};
	const addFile = async () => {
		if (fileUploads) return addUploadFile(fileUploads.maxBytes);
		const key = attachmentKey;
		const currentScope = attachmentScope(key);
		setLocalError(undefined);
		dismissAttachmentNotice();
		try {
			// Inside the try: a picker that fails says so rather than rejecting unseen.
			const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true, type: ["text/*", "application/json", "application/xml", "application/yaml"] });
			if (result.canceled || !currentScope()) return;
			const existing = readComposerAttachments(key).items.length;
			const added: Attachment[] = [];
			for (const asset of result.assets) {
				if (existing + added.length >= MAX_ATTACHMENTS) throw new Error(`You can attach up to ${MAX_ATTACHMENTS} items.`);
				if ((asset.size ?? 0) > MAX_EMBEDDED_FILE_BYTES) throw new Error(`${asset.name} is larger than 500 KB. Reference a worktree file with @ instead.`);
				const body = await fetch(asset.uri).then((response) => response.text());
				const bytes = new TextEncoder().encode(body).byteLength;
				if (bytes > MAX_EMBEDDED_FILE_BYTES) throw new Error(`${asset.name} is too large to embed. Reference a worktree file with @ instead.`);
				added.push({ id: `${asset.uri}-${Date.now()}`, kind: "resource", name: asset.name, bytes, resource: { uri: `mobile-attachment://${encodeURIComponent(asset.name)}`, name: asset.name, mimeType: asset.mimeType || "text/plain", text: body } });
			}
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: [...current.items, ...added], notice: current.notice }));
		} catch (cause) {
			const notice = userFacingError(cause);
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: current.items, notice }));
		}
	};

	// Any file, kept as a local copy and uploaded with the message (see `fileUploads`).
	const addUploadFile = async (maxBytes: number) => {
		const key = attachmentKey;
		const currentScope = attachmentScope(key);
		setLocalError(undefined);
		dismissAttachmentNotice();
		try {
			await attachUploadFiles(key, maxBytes);
		} catch (cause) {
			const notice = userFacingError(cause);
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: current.items, notice }));
		}
	};

	// `/` at the start of the message or `@` after a space lists skills or
	// worktree files over the composer. The field keeps focus, so what follows
	// the sigil is the filter; a choice replaces the token, and the caret leaving
	// it (a space, a deleted sigil) closes the list.
	// Only while the field has focus: with the keyboard down a list over the
	// composer would answer a question nobody is asking.
	const suggestion = useMemo(() => focused && !inlineDictation ? findComposerSuggestion(text, cursor) : undefined, [cursor, focused, inlineDictation, text]);
	const suggestionKind = suggestion?.kind;
	const mentioning = suggestionKind === "files";
	const [candidates, setCandidates] = useState<ReferenceCandidates>();
	const [openLevel, setOpenLevel] = useState<MentionLevel>();
	const bareMention = mentioning && !suggestion?.query;
	useLayoutEffect(() => { setCandidates(mentioning ? onReferences?.() : undefined); }, [mentioning, onReferences]);
	useEffect(() => { if (!bareMention) setOpenLevel(undefined); }, [bareMention]);
	// A bare `@` with nothing to offer but files lists them at once.
	const menu = bareMention && onReferences ? candidates ?? NO_CANDIDATES : undefined;
	const grouped = Boolean(menu && (!candidates || bots || candidates.sessions.length || candidates.pullRequests.length));
	const level = grouped ? openLevel : undefined;
	const levelKey = level ? `${level.group}:${level.group === "files" ? level.folder : ""}` : undefined;
	// The file list can hold thousands of paths: it is read once the menu needs it, not for a bare `@`.
	const filesAsked = useRef(false);
	if (!mentioning) filesAsked.current = false;
	else if (!grouped || level?.group === "files") filesAsked.current = true;
	const catalogKind = mentioning && !filesAsked.current ? undefined : suggestionKind;
	const [loadedSkills, setLoadedSkills] = useState<ChatSkill[]>();
	const [loadedFiles, setLoadedFiles] = useState<{ paths: string[]; truncated: boolean }>();
	const [loadingSuggestions, setLoadingSuggestions] = useState<ComposerSuggestion["kind"]>();
	// The loaders change identity whenever their results land; the list should
	// reload when it opens, not every time a load settles.
	const loaders = useRef({ onLoadSkills, onLoadFiles });
	loaders.current = { onLoadSkills, onLoadFiles };
	// Files still on the way as `@` is typed join below what is shown, so no row moves under a finger.
	const filesLate = useRef(false);
	if (!mentioning) filesLate.current = !(loadedFiles?.paths ?? filePaths).length;
	useEffect(() => {
		if (!catalogKind) {
			pickerGate.invalidate();
			setLoadingSuggestions(undefined);
			return;
		}
		const request = pickerGate.begin();
		setLoadingSuggestions(catalogKind);
		const load = catalogKind === "skills"
			? loaders.current.onLoadSkills().then((next) => { if (pickerGate.isCurrent(request)) setLoadedSkills(next); })
			: loaders.current.onLoadFiles().then((next) => { if (pickerGate.isCurrent(request)) setLoadedFiles(next); });
		// A failed reload drops the earlier result rather than keep it over the
		// current `skills`/`filePaths`, which may be newer.
		void load
			.catch(() => {
				if (!pickerGate.isCurrent(request)) return;
				if (catalogKind === "skills") setLoadedSkills(undefined);
				else setLoadedFiles(undefined);
			})
			.finally(() => { if (pickerGate.isCurrent(request)) setLoadingSuggestions(undefined); });
	}, [pickerGate, catalogKind]);
	const suggestionItems = useMemo(() => {
		if (!suggestion) return undefined;
		if (suggestion.kind === "skills") {
			const known = loadedSkills ?? skills;
			return !known.length && loadingSuggestions === "skills" ? undefined : rankComposerCatalog({ kind: "skills", skills: known }, suggestion.query);
		}
		const known = loadedFiles?.paths ?? filePaths;
		const paths = known.length || (loadedFiles && loadingSuggestions !== "files") ? known : undefined;
		if (grouped) return mentionMenu({ bots, candidates: menu ?? NO_CANDIDATES, files: paths ?? (level && loadingSuggestions !== "files" ? NO_PATHS : undefined), partial: loadedFiles?.truncated ?? filePathsTruncated, level });
		const files = paths ?? (loadingSuggestions === "files" ? undefined : NO_PATHS);
		return rankMentions({ bots, candidates, files: files && rankComposerCatalog({ kind: "files", paths: files }, suggestion.query), filesLate: filesLate.current, query: suggestion.query });
	}, [bots, candidates, filePaths, filePathsTruncated, grouped, level, loadedFiles, loadedSkills, loadingSuggestions, menu, skills, suggestion]);
	// Text that only looks like a trigger (`/usr/bin`, an unknown command) gets
	// no list rather than an empty one in the way.
	const showSuggestions = Boolean(suggestion && !(suggestionItems?.length === 0 && suggestion.query.trim()));
	const selectSuggestion = useCallback((choice: RankedSuggestion) => {
		if (choice.moves) {
			setOpenLevel(choice.moves.to);
			return;
		}
		const trigger = findComposerSuggestion(latestText.current, latestCursor.current);
		if (!trigger) return;
		const reference = choice.reference?.(pickedReferences.current);
		if (reference) pickedReferences.current = [...pickedReferences.current.filter((other) => other.token !== reference.token), reference];
		const words = reference?.token ?? (choice.bot ? `@${choice.value}` : undefined);
		const next = replaceComposerSuggestion(latestText.current, trigger, words ?? choice.value, words !== undefined);
		// After the separator, whether inserted or already there: a caret left
		// against the token would still read as the trigger and keep the list open.
		const tokenEnd = next.length - (latestText.current.length - trigger.end);
		const caret = /\s/.test(next[tokenEnd] ?? "") ? tokenEnd + 1 : tokenEnd;
		latestText.current = next;
		latestCursor.current = caret;
		setText(next);
		setCursor(caret);
	}, []);
	const removeReference = useCallback((reference: ComposerReference) => {
		const next = withoutReference(latestText.current, reference, pickedReferences.current);
		latestText.current = next;
		setText(next);
		setCursor(undefined);
	}, []);
	// A setting picked here shows at once and rides along with later saves (useHeldSettings).
	const heldSettings = useHeldSettings(snapshot, configOptions ?? NO_OPTIONS, onSettings, onConfigOption);
	const settingsProps = { snapshot: heldSettings.snapshot, models, options: heldSettings.options, disabled: disabled || settingsLocked || agentStopped || pending || submitting, onSettings: heldSettings.onSettings, onOption: heldSettings.onOption };
	// Ultracode has no field on the daemon: it is kept per conversation here.
	const effort = useChatEffort({ ...settingsProps, ultracodeKey: machine ? ultracodeKey(machine, sessionId) : null, cloud });
	// Claude's Fast, learned for New task: the model this chat runs offers it,
	// so New task offers the bolt for it; and a task started there with Fast on
	// has it turned on here, once Claude reports it (see learnedFast).
	const fastModelLabel = useMemo(() => (effort.fast ? turnSettingsParts(snapshot, models, configOptions ?? NO_OPTIONS).model : ""), [effort.fast, snapshot, models, configOptions]);
	useEffect(() => {
		if (machine && !cloud && fastModelLabel) void rememberFastModel(machine, snapshot.harness, fastModelLabel);
	}, [machine, cloud, fastModelLabel, snapshot.harness]);
	usePendingFast(machine && !cloud ? fastPendingKey(machine, sessionId) : null, effort.fast, Boolean(configOptions?.length));
	// The agent's settings as it reports them, kept for New task's pickers (chatSettingsTemplate).
	useEffect(() => {
		if (machine && !cloud && configOptions?.length) void rememberChatSettings(machine, snapshot.harness, configOptions);
	}, [machine, cloud, configOptions, snapshot.harness]);
	// Read as the message goes.
	ultracodeOn.current = effort.sendsUltracode;
	keepUltracode.current = effort.keepUltracode;
	// With another agent picked for the next message, the picker shows the mode
	// it will start in, from its own modes, and a pick is the switch's own
	// (desktop's pending switch).
	const pendingAgent = otherAgents?.pending;
	const pendingSwitchPermissions = useMemo(() => {
		if (!pendingAgent || !otherAgents) return undefined;
		if (cloud) return null;
		const pick = otherAgents.onPick;
		return {
			harness: pendingAgent.harness,
			label: otherAgents.agents.find((agent) => agent.id === pendingAgent.harness)?.label ?? pendingAgent.harness,
			approvalMode: pendingAgent.approvalMode,
			modes: otherAgents.pendingPermissionModes,
			onPick: (mode: ApprovalMode) => pick({ ...pendingAgent, approvalMode: mode }),
		};
	}, [pendingAgent, otherAgents, cloud]);
	const permissions = useChatPermissions({ ...settingsProps, pendingSwitch: pendingSwitchPermissions });
	// Busy keeps an open picker up through a save; a lock is no save, and puts them away.
	const effortSlider = effort.slider;
	const permissionSlider = permissions.slider;
	useEffect(() => {
		if (!settingsLocked && chatFocused) return;
		effortSlider.setOpen(false);
		permissionSlider.setOpen(false);
	}, [settingsLocked, chatFocused, effortSlider, permissionSlider]);
	// Fast mode and Ultracode over the slider are the running agent's. With a
	// switch to another agent picked, the next message goes to that one, so
	// they are the switch's own, sent with it as desktop's pending switch has
	// them, and never the running agent's: its Fast mode where its model has
	// one, its Ultracode where it goes to Claude Code on a machine of the
	// user's own.
	const pendingPick = otherAgents?.pending;
	const switchFast = useMemo(() => {
		if (!pendingPick || !otherAgents || !switchOffersFast(pendingPick, otherAgents.fast)) return undefined;
		const pick = otherAgents.onPick;
		return { on: Boolean(pendingPick.fastMode), toggle: () => pick({ ...pendingPick, fastMode: !pendingPick.fastMode || undefined }) };
	}, [pendingPick, otherAgents]);
	const switchUltracode = useMemo(() => {
		if (!pendingPick || !otherAgents || pendingPick.harness !== ULTRACODE_HARNESS || cloud) return undefined;
		const pick = otherAgents.onPick;
		return { on: Boolean(pendingPick.ultracode), toggle: () => pick({ ...pendingPick, ultracode: !pendingPick.ultracode || undefined }) };
	}, [pendingPick, otherAgents, cloud]);
	const effortFast = pendingPick ? switchFast : effort.fast;
	const effortUltracode = pendingPick ? switchUltracode : effort.ultracode;
	// The gauge shows the switches that are on, and opens the slider for them
	// even on a model with no levels.
	const effortToggles = effortGaugeToggles(effortFast, effortUltracode);
	// Fast mode is the effort slider's bolt wherever offered, so the wheels leave it out.
	const modelWheel = useChatModelWheel({ ...settingsProps, otherAgents, fastOnEffort: Boolean(effortFast) });
	const modelSlider = modelWheel.slider;
	useEffect(() => {
		if (!chatFocused) modelSlider.setOpen(false);
	}, [chatFocused, modelSlider]);
	// A picker opened with the keyboard down brings it up with it (useKeysWithPickers).
	const fieldEditable = !stopped && !submitting && !locked;
	useKeysWithPickers(inputRef, [effort.slider, permissions.slider, modelWheel.slider], fieldEditable);
	const overlays = useMemo(() => [effort.slider, permissions.slider, modelWheel.slider], [effort.slider, permissions.slider, modelWheel.slider]);
	// The PR list floats over the composer as the pickers do; each closes the others.
	const prList = usePullRequestPickerOpen(onOpenPullRequest ? pullRequests?.rows.length ?? 0 : 0, Boolean(requestCard));
	// The pill's height for the PR list, read when it opens and as the pill
	// changes while it is up.
	const latestPillHeight = useRef(0);
	const [pillHeight, setPillHeight] = useState<number>();
	useEffect(() => { if (prList.open) setPillHeight(latestPillHeight.current); }, [prList.open]);
	// Typing is a tap outside the slider, the pickers and the list that the
	// keyboard, not the app, hears.
	const closeEffort = effort.close;
	const closePermissions = permissions.close;
	const closePRList = prList.close;
	useEffect(() => { closeEffort(); closePermissions(); }, [text, closeEffort, closePermissions]);
	useEffect(() => { closePRList(); }, [text, closePRList]);
	const { show: showPRList } = prList;
	// The slider and the picker open through their switches: the PR list goes as either does.
	useEffect(() => effort.slider.subscribe(() => { if (effort.slider.isOpen()) closePRList(); }), [effort.slider, closePRList]);
	useEffect(() => permissions.slider.subscribe(() => { if (permissions.slider.isOpen()) closePRList(); }), [permissions.slider, closePRList]);
	useEffect(() => modelWheel.slider.subscribe(() => { if (modelWheel.slider.isOpen()) closePRList(); }), [modelWheel.slider, closePRList]);
	const openPullRequests = () => {
		if (!pullRequests || !onOpenPullRequest) return;
		if (pullRequests.rows.length < 2) return onOpenPullRequest(pullRequests.lead);
		// The keyboard closing is not a tap outside: the list stays up as it goes.
		Keyboard.dismiss();
		closeEffort();
		closePermissions();
		modelWheel.slider.setOpen(false);
		showPRList();
	};
	// The screen's ⋯ menu asks for the list by bumping the request; the value it
	// starts at asks for nothing. Each request is consumed as it is handled, so
	// the PRs or the busy state changing later (a new showPRList) never replays it.
	const handledListRequest = useRef(pullRequestListRequest);
	useEffect(() => {
		if (pullRequestListRequest === undefined || pullRequestListRequest === handledListRequest.current) return;
		handledListRequest.current = pullRequestListRequest;
		closeEffort();
		closePermissions();
		modelWheel.slider.setOpen(false);
		showPRList();
	}, [pullRequestListRequest, closeEffort, closePermissions, modelWheel.slider, showPRList]);
	const machineReconnecting = machineState?.kind === "reconnecting";
	// The placeholder is hidden behind a draft, so a change of state is also said
	// aloud, but only to someone in the chat: it stays mounted under a page opened
	// over it. A change made while covered is said on coming back; one already
	// said is not. The age in the text ticks over every minute, which is no
	// change of state. Queued, so it never cuts off speech already under way.
	const machineKind = machineState?.kind;
	const machineText = machineState?.text;
	const announcedMachineKind = useRef<ComposerMachineState["kind"] | undefined>(undefined);
	useEffect(() => {
		if (!chatFocused || machineKind === announcedMachineKind.current) return;
		announcedMachineKind.current = machineKind;
		if (machineText) AccessibilityInfo?.announceForAccessibilityWithOptions?.(machineText, { queue: true });
	}, [chatFocused, machineKind, machineText]);
	// A request card takes the pill's place, placeholder and Retry with it, so
	// over the card the machine's state is one line of its own.
	const machineNote = requestShown && machineState ? (
		<View style={styles.machineNote} testID="composer-machine-note">
			<FreshnessDot tone={machineState.kind === "unreachable" ? "danger" : machineState.kind === "reconnecting" ? "warning" : "muted"} />
			<Text numberOfLines={2} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.machineNoteText}>{machineState.text}</Text>
			{machineState.kind === "unreachable" && onRetryMachine ? (
				<ConnectionRetry busy={retryingMachine} label="Retry connection" onRetry={onRetryMachine} />
			) : null}
		</View>
	) : null;
	const placeholder = lockedPlaceholder !== undefined ? lockedPlaceholder : machineState ? machineState.text : stopped ? "Agent is stopped" : switchingAccount ? `Switching to ${switchingAccount.slice(0, SWITCHING_NAME_MAX)}…` : queuePlaceholder ?? (startingAgentName ? `${startingAgentName} is starting…` : deliveryPresentation.placeholder);
	const prChip = pullRequests && onOpenPullRequest ? pullRequests : undefined;
	const sendBlocked = Boolean(preparing || disabled || stopped || machineDown || pending || submitting || completedRetry || (draftKey && !draftLoaded));
	const nothingToSend = (!hasDraft || onlyReplies) && attachments.length === 0;
	const send = (intent: ComposerDeliveryIntent, from?: "keyboard") => {
		if (!canSubmit || nothingToSend || machineDown) return;
		settle(() => { void latestSubmit.current(intent, from); });
	};
	// A full touch target around a compact tinted disc, so the controls row keeps
	// its weight while the button meets the platform minimum.
	const steerAction = deliveryPresentation.showSteerAction ? <Pressable
		accessibilityRole="button"
		accessibilityLabel="Steer this turn now"
		accessibilityState={{ disabled: disabled || submitting || pending }}
		disabled={disabled || submitting || pending}
		android_ripple={iconFeedback.android_ripple}
		onPress={() => send("steer")}
		style={({ pressed }) => [styles.steerAction, pressed && iconFeedback.pressed]}
	>
		<View style={styles.steerDisc}><AppSymbol name={steer} size={iconSize.sm} color={t.accent} /></View>
	</Pressable> : null;
	// A long draft opens full screen from the pill's top corner, over the field's
	// first line, where the eye already is; the field keeps that column clear.
	// The expand column is cleared from the first word, so the button showing rewraps nothing.
	const expandColumn = Boolean(shownText.trim()) && !slimDictation;
	const showExpand = draftLong && expandColumn;
	const expandAction = showExpand ? <ComposerExpandButton
		disabled={locked || stopped || submitting || dictating}
		onPress={() => {
			void editor.openEditor({
				initialText: latestText.current,
				placeholder,
				fieldLabel: "Message the agent",
				sendLabel,
				onChange: (value) => { watchFieldBriefly(); latestText.current = value; setText(value); },
				onSend: () => { void latestSubmit.current("send"); },
			});
		}}
	/> : null;
	const attachMenu = <ChatAttachmentMenu disabled={locked || attachOff} canAttachFile={Boolean(canEmbedFiles || fileUploads)} onChoosePhoto={() => void addImage()} onChooseFile={() => void addFile()} />;
	// A denied mic still dictates from here: its tap opens Settings, where the
	// microphone can be turned back on.
	const canDictate = voice.state !== "unavailable";
	const micDenied = voice.state === "denied";
	// One round button that follows the prompt, as on the new-task sheet: it
	// stops the mic while it is open, stops the turn while one runs and nothing
	// is drafted, sends once there is something to send, and otherwise dictates.
	// Dictation here is hands-free (tap, speak, tap again), and it drops the
	// keyboard: the card stays open while the mic is.
	const primary = listening ? "stopDictation" : transcribing ? "transcribing" : primaryAction === "stop" ? "stopTurn" : nothingToSend && canDictate ? "dictate" : "send";
	// A lock that lands mid-dictation still lets the mic be stopped, so what was
	// said is kept in the draft; it only keeps a new dictation from starting.
	const micBlocked = (locked && primary !== "stopDictation") || stopped || submitting;
	const startInlineDictation = () => {
		if (voice.state === "denied") { voice.toggleLatched(); return; }
		if (micBlocked || inlineStarted || dictating) return;
		typedOver.current = false;
		finishingInline.current = false;
		heard.current = "";
		setInlineStarted(true);
		voice.toggleLatched();
	};
	const micAction = canDictate && (primary === "send" || primary === "stopTurn") ? <Pressable
		accessibilityRole="button"
		accessibilityLabel={micDenied ? "Turn on microphone access in Settings" : "Dictate"}
		accessibilityState={{ disabled: micBlocked }}
		disabled={micBlocked}
		android_ripple={iconFeedback.android_ripple}
		onPress={startInlineDictation}
		style={({ pressed }) => [styles.micAction, pressed && iconFeedback.pressed, micBlocked && styles.inactive]}
	>
		<AppSymbol name={micDenied ? "micOff" : "mic"} size={iconSize.md} color={t.textSecondary} />
	</Pressable> : null;
	// Down, the round button checks the machine again instead: a send would only
	// fail a minute later as "delivery uncertain". A dictation already running
	// keeps its stop, so what was said still lands in the draft.
	const retryFace = machineState?.kind === "unreachable" && onRetryMachine && primary !== "stopDictation" && primary !== "transcribing";
	const roundButton = retryFace
		? <Pressable accessibilityRole="button" accessibilityLabel="Retry connection" disabled={retryingMachine} accessibilityState={{ busy: retryingMachine, disabled: retryingMachine }} accessibilityHint={machineState.text} android_ripple={buttonFeedback.android_ripple} onPress={() => { haptics.tap(); onRetryMachine(); }} style={({ pressed }) => [styles.roundTarget, pressed && buttonFeedback.pressed]}><View style={[styles.roundDisc, styles.roundRetry]}>{retryingMachine ? <Spinner size={iconSize.md} color={t.accent} /> : <AppSymbol name="refresh" size={iconSize.md} weight="bold" color={t.accent} />}</View></Pressable>
		: primary === "stopTurn"
		? <Pressable accessibilityRole="button" accessibilityLabel="Stop turn" accessibilityState={{ busy: interrupting, disabled: disabled || interrupting }} disabled={disabled || interrupting} android_ripple={buttonFeedback.android_ripple} onPress={() => { haptics.tap(); onInterrupt?.(); }} style={({ pressed }) => [styles.roundTarget, pressed && buttonFeedback.pressed, (disabled || interrupting) && styles.inactive]}><View style={[styles.roundDisc, styles.roundStop]}>{interrupting ? <ActivityIndicator size="small" color={t.textPrimary} /> : <AppSymbol name="stop" size={iconSize.xs} weight="bold" color={t.textPrimary} />}</View></Pressable>
		: primary === "send"
			? <Pressable accessibilityRole="button" accessibilityLabel={sendLabel} accessibilityState={{ disabled: sendBlocked }} disabled={sendBlocked || nothingToSend} android_ripple={sendFeedback.android_ripple} onPress={() => send("send")} style={({ pressed }) => [styles.roundTarget, pressed && sendFeedback.pressed, (sendBlocked || nothingToSend) && styles.inactive]}><View style={[styles.roundDisc, styles.roundAccent]}>{!resolvingSend && (pending || submitting) ? <ActivityIndicator size="small" color={t.onAccent} /> : <AppSymbol name="send" size={iconSize.sm} weight="bold" color={t.onAccent} />}</View></Pressable>
			: <Pressable
				accessibilityRole="button"
				accessibilityLabel={primary === "stopDictation" ? "Stop dictating" : primary === "transcribing" ? "Transcribing" : micDenied ? "Turn on microphone access in Settings" : "Dictate a message"}
				accessibilityState={{ disabled: micBlocked || transcribing, busy: transcribing }}
				disabled={micBlocked || transcribing}
				android_ripple={sendFeedback.android_ripple}
				onPress={() => { if (inlineDictation) { finishInline(); return; } if (primary === "dictate") Keyboard.dismiss(); voice.toggleLatched(); }}
				style={({ pressed }) => [styles.roundTarget, pressed && sendFeedback.pressed, micBlocked && styles.inactive]}
			>
				<View style={[styles.roundDisc, primary === "stopDictation" ? styles.dictating : styles.roundAccent]}>
					{transcribing ? <ActivityIndicator size="small" color={t.onAccent} /> : <AppSymbol name={primary === "stopDictation" ? "stop" : micDenied ? "micOff" : dictateGlyph} size={iconSize.sm} weight="bold" color={primary === "stopDictation" ? t.onDestructive : t.onAccent} />}
				</View>
			</Pressable>;
	// The corner controls stay where they are; the pill grows up around them. The
	// field starts between them and is let out to the pill's full width, and the
	// controls row opens under it, its settings rising into place.
	const expandColumnKept = useSharedValue(0);
	useEffect(() => { expandColumnKept.value = expandColumn ? 1 : 0; }, [expandColumnKept, expandColumn]);
	const fieldInsets = useAnimatedStyle(() => {
		const open = shownOpenness(openness.value, keyboard.progress.value, closedByBlur.value && focusedInput.value === null && !heldOpen.value);
		return {
			paddingLeft: interpolate(micOpen.value, [0, 1], [interpolate(open, [0, 1], [CORNER_CONTROL, OPEN_FIELD_INSET]), DICTATION_INSET]),
			paddingRight: interpolate(open, [0, 1], [CORNER_CONTROL, interpolate(expandColumnKept.value, [0, 1], [OPEN_FIELD_INSET, CORNER_CONTROL])]),
		};
	});
	const controlsHeight = (open: number) => {
		"worklet";
		return interpolate(open, [0, 1], [0, touchTarget], "clamp");
	};
	// The pill's height without its controls row: down to the field row's foot
	// and the pill's own bottom padding, from the field row's layout.
	const pillBase = useSharedValue(0);
	// The field row's layout, read where both go: `pillBase` here, and
	// `fieldGrowth` for the conversation over the composer.
	const fieldRow = useAnimatedRef<Animated.View>();
	const pillShown = !requestCard;
	const pillShownKept = useSharedValue(pillShown);
	useEffect(() => { pillShownKept.value = pillShown; }, [pillShownKept, pillShown]);
	const fieldMinHeight = fieldSize.field.minHeight;
	const takeFieldRow = (y: number, height: number) => {
		"worklet";
		const base = y + height + space.xs;
		if (base !== pillBase.value) pillBase.value = base;
		// One empty line sits at the pill's top padding, the field's minimum tall.
		const growth = Math.max(0, y + height - space.xs - fieldMinHeight);
		if (fieldGrowth && growth !== fieldGrowth.value) fieldGrowth.value = growth;
	};
	// For a moment after the field changes, its row is read on the UI thread
	// each frame, so the conversation moves with a new line rather than a line
	// late. Only briefly: a callback left running kept the app drawing idle.
	const watchFieldRow = useFrameCallback(() => {
		"worklet";
		// Not while the keyboard moves: nothing is typed then.
		const progress = keyboard.progress.value;
		if (progress > 0 && progress < 1) return;
		// Checked here because calling the ref on the UI thread crashes the app.
		if (!pillShownKept.value) return;
		const layout = measure(fieldRow);
		if (layout) takeFieldRow(layout.y, layout.height);
	}, false);
	const fieldWatchEnd = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const watchFieldBriefly = useCallback(() => {
		if (!fieldGrowth) return;
		watchFieldRow.setActive(true);
		clearTimeout(fieldWatchEnd.current);
		fieldWatchEnd.current = setTimeout(() => watchFieldRow.setActive(false), FIELD_WATCH_MS);
	}, [fieldGrowth, watchFieldRow]);
	useEffect(() => () => {
		clearTimeout(fieldWatchEnd.current);
		watchFieldRow.setActive(false);
	}, [watchFieldRow]);
	// Field changes other than a keystroke.
	useEffect(() => { watchFieldBriefly(); }, [shownText, quotes.length, trayItems.length, expanded, dictating, watchFieldBriefly]);
	// How much shorter the pill is than open. The closed pill stands on a floor
	// (COMPOSER_HEIGHT) the controls row fills first.
	// A request card unmounts the field row, which then no longer reports its
	// growth; the row's layout restores it when the card goes.
	useEffect(() => { if (!pillShown && fieldGrowth && fieldGrowth.value !== 0) fieldGrowth.value = 0; }, [pillShown, fieldGrowth]);
	useAnimatedReaction(() => {
		const base = pillBase.value;
		const floor = Math.max(COMPOSER_HEIGHT, base);
		const drawn = Math.max(COMPOSER_HEIGHT, base + controlsHeight(shownOpenness(openness.value, keyboard.progress.value, closedByBlur.value && focusedInput.value === null && !heldOpen.value))) - floor;
		const open = Math.max(COMPOSER_HEIGHT, base + touchTarget) - floor;
		return open - drawn;
	}, (deficit) => {
		const next = pillShown ? deficit : 0;
		if (openDeficit && openDeficit.value !== next) openDeficit.value = next;
		// Before the field row lays out the deficit reads 0 for want of it, not
		// because the pill is open. Raised after the deficit is written.
		if (openDeficitMeasured && !openDeficitMeasured.value && (!pillShown || pillBase.value > 0)) openDeficitMeasured.value = true;
	}, [openDeficit, openDeficitMeasured, pillShown, rideKeyboard, dockRiseOverride]);
	const controlsOpening = useAnimatedStyle(() => {
		const open = shownOpenness(openness.value, keyboard.progress.value, closedByBlur.value && focusedInput.value === null && !heldOpen.value);
		return {
			height: controlsHeight(open),
			opacity: interpolate(open, [0.35, 1], [0, 1], "clamp"),
			transform: [{ translateY: interpolate(open, [0, 1], [space.sm, 0], "clamp") }],
		};
	});
	// The session's state as chips over the composer, open or not: the account's
	// quota once that matters, its PR, what it changed, the device it holds, and
	// how full the context is once that matters.
	const chips = presence || prChip || changes || device || contextMeter || quotaChip ? <Animated.View entering={FadeIn.duration(COMPOSER_FADE_MS)} exiting={FadeOut.duration(COMPOSER_FADE_MS)}>
		<ScrollView key={fieldSize.fontScale} horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.chips}>
			{/* First: who else is in a shared session, a pair of circles. */}
			{presence ? <ComposerChip accessibilityLabel={presence.accessibilityLabel} accessibilityHint="Lists who has this session open" onPress={presence.onPress} compact>
				{presence.content}
			</ComposerChip> : null}
			{/* Next, right after the small people chip: the row scrolls with no
			    indicator, and this is the only quota warning, so it must not start
			    off screen behind the PR and changes chips. */}
			{quotaChip ? <ComposerChip accessibilityLabel={quotaChip.accessibilityLabel} accessibilityHint="Opens context and usage" onPress={onOpenUsage}>
				<AppSymbol name="warning" size={iconSize.xs} color={quotaChip.severity === "critical" ? t.red : t.amber} />
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.contextText, styles.tabular, { color: quotaChip.severity === "critical" ? t.red : t.amber }]}>{quotaChip.label}</Text>
			</ComposerChip> : null}
			{prChip ? <ComposerChip accessibilityLabel={prChipAccessibilityLabel(prChip.lead, prChip.leadSummary, prChip.badge, prChip.leadMerging)} accessibilityHint={prChip.rows.length > 1 ? "Lists this worker's pull requests" : "Opens the pull request review"} onPress={openPullRequests}>
				<PRChipContent pr={prChip.lead} summary={prChip.leadSummary} merging={prChip.leadMerging} more={prChip.badge.more > 0 ? { count: prChip.badge.more, tone: prChip.badge.moreTone } : undefined} />
			</ComposerChip> : null}
			{changes ? <ComposerChip accessibilityLabel={changesAccessibilityLabel(changes)} accessibilityHint="Opens the changed files" onPress={changes.onOpen}>
				<AppSymbol name="diff" size={iconSize.xs} color={t.textSecondary} />
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.chipText}>{changes.files}</Text>
				{changes.additions ? <Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.chipCount, { color: t.green }]}>+{compactCount(changes.additions)}</Text> : null}
				{changes.deletions ? <Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.chipCount, { color: t.red }]}>−{compactCount(changes.deletions)}</Text> : null}
			</ComposerChip> : null}
			{device ? <ComposerChip accessibilityLabel={`Open ${device.name}`} accessibilityHint="Opens the device screen" onPress={device.onOpen}>
				<AppSymbol name="phone" size={iconSize.xs} color={t.textSecondary} />
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.chipText}>{device.name}</Text>
			</ComposerChip> : null}
			{contextMeter ? <View accessible accessibilityRole="progressbar" accessibilityLabel="Context window" accessibilityValue={contextMeter.accessibilityValue} style={styles.chip}>
				<ComposerGlass radius={CHIP_HEIGHT / 2} />
				<View style={styles.contextTrack}>
					<View style={[styles.contextFill, { width: `${contextMeter.fillPercent}%`, backgroundColor: contextMeter.severity === "critical" ? t.red : t.amber }]} />
				</View>
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.contextText, { color: contextMeter.severity === "critical" ? t.red : t.amber }]}>{contextMeter.label}</Text>
			</View> : null}
		</ScrollView>
	</Animated.View> : null;
	const composerError = localError || attachmentNotice || voice.error;
	return (
		// The dock holds its resting inset at all times and rides the keyboard's own
		// progress to close the difference, so its distance to the keyboard is
		// `KEYBOARD_DOCK_GAP` at every frame of the animation rather than only once
		// the keyboard has finished moving. It floats over the conversation with no
		// fill of its own: the chips and the composer carry their own glass.
		<Animated.View style={[styles.dock, styles.floatingDock, { paddingBottom: restingInset }, dockRise]}>
			<DockFade />
			{chips}
			{/* Composer-local only. Conversation and action failures are banners above
			    the timeline; echoing them here showed one failure twice. */}
			{checkPastes && completedRetry ? (
				<InlineBanner
					inComposer tone="warning" icon="warning" title="Message delivered"
					body="Some pasted files may have been sent. Remove any you don’t want to keep in your draft."
					action="Keep draft" actionLabel="Confirm the files in the draft"
					onPress={() => setCleanup({ id: completedRetry.id, attempt: 1, failed: false })}
				/>
			) : savingDraft ? (
				<InlineBanner
					inComposer tone={savingDraft.failed ? "warning" : "muted"} icon={savingDraft.failed ? "warning" : "busy"}
					title={savingDraft.failed ? "Message delivered" : "Saving draft…"}
					body={savingDraft.failed ? "Couldn’t save your draft. Retrying won’t resend the message." : undefined}
					action={savingDraft.failed ? "Retry" : undefined} actionLabel="Retry saving the draft"
					onPress={savingDraft.failed ? () => setCleanup({ ...savingDraft, attempt: cleanupAttempt + 1, failed: false }) : undefined}
				/>
			) : heldSendId ? (
				<InlineBanner
					inComposer tone="warning" icon="warning"
					title={composerError || `${heldSendError || "Delivery failed."} ${SEND_AGAIN_COPY}`}
					secondary="Discard" secondaryLabel="Discard the failed message"
					onSecondary={() => { setLocalError(undefined); onDiscardHeldSend?.(heldSendId); }}
				/>
			) : composerError ? <InlineBanner inComposer tone="danger" icon="error" title={composerError} /> : null}
			{notice}
			{visibleQueuedMessages.length ? <View accessibilityRole="list" style={styles.queueDock}>
				{visibleQueuedMessages.map((entry, index) => {
					const promoting = promotingQueuedTurnId === entry.turnId;
					const cancelling = cancellingQueuedTurnId === entry.turnId;
					const queueActionPending = Boolean(promotingQueuedTurnId || cancellingQueuedTurnId);
					return <View key={entry.turnId} style={[styles.queueRow, index > 0 && styles.queueRowDivider]}>
						<AppSymbol name={queued} size={iconSize.sm} color={t.textTertiary} />
						<Text numberOfLines={1} style={styles.queueText}>{entry.message.text}</Text>
						{canSteer && onPromoteQueuedTurn ? <Pressable
							accessibilityRole="button"
							accessibilityLabel={`Steer queued message: ${entry.message.text}`}
							accessibilityState={{ busy: promoting, disabled: queueActionPending }}
							disabled={queueActionPending}
							android_ripple={iconFeedback.android_ripple}
							onPress={() => {
								setPromotingQueuedTurnId(entry.turnId);
								setHiddenQueuedTurnIds((current) => new Set(current).add(entry.turnId));
								void onPromoteQueuedTurn(entry.turnId)
									.then(() => haptics.success())
									.catch((error: unknown) => {
										setHiddenQueuedTurnIds((current) => {
											const next = new Set(current);
											next.delete(entry.turnId);
											return next;
										});
										if (!isAbortError(error)) haptics.error();
									})
									.finally(() => setPromotingQueuedTurnId(undefined));
							}}
							style={({ pressed }) => [styles.queueSteer, pressed && iconFeedback.pressed]}
						>
							{promoting ? <ActivityIndicator size="small" color={t.accent} /> : <AppSymbol name={steer} size={iconSize.sm} color={t.accent} />}
						</Pressable> : null}
						{onCancelQueuedTurn ? <Pressable
							accessibilityRole="button"
							accessibilityLabel={`Delete queued message: ${entry.message.text}`}
							accessibilityState={{ busy: cancelling, disabled: queueActionPending }}
							disabled={queueActionPending}
							android_ripple={iconFeedback.android_ripple}
							onPress={() => {
								setCancellingQueuedTurnId(entry.turnId);
								void onCancelQueuedTurn(entry.turnId)
									.then(() => haptics.success())
									.catch((error: unknown) => { if (!isAbortError(error)) haptics.error(); })
									.finally(() => setCancellingQueuedTurnId(undefined));
							}}
							style={({ pressed }) => [styles.queueDelete, pressed && iconFeedback.pressed]}
						>
							{cancelling ? <ActivityIndicator size="small" color={t.textTertiary} /> : <AppSymbol name="close" size={iconSize.sm} color={t.textTertiary} />}
						</Pressable> : null}
					</View>;
				})}
			</View> : null}
			{/* The way back to a request pushed aside to type instead: what it is,
			    and a button that brings it back. Screen readers get one stop that
			    names the request, since the button alone would say only "Answer":
			    VoiceOver's double-tap arrives as an accessibility tap, TalkBack's as
			    `activate`. */}
			{request && !requestCard ? <View
				accessible
				accessibilityRole="button"
				accessibilityLabel={`${request.title}. Answer it`}
				accessibilityActions={[{ name: "activate", label: "Answer" }]}
				onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "activate") onRestoreRequest(); }}
				onAccessibilityTap={onRestoreRequest}
				style={styles.restore}
			>
				<AppSymbol name={request.kind === "approval" ? approvalGlyph : "chat"} size={iconSize.xs} color={t.amber} />
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.restoreText}>{request.title}</Text>
				<View importantForAccessibility="no-hide-descendants">
					<Button title="Answer" variant="secondary" onPress={onRestoreRequest} />
				</View>
			</View> : null}
			{!request && !requestCard && connectorRestore ? <View
				accessible
				accessibilityRole="button"
				accessibilityLabel={`${connectorRestore.title}. Answer it`}
				accessibilityActions={[{ name: "activate", label: "Answer" }]}
				onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "activate") connectorRestore.onRestore(); }}
				onAccessibilityTap={connectorRestore.onRestore}
				style={styles.restore}
			>
				<AppSymbol name={connectorGlyph} size={iconSize.xs} color={t.amber} />
				<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.restoreText}>{connectorRestore.title}</Text>
				<View importantForAccessibility="no-hide-descendants">
					<Button title="Answer" variant="secondary" onPress={connectorRestore.onRestore} />
				</View>
			</View> : null}
			{!requestCard && suggestion && showSuggestions ? <ComposerSuggestionPanel
				kind={suggestion.kind}
				level={levelKey}
				items={suggestionItems}
				truncated={suggestion.kind === "files" ? (loadedFiles?.truncated ?? filePathsTruncated) : undefined}
				onSelect={selectSuggestion}
			/> : null}
			{machineNote}
			{/* The field spans the pill between its two controls, so a touch on the
			    pill focuses it and the pill opens. */}
			{/* The pill's height, for the PR list floating over it while it is up; the
			    full-screen editor grows out of the pill itself. */}
			{requestCard ?? <View style={[styles.composer, stopped && styles.inactive]} ref={pillRef} onLayout={(event) => {
				latestPillHeight.current = event.nativeEvent.layout.height;
				if (prList.open) setPillHeight(latestPillHeight.current);
			}}>
				<ComposerGlass radius={COMPOSER_RADIUS} />
				{(starting || machineReconnecting || switchingAccount) && !stopped ? <ComposerStartingShimmer /> : null}
				<ComposerMenuAnchor>
				{quotes.length ? <ScrollView style={styles.quotes} keyboardShouldPersistTaps="handled">
					{quotes.map((quote) => { const reply = isReplyId(quote.source?.id); const source = sourceOfExcerpt(quote.source); return <View key={quote.id} style={[styles.quote, reply && styles.replyRow]}>
						{reply
							? <View style={styles.replyQuote}><ReplyPreview id={quote.source?.id} text={quote.text} onPress={onShowMessage && source ? () => onShowMessage(source) : undefined} /></View>
							: <Text numberOfLines={2} style={styles.quoteText} accessibilityLabel={`Quoted response: ${quote.text}`}>{quote.text}</Text>}
						<Pressable accessibilityRole="button" accessibilityLabel={`Remove quote: ${quote.text}`} android_ripple={iconFeedback.android_ripple} onPress={() => {
							const next = latestQuotes.current.filter((item) => item.id !== quote.id);
							latestQuotes.current = next;
							setQuotes(next);
						}} style={({ pressed }) => [styles.removeQuote, pressed && iconFeedback.pressed]}>{reply ? <View style={styles.removeReply}><AppSymbol name="close" size={iconSize.xs} weight="bold" color={t.textSecondary} /></View> : <AppSymbol name="close" size={iconSize.md} color={t.textSecondary} />}</Pressable>
					</View>; })}
				</ScrollView> : null}
				{/* What goes with the message, inside the pill over the field. */}
				<ComposerReferenceChips references={references} onRemove={removeReference} />
				<ComposerAttachmentTray items={trayItems} onRemove={(id) => removeComposerAttachment(attachmentKey, id)} />
				{/* The field keeps one place in the tree whatever the pill's shape, so it
				    keeps its focus as the pill opens around it. While the mic is open
				    the dictation takes its place, and the field waits hidden with the
				    draft the transcript will be added to. */}
				<Animated.View ref={fieldRow} style={[styles.composerRow, fieldSize.row, fieldInsets]} onLayout={openDeficit || fieldGrowth ? (event) => {
					const { y, height } = event.nativeEvent.layout;
					takeFieldRow(y, height);
				} : undefined}>
					{slimDictation ? <DictationField state={voice.state} partial={voice.partial} subscribeLevel={voice.subscribeLevel} style={styles.dictation} waveformOnly /> : null}
					{/* Return on a hardware keyboard (iPad); the wrapper holds the field's
					    place in the row, so it hides with the field while dictating. */}
					<HardwareReturn style={[styles.inputSlot, slimDictation && styles.hiddenField]} enabled={!sendBlocked && !dictating} onReturn={(modifiers) => send(hardwareReturnIntent(modifiers), "keyboard")}>
						{/* iOS scrolls a field's padding with its text, so a scrolled draft
						    showed a line cut through along the field's top. There the padding
						    is this frame's instead, and the field, whole lines tall at its
						    cap, scrolls inside its own edges. A tap on the frame still lands
						    in the field, as a tap on its padding did. */}
						{/* Text over a down machine dims: it stays editable, but it won't
						    send until the machine is back. An empty field shows the
						    placeholder saying why, even beside a quote, and dimming would
						    leave that unreadable. */}
						<Pressable accessible={false} onPress={() => inputRef.current?.focus()} style={[styles.fieldFrame, slimDictation && styles.hiddenField, machineDown && text !== "" && styles.inactive]}>
						<ComposerField
							ref={inputRef}
							// Its caret and handles step aside for the slider and the picker.
							overlays={overlays}
							onLayout={(event) => {
								pasteLayout(event);
								onFieldLayout(event);
							}}
							accessibilityLabel="Message the agent"
							nativeID={fieldRemeasure % 2 ? "composer-field-b" : "composer-field"}
							editable={fieldEditable}
							value={shownText}
							onChangeText={takeField}
							onSelectionChange={(event) => {
								if (editor.editorOpen.current) return;
								fieldSelection.current = event.nativeEvent.selection;
								setCursor(event.nativeEvent.selection.start);
							}}
							onFocus={() => { setFocused(true); keyboardSend.focused(); }}
							onBlur={() => { setFocused(false); blurred(); }}
							placeholder={inlineDictation ? "Listening…" : placeholder}
							placeholderTextColor={t.textTertiary}
							maxFontSizeMultiplier={COMPOSER_FONT_SCALE_CAP}
							// No height of its own: a multiline field grows with its text
							// between the rule's min and max and then scrolls. Setting the
							// height from the content-size event lagged a line behind, so
							// each new line first scrolled the field and cut off its top line.
							style={[styles.input, styles.framedInput, fieldSize.input, slimDictation && styles.hiddenField]}
							multiline
							maxLength={COMPOSER_MAX_CHARS}
						/>
						</Pressable>
					</HardwareReturn>
					{expandAction}
				</Animated.View>
				{/* Mounted closed too, at no height, so the settings are already
				    drawn when the row opens rather than appearing partway through. */}
				<Animated.View pointerEvents={expanded ? "box-none" : "none"} style={[styles.controlsRow, { paddingLeft: inlineDictation ? DICTATION_INSET : CORNER_CONTROL, paddingRight: CORNER_CONTROL }, controlsOpening]}>
					{inlineDictation ? <DictationField state={voice.state} partial={voice.partial} subscribeLevel={voice.subscribeLevel} style={styles.inlineDictation} waveformOnly /> : <View style={styles.settingsSlot}>
						{/* With no agent or model to roll, the wheels have nothing to show:
						    the capsule keeps its menu, so the provider's settings stay reachable. */}
						<ChatTurnSettingsControl {...settingsProps} otherAgents={otherAgents} effort={{ choices: effort.choices, slider: effort.slider, toggles: effortToggles }} permissions={{ choices: permissions.choices, slider: permissions.slider }} modelWheel={modelWheel.listsRunning ? { slider: modelWheel.slider } : undefined} />
					</View>}
					{inlineDictation ? null : steerAction}
					{inlineDictation ? null : micAction}
				</Animated.View>
				{/* The corner controls, pinned to the pill's bottom corners in both
				    shapes. The round button changes face in place, as the new-task
				    sheet's does. */}
				{dictating ? null : <View style={[styles.corner, styles.cornerLeading]}>{attachMenu}</View>}
				<View style={[styles.corner, styles.cornerTrailing]}>
					{roundButton}
				</View>
				{/* The session's PR list floats over the pill, over the chips. */}
				{prList.open && pillHeight && pullRequests && onOpenPullRequest ? <PullRequestPickerOverlay bottom={pillHeight} rows={pullRequests.rows} onChoose={(pr) => { closePRList(); onOpenPullRequest(pr); }} /> : null}
				</ComposerMenuAnchor>
			</View>}
			{editor.overlay({ text, sendBlocked, canSendEmpty: (quotes.length > 0 && !onlyReplies) || attachments.length > 0 })}
			{/* The effort slider and the permission picker open over the
			    keyboard, in a window of their own, as ChatGPT's do (see
			    ComposerOverlay's overKeyboard). */}
			{requestCard ? null : <>
				<EffortSliderHost slider={effort.slider} choices={effort.choices} busy={effort.busy} onChoose={effort.choose} onRelease={effort.commit} onClose={effort.commit} fast={effortFast} ultracode={effortUltracode} overKeyboard />
				<PermissionPickerHost slider={permissions.slider} choices={permissions.choices} busy={permissions.busy} onChoose={permissions.choose} note={permissions.note} />
				<ModelWheelHost
					slider={modelWheel.slider}
					busy={modelWheel.busy}
					active={chatFocused}
					settingsLocked={settingsLocked}
					agents={modelWheel.agents}
					chosenAgent={modelWheel.chosenAgent}
					chosenModel={modelWheel.chosenModel}
					runningAgent={modelWheel.runningAgent}
					runningModel={modelWheel.runningModel}
					settings={modelWheel.settings}
					agentsLocked={modelWheel.agentsLocked}
					choose={modelWheel.choose}
					toggleSetting={modelWheel.toggleSetting}
					accounts={accounts}
				/>
			</>}
		</Animated.View>
	);
}

/**
 * The conversation fading out behind the dock, as a system bar's scroll edge
 * does: clear above it, nearly the page's colour by the time it reaches the
 * composer, so text running under the chips and the pill never competes with
 * them. Never fully solid: the conversation stays faintly visible below the
 * pill, behind the system navigation, so the composer floats over the page
 * rather than sitting on a strip of its own.
 *
 * The gradient is a strip of fixed height at the dock's top, and the page's
 * colour below it is a plain view that follows the dock's layout. A gradient
 * sized to the whole dock stayed at its old size while the pill sprang open,
 * and left the conversation showing under the opened pill.
 */
function DockFade() {
	const color = useTheme().bgBase;
	return <View pointerEvents="none" style={dockFadeStyle}>
		<View style={{ height: DOCK_FADE_HEIGHT }}>
			<Svg width="100%" height="100%" preserveAspectRatio="none">
				<Defs>
					<LinearGradient id="dockFade" x1="0" y1="0" x2="0" y2="1">
						<Stop offset="0" stopColor={color} stopOpacity={0} />
						<Stop offset="0.5" stopColor={color} stopOpacity={0.7} />
						<Stop offset="1" stopColor={color} stopOpacity={DOCK_FADE_FLOOR} />
					</LinearGradient>
				</Defs>
				<Rect x="0" y="0" width="100%" height="100%" fill="url(#dockFade)" />
			</Svg>
		</View>
		<View style={{ flex: 1, backgroundColor: color, opacity: DOCK_FADE_FLOOR }} />
	</View>;
}

const dockFadeStyle = { position: "absolute", top: -DOCK_FADE_RISE, left: 0, right: 0, bottom: 0 } as const;

/**
 * One of the collapsed composer's chips: a compact glass capsule (an elevated
 * one on Android and before iOS 26) that opens what it names.
 */
function ComposerChip({ accessibilityLabel, accessibilityHint, onPress, compact, children }: { accessibilityLabel: string; accessibilityHint: string; onPress?(): void; compact?: boolean; children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const chip = <Pressable
		accessibilityRole="button"
		accessibilityLabel={accessibilityLabel}
		accessibilityHint={accessibilityHint}
		// The chip keeps its compact capsule; the slop makes the target a full touch target tall.
		hitSlop={{ top: CHIP_SLOP, bottom: CHIP_SLOP }}
		android_ripple={feedback.android_ripple}
		disabled={!onPress}
		onPress={onPress}
		// Compact: circles fill it nearly edge to edge, so one person's reads as a round chip.
		style={({ pressed }) => [styles.chip, compact && styles.compactChip, pressed && feedback.pressed]}
	>
		<ComposerGlass radius={CHIP_HEIGHT / 2} />
		{children}
	</Pressable>;
	// Android floats the chip on a shadow. The capsule clips (it rounds the ripple), so
	// the shadow is drawn behind it, where the clip can't cut it away. Android sends a
	// touch only inside the parent's bounds, so the wrapper reaches over the row's
	// padding, a full touch target tall, to keep the slop's taps; the shadow stays
	// capsule-sized.
	return Platform.OS === "android" ? <View style={styles.chipTouch}><View style={styles.chipShadow} />{chip}</View> : chip;
}

const NO_OPTIONS: ChatConfigOption[] = [];
const NO_PATHS: string[] = [];
const NO_CANDIDATES: ReferenceCandidates = { sessions: [], pullRequests: [] };

const makeStyles = (t: Theme) => StyleSheet.create({
	...composerStyleRules(t),
	// No fill: the conversation scrolls on behind the dock, under the chips' and
	// the composer's own glass.
	floatingDock: { backgroundColor: "transparent" },
	// Attach at one bottom corner, the round button at the other, a touch target
	// tall: the field's row when the pill is closed, the controls row when open.
	corner: { position: "absolute", bottom: space.xs, height: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs },
	cornerLeading: { left: space.xs },
	cornerTrailing: { right: space.xs },
	// The card's controls: attach, the turn settings, then steer, dictation and the control that commits. The settings label is the
	// only one that can be long, so it is the one that yields: `flex: 1` with
	// `minWidth: 0` to allow the squeeze, and `overflow: "hidden"` so a label that
	// does not truncate cleanly cannot paint over its neighbours. Both are at
	// least a touch target tall, so the trigger's target is never clipped.
	controlsRow: { width: "100%", flexDirection: "row", alignItems: "center", gap: space.xxs, overflow: "hidden" },
	settingsSlot: { flex: 1, minWidth: 0, minHeight: touchTarget, alignItems: "flex-start", justifyContent: "center", overflow: "hidden" },
	chips: { gap: space.xs, paddingVertical: CHIP_SLOP },
	// A capsule; the glass fills it on iOS 26, so the fill drops out there.
	chip: { height: CHIP_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.md, borderRadius: radius.pill, borderCurve: "continuous", overflow: "hidden", backgroundColor: composerGlassSupported ? "transparent" : t.bgElevated, borderWidth: composerGlassSupported ? 0 : rowDividerWidth, borderColor: t.borderDefault },
	compactChip: { paddingHorizontal: CHIP_PEOPLE_INSET },
	chipTouch: { marginVertical: -CHIP_SLOP, paddingVertical: CHIP_SLOP },
	chipShadow: { position: "absolute", top: CHIP_SLOP, left: 0, right: 0, height: CHIP_HEIGHT, borderRadius: radius.pill, borderCurve: "continuous", boxShadow: FLOATING_SHADOW_TIGHT },
	// Never shrunk: the chips scroll sideways, so a count is shown whole rather than cut to "+..".
	chipText: { fontFamily: "DMSans_600SemiBold", flexShrink: 0, color: t.textSecondary, fontSize: type.footnote.fontSize, fontWeight: "600" },
	chipCount: { fontFamily: t.fontMono, flexShrink: 0, fontSize: type.footnote.fontSize },
	quotes: { maxHeight: 120, flexGrow: 0, marginTop: space.xxs },
	quote: { minHeight: touchTarget, marginHorizontal: space.sm, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.sm },
	// Its bar on the field's text edge, its remove button over the send button.
	replyRow: { marginLeft: OPEN_FIELD_INSET, marginRight: 0, paddingLeft: 0 },
	replyQuote: { flex: 1, minWidth: 0 },
	quoteText: { ...type.subheadline, flex: 1, minWidth: 0, paddingVertical: space.xs, color: t.textSecondary },
	removeReply: { width: 24, height: 24, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.textPrimary + "1A" },
	removeQuote: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	// The composer, or a control in it, that cannot act right now.
	inactive: { opacity: stateOpacity.disabled },
	// The round button: a touch target holding a filled disc the plus's size,
	// its glyphs the new-task sheet's own, bold (arrow.up, mic.fill, stop.fill),
	// the accent to send or dictate, red while the mic is open, and the stop
	// control's quiet fill while it stops the turn.
	roundTarget: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	// Unclipped: the faces swap in place, and Android skips drawing a clipping
	// view's child that resized in the same update as the view's own fill, which
	// left the dictate glyph blank after the stop glyph when a turn ended.
	roundDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" },
	roundAccent: { backgroundColor: t.accent },
	roundStop: Platform.OS === "android" ? { backgroundColor: stopDiscFill(t) } : { backgroundColor: t.bgSubtle, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
	roundRetry: { backgroundColor: t.accentTint },
	dictating: { backgroundColor: t.red },
	// The way back to a request the user pushed aside to type instead.
	restore: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xxs, paddingLeft: space.lg, paddingRight: space.xxs, borderRadius: radius.pill, borderCurve: "continuous", backgroundColor: t.tintAmber },
	machineNote: { flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.lg },
	machineNoteText: { ...type.footnote, flexShrink: 1, color: t.textSecondary },
	restoreText: { fontFamily: "DMSans_600SemiBold", flex: 1, minWidth: 0, color: t.amber, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "600" },
	// The context meter's chip: the bar carries the reading, the label names it.
	contextTrack: { width: 34, height: 4, borderRadius: radius.pill, overflow: "hidden", backgroundColor: t.bgSubtle },
	contextFill: { height: 4, borderRadius: radius.pill },
	contextText: { fontFamily: "DMSans_600SemiBold", fontSize: type.footnote.fontSize, fontWeight: "600" },
	tabular: { fontVariant: ["tabular-nums"] },
	// As tall as the row; it yields before the controls do.
	micAction: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	steerAction: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	dictation: { minHeight: COMPOSER_FIELD_HEIGHT },
	inlineDictation: { minHeight: touchTarget },
	// Out of the layout but still mounted, with its draft and its place.
	hiddenField: { display: "none" },
	steerDisc: { width: CHIP_HEIGHT, height: CHIP_HEIGHT, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: t.accentTint },
	queueDock: { overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: rowDividerWidth, borderColor: t.borderDefault, borderRadius: radius.lg, borderCurve: "continuous" },
	queueRow: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.md, paddingRight: space.xxs },
	queueRowDivider: { borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
	queueText: { fontFamily: "DMSans_500Medium", flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
	queueSteer: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
	queueDelete: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
});

function changesAccessibilityLabel(changes: { files: number; additions: number; deletions: number }): string {
	const files = `${changes.files} ${changes.files === 1 ? "file" : "files"} changed`;
	return `${files}, ${changes.additions} ${changes.additions === 1 ? "line" : "lines"} added, ${changes.deletions} removed`;
}
