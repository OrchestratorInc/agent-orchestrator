import { Feather } from "../icons";
import { useStableFunctionProps } from "../useStableFunctionProps";
import * as Clipboard from "expo-clipboard";
import * as Linking from "expo-linking";
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import {
	findNodeHandle,
	FlatList,
	Image,
	Keyboard,
	Platform,
	Pressable,
	StyleSheet,
	Text,
	useWindowDimensions,
	View,
	type LayoutChangeEvent,
	type NativeScrollEvent,
	type NativeSyntheticEvent,
	type ScrollViewProps,
	type ViewInstance,
	type StyleProp,
	type TextStyle,
	type ViewStyle,
} from "react-native";
import { KeyboardEvents, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeOut, useAnimatedReaction, useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { usePreventRemove } from "expo-router/react-navigation";
import { AppSymbol } from "../AppSymbol";
import { isAppActive, subscribeAppActive } from "../appStatePoll";
import { authHeaders, httpBase } from "../config";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { useAppSelector } from "../store";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { Spinner } from "../Spinner";
import { MascotLamp } from "../ui";
import { FoldBody, FoldChevron } from "./TurnFoldMotion";
import { LatticeLoader } from "./LatticeLoader";
import { TurnPlan } from "./TurnPlan";
import { ChatMarkdown } from "./ChatMarkdown";
import { FirstLineMarker } from "./FirstLineMarker";
import { TurnAgainButton, useTurnAgain } from "./TurnAgainButton";
import { ContinuedMarker, ProviderSwitchMarker } from "./ProviderSwitchMarker";
import { OrchestratorEraMarker, OrchestratorMessageRow } from "./OrchestratorMessage";
import { OrchestratorTurnContext, useOrchestratorChat } from "./orchestratorChatContext";
import { OrchestratorFace } from "../orchestrator/OrchestratorFace";
import { SettingUpOrchestrator } from "../orchestrator/SettingUpOrchestrator";
import { OrchestratorWorkingRow } from "./OrchestratorWorkingRow";
import { botReplyOf } from "./botMentions";
import { BotReplyRow } from "./BotReplyRow";
import { type Join, type Joins, joinsBetween, joinsWithin } from "./bubbleRuns";
import { NewMessagesLine } from "./NewMessagesLine";
import { firstNewReplyId, type ReadingVisit } from "./newMessages";
import { ReplyBubble, ReplyBubbles } from "./ReplyBubbles";
import { accountFailure, isBareOrchestratorTurn, orchestratorEraMarker, orchestratorEraSeams, orchestratorEras, type OrchestratorMessage, orchestratorMessageOf, orchestratorMessageText, orchestratorV2Items, orchestratorWorkingWords, saidInOrchestratorChat, startedWorkerOf } from "./orchestratorChat";
import { StartedWorkers } from "./StartedWorkers";
import { SettledQuestion } from "./SettledQuestion";
import { RenderFrame } from "./RenderFrame";
import { useCloudChat } from "./cloudRenderSource";
import { notifyRenderViewport, readArtifactRef, readRenderRef } from "./renderFrameModel";
import { ChatMedia } from "./ChatMedia";
import { isShownMediaPost, readMediaRef } from "./mediaModel";
import { ReportedArtifactRow } from "./ReportedArtifactRow";
import { HighlightedCodeText } from "./HighlightedCodeText";
import { caretNotation, commandOutputText } from "./ansi";
import { userMessageSurfaceStyle } from "./chatChrome";
import { MenuRowWidthScope, useMenuRowWidth } from "../useMenuRowWidth";
import { requestPresentation } from "./chatPresentation";
import { workingElapsedLabel } from "./conversationChrome";
import { activityStepLabel, groupSimilarActivities, isFailedCall, nonzeroExit, repeatableLabel, runMark, stepFiles, stepInProgress, summarizeSubgroup, type StepLabel } from "../../../shared/chat/activity-summary";
import { runGlyph, stepGlyph, stepTargetIsCode } from "./stepGlyph";
import { summarizeAOActions } from "./aoActions";
import { liveStepText } from "../../../shared/chat/activity-summary";
import { newLiveStepMemory, pickLiveStep, waitsOnReader, type LiveStep, type LiveStepMemory } from "./liveStep";
import { ShimmerText } from "./ShimmerText";
import { BoxCode, ChatBox, STEP_ICON, STEP_ROW_HEIGHT, STEP_ROW_HOLD, STEP_ROW_SLOP, StepBodyLine, StepChip, stepTargetFiles, TreeRail } from "./stepVisuals";
import { errorActivityDuplicatesTurn, providerErrorCopy, turnErrorCopy } from "./providerError";
import { ElicitationAction, ElicitationActionRow } from "./elicitation-native-controls";
import { primaryDecisionId } from "./approvalDecisions";
import { ElicitationInputField } from "./ElicitationInputField";
import {
	elicitationPromptCopy,
	elicitationStepPresentation,
	groupedQuestionInputs,
	initialInputValue,
	inputProblem,
	safeHttpURL,
} from "./elicitationModel";
import { previewFilePath } from "../api";
import { ImageViewer } from "../ImageViewer";
import { attachmentName, attachmentTileSize, editableMessageText, isImageAttachment, isSameAttachmentLoad, stagedAttachmentParts, type AttachmentImageSource } from "./messageAttachments";
import { isDrawnImageFile, MessageFileGoneError, MessageFileSourceContext } from "./messageFiles";
import { InlineMessageEditor, type MessageEditDraft } from "./InlineMessageEditor";
import { useFlagValue, type Flag } from "./flag";
import { JumpToLatest } from "./JumpToLatest";
import { KeyboardMotionScope, useKeyboardMotion } from "./keyboardMotion";
import { atTail, awaitsTurn, beforeOlderRowsMounted, contentEnd, followsAfterRest, matchesSend, nearsOlderHistory, newestSequence, OLDER_LANDING_STALE_MS, type OlderLanding, personSettles, releaseAfterLanding, type ScrollPosition, scrollingThroughFold, sentItemId, openingRow, optimisticSentItem, RESUME_SLOP, SENT_ROOM_SHARE, sentTurnRoom, type Release, type SendAnchor, visibleContentAnchor } from "./timelineScroll";
import { createNativeFollow, watchedRef } from "./nativeFollow";
import { ChatScroll } from "../../modules/chat-scroll";
import { ReaderOpens, useDisclosure } from "./disclosure";
import { OrchestratorQuestionCard, OrchestratorQuestionContext, OrchestratorQuestionRecord } from "./OrchestratorQuestionCard";
import { reviewOffer, settledReview, type ReviewOffer } from "./reviewQuestion";
import { AnsweredReview, ReviewQuestionCard } from "./ReviewQuestionCard";
import { askedAndAnswered, givenAnswers, questionEnding, questionInChat } from "./orchestratorQuestion";
import { createFieldReveals, fieldRevealOffset, RevealFocusedField } from "./fieldReveal";
import { ReplyPacingContext, usePacedReply, type ReplyPacing } from "./usePacedReply";
import { withoutWakeTag } from "../../../shared/chat/wake-tags";
import { LiveRepliesContext, useLiveReplyText, type LiveReplies } from "./liveReplies";
import { useContentFloor } from "./contentFloor";
import { FollowScrollView, glideStyles, useCardFollow, useFollowGlide } from "./followGlide";
import { createSentRoomLift } from "./sentRoomLift";
import type { CardGlide } from "./cardGlide";
import { CardPickerContext } from "./cardPicker";
import { useReducedMotion } from "../useReducedMotion";

/** The jump back to the newest message fades in and out rather than popping. */
const JUMP_FADE_MS = 160;
/** Rows drawn first: the newest ones, enough to fill the screen at the end (see `openingRow`). */
const OPENING_ROWS = 4;
// How long the list's size has to hold still before an opening conversation is
// shown, and the longest it stays hidden whatever it does.
const OPENING_SETTLE_MS = 90;
const OPENING_REVEAL_CAP_MS = 600;
/** The longest a focused request field waits for the keyboard to open (none comes with a hardware keyboard). */
const FIELD_REVEAL_WAIT_MS = 600;
/** The longest a jump to a message waits for its row to draw. */
const SEEK_MS = 2000;
const SEEK_AGAIN_MS = 200;
const SEEK_LOOK_MS = 50;
/** The most earlier pages a jump loads to find its message. */
const SEEK_PAGES = 5;
/** The longest a jump takes to be clear of the end it leaves. */
const LEAVE_END_MS = 400;
/** The longest iOS animates a jump. */
const SEEK_GLIDE_MS = 400;
const GROWTH_FOLLOW_MS = 100;
/**
 * How long after a send its message is still brought to the top though the
 * person had scrolled away: they just sent it. A send that waited in the queue
 * and shows up later only moves a list that is following.
 */
const SEND_INTENT_MS = 5000;
// Longest a send's scroll to its message runs before a follow it held back goes (see `sendScroll`).
const SEND_SCROLL_MS = 600;
// Longest a send's move waits for its room to be laid out.
const ROOM_PLACE_CAP_MS = 300;
// Longest a send that closes the keyboard waits for it to finish before its move.
const KEYBOARD_CLOSE_CAP_MS = 600;
/** How often a follow that waits for a gliding request card looks again. */
const CARD_MOVING_RECHECK_MS = 100;
import { useMessageEdit } from "./useMessageEdit";
import { MessageBubble } from "./MessageBubble";
import { MessageActionsContext } from "./messageActions";
import type { MessageFinder, MessageSource } from "./messageFinder";
import { MessageMenuProvider } from "./MessageMenu";
import { MessageContextMenu } from "./MessageContextMenu";
import { reactionOf, replyOf, steeredReferences } from "./messageReactions";
import type {
	ConversationActivity,
	ConversationItem,
	ConversationMessage,
	ConversationPlan,
	ConversationSnapshot,
	ConversationTurn,
	DiffFile,
	FileChange,
	MessageFile,
} from "./types";
import {
	activityHierarchy,
	activityNodesRunning,
	compactionLine,
	canRollbackTurn,
	carriedTurns,
	conversationTimelineRenderPlan,
	editableHumanTurns,
	groupIndexOfTurn,
	newestLiveGroupIndex,
	nextPageSeams,
	sameEditableTurns,
	countActivityNodes,
	partitionTurnItems,
	settledTurnItems,
	queuedAnswerRequestIds,
	readableConversationItems,
	sameActivities,
	startupPlacement,
	summarizeActivities,
	type ActivityNode,
	type ConversationGroup,
	type PageSeams,
} from "./timelineModel";
import { stepOutcome } from "./stepOutcome";
import { duration, fontScaleCap, iconSize, radius, type, space, touchTarget } from "../tokens";
import { useFilesNavigation } from "../files/navigation";
import { userFacingError } from "../connectionError";
import { SentText } from "./SentText";
import { SentResponseQuotes } from "./SentResponseQuotes";
import { forkableTurn, latestForkableTurnId } from "./forkTurns";
import { TurnForkButton } from "./TurnForkButton";
import { TURN_ACTION_SIZE, TURN_ACTION_SLOP, TurnRollbackButton, turnActionControl } from "./TurnRollbackButton";
import { formatReplyTime } from "./replyTime";
import { CONVERSATION_END_GAP, KEYBOARD_END_GAP_TUCK } from "../session/keyboardInset";
import { AccountHandoffRow, UsageLimitNotice } from "./UsageLimitNotice";
import { accountHandoffNote } from "./usageLimit";
import { TurnArtifacts, useTurnArtifactSource } from "./TurnArtifacts";
import { turnResults } from "./turnArtifactsModel";
import { AutomationView, ConversationHarness, HostSenderMessage, LatestWorkerUpdates, OpeningBrief, OriginMessageView, PullRequestFeedbackLine, WorkerSessionsProvider, WorkerUpdateRows } from "./AutomationMessage";
import { humanVisibleText, latestWorkerUpdateKeys, piggybackedUpdates, pullRequestFeedbackOf, samePullRequestLine, sharedFrom, steeredAutomationOf, stripSenderPrefix } from "./automationMessages";
import { isAutomationSteer, SteerNote } from "./SteerMessage";
import { SessionStartupStatus } from "./SessionStartup";
import type { SessionStartupView } from "../session/sessionStartup";
import { useScreenActive } from "../screenActivity";
import { useForeground } from "../useForeground";

/** A starting session's checklist and where it sits; see ChatSessionScreen. */
export type TimelineStartup = { view: SessionStartupView; visible: boolean; onRetry?(): void; retrying?: boolean };

type TimelineRow =
	| { kind: "single"; key: string; items: [ConversationItem] }
	| { kind: "activities"; key: string; items: ConversationActivity[] }
	// One PR's review comments and failing CI that came in back to back: one line.
	| { kind: "pullRequestFeedback"; key: string; items: ConversationItem[] };

/**
 * The groups, with each one that has not changed since the last render kept as
 * the same object: same key, same turn (and the daemon's turn it presents) and plan, and the same item objects
 * (which the conversation keeps by identity while unchanged; see
 * reuseUnchangedRows). A memoized turn then skips its render.
 */
function useStableGroups(groups: ConversationGroup[]): ConversationGroup[] {
	const previous = useRef<Map<string, ConversationGroup>>(null);
	const { stable, byKey } = useMemo(() => {
		const byKey = new Map<string, ConversationGroup>();
		const stable = groups.map((group) => {
			const old = previous.current?.get(group.key);
			const kept = old && old.turn === group.turn && old.sourceTurn === group.sourceTurn && old.plan === group.plan && old.turnId === group.turnId && old.anchor === group.anchor && old.replyStart === group.replyStart &&
				old.continuesTurn === group.continuesTurn && old.endsTurn === group.endsTurn &&
				old.items.length === group.items.length && old.items.every((item, index) => item === group.items[index])
				? old
				: group;
			byKey.set(group.key, kept);
			return kept;
		});
		return { stable, byKey };
	}, [groups]);
	useLayoutEffect(() => { previous.current = byKey; }, [byKey]);
	return stable;
}

/** The item ids older pages joined above (see nextPageSeams), for this list's life. */
function usePageSeams(items: readonly ConversationItem[], snapshot: ConversationSnapshot): ReadonlySet<string> {
	const previous = useRef<PageSeams>({ seams: new Set() });
	const page = useMemo(() => nextPageSeams(previous.current, items, carriedTurns(snapshot)), [items, snapshot]);
	useLayoutEffect(() => { previous.current = page; }, [page]);
	return page.seams;
}

/** The conversation's rows; its user rows share one width (see `MenuRowWidthScope`). */
export const ChatTimeline = memo(function ChatTimeline(props: ComponentProps<typeof Timeline>) {
	return <KeyboardMotionScope><MenuRowWidthScope><Timeline {...props} /></MenuRowWidthScope></KeyboardMotionScope>;
});

function Timeline({
	snapshot,
	visit,
	loadingOlder,
	olderError,
	onLoadOlder,
	approvalPending,
	inputPending,
	onDecide,
	onResolveInput,
	onRollback,
	onFork,
	forkAnyTurn = false,
	onEditMessage,
	onEditingChange,
	jumpToSequence,
	onJumpHandled,
	openAtQuestion,
	answeredBelow,
	startup,
	nextTurnId,
	underHeader = 0,
	topInset = 0,
	bottomInset = 0,
	insetsPending = false,
	onShownChange,
	keyboardOffset,
	dragDismissesKeyboard = false,
	composerGrowth,
	cardGlide,
	composerDeficit,
	jumpHidden,
	sendAnchor,
	liveReplies,
	emptyHeading,
}: {
	snapshot: ConversationSnapshot;
	/** In an orchestrator's chat: where its reader left off, for the "New messages" line. */
	visit?: ReadingVisit;
	loadingOlder: boolean;
	olderError?: string;
	onLoadOlder(): void;
	approvalPending: boolean;
	inputPending: boolean;
	onDecide(requestId: string, decisionId: string): Promise<void>;
	onResolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	onRollback?(turnId: string): Promise<number>;
	/** Forks the session as a turn left it. Absent when session forks are off. */
	onFork?(turnId: string): Promise<void>;
	/** Every finished turn can be forked, not just the latest. */
	forkAnyTurn?: boolean;
	/** Branches before an earlier human prompt and resends it edited. */
	onEditMessage?(turnId: string, text: string, clientMessageId: string): Promise<void>;
	/** Whether a prompt is open in its inline editor, so the screen can make room. */
	onEditingChange?(editing: boolean): void;
	jumpToSequence?: number;
	onJumpHandled?(): void;
	/** An open question to show first, wherever it is in the conversation. */
	openAtQuestion?: string;
	/**
	 * The request the composer is currently answering. Its card here collapses to
	 * a record of what was asked, so the same decision never has two live sets of
	 * controls that could disagree.
	 */
	answeredBelow?: number;
	/** Setup progress for a session that is still starting. */
	startup?: TimelineStartup;
	/**
	 * A queued message that reads as sent: the one the agent takes next, which no
	 * one has taken yet (an AO Cloud worker's next message, or the one that woke a
	 * stopped orchestrator, which greets first). It shows here, not
	 * in the queue beside the composer, and is not working until its turn starts.
	 */
	nextTurnId?: string;
	/**
	 * How far a clear header covers the timeline's top (iOS 26's glass bar). The
	 * list insets itself for it, so the system blurs what scrolls beneath the
	 * bar; the empty states pad for it.
	 */
	underHeader?: number;
	/** What floats over the list's top below the header (the screen's banners). */
	topInset?: number;
	/** What floats over the list's end (the composer), so the newest message clears it. */
	bottomInset?: number;
	/**
	 * `bottomInset` is not measured yet. An opening conversation stays hidden
	 * until it is: shown before, it was padded for no composer and then slid up
	 * by the composer's height as that came in.
	 */
	insetsPending?: boolean;
	/** Told when the conversation stops being hidden for its opening, and when it goes. */
	onShownChange?: (shown: boolean) => void;
	/**
	 * Set when the composer floats over the list: the list makes room for the
	 * keyboard itself, less this much (see `listKeyboardOffset`).
	 */
	keyboardOffset?: number;
	/**
	 * On iOS a drag that reaches the keyboard pulls it down with the finger
	 * (interactive dismissal). Only for a screen that does the same on Android
	 * (ChatSessionScreen's KeyboardGestureArea), so the two platforms match.
	 */
	dragDismissesKeyboard?: boolean;
	/**
	 * How much the floating composer has grown past one line. The conversation
	 * rises by it, as scroll room below its end (the chat scroll view's
	 * `extraContentPadding`), so its start can still be scrolled to.
	 */
	composerGrowth?: SharedValue<number>;
	/** The request card in the composer's place, while it changes height. */
	cardGlide?: CardGlide;
	/**
	 * How much shorter the composer is drawn than `bottomInset` allows for
	 * (the pill closed, without its controls row). The jump to the newest
	 * message drops by it, to sit just above the pill as drawn.
	 */
	composerDeficit?: SharedValue<number>;
	/** Hides the jump to the newest message (while the composer is open); a flag, so only the jump re-renders. */
	jumpHidden?: Flag;
	/**
	 * A send the person just made. Its message is brought to the top of the
	 * list once, with room left below it for the reply (see `sentTurnRoom`).
	 */
	sendAnchor?: SendAnchor;
	/** Streaming replies' newer text than `snapshot` has (see useConversation's `liveReplies`). */
	liveReplies?: LiveReplies;
	/** What an empty conversation asks for, when not the default "Start with a task" (an orchestrator's). */
	emptyHeading?: string;
}) {
	const olderFailed = olderError !== undefined;
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const olderFeedback = usePressFeedback("button");
	const listRef = useRef<FlatList<ConversationGroup>>(null);
	// Follows new output only while the person is at the newest message: a drag
	// stops it, and only coming to rest at the end starts it again. Rows drawn
	// above as they scroll up change the content's size, and that must not read
	// as a reason to pull them back down.
	//
	// While it follows and no drag owns the list, Android moves the list in
	// native code (see createNativeFollow and ChatFollow): it holds what is on
	// screen still in the frame a row resizes, and glides after output. A row of
	// the last turn that shrank and grew back above the screen drew the
	// conversation low until a follow from JS caught up, and the JS glide and a
	// native hold undid each other's moves. It takes over once the list has
	// opened (the opening, still measuring, scrolls itself as on iOS), and
	// glides when the JS follow would, otherwise going straight to the end
	// (`opened` and `glides`, set below).
	const [follow] = useState(() => {
		const native = createNativeFollow(ChatScroll, () => findNodeHandle(listRef.current?.getNativeScrollRef() as Parameters<typeof findNodeHandle>[0] ?? null), () => state.onTaken());
		const sync = () => native.sync(state.opened && state.followsTail.current && !state.dragging.current, state.glides && state.settled);
		const state = { native, sync, onTaken: () => {}, opened: false, settled: false, glides: true, followsTail: watchedRef(true, () => sync()), dragging: watchedRef(false, () => sync()) };
		return state;
	});
	useEffect(() => () => follow.native.release(), [follow]);
	const followsTail = follow.followsTail;
	const [following, setFollowing] = useState(true);
	const [roomLift] = useState(createSentRoomLift);
	// Where the end was when the reader opened a row there (see `readerOpens`).
	const openedEnd = useRef<number | undefined>(undefined);
	const setFollowsTail = useCallback((next: boolean) => {
		openedEnd.current = undefined;
		followsTail.current = next;
		setFollowing(next);
		roomLift.setFollowing(next);
	}, [followsTail, roomLift]);
	// The list's own height and its content's, for `scrollToLatest`.
	const viewportHeight = useRef(0);
	const contentHeight = useRef(0);
	// Where the list was last scrolled to, for `revealField` when it cannot read
	// the field's place in the content, and for loading earlier history.
	const scrollOffset = useRef(0);
	// The content height the last scroll event reported, and the heights from
	// before the oldest page last landed (see `beforeOlderRowsMounted`).
	const scrollHeight = useRef(0);
	const olderLanding = useRef<(OlderLanding & { sequence: number }) | undefined>(undefined);
	// The room the list has made below its content: for the keyboard (see
	// `keyboardOffset`) and the lines typed into the composer (`composerGrowth`).
	// Where the list's end is, so what decides whether it is at the tail.
	const scrollInset = useRef(0);
	// Its keyboard's part alone: whether the keyboard is open, and the room a sent message gets under it.
	const keyboardInset = useRef(0);
	// A follow to the end from JS while the keyboard scrolls the list jumped it;
	// it waits for the keyboard to stop.
	const { moving: keyboardMoving, opening: keyboardOpening, onEnd: onKeyboardEnd } = useKeyboardMotion();
	const followAfterKeyboard = useRef(false);
	// Following new output glides on the UI thread (see useFollowGlide).
	const glide = useFollowGlide(keyboardMoving, () => { followAfterKeyboard.current = true; });
	// Native code took the list: a JS glide started while it was being handed
	// over (a follow, the jump to the newest message) stops, and native makes
	// the rest of the move. Two movers each read the other's steps as someone
	// else's scroll, and the JS one, aimed at an end that has since moved,
	// could leave the list short of the newest output.
	follow.onTaken = () => {
		glide.stop();
		follow.native.catchUp();
	};
	const followRef = glide.scrollRef;
	const reduceMotion = useReducedMotion();
	const roomCovered = useSharedValue(0);
	useEffect(() => roomLift.subscribe(() => { roomCovered.value = roomLift.covered(); }), [roomCovered, roomLift]);
	// A modal showing or hiding on Android reports a closed keyboard, which scrolls the list to an old position: it is held once the keyboard is really closed.
	const menuUp = useRef(false);
	const heldForMenu = useSharedValue(false);
	const holdForMenu = useCallback((up: boolean) => {
		menuUp.current = up;
		if (Platform.OS === "android") heldForMenu.value = up && !roomLift.keyboardOpen();
	}, [heldForMenu, roomLift]);
	useEffect(() => {
		const shown = KeyboardEvents.addListener("keyboardWillShow", (event) => roomLift.setKeyboard(event.height));
		const hidden = KeyboardEvents.addListener("keyboardDidHide", () => {
			roomLift.setKeyboard(0);
			if (menuUp.current) holdForMenu(true);
		});
		return () => { shown.remove(); hidden.remove(); };
	}, [holdForMenu, roomLift]);
	// The open keyboard's room, with the part of it a sent message's own room takes in.
	const keyboardRoom = () => keyboardInset.current + roomLift.coveredBy(keyboardOffset ?? 0);
	// keyboard-controller's chat scroll view moves the content with the keyboard
	// on the UI thread; a list that shrank and chased its end from JS jittered.
	// "always": "whenAtEnd" read a cached content size that could be stale.
	const renderScrollComponent = useMemo(() => keyboardOffset === undefined ? undefined : (props: ScrollViewProps) => (
		<FollowScrollView
			{...props}
			followRef={followRef}
			keyboardLiftBehavior="always"
			offset={keyboardOffset}
			extraContentPadding={composerGrowth}
			lift={roomLift}
			keyboardMoving={keyboardMoving}
			cardMoving={cardGlide?.moving}
			held={heldForMenu}
			onContentInsetChange={(insets) => {
				scrollInset.current = insets.bottom;
				keyboardInset.current = Math.max(0, insets.bottom - (composerGrowth ? composerGrowth.value : 0));
				// The reply filled room the open keyboard covered, which moved the end.
				if (roomLift.covering() && !keyboardMoving.value) requestAnimationFrame(() => latestFollowTail.current());
			}}
		/>
	), [cardGlide, composerGrowth, followRef, heldForMenu, keyboardMoving, keyboardOffset, roomLift]);
	// On Android the conversation is held to the composer through the keyboard's
	// stretch behind the navigation bar, where the composer has already come to
	// rest (ChatComposer's `dockRise`). Lines typed raise it as scroll room (see
	// `composerGrowth`); only a list without the chat's scroll view, which has
	// no room to give, is lifted by them instead. Lifted, the conversation's
	// start went under the header, past where any scroll reached.
	const keyboard = useReanimatedKeyboardAnimation();
	const keyboardRest = keyboardOffset === undefined ? 0 : keyboardOffset - KEYBOARD_END_GAP_TUCK;
	// A conversation shorter than the list is lifted only as far as it can
	// scroll, not on the straight line, so it is not held either.
	const fillsList = useSharedValue(false);
	const scrollRange = useSharedValue(0);
	const restingTop = Platform.OS === "ios" ? -underHeader : 0;
	useCardFollow(glide, { top: restingTop, range: scrollRange, growth: composerGrowth, card: keyboardOffset === undefined ? undefined : cardGlide });
	const growthLift = useAnimatedStyle(() => {
		const growth = composerGrowth && keyboardOffset === undefined ? composerGrowth.value : 0;
		let hold = 0;
		if (Platform.OS === "android" && keyboardOffset !== undefined && fillsList.value) {
			const height = -keyboard.height.value;
			const progress = keyboard.progress.value;
			const full = progress > 0.01 ? height / progress : 0;
			if (full > keyboardOffset && full > keyboardRest) {
				const lifted = height * (full - keyboardOffset) / full;
				const owed = Math.max(0, height - keyboardRest) * (full - keyboardOffset) / (full - keyboardRest);
				// Room the keyboard covers is not lifted, so it is not held back either.
				hold = (lifted - owed) * Math.max(0, full - keyboardOffset - roomCovered.value) / (full - keyboardOffset);
			}
		}
		return { transform: [{ translateY: hold - growth }] };
	}, [composerGrowth, keyboardOffset, keyboardRest, roomCovered]);
	const measureFill = () => {
		fillsList.value = viewportHeight.current > 0 && contentHeight.current >= viewportHeight.current;
		scrollRange.value = contentHeight.current - viewportHeight.current;
	};
	const latestFollow = useRef<() => void>(() => {});
	useEffect(() => onKeyboardEnd(() => latestFollow.current()), [onKeyboardEnd]);
	const dragging = follow.dragging;
	// Where the person's last drag let go (see `followsAfterRest`).
	const releasedAt = useRef<Release | undefined>(undefined);
	// Fixed when the list first draws (see `openingRow`); cleared while there is no list.
	const openedAt = useRef<number | undefined>(undefined);
	const [showJump, setShowJump] = useState(false);
	// The list opens a few rows above the end and scrolls the rest of the way as
	// those rows measure. Drawn while it did, the conversation showed and then
	// slid down to the newest message, so it stays hidden until its size holds
	// still and is shown already at the end.
	const [opened, setOpened] = useState(false);
	// Shown, the list can still be measuring: rows drawn in its next batch
	// moved the end in the frames after it appeared, and following there with a
	// glide read as the conversation scrolling as it opened. Until its size has
	// held still once more, the follow goes straight to the end (`glides`).
	// Not state: a render as it settled ran the list's next batch, and the end
	// those rows moved was glided to.
	const settleFollow = () => {
		follow.settled = true;
		follow.sync();
	};
	const openingSettle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	// A busy JS thread can run the wait out before the list has scrolled to its
	// end: shown then, the conversation jumped there in the frames after it
	// appeared. One still short of its end waits again. Our own scroll there
	// counts as arrived: Android often reports no event for it, and waiting on
	// one held the opening hidden to its cap. No scroll of ours yet is not arrived.
	const reveal = () => {
		const end = endOffset();
		if (followsTail.current && Math.abs(end - scrollOffset.current) > 1 && (scrolledToEnd.current === undefined || Math.abs(end - scrolledToEnd.current) > 1)) {
			openingSettle.current = setTimeout(reveal, OPENING_SETTLE_MS);
			return;
		}
		setOpened(true);
	};
	const settleOpening = () => {
		if (follow.settled) return;
		clearTimeout(openingSettle.current);
		if (opened) {
			openingSettle.current = setTimeout(settleFollow, OPENING_SETTLE_MS);
			return;
		}
		// Measured, the inset pads the list, and the size change that makes
		// starts the wait again: a wait started when the inset came in could end
		// before a busy frame had laid the padding out.
		if (insetsPending) return;
		openingSettle.current = setTimeout(reveal, OPENING_SETTLE_MS);
	};
	useEffect(() => {
		const cap = setTimeout(() => setOpened(true), OPENING_REVEAL_CAP_MS);
		return () => { clearTimeout(cap); clearTimeout(openingSettle.current); };
	}, []);
	useEffect(() => {
		if (!opened) return;
		onShownChange?.(true);
		return () => onShownChange?.(false);
	}, [onShownChange, opened]);
	// Settling starts at the reveal, and lasts no longer than the opening could.
	useEffect(() => {
		if (!opened) return;
		clearTimeout(openingSettle.current);
		openingSettle.current = setTimeout(settleFollow, OPENING_SETTLE_MS);
		const cap = setTimeout(settleFollow, OPENING_REVEAL_CAP_MS);
		return () => clearTimeout(cap);
	}, [opened]);
	// Earlier history loads by itself as the person scrolls up to it (within a
	// screen of the top), and when what is loaded does not fill the list. Not
	// while the list opens: it starts at the top before scrolling to the end.
	// Once per page: a load that brought nothing leaves the same oldest
	// message, and asking again on every scroll event would hammer the
	// machine; the person's next drag tries again. One that failed waits for a
	// tap on the header row: offline, every drag would fail again.
	const olderAskedAt = useRef<number | undefined>(undefined);
	const loadOlderNear = (offset: number) => {
		if (!opened || !snapshot.hasMoreBefore || loadingOlder || olderFailed || olderAskedAt.current === snapshot.oldestSequence) return;
		const fills = contentHeight.current >= viewportHeight.current;
		if (fills && !nearsOlderHistory(offset, viewportHeight.current)) return;
		olderAskedAt.current = snapshot.oldestSequence;
		onLoadOlder();
	};
	const latestLoadOlderNear = useRef(loadOlderNear);
	latestLoadOlderNear.current = loadOlderNear;
	// Set as the page's rows commit, before any event sent after them is read.
	useLayoutEffect(() => {
		olderLanding.current = { sequence: snapshot.oldestSequence, heights: [scrollHeight.current, contentHeight.current], offset: scrollOffset.current, at: Date.now() };
	}, [snapshot.oldestSequence]);
	// Whether a scroll event may ask for earlier history: not one sent before
	// the page that just landed mounted.
	const advancedPhase = useRef<"drag" | "glide" | undefined>(undefined);
	const lastScroll = useRef<ScrollPosition | undefined>(undefined);
	const readsLandedRows = ({ contentOffset, contentSize }: NativeScrollEvent, canRequest = true) => {
		const previous = lastScroll.current;
		const current = { height: contentSize.height, offset: contentOffset.y };
		scrollHeight.current = current.height;
		lastScroll.current = current;
		const landing = olderLanding.current;
		if (landing && beforeOlderRowsMounted(landing, current, viewportHeight.current, Date.now())) {
			const phase = releasedAt.current ? "glide" : "drag";
			if (!canRequest || !dragging.current || advancedPhase.current === phase || !scrollingThroughFold(landing, previous, current, contentHeight.current, viewportHeight.current)) return false;
			advancedPhase.current = phase;
		}
		olderLanding.current = undefined;
		return true;
	};
	// A drag that let go at the top while a page was landing is held like any
	// event from then, and no event may follow it (the list at rest). Once the
	// stale window ends it is asked again, from where the last event (the
	// release, or momentum after it: a fling down carried the list screens
	// away) now is, unless a newer drag has started: that one asks from its
	// own release.
	const heldRelease = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(heldRelease.current), []);
	const loadOlderAfterLanding = () => {
		const landing = olderLanding.current;
		if (!landing) return;
		clearTimeout(heldRelease.current);
		heldRelease.current = setTimeout(() => {
			const last = lastScroll.current;
			if (!dragging.current && last) latestLoadOlderNear.current(releaseAfterLanding(last, contentHeight.current));
		}, Math.max(0, landing.at + OLDER_LANDING_STALE_MS - Date.now()));
	};
	// A short page that does not fill the list has nothing to scroll; it loads
	// once opened and as each page lands. A list that fills waits for a scroll:
	// right after a page lands the offset read here is from before the list
	// held its place, and still near the top it would load the next page too.
	useEffect(() => {
		if (contentHeight.current < viewportHeight.current) latestLoadOlderNear.current(scrollOffset.current);
	}, [opened, loadingOlder, snapshot.hasMoreBefore, snapshot.oldestSequence]);
	// Held above the virtualized list so a "Worked for" fold keeps its state when its row scrolls away and back.
	const [openWorked, setOpenWorked] = useState<ReadonlySet<string>>(() => new Set());
	const toggleWorked = (key: string) => {
		if (!openWorked.has(key)) readerOpens();
		setOpenWorked((current) => {
			const next = new Set(current);
			if (!next.delete(key)) next.add(key);
			return next;
		});
	};
	// Usage is snapshot state, not conversation. Reasoning stays available in the
	// durable record but hidden on mobile: prose and work are the primary surface.
	const openingTurnId = startup?.view.openingTurnId;
	// A starting session's brief, else the message the agent takes next, reads as sent.
	const sentTurnId = openingTurnId ?? nextTurnId;
	// The send under way in this conversation (see `sendAnchor`).
	const anchor = sendAnchor?.conversationId === snapshot.conversationId ? sendAnchor : undefined;
	// A message just sent shows at once, drawn from the send until the conversation has it.
	// Matched against every item: a send the daemon queued sits in the queue, not the list.
	const orchestrator = useOrchestratorChat();
	const items = useMemo(() => {
		const all = readableConversationItems(snapshot, sentTurnId, orchestrator.on || orchestrator.botReplies);
		const said = orchestrator.v2 ? orchestratorV2Items(all, snapshot.turns, true, snapshot.items) : orchestrator.hadOrchestrator ? orchestratorV2Items(all, snapshot.turns, false, snapshot.items) : all;
		// A reaction shows on its message's bubble; one that brought worker reports stays for those.
		const readable = orchestrator.v2 || orchestrator.hadOrchestrator ? said.filter((item) => !reactionOf(item) || (item.kind === "message" && piggybackedUpdates(item).length > 0)) : said;
		if (!anchor?.text || snapshot.items.some((item) => matchesSend(item, anchor))) return readable;
		const optimistic = optimisticSentItem(anchor, newestSequence(snapshot.items));
		return optimistic ? [...readable, optimistic] : readable;
	}, [anchor, orchestrator.on, orchestrator.botReplies, orchestrator.v2, orchestrator.hadOrchestrator, sentTurnId, snapshot]);
	// What its chat held before it became an orchestrator keeps the look it had.
	const eras = useMemo(() => orchestrator.face || orchestrator.hadOrchestrator ? orchestratorEras(items, Boolean(orchestrator.face)) : undefined, [items, orchestrator.face, orchestrator.hadOrchestrator]);
	const beforeOrchestrator = useMemo(() => eras && new Set(items.filter((_, index) => !eras[index]).map((item) => item.id)), [eras, items]);
	const firstNewId = useMemo(() => visit && firstNewReplyId(beforeOrchestrator ? items.filter((item) => !beforeOrchestrator.has(item.id)) : items, visit), [beforeOrchestrator, items, visit]);
	const asked = questionInChat(snapshot, Boolean(orchestrator.face));
	const askedId = asked?.id;
	const queuedAnswersRef = useRef<ReadonlySet<string>>(new Set());
	const queuedAnswers = useMemo(() => {
		const next = queuedAnswerRequestIds(snapshot, sentTurnId);
		const previous = queuedAnswersRef.current;
		if (next.size === previous.size && [...next].every((id) => previous.has(id))) return previous;
		queuedAnswersRef.current = next;
		return next;
	}, [snapshot, sentTurnId]);
	const openQuestion = useMemo(() => askedId === undefined ? undefined : { id: askedId, harness: snapshot.harness, onResolve: onResolveInput }, [askedId, onResolveInput, snapshot.harness]);
	// Each worker's newest report, read once per item list and kept as the same set
	// until some worker reports again, so settled rows stay idle while a reply streams.
	const latestKeys = useMemo(() => latestWorkerUpdateKeys(items), [items]);
	const latestSignature = useMemo(() => [...latestKeys].sort().join("\n"), [latestKeys]);
	// Keyed on the signature, not the set: a new set with the same keys keeps the old one.
	const latestUpdates = useMemo(() => latestKeys, [latestSignature]);
	// Where older pages joined, so their rows go in above the ones being read.
	const pageSeams = usePageSeams(items, snapshot);
	// A turn that ran across a V1/V2 switch splits there, so each side draws in its own version.
	const seams = useMemo(() => {
		const crossings = eras ? orchestratorEraSeams(items, eras) : undefined;
		return crossings?.size ? new Set([...pageSeams, ...crossings]) : pageSeams;
	}, [eras, items, pageSeams]);
	const plan = useMemo(() => conversationTimelineRenderPlan(snapshot, items, seams), [items, seams, snapshot.turns]);
	// An empty conversation draws no list: native code lets go of the one it
	// had, and a list drawn again is handed over on its first layout.
	const listShown = plan.kind !== "empty";
	useEffect(() => {
		if (!listShown) follow.native.release();
	}, [follow, listShown]);
	const groups = useStableGroups(plan.groups);
	const nextGroupStart = groups[1]?.items[0]?.sequence;
	const measureFold = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
		const page = olderLanding.current;
		if (page?.sequence === snapshot.oldestSequence && nextGroupStart !== undefined && nextGroupStart === olderAskedAt.current) {
			page.segmentHeight = nativeEvent.layout.height;
		}
	}, [nextGroupStart, snapshot.oldestSequence]);
	const inBubbles = useCallback((group: ConversationGroup) => Boolean(beforeOrchestrator && !beforeOrchestrator.has(group.items[0]?.id ?? "")), [beforeOrchestrator]);
	const joins = useMemo(() => beforeOrchestrator ? joinsBetween(groups, inBubbles, firstNewId) : undefined, [beforeOrchestrator, firstNewId, groups, inBubbles]);
	// iOS insets the list for the clear header itself (`contentInsetAdjustmentBehavior`);
	// Android has no such inset, so its first message sat behind the header's frost.
	const headerPad = Platform.OS === "ios" ? 0 : underHeader;
	// Over a floating composer, its height and then a comfortable gap: the
	// reply's action row ended flush against the pill. Never less: ending the
	// list inside the composer's height hid a last activity row under the dock.
	// The keyboard takes back a little of the gap (see `keyboardOffset`).
	const endPad = bottomInset ? bottomInset + CONVERSATION_END_GAP : space.xxxl;
	const { floor, holding, settling, onContentHeight } = useContentFloor(following);
	const contentStyle = useMemo(() => {
		const padded = headerPad || topInset || bottomInset
			? [styles.content, { paddingTop: space.md + headerPad + topInset, paddingBottom: endPad }]
			: styles.content;
		return floor === undefined ? padded : [padded, { minHeight: floor }];
	}, [bottomInset, endPad, floor, headerPad, styles.content, topInset]);
	// The list's height as state, for the room a sent message's turn holds open.
	const [listHeight, setListHeight] = useState(0);
	// The send's message (or steer), drawn at once and then the conversation's
	// own. Its turn holds open the screen below it (`sentTurnRoom`), so at the
	// end of the list the message rests near the top and Thinking, Working, tool
	// rows and the reply fill in beneath it without moving anything; only a
	// reply that outgrows the room scrolls the list. A steer sits inside the
	// running turn, so the room starts at the message, not the turn's top.
	const sent = useMemo(() => {
		if (!anchor) return undefined;
		let fallback: { index: number; item: ConversationItem } | undefined;
		for (let index = groups.length - 1; index >= 0; index--) {
			for (const item of groups[index].items) {
				if (!matchesSend(item, anchor)) continue;
				// The send's own key first; another match only stands in for it.
				if (anchor.clientMessageId && sentItemId(item) === anchor.clientMessageId) return { index, item };
				fallback ??= { index, item };
			}
		}
		return fallback;
	}, [anchor, groups]);
	const anchorFound = sent ? anchor : undefined;
	const awaitingKey = sent && awaitsTurn(snapshot, sent.item, nextTurnId) ? groups[sent.index].key : undefined;
	// The keyboard the message is laid out above, taken once per send in an
	// effect (a shared value is not read while rendering): none for a send that
	// closes it (the send button) or while it is closing. Read from the keyboard
	// alone, a button send often came before the keyboard reported moving, so
	// the open keyboard was taken out of the room and the message rested
	// halfway down rather than near the top.
	// Sends are told apart by `at`: the screen updates an anchor when its send returns.
	const sentAt = anchorFound?.at;
	const sentClosesKeyboard = Boolean(anchorFound?.closesKeyboard);
	// For the send's move (`broughtUp`), which runs once per send.
	const closesKeyboardRef = useRef(sentClosesKeyboard);
	closesKeyboardRef.current = sentClosesKeyboard;
	// Before paint: a frame with the last turn's room gone and this one's not yet
	// laid out shrank the content, and iOS pulled the list up to its new end.
	const [roomKeyboard, setRoomKeyboard] = useState<{ at: number; keyboard: number } | undefined>(undefined);
	useLayoutEffect(() => {
		if (sentAt === undefined || roomKeyboard?.at === sentAt) return;
		const closing = sentClosesKeyboard || (keyboardMoving.value && !keyboardOpening.value);
		setRoomKeyboard({ at: sentAt, keyboard: closing ? 0 : keyboardRoom() });
		if (closing) roomLift.hold();
		else roomLift.release();
	}, [sentAt, sentClosesKeyboard, keyboardMoving, keyboardOpening, roomKeyboard]);
	// Only while the turn is the newest row: room above a later row would be a gap.
	// The message's row is measured from its first frame (so it is not redrawn
	// once the room comes); the room follows once the keyboard is known.
	// PR feedback queued behind the running turn draws below it, and below its room.
	const roomKey = sent && sent.index === newestLiveGroupIndex(groups, nextTurnId) ? groups[sent.index].key : undefined;
	const roomItem = roomKey ? sent?.item.id : undefined;
	const room = roomKey && listHeight && roomKeyboard?.at === sentAt
		? sentTurnRoom({ listHeight, keyboard: roomKeyboard?.keyboard ?? 0, topClear: underHeader + topInset + space.md, endPad, share: SENT_ROOM_SHARE })
		: 0;
	// Recomputed per snapshot but kept by identity while its contents are the
	// same, so `extraData` changes (and every row re-renders) only when they do.
	const nextEdits = useMemo(() => onEditMessage ? editableHumanTurns(snapshot) : undefined, [onEditMessage, snapshot]);
	const editsRef = useRef(nextEdits);
	if (!sameEditableTurns(editsRef.current, nextEdits)) editsRef.current = nextEdits;
	const edits = editsRef.current;
	const latestForkTurnId = useMemo(() => latestForkableTurnId(snapshot.turns), [snapshot.turns]);
	const stopFollowingTail = useCallback(() => setFollowsTail(false), [setFollowsTail]);
	const { editDraft, editing, detached, startEdit, cancelEdit, submitEdit } = useMessageEdit({ items: snapshot.items, onEditMessage, onEditingChange, onStart: stopFollowingTail });
	// Back closes the edit first, as Escape does on the desktop, rather than
	// leaving the conversation with the draft. A JS back listener never hears
	// predictive back on Android, so this guards the screen's removal instead.
	usePreventRemove(editing, cancelEdit);
	const rowState = useMemo(() => ({ openWorked, edits, editDraft, firstNewId, roomKey, room, roomItem, sentAt }), [editDraft, edits, firstNewId, openWorked, room, roomItem, roomKey, sentAt]);
	const jumpViewPosition = 0.18;
	// Where the native scrollToEnd lands: past its content inset, the keyboard's and the typed lines' room.
	const endOffset = () => contentEnd(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop);
	// A glide needs the chat's own scroll view, a list that has opened and settled, and motion.
	const glides = () => keyboardOffset !== undefined && follow.settled && !reduceMotion && viewportHeight.current > 0;
	// The native follow starts once the list has opened, and glides when this one would: once settled, not under Reduce Motion or without the chat's scroll view.
	useEffect(() => {
		follow.opened = opened;
		follow.glides = keyboardOffset !== undefined && !reduceMotion;
		follow.sync();
	}, [follow, keyboardOffset, opened, reduceMotion]);
	const drawnRects = () => {
		const scroll = listRef.current?.getNativeScrollRef() as (ViewInstance & { getInnerViewRef?(): ViewInstance | null }) | null | undefined;
		return { frame: scroll?.getBoundingClientRect(), content: scroll?.getInnerViewRef?.()?.getBoundingClientRect() };
	};
	const committedEnd = () => contentEnd(drawnRects().content?.height ?? contentHeight.current, viewportHeight.current - scrollInset.current, restingTop);
	// Following the end past a row the reader opened loses it; the follow resumes if the end hardly moved.
	const { readerOpens, afterOpening, heldHeightGone } = useStableFunctionProps({
		readerOpens: () => {
			if (!followsTail.current) return;
			const end = committedEnd();
			glide.stop();
			setFollowsTail(false);
			openedEnd.current = end;
		},
		afterOpening: () => {
			if (openedEnd.current === undefined) return;
			const added = committedEnd() - openedEnd.current;
			openedEnd.current = undefined;
			if (added >= RESUME_SLOP) return setShowJump(true);
			setFollowsTail(true);
			requestAnimationFrame(() => latestFollowTail.current());
		},
		// Nothing resumes the follow while the height is held, and letting go of it may report no scroll.
		heldHeightGone: () => {
			if (followsTail.current || dragging.current || Date.now() < leavesEndUntil.current) return;
			// Android drops the last scroll event of a burst, so where the content is drawn has to agree.
			const { frame, content } = drawnRects();
			const drawn = frame && content ? frame.y - content.y : scrollOffset.current;
			if (committedEnd() - Math.min(drawn, scrollOffset.current) >= RESUME_SLOP) return setShowJump(true);
			setFollowsTail(true);
			setShowJump(false);
			requestAnimationFrame(() => latestFollowTail.current());
		},
	});
	// Measured as the row opens: the next `onContentSizeChange` can be about an older page landing.
	useLayoutEffect(() => {
		if (!following) afterOpening();
	}, [afterOpening, following]);
	const wasHeld = useRef(false);
	useLayoutEffect(() => {
		if (wasHeld.current && !holding) heldHeightGone();
		wasHeld.current = holding;
	}, [heldHeightGone, holding]);
	// The ScrollView's own end, not FlatList's: FlatList measures to the last row
	// and footer and leaves out the content's bottom padding, so it stopped short
	// of the newest message by the composer's height.
	//
	// Under the iOS glass header the list rests at minus the header's height
	// (`contentInsetAdjustmentBehavior`), but the native scrollToEnd never goes
	// above 0. A conversation shorter than the screen was pushed up under the
	// header by exactly that much, jumping there as it opened. Short content
	// scrolls to its true end here instead, which is never above the header,
	// and nothing scrolls until the list has measured itself (the content can
	// report its size first; `onLayout` then makes the scroll).
	// Where our last scroll to the end was sent, which may report no event (`reveal`).
	const scrolledToEnd = useRef<number | undefined>(undefined);
	const scrollToLatest = (requestedAnimated: boolean, native = false) => {
		const animated = requestedAnimated && !reduceMotion;
		if (animated && !native && glides()) {
			glide.glideTo(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop, viewportHeight.current);
			return;
		}
		glide.stop();
		const scroll = listRef.current?.getNativeScrollRef() as { scrollToEnd?(options: { animated: boolean }): void } | null | undefined;
		const clampsUnderHeader = Platform.OS === "ios" && underHeader > 0;
		if (clampsUnderHeader && !viewportHeight.current) return;
		const overflow = contentHeight.current - (viewportHeight.current - scrollInset.current);
		// `scrollToOffset` passes a negative offset through; FlatList's own
		// scrollToEnd, the fallback below, clamps it to 0. The native scrollTo
		// then clamps to the list's own content inset, which leaves out the one
		// the header adds, unless `scrollToOverflowEnabled` is set (it is, below).
		if (clampsUnderHeader && overflow < 0) listRef.current?.scrollToOffset({ offset: Math.max(overflow, -underHeader), animated });
		else if (scroll?.scrollToEnd) scroll.scrollToEnd({ animated });
		else listRef.current?.scrollToEnd({ animated });
		// A scroll of ours may report no event (iOS throttles them): the next glide starts here.
		// A native animated one reports where it ended (`settle`).
		if (viewportHeight.current && !native) glide.place(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop);
		scrolledToEnd.current = endOffset();
	};
	// A send's move to its message is one native animated scroll. The send
	// closes the keyboard, which moves the list on its own, and iOS drops some of
	// the scroll events for that, so a glide could start from where the list was
	// and jump; the native scroll starts from where it is. Follows asked for
	// while it runs wait for it to end (`settle`, or the cap on Android).
	// `awaiting` and `pending` hold the send's `at`: waiting for its room, then
	// for the keyboard; `scroll` numbers each move so a late cap ends only its own.
	// `closesKeyboard` is the send's (see `SendAnchor`); `keyboardWaited` is set
	// once its move has waited for the keyboard to close.
	const sendScroll = useRef<{ awaiting?: number; pending?: number; until: number; owed: boolean; scroll: number; closesKeyboard?: boolean; keyboardWaited?: boolean }>({ until: 0, owed: false, scroll: 0 });
	const latestFollowTail = useRef<() => void>(() => {});
	const endSendScroll = () => {
		const send = sendScroll.current;
		if (!send.until) return false;
		const owed = send.owed;
		send.until = 0;
		send.owed = false;
		return owed;
	};
	// Output that outgrows the list while it follows is glided along, one motion
	// however often the end moves; the opening list, still measuring, snaps.
	const followToLatest = () => {
		const send = sendScroll.current;
		// The message is in but its room is not laid out yet; the move waits for it (`roomPlaced`).
		if (send.awaiting !== undefined) return;
		if (send.pending !== undefined) {
			// A send that closes the keyboard moves once it has closed. Started
			// before the keyboard reported moving, the native scroll aimed at an end
			// that the closing keyboard then moved, and stopped short of it.
			if (send.closesKeyboard && !send.keyboardWaited && keyboardOffset !== undefined && keyboardRoom() > 0) {
				send.keyboardWaited = true;
				followAfterKeyboard.current = true;
				const at = send.pending;
				// No keyboard event comes when nothing was open to close.
				setTimeout(() => { if (send.pending === at) latestFollow.current(); }, KEYBOARD_CLOSE_CAP_MS);
				return;
			}
			send.pending = undefined;
			if (glides()) {
				const scroll = ++send.scroll;
				// A drag let go before the send no longer decides how this scroll ends (see `onMomentumScrollBegin`).
				releasedAt.current = undefined;
				send.until = Date.now() + SEND_SCROLL_MS;
				send.owed = false;
				scrollToLatest(true, true);
				setTimeout(() => { if (send.scroll === scroll && endSendScroll()) latestFollowTail.current(); }, SEND_SCROLL_MS);
				return;
			}
		}
		if (Date.now() < send.until) {
			send.owed = true;
			return;
		}
		// On Android with the native follow it makes this move (see `follow`):
		// asked rather than left to notice, as a list a send's scroll or a
		// resumed follow left short of the end is one it took as moved away.
		if (follow.native.following()) {
			glide.stop();
			follow.native.catchUp();
			return;
		}
		if (glides()) glide.glideTo(contentHeight.current, viewportHeight.current - scrollInset.current, restingTop, viewportHeight.current);
		else scrollToLatest(false);
	};
	// The follow to the newest message that output and measuring rows ask for.
	// It runs a frame after it was asked for, so it checks again: a drag that
	// began in between has stopped the follow, and scrolling to the end then
	// carried the person back mid-fling.
	const cardRest = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(cardRest.current), []);
	const followTail = () => {
		if (!followsTail.current || dragging.current) return;
		const cardRests = Math.max((cardGlide?.restsAt.value ?? 0) - Date.now(), cardGlide?.moving.value ? CARD_MOVING_RECHECK_MS : 0);
		if (cardRests > 0) {
			clearTimeout(cardRest.current);
			cardRest.current = setTimeout(() => latestFollowTail.current(), cardRests);
			return;
		}
		if (keyboardOffset !== undefined && keyboardMoving.value) {
			followAfterKeyboard.current = true;
			return;
		}
		followToLatest();
	};
	latestFollowTail.current = followTail;
	// Android scrolls for a taller composer a frame later, at times before the room it makes has landed: the list then stops short.
	const growthFollow = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(growthFollow.current), []);
	const followGrowth = useCallback(() => {
		clearTimeout(growthFollow.current);
		growthFollow.current = setTimeout(() => latestFollowTail.current(), GROWTH_FOLLOW_MS);
	}, []);
	useAnimatedReaction(() => composerGrowth?.value, (growth, before) => {
		if (Platform.OS === "android" && before != null && growth !== before) scheduleOnRN(followGrowth);
	}, [composerGrowth, followGrowth]);
	latestFollow.current = () => {
		if (!followAfterKeyboard.current) return;
		followAfterKeyboard.current = false;
		if (!followsTail.current) return;
		// A send whose room is not laid out yet moves once it is (`roomPlaced`), not with a snap now.
		if (sendScroll.current.awaiting !== undefined) return;
		// A send that waited for the keyboard to close makes its move now.
		if (sendScroll.current.pending !== undefined) followToLatest();
		else scrollToLatest(false);
	};
	// On Android the native follow is handed the list here and makes the rest of the move once it has it (`onTaken`).
	const jumpToLatest = () => { endSeek(); releasedAt.current = undefined; setFollowsTail(true); setShowJump(false); scrollToLatest(true); };

	// The send's message is in the list: bring it up once, unless the person has
	// their finger on the list. The move waits for the room below the message
	// (its turn reports it laid out, `roomPlaced`), so the list's end already
	// holds the message near the top; the move itself is `sendScroll`'s.
	const broughtUp = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (sentAt === undefined || broughtUp.current === sentAt) return;
		broughtUp.current = sentAt;
		if (dragging.current || (!followsTail.current && Date.now() - sentAt > SEND_INTENT_MS)) return;
		endSeek();
		setFollowsTail(true);
		setShowJump(false);
		sendScroll.current.awaiting = sentAt;
		sendScroll.current.closesKeyboard = closesKeyboardRef.current;
		sendScroll.current.keyboardWaited = false;
		// A message whose row cannot report (drawn inside a folded run) moves without waiting long.
		const cap = setTimeout(() => latestRoomPlaced.current(), ROOM_PLACE_CAP_MS);
		return () => {
			clearTimeout(cap);
			// The send failed or the session changed before the move: no move is
			// made for it, and a follow it held back goes now.
			const send = sendScroll.current;
			const held = send.awaiting === sentAt;
			if (held) send.awaiting = undefined;
			if (send.pending === sentAt) send.pending = undefined;
			if (held) requestAnimationFrame(() => latestFollowTail.current());
		};
	}, [sentAt]);
	const roomPlaced = useCallback(() => latestRoomPlaced.current(), []);
	const latestRoomPlaced = useRef(() => {});
	latestRoomPlaced.current = () => {
		const send = sendScroll.current;
		if (send.awaiting === undefined) return;
		send.pending = send.awaiting;
		send.awaiting = undefined;
		requestAnimationFrame(() => latestFollowTail.current());
	};

	// Live replies' pacing, kept per conversation: a switch to another session
	// starts clean, and its replies already streaming are not replayed.
	const [pacing] = useState<ReplyPacing>(() => ({ progress: new Map(), live: { current: false } }));
	const conversationId = snapshot.conversationId;
	const stopGlide = useRef(glide.stop);
	stopGlide.current = glide.stop;
	useEffect(() => {
		pacing.progress.clear();
		pacing.live.current = false;
		stopGlide.current();
		const live = setTimeout(() => { pacing.live.current = true; }, OPENING_REVEAL_CAP_MS);
		return () => clearTimeout(live);
	}, [conversationId, pacing]);

	useEffect(() => {
		if (jumpToSequence === undefined) return;
		// Match the group that CONTAINS the sequence, not one whose anchor equals
		// it: a group's anchor is its first item, so an activity partway through a
		// turn never matched and the jump silently did nothing.
		const index = groups.findIndex((group) => group.anchor === jumpToSequence || group.items.some((item) => item.sequence === jumpToSequence));
		if (index >= 0) {
			setFollowsTail(index === groups.length - 1);
			setShowJump(!followsTail.current);
			requestAnimationFrame(() => listRef.current?.scrollToIndex({ index, animated: true, viewPosition: jumpViewPosition }));
		}
		onJumpHandled?.();
	}, [groups, jumpToSequence, jumpViewPosition, onJumpHandled, setFollowsTail]);

	// The keyboard shrinks the list, so bring the prompt being edited back into view.
	const editingTurnId = editDraft?.turnId;
	const revealEdit = useCallback(() => {
		if (!editingTurnId) return;
		const index = groupIndexOfTurn(groups, editingTurnId);
		if (index < 0) return;
		// A row is the whole turn, so pin its top (the prompt) to the top of the
		// viewport.
		requestAnimationFrame(() => listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0, viewOffset: space.md + underHeader + topInset }));
	}, [editingTurnId, groups, topInset, underHeader]);
	useEffect(() => {
		if (!editingTurnId) return;
		revealEdit();
		const subscription = Keyboard.addListener("keyboardDidShow", revealEdit);
		return () => subscription.remove();
		// Only when an edit opens or the keyboard settles: following every refresh
		// would pull the list back while the person scrolls to read.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [editingTurnId]);

	// Stable for the life of the list, so a memoized turn is not re-rendered by a new handler.
	const rowHandlers = useStableFunctionProps({ onDecide, onResolveInput, onRollback, onFork, startEdit, cancelEdit, submitEdit, revealEdit, toggleWorked });

	// A request-form field that takes focus comes into view above the keyboard
	// and the composer: the list does not scroll a focused child into view (see
	// `scrollsChildToFocus`). It is measured once the keyboard is up, and only a
	// field that is hidden moves the list, by as little as shows it, so focusing
	// one in view never nudges the conversation.
	//
	// A field focused with the keyboard down waits for it to finish opening (and
	// for the list's lift with it); with it up, nothing moves first. Only the
	// newest focus is revealed: an earlier field's wait or measurement is
	// cancelled, so it never scrolls back to that field once another took focus.
	const [fieldReveals] = useState(() => createFieldReveals(Keyboard, FIELD_REVEAL_WAIT_MS));
	useEffect(() => fieldReveals.cancel, [fieldReveals]);
	const revealField = useCallback((field: ViewInstance | null, input?: ViewInstance | null) => {
		const scroll = listRef.current?.getNativeScrollRef() as (ViewInstance & { getInnerViewRef?(): ViewInstance | null }) | null | undefined;
		if (!field || !scroll?.measureInWindow) {
			fieldReveals.cancel();
			return;
		}
		// The input on its own, so a long hint never keeps it under the keyboard.
		const measureInput = (done: (top?: number, height?: number) => void) => {
			if (input?.measureInWindow) input.measureInWindow((_x, top, _width, height) => done(top, height));
			else done();
		};
		fieldReveals.request((isCurrent) => requestAnimationFrame(() => {
			if (!isCurrent()) return;
			field.measureInWindow((_x, fieldTop, _width, fieldHeight) => measureInput((inputTop, inputHeight) => scroll.measureInWindow((_listX, listTop, _listWidth, listHeight) => {
				const listBottom = listTop + listHeight;
				const keyboardTop = Keyboard.isVisible() ? Keyboard.metrics()?.screenY : undefined;
				const spans = {
					fieldTop,
					fieldBottom: fieldTop + fieldHeight,
					inputTop,
					inputBottom: inputTop === undefined || inputHeight === undefined ? undefined : inputTop + inputHeight,
					visibleTop: listTop + underHeader + topInset + space.md,
					visibleBottom: Math.min(listBottom, keyboardTop ?? listBottom) - bottomInset - space.md,
				};
				const scrollTo = (offset: number) => {
					const target = fieldRevealOffset({ ...spans, offset });
					// A later focus took over while this one measured.
					if (target === undefined || !isCurrent()) return;
					// A move of ours, not the person's: the list stops following new
					// output until it comes back to the end.
					setFollowsTail(false);
					listRef.current?.scrollToOffset({ offset: Math.max(target, Platform.OS === "ios" ? -underHeader : 0), animated: true });
				};
				if (fieldRevealOffset({ ...spans, offset: 0 }) === undefined) return;
				// The list's offset right now, from where the field sits in the content
				// and on screen: the last scroll event can trail the keyboard's lift.
				const content = scroll.getInnerViewRef?.();
				if (content) field.measureLayout(content, (_contentX, contentTop) => scrollTo(listTop + contentTop - fieldTop), () => scrollTo(scrollOffset.current));
				else scrollTo(scrollOffset.current);
			})));
		}));
	}, [bottomInset, fieldReveals, setFollowsTail, topInset, underHeader]);

	const finder = useContext(MessageActionsContext)?.finder;
	const openedQuestion = useRef<string | undefined>(undefined);
	const sought = useRef<{ source: MessageSource; pages: number; quiet?: boolean; until?: number; jumpAt?: number; jumped?: boolean; restsAt?: number } | undefined>(undefined);
	const seekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(seekTimer.current), []);
	const leavesEndUntil = useRef(0);
	// Loading pages for a seek pauses the follow; one that ends without moving the list resumes it.
	const pausedFollow = useRef(false);
	const pauseFollow = () => {
		if (leavesEndUntil.current !== Infinity) pausedFollow.current = followsTail.current;
		leavesEndUntil.current = Infinity;
		setFollowsTail(false);
	};
	const resumeFollow = useCallback(() => {
		if (leavesEndUntil.current !== Infinity) return;
		leavesEndUntil.current = 0;
		if (pausedFollow.current) setFollowsTail(true);
	}, [setFollowsTail]);
	const stopGliding = glide.stop;
	const leaveEnd = useCallback(() => {
		stopGliding();
		sendScroll.current.until = 0;
		leavesEndUntil.current = Date.now() + LEAVE_END_MS;
		setFollowsTail(false);
		setShowJump(true);
	}, [setFollowsTail, stopGliding]);
	const { timeline } = useContext(CardPickerContext);
	// Android reports a scroll only every 100 ms (`scrollEventThrottle`) and can drop the last one, so the list is
	// taken to be at its end while it follows, and a rise starts from the very place it was measured at.
	const raisedFrom = useRef<number | undefined>(undefined);
	const restsAt = useRef((): number => 0);
	restsAt.current = () => {
		if (followsTail.current) return contentEnd(contentHeight.current, viewportHeight.current - (composerGrowth?.value ?? 0), restingTop);
		return raisedFrom.current ??= glide.position.value;
	};
	const listPosition = glide.position;
	useEffect(() => {
		timeline.current = {
			settle: (by) => {
				const from = restsAt.current();
				listPosition.value = from;
				raisedFrom.current = by ? from + by : undefined;
			},
			place: (view, then) => {
				const scroll = listRef.current?.getNativeScrollRef() as (ViewInstance & { getInnerViewRef?(): ViewInstance | null }) | null | undefined;
				const content = scroll?.getInnerViewRef?.();
				if (scroll && content) scroll.measureInWindow((_listX, listTop) => view.measureLayout(content, (_x, top, _width, height) => then(listTop + top - restsAt.current(), height), () => {}));
			},
		};
		return () => { timeline.current = undefined; };
	}, [listPosition, timeline]);
	// Where the list has to go for a bubble, or nothing when it is in view.
	const placeOf = (bubble: NonNullable<ReturnType<MessageFinder["find"]>>, placed: (offset: number | undefined) => void) => {
		const scroll = listRef.current?.getNativeScrollRef() as (ViewInstance & { getInnerViewRef?(): ViewInstance | null }) | null | undefined;
		const view = bubble.view();
		const content = scroll?.getInnerViewRef?.();
		if (!view || !scroll || !content) return;
		view.measureInWindow((_x, top, _width, height) => scroll.measureInWindow((_listX, listTop, _listWidth, listHeight) => {
			const visibleTop = listTop + underHeader + topInset + space.md;
			const keyboardTop = Keyboard.isVisible() ? Keyboard.metrics()?.screenY : undefined;
			const visibleBottom = Math.min(listTop + listHeight, keyboardTop ?? Infinity) - bottomInset - (composerGrowth?.value ?? 0) - space.md;
			const fits = height <= visibleBottom - visibleTop;
			if (top >= visibleTop && (fits ? top + height : top) <= visibleBottom) return placed(undefined);
			view.measureLayout(content, (_contentX, contentTop) => {
				const above = visibleTop - listTop + (fits ? Math.min((visibleBottom - visibleTop) * jumpViewPosition, visibleBottom - visibleTop - height) : 0);
				placed(Math.max(contentTop - above, Platform.OS === "ios" ? -underHeader : 0));
			}, () => {});
		}));
	};
	// A reply can answer a message whose row is not drawn, or whose page is not loaded.
	const seek = () => {
		const now = sought.current;
		if (!now || !finder) return;
		const settle = () => {
			sought.current = undefined;
			// Once the last page's rows have settled, unless the person has scrolled since.
			setTimeout(() => { if (!sought.current) resumeFollow(); }, LEAVE_END_MS);
		};
		// The question to open at can be answered, or its turn end, before its page is loaded.
		if (now.quiet && groups.some((group) => group.items.some((item) => item.id === now.source.messageId && item.kind === "activity" && item.status !== "pending"))) return settle();
		const bubble = finder.find(now.source);
		const index = bubble ? -1 : groups.findIndex((group) => group.items.some((item) => item.id === now.source.messageId));
		if (!bubble && index < 0) {
			if (loadingOlder) return;
			if (!snapshot.hasMoreBefore || olderFailed || now.pages >= SEEK_PAGES) {
				if (!now.quiet) haptics.warning();
				return settle();
			}
			now.pages += 1;
			// Following would take the list to its end as the page lands.
			pauseFollow();
			onLoadOlder();
			// Without a connection no page starts loading, and nothing else would look again.
			clearTimeout(seekTimer.current);
			seekTimer.current = setTimeout(() => latestSeek.current(), SEEK_LOOK_MS);
			return;
		}
		const at = Date.now();
		now.until ??= at + SEEK_MS;
		if (at > now.until) {
			sought.current = undefined;
			resumeFollow();
			return;
		}
		clearTimeout(seekTimer.current);
		seekTimer.current = setTimeout(() => latestSeek.current(), SEEK_LOOK_MS);
		// A page that just landed still has the list holding its place, which undoes a jump, so it waits and goes again.
		now.jumpAt ??= now.pages ? at + SEEK_AGAIN_MS : at;
		const jumpAt = now.jumpAt;
		if (!bubble) {
			if (at < jumpAt) return;
			now.jumped = true;
			now.jumpAt = at + SEEK_AGAIN_MS;
			leaveEnd();
			listRef.current?.scrollToIndex({ index, animated: false, viewPosition: jumpViewPosition });
			return;
		}
		placeOf(bubble, (offset) => {
			if (sought.current !== now) return;
			// Rows still measuring can carry it off again: it lights up once it has stayed.
			if (offset === undefined) {
				now.restsAt ??= now.jumped ? at + SEEK_AGAIN_MS : at;
				if (at < now.restsAt) return;
				sought.current = undefined;
				resumeFollow();
				if (now.quiet) openedQuestion.current = now.source.messageId;
				bubble.flash();
				return;
			}
			now.restsAt = undefined;
			if (at < jumpAt) return;
			// Android drops an animated scroll when a row above it resizes.
			const animated = Platform.OS === "ios" && !reduceMotion && !now.jumped;
			now.jumped = true;
			now.jumpAt = at + (animated ? SEEK_GLIDE_MS : SEEK_AGAIN_MS);
			leaveEnd();
			listRef.current?.scrollToOffset({ offset, animated });
		});
	};
	// Following the end stops where it would carry the open question off.
	const keepQuestionShown = () => {
		const id = openedQuestion.current;
		if (!id || !followsTail.current || dragging.current || Keyboard.isVisible()) return;
		if (!groups.some((group) => group.items.some((item) => item.id === id && item.kind === "activity" && item.status === "pending"))) {
			openedQuestion.current = undefined;
			return;
		}
		const question = finder?.find({ messageId: id, revision: 0 })?.view()?.getBoundingClientRect();
		const { content } = drawnRects();
		if (question && content && question.y - content.y - committedEnd() < underHeader + topInset) leaveEnd();
	};
	const endSeek = useCallback(() => {
		openedQuestion.current = undefined;
		sought.current = undefined;
		clearTimeout(seekTimer.current);
		leavesEndUntil.current = 0;
	}, []);
	useEffect(() => {
		resumeFollow();
		endSeek();
	}, [conversationId, endSeek, resumeFollow]);
	const latestSeek = useRef(seek);
	latestSeek.current = seek;
	useEffect(() => { latestSeek.current(); }, [groups, loadingOlder, olderFailed]);
	useEffect(() => {
		if (!finder) return;
		finder.show = (source) => {
			sought.current = { source, pages: 0 };
			latestSeek.current();
		};
		return () => { finder.show = undefined; };
	}, [finder]);

	const shownQuestion = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!opened || !openAtQuestion || shownQuestion.current === openAtQuestion) return;
		shownQuestion.current = openAtQuestion;
		if (!followsTail.current) return;
		sought.current = { source: { messageId: openAtQuestion, revision: 0 }, pages: 0, quiet: true };
		latestSeek.current();
	}, [followsTail, openAtQuestion, opened]);

	const settingUp = Boolean(orchestrator.face && orchestrator.settingUp);
	if (plan.kind === "empty" || settingUp) openedAt.current = undefined;
	if (orchestrator.face && settingUp) {
		return (
			<View style={styles.timelineWrap}>
				<View style={[styles.emptySurface, { paddingTop: underHeader + topInset }]}>
					<SettingUpOrchestrator {...orchestrator.face} />
				</View>
			</View>
		);
	}
	if (plan.kind === "empty" && startup?.visible) {
		// No brief in the timeline (a promptless start): the checklist stands alone.
		return (
			<View style={styles.timelineWrap}>
				<View style={[styles.list, styles.content, { paddingTop: space.md + underHeader + topInset }]}>
					<StartupStatus startup={startup} />
				</View>
			</View>
		);
	}
	if (plan.kind === "empty") {
		return (
			<View style={styles.timelineWrap}>
				<View style={[styles.emptySurface, { paddingTop: underHeader + topInset }]}>
					<EmptyConversation controller={snapshot.controller.state} heading={emptyHeading} />
				</View>
			</View>
		);
	}
	openedAt.current ??= openingRow(groups.length, OPENING_ROWS);
	const initialScrollIndex = Math.min(openedAt.current, groups.length - 1);
	const settle = (event: NativeSyntheticEvent<NativeScrollEvent>, released = false) => {
		scrollOffset.current = event.nativeEvent.contentOffset.y;
		// A drag at the very top scrolls nothing on Android, so no scroll event
		// retries a page that failed; letting go there does.
		const reads = readsLandedRows(event.nativeEvent, released);
		if (released) {
			if (reads) loadOlderNear(scrollOffset.current);
			else loadOlderAfterLanding();
		}
		// iOS reports the end of the list's own scrolls (the opening one, each
		// follow) as momentum ending too. Only a drag decides whether to follow;
		// one of ours that landed short of an end still moving goes again.
		if (!personSettles(dragging.current, released, releasedAt.current)) {
			dragging.current = false;
			// Each step of a glide is a scroll of ours that iOS reports as ended
			// too; the glide is still following, so there is nothing to settle.
			if (glide.active()) return;
			// Our send scroll ended here. Output it held back goes now, even if
			// the list is within a thumb of the end.
			const owed = endSendScroll();
			if (followsTail.current && (owed || !atTail(event.nativeEvent, scrollInset.current))) requestAnimationFrame(followTail);
			return;
		}
		const offset = event.nativeEvent.contentOffset.y;
		// Only a stop: the glide saw this rest on the UI thread, and iOS may have moved the list since.
		glide.stop();
		const resting = atTail(event.nativeEvent, scrollInset.current, RESUME_SLOP);
		setFollowsTail(released ? resting : followsAfterRest(releasedAt.current, offset, resting));
		// Only once whether to follow is final: the native follow is handed the
		// list on this write, and an earlier one passed it a stale answer.
		dragging.current = false;
		releasedAt.current = released ? { offset, atEnd: resting } : undefined;
		setShowJump(!followsTail.current);
		// A follow that resumes catches up on output that arrived meanwhile.
		if (followsTail.current) requestAnimationFrame(followTail);
	};
	const placement = startupPlacement(groups, openingTurnId, Boolean(startup?.visible));
	// A checklist no loaded turn can host sits at the live edge instead.
	const standaloneStartup = placement === "standalone" && startup ? (
		<StartupStatus startup={startup} />
	) : null;
	const olderControl = snapshot.hasMoreBefore ? (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={olderFailed && !loadingOlder ? `Couldn't load earlier messages. ${olderError} Retry` : undefined}
			accessibilityState={{ disabled: loadingOlder, busy: loadingOlder }}
			disabled={loadingOlder}
			onPress={() => void onLoadOlder()}
			android_ripple={olderFeedback.android_ripple}
			style={({ pressed }) => [styles.older, pressed && olderFeedback.pressed]}
		>
			<View style={styles.olderLine}>
				{loadingOlder ? <Spinner size={iconSize.sm} color={t.textTertiary} /> : <AppSymbol name={olderFailed ? "refresh" : "history"} size={iconSize.sm} color={t.textTertiary} />}
				<Text style={styles.olderText}>{loadingOlder ? "Loading history…" : olderFailed ? "Couldn't load earlier messages" : "Load earlier messages"}</Text>
				{olderFailed && !loadingOlder ? <Text style={styles.attachmentRetry}>Tap to retry</Text> : null}
			</View>
			{olderFailed && !loadingOlder ? <Text style={styles.olderReason}>{olderError}</Text> : null}
		</Pressable>
	) : (
		// The header row stays once the oldest message has loaded. Gone in the
		// same update as the last page's rows, it shifted the row the list
		// holds the reader by, and Android's list lost it: the screen showed
		// blank, then the first message instead of what was being read.
		<View />
	);

	return (
		<WorkerSessionsProvider>
			<ConversationHarness.Provider value={snapshot.harness}>
				<LatestWorkerUpdates.Provider value={latestUpdates}>
				<ReplyPacingContext.Provider value={pacing}>
				<LiveRepliesContext.Provider value={liveReplies ?? null}>
					<Animated.View style={[styles.timelineWrap, growthLift]}>
						<OrchestratorQuestionContext.Provider value={openQuestion}>
						<QueuedAnswers.Provider value={queuedAnswers}>
						<RevealFocusedField.Provider value={revealField}>
						<MessageMenuProvider on={beforeOrchestrator !== undefined} hold={holdForMenu}>
						<ReaderOpens.Provider value={readerOpens}>
						<FlatList<ConversationGroup>
							ref={listRef}
							renderScrollComponent={renderScrollComponent}
							data={groups}
							extraData={rowState}
							keyExtractor={(group) => group.key}
							style={[styles.list, !opened && styles.opening]}
							contentContainerStyle={contentStyle}
							contentInsetAdjustmentBehavior={underHeader ? "automatic" : undefined}
							// Lets `scrollToLatest` rest a short conversation just below the header.
							scrollToOverflowEnabled={Platform.OS === "ios" && underHeader > 0}
							scrollIndicatorInsets={{ bottom: bottomInset }}
							keyboardShouldPersistTaps="handled"
							// A drag that reaches the keyboard pulls it down with the finger;
							// a scroll above it leaves it open (`dragDismissesKeyboard`).
							keyboardDismissMode={dragDismissesKeyboard && Platform.OS === "ios" ? "interactive" : "none"}
							// A tap gives Android's selectable text focus, and scrolling it into
							// view nudged the conversation as the keyboard closed. The list's
							// fields reveal themselves: the message editor (`revealEdit`) and a
							// request form's fields (`revealField`).
							scrollsChildToFocus={false}
							initialNumToRender={OPENING_ROWS}
							initialScrollIndex={initialScrollIndex > 0 ? initialScrollIndex : undefined}
							maxToRenderPerBatch={4}
							updateCellsBatchingPeriod={32}
							windowSize={5}
							// Android detaches the header once off screen, and the anchor index counted past it skipped the row in view.
							removeClippedSubviews={false}
							// Content off screen can resize (a page measured ahead, earlier history
							// loading in); what is on screen stays put on both platforms, on
							// iOS once the chat has opened (see `visibleContentAnchor`).
							maintainVisibleContentPosition={visibleContentAnchor(Platform.OS, opened)}
							onScrollBeginDrag={() => { endSeek(); olderAskedAt.current = undefined; advancedPhase.current = undefined; clearTimeout(heldRelease.current); dragging.current = true; setFollowsTail(false); releasedAt.current = undefined; glide.stop(); sendScroll.current.pending = undefined; sendScroll.current.awaiting = undefined; endSendScroll(); }}
							onScrollEndDrag={(event) => settle(event, true)}
							// Momentum after the person's own drag is still theirs. Android also
							// reports momentum for the list's own animated scrolls (a send's
							// `scrollToEnd`); counted as the person's, one that ended short of the
							// end stopped the follow and offered the jump though nobody touched it.
							onMomentumScrollBegin={() => { if (releasedAt.current) dragging.current = true; }}
							onMomentumScrollEnd={settle}
							onScroll={(event) => {
								// Only the person's own scrolling stops the follow (see `followsTail`);
								// passing the end without a drag, as a jump does, resumes it.
								scrollOffset.current = event.nativeEvent.contentOffset.y;
								// Whenever the list is not following, the jump to the newest message
								// is offered, on this path and in `settle`.
								const resting = atTail(event.nativeEvent, scrollInset.current, RESUME_SLOP);
								// The first steps of a jump away are still near the end; they don't resume the follow.
								if (resting && Date.now() < leavesEndUntil.current) return notifyRenderViewport();
								// The event can predate a row just opened, so the end is checked as laid out now.
								const atEnd = resting && !followsTail.current && committedEnd() - scrollOffset.current < RESUME_SLOP;
								if (atEnd && !dragging.current && !settling()) setFollowsTail(true);
								setShowJump(!followsTail.current && !atEnd);
								notifyRenderViewport();
								if (readsLandedRows(event.nativeEvent)) loadOlderNear(scrollOffset.current);
							}}
							scrollEventThrottle={100}
							onLayout={(event) => {
								const previous = viewportHeight.current;
								const measured = !previous;
								viewportHeight.current = event.nativeEvent.layout.height;
								setListHeight(Math.round(viewportHeight.current));
								measureFill();
								// The native list exists now (or is a new one): hand it the follow if following.
								follow.sync();
								// The keyboard shrinks the list from below while the composer rides
								// up over it, so a list at its end would leave the newest message
								// behind the composer. Following the end, it stays at the end.
								const shrank = !measured && viewportHeight.current < previous;
								if ((measured || shrank) && followsTail.current) requestAnimationFrame(() => scrollToLatest(shrank));
								settleOpening();
							}}
							onContentSizeChange={(_width, height) => {
								contentHeight.current = height;
								onContentHeight(height);
								measureFill();
								notifyRenderViewport();
								keepQuestionShown();
								// Not while the person scrolls: a drag or its fling owns the list.
								if (followsTail.current && !dragging.current) requestAnimationFrame(followTail);
								settleOpening();
							}}
							onScrollToIndexFailed={({ index, averageItemLength }) => {
								// The opening scroll can ask before its rows have measured; the end is where it was going.
								if (index === initialScrollIndex && followsTail.current) {
									requestAnimationFrame(() => scrollToLatest(false));
									return;
								}
								if (sought.current) {
									listRef.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
									return;
								}
								listRef.current?.scrollToOffset({ offset: Math.max(0, index * averageItemLength), animated: true });
								setTimeout(() => listRef.current?.scrollToIndex({ index, animated: true, viewPosition: jumpViewPosition }), 120);
							}}
							ListHeaderComponent={olderControl ?? undefined}
							ListFooterComponent={standaloneStartup ?? undefined}
							renderItem={({ item: group }) => <ConversationTurnGroup
								group={group}
								onFoldLayout={Platform.OS === "android" && group === groups[0] && group.endsTurn === false && group.turnId === groups[1]?.turnId ? measureFold : undefined}
								sessionId={snapshot.sessionId}
								conversationId={snapshot.conversationId}
								canRollBack={Boolean(group.turn && group.endsTurn !== false && onRollback && canRollbackTurn(snapshot, group.turn))}
								approvalPending={approvalPending}
								inputPending={inputPending}
								onDecide={rowHandlers.onDecide}
								onResolveInput={rowHandlers.onResolveInput}
								onRollback={onRollback ? rowHandlers.onRollback : undefined}
								onFork={onFork && group.endsTurn !== false && (forkAnyTurn || group.turn?.id === latestForkTurnId) ? rowHandlers.onFork : undefined}
								editableTurns={edits?.editable}
								onEditMessage={onEditMessage ? rowHandlers.startEdit : undefined}
								editDraft={editDraft}
								onCancelEdit={rowHandlers.cancelEdit}
								onSubmitEdit={rowHandlers.submitEdit}
								onEditFocus={rowHandlers.revealEdit}
								answeredBelow={answeredBelow}
								workedOpen={openWorked.has(group.key)}
								onToggleWorked={rowHandlers.toggleWorked}
								bubbles={inBubbles(group)}
								joinAbove={joins?.get(group.key)?.above}
								joinBelow={joins?.get(group.key)?.below}
								firstNewId={firstNewId && group.items.some((item) => item.id === firstNewId) ? firstNewId : undefined}
								awaitsTurn={group.key === awaitingKey}
								answersNext={awaitingKey !== undefined && group.key !== awaitingKey && group.turn?.state === "running"}
								waitsOnAgents={Boolean(orchestrator.waitsOnAgents) && group === groups[groups.length - 1]}
								startup={placement === "turn" && group.turnId === openingTurnId && !group.continuesTurn ? startup : undefined}
								room={group.key === roomKey ? room : undefined}
								roomItem={group.key === roomKey ? roomItem : undefined}
								roomSend={group.key === roomKey ? sentAt : undefined}
								onRoomPlaced={roomPlaced}
								// A row below the turn (feedback queued behind it) would go under the keyboard.
								onRoomBlank={group.key === roomKey && group === groups[groups.length - 1] ? roomLift.setBlank : undefined}
							/>}
						/>
						</ReaderOpens.Provider>
						</MessageMenuProvider>
						</RevealFocusedField.Provider>
						</QueuedAnswers.Provider>
						</OrchestratorQuestionContext.Provider>
						{/* An unresolved edit whose prompt left the conversation keeps its Retry and
						    Abandon controls here, apart from the list, as the desktop does. */}
						{detached && editDraft ? <View style={styles.detachedEditor}>
							<InlineMessageEditor key={editDraft.turnId} draft={editDraft} blocked onCancel={cancelEdit} onEdit={submitEdit} />
						</View> : null}
						{/* Floating above whatever sits over the list's end, so it never moves
						    the composer or the conversation; it fades rather than pops. */}
						{showJump ? <JumpOverlay hidden={jumpHidden} bottom={bottomInset} drop={composerDeficit} rise={keyboardOffset === undefined ? undefined : composerGrowth} onPress={jumpToLatest} /> : null}
						{renderScrollComponent ? <Animated.View pointerEvents="none" style={[glideStyles.commit, glide.commitStyle]} /> : null}
					</Animated.View>
				</LiveRepliesContext.Provider>
				</ReplyPacingContext.Provider>
				</LatestWorkerUpdates.Provider>
			</ConversationHarness.Provider>
		</WorkerSessionsProvider>
	);
}

