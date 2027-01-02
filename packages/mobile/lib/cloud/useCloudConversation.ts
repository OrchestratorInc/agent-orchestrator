import { checkModelSelection, ModelSelectionError } from "../modelSelection";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { randomUUID } from "expo-crypto";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import { CLOUD_SETTINGS_WAIT_MS, cloudSettingsReady, lastSentApproval, pickCloudApproval, savedCloudApproval, settleCloudApproval, storedUnsavedApproval, unreadCloudApproval, type CloudApprovalPick } from "../../../shared/chat/cloud-approval";
import { AoError } from "../../../shared/telemetry/ao-error";
import { shouldPoll } from "../appStatePoll";
import { CONTINUE_STOPPED_TURN_PROMPT } from "../chat/turnRetry";
import type { BotMention } from "../chat/botMentions";
import type { ChatExcerpt, ConversationSnapshot, InputResponse } from "../chat/types";
import { keepUnchanged, sameJson, useKeepUnchanged } from "../keepUnchanged";
import { isCloudAgent } from "./agents";
import { useShownCloudChat } from "./chatBranches";
import type { CloudClient } from "./client";
import { CLOUD_CHAT_READ_BACK_PAGES, CLOUD_CHAT_READ_BACK_WAIT_MS, cloudChatKey, prependOlderCloudEvents, readCloudChatEvents, readOlderCloudChatEvents, retainCloudChat, retainedCloudChat, streamedCloudChatEvents, type CloudChatHistory } from "./chatHistory";
import { appendCloudEvents, cloudConversationProjector, cloudConversationSnapshot, cloudSessionModel, mergeCloudEvents, runningCloudTurnId, showsConversation } from "./conversation";
import { followCloudSessionEvents } from "./eventStream";
import { CloudError, cloudErrorMessage, isPlanRefusal, planRefusalMessage, planResetCopy } from "./errors";
import { FREE_HOUR_USED_CODE } from "./plan";
import { userFacingError } from "../connectionError";
import { agentModelCatalog, cachedAgentCatalog, cachedSessionCatalog, catalogAccount, invalidateAgentCatalog, isReleaseCatalog, namedCloudModels, chatCatalogModels, readSessionCatalog, rememberSessionCatalog, sessionCatalogKey } from "./modelCatalog";
import { cloudMessageReference } from "./messageReference";
import { legacySettingsKey, settingsKey } from "./turnSettings";
import { cloudLifecycleStage, cloudWakeOnOpen } from "./lifecycle";
import { ALREADY_DELIVERED, DELETE_UNCONFIRMED, nextQueuedSteerDeadline, QUEUED_STEER_STALE_MS, queuedDeleteOutcome, queuedDeleteRefusal, queuedSteerOutcome, queuedSteerRefusal, STEER_UNCONFIRMED } from "./queuedMessages";
import { checkoutOnOpen, recoverCloudStartup } from "./recovery";
import { cloudTurnSettings, withSessionEffort } from "./turnEffort";
import type { CloudApprovalMode, CloudChatModel, CloudChatModels, CloudClientEvent, CloudSession, CloudSessionChatSettings, CloudSessionLive } from "./types";

// Chat events arrive over the session's event stream as they are committed.
// The poll is the safety net, as on the desktop: every second while the
// stream is down or still opening (a carrier proxy can cut or hold one), and
// every ten seconds while it is up.
const EVENT_POLL_MS = 1_000;
const QUEUED_OUTCOME_POLL_MS = 750;
const EVENT_SAFETY_POLL_MS = 10_000;
const SESSION_POLL_MS = 5_000;
/** While its agent is on its way, the row is read this often, as the desktop's startup screen does. */
const SESSION_STARTING_POLL_MS = 2_000;
/** Events that say a worker (or its agent) just came up: the row is read at once, not at the next poll. */
const WORKER_UP_EVENTS: ReadonlySet<string> = new Set(["worker.connected", "worker.ready", "agent.ready"]);
const PRESENCE_MS = 60_000;
/** A queued message's request or wait the chat's closing ended: no failure to report. */
const chatClosed = () => Object.assign(new AoError("CLOUD_CHAT_CLOSED", "The chat closed"), { name: "AbortError" });
/** Waits `ms`, or less once `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done);
	});
}
/** How soon an owner's settings the server refused to take are offered again. */
export const SETTINGS_SHARE_RETRY_MS = 5_000;

/** Agents whose worker lists chat models. */
function listsModels(harness: string | undefined): harness is "claude-code" | "codex" | "agy" {
	return harness === "claude-code" || harness === "codex" || harness === "agy";
}

export type CloudTurnSettings = { model?: string; reasoningEffort?: string; fastMode?: boolean; approvalMode?: CloudApprovalMode; plan?: boolean };

/**
 * A shared session's owner-set settings, as the composer's turn settings (the
 * desktop's fromSessionChatSettings). A session's effort may be "default",
 * which a message can't carry: it reads as no pick, so the composer shows the
 * model's default level and the turn sends that.
 */
export function fromSessionChatSettings(shared: CloudSessionChatSettings | undefined): CloudTurnSettings {
	const effort = shared?.reasoningEffort?.trim();
	return {
		...(shared?.model ? { model: shared.model } : {}),
		...(effort && effort.toLowerCase() !== "default" ? { reasoningEffort: effort } : {}),
		...(shared?.fastMode ? { fastMode: true } : {}),
		...(shared?.approvalMode ? { approvalMode: shared.approvalMode } : {}),
		...(shared?.mode === "read-only" ? { plan: true } : {}),
	};
}

/** The composer's turn settings, as the session's owner-set settings. */
export function toSessionChatSettings(settings: CloudTurnSettings): CloudSessionChatSettings {
	return {
		...(settings.model ? { model: settings.model } : {}),
		...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
		...(settings.fastMode ? { fastMode: true } : {}),
		...(settings.approvalMode ? { approvalMode: settings.approvalMode } : {}),
		...(settings.plan ? { mode: "read-only" as const } : {}),
	};
}

function confirmedChatSettings(before: CloudSessionLive, current: CloudSessionLive, saved: CloudSessionChatSettings): CloudSessionChatSettings | undefined {
	if (before === current) return saved;
	if (!saved.model || before.you !== current.you) return undefined;
	const { approvalMode: _previous, ...prior } = before.chatSettings;
	const { approvalMode, ...now } = current.chatSettings;
	return sameJson(prior, now) ? { ...saved, approvalMode } : undefined;
}

/** What a send or steer presents in a session someone else has open: the composer lease's grant. */
export type CloudSendOptions = {
	composerEpoch?: number;
	/** The message it answers or reacts to. */
	excerpt?: ChatExcerpt;
	/**
	 * Sent with an agent switch: the new agent answers it, starting on the model
	 * and effort the switch named, so the old agent's picks (model, effort, Plan
	 * mode, approvals) don't go with it, as on the desktop.
	 */
	afterSwitch?: boolean;
	/** The other Cloud orchestrators the text names. */
	mentions?: readonly BotMention[];
	/** Carries on with the turn the person stopped, under the one key its Continue sends with. */
	continuation?: { idempotencyKey: string };
};

/**
 * Waking a paused sandbox, kept apart from load errors: a plan refusing the
 * wake is not a connection problem, and the person needs to know when the
 * limit lifts rather than watch a spinner.
 */
export type CloudWake =
	| { phase: "idle" }
	| { phase: "waking" }
	/** `code`: the refusal's, such as FREE_CLOUD_USED once the free hour is used. */
	| { phase: "refused"; message: string; reset?: string; code?: string }
	| { phase: "failed"; message: string };

/** The settings this phone keeps; `unsavedApproval` marks a permission mode Cloud does not hold yet. */
type KeptSettings = CloudTurnSettings & { unsavedApproval?: CloudApprovalPick["unsaved"] };

const approvalPick = (kept: KeptSettings): CloudApprovalPick => ({ mode: kept.approvalMode, unsaved: kept.unsavedApproval });
function withApproval(kept: KeptSettings, { mode, unsaved }: CloudApprovalPick): KeptSettings {
	if (mode === kept.approvalMode && unsaved === kept.unsavedApproval) return kept;
	const { approvalMode: _mode, unsavedApproval: _unsaved, ...rest } = kept;
	return { ...rest, ...(mode ? { approvalMode: mode } : {}), ...(unsaved ? { unsavedApproval: unsaved } : {}) };
}

function parseSettings(raw: string | null): KeptSettings {
	const parsed = raw ? JSON.parse(raw) as KeptSettings : {};
	if (typeof parsed !== "object" || !parsed) return {};
	const { unsavedApproval: stored, ...rest } = parsed;
	const unsavedApproval = storedUnsavedApproval(stored);
	return { ...rest, ...(unsavedApproval ? { unsavedApproval } : {}) };
}

/** Choices written to each agent's key this app run, so moving an older choice never replaces a newer one. */
const settingsWrites = new Map<string, number>();
function writeSettings(key: string, settings: KeptSettings): Promise<void> {
	settingsWrites.set(key, (settingsWrites.get(key) ?? 0) + 1);
	return AsyncStorage.setItem(key, JSON.stringify(settings));
}

/**
 * Each session's reads, one after another: a read for the agent a session left
 * still runs after a switch, and two moving the older choice at once could both
 * find it unclaimed and copy it to both agents.
 */
