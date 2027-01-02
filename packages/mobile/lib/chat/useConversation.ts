import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AoError } from "../../../shared/telemetry/ao-error";
import { isAppActive } from "../appStatePoll";
import { machineIdentity, type ServerConfig } from "../config";
import { untilAborted } from "../request";
import { sessionUpdateRefreshesChat } from "../../../shared/chat/conversation-refresh";
import {
	cancelQueuedConversationTurn,
	compactConversation,
	editConversationMessage,
	getConversationConfigOptions,
	getConversationModels,
	getConversationPage,
	getReviewerConversationPage,
	getConversationSkills,
	mergeConversationPages,
	reloadMcpServers,
	resolveApproval,
	resolveReviewerApproval,
	resolveInput,
	resolveReviewerInput,
	retryConversationTurn,
	rollbackConversation,
	sendConversationMessage,
	switchProviderAndSend,
	type ProviderSwitchInput,
	requireConversationExcerptSupport,
	sendReviewerConversationMessage,
	setConversationConfigOption,
	setConversationSettings,
	setConversationTitle,
	setConversationTurnAutoResume,
	stageConversationAttachments,
	steerConversation,
	steerOrSendConversation,
	interruptConversation,
	interruptReviewerConversation,
	promoteQueuedConversationTurn,
	recoverSentConversationMessage,
	conversationMessageStatus,
	type ConversationPage,
} from "./api";
import type { ChatConfigOption, ChatExcerpt, ChatImage, ChatModel, ChatResource, ChatSkill, ConversationItem, ConversationSnapshot, TurnSettings } from "./types";
import { cacheConversationPages, cachedConversationState, createMobileConversationPageCache, discardHistoricalPages, olderPageFits, streamingTextChanges, withLivePage } from "./snapshot";
import { createLiveReplies, type LiveReplies } from "./liveReplies";
import { conversationActionError, conversationErrorCode, conversationErrorIsPermanent, ignoreStaleApproval } from "./conversationErrors";
import { conversationRowsPushed, subscribeConversationEvents } from "./conversationEvents";
import { applyConversationRows, type ConversationRowsEnvelope, type ConversationRowsFrame } from "./chatRows";
import type { ConversationRowsListener } from "./sse";
import { conversationPollIntervalFor } from "./conversationPoll";
import { createAsyncValueCache } from "./asyncValueCache";
import { createRefreshQueue } from "./refreshQueue";
import { monotonicNow, nextRefreshCost, REFRESH_INTERVAL_MS, refreshGapFor } from "./refreshPacing";
import { conversationSaver, loadSavedConversation } from "./savedConversations";
import { withAttachmentReferences } from "./messageAttachments";
import { isEmptyTurnOptionCatalog, loadTurnOptionCatalog } from "./turnOptionsCatalog";
import { rememberedTurnOptions, rememberTurnOptions, type TurnOptions } from "./lastTurnOptions";
import { isUnreachableError, NOT_PAIRED_ACTION_COPY, RECONNECTING_ACTION_COPY } from "../connectionError";
import { sameJson } from "../keepUnchanged";
import { CONTINUE_STOPPED_TURN_PROMPT } from "./turnRetry";
import { MachineUnreachableError } from "../machineConnection";

/** A send stopped because the chat it started in was left while it got ready. */
const CONVERSATION_CHANGED_COPY = "Not sent: the conversation changed while it waited for the connection.";
/** A send whose connection dropped before the machine answered. */
export const SEND_CONNECTION_LOST_COPY = "The connection dropped while sending.";
/** Waits before each automatic resend of a send whose connection dropped. */
export const LOST_SEND_RESEND_DELAYS_MS = [1_000, 3_000, 6_000, 10_000];
/**
 * How long a send whose connection dropped keeps going again by itself, from
 * its first try: the desktop's SEND_ANSWER_TIMEOUT_MS, after which a send with
 * no answer is treated as unanswered. Past it, the last delay repeats.
 */
export const LOST_SEND_RESEND_WINDOW_MS = 60_000;
const LOST_SEND_RESEND_MAX_ATTEMPT_MS = 60_000;
import { timeConnectionWait, type ConnectionWaitAction } from "../telemetry/connectionWaits";
import { trackMessageSent } from "../telemetry/messagesSent";
import { excerptDraftText } from "./responseQuotes";
import { mentionRefused, type BotMention } from "./botMentions";
import { legacyPasteIds, rememberSubmittedAttachments, submittedPasteIds } from "./composerAttachments";
import { attachmentFingerprint, clearPendingSend, needsAttachmentRecovery, receivedAsSameMessage, pendingDraft, pendingSendConflict, pendingSendKey, readPendingSends, reservePendingSend, retriedDraft, savePendingPasteIds, type PendingSendRecord } from "./pendingSend";

/**
 * How long after a read the machine did not answer, with the transcript shown,
 * the conversation reads again by itself (see `refresh`).
 */
export const QUIET_READ_RETRY_MS = 10_000;
/**
 * How many unanswered reads in a row, while the board still hears the machine,
 * before the chat reports the error: a page that times out every time (a large
 * one over a slow tunnel) would otherwise leave the transcript stale unseen.
 */
export const QUIET_READ_FAILURES_BEFORE_ERROR = 3;

// The base pace lives with the pacing rule; tests read it from here.
export { REFRESH_INTERVAL_MS };
const conversationPageCache = createMobileConversationPageCache();
const turnOptionsCache = createAsyncValueCache<string, TurnOptions>(16, 30_000);
const skillsCache = createAsyncValueCache<string, ChatSkill[]>(16, 30_000);
const NO_SKILLS: ChatSkill[] = [];
const NO_MODELS: ChatModel[] = [];
const NO_CONFIG_OPTIONS: ChatConfigOption[] = [];
// The read of a page saved on the phone that a chat's first render started,
// for that chat's effect to take. One chat opens at a time.
let startedSavedRead: { key: string; page: Promise<ConversationPage | null> } | undefined;

function startSavedRead(key: string): void {
	startedSavedRead = { key, page: loadSavedConversation(key) };
}

/** The read started for `key`, once; a later open reads the file again. */
function savedRead(key: string): Promise<ConversationPage | null> {
	const started = startedSavedRead;
	startedSavedRead = undefined;
	return started?.key === key ? started.page : loadSavedConversation(key);
}

export type PendingSend = PendingSendRecord & {
	/** "waiting": held until the machine's connection is checked (see waitForConnection); nothing is reserved yet. */
	state: "waiting" | "sending" | "failed";
	error?: string;
	attachments?: ChatImage[];
	resources?: ChatResource[];
	restored?: boolean;
};

export type ConversationAction =
	| "steer"
	| "queue"
	| "interrupt"
	| "approval"
	| "input"
	| "compact"
	| "rollback"
	| "retry"
	| "continue"
	| "autoResume"
	| "edit"
	| "settings"
	| "config"
	| "mcp"
	| "rename";

export type MobileConversation = {
	snapshot?: ConversationSnapshot;
	/**
	 * Streaming replies' newer text than `snapshot` holds: a read that changed
	 * nothing but that text is published here rather than re-rendering the screen.
	 */
	liveReplies: LiveReplies;
	/**
	 * The snapshot is the page saved on the phone (see savedPageView), shown
	 * read-only until the first live read replaces it.
	 */
	saved?: boolean;
	/** The board's `boardReplyAt` when the newest answered read was sent: the reply this conversation shows. */
	shownReplyAt?: string;
	loading: boolean;
	loadingOlder: boolean;
	olderError?: string;
	error?: string;
	/**
	 * `error` is a read the machine did not answer, not one it refused: with no
	 * transcript to show, the screen says the machine is being reached again
	 * rather than that the conversation failed to load.
	 */
	errorUnreachable: boolean;
	unavailable?: { code?: string; message: string };
	models: ChatModel[];
	configOptions: ChatConfigOption[];
	skills: ChatSkill[];
	pendingSends: PendingSend[];
	resolvingSendId?: string;
	completedRetry?: { id: string; draftText: string; switchUltracode?: boolean; pastedIds?: string[] };
	/** The last plain send discarded from its banner, whose text the composer takes back. */
	discardedSend?: { id: string; text: string };
	pendingActions: readonly ConversationAction[];
	actionError?: string;
	actionErrors: Partial<Record<ConversationAction, string>>;
	actionCodes: Partial<Record<ConversationAction, string>>;
	/** Reads the conversation again. False when the machine did not answer. */
	refresh(): Promise<boolean>;
	loadOlder(): Promise<void>;
	/**
	 * `ifMissing` loads only when this chat has no catalog of its own yet: the
	 * last load failed or came back empty, so what shows is remembered or nothing.
	 */
	loadTurnOptions(options?: { refresh?: boolean; ifMissing?: boolean }): Promise<{ models: ChatModel[]; configOptions: ChatConfigOption[] }>;
	loadSkills(): Promise<ChatSkill[]>;
	/**
	 * Reads the chat's settings and the agent's options again, for a change made
	 * elsewhere (the desktop, the API, the agent itself): the daemon announces
	 * neither, so an open chat asks (see TURN_SETTINGS_POLL_MS). Skipped while a
	 * pick of this phone's is being saved, and an answer that crossed one is dropped.
	 */
	syncTurnSettings(): void;
	/**
	 * With `providerSwitch`, the chat switches to that agent and sends to it in
	 * one request. `id` is the send's `clientMessageId` when the caller needs it
	 * up front (see ChatTimeline's optimistic message). `typed` is the draft as
	 * the composer held it, where `text` adds to it (Ultracode's prefix): a
	 * retry's completion is matched to it.
	 */
	send(text: string, attachments?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[], providerSwitch?: ProviderSwitchInput, id?: string, typed?: string, botMentions?: BotMention[]): Promise<string>;
	retrySend(id: string): Promise<void>;
	discardSend(id: string): Promise<void>;
	/** Stop a reviewer send that is still uploading. */
	cancelReviewerSend(): void;
	acknowledgeSend(id: string): Promise<void>;
	/** A message that only reacts to another. It keeps no retry record: one that fails is taken back. */
	react(emoji: string, excerpt: ChatExcerpt): Promise<void>;
	steer(text: string, id?: string, typed?: string, orSend?: boolean): Promise<string>;
	promoteQueuedTurn(turnId: string): Promise<void>;
	cancelQueuedTurn(turnId: string): Promise<void>;
	interrupt(): Promise<void>;
	resolveApproval(requestId: string, decisionId: string): Promise<void>;
	resolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	compact(): Promise<void>;
	rollback(turnId: string): Promise<number>;
	/** Sends a failed turn's prompt again now. */
	retryTurn(turnId: string): Promise<void>;
	/** Asks the agent to carry on with the turn the person stopped. */
	continueTurn(turnId: string): Promise<void>;
	/** Asks the daemon to send a usage-limited prompt again at the reset, or stops it. */
	setTurnAutoResume(turnId: string, enabled: boolean): Promise<void>;
	/** Retry an uncertain edit with the same `clientMessageId`; the daemon will not branch it twice. */
	editMessage(turnId: string, text: string, clientMessageId: string): Promise<void>;
	chooseSettings(settings: TurnSettings): Promise<void>;
	setConfigOption(optionId: string, value: { value: string } | { enabled: boolean }): Promise<ChatConfigOption[]>;
	reloadMcp(): Promise<void>;
	rename(title: string): Promise<void>;
};