/**
 * One turn's rows. Memoized, with its groups kept by identity (see
 * useStableGroups) and its handlers stable, so a streamed word re-renders the
 * turn it lands in and leaves every other turn on screen alone.
 */
const ConversationTurnGroup = memo(function ConversationTurnGroup({ group, onFoldLayout, sessionId, conversationId, canRollBack, approvalPending, inputPending, onDecide, onResolveInput, onRollback, onFork, editableTurns, onEditMessage, editDraft, onCancelEdit, onSubmitEdit, onEditFocus, answeredBelow, workedOpen, onToggleWorked, bubbles, joinAbove, joinBelow, firstNewId, awaitsTurn: awaiting, answersNext, waitsOnAgents, startup, room, roomItem, roomSend, onRoomPlaced, onRoomBlank }: {
	group: ConversationGroup;
	onFoldLayout?(event: LayoutChangeEvent): void;
	sessionId: string;
	conversationId: string;
	/** Whether this turn's rollback is offered (canRollbackTurn). */
	canRollBack: boolean;
	approvalPending: boolean;
	inputPending: boolean;
	onDecide(requestId: string, decisionId: string): Promise<void>;
	onResolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	onRollback?(turnId: string): Promise<number>;
	onFork?(turnId: string): Promise<void>;
	editableTurns?: ReadonlySet<string>;
	onEditMessage?(message: ConversationMessage): void;
	editDraft?: MessageEditDraft;
	onCancelEdit(): void;
	onSubmitEdit(payload: string, body: string): Promise<void>;
	onEditFocus(): void;
	answeredBelow?: number;
	workedOpen: boolean;
	onToggleWorked(key: string): void;
	/** The turn is a V2 orchestrator's: what is said, in bubbles, and its face while it works. */
	bubbles: boolean;
	/** How it meets the turns beside it, when the same side goes on speaking. */
	joinAbove?: Join;
	joinBelow?: Join;
	/** The reply in this turn the "New messages" line sits above. */
	firstNewId?: string;
	/** The message was just sent, and its turn has not started yet. */
	awaitsTurn: boolean;
	/** It runs while the message just sent waits below it, which shows the face instead. */
	answersNext: boolean;
	/** The chat ends here while agents the orchestrator started are at work. */
	waitsOnAgents: boolean;
	startup?: TimelineStartup;
	/** The room a just-sent message's turn holds open below it (see `sentTurnRoom`). */
	room?: number;
	/** The sent message the room starts at: the turn's prompt, or a steer partway down. */
	roomItem?: string;
	/**
	 * The send the room is for (its `at`). The message's place is kept per send,
	 * not per row: a steer's early copy and the real steer share this turn, and
	 * the swap keeps the place measured until the real row reports its own.
	 */
	roomSend?: number;
	/** Told once the room below `roomItem` is laid out, so the list can move to it. */
	onRoomPlaced?(): void;
	/** Told how much of the room the turn's rows have not filled. */
	onRoomBlank?(blank: number): void;
}) {
	const styles = useThemedStyles(makeStyles);
	const { on: orchestratorOn } = useOrchestratorChat();
	// Where the sent message sits in the turn, measured, so the room starts at it.
	const [placed, setPlaced] = useState<{ send: number; y: number } | undefined>(undefined);
	// Laid out with the turn, so what fills it in moves nothing below or above.
	// The room starts at the message only while its row is drawn in the turn
	// itself: a settled turn folds a steer away (or draws it inside the fold),
	// and its old offset would leave a gap below the turn.
	const roomStyleFor = (drawn: boolean) => {
		// A send not measured yet keeps the last place measured in this turn: a
		// later steer always sits below an earlier one, so the room never shrinks
		// under the list before the new row reports. The move still waits for it.
		const roomOffset = drawn && placed ? placed.y : 0;
		return room ? { minHeight: roomOffset + room } : undefined;
	};
	const roomEnd = (style?: { minHeight: number }) => style && onRoomBlank ? <RoomEnd height={style.minHeight} onBlank={onRoomBlank} /> : null;
	const drawsRoomItem = (lists: ConversationItem[][]) => Boolean(roomItem) && lists.some((list) => list.some((item) => item.id === roomItem));
	const placeRoom = (event: LayoutChangeEvent) => {
		if (roomSend === undefined) return;
		const y = Math.round(event.nativeEvent.layout.y);
		setPlaced((current) => current?.send === roomSend && current.y === y ? current : { send: roomSend, y });
	};
	// After the commit that laid the room out at the measured message.
	const placedSend = placed?.send;
	const placedY = placed?.y;
	useEffect(() => {
		if (room && roomSend !== undefined && placedSend === roomSend) onRoomPlaced?.();
	}, [onRoomPlaced, placedSend, placedY, room, roomSend]);
	// A provider failure arrives twice: as an error activity, and again as the
	// turn's errorMessage below it. The turn keeps it — that line carries the
	// outcome and the rollback — so the activity restating it is dropped.
	// Rows follow the daemon's turn: a part a later steer cut off reads as
	// settled, but a command in it may still run.
	const lifecycle = group.sourceTurn ?? group.turn;
	const turnError = lifecycle?.state === "failed" ? lifecycle.errorMessage : undefined;
	const items = settledTurnItems(turnError
		? group.items.filter((item) => !(item.kind === "activity" && errorActivityDuplicatesTurn(item, turnError)))
		: group.items, lifecycle);
	// The live row: the running turn's last stretch names its step in progress
	// beside the loader, and that step leaves its run until it has had its moment.
	const liveTurn = !startup && group.turn?.state === "running" && group.endsTurn !== false;
	const blocked = waitsOnReader(items);
	const live = useLiveStep(items, liveTurn, blocked);
	const joins = useMemo(() => bubbles ? joinsWithin(items, { above: joinAbove, below: joinBelow }, firstNewId) : undefined, [bubbles, firstNewId, items, joinAbove, joinBelow]);
	// Only the prompt being edited gets an element, so every other row keeps its memo.
	const editorFor = (item: ConversationItem) => editDraft && item.kind === "message" && item.role === "user" && item.origin === "human" && item.turnId === editDraft.turnId
		? <InlineMessageEditor key={editDraft.turnId} draft={editDraft} blocked={!editableTurns?.has(editDraft.turnId)} onCancel={onCancelEdit} onEdit={onSubmitEdit} onFocus={onEditFocus} />
		: undefined;
	// `measured`: drawn in the turn itself, not inside the fold (see `roomStyleFor`).
	const renderRows = (list: ConversationItem[], measured = true) => activityRuns(list).map((row) => row.kind === "activities"
		? <ActivityRun key={row.key} activities={row.items} />
		: row.kind === "pullRequestFeedback"
			? <PullRequestFeedbackLine key={row.key} messages={row.items} queued={group.turn?.state === "queued"} />
			: measured && row.items[0].id === roomItem
				? <View key={row.key} onLayout={placeRoom}>{renderItem(row.items[0])}</View>
				: row.items[0].id === firstNewId
					? <Fragment key={row.key}><NewMessagesLine />{renderItem(row.items[0])}</Fragment>
					: renderItem(row.items[0], row.key));
	const renderItem = (item: ConversationItem, key?: string) => <TimelineItem key={key} item={item} sessionId={sessionId} conversationId={conversationId} completed={group.turn?.state === "completed" && !group.turn.rolledBack} approvalPending={approvalPending} inputPending={inputPending} onDecide={onDecide} onResolveInput={onResolveInput} onEdit={!bubbles && item.turnId && editableTurns?.has(item.turnId) ? onEditMessage : undefined} editor={editorFor(item)} answeredBelow={answeredBelow} {...joins?.get(item.id)} />;
	if (startup) {
		// The checklist sits exactly where the Working row will, under the brief,
		// so the handoff moves nothing.
		const firstWork = items.findIndex((item) => !(item.kind === "message" && item.role === "user"));
		const leading = firstWork < 0 ? items.length : firstWork;
		// The checklist explains the wait, so the brief drops its "Queued" note.
		const brief = items.slice(0, leading).map((item) => item.kind === "message" && item.delivery === "queued" ? { ...item, delivery: undefined } : item);
		const roomStyle = roomStyleFor(true);
		return <View style={roomStyle}>
			{renderRows(brief)}
			<StartupStatus startup={startup} />
			{renderRows(items.slice(leading))}
			{roomEnd(roomStyle)}
		</View>;
	}
	const waiting = !bubbles ? null
		: awaiting ? <OrchestratorWorkingRow text="Thinking" />
		: waitsOnAgents ? <OrchestratorWorkingRow text="Waiting for its agents" /> : null;
	// An orchestrator's wake shows only what it told the user, and a failure on their account: no status row, no actions.
	if (orchestratorOn && isBareOrchestratorTurn(items)) {
		const roomStyle = roomStyleFor(true);
		const last = items[items.length - 1];
		const told = bubbles && !joinBelow ? orchestratorMessageOf(last) : undefined;
		return <View style={roomStyle}>{renderRows(items)}{told ? <ToldActions message={told} at={last.createdAt} /> : null}{group.turn && group.endsTurn !== false && accountFailure(group.turn) ? <TurnSummary turn={group.turn} /> : null}{waiting}{roomEnd(roomStyle)}</View>;
	}
	const partition = partitionTurnItems(items, group.turn, group.replyStart);
	if (bubbles) {
		const said = items.filter((item) => saidInOrchestratorChat(item) && !startedWorkerOf(item));
		const workers = items.flatMap((item) => startedWorkerOf(item) ?? []);
		const workersId = [...items].reverse().find(startedWorkerOf)?.id;
		const ended = Boolean(partition?.settled) && group.endsTurn !== false;
		// As on the desktop, a turn that ends on a question has no reply to copy under its card.
		const sinceQuestion = said.slice(said.findLastIndex((item) => item.kind === "activity" && item.activityKind === "user_input") + 1);
		const reply = sinceQuestion.reverse().find((item): item is ConversationMessage => item.kind === "message" && item.role === "assistant");
		const tail = items[items.length - 1];
		const roomStyle = roomStyleFor(drawsRoomItem([said]));
		const working = liveTurn && !answersNext ? orchestratorWorkingWords(items, { step: live.step, blocked, writing: tail?.kind === "message" && tail.role === "assistant" && tail.text !== "" }) : undefined;
		return <OrchestratorTurnContext.Provider value>
			<View style={roomStyle}>
				{renderRows(said)}
				{workers.length ? <StartedWorkers workers={workers} {...joins?.get(workersId ?? "")} /> : null}
				{ended && group.turn?.state === "failed" && !group.turn.errorMessage && !group.turn.usageLimit ? <View style={styles.assistantRow}><ReplyBubble><Text style={styles.bubbleText}>I ran into a problem and could not finish.</Text></ReplyBubble></View> : null}
				{working ? <OrchestratorWorkingRow {...working} /> : null}
				{ended && group.turn && !joinBelow ? reply ? <TurnActions turn={group.turn} reply={reply} /> : <TurnAgainRow turnId={group.turn.id} /> : null}
				{group.turn && group.endsTurn !== false ? <TurnSummary turn={group.turn} plan={group.plan} replyText={reply?.text} /> : null}
				{waiting}
				{roomEnd(roomStyle)}
			</View>
		</OrchestratorTurnContext.Provider>;
	}
	// A stretch a later steer cut off is not where the turn ends: its actions,
	// diff and plan draw once, under the last stretch.
	const endsTurn = group.endsTurn !== false;
	const replyText = turnError ? [...items].reverse().find((item): item is ConversationMessage => item.kind === "message" && item.role === "assistant")?.text : undefined;
	const summary = group.turn && endsTurn ? <TurnSummary turn={group.turn} plan={group.plan} replyText={replyText} /> : null;
	if (!partition || !group.turn) {
		const roomStyle = roomStyleFor(true);
		return <View style={roomStyle}>{renderRows(items)}{summary}{roomEnd(roomStyle)}</View>;
	}
	const last = partition.final[partition.final.length - 1];
	const reply = last?.kind === "message" ? last : undefined;
	const actions = endsTurn ? <TurnActions turn={group.turn} reply={reply} onRollback={canRollBack ? onRollback : undefined} onFork={onFork} /> : null;
	// Running: the prompt, a live Working row, then the work as it streams in.
	// Settled: the same row becomes "Worked for", folding the work away and
	// leaving the notices and the final reply in view.
	const roomStyle = roomStyleFor(drawsRoomItem([partition.prompt, partition.settled ? [] : partition.work, partition.notices, partition.final]));
	const showsLive = liveTurn && !partition.settled;
	const emptyEarlier = !endsTurn && partition.work.length === 0 && partition.notices.length === 0 && partition.final.length === 0;
	const work = showsLive && (live.step || live.waiting.size) ? partition.work.filter((item) => item.id !== live.step?.id && !live.waiting.has(item.id)) : partition.work;
	const tail = partition.work[partition.work.length - 1];
	const writing = tail?.kind === "message" && tail.role === "assistant";
	return <View style={roomStyle} onLayout={onFoldLayout}>
		{renderRows(partition.prompt)}
		{showsLive || emptyEarlier ? null : <TurnStatusRow turn={group.turn} foldable={partition.settled && partition.work.length > 0} open={workedOpen} onToggle={() => onToggleWorked(group.key)} />}
		{partition.settled ? (workedOpen ? <FoldBody style={{ gap: space.xs, paddingBottom: space.xs }}>{renderRows(partition.work, false)}</FoldBody> : null) : renderRows(work)}
		{showsLive ? <LiveStatusRow turn={group.turn} step={live.step} stepStartedAt={live.stepStartedAt} blocked={blocked} writing={writing} /> : null}
		{renderRows(partition.notices)}{renderRows(partition.final)}{actions}{summary}{roomEnd(roomStyle)}
	</View>;
});