const settingsReads = new Map<string, Promise<unknown>>();
type SettingsWriter = { account: number; scope: string };
type SaveSettings = (settings: CloudSessionChatSettings) => Promise<CloudSessionChatSettings>;
const settingsShares = new Map<string, Promise<void>>();

function readSettings(orgId: string, sessionId: string, harness: string): Promise<KeptSettings> {
	const legacyKey = legacySettingsKey(orgId, sessionId);
	// A choice made once this read was asked for is newer than the older one it may move.
	const writesAtRead = settingsWrites.get(settingsKey(orgId, sessionId, harness)) ?? 0;
	const run = () => readSettingsNow(orgId, sessionId, harness, writesAtRead);
	const read = (settingsReads.get(legacyKey) ?? Promise.resolve()).then(run, run);
	settingsReads.set(legacyKey, read);
	void read.finally(() => { if (settingsReads.get(legacyKey) === read) settingsReads.delete(legacyKey); });
	return read;
}

async function readSettingsNow(orgId: string, sessionId: string, harness: string, writesAtRead: number): Promise<KeptSettings> {
	const key = settingsKey(orgId, sessionId, harness);
	const legacyKey = legacySettingsKey(orgId, sessionId);
	// The agent the older choice went to, recorded before it moves: a move cut
	// short (its removal failed) never hands the same choice to another agent.
	const claimKey = `${legacyKey}.claimedBy`;
	// Finishes a move cut short after its copy landed. One whose copy failed
	// keeps the older choice for the agent that claimed it to move again.
	const dropLegacyOnceCopied = async (claimant: string, check = claimant !== harness) => {
		if (!check || await AsyncStorage.getItem(settingsKey(orgId, sessionId, claimant)) !== null) await AsyncStorage.removeItem(legacyKey);
	};
	try {
		const own = await AsyncStorage.getItem(key);
		if (own !== null) {
			void (async () => {
				if (await AsyncStorage.getItem(legacyKey) !== null) await dropLegacyOnceCopied(await AsyncStorage.getItem(claimKey) ?? harness);
			})().catch(() => {});
			return parseSettings(own);
		}
		const legacy = await AsyncStorage.getItem(legacyKey);
		if (legacy === null) return {};
		const claimedBy = await AsyncStorage.getItem(claimKey);
		if (claimedBy !== null && claimedBy !== harness) {
			await dropLegacyOnceCopied(claimedBy);
			return {};
		}
		// A choice saved before choices were the agent's goes to the agent the session runs now, once,
		// unless the person chose while it was read: AsyncStorage keeps writes in order, so a choice
		// made after this check still lands last.
		await AsyncStorage.setItem(claimKey, harness);
		if ((settingsWrites.get(key) ?? 0) === writesAtRead) await AsyncStorage.setItem(key, legacy);
		// A newer choice whose save failed leaves the older one in place, for the next read to move.
		await dropLegacyOnceCopied(harness, true);
		return parseSettings(legacy);
	} catch {
		return {};
	}
}

/** The turn that asked had ended by the time the answer came. */
const LATE_ANSWER_CODES = new Set(["TURN_FINISHED", "turn_finished", "STALE_TURN"]);

export type CloudConversation = {
	session: CloudSession | null;
	sessionReads: { started: number; applied: number };
	snapshot: ConversationSnapshot | null;
	loading: boolean;
	error: string | null;
	wake: CloudWake;
	/** Ask to wake the sandbox again (after a limit lifted, or a failed wake). */
	retryWake(): void;
	models: CloudChatModel[];
	modelsLoading: boolean;
	settings: CloudTurnSettings;
	/** The session's owner set its model and settings, and the reader isn't its owner: they show read-only. */
	settingsLocked: boolean;
	resumeModel?: string;
	useSessionSettings?: boolean;
	/** Why the owner's choice didn't reach the session yet; it is offered again until it does. */
	settingsShareError?: string;
	/**
	 * The session's live state while its stream is open: who has it open, its
	 * composer lease, its owner's settings. Undefined until the first frame and
	 * again after the stream drops, as on the desktop.
	 */
	live: CloudSessionLive | undefined;
	/** Plan mode is offered by this worker (Claude Code). */
	planAvailable: boolean;
	sending: boolean;
	stopping: boolean;
	/**
	 * Appends a message. While a turn runs it waits behind it: the control plane
	 * keeps the session's messages in order, as the composer's "Send after this" says.
	 */
	send(text: string, attachmentIds?: readonly string[], options?: CloudSendOptions): Promise<void>;
	/** Adds the text to the running turn; with no turn running it is sent as a message. */
	steer(text: string, options?: CloudSendOptions): Promise<void>;
	stop(): Promise<void>;
	/** Steers a queued message into the running turn; settles once the agent takes it, and throws why it didn't. */
	promoteQueuedTurn(turnId: string, options?: CloudSendOptions): Promise<void>;
	/** Takes a queued message back before the agent starts on it. */
	cancelQueuedTurn(turnId: string): Promise<void>;
	/** Sends a failed turn's message again. */
	retryTurn(turnId: string, options?: CloudSendOptions): Promise<void>;
	/** Asks the agent to carry on with the turn the person stopped. */
	continueTurn(turnId: string, options?: CloudSendOptions): Promise<void>;
	decide(requestId: string, decisionId: string): Promise<void>;
	resolveInput(requestId: string, action: InputResponse["action"], content?: Record<string, unknown>): Promise<void>;
	chooseSettings(settings: CloudTurnSettings): Promise<void>;
	checkSelection(model?: string, effort?: string): void;
	shareModelForResume(): Promise<void>;
	refresh(): Promise<void>;
	retryStartup(): Promise<void>;
	/** An older page of the history is being read. */
	loadingOlder: boolean;
	/** No older page is on its way: until then a wake can lack the prompt that marks it. */
	historySettled: boolean;
	olderError?: string;
	/** Reads the page before the oldest loaded event (the chat opens on its newest page). */
	loadOlder(): Promise<void>;
};

/**
 * One cloud session's conversation, live while its screen is open: the session
 * row every few seconds, chat events as the session's stream delivers them
 * (with a poll behind it), a presence heartbeat so the sandbox does not
 * idle-pause under a reader, and a wake on open.
 *
 * Its history reads newest first (chatHistory.ts): the newest page, then the
 * half hour before it, and older pages on request. A chat reopened within the
 * hour shows what it held at once and reads only what is newer.
 */