const resolvingFailedSends = new Map<string, string>();
/** Reviewer sends under way in each chat. Outside the hook: Discard in a reopened chat must stop the closed one's upload. */
const reviewerSends = new Map<string, Set<AbortController>>();
const resolutionListeners = new Set<() => void>();

function subscribeToResolutions(listener: () => void) {
	resolutionListeners.add(listener);
	return () => { resolutionListeners.delete(listener); };
}

function markResolving(key: string, id?: string) {
	if (id) resolvingFailedSends.set(key, id);
	else resolvingFailedSends.delete(key);
	for (const listener of resolutionListeners) listener();
}

/** The pull requests an open review question lists, sent with its answer so the daemon refuses one given before another joined. */
function offeredPullRequests(items: readonly ConversationItem[] | undefined, requestId: string): string[] | undefined {
	const question = items?.find((item) => item.kind === "activity" && item.requestId === requestId && item.status === "pending");
	const offer = question?.kind === "activity" ? question.detail?.schema?._meta?.["ao/review"] : undefined;
	return (offer as { prs?: { url: string }[] } | undefined)?.prs?.map((pr) => pr.url);
}

/**
 * `verified` is the connection, used only to make requests; it is null in
 * the background and while endpoints are raced. `machine` (the store's, see
 * viewMachine.ts) says whose conversation this is, and keys everything shown:
 * keyed on the connection, every app switch swapped the transcript and pending sends
 * for an empty key and back.
 */