/** Marks where a turn's rows end inside the `height` it holds open, to tell how much is still blank. */
function RoomEnd({ height, onBlank }: { height: number; onBlank(blank: number): void }) {
	const end = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (end.current !== undefined) onBlank(height - end.current);
	}, [height, onBlank]);
	useEffect(() => () => onBlank(0), [onBlank]);
	return <View onLayout={(event) => { end.current = event.nativeEvent.layout.y; onBlank(height - end.current); }} />;
}

/**
 * The jump back to the newest message, stepping aside while `hidden` is set or a card's picker holds the conversation up.
 * It shows only while the composer is closed, so it drops by `drop` from the
 * open composer's height that `bottom` holds, following the pill as it closes.
 * The drop moves the overlay's own edge, not a transform: Android passes a tap
 * only to a view inside its parent's bounds, and a button shifted past them
 * stopped answering.
 *
 * It fades as one picture (`needsOffscreenAlphaCompositing`). Android's views
 * otherwise apply the fade to each thing they draw, and the Compose button's
 * shadow and icon layer faded apart from it: an empty box lingered over the
 * conversation as it scrolled to the end.
 */
function JumpOverlay({ hidden, bottom, drop, rise, onPress }: { hidden?: Flag; bottom: number; drop?: SharedValue<number>; rise?: SharedValue<number>; onPress(): void }) {
	const composerOpen = useFlagValue(hidden);
	const raised = useFlagValue(useContext(CardPickerContext).raised);
	const edge = useAnimatedStyle(() => ({ bottom: Math.max(0, bottom - (drop ? drop.value : 0) + (rise ? rise.value : 0)) }), [bottom, drop, rise]);
	return composerOpen || raised ? null : <Animated.View entering={FadeIn.duration(JUMP_FADE_MS)} exiting={FadeOut.duration(JUMP_FADE_MS)} needsOffscreenAlphaCompositing pointerEvents="box-none" style={[StyleSheet.absoluteFill, edge]}>
		<JumpToLatest onPress={onPress} />
	</Animated.View>;
}