export function useCloudConversation(input: {
	client: CloudClient; orgId: string | undefined; sessionId: string; initial?: CloudSession; active: boolean;
	/** The reader's control-plane user id (GET /me), until the live stream says it. */
	viewerUserId?: string;
	managesOrg?: boolean;
	/** The organization has a plan: a wake the used free hour refused is asked again. */
	entitled?: boolean;
}): CloudConversation {
	const { client, orgId, sessionId, initial, active, entitled = false } = input;
	const [session, setSession] = useState<CloudSession | null>(initial ?? null);
	const chatKey = orgId ? cloudChatKey(client.baseUrl, orgId, sessionId) : undefined;
	const [events, setEvents] = useState<CloudClientEvent[]>(() => (chatKey && retainedCloudChat(chatKey)?.events) || []);
	const [history, setHistory] = useState<CloudChatHistory | undefined>(() => chatKey ? retainedCloudChat(chatKey)?.history : undefined);
	// Whether the history was read, or could not be, since this chat was opened: a held list may lack its newest messages.
	const [historyRead, setHistoryRead] = useState(false);
	const [eventsLoaded, setEventsLoaded] = useState(() => Boolean(chatKey && retainedCloudChat(chatKey)));
	const [loadingOlder, setLoadingOlder] = useState(false);
	const [olderFailure, setOlderFailure] = useState<{ chatKey?: string; message: string } | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);
	const harness = session?.harness;
	const terminated = Boolean(session?.isTerminated);
	const catalogKey = orgId && session && listsModels(harness) ? sessionCatalogKey(orgId, sessionId, session.workerEpoch, harness) : undefined;
	const accountGeneration = catalogAccount();
	const binding = useMemo(() => ({ accountGeneration, orgId, sessionId, harness, epoch: session?.workerEpoch }),
		[accountGeneration, orgId, sessionId, harness, session?.workerEpoch]);
	const [workerAnswer, setWorkerAnswer] = useState<{ binding: typeof binding; catalog: CloudChatModels }>();
	const [agentAnswer, setAgentAnswer] = useState<{ accountGeneration: number; orgId: string; harness: string; catalog: CloudChatModels }>();
	const worker = workerAnswer?.binding === binding ? workerAnswer.catalog
		: catalogKey && !workerAnswer ? cachedSessionCatalog(catalogKey) : undefined;
	const agent = orgId && harness && !terminated && isCloudAgent(harness)
		? (agentAnswer?.accountGeneration === accountGeneration && agentAnswer.orgId === orgId && agentAnswer.harness === harness ? agentAnswer.catalog : cachedAgentCatalog(orgId, harness))
		: undefined;
	const listedModels = useMemo(() => {
		let catalog = worker ?? agent;
		if (harness === "agy" && worker && agent?.unavailableModels?.length) {
			catalog = worker.accountListed || !agent.models.length ? { ...worker, unavailableModels: agent.unavailableModels } : agent;
		}
		const accountList = catalog === agent ? !isReleaseCatalog(agent) : Boolean(catalog?.accountListed);
		return namedCloudModels(harness, catalog ? chatCatalogModels(harness, catalog, accountList) : []);
	}, [agent, harness, worker]);
	const modes: string[] = (worker ?? agent)?.modes ?? [];
	const [modelsLoading, setModelsLoading] = useState(false);
	const [catalogRetry, setCatalogRetry] = useState(0);
	const sessionKey = `${orgId}/${sessionId}`;
	const settingsScope = JSON.stringify([orgId, sessionId, harness]);
	const [choice, setChoice] = useState<{ scope: string; settings: KeptSettings; pickedFor?: string; restored?: boolean }>();
	const keptSettings = useMemo<KeptSettings>(() => choice?.scope === settingsScope ? choice.settings : {}, [choice, settingsScope]);
	// The session and agent whose stored choice `keptSettings` holds, once read.
	const [settingsRead, setSettingsRead] = useState<string>();
	// The owner's choice the session should hold, until the server takes it.
	const [unshared, setUnshared] = useState<{ binding: typeof binding; key: string; settings: CloudTurnSettings; approvalOnly?: boolean }>();
	const [settingsShareError, setSettingsShareError] = useState<string>();
	const [live, setLive] = useState<CloudSessionLive | undefined>();
	// Counts the saves that got no answer: what the stream last said may be old by then, so it is read again.
	const [liveReads, setLiveReads] = useState(0);
	// The owner sets a shared session's model and settings; everyone else sees
	// them read-only and their turns run with them, as on the desktop.
	const viewerUserId = live?.you || input.viewerUserId;
	const settingsLocked = live ? !live.canConfigure : Boolean(session?.createdByUserId) && session?.createdByUserId !== viewerUserId && !input.managesOrg;
	const lockedSettings = useKeepUnchanged(settingsLocked ? fromSessionChatSettings(live?.chatSettings) : undefined);
	// The settings Cloud took from this phone, until the live state is read again.
	const [taken, setTaken] = useState<{ live: CloudSessionLive; settings: CloudSessionChatSettings }>();
	const canConfigure = live?.canConfigure === true;
	const cloudSettings = taken && taken.live === live ? taken.settings : live?.chatSettings;
	const cloudApproval = cloudSettings?.approvalMode;
	const sentApproval = useMemo(() => lastSentApproval(events, viewerUserId), [events, viewerUserId]);
	const ownerRef = useRef(settingsScope);
	ownerRef.current = settingsScope;
	// The owner's mode follows them between devices: Cloud's, unless this phone's pick is still on its way there.
	// The chat and agent the mode was picked for on this visit: a stored unsaved pick may be older than another device's.
	const pickedHere = useRef<{ owner: string; at: number; sent: CloudApprovalPick["mode"] } | undefined>(undefined);
	if (pickedHere.current?.owner !== settingsScope) pickedHere.current = undefined;
	const pickedJustNow = useCallback(() => pickedHere.current !== undefined && Date.now() - pickedHere.current.at < CLOUD_SETTINGS_WAIT_MS, []);
	// History that loads just after a pick is older than it.
	if (pickedHere.current && pickedJustNow()) pickedHere.current.sent = sentApproval;
	// Settings held from before an agent switch may still be the old agent's, so they are read again.
	const agentRef = useRef<{ key: string; harness?: string; before?: CloudSessionLive }>({ key: "" });
	if (agentRef.current.key !== `${orgId}/${sessionId}`) agentRef.current = { key: `${orgId}/${sessionId}`, harness };
	else if (harness && agentRef.current.harness !== harness) {
		agentRef.current = { ...agentRef.current, harness, before: agentRef.current.harness && canConfigure && Object.keys(live?.chatSettings ?? {}).length ? live : undefined };
	}
	const oldAgentLive = live !== undefined && agentRef.current.before === live;
	useEffect(() => {
		if (!oldAgentLive) return;
		setLive(undefined);
		setLiveReads((reads) => reads + 1);
	}, [oldAgentLive]);
	const approvalKnown = !oldAgentLive && (Boolean(cloudApproval) || historyRead);
	// The mode being saved from here now.
	const [saving, setSaving] = useState<{ owner: string; mode: CloudApprovalPick["mode"] }>();
	const savingMode = saving?.owner === settingsScope ? saving.mode : undefined;
	const kept = useMemo(() => {
		if (!canConfigure || !approvalKnown || !harness || settingsRead !== settingsScope) return keptSettings;
		const pick = approvalPick(keptSettings);
		if (pick.unsaved && !pick.unsaved.replaces && pickedJustNow()) pick.unsaved = { replaces: cloudApproval && cloudApproval !== pick.mode ? [cloudApproval] : [] };
		const newest = pick.unsaved && pickedHere.current && pickedHere.current.sent === sentApproval;
		return withApproval(keptSettings, settleCloudApproval(harness, pick, cloudApproval, newest ? undefined : sentApproval, savingMode));
	}, [approvalKnown, canConfigure, cloudApproval, harness, keptSettings, pickedJustNow, savingMode, sentApproval, settingsScope, settingsRead]);
	const ownSettings = useMemo((): CloudTurnSettings => {
		const { unsavedApproval: _unsaved, ...own } = kept;
		return own;
	}, [kept]);
	const settings = lockedSettings ?? ownSettings;
	// The session's own level shows as its model's default, not the level a woken worker reset to.
	const models: CloudChatModel[] = useMemo(() => session ? withSessionEffort(listedModels, session, settings) : listedModels, [listedModels, session, settings]);
	const replacing = Boolean(catalogKey && !worker && (workerAnswer || (session?.runtimeConnected && session.workerEpoch !== undefined)));
	const capabilities = useRef({ binding, replacing, models, modelsLoading, authoritative: Boolean(worker) });
	useLayoutEffect(() => {
		capabilities.current = { binding, replacing, models, modelsLoading, authoritative: Boolean(worker) };
	}, [binding, replacing, models, modelsLoading, worker]);
	const checkSelection = useCallback((model?: string, effort?: string) => {
		const now = capabilities.current;
		if (binding !== now.binding || binding.accountGeneration !== catalogAccount()) {
			throw new Error("The agent or account changed. Check the selection and try again.");
		}
		if (!model && !effort) return;
		if (now.replacing) {
			if (!now.modelsLoading) setCatalogRetry((value) => value + 1);
			throw new ModelSelectionError("Waiting for the worker’s model list. Try again shortly.");
		}
		checkModelSelection(binding.harness, now.models, model, effort, !now.authoritative);
	}, [binding]);
	const [sending, setSending] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [wake, setWake] = useState<CloudWake>({ phase: "idle" });
	const [wakeAttempt, setWakeAttempt] = useState(0);
	const eventsRef = useRef<CloudClientEvent[]>([]);
	eventsRef.current = events;
	// The session this view shows now, so a read for the one it left is dropped.
	const sessionKeyRef = useRef("");
	sessionKeyRef.current = sessionKey;
	const historyRef = useRef(history);
	historyRef.current = history;
	const loadingEvents = useRef(false);
	const loadingOlderRef = useRef(false);
	// Changes when the list starts over (another session, or the newest page
	// again), so a read made for the earlier list is dropped.
	const generation = useRef(0);
	const [streaming, setStreaming] = useState(false);
	const streamingRef = useRef(false);
	streamingRef.current = streaming;
	const lastPoll = useRef(0);
	const [foreground, setForeground] = useState(() => shouldPoll(AppState.currentState));
	const resumed = useRef(false);
	const nudged = useRef(false);
	// Whether the session's agent is connected now, for a refusal that comes
	// back after it connected (a wake or message sent while it was paused).
	const connectedRef = useRef(false);
	const checkedOut = useRef(false);
	// Ends a checkout still waiting for its worker when this chat goes away or changes session.
	const checkoutAbort = useRef(new AbortController());
	useEffect(() => {
		const controller = new AbortController();
		checkoutAbort.current = controller;
		return () => controller.abort();
	}, [orgId, sessionId]);

	/** Holds the list and what it lacks, and keeps them for a reopen. */
	const hold = useCallback((key: string | undefined, nextEvents: CloudClientEvent[], nextHistory: CloudChatHistory | undefined) => {
		eventsRef.current = nextEvents;
		historyRef.current = nextHistory;
		setEvents(nextEvents);
		setHistory(nextHistory);
		if (key) retainCloudChat(key, nextEvents, nextHistory);
	}, []);

	useEffect(() => {
		const held = chatKey ? retainedCloudChat(chatKey) : undefined;
		generation.current++;
		eventsRef.current = held?.events ?? [];
		historyRef.current = held?.history;
		setSession(initial ?? null);
		setEvents(held?.events ?? []);
		setHistory(held?.history);
		setEventsLoaded(Boolean(held));
		setHistoryRead(false);
		setError(null);
		setWake({ phase: "idle" });
		resumed.current = false;
		nudged.current = false;
		checkedOut.current = false;
		setLive(undefined);
		setTaken(undefined);
		setUnshared(undefined);
		setSettingsShareError(undefined);
		// Only the identity of the session resets the view.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [orgId, sessionId]);

	// Counts the person's choices, so a stored choice read before one doesn't replace it.
	const choices = useRef(0);
	// The agent whose choice `ownSettings` holds: another one (a switch) drops it at once.
	const readScope = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (readScope.current !== undefined && readScope.current !== settingsScope) {
			choices.current++;
			// The old agent's choice still waiting to be shared would put its model on the switched session.
			setUnshared(undefined);
			setSettingsShareError(undefined);
		}
		readScope.current = settingsScope;
		if (!orgId || !harness) return;
		let cancelled = false;
		const choicesAtRead = choices.current;
		void readSettings(orgId, sessionId, harness).then((value) => {
			if (cancelled) return;
			if (choices.current === choicesAtRead) setChoice({ scope: settingsScope, settings: value, restored: true });
			setSettingsRead(settingsScope);
		});
		return () => { cancelled = true; };
	}, [harness, orgId, sessionId, settingsScope]);
	useEffect(() => {
		if (kept === keptSettings || !orgId || !harness) return;
		setChoice((current) => current?.scope === settingsScope && current.settings === keptSettings ? { ...current, settings: kept } : current);
		void writeSettings(settingsKey(orgId, sessionId, harness), kept).catch(() => {});
	}, [harness, kept, keptSettings, orgId, sessionId, settingsScope]);

	// Reads overlap (the polls, a worker-up read, a resume's follow-up) and may
	// answer out of order: an answer is applied unless one from a read started
	// after it already was, so an older row never replaces a newer one, and
	// reads slower than the poll still land.
	const sessionRead = useRef(0);
	const sessionApplied = useRef(0);
	const loadSession = useCallback(async () => {
		if (!orgId) return;
		const requested = `${orgId}/${sessionId}`;
		// A read for a session this view has left (its wake settling late) takes
		// no ticket, so it can't drop the read for the one shown now.
		if (sessionKeyRef.current !== requested) return;
		const ticket = ++sessionRead.current;
		try {
			const { session: next } = await client.getSession(orgId, sessionId);
			if (sessionKeyRef.current !== requested || ticket < sessionApplied.current) return;
			sessionApplied.current = ticket;
			setSession((current) => keepUnchanged(current, next));
			setError(null);
		} catch (cause) {
			if (sessionKeyRef.current !== requested || ticket < sessionApplied.current) return;
			setError(cloudErrorMessage(cause));
		}
	}, [client, orgId, sessionId]);

	const loadEvents = useCallback(async () => {
		if (!orgId || loadingEvents.current) return;
		loadingEvents.current = true;
		lastPoll.current = Date.now();
		const own = generation.current;
		try {
			const read = await readCloudChatEvents(client, orgId, sessionId, eventsRef.current);
			if (own !== generation.current) return;
			if (read.startOver) {
				// A new list: an older read in flight was for the one it replaces. The
				// stream may have added events while this read ran; those after it stay.
				generation.current++;
				hold(chatKey, appendCloudEvents(read.events, eventsRef.current), read.startOver.history);
			} else {
				// The stream may have added events while this page loaded.
				const merged = mergeCloudEvents(eventsRef.current, read.events);
				if (merged !== eventsRef.current) hold(chatKey, merged, historyRef.current);
			}
			setEventsLoaded(true);
			setHistoryRead(true);
		} catch (cause) {
			if (own === generation.current) setHistoryRead(true);
			setError(cloudErrorMessage(cause));
		} finally {
			loadingEvents.current = false;
		}
	}, [chatKey, client, hold, orgId, sessionId]);

	const loadOlder = useCallback(async (recent = false) => {
		const held = historyRef.current;
		if (!orgId || !held || loadingOlderRef.current) return;
		if (!held.hasOlder) {
			if (held.recentPending) hold(chatKey, eventsRef.current, { ...held, recentPending: false });
			return;
		}
		const own = generation.current;
		loadingOlderRef.current = true;
		setLoadingOlder(true);
		setOlderFailure(undefined);
		if (recent) hold(chatKey, eventsRef.current, { ...held, recentPending: false });
		try {
			const read = await readOlderCloudChatEvents(client, orgId, sessionId, eventsRef.current, held, { recent });
			if (own !== generation.current) return;
			if (read.restart) {
				// The control plane stopped reading back (a rollback): the whole history, forward.
				const whole = await readCloudChatEvents(client, orgId, sessionId, []);
				if (own !== generation.current) return;
				generation.current++;
				hold(chatKey, appendCloudEvents(whole.events, eventsRef.current), whole.startOver?.history);
				return;
			}
			hold(chatKey, prependOlderCloudEvents(eventsRef.current, read.older), read.history);
		} catch (cause) {
			// The control stays: another press reads the page again.
			if (own === generation.current) setOlderFailure({ chatKey, message: userFacingError(cause) });
		} finally {
			loadingOlderRef.current = false;
			setLoadingOlder(false);
		}
	}, [chatKey, client, hold, orgId, sessionId]);

	// The half hour before the newest page, read right after it, so the chat
	// opens on the recent exchange without reading the whole history. A read
	// already under way (an older page asked for as the list started over)
	// turns it away, so it is asked again once that read lands.
	const recentPending = Boolean(eventsLoaded && history?.recentPending);
	useEffect(() => {
		if (active && recentPending && !loadingOlder) void loadOlder(true);
	}, [active, loadOlder, loadingOlder, recentPending]);

	// Live polling while the screen is in front.
	useEffect(() => {
		if (!active || !orgId) return;
		void loadSession();
		void loadEvents();
		const events = setInterval(() => {
			if (!shouldPoll(AppState.currentState)) return;
			if (streamingRef.current && Date.now() - lastPoll.current < EVENT_SAFETY_POLL_MS) return;
			void loadEvents();
		}, EVENT_POLL_MS);
		const presence = setInterval(() => {
			if (shouldPoll(AppState.currentState)) void client.touchPresence(orgId, sessionId).catch(() => {});
		}, PRESENCE_MS);
		void client.touchPresence(orgId, sessionId).catch(() => {});
		return () => { clearInterval(events); clearInterval(presence); };
	}, [active, client, loadEvents, loadSession, orgId, sessionId]);

	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => setForeground(shouldPoll(state)));
		return () => subscription.remove();
	}, []);

	// The live stream, once the first poll has loaded the history it resumes
	// after; it closes while the app is in the background or the screen is covered.
	useEffect(() => {
		if (!active || !orgId || !foreground || !eventsLoaded) return;
		const stop = followCloudSessionEvents({
			client, orgId, sessionId,
			resumeAfter: () => eventsRef.current.at(-1)?.sequence ?? 0,
			onEvents: (incoming) => {
				// None below a list that lacks older history: the hole they would leave is never read.
				const merged = mergeCloudEvents(eventsRef.current, streamedCloudChatEvents(eventsRef.current, historyRef.current, incoming));
				if (merged === eventsRef.current) return;
				hold(chatKey, merged, historyRef.current);
			},
			onOpenChange: setStreaming,
			// Live state too, as the desktop asks for every Cloud session it shows:
			// it lists this person as present for everyone else in a shared one.
			...(terminated ? {} : { onLive: setLive }),
		});
		return () => {
			stop();
			setStreaming(false);
			setLive(undefined);
		};
	}, [active, chatKey, client, eventsLoaded, foreground, hold, liveReads, orgId, sessionId, terminated]);

	// Opening a session asks its worker, once per visit, to prepare the
	// workspace (which retries a recorded checkout failure), as the desktop does
	// (cloudCheckoutOnOpen). A paused session asks once its wake is accepted.
	const askCheckout = useCallback((opened: CloudSession) => {
		if (!orgId || checkedOut.current || opened.id !== sessionId) return;
		const request = checkoutOnOpen(client, orgId, opened, { signal: checkoutAbort.current.signal });
		// Nothing to ask yet (no worker, no workspace failure): a later read may have one.
		if (!request) return;
		checkedOut.current = true;
		// The notice already says what is wrong; a refused checkout changes nothing.
		void request.then(() => loadSession(), () => undefined);
	}, [client, loadSession, orgId, sessionId]);
	useEffect(() => {
		if (!active || !session || session.isTerminated || checkedOut.current || cloudLifecycleStage(session) === "paused") return;
		askCheckout(session);
	}, [active, askCheckout, session]);
	// Opening a session that is not running yet asks for it, once per visit, as
	// the desktop does (cloudWakeOnOpen). A paused one is woken with its notice;
	// one already meant to run (still waking, starting, or waiting out a failed
	// start's backoff) is nudged quietly, so the control plane works on it now.
	useEffect(() => {
		if (!active || !orgId || !session || session.isTerminated) return;
		const opened = session;
		const ask = cloudWakeOnOpen(opened);
		if (!ask || resumed.current || (ask === "nudge" && nudged.current)) return;
		if (ask === "nudge") {
			nudged.current = true;
			// A refusal (a start that needs its Retry, say) is the session's own
			// notice to explain; the next read shows it.
			void client.resumeSession(orgId, sessionId).then(() => loadSession(), () => loadSession());
			return;
		}
		resumed.current = true;
		setWake({ phase: "waking" });
		void client.resumeSession(orgId, sessionId).then(() => {
			setWake({ phase: "idle" });
			askCheckout(opened);
			return loadSession();
		}).catch((cause) => {
			// Connected meanwhile (the plan lifted, or a wake from elsewhere): nothing to explain.
			if ((cause instanceof CloudError && cause.code === "SESSION_TERMINATED") || connectedRef.current) setWake({ phase: "idle" });
			else if (isPlanRefusal(cause)) setWake({ phase: "refused", message: planRefusalMessage(cause) || "Your plan's usage limit is reached.", reset: planResetCopy(cause.resetsAt), ...(cause.code ? { code: cause.code } : {}) });
			else setWake({ phase: "failed", message: cloudErrorMessage(cause) });
		});
		// wakeAttempt re-runs this after an explicit retry.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, client, loadSession, orgId, session, sessionId, wakeAttempt]);

	// While the agent is on its way (waking, being created, starting), the row
	// is read more often, so the chat takes messages as soon as it connects.
	const startingNow = Boolean(session && !session.isTerminated && !session.runtimeConnected && cloudWakeOnOpen(session) === "nudge");
	useEffect(() => {
		if (!active || !orgId) return;
		const rows = setInterval(() => { if (shouldPoll(AppState.currentState)) void loadSession(); }, startingNow ? SESSION_STARTING_POLL_MS : SESSION_POLL_MS);
		return () => clearInterval(rows);
	}, [active, loadSession, orgId, startingNow]);

	// The worker's connect arrives in the chat's events (streamed, or polled
	// every second) before the row says so: read the row then, as the desktop's
	// chat does, instead of waiting for its next poll.
	const seenEvent = useRef<{ key: string; sequence: number } | undefined>(undefined);
	const sessionConnected = Boolean(session?.runtimeConnected);
	useEffect(() => {
		const key = `${orgId}/${sessionId}`;
		const last = events.at(-1)?.sequence;
		// A loaded list with no events has no history: its first event is new.
		if (last === undefined) {
			if (eventsLoaded && seenEvent.current?.key !== key) seenEvent.current = { key, sequence: 0 };
			return;
		}
		const seen = seenEvent.current?.key === key ? seenEvent.current.sequence : undefined;
		seenEvent.current = { key, sequence: last };
		// The first list read is history: a connect in it is an earlier worker's.
		if (seen === undefined || sessionConnected || !active) return;
		if (events.some((item) => item.sequence > seen && WORKER_UP_EVENTS.has(item.type))) void loadSession();
	}, [active, events, eventsLoaded, loadSession, orgId, sessionConnected, sessionId]);

	// A sandbox that came back (the limit lifted, or a wake from elsewhere) clears the notice.
	const connectedNow = Boolean(session && cloudLifecycleStage(session) === "connected");
	connectedRef.current = connectedNow;
	useEffect(() => {
		if (connectedNow) setWake((current) => (current.phase === "idle" ? current : { phase: "idle" }));
	}, [connectedNow]);

	const retryWake = useCallback(() => {
		resumed.current = false;
		setWakeAttempt((attempt) => attempt + 1);
	}, []);
	// The organization got a plan (chosen on the desktop): a wake the used free
	// hour refused is asked once more, so the chat takes messages. Once per
	// plan seen: a plan read that is behind and refused again isn't looped on.
	const retryOnPlan = useRef(true);
	const refusedForHour = wake.phase === "refused" && wake.code === FREE_HOUR_USED_CODE;
	useEffect(() => {
		if (!entitled) {
			retryOnPlan.current = true;
			return;
		}
		if (!refusedForHour || !retryOnPlan.current) return;
		retryOnPlan.current = false;
		retryWake();
	}, [entitled, refusedForHour, retryWake]);

	const connected = Boolean(session?.runtimeConnected);
	useEffect(() => {
		if (!orgId || !harness || !isCloudAgent(harness) || terminated || (worker && harness !== "agy")) return;
		let cancelled = false;
		void agentModelCatalog(client, orgId, harness)
			.then((catalog) => { if (!cancelled && accountGeneration === catalogAccount()) setAgentAnswer({ accountGeneration, orgId, harness, catalog }); })
			.catch(() => {});
		return () => { cancelled = true; };
	}, [accountGeneration, catalogKey, client, harness, orgId, terminated, worker]);

	useEffect(() => {
		if (!active || !orgId || !catalogKey || !harness || !connected || terminated) return;
		// Ends the reads, and any wait between them, when the chat goes away.
		const controller = new AbortController();
		setModelsLoading(true);
		// A worker still connecting is asked again within a second or two, not
		// after a fixed five; one still starting after its Retry-After
		// (modelsRetryDelay).
		void readSessionCatalog(async () => {
			const account = catalogAccount();
			return { account, catalog: await client.listChatModels(orgId, sessionId, controller.signal) };
		}, controller.signal).then((answer) => {
			if (!answer || controller.signal.aborted || answer.account !== catalogAccount()) return;
			rememberSessionCatalog(catalogKey, answer.catalog, answer.account);
			if (answer.catalog.accountListed) invalidateAgentCatalog(orgId, harness, answer.account);
			setWorkerAnswer({ binding, catalog: answer.catalog });
		}).finally(() => { if (!controller.signal.aborted) setModelsLoading(false); });
		return () => {
			controller.abort();
			setModelsLoading(false);
		};
	}, [active, binding, catalogKey, catalogRetry, client, connected, harness, orgId, sessionId, terminated]);

	const [steerClock, setSteerClock] = useState(() => Date.now());
	useEffect(() => {
		const deadline = nextQueuedSteerDeadline(events, steerClock);
		if (deadline === undefined) return;
		const timer = setTimeout(() => setSteerClock(Date.now()), Math.max(0, deadline - Date.now()));
		return () => clearTimeout(timer);
	}, [events, steerClock]);

	const { shown, error: branchesError } = useShownCloudChat({ client, orgId, sessionId, chatKey, events, active });
	const hiddenTurnIds = shown?.hiddenTurnIds;
	const selectedModel = settings.model ?? (session ? cloudSessionModel(session) : undefined);
	const unavailableModel = useMemo(() => models.find((item) => item.id === selectedModel && item.unavailableReason)?.id, [models, selectedModel]);
	const showAccountDefault = session?.harness === "agy" && Boolean(unavailableModel);
	const usageHold = session?.agentUsageLimit;
	const holdKey = usageHold && JSON.stringify([usageHold.turnId, usageHold.heldAt]);
	const useSessionSettings = Boolean(choice?.restored && ownSettings.model && usageHold);
	const conflictingModel = Boolean(choice?.restored && ownSettings.model && live?.canConfigure && live.chatSettings?.model && live.chatSettings.model !== ownSettings.model);
	const project = useMemo(() => {
		if (!session || !eventsLoaded || !hiddenTurnIds) return null;
		return cloudConversationProjector(session, {
			settings: { ...(showAccountDefault ? {} : { model: selectedModel, reasoningEffort: settings.reasoningEffort, fastMode: settings.fastMode }), approvalMode: settings.approvalMode ?? session.currentApprovalMode },
			partial: Boolean(history?.hasOlder),
			viewerUserId,
			hiddenTurnIds,
			now: steerClock,
		});
	}, [eventsLoaded, hiddenTurnIds, history?.hasOlder, selectedModel, session, settings, steerClock, showAccountDefault, viewerUserId]);
	const projected = useMemo(() => project && shown ? project(shown.events) : null, [project, shown]);
	const needsConfirmation = useSessionSettings || conflictingModel || Boolean(showAccountDefault && settings.model);
	const conversation = useMemo(() => projected && needsConfirmation ? { ...projected, modelNeedsConfirmation: true } : projected, [needsConfirmation, projected]);

	// Newest events that show none of the conversation (a paused session's pull
	// request updates can fill a page and its half hour; comments between people,
	// or an edit whose message is older, show none either) read further back, a
	// bounded number of pages per list, until some of it shows or nothing older
	// remains; "Load earlier messages" reads on from there. A read back belongs to
	// one list (this session's, until it starts over: `generation`), so neither
	// another session's list nor one that started over counts as read back. Until
	// it ends the conversation is still loading, not an empty chat.
	const chatKeyRef = useRef(chatKey);
	chatKeyRef.current = chatKey;
	const sessionRef = useRef(session);
	sessionRef.current = session;
	const hiddenRef = useRef(hiddenTurnIds);
	hiddenRef.current = hiddenTurnIds;
	const holdsConversation = useCallback((list: readonly CloudClientEvent[]) => {
		const shown = sessionRef.current;
		return !shown || showsConversation(cloudConversationSnapshot(shown, list, { partial: true, hiddenTurnIds: hiddenRef.current }).items);
	}, []);
	const [readBack, setReadBack] = useState<{ key: string; generation: number; running: boolean }>();
	const readBackStarted = Boolean(chatKey) && readBack !== undefined && readBack.key === chatKey && readBack.generation === generation.current;
	const quietPage = Boolean(conversation && history?.hasOlder && !showsConversation(conversation.items));
	const readingBack = readBackStarted ? readBack!.running : quietPage;
	const readBackReady = active && !readBackStarted && quietPage && !history?.recentPending && !loadingOlder;
	useEffect(() => {
		if (!readBackReady || !chatKey) return;
		// What this session holds now: the reset for another session runs first,
		// so a render still drawn from the last session's list starts nothing.
		const own = generation.current;
		if (chatKeyRef.current !== chatKey || !historyRef.current?.hasOlder || holdsConversation(eventsRef.current)) return;
		const started = { key: chatKey, generation: own, running: true };
		setReadBack(started);
		void (async () => {
			let waited = 0;
			for (let read = 0; read < CLOUD_CHAT_READ_BACK_PAGES;) {
				if (generation.current !== own || !historyRef.current?.hasOlder || holdsConversation(eventsRef.current)) return;
				// A page another read has in flight is waited for, not counted, and
				// only so long: a read that never settles ends the read back.
				if (loadingOlderRef.current) {
					if (waited >= CLOUD_CHAT_READ_BACK_WAIT_MS) return;
					await new Promise((resolve) => setTimeout(resolve, 50));
					waited += 50;
					continue;
				}
				read++;
				await loadOlder();
			}
		})().finally(() => setReadBack((current) => current === started ? { ...started, running: false } : current));
	}, [chatKey, holdsConversation, loadOlder, readBackReady]);
	const snapshot = readingBack ? null : conversation;

	// What a message sent now goes with, read again once a wait for the live settings ends.
	const latest = useRef({ key: "", ready: false, kept, models, session, settings, sentApproval, showAccountDefault });
	latest.current = { key: `${orgId}/${sessionId}`, ready: settingsLocked || (Boolean(live) && approvalKnown && settingsRead === settingsScope), kept, models, session, settings, sentApproval, showAccountDefault };
	// The live state never came: messages go without waiting until it does.
	const liveMissing = useRef<string | undefined>(undefined);
	if (live) liveMissing.current = undefined;
	// Covered, in the background or closed: no live state comes, and the system may stop the wait's timer.
	const left = useRef(false);
	useEffect(() => {
		left.current = !active || !foreground;
		return () => {
			left.current = true;
		};
	}, [active, foreground]);
	/**
	 * The settings a message goes with. Until the live state says which mode
	 * Cloud holds, one picked on another device would be missed and the turn
	 * would run with full permissions, so the message waits for it. If it never
	 * comes, the strictest mode known here goes: with an unsaved pick, another
	 * device may have picked since.
	 */
	const settingsToSend = useCallback(async () => {
		let own = latest.current;
		const pickedNow = () => Boolean(latest.current.kept.unsavedApproval && pickedJustNow());
		if (own.ready || pickedNow() || own.settings.plan || own.session?.isTerminated) return own;
		const shown = () => latest.current.key === own.key;
		const settled = () => latest.current.ready || pickedNow();
		// After a dropped connection the stream may pause longer before its next try than the message waits.
		if (!left.current && !liveRef.current.live && !streamingRef.current && (own.kept.unsavedApproval || seeded.current === ownerRef.current)) setLiveReads((reads) => reads + 1);
		if (liveMissing.current !== own.key || own.kept.unsavedApproval) await cloudSettingsReady(() => {
			if (!shown()) return true;
			own = latest.current;
			return left.current || settled();
		});
		// Another chat was opened meanwhile: Cloud's mode never came for this one.
		if (!shown()) return own.session ? { ...own, settings: { ...own.settings, approvalMode: unreadCloudApproval(own.session.harness, { mode: own.settings.approvalMode, unsaved: own.kept.unsavedApproval }, own.sentApproval) } } : own;
		const now = latest.current;
		if (settled() || !now.session) return now;
		if (!left.current) liveMissing.current = own.key;
		const approvalMode = unreadCloudApproval(now.session.harness, { mode: now.settings.approvalMode, unsaved: now.kept.unsavedApproval }, now.sentApproval);
		if (approvalMode === now.settings.approvalMode) return now;
		setChoice((current) => current && current.scope === ownerRef.current ? { ...current, settings: withApproval(current.settings, { mode: approvalMode }) } : current);
		return { ...now, settings: { ...now.settings, approvalMode } };
	}, [pickedJustNow]);

	const send = useCallback(async (text: string, attachmentIds: readonly string[] = [], sendOptions: CloudSendOptions = {}) => {
		const body = text.trim();
		if (!orgId || !session || (!body && !attachmentIds.length)) return;
		setSending(true);
		try {
			const { models, session: current, settings, showAccountDefault } = sendOptions.afterSwitch ? latest.current : await settingsToSend();
			const turn = sendOptions.afterSwitch || showAccountDefault ? {} : cloudTurnSettings(models, current ?? session, settings);
			if (binding.accountGeneration !== catalogAccount()) throw new Error("Account changed. Check the selection and try again.");
			if (!sendOptions.afterSwitch && (turn.model || turn.reasoningEffort || capabilities.current.binding.sessionId === sessionId)) {
				checkSelection(turn.model, turn.reasoningEffort);
			}
			await client.sendMessage(orgId, sessionId, {
				...(sendOptions.excerpt ? cloudMessageReference(body, sendOptions.excerpt) : { text: body }),
				...(attachmentIds.length ? { attachmentIds: [...attachmentIds] } : {}),
				// The model and effort the composer shows, so a woken worker does not run its own.
				...turn,
				// Plan mode is a read-only turn; the session's own mode applies otherwise.
				...(settings.plan && !sendOptions.afterSwitch ? { mode: "read-only" as const } : {}),
				...(settings.approvalMode && !sendOptions.afterSwitch ? { approvalMode: settings.approvalMode } : {}),
				...(sendOptions.composerEpoch !== undefined ? { composerEpoch: sendOptions.composerEpoch } : {}),
				...(sendOptions.continuation ? { continuation: true } : {}),
				...(sendOptions.mentions?.length ? { mentions: sendOptions.mentions.map(({ projectId }) => ({ kind: "orchestrator" as const, projectId })) } : {}),
			}, ...(sendOptions.continuation ? [sendOptions.continuation.idempotencyKey] : []));
			await loadEvents();
		} catch (cause) {
			// A message to a paused session wakes it, so it meets the same plan
			// limit; one that connected meanwhile takes messages, so it is not kept.
			if (isPlanRefusal(cause) && !connectedRef.current) setWake({ phase: "refused", message: planRefusalMessage(cause) || "Your plan's usage limit is reached.", reset: planResetCopy(cause.resetsAt), ...(cause.code ? { code: cause.code } : {}) });
			throw cause;
		} finally {
			setSending(false);
		}
	}, [binding, checkSelection, client, loadEvents, orgId, session, sessionId, settingsToSend]);

	const retryTurn = useCallback(async (turnId: string, sendOptions: CloudSendOptions = {}) => {
		if (!orgId) return;
		await client.retryTurn(orgId, sessionId, turnId, sendOptions.composerEpoch);
		await loadEvents();
	}, [client, loadEvents, orgId, sessionId]);

	// One key per stopped turn for as long as the chat offers to continue it, so no second tap continues it twice.
	const continueIntent = useRef<{ turn: string; idempotencyKey: string }>(undefined);
	const continuable = snapshot ? `${sessionId}:${snapshot.continueTurnId ?? ""}` : undefined;
	useEffect(() => {
		if (continuable && continueIntent.current?.turn !== continuable) continueIntent.current = undefined;
	}, [continuable]);
	const continueTurn = useCallback(async (turnId: string, sendOptions: CloudSendOptions = {}) => {
		const turn = `${sessionId}:${turnId}`;
		if (continueIntent.current?.turn !== turn) continueIntent.current = { turn, idempotencyKey: randomUUID() };
		await send(CONTINUE_STOPPED_TURN_PROMPT, [], { ...sendOptions, continuation: continueIntent.current });
	}, [send, sessionId]);

	const steer = useCallback(async (text: string, sendOptions: CloudSendOptions = {}) => {
		const body = text.trim();
		const running = snapshot ? runningCloudTurnId(snapshot) : undefined;
		if (!orgId || !body) return;
		// The turn ended while the steer was being typed: it becomes the next message.
		if (!running || !snapshot?.capabilities?.includes("steer")) return send(body, [], sendOptions);
		setSending(true);
		try {
			await client.steerTurn(orgId, sessionId, running, body, undefined, sendOptions.composerEpoch);
			await loadEvents();
		} finally {
			setSending(false);
		}
	}, [client, loadEvents, orgId, send, sessionId, snapshot]);

	const stop = useCallback(async () => {
		const running = snapshot ? runningCloudTurnId(snapshot) : undefined;
		if (!orgId || !running) return;
		setStopping(true);
		try {
			await client.cancelTurn(orgId, sessionId, running);
			await loadEvents();
		} finally {
			setStopping(false);
		}
	}, [client, loadEvents, orgId, sessionId, snapshot]);

	// Ends a queued message's wait for its outcome when the chat closes, changes
	// session, or is covered (a linked session opened on top), so its outcome
	// never alerts over another chat.
	const queuedWaits = useRef(new AbortController());
	useEffect(() => {
		const controller = new AbortController();
		queuedWaits.current = controller;
		if (!active) controller.abort();
		return () => controller.abort();
	}, [active, orgId, sessionId]);

	/** Rejects with an AbortError once the chat closes: that is no failure to report. */
	const awaitQueuedOutcome = useCallback(async <T,>(signal: AbortSignal, after: number, outcomeOf: (event: CloudClientEvent) => T | undefined): Promise<T | undefined> => {
		const deadline = Date.now() + QUEUED_STEER_STALE_MS;
		while (Date.now() < deadline) {
			if (signal.aborted) throw chatClosed();
			// A slow read gets only the time left: it carries on for the chat, not for this wait.
			await Promise.race([loadEvents(), pause(Math.max(0, deadline - Date.now()), signal)]);
			if (signal.aborted) throw chatClosed();
			for (const event of eventsRef.current) {
				if (event.sequence <= after) continue;
				const outcome = outcomeOf(event);
				if (outcome !== undefined) return outcome;
			}
			await pause(Math.min(QUEUED_OUTCOME_POLL_MS, Math.max(0, deadline - Date.now())), signal);
		}
		// A chat closed during the last pause ends the wait as closed, not as unconfirmed.
		if (signal.aborted) throw chatClosed();
		return undefined;
	}, [loadEvents]);

	const promoteQueuedTurn = useCallback(async (turnId: string, sendOptions: CloudSendOptions = {}) => {
		if (!orgId) return;
		const { signal } = queuedWaits.current;
		let after: number;
		try {
			const accepted = await client.steerQueuedMessage(orgId, sessionId, turnId, sendOptions.composerEpoch);
			after = accepted.event?.sequence ?? eventsRef.current.at(-1)?.sequence ?? 0;
		} catch (cause) {
			throw signal.aborted ? chatClosed() : queuedSteerRefusal(cause);
		}
		const outcome = await awaitQueuedOutcome(signal, after, (event) => queuedSteerOutcome(event, turnId));
		if (!outcome) throw new AoError("QUEUED_STEER_UNCONFIRMED", STEER_UNCONFIRMED);
		if (outcome.kind === "failed") throw new AoError("QUEUED_STEER_FAILED", outcome.message);
	}, [awaitQueuedOutcome, client, orgId, sessionId]);

	const cancelQueuedTurn = useCallback(async (turnId: string) => {
		if (!orgId) return;
		const { signal } = queuedWaits.current;
		const heldThrough = eventsRef.current.at(-1)?.sequence ?? 0;
		let pending = false;
		try {
			pending = (await client.deleteQueuedMessage(orgId, sessionId, turnId)).pending === true;
		} catch (cause) {
			if (signal.aborted) throw chatClosed();
			const refusal = queuedDeleteRefusal(cause);
			if (refusal) throw refusal;
		}
		if (!pending) {
			await loadEvents();
			return;
		}
		const outcome = await awaitQueuedOutcome(signal, heldThrough, (event) => queuedDeleteOutcome(event, turnId));
		if (outcome === "delivered") throw new AoError("QUEUED_DELETE_ALREADY_DELIVERED", ALREADY_DELIVERED);
		if (!outcome) throw new AoError("QUEUED_DELETE_UNCONFIRMED", DELETE_UNCONFIRMED);
	}, [awaitQueuedOutcome, client, loadEvents, orgId, sessionId]);

	const decide = useCallback(async (requestId: string, decisionId: string) => {
		if (!orgId) return;
		await client.decideApproval(orgId, sessionId, requestId, decisionId);
		await loadEvents();
	}, [client, loadEvents, orgId, sessionId]);

	const resolveInput = useCallback(async (requestId: string, action: InputResponse["action"], content?: Record<string, unknown>) => {
		if (!orgId) return;
		try {
			await client.resolveChatInput(orgId, sessionId, requestId, { action, ...(content ? { content } : {}) });
		} catch (cause) {
			if (cause instanceof CloudError && LATE_ANSWER_CODES.has(cause.code ?? "")) throw new AoError("CLOUD_CHAT_INPUT_TURN_ENDED", "This question is no longer open.");
			throw cause;
		} finally {
			await loadEvents().catch(() => {});
		}
	}, [client, loadEvents, orgId, sessionId]);

	// An older control plane refuses fastMode and lists no model with supportsFast.
	const shareable = useCallback((chosen: CloudTurnSettings): CloudSessionChatSettings => {
		const fastOffered = Boolean(session && cloudTurnSettings(models, session, chosen).fastMode);
		return toSessionChatSettings(fastOffered ? chosen : { ...chosen, fastMode: undefined });
	}, [models, session]);
	const shareableRef = useRef(shareable);
	shareableRef.current = shareable;
	const [fastLeftOut, setFastLeftOut] = useState<string>();
	const chooseSettings = useCallback(async (next: CloudTurnSettings) => {
		if (!orgId || lockedSettings || ownerRef.current !== settingsScope) return;
		const currentModel = ownSettings.model ?? (session && cloudSessionModel(session));
		const unavailable = next.model !== currentModel && models.find((model) => model.id === next.model)?.unavailableReason;
		if (unavailable) throw new Error(unavailable);
		const merged = { ...ownSettings, ...next };
		if (!showAccountDefault || merged.model !== unavailableModel) checkSelection(merged.model, merged.reasoningEffort);
		// The composer hands back the approval mode it shows; the session's is not a pick.
		if (!ownSettings.approvalMode && merged.approvalMode === session?.currentApprovalMode) merged.approvalMode = undefined;
		if (next.model !== undefined && next.model !== ownSettings.model && !models.find((model) => model.id === next.model)?.supportsFast) merged.fastMode = undefined;
		const order = ++choices.current;
		const picked = merged.approvalMode !== undefined && merged.approvalMode !== ownSettings.approvalMode;
		const approvalOnly = picked && (Object.keys(merged) as (keyof CloudTurnSettings)[]).every((key) => key === "approvalMode" || merged[key] === ownSettings[key]);
		if (!approvalOnly) {
			setUnshared(undefined);
			setSettingsShareError(undefined);
		}
		const own = withApproval({ ...merged, approvalMode: kept.approvalMode, unsavedApproval: kept.unsavedApproval }, picked
			// With the stream down, the kept mode is the one Cloud held when last read.
			? pickCloudApproval(approvalPick(kept), merged.approvalMode!, canConfigure || seeded.current === settingsScope, canConfigure ? cloudApproval : kept.approvalMode)
			: merged.approvalMode ? approvalPick(kept) : {});
		if (picked) pickedHere.current = { owner: settingsScope, at: Date.now(), sent: sentApproval };
		const pickedFor = !approvalOnly && next.model && (next.model !== currentModel || conflictingModel) ? holdKey : choice?.pickedFor;
		setChoice({ scope: settingsScope, settings: own, pickedFor, restored: approvalOnly && choice?.restored });
		latest.current.kept = own;
		if (harness) await writeSettings(settingsKey(orgId, sessionId, harness), own).catch(() => {});
		// The owner's choice becomes the session's, so everyone in it runs with it;
		// not once the session moved to another agent while it was saved.
		if (canConfigure && binding === capabilities.current.binding && choices.current === order && ownerRef.current === settingsScope) setUnshared((current) => ({
			binding, key: settingsScope, settings: merged,
			approvalOnly: approvalOnly && (current?.key !== settingsScope || current.approvalOnly),
		}));
	}, [binding, checkSelection, showAccountDefault, unavailableModel, canConfigure, choice, cloudApproval, conflictingModel, harness, holdKey, kept, lockedSettings, models, orgId, ownSettings, sentApproval, session, sessionId, settingsScope]);

	const unavailableNow = useRef(unavailableModel);
	useLayoutEffect(() => { unavailableNow.current = unavailableModel; }, [unavailableModel]);
	const writer = useRef<SettingsWriter | undefined>(undefined);
	useLayoutEffect(() => {
		if (!canConfigure) return;
		writer.current = { account: catalogAccount(), scope: settingsScope };
		return () => { writer.current = undefined; };
	}, [binding, canConfigure, settingsScope]);

	const liveRef = useRef({ live, settings: cloudSettings });
	useLayoutEffect(() => { liveRef.current = { live, settings: cloudSettings }; }, [live, cloudSettings]);
	const queueSettings = useCallback((model: string | undefined, share: (save: SaveSettings) => Promise<void>) => {
		const owner = writer.current;
		if (!orgId || !owner || owner.scope !== settingsScope) {
			return Promise.reject(new AoError("CLOUD_SETTINGS_PENDING", "Waiting for session permissions. Try again shortly."));
		}
		const session = JSON.stringify([owner.account, orgId, sessionId]);
		const previous = settingsShares.get(session);
		const order = choices.current;
		const check = () => {
			if (writer.current !== owner || owner.account !== catalogAccount() || !liveRef.current.live?.canConfigure) {
				throw new AoError("CLOUD_SETTINGS_CHANGED", "Session permissions changed. Check the selection and try again.");
			}
			if (model && model === unavailableNow.current) {
				throw new AoError("CLOUD_MODEL_UNAVAILABLE", "The saved model is unavailable. Choose another model and try again.");
			}
		};
		const save: SaveSettings = async (settings) => {
			checkSelection(settings.model, settings.reasoningEffort);
			const frame = liveRef.current.live;
			try {
				const result = await client.setSessionChatSettings(orgId, sessionId, settings);
				check();
				const published = result?.chatSettings ?? settings;
				const current = liveRef.current.live;
				const accepted = frame && current && confirmedChatSettings(frame, current, published);
				if (order === choices.current && current && accepted) {
					const confirmed = { live: current, settings: accepted };
					liveRef.current = confirmed;
					setTaken(confirmed);
				}
				return published;
			} catch (cause) {
				if (writer.current === owner && cause instanceof CloudError && cause.status === 0) {
					liveRef.current = { live: undefined, settings: undefined };
					setLive(undefined);
					setLiveReads((reads) => reads + 1);
				}
				throw cause;
			}
		};
		const write = async () => {
			if (previous) await previous.catch(() => {});
			check();
			await share(save);
			check();
		};
		const done = write().finally(() => {
			if (settingsShares.get(session) === done) settingsShares.delete(session);
		});
		settingsShares.set(session, done);
		return done;
	}, [checkSelection, client, orgId, sessionId, settingsScope]);
	const shareModelForResume = useCallback(async () => {
		if ((useSessionSettings || lockedSettings || !ownSettings.model) && session) {
			const current = Object.prototype.hasOwnProperty.call(session, "currentModel")
				? cloudSessionModel(session) : live?.chatSettings?.model ?? cloudSessionModel(session);
			const model = current ?? models.find((item) => item.default)?.id;
			const shared = live?.chatSettings;
			const effort = shared?.model === current && shared?.reasoningEffort !== undefined
				? shared.reasoningEffort : session.currentReasoningEffort;
			checkSelection(model, effort);
			return;
		}
		if (!ownSettings.model) return;
		if (conflictingModel && !unavailableModel) {
			throw new AoError("CLOUD_MODEL_CHANGED", "The shared model changed. Choose a model before resuming.");
		}
		if (choice?.restored && live?.chatSettings?.model === ownSettings.model && !unavailableModel) {
			checkSelection(live.chatSettings.model, live.chatSettings.reasoningEffort);
			return;
		}
		checkSelection(ownSettings.model, ownSettings.reasoningEffort);
		const order = choices.current;
		const shared = shareable(ownSettings);
		let published: CloudSessionChatSettings | undefined;
		await queueSettings(ownSettings.model, async (save) => {
			if (order !== choices.current) return;
			const current = liveRef.current.settings;
			published = current && current.model === ownSettings.model && (!shared.reasoningEffort || current.reasoningEffort === shared.reasoningEffort) ? current
				: await save({ ...shared, approvalMode: current?.approvalMode, mode: current?.mode });
		});
		checkSelection(published?.model, published?.reasoningEffort);
		if (order !== choices.current || ownerRef.current !== settingsScope || !published || published.model !== shared.model
			|| (shared.reasoningEffort && published.reasoningEffort !== shared.reasoningEffort)) {
			throw new AoError("CLOUD_MODEL_CHANGED", "The model changed. Check the selection and resume again.");
		}
		if (unshared?.binding === binding && shared.approvalMode === published.approvalMode && shared.mode === published.mode
			&& shared.reasoningEffort === published.reasoningEffort && shared.fastMode === published.fastMode) {
			setUnshared((pending) => pending === unshared ? undefined : pending);
			setSettingsShareError(undefined);
		}
	}, [binding, checkSelection, choice, conflictingModel, live?.chatSettings, lockedSettings, models, ownSettings, queueSettings, session, settingsScope, shareable, unavailableModel, unshared, useSessionSettings]);

	const keepNow = useCallback((next: KeptSettings) => {
		setChoice((current) => current?.scope === settingsScope ? { ...current, settings: next } : current);
		latest.current.kept = next;
		if (orgId && harness) void writeSettings(settingsKey(orgId, sessionId, harness), next).catch(() => {});
	}, [harness, orgId, sessionId, settingsScope]);
	const closed = useRef(false);
	useEffect(() => {
		closed.current = false;
		return () => { closed.current = true; };
	}, []);
	// Shares the owner's choice until the server takes it: a refused write
	// leaves everyone else on the old settings, so it is offered again, and the
	// newest choice replaces one still waiting.
	useEffect(() => {
		if (!orgId || !unshared || unshared.binding !== binding || unshared.key !== settingsScope || !canConfigure) return;
		if (!unshared.approvalOnly && unavailableModel && unshared.settings.model === unavailableModel) return;
		const pending = unshared;
		const owner = settingsScope;
		// Still the chat and agent the save is for; a newer pick may have replaced it (`cancelled`).
		const here = () => !closed.current && ownerRef.current === owner;
		let cancelled = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		// The mode as it stands at each try: another device may have changed it since the last.
		const share = async (save: SaveSettings) => {
			const now = liveRef.current;
			if (cancelled || !now.live) return undefined;
			const { kept, settings: { approvalMode } } = latest.current;
			const saved = pending.approvalOnly && (useSessionSettings || Object.keys(now.settings ?? {}).length) ? now.settings ?? {} : undefined;
			// Cloud's mode won over the pick, so nothing is left to save.
			if (saved && !kept.unsavedApproval && saved.approvalMode === approvalMode) return;
			const shared = saved ? { ...saved, ...(approvalMode ? { approvalMode } : {}) } : shareableRef.current({ ...pending.settings, approvalMode });
			if (!saved) setFastLeftOut(pending.settings.fastMode && !shared.fastMode ? sessionKey : undefined);
			setSaving({ owner, mode: shared.approvalMode });
			try {
				await save(shared);
			} finally {
				setSaving(undefined);
			}
			if (here()) {
				const { kept } = latest.current;
				// A newer live state may hold another mode, so then the pick stays marked.
				const settled = kept.unsavedApproval && kept.approvalMode === shared.approvalMode && now.live === liveRef.current.live
					? { mode: kept.approvalMode } : savedCloudApproval(approvalPick(kept), shared.approvalMode);
				if (withApproval(kept, settled) !== kept) keepNow(withApproval(kept, settled));
			}
		};
		void queueSettings(pending.approvalOnly ? undefined : pending.settings.model, share).then(() => {
			if (cancelled) return;
			setSettingsShareError(undefined);
			setUnshared((current) => (current === pending ? undefined : current));
		}, (cause: unknown) => {
			if (cancelled) return;
			setSettingsShareError(cloudErrorMessage(cause));
			if (cause instanceof ModelSelectionError) return;
			retry = setTimeout(() => setUnshared((current) => (current === pending ? { ...pending } : current)), SETTINGS_SHARE_RETRY_MS);
		});
		return () => {
			cancelled = true;
			if (retry) clearTimeout(retry);
		};
	}, [binding, canConfigure, keepNow, orgId, queueSettings, sessionKey, settingsScope, unavailableModel, unshared, useSessionSettings]);

	// The owner opening a session whose settings were never set makes their
	// current choice the session's, once, as the desktop does: once the phone
	// has read the choice it keeps for this session, not before. A mode Cloud
	// does not hold (its save failed, or an older app dropped it) is saved again.
	const seeded = useRef("");
	const liveSettingsEmpty = live ? Object.keys(live.chatSettings ?? {}).length === 0 : false;
	const approvalUnsaved = Boolean(kept.unsavedApproval) || (!liveSettingsEmpty && Boolean(ownSettings.approvalMode) && !cloudApproval);
	useEffect(() => {
		if (!orgId || !canConfigure || !approvalKnown || settingsRead !== settingsScope || replacing) return;
		if (useSessionSettings && !kept.unsavedApproval) return;
		const first = seeded.current !== settingsScope;
		seeded.current = settingsScope;
		const seeds = !useSessionSettings && first && liveSettingsEmpty && Object.keys(shareable(ownSettings)).length > 0;
		if (seeds || approvalUnsaved) setUnshared((current) => (current?.binding === binding ? current : { binding, key: settingsScope, settings: ownSettings, approvalOnly: !seeds }));
	}, [binding, replacing, approvalKnown, approvalUnsaved, canConfigure, kept.unsavedApproval, liveSettingsEmpty, orgId, ownSettings, settingsScope, settingsRead, shareable, unshared, useSessionSettings]);

	const fastModel = session && fastLeftOut === sessionKey && ownSettings.fastMode && canConfigure && live?.chatSettings?.fastMode !== true
		? cloudTurnSettings(models, session, ownSettings) : undefined;
	const fastShareKey = fastModel?.fastMode ? `${sessionKey}:${fastModel.model ?? ""}` : undefined;
	const fastShared = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!fastShareKey || fastShared.current === fastShareKey) return;
		fastShared.current = fastShareKey;
		setUnshared({ binding, key: settingsScope, settings: ownSettings });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [fastShareKey]);

	const loadOlderPage = useCallback(() => loadOlder(), [loadOlder]);

	const refresh = useCallback(async () => {
		await Promise.all([loadSession(), loadEvents()]);
	}, [loadEvents, loadSession]);

	// Retry recovers with the request the failure calls for (lib/cloud/recovery).
	const retryStartup = useCallback(async () => {
		// Retry never does nothing: with nothing to send it to, it says so.
		if (!orgId || !session) throw new AoError("CLOUD_SESSION_NOT_LOADED", "This session hasn't loaded yet. Try again in a moment.");
		await recoverCloudStartup(client, orgId, session, { signal: checkoutAbort.current.signal });
		await loadSession();
	}, [client, loadSession, orgId, session]);

	return {
		session,
		sessionReads: { started: sessionRead.current, applied: sessionApplied.current },
		snapshot,
		loading: !snapshot && !error && !branchesError,
		error: error ?? (snapshot ? null : branchesError ?? null),
		wake,
		retryWake,
		models,
		modelsLoading,
		settings,
		settingsLocked,
		useSessionSettings,
		resumeModel: canConfigure && !unavailableModel && choice?.pickedFor && choice.pickedFor === holdKey && ownSettings.model
			? models.find((item) => item.id === ownSettings.model)?.displayName ?? ownSettings.model : undefined,
		...(!settingsLocked && unshared?.binding === binding && settingsShareError ? { settingsShareError } : {}),
		live,
		planAvailable: harness === "claude-code" && modes.includes("plan"),
		sending,
		stopping,
		send,
		steer,
		stop,
		promoteQueuedTurn,
		cancelQueuedTurn,
		retryTurn,
		continueTurn,
		decide,
		resolveInput,
		chooseSettings,
		checkSelection,
		shareModelForResume,
		refresh,
		retryStartup,
		loadingOlder,
		historySettled: !recentPending && !loadingOlder,
		olderError: olderFailure?.chatKey !== undefined && olderFailure.chatKey === chatKey ? olderFailure.message : undefined,
		loadOlder: loadOlderPage,
	};
}