export function useMobileConversation(
	verified: ServerConfig | null,
	machine: string,
	sessionId: string,
	options?: {
		reviewId?: string;
		eventSessionId?: string;
		boardReplyAt?: string | null;
		/**
		 * The machine's verified connection once its running check finds one
		 * (useApp's waitForConnection). Actions taken while the connection is
		 * being re-established wait for it instead of failing; without it they
		 * are refused as reconnecting.
		 */
		waitForConnection?: () => Promise<ServerConfig>;
		/**
		 * For a screen that shows the machine's own status (the session chat's
		 * FreshnessLine): a read the machine does not answer, with the transcript
		 * shown, raises no error and is read again by itself. `machineAnswering`
		 * is the board's view; while it still hears the machine, a few such reads
		 * in a row (QUIET_READ_FAILURES_BEFORE_ERROR) report the error after all,
		 * since nothing else on screen would say the chat is stuck. Without this
		 * option every failed read reports its error, as the reviewer chat needs.
		 */
		quietUnanswered?: { machineAnswering: boolean };
	},
): MobileConversation {
	const scope = options?.reviewId ? `review:${options.reviewId}` : sessionId;
	const cacheKey = machine ? conversationPageCacheKey(machine, scope) : "";
	const pendingKey = machine ? pendingSendKey(machine, scope) : "";
	// A connection to some other machine (mid-switch) must not answer for this one.
	const cfg = verified && machineIdentity(verified) === machine ? verified : null;
	// Why an action cannot be sent right now. A paired machine without a
	// connection is reconnecting, not unpaired: the screen stays up through an
	// app switch and an endpoint race, so actions can be tried in that window.
	const offline = cfg ? "" : machine ? RECONNECTING_ACTION_COPY : NOT_PAIRED_ACTION_COPY;
	// The newest route: a resend after a dropped connection takes the one the
	// app re-raced to (Wi-Fi to cellular), not the one the send was lost on.
	const cfgRef = useRef(cfg);
	cfgRef.current = cfg;
	const waitForConnectionRef = useRef(options?.waitForConnection);
	waitForConnectionRef.current = options?.waitForConnection;
	const machineRef = useRef(machine);
	machineRef.current = machine;
	// The connection an action goes over: the verified one, or the one the
	// machine's running check finds. Used to throw "Still reconnecting… try
	// again" here, and a second tap a moment later worked.
	const connection = useCallback(async (action: ConnectionWaitAction = "other"): Promise<ServerConfig> => {
		if (cfg) return cfg;
		const wait = waitForConnectionRef.current;
		if (!machine || !wait) throw new Error(offline);
		const found = await timeConnectionWait(action, () => wait());
		// Another machine was selected while this waited: not this conversation's.
		if (machineIdentity(found) !== machineRef.current) throw new Error(RECONNECTING_ACTION_COPY);
		return found;
	}, [cfg, machine, offline]);
	// The newest `connection`: a resend waits on the current route, not the one
	// captured when the send started (which still holds the route it lost).
	const connectionRef = useRef(connection);
	connectionRef.current = connection;
	const withConnection = useCallback(
		async <T,>(action: (cfg: ServerConfig) => Promise<T>): Promise<T> => action(await connection()),
		[connection],
	);
	const [initialState] = useState(() => {
		const cached = cacheKey
			? cachedConversationState(conversationPageCache, cacheKey)
			: { pages: [] as ConversationPage[], loading: true };
		// Nothing in memory: the page saved on the phone is read from this first
		// render on, not from the effect after the page's first commit, which on
		// a launch that reopens a chat is the whole app's first render away.
		if (cacheKey && !cached.pages.length) startSavedRead(cacheKey);
		return cached;
	});
	const [pages, setPages] = useState<ConversationPage[]>(initialState.pages);
	// The newest pages: `pages`, or ahead of it by streaming text published to
	// `liveReplies` alone. Each read builds on these.
	const newestPages = useRef(pages);
	const shownPages = useRef(pages);
	if (shownPages.current !== pages) {
		shownPages.current = pages;
		newestPages.current = pages;
	}
	const [liveReplies] = useState(createLiveReplies);
	const [loading, setLoading] = useState(initialState.loading);
	// The page loaded from the phone, and whether no live read has answered since.
	const [savedShown, setSavedShown] = useState(false);
	const [shownReply, setShownReplyState] = useState<{ key: string; replyAt: string }>();
	const shownReplyAtRef = useRef<string | undefined>(undefined);
	const setShownReplyAt = useCallback((key: string, value: string | undefined) => {
		if (shownReplyAtRef.current === value) return;
		shownReplyAtRef.current = value;
		setShownReplyState(value ? { key, replyAt: value } : undefined);
	}, []);
	const savedPage = useRef<ConversationPage | undefined>(undefined);
	const liveArrived = useRef(false);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const [olderFailure, setOlderFailure] = useState<{ key: string; at: number; message: string } | undefined>(undefined);
	const [error, setError] = useState<string>();
	const [errorUnreachable, setErrorUnreachableState] = useState(false);
	// Read outside a render (the saved page landing after a failed first read):
	// kept in step with the state as it is set, not on the next render.
	const errorUnreachableRef = useRef(false);
	const setErrorUnreachable = useCallback((value: boolean) => {
		errorUnreachableRef.current = value;
		setErrorUnreachableState(value);
	}, []);
	const [unavailable, setUnavailable] = useState<{ code?: string; message: string }>();
	// The remembered catalog of the agent this chat last ran, never another's: a
	// chat that switched agents keeps the outgoing agent's catalog remembered.
	const [initialCatalog] = useState(() => rememberedTurnOptions(cacheKey, initialState.pages.length ? mergeConversationPages(initialState.pages)?.harness : undefined));
	const [models, setModels] = useState<ChatModel[]>(() => initialCatalog?.models ?? []);
	const [configOptions, setConfigOptions] = useState<ChatConfigOption[]>(() => initialCatalog?.configOptions ?? []);
	// The agent the models and options were read for: see `skills` below.
	const [catalogHarness, setCatalogHarness] = useState<string>();
	// With the agent that reported them: see `skills` below.
	const [reportedSkills, setReportedSkills] = useState<{ harness?: string; skills: ChatSkill[] }>({ skills: NO_SKILLS });
	const [pendingSends, setPendingSends] = useState<PendingSend[]>([]);
	// The conversation on screen. The chat screen stays mounted when it moves to
	// another conversation, so a send still running (waiting for the connection,
	// or in delivery) belongs to the one it started in: nothing it does may show
	// in, restore into or be retried from the next one.
	const pendingKeyRef = useRef(pendingKey);
	pendingKeyRef.current = pendingKey;
	const reviewerSend = useRef<AbortController | undefined>(undefined);
	// Counts moves between conversations: leaving one and coming back gives the
	// same key again, so a send that must not outlive its visit checks this too.
	const pendingVisit = useRef(0);
	const cacheKeyRef = useRef(cacheKey);
	cacheKeyRef.current = cacheKey;
	const setPendingSendsFor = useCallback((key: string, update: (old: PendingSend[]) => PendingSend[]) => {
		if (pendingKeyRef.current === key) setPendingSends(update);
	}, []);
	const [completedRetry, setCompletedRetry] = useState<MobileConversation["completedRetry"]>();
	const awaitingDraft = useRef<string | undefined>(undefined);
	const [discardedSend, setDiscardedSend] = useState<{ id: string; text: string }>();
	const [pendingActions, setPendingActions] = useState<ConversationAction[]>([]);
	const [actionError, setActionError] = useState<string>();
	const [actionErrors, setActionErrors] = useState<Partial<Record<ConversationAction, string>>>({});
	const [actionCodes, setActionCodes] = useState<Partial<Record<ConversationAction, string>>>({});
	const mounted = useRef(true);
	// Whether the catalog shown came from a load of this chat, not from memory.
	const turnOptionsLoaded = useRef(false);
	// Only the newest catalog load decides what shows: an older one that fails or
	// lands late must not undo it. `ifMissing` waits on the one in flight.
	const turnOptionsRequest = useRef(0);
	// The settings sync's read in flight: a sync asked for meanwhile runs once it lands.
	const turnOptionsSyncing = useRef<{ key: string; again: boolean } | undefined>(undefined);
	const turnOptionsInFlight = useRef<Promise<unknown> | undefined>(undefined);
	// Saves of this phone's own picks: how many are on their way, and how many
	// have started, so a read that crossed one is not shown over it.
	const settingsWrites = useRef({ open: 0, started: 0 });
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The read again after one the machine did not answer (see `refresh`).
	const quietRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const quietFailures = useRef(0);
	const quietRef = useRef(options?.quietUnanswered);
	quietRef.current = options?.quietUnanswered;
	const boardReplyAtRef = useRef(options?.boardReplyAt);
	boardReplyAtRef.current = options?.boardReplyAt;
	// The newest `refresh`, for reads scheduled outside it.
	const refreshRef = useRef<() => Promise<boolean>>(async () => false);
	const scheduleQuietRetry = useCallback(() => {
		if (quietRetryTimer.current) return;
		quietRetryTimer.current = setTimeout(() => {
			quietRetryTimer.current = null;
			void refreshRef.current();
		}, QUIET_READ_RETRY_MS);
	}, []);
	// When the last read started (monotonicNow); unset until the first, which is read at once.
	const lastRefreshAt = useRef<number | null>(null);
	// What showing a read costs (render, commit and layout), which paces the
	// reads after it (see refreshPacing). `shownFrom` is set when a read changed
	// the pages and is cleared once the change is on screen.
	const refreshCost = useRef(0);
	const shownFrom = useRef<number | null>(null);
	const refreshQueue = useRef(createRefreshQueue<boolean>()).current;
	// The page saved on the phone is on screen: no live read has replaced it yet.
	const savedShownNow = useRef(savedShown);
	savedShownNow.current = savedShown;
	// Pushed rows (see chatRows.ts) that arrived while a read ran, applied once it
	// lands: the read may have started before them and would put older rows back.
	const heldRows = useRef<Array<{ frame: ConversationRowsFrame; prior: ConversationRowsEnvelope | undefined }>>([]);
	const holdingRows = useRef(false);
	const applyRows = useRef<ConversationRowsListener>(() => {});

	const snapshot = useMemo(() => mergeConversationPages(pages), [pages]);
	// The agent the chat runs, for a retried switch's send (see deliver).
	const harnessRef = useRef(snapshot?.harness);
	harnessRef.current = snapshot?.harness;
	const itemsRef = useRef(snapshot?.items);
	itemsRef.current = snapshot?.items;
	// Read by the event subscription, which must not resubscribe as it changes.
	const controllerStateRef = useRef(snapshot?.controller.state);
	controllerStateRef.current = snapshot?.controller.state;
	const hasConversation = Boolean(snapshot);
	// A new agent's catalog starts empty: the outgoing agent's models and
	// options are never offered for it, even when its first load fails. Loads
	// started for the outgoing agent no longer count (desktop's
	// clearConversationProviderCatalogs).
	const harnessShown = useRef<{ cacheKey: string; harness: string } | undefined>(undefined);
	const snapshotHarness = snapshot?.harness;
	// Only the chat's current agent's: in the render that first names a new agent
	// the outgoing agent's list would otherwise still be here, and the screen
	// would remember it for the new agent (rememberedSkills).
	const skills = reportedSkills.harness === snapshotHarness ? reportedSkills.skills : NO_SKILLS;
	const catalogCurrent = catalogHarness === undefined || catalogHarness === snapshotHarness;
	useEffect(() => {
		if (!snapshotHarness) return;
		const previous = harnessShown.current;
		harnessShown.current = { cacheKey, harness: snapshotHarness };
		if (previous?.cacheKey !== cacheKey) {
			// The first snapshot names the agent: a remembered catalog shown before
			// it (no cached snapshot to check against) must be that agent's.
			if (!turnOptionsLoaded.current) {
				setCatalogHarness(snapshotHarness);
				if (!rememberedTurnOptions(cacheKey, snapshotHarness)) {
					setModels([]);
					setConfigOptions([]);
				}
			}
			return;
		}
		if (previous.harness === snapshotHarness) return;
		turnOptionsRequest.current++;
		turnOptionsLoaded.current = false;
		turnOptionsCache.delete(cacheKey);
		setCatalogHarness(snapshotHarness);
		setModels([]);
		setConfigOptions([]);
		// Its "/" list too, which the New task page reuses (rememberedSkills).
		skillsCache.delete(cacheKey);
		setReportedSkills({ skills: NO_SKILLS });
	}, [cacheKey, snapshotHarness]);

	// Puts `next` on screen in place of `old` (the newest pages): only the reply
	// whose streaming text grew, when that is all that changed, else the pages.
	// `rebase` makes them from the state when another update landed since.
	const showPages = useCallback((old: ConversationPage[], next: ConversationPage[], rebase: (state: ConversationPage[]) => ConversationPage[]) => {
		if (next === old) return;
		// Also on the phone, for after the app is closed (see savedConversations).
		conversationSaver.schedule(cacheKey, next[0]);
		newestPages.current = next;
		// Only a streaming reply's text grew: only that reply renders.
		const grown = old[0] && next[0] && next.length === old.length && next.every((page, index) => index === 0 || page === old[index])
			? streamingTextChanges(old[0], next[0])
			: null;
		if (grown) {
			liveReplies.publish(grown);
			// Only the reply renders, which is cheap: the reads speed back up.
			refreshCost.current = nextRefreshCost(refreshCost.current, 0);
		} else {
			// The screen renders the new pages: what that costs paces the next reads.
			shownFrom.current = monotonicNow();
			setPages((state) => state === old ? next : rebase(state));
		}
	}, [cacheKey, liveReplies]);

	const refresh = useCallback(async () => {
		if (!cfg) return false;
		// One read at a time, at most one more queued (see refreshQueue): every
		// answer is shown, where a newer request used to discard the older one's.
		// On a slow link that left the transcript still for the whole reply.
		const answered = await refreshQueue.run(async (isCurrent) => {
			holdingRows.current = true;
			const replyAtSent = boardReplyAtRef.current ?? undefined;
			try {
				const live = options?.reviewId
					? await getReviewerConversationPage(cfg, options.reviewId)
					: await getConversationPage(cfg, sessionId);
				if (!mounted.current || !isCurrent()) return false;
				const old = newestPages.current;
				const next = withLivePage(old, live);
				cacheConversationPages(conversationPageCache, cacheKey, old, next);
				// From the state itself: another update (older history) may have landed since.
				showPages(old, next, (state) => withLivePage(state, live));
				if (quietRetryTimer.current) clearTimeout(quietRetryTimer.current);
				quietRetryTimer.current = null;
				quietFailures.current = 0;
				liveArrived.current = true;
				savedPage.current = undefined;
				setSavedShown(false);
				savedShownNow.current = false;
				if (replyAtSent) setShownReplyAt(cacheKey, replyAtSent);
				setUnavailable(undefined);
				setError(undefined);
				setErrorUnreachable(false);
				return true;
			} catch (cause) {
				if (!mounted.current || !isCurrent()) return false;
				// A machine that did not answer is the connection's news, not the
				// conversation's: on a screen that shows the machine's status
				// (`quietUnanswered`), with the transcript on screen the read stays
				// quiet and the next one brings it up to date, as the desktop does for
				// a host that did not answer. A send waiting to go again says so in its
				// own bubble. A first load still reports it: the offline states need it.
				const unanswered = isUnreachableError(cause);
				const quiet = quietRef.current;
				// The saved page counts as shown from when it is read, before it renders.
				const shown = newestPages.current.length > 0 || savedPage.current !== undefined;
				if (quiet && unanswered && shown) {
					// No banner offers Retry, and no event may follow (the agent's last
					// reply), so the next read is not left to one: it comes by itself.
					scheduleQuietRetry();
					// The board has lost the machine too: its status line says so, and
					// reads made then are not this chat's problem, so the count restarts.
					if (!quiet.machineAnswering) {
						quietFailures.current = 0;
						// An error raised for unanswered reads the board could not explain
						// is the status line's to show now. One the machine answered stays.
						if (errorUnreachableRef.current) {
							setError(undefined);
							setErrorUnreachable(false);
						}
						return false;
					}
					// The board still hears the machine, so its status line stays hidden:
					// reads that keep failing are this chat's problem, and are said.
					quietFailures.current += 1;
					if (quietFailures.current < QUIET_READ_FAILURES_BEFORE_ERROR) return false;
				}
				const classified = classifyConversationError(cause, Boolean(options?.reviewId));
				setErrorUnreachable(unanswered && !classified.permanent);
				if (classified.permanent) setUnavailable({ code: classified.code, message: classified.message });
				else setError(classified.message);
				return !unanswered;
			} finally {
				if (mounted.current && isCurrent()) {
					setLoading(false);
					// Pushed rows that arrived while this read ran go on top of it; later ones apply at once.
					holdingRows.current = false;
					for (const { frame, prior } of heldRows.current.splice(0)) applyRows.current(frame, prior);
				}
			}
		});
		return answered ?? false;
	}, [cacheKey, cfg, options?.reviewId, refreshQueue, scheduleQuietRetry, sessionId, showPages]);
	refreshRef.current = refresh;

	// The board loses the machine after unanswered reads raised the error: its
	// status line says so from then, so the error goes at once, not at the next
	// read. With nothing shown it stays: the full-screen offline states need it.
	const machineAnswering = options?.quietUnanswered?.machineAnswering;
	useEffect(() => {
		if (machineAnswering !== false || !errorUnreachableRef.current) return;
		if (newestPages.current.length === 0 && savedPage.current === undefined) return;
		setError(undefined);
		setErrorUnreachable(false);
	}, [machineAnswering, setErrorUnreachable]);

	// A read that changed the pages is on screen once this runs: what it took
	// from the read's answer to here paces the reads after it.
	useEffect(() => {
		if (shownFrom.current === null) return;
		refreshCost.current = nextRefreshCost(refreshCost.current, monotonicNow() - shownFrom.current);
		shownFrom.current = null;
	}, [pages]);

	// The first change is read at once; changes after it at most every
	// REFRESH_INTERVAL_MS, or longer when showing a read costs a lot
	// (refreshGapFor). One timer covers every change made while it waits. The
	// gap is checked again when the timer fires: the last read's cost may have
	// been measured after the timer was set, and then the read waits longer.
	const scheduleRefresh = useCallback(() => {
		if (refreshTimer.current) return;
		const remaining = () => lastRefreshAt.current === null
			? 0
			: Math.max(0, lastRefreshAt.current + refreshGapFor(refreshCost.current) - monotonicNow());
		const fire = () => {
			const wait = remaining();
			if (wait > 0) {
				refreshTimer.current = setTimeout(fire, wait);
				return;
			}
			refreshTimer.current = null;
			lastRefreshAt.current = monotonicNow();
			void refresh();
		};
		refreshTimer.current = setTimeout(fire, remaining());
	}, [refresh]);
	// A reply the board reports after the last read was sent is read again, so it can show as read.
	const boardReplyAt = options?.boardReplyAt ?? undefined;
	const boardReplyAtSeen = useRef(boardReplyAt);
	useEffect(() => {
		if (boardReplyAtSeen.current === boardReplyAt) return;
		boardReplyAtSeen.current = boardReplyAt;
		if (boardReplyAt && boardReplyAt !== shownReplyAtRef.current) scheduleRefresh();
	}, [boardReplyAt, scheduleRefresh]);

	const loadOlder = useCallback(async () => {
		if (!cfg || !snapshot?.hasMoreBefore || loadingOlder) return;
		setLoadingOlder(true);
		const before = snapshot.oldestSequence;
		const key = cacheKey;
		const visit = pendingVisit.current;
		setOlderFailure(undefined);
		try {
			const older = options?.reviewId
				? await getReviewerConversationPage(cfg, options.reviewId, before)
				: await getConversationPage(cfg, sessionId, before);
			if (mounted.current) setPages((old) => olderPageFits(old, older, before) ? [...old, older] : old);
		} catch (cause) {
			if (mounted.current && cacheKeyRef.current === key && pendingVisit.current === visit) setOlderFailure({ key, at: before, message: conversationActionError(cause) });
		} finally {
			if (mounted.current) setLoadingOlder(false);
		}
	}, [cacheKey, cfg, options?.reviewId, sessionId, snapshot?.hasMoreBefore, snapshot?.oldestSequence, loadingOlder]);

	// What is remembered for this conversation shows as soon as it is known,
	// and only a different conversation replaces it. Losing the connection
	// does not: the transcript stays and the next refresh brings it up to date.
	useEffect(() => {
		const cached = cacheKey
			? cachedConversationState(conversationPageCache, cacheKey)
			: { pages: [] as ConversationPage[], loading: true };
		setPages(cached.pages);
		liveReplies.clear();
		setLoading(cached.loading);
		setUnavailable(undefined);
		setSavedShown(false);
		setShownReplyAt(cacheKey, undefined);
		// Another chat's saved page is not this one's.
		savedPage.current = undefined;
		liveArrived.current = false;
		// Nothing in memory (the app was closed since): the page saved on the phone
		// shows, read-only, until the first read answers, which replaces it.
		if (!cacheKey || cached.pages.length) return;
		let active = true;
		void savedRead(cacheKey).then((saved) => {
			if (!active || !saved || liveArrived.current) return;
			savedPage.current = saved;
			setPages((current) => current.length ? current : [saved]);
			setSavedShown(true);
			setLoading(false);
			// A first read the machine did not answer can fail before this lands:
			// with the transcript now on screen it is quiet, as any later one is,
			// and is read again by itself.
			if (quietRef.current && errorUnreachableRef.current) {
				setError(undefined);
				setErrorUnreachable(false);
				scheduleQuietRetry();
			}
		});
		return () => { active = false; };
	}, [cacheKey, liveReplies, scheduleQuietRetry]);

	// Asks the machine whenever a verified connection to it is (again) available.
	useEffect(() => {
		mounted.current = true;
		void refresh();
		return () => {
			mounted.current = false;
			refreshQueue.invalidate();
			if (refreshTimer.current) clearTimeout(refreshTimer.current);
			refreshTimer.current = null;
			// It reads the chat and connection it was set for: another chat, or a
			// new connection (which reads at once), does not take it over.
			if (quietRetryTimer.current) clearTimeout(quietRetryTimer.current);
			quietRetryTimer.current = null;
			quietFailures.current = 0;
		};
	}, [refresh, refreshQueue]);

	useEffect(() => {
		pendingVisit.current++;
		setPendingSends([]);
		awaitingDraft.current = undefined;
		setCompletedRetry(undefined);
		setDiscardedSend(undefined);
		// Another conversation's actions (busy, failed) are not this one's.
		setPendingActions([]);
		setActionError(undefined);
		setActionErrors({});
		setActionCodes({});
		if (!pendingKey) return;
		let active = true;
		void readPendingSends(pendingKey).then((saved) => {
			if (active && saved.length) setPendingSends((old) => saved.reduce((list, record) => upsertPending(list, restoredPendingSend(record, options?.reviewId)), old));
		}).catch((cause) => { if (active) { setError(conversationActionError(cause)); setErrorUnreachable(false); } });
		return () => { active = false; };
	}, [pendingKey, options?.reviewId]);

	const loadTurnOptions = useCallback(async (options?: { refresh?: boolean; ifMissing?: boolean }) => {
		if (!cfg || unavailable || !hasConversation) return { models, configOptions };
		if (options?.ifMissing) {
			await turnOptionsInFlight.current?.catch(() => {});
			if (turnOptionsLoaded.current) return rememberedTurnOptions(cacheKey, harnessRef.current) ?? { models, configOptions };
		}
		const request = ++turnOptionsRequest.current;
		// The agent this load is for: its answer is applied and remembered for it alone.
		const harness = harnessRef.current;
		if (options?.refresh) turnOptionsCache.delete(cacheKey);
		// An empty catalog is usually a provider that is not up yet: it is not
		// cached, so the next load asks again, and what it offered before stays.
		const loading = turnOptionsCache.load(cacheKey, async () => {
			return loadTurnOptionCatalog({
				loadModels: () => getConversationModels(cfg, sessionId),
				loadConfigOptions: () => getConversationConfigOptions(cfg, sessionId),
			});
		}, (loaded) => !isEmptyTurnOptionCatalog(loaded));
		turnOptionsInFlight.current = loading;
		let catalog: TurnOptions;
		try {
			catalog = await loading;
		} catch (cause) {
			if (request === turnOptionsRequest.current) turnOptionsLoaded.current = false;
			throw cause;
		} finally {
			if (turnOptionsInFlight.current === loading) turnOptionsInFlight.current = undefined;
		}
		const empty = isEmptyTurnOptionCatalog(catalog);
		// Only the same agent's: after an agent switch the outgoing agent's
		// models would be wrong, so an empty catalog then shows empty.
		const shown = empty ? rememberedTurnOptions(cacheKey, harness) ?? catalog : catalog;
		if (request !== turnOptionsRequest.current || harnessRef.current !== harness) return shown;
		turnOptionsLoaded.current = !empty;
		if (!empty) rememberTurnOptions(cacheKey, catalog, harness);
		if (mounted.current) {
			setCatalogHarness(harness);
			setModels(shown.models);
			setConfigOptions(shown.configOptions);
		}
		return shown;
	}, [cacheKey, cfg, configOptions, hasConversation, models, sessionId, unavailable]);

	const loadSkills = useCallback(async () => {
		if (!cfg || unavailable || !hasConversation) return skills;
		const harness = harnessRef.current;
		try {
			const next = await skillsCache.load(cacheKey, () => getConversationSkills(cfg, sessionId));
			// A list read for the agent the chat has since switched from is not this one's.
			if (harnessRef.current !== harness) {
				skillsCache.delete(cacheKey);
				return [];
			}
			if (mounted.current) setReportedSkills({ harness, skills: next });
			return next;
		} catch {
			return skills;
		}
	}, [cacheKey, cfg, hasConversation, sessionId, skills, unavailable]);

	// The newest syncTurnSettings, for the event stream's listener (defined below).
	const syncTurnSettingsRef = useRef<() => void>(() => {});
	// A pushed frame goes on the newest pages, or asks for a read where it cannot
	// be applied safely (see applyConversationRows).
	applyRows.current = (frame, prior) => {
		const old = newestPages.current;
		// The page saved on the phone is not one frames build on: the read that replaces it is.
		const applied = applyConversationRows(savedShownNow.current ? [] : old, frame, prior);
		const next = applied.pages;
		if (next) {
			cacheConversationPages(conversationPageCache, cacheKey, old, next);
			// A state behind only by streaming text (published to liveReplies) takes
			// the newest pages as they are; one that changed otherwise takes the frame again.
			showPages(old, next, (state) => state === shownPages.current ? next : applyConversationRows(state, frame, prior).pages ?? state);
			setError(undefined);
		}
		// With no read in flight and nothing to build on (a first read that failed), a read loads the chat.
		if (applied.reread || old.length === 0 || savedShownNow.current) scheduleRefresh();
	};

	useEffect(() => {
		const eventSessionId = options?.eventSessionId ?? sessionId;
		if (!cfg || unavailable || !eventSessionId) return;
		// A review chat reads its own page, which pushed rows do not describe.
		const onRows: ConversationRowsListener | undefined = options?.reviewId
			? undefined
			: (frame, prior) => {
				if (holdingRows.current) heldRows.current.push({ frame, prior });
				else applyRows.current(frame, prior);
			};
		const unsubscribe = subscribeConversationEvents(cfg, eventSessionId, (event) => {
			const payload = event.payload;
			// A chat whose rows the stream pushes learns every change from its frames.
			const pushed = Boolean(onRows && conversationRowsPushed(cfg, eventSessionId));
			// A daemon that announces a change to the chat's settings or the agent's
			// options (turnSettings) has them read again at once, not at the next
			// TURN_SETTINGS_POLL_MS; the transcript is read again either way.
			if (payload?.conversationId) {
				if (!pushed) scheduleRefresh();
			}
			// A starting chat learns it is up only from the session's own update
			// (sessionUpdateRefreshesChat). A reviewer's chat is not the session's.
			else if (
				!pushed &&
				!options?.reviewId &&
				event.type === "session_updated" &&
				payload?.reviewSurface !== true &&
				typeof payload?.interfaceTransitionId !== "string" &&
				typeof payload?.shellTerminalHandleId !== "string" &&
				sessionUpdateRefreshesChat(payload, controllerStateRef.current)
			) scheduleRefresh();
			if (payload?.turnSettings === true) syncTurnSettingsRef.current();
		}, onRows);
		return () => {
			unsubscribe();
			heldRows.current = [];
			holdingRows.current = false;
		};
	}, [cfg, options?.eventSessionId, options?.reviewId, sessionId, scheduleRefresh, refreshQueue, unavailable]);

	// Poll the conversation on paths where the event stream cannot deliver.
	// Over a Cloudflare quick tunnel the subscription above never fires — the
	// body is forwarded in ~128 KB chunks and a chat event is a few hundred
	// bytes — so without this the screen shows the agent working indefinitely
	// while the reply has already landed.
	useEffect(() => {
		const every = conversationPollIntervalFor(cfg);
		if (every === null || unavailable) return;
		const timer = setInterval(() => { if (isAppActive()) scheduleRefresh(); }, every);
		return () => clearInterval(timer);
	}, [cfg, unavailable, scheduleRefresh]);

	const runAction = useCallback(
		// `banner: false` keeps a failure out of the screen banner when the control
		// that acted already shows it in place (the inline message editor).
		async <T,>(kind: ConversationAction, action: () => Promise<T>, resetHistoricalPages = false, banner = true): Promise<T> => {
			// The conversation the action started in: an action that waited for the
			// connection can end after the screen moved to another one, whose busy
			// and error state it must not touch.
			const key = pendingKeyRef.current;
			const here = () => pendingKeyRef.current === key;
			setPendingActions((old) => old.includes(kind) ? old : [...old, kind]);
			setActionError(undefined);
			setActionErrors((old) => ({ ...old, [kind]: undefined }));
			setActionCodes((old) => ({ ...old, [kind]: undefined }));
			try {
				const result = await action();
				if (resetHistoricalPages && here()) setPages(discardHistoricalPages);
				await refresh();
				return result;
			} catch (cause) {
				const message = conversationActionError(cause);
				const code = conversationErrorCode(cause);
				if (here()) {
					if (banner) setActionError(message);
					setActionErrors((old) => ({ ...old, [kind]: message }));
					setActionCodes((old) => ({ ...old, [kind]: code }));
				}
				throw Object.assign(new Error(message), { code });
			} finally {
				if (here()) setPendingActions((old) => old.filter((candidate) => candidate !== kind));
			}
		},
		[refresh],
	);

	const deliver = useCallback(
		async (pending: PendingSend, via?: ServerConfig) => {
			let route = via ?? cfg;
			const signal = reviewerSend.current?.signal;
			if (!route) {
				// A Retry while the connection is re-established: the record is
				// already reserved, so it stays, waiting, and fails as before.
				setPendingSendsFor(pendingKey, (old) => upsertPending(old, { ...pending, state: "waiting", error: undefined }));
				try {
					route = await untilAborted(connection(pending.kind === "steer" ? "steer" : "send"), signal);
				} catch (cause) {
					const message = conversationActionError(cause);
					setPendingSendsFor(pendingKey, (old) => upsertPending(old, { ...pending, state: "failed", error: message }));
					throw new Error(message);
				}
			}
			setPendingSendsFor(pendingKey, (old) => upsertPending(old, { ...pending, state: "sending", error: undefined }));
			// An earlier try under this id may have arrived, whatever a later one is answered.
			let mayHaveArrived = pending.state === "failed" || Boolean(pending.restored || pending.replacesAttachment);
			const attempt = async (route: ServerConfig) => {
				let recovered = false;
				if (needsAttachmentRecovery(Boolean(pending.restored), pending.hasAttachments, Boolean(pending.attachments?.length || pending.resources?.length))) {
					if (options?.reviewId) throw new Error("Check review history first. If the reply is absent, discard it here, then reattach the files and send again.");
					try {
						await recoverSentConversationMessage(route, sessionId, pending.id);
						recovered = true;
					} catch (cause) {
						const code = conversationErrorCode(cause);
						// Never arrived: its text names the images already on the machine,
						// so it goes again whole, under the same id.
						const resend = !via && code === "CHAT_MESSAGE_NOT_RECEIVED" && pending.attachmentsStaged;
						if (!resend && (code === "CHAT_STEER_UNCERTAIN" || code === "CHAT_MESSAGE_NOT_RECEIVED")) {
							throw new Error("This attachment message was not found. Discard it here, then reattach the files and send again.");
						}
						if (!resend) throw cause;
					}
				}
				if (recovered) {
					// The machine has it: nothing to send.
				} else if (pending.kind === "steer") {
					await (pending.orSend ? steerOrSendConversation : steerConversation)(route, sessionId, pending.text, pending.id);
				} else {
					const message = {
						text: pending.text,
						clientMessageId: pending.id,
						attachments: pending.attachments,
						resources: pending.resources,
						excerpts: pending.excerpts,
						...(pending.botMentions ? { botMentions: pending.botMentions } : {}),
					};
					// A retry after the chat already took the new agent is an ordinary
					// send, as on desktop: the switch went through and only the send did not.
					const providerSwitch = !options?.reviewId && pending.providerSwitch?.targetHarness !== harnessRef.current
						? pending.providerSwitch
						: undefined;
					if (providerSwitch) await switchProviderAndSend(route, sessionId, providerSwitch, message);
					else if (options?.reviewId) await sendReviewerConversationMessage(route, options.reviewId, message, signal);
					else await sendConversationMessage(route, sessionId, message);
				}
			};
			try {
				// A send lost on the way (no answer at all: the phone moved networks or
				// lost signal) goes again by itself, under the same id, over the newest
				// route. The machine keeps one message per id, so one that did arrive is
				// not sent twice. Only an answer from the machine, or a connection that
				// stays gone past LOST_SEND_RESEND_WINDOW_MS, fails it. While the machine
				// is known down, a reconnect that finds no route is one more lost try,
				// not an answer: it used to end the send at the first one, seconds into
				// an outage the message had already been delivered in. Leaving the chat
				// ends it, even after coming back.
				const visit = pendingVisit.current;
				const here = () => mounted.current && pendingKeyRef.current === pendingKey && pendingVisit.current === visit;
				const firstTryAt = Date.now();
				let tries = 0;
				for (;;) {
					const startedAt = Date.now();
					let lost: unknown;
					try {
						await attempt(route);
						break;
					} catch (cause) {
						if (pending.replacesAttachment && conversationErrorCode(cause) === "CHAT_MESSAGE_IDEMPOTENCY_CONFLICT") {
							const status = await conversationMessageStatus(route, sessionId, pending.id).catch(() => "unknown");
							if (status === "received") break;
						}
						// A long upload that ran out its time is not silently redone.
						if (!isUnreachableError(cause) || Date.now() - startedAt > LOST_SEND_RESEND_MAX_ATTEMPT_MS || !here()) throw cause;
						lost = cause;
						mayHaveArrived = true;
					}
					// The next try, once there is a route for it.
					for (;;) {
						const delay = LOST_SEND_RESEND_DELAYS_MS[Math.min(tries++, LOST_SEND_RESEND_DELAYS_MS.length - 1)];
						if (Date.now() + delay - firstTryAt > LOST_SEND_RESEND_WINDOW_MS) throw lost;
						await untilAborted(new Promise((resolve) => setTimeout(resolve, delay)), signal);
						if (!here()) throw lost;
						try {
							route = cfgRef.current ?? await untilAborted(connectionRef.current(pending.kind === "steer" ? "steer" : "send"), signal);
						} catch (cause) {
							// Only "no route answered" waits on; an answer (another version,
							// another machine selected) ends the send.
							if (!(cause instanceof MachineUnreachableError)) throw cause;
							if (!here()) throw lost;
							continue;
						}
						// The wait for a route can outlast the chat, or the window: left
						// meanwhile, or found too late, it is not sent.
						if (!here() || Date.now() - firstTryAt > LOST_SEND_RESEND_WINDOW_MS) throw lost;
						break;
					}
				}
				setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== pending.id));
				await refresh();
			} catch (cause) {
				// Lost on the way, the machine itself is not in doubt: the phone moved
				// networks or lost signal mid-send.
				const message = isUnreachableError(cause) ? SEND_CONNECTION_LOST_COPY : conversationActionError(cause);
				if (pending.kind === "steer" && pendingKeyRef.current === pendingKey) setActionCodes((old) => ({ ...old, steer: conversationErrorCode(cause) }));
				if (pendingKey && mentionRefused(conversationErrorCode(cause))) {
					const status = mayHaveArrived ? await conversationMessageStatus(route, sessionId, pending.id).catch(() => "unknown") : "missing";
					if (status === "received") {
						setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== pending.id));
						await refresh().catch(() => {});
						return;
					}
					// Refused before anything was accepted: the composer takes the message back.
					// A record that cannot be cleared keeps the banner instead: it would block the next send.
					if (via && status === "missing" && await clearPendingSend(pendingKey, pending.id).then(() => true, () => false)) {
						setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== pending.id));
						throw new AoError("BOT_MENTION_REFUSED", message);
					}
				}
				setPendingSendsFor(pendingKey, (old) => upsertPending(old, { ...pending, state: "failed", error: message }));
				// The record stays for the banner's Retry, which resends it under the
				// same key: the composer leaves it to that (ChatComposer's `deliveryUncertain`).
				throw Object.assign(new Error(message), { deliveryUncertain: true });
			}
		},
		[cfg, connection, options?.reviewId, pendingKey, sessionId, refresh, setPendingSendsFor],
	);

	// The connection for a new send or steer, shown in the conversation as
	// waiting while the machine's check runs. Nothing is reserved until there
	// is somewhere to send it: a reserved record that never reached the machine
	// would block the next send with "Resolve the previous message". A wait that
	// fails takes a new send's entry away, and the composer puts the text back.
	// A resend of a failed message reuses its reserved id: that one goes back to
	// failed, keeping its Retry and Discard, since its record is still reserved.
	// `restore` does that (or takes a new send's entry away) for a send that
	// fails after the wait but before its delivery takes the entry over.
	const pendingSendsRef = useRef(pendingSends);
	pendingSendsRef.current = pendingSends;
	const resolvingSendId = useSyncExternalStore(subscribeToResolutions, () => resolvingFailedSends.get(pendingKey));
	const withFailedSendClaim = useCallback(async <T,>(action: () => Promise<T>, id?: string): Promise<T> => {
		if (resolvingFailedSends.has(pendingKey)) throw new AoError("CHAT_PENDING_SEND_IN_PROGRESS", "Wait for the previous message to finish sending.");
		const failed = pendingSendsRef.current.find((item) => item.state === "failed" && (!id || item.id === id));
		if (!failed) return action();
		markResolving(pendingKey, failed.id);
		try {
			return await action();
		} finally {
			markResolving(pendingKey);
		}
	}, [pendingKey]);

	type ConnectionWait = { id: string; kind: PendingSend["kind"]; visit: number; waitingWith?: string };
	const waitingForRoute = useRef<ConnectionWait | undefined>(undefined);
	const connectionForSend = useCallback(async (waiting: PendingSend): Promise<{ cfg: ServerConfig; restore: () => void; waitingWith?: string }> => {
		if (cfg) return { cfg, restore: () => {} };
		const key = pendingKey;
		const replaced = pendingSendsRef.current.find((item) => item.id === waiting.id && item.state !== "waiting");
		const restore = () => setPendingSendsFor(key, (old) => replaced
			? upsertPending(old, replaced)
			: old.filter((item) => !(item.id === waiting.id && item.state === "waiting")));
		setPendingSendsFor(key, (old) => upsertPending(old, waiting));
		const current: ConnectionWait = { id: waiting.id, kind: waiting.kind, visit: pendingVisit.current };
		const other = waitingForRoute.current;
		if (other?.visit === current.visit && other.kind !== current.kind && !other.waitingWith) {
			current.waitingWith = other.id;
			other.waitingWith = current.id;
		}
		waitingForRoute.current = current;
		let found: ServerConfig;
		try {
			found = await untilAborted(connection(waiting.kind === "steer" ? "steer" : "send"), reviewerSend.current?.signal);
		} catch (cause) {
			restore();
			throw cause;
		} finally {
			if (waitingForRoute.current === current) waitingForRoute.current = undefined;
		}
		// Moved to another conversation while this waited: it is not that one's
		// to send, and the composer it came from keeps its draft.
		if (pendingKeyRef.current !== key) throw new Error(CONVERSATION_CHANGED_COPY);
		// A new send's entry goes now; a resend's stays waiting until its delivery
		// takes it over, or `restore` puts it back.
		if (!replaced) restore();
		return { cfg: found, restore, waitingWith: current.waitingWith };
	}, [cfg, connection, pendingKey, setPendingSendsFor]);

	// A send prepares (hashes its files, settles a failed one, uploads them,
	// reserves its record) before it delivers anything: left meanwhile (closed,
	// or another chat, even to come back), it is not sent.
	const sameVisit = useCallback(() => {
		const key = pendingKeyRef.current;
		const visit = pendingVisit.current;
		return () => {
			if (!mounted.current || pendingKeyRef.current !== key || pendingVisit.current !== visit) throw new Error(CONVERSATION_CHANGED_COPY);
		};
	}, []);

	// Left after its record was reserved: the record stays, and the chat offers
	// it with Retry and Discard. A visit that came back may have read storage
	// before the record was written, so it is added here too.
	const keepReserved = useCallback((key: string, saved: PendingSendRecord) => {
		setPendingSendsFor(key, (old) => upsertPending(old, restoredPendingSend(saved, options?.reviewId)));
	}, [options?.reviewId, setPendingSendsFor]);

	const settleFailedSend = useCallback(async (route: ServerConfig, stillHere: () => void, candidate: Pick<PendingSendRecord, "kind" | "draftText" | "providerSwitch" | "botMentions" | "hasAttachments" | "attachmentsKey">): Promise<{ delivered?: string; replace?: string; retryId?: string }> => {
		stillHere();
		const failures = pendingSendsRef.current.filter((item) => item.state === "failed");
		if (failures.length > 1) throw new AoError("CHAT_PENDING_SENDS_UNRESOLVED", "Resolve the previous messages before sending another one.");
		const [failed] = failures;
		if (!failed || !pendingKey || options?.reviewId) return {};
		const conflict = pendingSendConflict(failed, candidate);
		if (!conflict && !failed.hasAttachments) return {};
		const status = await conversationMessageStatus(route, sessionId, failed.id);
		stillHere();
		if (status === "unknown") throw new Error(conflict ?? "Resolve the previous message before sending without its attachments.");
		const sameMessage = !conflict || receivedAsSameMessage(failed, candidate);
		if (status === "missing") return { replace: failed.id, retryId: sameMessage ? failed.id : undefined };
		if (sameMessage) {
			await refresh();
			stillHere();
			return { delivered: failed.id };
		}
		await clearPendingSend(pendingKey, failed.id);
		setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== failed.id));
		return {};
	}, [options?.reviewId, pendingKey, sessionId, setPendingSendsFor, refresh]);

	const reserveReplacement = useCallback(async (candidate: PendingSendRecord, replace: string | undefined, stillHere: () => void, waitingWith?: string) => {
		const saved = await reservePendingSend(pendingKey, candidate, replace ? { id: replace, stillHere } : undefined, waitingWith);
		if (replace) setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== replace));
		return saved;
	}, [pendingKey, setPendingSendsFor]);

	const sendUntracked = useCallback(
		async (text: string, attachments?: ChatImage[], resources?: ChatResource[], excerpts?: ChatExcerpt[], providerSwitch?: ProviderSwitchInput, requestedId?: string, typed?: string, botMentions?: BotMention[]) => {
			if (!pendingKey) throw new Error(NOT_PAIRED_ACTION_COPY);
			const id = requestedId ?? clientMessageId();
			const pastedIds = resources?.length && !options?.reviewId ? submittedPasteIds(`${machine}.${sessionId}`, resources) : undefined;
			const stillHere = sameVisit();
			// Before anything is reserved: a record written here that never reaches
			// `pendingSends` would block the next send with nothing to resolve.
			const { cfg, restore, waitingWith } = await connectionForSend({
				id, ...pendingDraft(text, typed, excerpts), text, excerpts, kind: "send", state: "waiting",
				hasAttachments: Boolean(attachments?.length || resources?.length),
			});
			let message = text;
			let nativeAttachments = attachments;
			let saved: PendingSendRecord;
			try {
				const attachmentsKey = await attachmentFingerprint(attachments, resources);
				const { delivered, replace, retryId } = await settleFailedSend(cfg, stillHere, {
					kind: "send", draftText: excerptDraftText(text, excerpts), hasAttachments: Boolean(attachments?.length || resources?.length),
					...(attachmentsKey ? { attachmentsKey } : {}),
					...(providerSwitch ? { providerSwitch } : {}),
					...(botMentions ? { botMentions } : {}),
				});
				if (delivered) {
					restore();
					return delivered;
				}
				stillHere();
				if (attachments?.length) {
					if (options?.reviewId && !sessionId.trim()) throw new Error("Attachments are unavailable until the worker session is linked.");
					if (excerpts?.length && !options?.reviewId) await requireConversationExcerptSupport(cfg, sessionId);
					const paths = await stageConversationAttachments(cfg, sessionId, attachments, options?.reviewId ? reviewerSend.current?.signal : undefined);
					message = withAttachmentReferences(message, paths);
					if (!snapshot?.capabilities?.includes("images")) nativeAttachments = undefined;
					stillHere();
				}
				saved = await reserveReplacement({
					...(retryId ? { id: retryId, replacesAttachment: true } : { id }),
					...(pastedIds?.length ? { pastedIds } : {}),
					...pendingDraft(text, typed, excerpts), text: message, excerpts, hasAttachments: Boolean(attachments?.length || resources?.length), kind: "send",
					...(attachments?.length && !resources?.length ? { attachmentsStaged: true } : {}),
					...(attachmentsKey ? { attachmentsKey } : {}),
					...(providerSwitch ? { providerSwitch } : {}),
					...(botMentions ? { botMentions } : {}),
				}, replace, stillHere, waitingWith);
			} catch (cause) {
				restore();
				throw cause;
			}
			rememberSubmittedAttachments(saved.id, attachments, resources);
			try {
				stillHere();
			} catch (cause) {
				restore();
				keepReserved(pendingKey, saved);
				throw cause;
			}
			await deliver({
				...saved, text: attachments?.length || resources?.length ? message : saved.text,
				state: "sending", attachments: nativeAttachments, resources,
				restored: saved.id !== id && !saved.replacesAttachment,
			}, cfg);
			return saved.id;
		},
		[connectionForSend, settleFailedSend, reserveReplacement, sameVisit, keepReserved, options?.reviewId, machine, sessionId, snapshot?.capabilities, deliver, pendingKey],
	);
	const cancellable = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
		const controller = new AbortController();
		const sends = reviewerSends.get(pendingKey) ?? new Set();
		reviewerSends.set(pendingKey, sends.add(controller));
		reviewerSend.current = controller;
		try {
			return await action();
		} finally {
			sends.delete(controller);
			if (reviewerSend.current === controller) reviewerSend.current = undefined;
		}
	}, [pendingKey]);
	const cancelReviewerSend = useCallback(() => reviewerSend.current?.abort(), []);
	// Each message from the chat composer counts once, delivered or not
	// (messagesSent.ts). A Retry and an edit count where they happen below. A
	// message to a reviewer is not one into a session, here or in Cloud.
	const send = useCallback(
		(...args: Parameters<typeof sendUntracked>) => withFailedSendClaim(() =>
			options?.reviewId ? cancellable(() => sendUntracked(...args)) : trackMessageSent("chat", () => sendUntracked(...args))),
		[cancellable, options?.reviewId, sendUntracked, withFailedSendClaim],
	);

	const retrySend = useCallback(
		(id: string) => withFailedSendClaim(async () => {
			const pending = pendingSendsRef.current.find((item) => item.id === id && item.state === "failed");
			if (pending) {
				if (awaitingDraft.current) throw new AoError("CHAT_DRAFT_SAVE_IN_PROGRESS", "Finish saving the previous draft first.");
				const key = pendingKey;
				const stillHere = sameVisit();
				let pastedIds = pending.pastedIds;
				if (!pastedIds && pending.restored && pending.attachmentsKey && !pending.attachmentsStaged && !options?.reviewId) {
					try {
						pastedIds = await legacyPasteIds(`${machine}.${sessionId}`, pending.attachmentsKey);
						stillHere();
						if (pastedIds?.length) await savePendingPasteIds(key, id, pending.attachmentsKey, pastedIds);
					} catch (cause) {
						stillHere();
						setPendingSendsFor(key, (old) => upsertPending(old, { ...pending, error: conversationActionError(cause) }));
						throw cause;
					}
					stillHere();
				}
				const retry = pastedIds?.length ? { ...pending, pastedIds } : pending;
				await (options?.reviewId ? cancellable(() => deliver(retry)) : trackMessageSent("chat", () => deliver(retry)));
				try {
					stillHere();
				} catch {
					// Only the composer can confirm it removed a persisted paste.
					if (key && pastedIds) {
						// A returning visit may already have loaded the record that deliver took off screen.
						const { attachments, resources, ...saved } = retry;
						keepReserved(key, saved);
					} else if (key) await clearPendingSend(key, id);
					return;
				}
				awaitingDraft.current = id;
				setCompletedRetry({ id, draftText: retriedDraft(pending), pastedIds, ...(pending.providerSwitch ? { switchUltracode: Boolean(pending.providerSwitch.ultracode) } : {}) });
			}
		}, id),
		[cancellable, deliver, keepReserved, machine, sessionId, options?.reviewId, pendingKey, sameVisit, setPendingSendsFor, withFailedSendClaim],
	);

	const discardSend = useCallback((id: string) => withFailedSendClaim(async () => {
		const discarded = pendingSendsRef.current.find((item) => item.id === id);
		reviewerSends.get(pendingKey)?.forEach((sending) => sending.abort());
		if (pendingKey) await clearPendingSend(pendingKey, id);
		setPendingSends((old) => old.filter((item) => item.id !== id));
		// Plain text only: one with files or quotes cannot come back whole.
		if (discarded && !discarded.hasAttachments && !discarded.excerpts?.length) setDiscardedSend({ id, text: retriedDraft(discarded) });
	}, id), [pendingKey, withFailedSendClaim]);
	const react = useCallback(async (emoji: string, excerpt: ChatExcerpt) => {
		await trackMessageSent("chat", () => withConnection((c) => sendConversationMessage(c, sessionId, { text: emoji, clientMessageId: clientMessageId(), excerpts: [excerpt] })));
		await refresh().catch(() => {});
	}, [refresh, sessionId, withConnection]);
	const acknowledgeSend = useCallback(async (id: string) => {
		if (pendingKey) await clearPendingSend(pendingKey, id);
		setPendingSendsFor(pendingKey, (old) => old.filter((item) => item.id !== id));
		if (awaitingDraft.current === id) awaitingDraft.current = undefined;
		setCompletedRetry((current) => current?.id === id ? undefined : current);
	}, [pendingKey, setPendingSendsFor]);
	const steerUntracked = useCallback(async (text: string, requestedId?: string, typed?: string, orSend?: boolean) => {
		if (!pendingKey) throw new Error(NOT_PAIRED_ACTION_COPY);
		const id = requestedId ?? clientMessageId();
		const stillHere = sameVisit();
		const { cfg, restore, waitingWith } = await connectionForSend({ id, ...pendingDraft(text, typed), text, hasAttachments: false, kind: "steer", ...(orSend ? { orSend } : {}), state: "waiting" });
		let saved: PendingSendRecord;
		try {
			const { delivered, replace } = await settleFailedSend(cfg, stillHere, { kind: "steer", draftText: text, hasAttachments: false });
			if (delivered) {
				restore();
				return delivered;
			}
			stillHere();
			saved = await reserveReplacement({ id, ...pendingDraft(text, typed), text, hasAttachments: false, kind: "steer", ...(orSend ? { orSend } : {}) }, replace, stillHere, waitingWith);
		} catch (cause) {
			restore();
			throw cause;
		}
		try {
			stillHere();
		} catch (cause) {
			restore();
			keepReserved(pendingKey, saved);
			throw cause;
		}
		await deliver({ ...saved, state: "sending", restored: saved.id !== id }, cfg);
		setActionCodes((old) => ({ ...old, steer: undefined }));
		return saved.id;
	}, [connectionForSend, settleFailedSend, reserveReplacement, sameVisit, keepReserved, pendingKey, deliver]);
	const steer = useCallback(
		(...args: Parameters<typeof steerUntracked>) => withFailedSendClaim(() => trackMessageSent("chat", () => steerUntracked(...args))),
		[steerUntracked, withFailedSendClaim],
	);
	const cancelQueuedTurn = useCallback(
		(turnId: string) => runAction("queue", () => withConnection((c) => cancelQueuedConversationTurn(c, sessionId, turnId))),
		[withConnection, runAction, sessionId],
	);
	const promoteQueuedTurn = useCallback(
		(turnId: string) => runAction("queue", () => withConnection((c) => promoteQueuedConversationTurn(c, sessionId, turnId))),
		[withConnection, runAction, sessionId],
	);
	const interrupt = useCallback(
		() => runAction("interrupt", () => withConnection((c) => options?.reviewId
			? interruptReviewerConversation(c, options.reviewId)
			: interruptConversation(c, sessionId))),
		[withConnection, options?.reviewId, runAction, sessionId],
	);
	const resolveApprovalAction = useCallback(
		(requestId: string, decisionId: string) =>
			runAction("approval", () => ignoreStaleApproval(() => withConnection((c) => options?.reviewId
				? resolveReviewerApproval(c, options.reviewId, requestId, decisionId)
				: resolveApproval(c, sessionId, requestId, decisionId)))),
		[withConnection, options?.reviewId, runAction, sessionId],
	);
	const resolveInputAction = useCallback(
		(requestId: string, action: "accept" | "decline" | "cancel", given?: Record<string, unknown>) => {
			const offered = offeredPullRequests(itemsRef.current, requestId);
			const content = given && offered ? { ...given, offered } : given;
			return runAction("input", () => withConnection((c) => options?.reviewId
				? resolveReviewerInput(c, options.reviewId, requestId, action, content)
				: resolveInput(c, sessionId, requestId, action, content)));
		},
		[withConnection, options?.reviewId, runAction, sessionId],
	);
	const compact = useCallback(
		() => runAction("compact", () => withConnection((c) => compactConversation(c, sessionId))),
		[withConnection, runAction, sessionId],
	);
	const rollback = useCallback(
		(turnId: string) => runAction("rollback", () => withConnection((c) => rollbackConversation(c, sessionId, turnId)), true),
		[withConnection, runAction, sessionId],
	);
	// The usage-limit notice shows these failures in place, not in the banner.
	const retryTurn = useCallback(
		(turnId: string) => runAction("retry", () => withConnection((c) => retryConversationTurn(c, sessionId, turnId)), false, false),
		[withConnection, runAction, sessionId],
	);
	// One id per stopped turn for as long as the chat offers to continue it, so no second tap continues it twice.
	const continueIntent = useRef<{ key: string; id: string }>(undefined);
	const continuable = snapshot ? `${sessionId}:${snapshot.continueTurnId ?? ""}` : undefined;
	useEffect(() => {
		if (continuable && continueIntent.current?.key !== continuable) continueIntent.current = undefined;
	}, [continuable]);
	const continueTurn = useCallback(async (turnId: string) => {
		const key = `${sessionId}:${turnId}`;
		if (continueIntent.current?.key !== key) continueIntent.current = { key, id: clientMessageId() };
		const { id } = continueIntent.current;
		const stillHere = sameVisit();
		await runAction("continue", () => withConnection((c) => {
			stillHere();
			return sendConversationMessage(c, sessionId, { text: CONTINUE_STOPPED_TURN_PROMPT, clientMessageId: id, continuation: true });
		}), false, false);
	}, [withConnection, runAction, sameVisit, sessionId]);
	const setTurnAutoResume = useCallback(
		(turnId: string, enabled: boolean) =>
			runAction("autoResume", () => withConnection((c) => setConversationTurnAutoResume(c, sessionId, turnId, enabled)), false, false),
		[withConnection, runAction, sessionId],
	);
	const editMessage = useCallback(
		// Counted around the edit request itself (messagesSent.ts).
		(turnId: string, text: string, clientMessageId: string) =>
			runAction("edit", () => trackMessageSent("chat", () => withConnection((c) => editConversationMessage(c, sessionId, turnId, text, clientMessageId))), true, false),
		[withConnection, runAction, sessionId],
	);
	const chooseSettings = useCallback(
		(settings: TurnSettings) => runAction("settings", () => whileSaving(settingsWrites.current, () => withConnection((c) => setConversationSettings(c, sessionId, settings)))),
		[withConnection, runAction, sessionId],
	);
	const setConfigOption = useCallback(
		(optionId: string, value: { value: string } | { enabled: boolean }) =>
			runAction("config", async () => {
				const harness = harnessRef.current;
				const options = await whileSaving(settingsWrites.current, () => withConnection((c) => setConversationConfigOption(c, sessionId, optionId, value)));
				// An agent switch during the request leaves these options the previous
				// agent's: neither shown nor remembered for the new one.
				if (harnessRef.current !== harness) return options;
				// The provider's own post-change catalog, kept for its conversation.
				turnOptionsCache.set(cacheKey, { models, configOptions: options });
				rememberTurnOptions(cacheKey, { models, configOptions: options }, harness);
				// The screen moved to another conversation (it stays mounted across
				// them): these options are not that one's to show.
				if (cacheKeyRef.current !== cacheKey) return options;
				// A load still in flight is older.
				turnOptionsRequest.current++;
				setCatalogHarness(harness);
				setConfigOptions(options);
				if (options.length) turnOptionsLoaded.current = true;
				return options;
			}),
		[cacheKey, withConnection, models, runAction, sessionId],
	);
	const reloadMcp = useCallback(
		async () => {
			await runAction("mcp", () => withConnection((c) => reloadMcpServers(c, sessionId)));
			skillsCache.delete(cacheKey);
			setReportedSkills({ skills: NO_SKILLS });
		},
		[cacheKey, withConnection, runAction, sessionId],
	);
	const rename = useCallback(
		(title: string) => runAction("rename", () => withConnection((c) => setConversationTitle(c, sessionId, title))),
		[withConnection, runAction, sessionId],
	);

	const syncTurnSettings = useCallback(() => {
		const writes = settingsWrites.current;
		if (!cfg || unavailable || !hasConversation || writes.open) return;
		scheduleRefresh();
		// The agent's options: only once this chat has a catalog of its own (the
		// screen's load owns the first one), and only for the agent it was read for.
		if (!turnOptionsLoaded.current) return;
		if (turnOptionsSyncing.current?.key === cacheKey) {
			turnOptionsSyncing.current.again = true;
			return;
		}
		const syncing = { key: cacheKey, again: false };
		turnOptionsSyncing.current = syncing;
		const started = writes.started;
		const request = turnOptionsRequest.current;
		const harness = harnessRef.current;
		void getConversationConfigOptions(cfg, sessionId).then((options) => {
			if (!mounted.current || !options.length) return;
			if (writes.open || writes.started !== started || request !== turnOptionsRequest.current) return;
			if (harnessRef.current !== harness || cacheKeyRef.current !== cacheKey) return;
			setCatalogHarness(harness);
			setConfigOptions((old) => sameJson(old, options) ? old : options);
			turnOptionsCache.set(cacheKey, { models, configOptions: options });
			rememberTurnOptions(cacheKey, { models, configOptions: options }, harness);
		}, () => {}).finally(() => {
			if (turnOptionsSyncing.current === syncing) turnOptionsSyncing.current = undefined;
			if (syncing.again && mounted.current) syncTurnSettingsRef.current();
		});
	}, [cacheKey, cfg, hasConversation, models, scheduleRefresh, sessionId, unavailable]);
	syncTurnSettingsRef.current = syncTurnSettings;

	return {
		snapshot,
		liveReplies,
		saved: savedShown && pages[0] !== undefined && pages[0] === savedPage.current,
		shownReplyAt: shownReply?.key === cacheKey ? shownReply.replyAt : undefined,
		loading,
		loadingOlder,
		olderError: olderFailure?.key === cacheKey && olderFailure.at === snapshot?.oldestSequence ? olderFailure.message : undefined,
		error,
		errorUnreachable,
		unavailable,
		models: catalogCurrent ? models : NO_MODELS,
		configOptions: catalogCurrent ? configOptions : NO_CONFIG_OPTIONS,
		skills,
		pendingSends,
		resolvingSendId,
		completedRetry,
		discardedSend,
		pendingActions,
		actionError,
		actionErrors,
		actionCodes,
		refresh,
		loadOlder,
		loadTurnOptions,
		loadSkills,
		syncTurnSettings,
		send,
		retrySend,
		discardSend,
		cancelReviewerSend,
		acknowledgeSend,
		react,
		steer,
		promoteQueuedTurn,
		cancelQueuedTurn,
		interrupt,
		resolveApproval: resolveApprovalAction,
		resolveInput: resolveInputAction,
		compact,
		rollback,
		retryTurn,
		continueTurn,
		setTurnAutoResume,
		editMessage,
		chooseSettings,
		setConfigOption,
		reloadMcp,
		rename,
	};
}