/** A session being set up: its checklist, or an orchestrator's face saying so. */
function StartupStatus({ startup }: { startup: TimelineStartup }) {
	const { face } = useOrchestratorChat();
	if (face && !startup.view.failed) return <OrchestratorWorkingRow text={`Setting up ${face.name}…`} />;
	return <SessionStartupStatus startup={startup.view} onRetry={startup.onRetry} retrying={startup.retrying} />;
}

/**
 * An agent's reply. While it streams, its text is paced (usePacedReply), so
 * the bursts the phone reads arrive as a steady stream; it stays a streaming
 * render, and unselectable, until the paced text has caught up.
 */
function AssistantReply({ message, conversationId, completed, above, below }: { message: ConversationMessage; conversationId: string; completed: boolean } & Joins) {
	// What the agent has written so far, newer than `message` while only its text grows.
	const live = useLiveReplyText(message);
	const written = useOrchestratorChat().v2 && live !== message.text ? withoutWakeTag(live) : live;
	const text = usePacedReply(message.id, written, message.streaming);
	const revealing = text.length < written.length;
	const quotable = completed && !message.streaming && !revealing;
	// Kept as one object while the reply holds still, so the selection handler
	// built from it stays the same and the memoized text and code blocks hold.
	const selectionSource = useMemo(() => quotable ? { conversationId, messageId: message.id, revision: message.revision } : undefined, [quotable, conversationId, message.id, message.revision]);
	if (useContext(OrchestratorTurnContext)) return <ReplyBubbles text={text} streaming={message.streaming || revealing} selectionSource={selectionSource} turnId={message.turnId} above={above} below={below} />;
	return <ChatMarkdown text={text} streaming={message.streaming || revealing} continuousSelection selectionSource={selectionSource} />;
}

/** An open question's place, which the chat can scroll to. */
function QuestionPlace({ id, style, children }: { id: string; style: StyleProp<ViewStyle>; children: ReactNode }) {
	const finder = useContext(MessageActionsContext)?.finder;
	const box = useRef<ViewInstance>(null);
	useEffect(() => finder?.add({ source: { messageId: id, revision: 0 }, view: () => box.current, flash: () => {} }), [finder, id]);
	return <View ref={box} collapsable={false} style={style}>{children}</View>;
}

const TimelineItem = memo(function TimelineItem({
	item,
	sessionId,
	conversationId,
	completed,
	approvalPending,
	inputPending,
	onDecide,
	onResolveInput,
	onEdit,
	editor,
	answeredBelow,
	above,
	below,
}: {
	item: ConversationItem;
	sessionId: string;
	conversationId: string;
	completed: boolean;
	approvalPending: boolean;
	inputPending: boolean;
	onDecide(requestId: string, decisionId: string): Promise<void>;
	onResolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	/** Present only on a human prompt the daemon can branch before and resend edited. */
	onEdit?(message: ConversationMessage): void;
	/** Shown in place of the bubble while this prompt is being edited. */
	editor?: ReactNode;
	answeredBelow?: number;
} & Joins) {
	const styles = useThemedStyles(makeStyles);
	// A cloud session's chat frames its control plane's pages; no other chat does.
	const cloudChat = useCloudChat();
	// The long-press menu hosts the bubble in a SwiftUI view sized to its
	// content, which gives the bubble no width to wrap against: a percentage
	// there resolves against nothing and the message runs out as one line past
	// the screen. So the bubble's widest is in points, 88% of the row it sits
	// in, estimated from the window until the row has measured itself.
	const { width: windowWidth } = useWindowDimensions();
	const rowEstimate = windowWidth - 2 * space.xl;
	const userRow = useMenuRowWidth(rowEstimate);
	const bubbleWidth = Math.floor((userRow.width ?? rowEstimate) * 0.88);
	// In a V2 orchestrator's turns the person's bubbles take its colour, under white text.
	const { on: orchestratorOn, botReplies, tint: orchestratorTint } = useOrchestratorChat();
	const inOrchestratorTurn = useContext(OrchestratorTurnContext);
	const tint = inOrchestratorTurn ? orchestratorTint : undefined;
	const question = useContext(OrchestratorQuestionContext);
	const harness = useContext(ConversationHarness);
	const tintedBubble = tint ? { backgroundColor: tint } : undefined;
	const tintedText = tint ? TINTED_TEXT : undefined;
	const joined = [above && styles.closeAbove, below && styles.closeBelow];
	const joinedOwn = [above === "bubble" && styles.ownJoinsAbove, below === "bubble" && styles.ownJoinsBelow];
	if (item.kind === "message") {
		if (item.role === "user" && item.origin === "human") {
			// Reports the daemon folded in while the orchestrator was busy are drawn as
			// the worker rows they are, above what the user typed.
			const reports = piggybackedUpdates(item);
			if (item.continuation) return reports.length > 0 ? <><WorkerUpdateRows updates={reports} /><ContinuedMarker /></> : <ContinuedMarker />;
			if (editor) return <View style={styles.userRow}>{editor}</View>;
			const delivery = deliveryCopy(item.delivery);
			const embedded = item.content?.filter((content) => content.type === "resource" && content.name) ?? [];
			const { body, attachments } = stagedAttachmentParts(humanVisibleText(item.text));
			if (reports.length > 0 && reactionOf(item)) return <WorkerUpdateRows updates={reports} />;
			const content = (
				<>
					<SentResponseQuotes content={item.content} onTint={Boolean(tint)} />
					{body ? <SentText style={[styles.userText, tintedText]} text={body} /> : null}
					{attachments.length > 0 ? <StagedAttachments sessionId={sessionId} paths={attachments} spaced={Boolean(body)} /> : null}
					{item.files?.length ? <MessageFiles files={item.files} spaced={Boolean(body) || attachments.length > 0} /> : null}
					{embedded.length > 0 ? <View style={[styles.attachments, Boolean(body) && styles.attachmentsSpaced]}>{embedded.map((file, index) => <StagedAttachment key={index} name={file.name!} tileSize={0} />)}</View> : null}
					{delivery ? <Text style={styles.delivery}>{delivery}</Text> : null}
				</>
			);
			const quotes = item.content?.some((content) => content.type === "excerpt" && content.text) && !replyOf(item.content);
			// Long-press opens Edit and Copy, so the text is not selectable: a
			// selection would take the same gesture.
			const own = (
				<>
				{reports.length > 0 ? <WorkerUpdateRows updates={reports} /> : null}
				<View ref={userRow.ref} style={[styles.userRow, joined]} onLayout={userRow.onLayout}>
					{/* Someone else's prompt in a shared Cloud session names them, as the desktop's does. */}
					{item.authorName ? <Text numberOfLines={1} style={styles.author} testID="chat-message-author">{item.authorName}</Text> : null}
					{inOrchestratorTurn ? <MessageBubble
						own
						target={body.trim() && !delivery ? { conversationId, messageId: item.id, revision: item.revision, role: "user", turnId: item.turnId, text: body, start: item.text.indexOf(body) } : undefined}
						copyText={editableMessageText(humanVisibleText(item.text)).body}
						size={[{ maxWidth: bubbleWidth }, quotes && { width: bubbleWidth }]}
						bubble={[styles.userBubble, styles.wholeBubble, tintedBubble, joinedOwn]}
					>{content}</MessageBubble> : <MessageContextMenu canEdit={Boolean(onEdit)} onAction={(action) => {
						if (action === "edit") onEdit?.(item);
						else { void Clipboard.setStringAsync(editableMessageText(humanVisibleText(item.text)).body.trim()); haptics.success(); }
					}}>
						<View style={[styles.userBubble, tintedBubble, { maxWidth: bubbleWidth }, quotes && { width: bubbleWidth }]}>{content}</View>
					</MessageContextMenu>}
				</View>
				</>
			);
			const wordsOnly = attachments.length === 0 && !item.content?.length && !item.files?.length;
			return item.senderSessionId && wordsOnly ? <OpeningBrief message={item} text={body} note={delivery}>{own}</OpeningBrief> : own;
		}
		// The note that asks a new orchestrator to open its chat is for the agent only (as on desktop).
		if (item.role === "user" && item.origin !== "human" && item.clientMessageId?.startsWith("orchestrator-greeting:")) return null;
		const shared = orchestratorOn ? sharedFrom(item) : null;
		if (shared) {
			const card = <SharedMessage {...shared} bubble={[styles.userBubble, tintedBubble, { maxWidth: Math.floor(rowEstimate * 0.88) }]} text={[styles.userText, tintedText]} />;
			return item.senderHost ? <HostSenderMessage sender={item.senderHost} body={shared.body} createdAt={item.createdAt} fallback={card} /> : card;
		}
		if (item.role === "user") {
			return <OriginMessageView message={item} fallback={<OriginMessage label={item.senderLabel || (item.origin === "automation" ? "Automation" : "Orchestrator")} text={item.text} />} />;
		}
		return (
			<View style={[styles.assistantRow, joined]}>
				{item.senderLabel ? <Text style={styles.sender}>{item.senderLabel}</Text> : null}
				<AssistantReply message={item} conversationId={conversationId} completed={completed} above={above} below={below} />
			</View>
		);
	}
	if (item.activityKind === "approval") {
		return <ApprovalCard activity={item} busy={approvalPending} onDecide={onDecide} handledBelow={item.sequence === answeredBelow} />;
	}
	if (item.activityKind === "user_input") {
		const offer = question?.id === item.id ? reviewOffer(item) : undefined;
		if (question && offer) return <QuestionPlace id={item.id} style={[styles.assistantRow, joined]}><ReviewQuestionCard key={item.id} activity={item} offer={offer} onResolve={question.onResolve} /></QuestionPlace>;
		if (question?.id === item.id) return <QuestionPlace id={item.id} style={[styles.assistantRow, joined]}><OrchestratorQuestionCard key={item.id} activity={item} harness={question.harness} onResolve={question.onResolve} /></QuestionPlace>;
		if (question && item.status === "pending") return null;
		const settled = item.status === "pending" ? undefined : settledReview(item);
		if (settled) return <View style={[styles.assistantRow, joined]}><AnsweredReviewRow activity={item} offer={settled} /></View>;
		if (inOrchestratorTurn && item.status !== "pending") return <View style={[styles.assistantRow, joined]}><OrchestratorQuestionRecord activity={item} harness={harness} /></View>;
		if (item.status !== "pending") return <AnsweredRequest activity={item} harness={harness} />;
		return <UserInputCard activity={item} busy={inputPending} onResolve={onResolveInput} handledBelow={item.sequence === answeredBelow} />;
	}
	if (item.activityKind === "system" && item.detail?.event === "compaction") {
		return <CompactionMarker activity={item} />;
	}
	if (item.detail?.event === "provider_switch") {
		return <ProviderSwitchMarker activity={item} />;
	}
	if (orchestratorOn && orchestratorMessageOf(item)) return <OrchestratorMessageRow activity={item} conversationId={conversationId} above={above} below={below} />;
	const botReply = orchestratorOn || botReplies ? botReplyOf(item) : undefined;
	if (botReply) return <BotReplyRow reply={botReply} createdAt={item.createdAt} />;
	const era = orchestratorOn ? orchestratorEraMarker(item) : undefined;
	if (era) return <OrchestratorEraMarker era={era} />;
	if (item.activityKind === "system" && item.detail?.event === "steer") {
		const detail = item.detail;
		const text = detail.attachedFiles ? detail.text ?? "" : detail.text || item.summary;
		const files = (spaced: boolean) => detail.attachedFiles ? <MessageFiles files={detail.attachedFiles} spaced={spaced} /> : null;
		// Another agent's message that arrived mid-turn names its sender, as one
		// between turns does, and is marked steered as the person's own steer is.
		const shared = orchestratorOn ? sharedFrom(item) : null;
		if (shared) {
			const card = <SharedMessage {...shared} bubble={[styles.userBubble, tintedBubble, { maxWidth: Math.floor(rowEstimate * 0.88) }]} text={[styles.userText, tintedText]} />;
			return detail.senderHost ? <HostSenderMessage sender={detail.senderHost} body={shared.body} createdAt={item.createdAt} fallback={card} /> : card;
		}
		// AO's own message (a PR nudge, a notice, the user's action) steered into the turn: drawn as it reads between turns.
		const automation = steeredAutomationOf(item);
		if (automation) {
			return <View style={styles.steerRow} testID="steered-automation"><AutomationView automation={automation} createdAt={item.createdAt} />{files(true)}<SteerNote detail={detail} /></View>;
		}
		if (isAutomationSteer(detail)) {
			const sender = detail.senderSessionId?.trim();
			const card = <OriginMessage label={detail.senderDisplayName?.trim() || sender || "Automation"} text={sender ? stripSenderPrefix(text, sender).trim() : text} />;
			return <View style={styles.steerRow}>{sender ? <OriginMessageView message={item} fallback={card} /> : card}{files(true)}<SteerNote detail={detail} /></View>;
		}
		const { body, attachments } = stagedAttachmentParts(text);
		// This row never measures, so it sizes from the current estimate rather
		// than a width inherited on mount, and follows the window when it turns.
		const steerWidth = { maxWidth: Math.floor(rowEstimate * 0.88) };
		const steered = <>{body ? <SentText selectable={!inOrchestratorTurn} style={[styles.userText, tintedText]} text={body} /> : null}{attachments.length > 0 ? <StagedAttachments sessionId={sessionId} paths={attachments} spaced={Boolean(body)} /> : null}{files(Boolean(body) || attachments.length > 0)}</>;
		return <View style={[styles.userRow, joined]}>
			{inOrchestratorTurn
				? <MessageBubble own target={body.trim() ? { conversationId, messageId: item.id, revision: item.revision, role: "user", turnId: item.turnId, text: body, start: text.indexOf(body) } : undefined} copyText={body} size={steerWidth} bubble={[styles.userBubble, styles.wholeBubble, tintedBubble, joinedOwn]}><SentResponseQuotes content={steeredReferences(detail)} onTint={Boolean(tint)} />{steered}</MessageBubble>
				: <View style={[styles.userBubble, tintedBubble, steerWidth]}>{steered}</View>}
			{/* Every message goes straight to an orchestrator, so "Steered" marks nothing there. */}
			{inOrchestratorTurn ? null : <SteerNote detail={detail} />}
		</View>;
	}
	// A page the agent published with html_render / ao render.
	const render = item.activityKind === "system" ? readRenderRef(item.detail, cloudChat ? "cloud" : "machine") : undefined;
	if (render) return <RenderFrame render={render} />;
	const media = item.activityKind === "system" && !cloudChat ? readMediaRef(item.detail) : undefined;
	if (media) return <ChatMedia media={media} rowWidth={rowEstimate} />;
	// An HTML page the agent reported with ao report --artifact: named, not framed.
	const artifact = item.activityKind === "system" ? readArtifactRef(item.detail) : undefined;
	if (artifact) return <ReportedArtifactRow sessionId={sessionId} artifact={artifact} reportedAt={item.createdAt} />;
	if (item.detail?.event === "auth.reauth_required") return <SystemSignal icon="key" danger title="The provider asked you to sign in again" detail={item.detail.reason} />;
	const handoff = accountHandoffNote(item.detail);
	if (handoff) return <AccountHandoffRow note={handoff} />;
	if (item.activityKind === "error") return <ErrorActivity activity={item} />;
	return <ActivityRow activity={item} />;
});

/**
 * The row a turn closes on, under its reply: copy, fork, roll back, and when the reply
 * was written (the desktop's TurnActions; the time shows outright, a phone
 * having no hover). One per turn, not one under every fragment of prose.
 *
 * Its height is held from the moment the turn starts, so settling fills the row
 * rather than adding one, and the controls are small with their touch taken out
 * by slop: the row never moves the conversation or the composer over it.
 */
function TurnActions({ turn, reply, onRollback, onFork }: { turn: ConversationTurn; reply?: ConversationMessage; onRollback?(turnId: string): Promise<number>; onFork?(turnId: string): Promise<void> }) {
	const styles = useThemedStyles(makeStyles);
	const settled = turn.state !== "running" && turn.state !== "queued";
	const copyText = settled && reply && !reply.streaming && reply.text.trim() ? reply.text : undefined;
	const canRollBack = settled && Boolean(onRollback) && Boolean(turn.providerTurnId) && !turn.rolledBack;
	const canFork = Boolean(onFork) && forkableTurn(turn);
	const time = settled ? formatReplyTime(reply?.createdAt ?? turn.completedAt) : "";
	return (
		<View style={styles.turnActions}>
			{copyText ? <CopyResponseButton text={copyText} /> : null}
			{canFork && onFork ? <TurnForkButton turnId={turn.id} onFork={onFork} compact /> : null}
			{canRollBack && onRollback ? <TurnRollbackButton turnId={turn.id} onRollback={onRollback} compact /> : null}
			<TurnAgainButton turnId={turn.id} />
			{/* The row's height is fixed, so the time stops growing where its line
			    still fits it; uncapped, the largest text sizes cut it off. */}
			{time ? <Text style={styles.turnTime} maxFontSizeMultiplier={fontScaleCap.chrome} accessibilityLabel={`Written ${time}`}>{time}</Text> : null}
		</View>
	);
}

/** The same row for a turn that ended with no reply to act on. */
function TurnAgainRow({ turnId }: { turnId: string }) {
	const styles = useThemedStyles(makeStyles);
	return useTurnAgain(turnId) ? <View style={styles.turnActions}><TurnAgainButton turnId={turnId} /></View> : null;
}

/** The same row under what an orchestrator told the user outside a reply. */
function ToldActions({ message, at }: { message: OrchestratorMessage; at: string }) {
	const styles = useThemedStyles(makeStyles);
	const time = formatReplyTime(at);
	return (
		<View style={styles.turnActions}>
			<CopyResponseButton text={orchestratorMessageText(message)} />
			{time ? <Text style={styles.turnTime} maxFontSizeMultiplier={fontScaleCap.chrome} accessibilityLabel={`Written ${time}`}>{time}</Text> : null}
		</View>
	);
}

/** How long the copy control shows its checkmark before it turns back. */
const COPIED_MS = 1_400;

/** Copies the whole reply, as the agent wrote it, in one tap. */
function CopyResponseButton({ text }: { text: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), COPIED_MS);
		return () => clearTimeout(timer);
	}, [copied]);
	return <Pressable
		accessibilityRole="button"
		accessibilityLabel="Copy response"
		onPress={() => { void Clipboard.setStringAsync(text); haptics.success(); setCopied(true); }}
		hitSlop={TURN_ACTION_SLOP}
		android_ripple={feedback.android_ripple}
		style={({ pressed }) => [styles.turnAction, pressed && feedback.pressed]}
	>
		<AppSymbol name={copied ? "checkmark" : "copy"} size={iconSize.sm} color={copied ? t.green : t.textTertiary} />
	</Pressable>;
}