export function clientMessageId(): string {
	return `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** A reserved send that did not go out in this visit, offered with Retry and Discard. */
function restoredPendingSend(saved: PendingSendRecord, reviewId?: string): PendingSend {
	return {
		...saved, state: "failed", restored: true,
		error: reviewId && saved.hasAttachments
			? "Check the history. If the reply is missing, discard it here and attach the files again."
			: saved.hasAttachments
				? "Retry resends the original files only if needed."
				: "Retry uses the original message to avoid duplicates.",
	};
}

function upsertPending(items: PendingSend[], next: PendingSend): PendingSend[] {
	const index = items.findIndex((item) => item.id === next.id);
	if (index < 0) return [...items, next];
	return items.map((item, at) => (at === index ? next : item));
}

function classifyConversationError(error: unknown, reviewer = false): { permanent: boolean; code?: string; message: string } {
	const code = typeof error === "object" && error !== null && "code" in error ? String(error.code ?? "") : undefined;
	return {
		permanent: conversationErrorIsPermanent(code, reviewer),
		code,
		message: conversationActionError(error),
	};
}

function conversationPageCacheKey(machine: string, scope: string): string {
	return `${machine}/${scope}`;
}

/** Runs a save of the chat's settings, counted while it is on its way (see `syncTurnSettings`). */
async function whileSaving<T>(writes: { open: number; started: number }, save: () => Promise<T>): Promise<T> {
	writes.open++;
	writes.started++;
	try {
		return await save();
	} finally {
		writes.open--;
	}
}