function SystemSignal({ icon, title, detail, danger }: { icon: keyof typeof Feather.glyphMap; title: string; detail?: unknown; danger?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View style={[styles.systemSignal, danger && { borderColor: t.red }]}><Feather name={icon} size={iconSize.sm} color={danger ? t.red : t.textTertiary} /><View style={{ flex: 1 }}><Text style={[styles.systemTitle, danger && { color: t.red }]}>{title}</Text>{detail ? <Text style={styles.systemDetail}>{String(detail)}</Text> : null}</View></View>;
}

/**
 * Files AO staged into the worktree for a human message. Images load through the
 * daemon's preview-files route with the connection's Bearer header, the same
 * credential every other mobile request uses; anything else stays a name chip.
 * Images sit in the bubble as center-cropped tiles and open full-screen on tap.
 * RN 0.86 Android forwards HTTP headers only for array sources, on both surfaces.
 * Render it only for messages that carry attachments: it subscribes to the app
 * store, and doing that for every bubble would defeat TimelineItem's memo.
 */
function StagedAttachments({ sessionId, paths, spaced }: { sessionId: string; paths: string[]; spaced: boolean }) {
	const config = useAppSelector((state) => state.config);
	const styles = useThemedStyles(makeStyles);
	const tileSize = attachmentTileSize(paths.filter(isImageAttachment).length);
	return <View style={[styles.attachments, spaced && styles.attachmentsSpaced]}>
		{paths.map((path) => {
			const source = config && isImageAttachment(path)
				? { uri: `${httpBase(config)}${previewFilePath(sessionId, path)}`, headers: authHeaders(config) }
				: undefined;
			return <StagedAttachment key={path} name={attachmentName(path)} source={source} tileSize={tileSize} />;
		})}
	</View>;
}

/**
 * Files a message carries as uploads (a cloud session's attachments). Images
 * load from a local copy the screen's source provides and open full-screen like
 * staged ones; anything else is a name chip.
 */
function MessageFiles({ files, spaced }: { files: MessageFile[]; spaced: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const tileSize = attachmentTileSize(files.filter(isDrawnImageFile).length);
	return <View style={[styles.attachments, spaced && styles.attachmentsSpaced]}>
		{files.map((file) => <MessageFileView key={file.id} file={file} tileSize={tileSize} />)}
	</View>;
}

function MessageFileView({ file, tileSize }: { file: MessageFile; tileSize: number }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const chipFeedback = usePressFeedback("button");
	const source = useContext(MessageFileSourceContext);
	const image = Boolean(source) && isDrawnImageFile(file);
	const [uri, setUri] = useState<string>();
	// "gone": the file was deleted (an archived cloud session's are), so there
	// is nothing to retry; "retry": anything else, which may load next time.
	const [failed, setFailed] = useState<"retry" | "gone">();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!image || !source) return;
		let live = true;
		setFailed(undefined);
		source(file).then((value) => { if (live) setUri(value); }, (error: unknown) => { if (live) setFailed(error instanceof MessageFileGoneError ? "gone" : "retry"); });
		return () => { live = false; };
		// The file's id names its bytes; a retry asks again.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [file.id, image, source, attempt]);
	if (!image) return <StagedAttachment name={file.name} tileSize={tileSize} />;
	if (failed === "gone") {
		return <View accessibilityLabel={`${file.name}, no longer available`} style={styles.attachmentChip}>
			<Feather name="file-text" size={iconSize.xs} color={t.textTertiary} />
			<Text numberOfLines={1} style={styles.attachmentName}>{file.name}</Text>
			<Text style={styles.attachmentGone}>No longer available</Text>
		</View>;
	}
	if (failed) {
		return <Pressable accessibilityRole="button" accessibilityLabel={`Retry loading ${file.name}`} hitSlop={space.md} onPress={() => setAttempt((value) => value + 1)} android_ripple={chipFeedback.android_ripple} style={({ pressed }) => [styles.attachmentChip, pressed && chipFeedback.pressed]}>
			<AppSymbol name="refresh" size={iconSize.xs} color={t.textTertiary} />
			<Text numberOfLines={1} style={styles.attachmentName}>{file.name}</Text>
			<Text style={styles.attachmentRetry}>Tap to retry</Text>
		</Pressable>;
	}
	if (!uri) return <View accessibilityLabel={`Loading ${file.name}`} style={[styles.attachmentTile, styles.attachmentLoading, { width: tileSize, height: tileSize }]}><Spinner size={iconSize.sm} color={t.textTertiary} /></View>;
	return <StagedAttachment name={file.name} source={{ uri, headers: {} }} tileSize={tileSize} />;
}

function StagedAttachment({ name, source, tileSize }: { name: string; source?: AttachmentImageSource; tileSize: number }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// The image covers the tile, so the ripple has to draw over it.
	const tileFeedback = usePressFeedback("button", { foreground: true });
	const chipFeedback = usePressFeedback("button");
	// The failure belongs to the load that failed, so a reconnect to another address
	// or a rotated password retries on its own; tapping the chip retries in place.
	const [failedLoad, setFailedLoad] = useState<AttachmentImageSource>();
	const [retryLoad, setRetryLoad] = useState<AttachmentImageSource>();
	const [viewerOpen, setViewerOpen] = useState(false);
	if (!source) {
		return <View style={styles.attachmentChip}><Feather name="file-text" size={iconSize.xs} color={t.textTertiary} /><Text numberOfLines={1} style={styles.attachmentName}>{name}</Text></View>;
	}
	if (!isSameAttachmentLoad(failedLoad, source)) {
		const retrying = isSameAttachmentLoad(retryLoad, source);
		// Cover-cropping a square reads as a deliberate thumbnail; the viewer shows the whole image.
		return <>
			<Pressable disabled={retrying} accessibilityState={{ busy: retrying }} accessibilityRole="imagebutton" accessibilityLabel={`Open ${name}`} onPress={() => setViewerOpen(true)} android_ripple={tileFeedback.android_ripple} style={({ pressed }) => [styles.attachmentTile, { width: tileSize, height: tileSize }, pressed && tileFeedback.pressed]}>
				<Image accessibilityIgnoresInvertColors source={Platform.OS === "android" ? [source] : source} resizeMode="cover" onLoadEnd={retrying ? () => setRetryLoad(undefined) : undefined} onError={() => setFailedLoad(source)} style={styles.attachmentTileImage} />
				{retrying ? <Spinner style={StyleSheet.absoluteFill} size={iconSize.sm} /> : null}
			</Pressable>
			<ImageViewer visible={viewerOpen} name={name} source={source} onClose={() => setViewerOpen(false)} />
		</>;
	}
	return <Pressable accessibilityRole="button" accessibilityLabel={`Retry loading ${name}`} hitSlop={space.md} onPress={() => { setRetryLoad(source); setFailedLoad(undefined); }} android_ripple={chipFeedback.android_ripple} style={({ pressed }) => [styles.attachmentChip, pressed && chipFeedback.pressed]}>
		<AppSymbol name="refresh" size={iconSize.xs} color={t.textTertiary} />
		<Text numberOfLines={1} style={styles.attachmentName}>{name}</Text>
		<Text style={styles.attachmentRetry}>Tap to retry</Text>
	</Pressable>;
}

function deliveryCopy(state?: string): string | undefined {
	switch (state) {
		case "queued": return "Queued — sends when the agent finishes";
		case "sending": return "Sending…";
		case "uncertain": return "Delivery unconfirmed — check the conversation before retrying";
		case "failed": return "Not sent";
		default: return undefined;
	}
}

/** The user's own message, brought from their chat with another orchestrator. */
function SharedMessage({ name, body, bubble, text }: { name: string; body: string; bubble: StyleProp<ViewStyle>; text: StyleProp<TextStyle> }) {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.userRow}>
		<Text numberOfLines={1} style={styles.author}>{`via ${name}`}</Text>
		<View style={bubble}><Text selectable style={text}>{body}</Text></View>
	</View>;
}

function OriginMessage({ label, text }: { label: string; text: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const long = text.length > 600;
	const [expanded, setExpanded] = useState(false);
	return <View style={styles.originMessage}>
		<View style={styles.originHeader}><Feather name="radio" size={iconSize.xs} color={t.textTertiary} /><Text style={styles.originLabel}>{label}</Text></View>
		{long && expanded ? <ChatMarkdown text={text} /> : <Text selectable numberOfLines={long ? 5 : undefined} style={styles.originText}>{text}</Text>}
		{long ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded((value) => !value)} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.originMore, pressed && feedback.pressed]}><FoldChevron open={expanded} color={t.accent} /><Text style={styles.originMoreText}>{expanded ? "Hide report" : "Show full report"}</Text></Pressable> : null}
	</View>;
}

/**
 * Collapse consecutive mechanics so agent prose remains the visual hierarchy.
 * A run is one thought: tool calls and edits join it, and anything the reader
 * stops on (a message, a decision, an error, a stamped event) breaks it.
 */
function activityRuns(items: ConversationItem[]): TimelineRow[] {
	const rows: TimelineRow[] = [];
	for (const item of items) {
		if (item.kind === "activity" && isShownMediaPost(item)) continue;
		const runnable = item.kind === "activity" &&
			item.activityKind !== "approval" &&
			item.activityKind !== "user_input" &&
			item.activityKind !== "error" &&
			item.activityKind !== "reasoning" &&
			item.detail?.event === undefined;
		const previous = rows[rows.length - 1];
		if (pullRequestFeedbackOf(item)) {
			// Keyed by its first message, so the line stays mounted as more arrive.
			if (previous?.kind === "pullRequestFeedback" && samePullRequestLine(previous.items[0], item)) previous.items.push(item);
			else rows.push({ kind: "pullRequestFeedback", key: `pr-feedback:${item.id}`, items: [item] });
			continue;
		}
		if (runnable && previous?.kind === "activities" && previous.items[0]?.turnId === item.turnId) {
			previous.items.push(item);
		} else if (runnable) {
			rows.push({ kind: "activities", key: `run-${item.sequence}`, items: [item] });
		} else {
			rows.push({ kind: "single", key: `${item.kind}:${item.id}`, items: [item] });
		}
	}
	return rows;
}

function ActivityRow({ activity, repeats }: { activity: ConversationActivity; repeats?: readonly ConversationActivity[] }) {
	if (activity.activityKind === "mcp_tool") return <McpToolRow activity={activity} />;
	if (activity.activityKind === "auto_review") return <AutoReviewRow activity={activity} />;
	if (activity.activityKind === "file_change") return <FileChangeActivity activity={activity} />;
	if (activity.activityKind === "plan") return <PlanActivity activity={activity} />;
	return <GenericActivityRow activity={activity} repeats={repeats} />;
}

/**
 * A step's line: its mark, what it did, and what it did it to. "Read
 * ChatTimeline.tsx", "Searched for `useTheme`", "Checked CI": the verb and target
 * come from the shared step wording, so the phone names work as the desktop does.
 */
function StepLine({ activity, step, failed, fallback }: { activity: ConversationActivity; step?: StepLabel; failed?: boolean; fallback?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const glyph = step?.orchestrator || activity.activityKind === "ao_action" ? "bot" : step ? stepGlyph(step.icon) : "activity";
	const verb = step?.verb ?? fallback ?? activity.summary;
	return <View style={styles.stepLine}>
		<Feather name={glyph} size={STEP_ICON} color={failed ? t.red : t.textFaint} />
		{/* A step's verb holds its width and its target gives way; a row with no step
		    keeps its whole summary, which can be a sentence. */}
		<Text numberOfLines={step ? 1 : activity.detail?.event === "session.model_unavailable" ? undefined : 2} style={[styles.stepVerb, step?.target ? styles.stepVerbFixed : null, failed && { color: t.red }]}>{verb}</Text>
		<StepTargetChips step={step} />
		{step?.server ? <Text numberOfLines={1} style={styles.stepServer}>{step.server}</Text> : null}
	</View>;
}

/** A step's site and target as chips after its verb, with "+2" for what did not fit. */
function StepTargetChips({ step }: { step?: StepLabel }) {
	const styles = useThemedStyles(makeStyles);
	if (!step?.target && !step?.site) return null;
	const files = stepTargetFiles(step.icon, step.target);
	return <>
		{step.site ? <StepChip text={step.site} site /> : null}
		{files ? files.map((file) => <StepChip key={file} text={file} file />) : step.target ? <StepChip text={step.target} code={stepTargetIsCode(step.icon)} /> : null}
		{step.extraCount ? <Text style={styles.stepExtra}>+{step.extraCount}</Text> : null}
	</>;
}

/** "+12 −3" for the lines an edit added and removed. */
function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	if (additions === 0 && deletions === 0) return null;
	return <Text style={styles.stepStat}>
		{additions > 0 ? <Text style={{ color: t.green }}>+{additions}</Text> : null}
		{additions > 0 && deletions > 0 ? " " : null}
		{deletions > 0 ? <Text style={{ color: t.red }}>−{deletions}</Text> : null}
	</Text>;
}

/**
 * Where a step stands, in words beside its line: a spinner while it runs, then how it
 * ended (see stepOutcome). A step that finished fine says nothing.
 */
function StepState({ activity, failed }: { activity: ConversationActivity; failed: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	if (stepInProgress(activity)) return <Spinner size={iconSize.sm} color={t.textTertiary} />;
	const outcome = stepOutcome(activity, failed);
	if (!outcome) return null;
	return <Text style={outcome.tone === "exit" ? styles.stepExit : outcome.tone === "failed" ? styles.runFailed : styles.activityStopped}>{outcome.text}</Text>;
}

function commandHasBody(activity: ConversationActivity): boolean {
	const detail = activity.detail ?? {};
	return Boolean(commandOutputText(detail.output ?? detail.result ?? detail.error ?? detail.patchOutput) || detail.command || detail.cwd || detail.arguments || detail.files || detail.reason || detail.text || detail.terminalInput);
}

/** What one command ran and printed, as its opened row shows it. */
function CommandBody({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const detail = activity.detail ?? {};
	const output = commandOutputText(detail.output ?? detail.result ?? detail.error ?? detail.patchOutput);
	return <View style={styles.commandBody}>
		{detail.reason || detail.text ? <Text style={styles.detailCopy}>{detail.reason ?? detail.text}</Text> : null}
		{detail.command ? <ChatBox label="Command" copyText={detail.command}><BoxCode value={detail.command} /></ChatBox> : null}
		{detail.cwd ? <LabelValue label="cwd" value={detail.cwd} /> : null}
		{detail.arguments !== undefined ? <ChatBox label="Arguments" copyText={printable(detail.arguments)}><BoxCode value={printable(detail.arguments)} /></ChatBox> : null}
		{detail.terminalInput ? <TerminalInput text={detail.terminalInput} truncated={detail.terminalInputTruncated} /> : null}
		{output ? <ChatBox label={detail.error && !detail.output ? "Error" : "Output"} copyText={output}><BoxCode value={output} /></ChatBox> : null}
		{detail.outputTruncated || detail.patchOutputTruncated ? <Text style={[styles.partial, { color: t.amber }]}>This output is longer than Orchestrator stores, so it stops early. Open the worktree shell for the full run.</Text> : detail.outputMayBePartial ? <Text style={styles.partial}>{detail.outputSource === "stream" ? "Streamed live; the provider may have omitted the beginning." : "The provider's rolled-up output may omit the beginning."} Open the worktree shell for the full run.</Text> : null}
		{Array.isArray(detail.files) ? <FileList files={detail.files} /> : null}
	</View>;
}

/**
 * A command (or any step without a row of its own), collapsed to its step line.
 * Back-to-back commands that read the same fold into one row (`repeats`); opening
 * it still shows every call. Rows start closed: the live row is where a running
 * step's output is followed.
 */
function GenericActivityRow({ activity, repeats = [] }: { activity: ConversationActivity; repeats?: readonly ConversationActivity[] }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const calls = [...repeats, activity];
	const expandable = calls.some(commandHasBody);
	const step = activityStepLabel(activity);
	const failed = isFailedCall(activity);
	return (
		<View style={styles.activityWrap}>
			<Pressable
				accessibilityRole={expandable ? "button" : undefined}
				accessibilityState={expandable ? { expanded: open } : undefined}
				disabled={!expandable}
				onPress={toggleOpen}
				hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple}
				style={({ pressed }) => [styles.activityRow, !expandable && styles.activityRowStatic, pressed && feedback.pressed]}
			>
				<StepLine activity={activity} step={step} failed={failed} />
				{/* Red alone would be the only sign the command failed. */}
				<StepState activity={activity} failed={failed} />
				{expandable ? <FoldChevron open={open} color={t.textFaint} size={iconSize.xs} /> : null}
			</Pressable>
			{open ? <StepBodyLine>{calls.map((call) => <CommandBody key={call.id} activity={call} />)}</StepBodyLine> : null}
		</View>
	);
}

function TerminalInput({ text, truncated }: { text: string; truncated?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.terminalInput}><View style={styles.terminalInputTitle}><Feather name="corner-down-right" size={iconSize.xs} color={t.textTertiary} /><Text style={styles.detailHeading}>Agent typed</Text></View><CodeOutput value={caretNotation(text)} />{truncated ? <Text style={styles.partial}>Orchestrator stopped recording keystrokes at its cap; more were sent.</Text> : null}</View>;
}

function McpToolRow({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const detail = activity.detail ?? {};
	const failed = isFailedCall(activity);
	const step = activityStepLabel(activity);
	const body = detail.arguments !== undefined || detail.input !== undefined || detail.result !== undefined || Boolean(detail.error || detail.progress);
	// A tool with no target of its own shows where it has got to instead.
	const progress = !step?.target && detail.progress ? lastLine(detail.progress) : undefined;
	return <View style={styles.activityWrap}>
		<Pressable disabled={!body} accessibilityRole={body ? "button" : undefined} accessibilityState={body ? { expanded: open } : undefined} onPress={toggleOpen} hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.activityRow, pressed && feedback.pressed]}>
			<StepLine activity={activity} step={step} failed={failed} />
			{progress ? <Text numberOfLines={1} style={styles.activityProgress}>{progress}</Text> : null}
			<StepState activity={activity} failed={failed} />
			{body ? <FoldChevron open={open} color={t.textFaint} size={iconSize.xs} /> : null}
		</Pressable>
		{open && body ? <StepBodyLine>{detail.error ? <Text style={[styles.detailCopy, { color: t.red }]}>{detail.error}</Text> : null}{detail.arguments !== undefined || detail.input !== undefined ? <JsonPayload label="Arguments" value={detail.arguments ?? detail.input} /> : null}{detail.result !== undefined ? <JsonPayload label="Result" value={detail.result} /> : null}{detail.progress ? <View><ChatBox label="Progress" copyText={detail.progress}><BoxCode value={detail.progress} /></ChatBox>{detail.progressTruncated ? <Text style={styles.partial}>Progress was longer than Orchestrator stores.</Text> : null}</View> : null}</StepBodyLine> : null}
	</View>;
}

function JsonPayload({ label, value }: { label: string; value: unknown }) {
	const styles = useThemedStyles(makeStyles);
	const note = truncationNote(value);
	if (note) return <View><Text style={styles.detailHeading}>{label}</Text><Text style={styles.detailCopy}>{note}</Text></View>;
	const text = printable(value);
	return <ChatBox label={label} copyText={text}><BoxCode value={text} /></ChatBox>;
}

function AutoReviewRow({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const detail = activity.detail ?? {};
	const denied = String(detail.status ?? "").toLowerCase().includes("den");
	const paths = reviewPaths(detail.files);
	const body = Boolean(detail.rationale || detail.command || detail.cwd || detail.host || detail.decisionSource || paths.length);
	return <View style={styles.activityWrap}><Pressable disabled={!body} accessibilityRole={body ? "button" : undefined} accessibilityState={body ? { expanded: open } : undefined} onPress={toggleOpen} hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.activityRow, pressed && feedback.pressed]}><Feather name={denied ? "shield-off" : "shield"} size={iconSize.xs} color={denied ? t.red : t.green} /><Text style={[styles.reviewDecision, denied && { color: t.red }]}>{denied ? "Auto-declined" : "Auto-approved"}</Text><Text numberOfLines={1} style={styles.activitySummary}>{activity.summary}</Text>{detail.riskLevel ? <Text style={[styles.risk, ["high", "critical"].includes(detail.riskLevel.toLowerCase()) && { color: t.red }]}>{sentenceCase(detail.riskLevel)}</Text> : null}{body ? <FoldChevron open={open} color={t.textFaint} size={iconSize.xs} /> : null}</Pressable>{open && body ? <StepBodyLine><Text style={styles.detailCopy}>{denied ? "The provider declined this on your behalf. You were not asked." : "The provider allowed this on your behalf. You were not asked."}</Text>{detail.rationale ? <Text style={styles.reviewRationale}>{detail.rationale}</Text> : null}{detail.command ? <LabelValue label="cmd" value={detail.command} /> : null}{detail.cwd ? <LabelValue label="cwd" value={detail.cwd} /> : null}{detail.host ? <LabelValue label="host" value={detail.host} /> : null}{paths.length ? <LabelValue label="files" value={paths.join(", ")} /> : null}{detail.decisionSource ? <LabelValue label="by" value={detail.decisionSource} /> : null}</StepBodyLine> : null}</View>;
}

/**
 * An edit, named for what it did: "Edited ChatTimeline.tsx +12 −3". One file opens
 * straight onto its patch; several open onto the list of files.
 */
function FileChangeActivity({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const files = fileChanges(activity.detail?.files);
	const step = activityStepLabel(activity);
	const failed = isFailedCall(activity);
	const single = files.length === 1 ? files[0] : undefined;
	const fallbackPatch = activity.detail?.patchOutput;
	// A single file without a patch still opens, onto its row: the full path, and a rename's old one.
	const expandable = files.length > 0 || Boolean(fallbackPatch);
	return <View style={styles.activityWrap}>
		<Pressable disabled={!expandable} accessibilityRole={expandable ? "button" : undefined} accessibilityState={expandable ? { expanded: open } : undefined} onPress={toggleOpen} hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.activityRow, !expandable && styles.activityRowStatic, pressed && feedback.pressed]}>
			<StepLine activity={activity} step={step} failed={failed} />
			{files.length > 0 && !stepInProgress(activity) ? <DiffStat additions={files.reduce((sum, file) => sum + file.additions, 0)} deletions={files.reduce((sum, file) => sum + file.deletions, 0)} /> : null}
			<StepState activity={activity} failed={failed} />
			{expandable ? <FoldChevron open={open} color={t.textFaint} size={iconSize.xs} /> : null}
		</Pressable>
		{open ? <StepBodyLine>
			{single?.patch ? <PatchBlock patch={single.patch} truncated={single.patchTruncated} label={single.path} /> : null}
			{files.length > 1 ? files.map((file) => <FileChangeRow key={`${file.oldPath ?? ""}:${file.path}`} file={file} />) : null}
			{fallbackPatch && !single?.patch ? <PatchBlock patch={fallbackPatch} truncated={activity.detail?.patchOutputTruncated} /> : null}
			{single && !single.patch && !fallbackPatch ? <FileChangeRow file={single} /> : null}
		</StepBodyLine> : null}
	</View>;
}

function FileChangeRow({ file, live }: { file: ReturnType<typeof fileChanges>[number]; live?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure(Boolean(live && file.patch));
	const hasPatch = Boolean(file.patch);
	const mark = file.status === "added" ? "A" : file.status === "deleted" ? "D" : file.status === "renamed" ? "R" : "M";
	return <View><Pressable disabled={!hasPatch} accessibilityRole={hasPatch ? "button" : undefined} accessibilityState={hasPatch ? { expanded: open } : undefined} onPress={toggleOpen} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.fileRow, hasPatch && styles.fileRowTap, pressed && feedback.pressed]}><Text style={[styles.fileMark, { color: file.status === "deleted" ? t.red : file.status === "added" ? t.green : t.accent }]}>{mark}</Text><Text selectable numberOfLines={2} style={styles.filePath}>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</Text><Text style={styles.fileStat}>+{file.additions} −{file.deletions}</Text>{hasPatch ? <FoldChevron open={open} color={t.textTertiary} /> : null}</Pressable>{open && file.patch ? <PatchBlock patch={file.patch} truncated={file.patchTruncated} /> : null}</View>;
}

function PatchBlock({ patch, truncated, label = "Patch" }: { patch: string; truncated?: boolean; label?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View>
		<ChatBox label={label} copyText={patch}>
			<HighlightedCodeText code={patch} language="diff" style={styles.patchCode} />
		</ChatBox>
		{truncated ? <Text style={[styles.partial, { color: t.amber }]}>This patch is longer than Orchestrator stores. The complete change remains in the worktree.</Text> : null}
	</View>;
}

function PlanActivity({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure(activity.status === "running");
	const steps = activity.detail?.steps ?? [];
	// A plan activity is hidden when its turn carries a turn-level plan, so this row
	// shows a plan whose turn has none: one AO could not match to a turn, such as a
	// plan from before the controller started. With steps it is the same checklist,
	// so it gets the same panel, drawn as the desktop draws it. Not the summary as a title: for Codex it is "Plan 3/7:
	// <step>", which repeats the header's count and current step. Not `live`
	// either: the row is "running" while any step is unfinished, not while the
	// turn runs, so an interrupted turn's plan would stay busy for good.
	if (steps.length) return <TurnPlan plan={{ explanation: activity.detail?.explanation, steps }} />;
	return <View style={styles.planCard}><Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			onPress={toggleOpen}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.planHeader, pressed && feedback.pressed]}
			><Feather name="list" size={iconSize.xs} color={t.textTertiary} /><Text style={styles.planTitle}>{activity.summary || "Plan updated"}</Text><FoldChevron open={open} color={t.textTertiary} /></Pressable>{open ? <View style={styles.planBody}><Text style={styles.detailCopy}>{activity.detail?.text || activity.summary}</Text></View> : null}</View>;
}

// Memoised by its members: a live read re-renders the running turn, and every
// run in it used to render again with it, though only the newest had changed.
const ActivityRun = memo(function ActivityRun({ activities }: { activities: ConversationActivity[] }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	// Folded until the reader opens it, even while a step prints: the live row
	// carries the step under way, so a run does not open and close by itself.
	const [open, toggleOpen] = useDisclosure();
	const hierarchy = activityHierarchy(activities);
	if (activities.length === 1 && hierarchy[0]?.children.length === 0) return <ActivityRow activity={activities[0]} />;
	const nodes = new Map(hierarchy.map((node) => [node.activity.id, node]));
	const roots = hierarchy.map((node) => node.activity);
	const subgroups = open ? groupSimilarActivities(roots) : [];
	const running = activities.some(stepInProgress);
	const exited = activities.filter((activity) => nonzeroExit(activity) !== undefined).length;
	const failed = activities.filter(isFailedCall).length;
	const cancelled = activities.filter((activity) => activity.status === "cancelled").length;
	const changed = activities.flatMap((activity) => activity.activityKind === "file_change" ? stepFiles(activity) : []);
	const mark = runMark(activities);
	return <View style={styles.runWrap}>
		<Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			onPress={toggleOpen}
			hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.runSummary, pressed && feedback.pressed]}
		>
			{Platform.OS === "android" && mark === "execute"
				? <AppSymbol name="terminal" size={STEP_ICON} color={t.textFaint} />
				: <Feather name={runGlyph(mark)} size={STEP_ICON} color={t.textFaint} />}
			<Text numberOfLines={1} style={styles.runText}>{summarizeActivities(activities)}</Text>
			{exited ? <Text style={styles.runStopped}>{exited} exited</Text> : null}
			{failed ? <Text style={styles.runFailed}>{failed} failed</Text> : null}
			{cancelled ? <Text style={styles.runStopped}>{cancelled} stopped</Text> : null}
			<DiffStat additions={changed.reduce((sum, file) => sum + file.additions, 0)} deletions={changed.reduce((sum, file) => sum + file.deletions, 0)} />
			{running ? <Spinner size={iconSize.sm} color={t.textTertiary} /> : null}
			<FoldChevron open={open} color={t.textFaint} size={iconSize.xs} />
		</Pressable>
		{open
			? <TreeRail>{subgroups.length === 1 ? activityRowNodes(roots, nodes) : subgroups.flatMap((group) => subgroupFolds(group, nodes) ? [<ActivitySubgroup key={group.map((activity) => activity.id).join(":")} activities={group} nodes={nodes} />] : activityRowNodes(group, nodes))}</TreeRail>
			: <FailedCalls activities={activities} />}
	</View>;
}, (prev, next) => sameActivities(prev.activities, next.activities));

/**
 * The rows of a run. Back-to-back commands that finished and read the same
 * ("Checked the browser console" twice) show as one row; opening it still
 * shows every call.
 */
function ActivityRows({ activities, nodes }: { activities: readonly ConversationActivity[]; nodes: ReadonlyMap<string, ActivityNode> }) {
	return <>{activityRowNodes(activities, nodes)}</>;
}

/** The rows of a run as separate elements, so a rail can draw an arm into each. */
function activityRowNodes(activities: readonly ConversationActivity[], nodes: ReadonlyMap<string, ActivityNode>): ReactElement[] {
	const rows: ReactElement[] = [];
	let index = 0;
	while (index < activities.length) {
		const activity = activities[index]!;
		const node = nodes.get(activity.id);
		if (node && node.children.length > 0) {
			rows.push(<ActivityTree key={activity.id} node={node} />);
			index += 1;
			continue;
		}
		const label = repeatableLabel(activity);
		let end = index + 1;
		while (label && end < activities.length && !nodes.get(activities[end]!.id)?.children.length && repeatableLabel(activities[end]!) === label) end += 1;
		rows.push(<ActivityRow key={activity.id} activity={activities[end - 1]!} repeats={activities.slice(index, end - 1)} />);
		index = end;
	}
	return rows;
}

/** A subgroup folds behind its own line unless it is one step, or holds a subagent's. */
function subgroupFolds(activities: readonly ConversationActivity[], nodes: ReadonlyMap<string, ActivityNode>): boolean {
	return activities.length > 1 && !activities.some((activity) => nodes.get(activity.id)?.children.length || activity.detail?.parentProviderItemId);
}

/**
 * Steps of one kind inside an opened run ("Read 3 files", "Changed 2 files"),
 * folded behind their own line when the run holds more than one kind.
 */
function ActivitySubgroup({ activities, nodes }: { activities: ConversationActivity[]; nodes: ReadonlyMap<string, ActivityNode> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	if (!subgroupFolds(activities, nodes)) return <ActivityRows activities={activities} nodes={nodes} />;
	return <View>
		<Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			onPress={toggleOpen}
			hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.runSummary, pressed && feedback.pressed]}
		>
			<Text numberOfLines={1} style={styles.runText}>{summarizeSubgroup(activities, { summarizeActions: summarizeAOActions })}</Text>
			<FoldChevron open={open} color={t.textFaint} size={iconSize.xs} />
		</Pressable>
		{open ? <TreeRail>{activityRowNodes(activities, nodes)}</TreeRail> : <FailedCalls activities={activities} />}
	</View>;
}

/** Calls that really failed stay in view when the steps around them fold. */
function FailedCalls({ activities }: { activities: readonly ConversationActivity[] }) {
	const failed = activities.filter(isFailedCall);
	if (failed.length === 0) return null;
	return <View>{failed.map((activity) => <ActivityRow key={activity.id} activity={activity} />)}</View>;
}

function ActivityTree({ node }: { node: ActivityNode }) {
	return <View><ActivityRow activity={node.activity} />{node.children.length ? <NestedAgentRun nodes={node.children} /> : null}</View>;
}

function NestedAgentRun({ nodes }: { nodes: ActivityNode[] }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const count = countActivityNodes(nodes);
	const running = activityNodesRunning(nodes);
	return <View style={styles.subagent}>
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={`${open ? "Hide" : "Show"} subagent work, ${count} ${count === 1 ? "step" : "steps"}`}
			accessibilityState={{ expanded: open }}
			onPress={toggleOpen}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.subagentHeader, pressed && feedback.pressed]}
		>
			<Feather name="git-branch" size={iconSize.xs} color={t.textTertiary} />
			<Text style={styles.subagentLabel}>Subagent · {count} {count === 1 ? "step" : "steps"}</Text>
			{running ? <Spinner size={iconSize.sm} color={t.textTertiary} /> : null}
			<FoldChevron open={open} color={t.textTertiary} />
		</Pressable>
		{open ? nodes.map((child) => <ActivityTree key={child.activity.id} node={child} />) : null}
	</View>;
}

/**
 * The turn's status row, which sits between the prompt and the work: the lattice
 * and a ticking "12s" while the turn runs (no "Working", like the desktop: the
 * lattice is the liveness), then "Worked for 20s" once it settles. When there is
 * folded work the settled row is the toggle that reveals it.
 */
function TurnStatusRow({ turn, foldable, open, onToggle }: { turn: ConversationTurn; foldable: boolean; open: boolean; onToggle(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const running = turn.state === "running";
	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		if (!running) return;
		let timer: ReturnType<typeof setInterval> | undefined;
		const start = () => {
			setNowMs(Date.now());
			if (!timer) timer = setInterval(() => setNowMs(Date.now()), 1_000);
		};
		const stop = () => {
			if (!timer) return;
			clearInterval(timer);
			timer = undefined;
		};
		if (isAppActive()) start();
		const unsubscribe = subscribeAppActive((active) => {
			if (active) start();
			else stop();
		});
		return () => {
			stop();
			unsubscribe();
		};
	}, [running, turn.id]);
	const duration = elapsed(turn.startedAt ?? turn.requestedAt, turn.completedAt);
	const workingDuration = running ? workingElapsedLabel(turn.startedAt ?? turn.requestedAt, nowMs) : undefined;
	const label = turn.rolledBack
		? "Rolled back"
		: turn.state === "completed"
			? duration ? `Worked for ${duration}` : "Work completed"
			: turn.state === "failed"
				? duration ? `Failed after ${duration}` : "Turn failed"
				: turn.state === "interrupted"
					? duration ? `Stopped after ${duration}` : "Turn stopped"
					: turn.state === "cancelled"
						? "Turn cancelled"
						// Replayed history carries no real duration, so it names only the
						// work it folds, and with none there is nothing to say.
						: turn.state === "recovered"
							? foldable ? "Work recovered" : ""
							: workingDuration ?? "";
	// A settled turn with nothing to name draws no row: an unlabelled one was a
	// blank band the height of a touch target, with only its divider showing.
	if (!running && !label) return null;
	const text = <Text
		accessibilityLabel={running ? (workingDuration ? `Working for ${workingDuration}` : "Working") : undefined}
		style={[styles.turnState, running && styles.turnTimer, turn.state === "failed" && { color: t.red }]}
	>{label}</Text>;
	// One element throughout, so a settling turn changes the row rather than
	// remounting it. The row is a touch target tall, as is the startup checklist
	// header it replaces.
	return <Pressable
		accessibilityRole={foldable ? "button" : undefined}
		accessibilityState={foldable ? { expanded: open } : undefined}
		disabled={!foldable}
		onPress={onToggle}
		pressRetentionOffset={STEP_ROW_HOLD}
		android_ripple={feedback.android_ripple}
		style={({ pressed }) => [styles.statusRow, pressed && feedback.pressed]}
	>
		{/* The desktop's lattice; it holds still under Reduce Motion, where the ticking label still reads as in progress. */}
		{running ? <LatticeLoader color={t.textTertiary} /> : null}
		{text}
		{foldable ? <FoldChevron open={open} color={t.textTertiary} /> : null}
	</Pressable>;
}

/** The step the live row names, remembered per turn; re-reads itself when a held step's time is out. */
function useLiveStep(items: readonly ConversationItem[], live: boolean, blocked: boolean): LiveStep {
	const memory = useRef<LiveStepMemory>(newLiveStepMemory());
	const [, setTick] = useState(0);
	const result = pickLiveStep(items, { live, blocked }, memory.current, Date.now());
	const holding = result.holdUntil !== undefined ? result.step?.id : undefined;
	const holdUntil = result.holdUntil;
	useEffect(() => {
		if (!holding || holdUntil === undefined) return;
		const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, holdUntil - Date.now()) + 20);
		return () => clearTimeout(timer);
	}, [holding, holdUntil]);
	return result;
}

function liveStepHasDetail(step: ConversationActivity): boolean {
	const detail = step.detail ?? {};
	if (step.activityKind === "mcp_tool") return detail.arguments !== undefined || detail.input !== undefined || detail.result !== undefined || Boolean(detail.error || detail.progress);
	if (step.activityKind === "file_change") return fileChanges(detail.files).some((file) => file.patch) || Boolean(detail.patchOutput);
	return commandHasBody(step);
}

/** What the live row opens onto: the step's command and output, or its arguments and answer. */
function LiveStepDetail({ step }: { step: ConversationActivity }) {
	const styles = useThemedStyles(makeStyles);
	const detail = step.detail ?? {};
	if (step.activityKind === "mcp_tool") {
		return <View style={styles.commandBody}>
			{detail.arguments !== undefined || detail.input !== undefined ? <JsonPayload label="Arguments" value={detail.arguments ?? detail.input} /> : null}
			{detail.result !== undefined ? <JsonPayload label="Result" value={detail.result} /> : null}
			{detail.progress ? <ChatBox label="Progress" copyText={detail.progress}><BoxCode value={detail.progress} /></ChatBox> : null}
		</View>;
	}
	if (step.activityKind === "file_change") {
		const files = fileChanges(detail.files);
		return <View style={styles.commandBody}>
			{files.length === 1 && files[0]!.patch ? <PatchBlock patch={files[0]!.patch} truncated={files[0]!.patchTruncated} label={files[0]!.path} /> : files.map((file) => <FileChangeRow key={`${file.oldPath ?? ""}:${file.path}`} file={file} live />)}
			{detail.patchOutput && !files.some((file) => file.patch) ? <PatchBlock patch={detail.patchOutput} truncated={detail.patchOutputTruncated} /> : null}
		</View>;
	}
	return <CommandBody activity={step} />;
}

/**
 * The live edge of a running turn, at its end where the reader is already
 * looking: the lattice, what the agent is doing ("Reading ChatTimeline.tsx",
 * shimmering while it is under way), and one time beside it, the step's own while
 * a step runs and the turn's otherwise. Between steps it says "Thinking"; while the
 * turn waits on the reader, or writes its reply, the timer stands alone. When the
 * turn settles this row goes and "Worked for" heads the turn, as on the desktop.
 */
function LiveStatusRow({ turn, step, stepStartedAt, blocked, writing }: {
	turn: ConversationTurn;
	step?: ConversationActivity;
	stepStartedAt?: string;
	blocked: boolean;
	/** The agent is writing its reply, which shows above as it streams. */
	writing: boolean;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [nowMs, setNowMs] = useState(() => Date.now());
	// The clock ticks only while the chat can be seen and the app is in front; coming
	// back, it reads the time at once, so the label is right before the next tick.
	const seen = useScreenActive();
	const foreground = useForeground();
	const ticking = seen && foreground;
	useEffect(() => {
		if (!ticking) return;
		setNowMs(Date.now());
		const timer = setInterval(() => setNowMs(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [ticking]);
	// Per step: the row stays one line until the reader opens it, and the next step starts closed.
	const [openStep, setOpenStep] = useState<string | undefined>(undefined);
	const readerOpens = useContext(ReaderOpens);
	// A finished step stays a moment before it moves up. It says what it did ("Read
	// a.ts"), and the shimmer that means "under way" stops.
	const settledStep = Boolean(step && !stepInProgress(step));
	const label = step ? liveStepText(step) : blocked || writing ? undefined : "Thinking";
	// A step with a target shimmers its verb and shows the target as a still chip, as the desktop does.
	const structured = step ? activityStepLabel(step) : undefined;
	const chipped = Boolean(structured && (structured.target || structured.site));
	const time = workingElapsedLabel(step ? stepStartedAt ?? turn.startedAt ?? turn.requestedAt : turn.startedAt ?? turn.requestedAt, nowMs);
	const expandable = Boolean(step && liveStepHasDetail(step));
	const open = expandable && openStep === step?.id;
	return <View>
		<Pressable
			accessibilityRole={expandable ? "button" : undefined}
			accessibilityState={expandable ? { expanded: open } : undefined}
			accessibilityLabel={[label ?? "Working", time ? `for ${time}` : undefined].filter(Boolean).join(" ")}
			disabled={!expandable}
			onPress={() => {
				if (!open) readerOpens();
				setOpenStep(open ? undefined : step?.id);
			}}
			hitSlop={STEP_ROW_SLOP} pressRetentionOffset={STEP_ROW_HOLD} android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.liveRow, pressed && feedback.pressed]}
		>
			{/* The desktop's lattice; it holds still under Reduce Motion, where the ticking time still reads as in progress. */}
			<LatticeLoader color={t.textTertiary} />
			{chipped && structured
				? <View style={styles.liveStep}>
					<ShimmerText text={structured.verb} style={styles.liveLabel} color={t.textTertiary} highlight={t.textPrimary} active={!settledStep} />
					<StepTargetChips step={structured} />
				</View>
				: label ? <ShimmerText text={label} style={styles.liveLabel} color={t.textTertiary} highlight={t.textPrimary} active={!settledStep} /> : null}
			{label && time ? <Text style={styles.liveTime}>·</Text> : null}
			{time ? <Text style={styles.liveTime}>{time}</Text> : null}
			{expandable ? <FoldChevron open={open} color={t.textFaint} size={iconSize.xs} /> : null}
		</Pressable>
		{open && step ? <StepBodyLine><LiveStepDetail step={step} /></StepBodyLine> : null}
	</View>;
}

function TurnSummary({ turn, plan, replyText }: { turn: ConversationTurn; plan?: ConversationPlan; replyText?: string }) {
	const styles = useThemedStyles(makeStyles);
	// The deliverables a completed turn made show as tiles; every other changed
	// file stays in the changed-files card, so nothing shows twice or goes
	// missing (the desktop's TurnResults).
	const source = useTurnArtifactSource();
	const results = useMemo(() => turnResults(turn, source), [source, turn]);
	// Nothing to show draws nothing: an empty one still padded every turn's end,
	// most of the gap between a reply and the next prompt.
	// A usage limit gets its own notice, which carries the provider's message.
	const usageLimited = turn.state === "failed" && turn.usageLimit ? { ...turn, usageLimit: turn.usageLimit } : undefined;
	if (!plan && !results.artifacts.length && !results.files.length && !turn.errorMessage && !usageLimited) return null;
	return (
		<View style={styles.turnWrap}>
			{plan ? <TurnPlan plan={plan} live={turn.state === "running"} /> : null}
			{results.artifacts.length && source ? <TurnArtifacts artifacts={results.artifacts} source={source} /> : null}
			{results.files.length ? <ChangedFiles turn={turn} changed={results.files} /> : null}
			{usageLimited ? <UsageLimitNotice turn={usageLimited} /> : null}
			{turn.errorMessage && !usageLimited ? <TurnErrorBlock error={turn.errorMessage} replyText={replyText} /> : null}
		</View>
	);
}

/**
 * A failed turn's error, as desktop draws it: the provider's failure is
 * code-like, so it sits in a quiet mono block spanning the turn. When the
 * provider's own sentence can be read out of a transport dump, that sentence
 * leads and the dump folds under Details.
 */
function TurnErrorBlock({ error, replyText }: { error: string; replyText?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const [open, toggleOpen] = useDisclosure();
	const copy = useMemo(() => turnErrorCopy(error, replyText), [error, replyText]);
	return <View style={styles.turnErrorWrap}>
		{copy.headline ? <Text selectable style={styles.turnErrorHeadline}>{copy.headline}</Text> : null}
		{copy.folded ? <Pressable
			accessibilityRole="button"
			accessibilityState={{ expanded: open }}
			onPress={toggleOpen}
			android_ripple={feedback.android_ripple}
			style={({ pressed }) => [styles.turnErrorToggle, pressed && feedback.pressed]}
		>
			<Text style={styles.turnErrorToggleLabel}>Details</Text>
			<FoldChevron open={open} color={t.textTertiary} />
		</Pressable> : null}
		{!copy.folded || open ? <CodeOutput value={copy.raw} /> : null}
	</View>;
}

function ChangedFiles({ turn, changed }: { turn: ConversationTurn; changed: DiffFile[] }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const reviewFeedback = usePressFeedback("button");
	const files = useFilesNavigation();
	const [open, toggleOpen] = useDisclosure();
	const additions = changed.reduce((sum, file) => sum + file.additions, 0);
	const deletions = changed.reduce((sum, file) => sum + file.deletions, 0);
	return <View style={styles.planCard}>
		<View style={styles.changedHeader}>
			<Pressable
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
				accessibilityLabel={`${changed.length} changed ${changed.length === 1 ? "file" : "files"}, ${additions} lines added, ${deletions} removed`}
				onPress={toggleOpen}
				android_ripple={feedback.android_ripple}
				style={({ pressed }) => [styles.planHeader, styles.changedToggle, pressed && feedback.pressed]}
				>
				<Feather name="file-text" size={iconSize.xs} color={t.textTertiary} />
				<Text numberOfLines={1} style={[styles.planTitle, styles.changedTitle]}>{files ? `${changed.length} ${changed.length === 1 ? "file" : "files"}` : `${changed.length} changed ${changed.length === 1 ? "file" : "files"}`}</Text>
				{turn.state === "running" ? <><Text numberOfLines={1} style={styles.planLive}>Growing</Text><Spinner size={iconSize.sm} color={t.textTertiary} /></> : null}
				<Text style={[styles.changedStat, { color: t.green }]}>+{additions}</Text>
				<Text style={[styles.changedStat, { color: t.red }]}>−{deletions}</Text>
				<FoldChevron open={open} color={t.textTertiary} />
			</Pressable>
			{files ? <Pressable
				accessibilityRole="button"
				accessibilityLabel="Review changes"
				accessibilityHint="Opens every changed file in this session"
				hitSlop={(touchTarget - REVIEW_PILL_HEIGHT) / 2}
				onPress={() => files.openChanges()}
				android_ripple={reviewFeedback.android_ripple}
				style={({ pressed }) => [styles.changedReview, pressed && reviewFeedback.pressed]}
			>
				<AppSymbol name="diff" size={iconSize.sm} color={t.textPrimary} />
				<Text style={styles.changedReviewText}>Review</Text>
			</Pressable> : null}
		</View>
		{open ? <View style={styles.fileBody}>{changed.map((file) => {
			const row = <>
				<Text style={[styles.fileMark, { color: file.status === "deleted" ? t.red : file.status === "added" ? t.green : t.accent }]}>{file.status[0].toUpperCase()}</Text>
				<Text selectable={!files} style={styles.filePath}>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</Text>
				<Text style={styles.fileStat}>+{file.additions} −{file.deletions}</Text>
				{files ? <AppSymbol name="chevronForward" size={iconSize.sm} color={t.textTertiary} /> : null}
			</>;
			return files
				? <Pressable
					key={`${file.oldPath}:${file.path}`}
					accessibilityRole="button"
					accessibilityLabel={`${file.path}, ${file.status}, ${file.additions} added, ${file.deletions} removed`}
					accessibilityHint="Opens the diff"
					onPress={() => files.openFile(file.path, file.oldPath)}
					android_ripple={feedback.android_ripple}
					style={({ pressed }) => [styles.fileRow, styles.fileRowTap, pressed && feedback.pressed]}
				>{row}</Pressable>
				: <View key={`${file.oldPath}:${file.path}`} style={styles.fileRow}>{row}</View>;
		})}{turn.diff?.truncated ? <Text style={[styles.partial, { color: t.amber }]}>{files ? "Preview shortened. Open Review changes for the full diff." : "Preview shortened. Open the worktree shell for the full diff."}</Text> : null}</View> : null}
	</View>;
}

// Android wraps selectable text past its one line and clips the rest instead of ending it with "…".
const ONE_LINE_SELECTABLE = Platform.OS !== "android";

/**
 * What was asked, with no way to answer it — for a request whose controls live
 * in the composer. The timeline stays the record; the composer is the surface.
 */
function RequestEcho({ title, detail }: { title: string; detail?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.approvalResolved}>
		<View style={[styles.approvalDot, { backgroundColor: t.amber }]} />
		<Text style={styles.approvalResolvedLabel}>{title}</Text>
		{detail ? <Text selectable={ONE_LINE_SELECTABLE} numberOfLines={1} style={styles.approvalResolvedCommand}>{detail}</Text> : null}
	</View>;
}

function ApprovalCard({ activity, busy, onDecide, handledBelow }: { activity: ConversationActivity; busy: boolean; onDecide(requestId: string, decisionId: string): Promise<void>; handledBelow?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [submitting, setSubmitting] = useState<string>();
	const [submitError, setSubmitError] = useState<string>();
	const pending = activity.status === "pending";
	const presentation = requestPresentation("approval", pending);
	const command = activity.detail?.command ?? activity.summary;
	const primaryId = primaryDecisionId(activity.decisions);
	if (pending && handledBelow) return <RequestEcho title={presentation.title} detail={command} />;
	if (!pending) return <View style={styles.approvalResolved}>
		<Feather name={presentation.icon} size={iconSize.xs} color={t.textFaint} />
		<Text style={styles.approvalResolvedLabel}>{presentation.title}</Text>
		<Text selectable={ONE_LINE_SELECTABLE} numberOfLines={1} style={styles.approvalResolvedCommand}>{command}</Text>
	</View>;
	return <View style={styles.approvalRequest}>
		<View style={styles.approvalStatus}><View style={styles.approvalDot} /><Text style={styles.approvalStatusText}>{presentation.title}</Text></View>
		{activity.detail?.reason ? <Text selectable style={styles.requestCopy}>{activity.detail.reason}</Text> : null}
		<View style={styles.approvalCommandSurface}>
			<Feather name="terminal" size={iconSize.xs} color={t.textTertiary} />
			<Text selectable style={styles.requestCommand}>{command}</Text>
		</View>
		{activity.detail?.cwd ? <LabelValue label="cwd" value={activity.detail.cwd} /> : null}
		{activity.decisions?.length ? <View style={styles.approvalActions}><ElicitationActionRow reportsOutcome actions={activity.decisions.map((decision) => ({
			key: decision.id,
			label: submitting === decision.id ? "Sending…" : decision.label,
			primary: decision.id === primaryId,
			disabled: busy || Boolean(submitting) || !activity.requestId,
			// One haptic per decision, when it lands: the press itself only starts the work.
			onPress: () => {
				setSubmitting(decision.id);
				setSubmitError(undefined);
				void onDecide(activity.requestId ?? "", decision.id)
					.then(() => haptics.success())
					.catch((cause) => {
						setSubmitError(userFacingError(cause));
						haptics.error();
					})
					.finally(() => setSubmitting(undefined));
			},
		}))} /></View> : <Text style={[styles.partial, { color: t.amber }]}>The agent offered no decisions Orchestrator can present. Open diagnostics from the host.</Text>}
		{submitError ? <Text accessibilityRole="alert" selectable style={styles.validation}>{submitError}</Text> : null}
	</View>;
}

/** Request ids of the questions whose answer still waits in the queue behind the running turn. */
const QueuedAnswers = createContext<ReadonlySet<string>>(new Set());

function AnsweredReviewRow({ activity, offer }: { activity: ConversationActivity; offer: ReviewOffer }) {
	return <AnsweredReview activity={activity} offer={offer} queued={useContext(QueuedAnswers).has(activity.requestId ?? "")} />;
}

/** An agent's question that is no longer open, with its answer or how it ended (the desktop's ElicitationHistory). */
function AnsweredRequest({ activity, harness }: { activity: ConversationActivity; harness?: string }) {
	const styles = useThemedStyles(makeStyles);
	const queued = useContext(QueuedAnswers).has(activity.requestId ?? "");
	const said = askedAndAnswered(activity, harness).map((part) => (queued ? { ...part, answered: [] } : part));
	const accepted = !queued && Boolean(givenAnswers(activity));
	const several = said.length > 1;
	return <View style={styles.settledRequest}>
		{said.map(({ key, question, answered }, index) => <View key={key} style={styles.answeredQuestion}>
			<SettledQuestion asked={question} />
			{answered.map(({ label, text }, at) => <View key={at}>
				{label ? <Text style={styles.answerLabel}>{label}</Text> : null}
				<Text selectable style={styles.answerText}>{text}</Text>
			</View>)}
			{!answered.length && (accepted || index === said.length - 1) ? <Text style={styles.answerEnding}>{queued ? "Queued" : accepted && several ? "Skipped" : questionEnding(activity, "Question closed")}</Text> : null}
		</View>)}
	</View>;
}

function UserInputCard({ activity, busy, onResolve, handledBelow }: { activity: ConversationActivity; busy: boolean; onResolve(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>; handledBelow?: boolean }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const schema = activity.detail?.schema;
	const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([key, property]) => [key, initialInputValue(property)])));
	const [validationError, setValidationError] = useState<string>();
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string>();
	const [activeQuestion, setActiveQuestion] = useState(0);
	const url = activity.detail?.inputMode === "url" ? safeHttpURL(activity.detail.url) : undefined;
	const properties = Object.entries(schema?.properties ?? {});
	const questionGroups = groupedQuestionInputs(properties);
	const visibleProperties = questionGroups?.[activeQuestion] ?? properties;
	const hasPreviousQuestion = Boolean(questionGroups && activeQuestion > 0);
	const hasNextQuestion = Boolean(questionGroups && activeQuestion < questionGroups.length - 1);
	const step = elicitationStepPresentation(activeQuestion, questionGroups?.length ?? 1);
	const promptCopy = elicitationPromptCopy(activity.detail?.message || schema?.description || activity.summary);
	if (handledBelow) return <RequestEcho title={step.status} detail={promptCopy} />;
	const resolve = async (action: "accept" | "decline" | "cancel", content?: Record<string, unknown>) => {
		if (submitting || !activity.requestId) return;
		setSubmitting(true);
		setSubmitError(undefined);
		// One haptic per answer, when it lands: the press itself only starts the work.
		try {
			await onResolve(activity.requestId, action, content);
			haptics.success();
		} catch (cause) {
			setSubmitError(userFacingError(cause));
			haptics.error();
		} finally { setSubmitting(false); }
	};
	const submit = () => {
		const problem = inputProblem(visibleProperties, schema?.required, values);
		if (problem) { setValidationError(problem); haptics.error(); return; }
		setValidationError(undefined);
		if (hasNextQuestion) {
			setActiveQuestion((current) => current + 1);
			return;
		}
		void resolve("accept", values);
	};
	return <View style={styles.inputRequest}>
		<View style={styles.inputRequestStatus}><View style={[styles.inputRequestDot, { backgroundColor: t.amber }]} /><Text style={styles.inputRequestStatusText}>{step.status}</Text></View>
		{promptCopy ? <Text style={styles.requestCopy}>{promptCopy}</Text> : null}
		{activity.detail?.inputMode === "url" ? <View style={styles.urlBox}><Text selectable style={styles.urlText}>{url?.href ?? "The provider supplied an unsafe or invalid URL."}</Text></View> : null}
		{activity.detail?.inputMode !== "url" && schema?.properties ? <View style={styles.form}>
			{visibleProperties.map(([name, property]) => <ElicitationInputField key={name} name={name} property={property} required={schema.required?.includes(name) ?? false} value={values[name]} onChange={(value) => { setValidationError(undefined); setValues((old) => ({ ...old, [name]: value })); }} />)}
		</View> : null}
		{validationError ? <Text accessibilityRole="alert" style={styles.validation}>{validationError}</Text> : null}
		{submitError ? <Text accessibilityRole="alert" style={styles.validation}>{submitError}</Text> : null}
		{activity.requestId ? <View style={styles.inputActions}>
			<ElicitationAction label="Cancel" reportsOutcome disabled={busy || submitting} onPress={() => void resolve("cancel")} />
			<ElicitationAction label={activity.detail?.inputMode === "url" ? "Decline" : "Skip"} reportsOutcome disabled={busy || submitting} onPress={() => void resolve("decline")} />
			<View style={{ flex: 1 }} />
			{/* Stepping between questions is navigation, silent both ways. */}
			{activity.detail?.inputMode !== "url" && hasPreviousQuestion ? <ElicitationAction label="Back" reportsOutcome disabled={busy || submitting} onPress={() => { setValidationError(undefined); setActiveQuestion((current) => Math.max(0, current - 1)); }} /> : null}
			{activity.detail?.inputMode === "url" ? <ElicitationAction label={submitting ? "Opening…" : "Open link"} primary reportsOutcome disabled={busy || submitting || !url} onPress={() => {
				if (!url) return;
				void Linking.openURL(url.href)
					.then(() => resolve("accept"))
					.catch(() => {
						setValidationError("This link could not be opened on this device.");
						haptics.error();
					});
			}} /> : <ElicitationAction label={submitting ? "Sending…" : step.primaryLabel} primary reportsOutcome disabled={busy || submitting} onPress={submit} />}
		</View> : <Text style={[styles.partial, { color: t.amber }]}>This request has no provider identity, so Orchestrator cannot answer it safely. Open diagnostics on the host.</Text>}
	</View>;
}

function CompactionMarker({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.compaction}><Feather name="archive" size={iconSize.xs} color={t.textFaint} /><Text style={styles.compactionText}>{compactionLine(activity)}</Text></View>;
}

function ErrorActivity({ activity }: { activity: ConversationActivity }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	// Providers set several fields to the same sentence — Codex sends the
	// usage-limit text as both summary and detail.error — so rendering each in
	// turn printed one failure twice inside this card. Same rule as the renderer.
	const { headline, detail } = providerErrorCopy(activity);
	return <View style={[styles.errorCard, { borderColor: t.tintRed }]}><Feather name="alert-triangle" size={iconSize.sm} color={t.red} /><View style={{ flex: 1 }}><Text style={styles.errorTitle}>{headline}</Text>{detail ? <Text selectable style={styles.errorCopy}>{detail}</Text> : null}</View></View>;
}

function EmptyConversation({ controller, heading }: { controller: string; heading?: string }) {
	const styles = useThemedStyles(makeStyles);
	const { face } = useOrchestratorChat();
	return <View style={styles.empty}><View style={styles.emptyMascot}>{face ? <OrchestratorFace look={face.look} character={face.character} size={64} /> : <MascotLamp size={48} />}</View><Text accessibilityRole="header" style={styles.emptyTitle}>{controller === "connecting" ? "Connecting to the agent…" : heading ?? "Start with a task"}</Text></View>;
}

function LabelValue({ label, value }: { label: string; value: string }) { const styles = useThemedStyles(makeStyles); return <View style={styles.labelValue}><Text style={styles.detailLabel}>{label}</Text><Text selectable style={styles.detailValue}>{value}</Text></View>; }
function CodeOutput({ value }: { value: string }) { const styles = useThemedStyles(makeStyles); return <Pressable onLongPress={() => { void Clipboard.setStringAsync(value); haptics.success(); }}><Text selectable style={styles.output}>{value}</Text></Pressable>; }
function FileList({ files }: { files: unknown[] }) { const styles = useThemedStyles(makeStyles); return <View style={styles.fileBody}>{files.map((file, index) => <View key={index} style={styles.fileListRow}><FirstLineMarker lineStyle={styles.fileLine} style={styles.fileBulletColumn}><View style={styles.fileBullet} /></FirstLineMarker><Text selectable style={styles.filePath}>{typeof file === "string" ? file : printable(file)}</Text></View>)}</View>; }

function printable(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function fileChanges(value: unknown): FileChange[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry): FileChange[] => {
		if (!entry || typeof entry !== "object") return [];
		const file = entry as Record<string, unknown>;
		if (typeof file.path !== "string") return [];
		const status = ["added", "modified", "deleted", "renamed"].includes(String(file.status)) ? String(file.status) as FileChange["status"] : "modified";
		return [{ path: file.path, oldPath: typeof file.oldPath === "string" ? file.oldPath : undefined, status, additions: typeof file.additions === "number" ? file.additions : 0, deletions: typeof file.deletions === "number" ? file.deletions : 0, patch: typeof file.patch === "string" ? file.patch : undefined, patchTruncated: file.patchTruncated === true }];
	});
}

function reviewPaths(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry) => typeof entry === "string" ? [entry] : entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string" ? [(entry as { path: string }).path] : []);
}

function truncationNote(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as { truncated?: unknown; bytes?: unknown };
	if (record.truncated !== true) return undefined;
	const bytes = typeof record.bytes === "number" ? ` (${formatBytes(record.bytes)})` : "";
	return `This payload${bytes} was larger than Orchestrator stores, so it was not kept.`;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "high" or "HIGH" as "High": a provider's word, shown in sentence case. */
function sentenceCase(value: string): string { return value ? value[0].toUpperCase() + value.slice(1).toLowerCase() : value; }

function lastLine(value: string): string { return value.trimEnd().split("\n").at(-1) ?? ""; }


function elapsed(start?: string, end?: string): string | undefined { if (!start || !end) return undefined; const ms = Date.parse(end) - Date.parse(start); if (!Number.isFinite(ms) || ms < 0) return undefined; const seconds = Math.round(ms / 1000); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`; }
/** The Review pill's drawn height; its hit slop makes up the rest of a touch target. */
const REVIEW_PILL_HEIGHT = 32;

const TINTED_TEXT = { color: "#ffffff" } as const;

const makeStyles = (t: Theme) => {
	// Every card in the timeline has one shape: the card radius, and the
	// divider's width for its edge.
	const card = { borderRadius: radius.md, borderCurve: "continuous", borderWidth: rowDividerWidth } as const;
	// One line of a file list's path; its bullet is held level with it.
	const fileLine = { fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight };
	return StyleSheet.create({
		timelineWrap: { flex: 1, position: "relative", backgroundColor: t.bgBase },
		detachedEditor: { paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.xs, backgroundColor: t.bgBase },
		emptySurface: { flex: 1, justifyContent: "center" },
		list: { flex: 1, backgroundColor: t.bgBase },
		opening: { opacity: 0 },
		content: { paddingHorizontal: space.xl, paddingTop: space.md, paddingBottom: space.xxxl },
		older: { alignSelf: "center", minHeight: touchTarget, justifyContent: "center", alignItems: "center", gap: space.xxs, paddingHorizontal: space.md, marginBottom: space.xs },
		olderLine: { flexDirection: "row", gap: space.xs, alignItems: "center" },
		olderReason: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, textAlign: "center" },
		olderText: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize },
		// A turn's gaps: a reply's foot to the next prompt is the one break between
		// turns, and a prompt sits close over its own reply. Each was a full 16pt,
		// which with the copy button's row left a screen-height of air per exchange.
		userRow: { alignItems: "flex-end", paddingTop: space.md, paddingBottom: space.xs },
		author: { maxWidth: "88%", paddingHorizontal: space.xxs, paddingBottom: space.xxs, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.textTertiary },
		userBubble: { maxWidth: "88%", backgroundColor: userMessageSurfaceStyle(t).backgroundColor, borderRadius: radius.xl, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md },
		wholeBubble: { maxWidth: "100%" },
		userText: { fontFamily: "DMSans_400Regular", color: userMessageSurfaceStyle(t).foregroundColor, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		delivery: { fontFamily: "DMSans_400Regular", marginTop: space.xxs, color: t.amber, fontSize: type.footnote.fontSize },
		attachments: { flexDirection: "row", flexWrap: "wrap", gap: space.xs },
		attachmentsSpaced: { marginTop: space.sm },
		attachmentTile: { overflow: "hidden", borderRadius: radius.sm, backgroundColor: t.bgColumn },
		attachmentLoading: { alignItems: "center", justifyContent: "center" },
		attachmentTileImage: { width: "100%", height: "100%" },
		// alignSelf keeps a chip its own height next to a tile: the row container's
		// default stretch would otherwise blow it up to the tile's 104/160px.
		attachmentChip: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radius.sm, overflow: "hidden", borderWidth: rowDividerWidth, borderColor: t.borderSubtle, paddingHorizontal: space.sm, paddingVertical: space.xs },
		attachmentName: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textSecondary, fontSize: type.footnote.fontSize },
		attachmentRetry: { fontFamily: "DMSans_600SemiBold", color: t.accent, fontSize: type.footnote.fontSize, fontWeight: "600" },
		attachmentGone: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize },
		originMessage: { marginVertical: space.sm, borderLeftWidth: 2, borderLeftColor: t.borderStrong, paddingLeft: space.sm, gap: space.xxs },
		originHeader: { flexDirection: "row", alignItems: "center", gap: space.xxs },
		originLabel: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		originText: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		originMore: { alignSelf: "flex-start", minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xxs },
		originMoreText: { fontFamily: "DMSans_600SemiBold", color: t.accent, fontSize: type.footnote.fontSize, fontWeight: "600" },
		steerRow: { paddingBottom: space.xs },
		assistantRow: { paddingTop: space.sm, paddingBottom: space.xs },
		// What one side says in a row sits as close as the parts of one message do.
		closeAbove: { paddingTop: 0 },
		closeBelow: { paddingBottom: space.xxs },
		ownJoinsAbove: { borderTopRightRadius: radius.xs },
		ownJoinsBelow: { borderBottomRightRadius: radius.xs },
		bubbleText: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		sender: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600", marginBottom: space.xxs },
		// The glyph lines up with the reply's left edge, and the row ends at its
		// foot. The target reaches into the row's bottom padding rather than up
		// over the text, where a long press selects.
		systemSignal: { ...card, marginVertical: space.xs, flexDirection: "row", alignItems: "flex-start", gap: space.sm, borderColor: t.borderDefault, backgroundColor: t.bgSurface, padding: space.sm },
		systemTitle: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		systemDetail: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.hair },
		activityWrap: { minWidth: 0 },
		activityRow: { minHeight: STEP_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm },
		// A row with nothing to open is no touch target, so it is only as tall as
		// its line: held to one, it left a band of nothing under "Restored a session".
		activityRowStatic: { paddingVertical: space.xxs },
		activitySummary: { flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontFamily: t.fontMono },
		server: { color: t.textTertiary, fontSize: type.footnote.fontSize, fontFamily: t.fontMono },
		// A step's line: mark, verb, then the target as a quiet chip. The verb holds
		// its width beside a target, so a long path gives way first.
		stepLine: { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs },
		stepVerb: { flexShrink: 1, color: t.textSecondary, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		stepVerbFixed: { flexShrink: 0, maxWidth: "60%" },
		stepExtra: { color: t.textFaint, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize },
		stepServer: { flexShrink: 1, color: t.textFaint, fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize },
		stepStat: { fontFamily: t.fontMono, fontSize: type.footnote.fontSize, fontVariant: ["tabular-nums"], color: t.textFaint },
		stepExit: { fontFamily: t.fontMono, fontSize: type.footnote.fontSize, fontVariant: ["tabular-nums"], color: t.textFaint },
		commandBody: { gap: space.xs },
		activityProgress: { fontFamily: "DMSans_400Regular", maxWidth: "28%", color: t.textFaint, fontSize: type.footnote.fontSize },
		activityStopped: { fontFamily: "DMSans_600SemiBold", color: t.textFaint, fontSize: type.footnote.fontSize, fontWeight: "600" },
		activityDetail: { marginLeft: space.xl, marginBottom: space.xs, borderLeftWidth: rowDividerWidth, borderLeftColor: t.borderSubtle, paddingLeft: space.md, gap: space.xs },
		terminalInput: { gap: space.xxs },
		terminalInputTitle: { flexDirection: "row", alignItems: "center", gap: space.xxs },
		reviewDecision: { fontFamily: "DMSans_600SemiBold", color: t.green, fontSize: type.footnote.fontSize, fontWeight: "600" },
		risk: { fontFamily: "DMSans_600SemiBold", color: t.amber, fontSize: type.footnote.fontSize, fontWeight: "600" },
		reviewRationale: { fontFamily: "DMSans_400Regular", color: t.textPrimary, backgroundColor: t.bgColumn, borderRadius: radius.sm, padding: space.sm, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		runWrap: { minWidth: 0 },
		runSummary: { minHeight: STEP_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm },
		runText: { fontFamily: "DMSans_400Regular", flexShrink: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		runFailed: { fontFamily: "DMSans_600SemiBold", color: t.red, fontSize: type.footnote.fontSize, fontWeight: "600" },
		runStopped: { fontFamily: "DMSans_600SemiBold", color: t.textFaint, fontSize: type.footnote.fontSize, fontWeight: "600" },
		subagent: { marginLeft: space.xl, marginBottom: space.xxs, borderLeftWidth: rowDividerWidth, borderLeftColor: t.borderStrong, paddingLeft: space.sm },
		subagentHeader: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs },
		subagentLabel: { fontFamily: "DMSans_400Regular", flex: 1, color: t.textFaint, fontSize: type.footnote.fontSize },
		detailCopy: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		labelValue: { flexDirection: "row", gap: space.sm },
		detailLabel: { minWidth: space.huge, color: t.textFaint, fontSize: type.footnote.fontSize, fontFamily: t.fontMono },
		// Names a block of detail: what the agent typed, a tool's arguments or result.
		detailHeading: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		detailValue: { flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, fontFamily: t.fontMono },
		output: { color: t.textSecondary, backgroundColor: t.bgColumn, borderRadius: radius.sm, padding: space.sm, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		patchCode: { color: t.textPrimary, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: 18, paddingHorizontal: space.md, paddingBottom: space.md },
		partial: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize },
		turnWrap: { paddingTop: space.sm, paddingBottom: space.lg, gap: space.sm },
		// The leading glyph lines up with the reply's text above it.
		// A full touch target, so the controls' slop is inside it; the margins
		// keep its footprint at the controls' size.
		turnActions: { height: TURN_ACTION_SIZE + 2 * TURN_ACTION_SLOP, marginVertical: -TURN_ACTION_SLOP, flexDirection: "row", alignItems: "center", gap: space.xxs, marginLeft: -(TURN_ACTION_SIZE - iconSize.sm) / 2 },
		turnAction: turnActionControl,
		turnTime: { fontFamily: "DMSans_400Regular", paddingHorizontal: space.xs, color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontVariant: ["tabular-nums"] },
		// Full width with a rule under it, matching the desktop's Working / Worked
		// rows and the setup checklist header, so the line holds through the handoff.
		// The live row: no divider, since it sits at the turn's open end and moves down with it.
		liveRow: { minHeight: STEP_ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm },
		liveLabel: { fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		liveStep: { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs },
		liveTime: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize, fontVariant: ["tabular-nums"] },
		statusRow: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs, borderBottomWidth: rowDividerWidth, borderBottomColor: t.borderDefault },
		// Even-width digits, so the ticking timer doesn't shift as it counts.
		turnTimer: { fontVariant: ["tabular-nums"] },
		turnState: { fontFamily: "DMSans_500Medium", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, fontWeight: "500" },
		turnErrorWrap: { gap: space.xs },
		turnErrorHeadline: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		turnErrorToggle: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: space.xxs, minHeight: touchTarget },
		turnErrorToggleLabel: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize },
		planCard: { ...card, backgroundColor: t.bgSurface, borderColor: t.borderDefault, overflow: "hidden" },
		planHeader: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md },
		changedHeader: { flexDirection: "row", alignItems: "center", paddingRight: space.sm },
		changedToggle: { flex: 1, minWidth: 0 },
		changedTitle: { flexShrink: 1 },
		changedReview: { minHeight: REVIEW_PILL_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.xxs, paddingHorizontal: space.sm, borderRadius: radius.pill, overflow: "hidden", backgroundColor: t.bgElevatedHover, borderWidth: rowDividerWidth, borderColor: t.borderDefault },
		changedStat: { fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize },
		changedReviewText: { fontFamily: "DMSans_500Medium", fontSize: type.footnote.fontSize, color: t.textPrimary },
		planTitle: { fontFamily: "DMSans_600SemiBold", flex: 1, color: t.textSecondary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		planLive: { fontFamily: "DMSans_600SemiBold", color: t.orange, fontSize: type.footnote.fontSize, fontWeight: "600" },
		planBody: { paddingHorizontal: space.sm, paddingBottom: space.sm, gap: space.xs },
		fileBody: { paddingHorizontal: space.sm, paddingBottom: space.sm, gap: space.xxs },
		fileRow: { flexDirection: "row", alignItems: "center", gap: space.xs },
		fileRowTap: { minHeight: touchTarget },
		fileListRow: { flexDirection: "row", alignItems: "flex-start", gap: space.xs },
		fileBulletColumn: { width: 4 },
		fileBullet: { width: 4, height: 4, borderRadius: radius.pill, backgroundColor: t.textTertiary },
		fileMark: { width: 13, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, fontWeight: "600" },
		fileLine,
		filePath: { flex: 1, color: t.textSecondary, ...fileLine },
		fileStat: { color: t.textFaint, fontFamily: t.fontMono, fontSize: type.footnote.fontSize },
		approvalRequest: { marginVertical: space.md, paddingHorizontal: space.hair, paddingTop: space.xs, paddingBottom: space.lg, gap: space.md },
		approvalStatus: { flexDirection: "row", alignItems: "center", gap: space.sm },
		approvalDot: { width: 7, height: 7, borderRadius: radius.pill, backgroundColor: t.amber },
		approvalStatusText: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		approvalCommandSurface: { flexDirection: "row", alignItems: "flex-start", gap: space.sm, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgSubtle, paddingHorizontal: space.md, paddingVertical: space.md },
		approvalActions: { minHeight: 36, paddingTop: space.none },
		approvalResolved: { minHeight: 38, marginVertical: space.sm, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.hair },
		approvalResolvedLabel: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		approvalResolvedCommand: { flex: 1, color: t.textFaint, fontSize: type.footnote.fontSize, fontFamily: t.fontMono },
		settledRequest: { marginVertical: space.sm, borderLeftWidth: 2, borderLeftColor: t.borderStrong, paddingLeft: space.md, gap: space.md },
		answeredQuestion: { gap: space.xxs },
		answerLabel: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		answerText: { fontFamily: "DMSans_500Medium", fontWeight: "500", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		answerEnding: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		requestCopy: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		inputRequest: { marginVertical: space.md, paddingHorizontal: space.hair, paddingTop: space.xs, paddingBottom: space.xl, gap: space.md },
		inputRequestStatus: { flexDirection: "row", alignItems: "center", gap: space.sm },
		inputRequestDot: { width: 7, height: 7, borderRadius: radius.pill },
		inputRequestStatusText: { fontFamily: "DMSans_600SemiBold", color: t.textTertiary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		inputActions: { minHeight: 36, flexDirection: "row", alignItems: "center", gap: space.hair, paddingTop: space.hair },
		requestCommand: { flex: 1, color: t.textPrimary, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		form: { gap: space.sm },
		urlBox: { backgroundColor: t.bgColumn, borderRadius: radius.sm, padding: space.sm },
		urlText: { color: t.textSecondary, fontFamily: t.fontMono, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		validation: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		compaction: { alignSelf: "center", flexDirection: "row", alignItems: "center", gap: space.xs, marginVertical: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.pill, backgroundColor: t.bgSubtle },
		compactionText: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.footnote.fontSize },
		errorCard: { ...card, marginVertical: space.sm, flexDirection: "row", gap: space.sm, backgroundColor: t.tintRed, padding: space.md },
		errorTitle: { fontFamily: "DMSans_600SemiBold", color: t.red, fontSize: type.footnote.fontSize, fontWeight: "600" },
		errorCopy: { fontFamily: "DMSans_400Regular", marginTop: space.xxs, color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		empty: { paddingVertical: 90, alignItems: "center", paddingHorizontal: space.xxl },
		emptyMascot: { marginBottom: space.lg },
		emptyTitle: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.body.fontSize, fontWeight: "600" },
	});
};
