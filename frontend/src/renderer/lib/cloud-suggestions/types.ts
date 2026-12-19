// Shared vocabulary of the cloud suggestion engine: signals (what the app
// knows about this Mac and its sessions), rules (when to suggest cloud) and
// the suggestions they produce. See README.md in this folder for how to add a
// signal provider or a rule.

import type { components } from "../../../api/schema";
import type { FreeCloudState } from "../cloud-free";
import type { CloudSuggestionsConfig } from "./config";

/** Where a suggestion is drawn. */
export type CloudSuggestionSurface =
	/** A card in an orchestrator's chat, under its latest reply. */
	| "orchestrator_chat"
	/** A banner over the sidebar's session list. */
	| "session_list"
	/** A banner inside one session, above its composer. */
	| "session_banner"
	/** A row under the lid-closed keep-awake setting. */
	| "lid_setting";

export const CLOUD_SUGGESTION_SURFACES: readonly CloudSuggestionSurface[] = ["orchestrator_chat", "session_list", "session_banner", "lid_setting"];

/** Whether a session can continue in Orchestrator Cloud without this computer, as the daemon checks it. */
export type FitnessVerdict = "ok" | "warn" | "block" | "unknown";

/** One thing a session needs from this computer, as the daemon found it. */
export type FitnessFinding = components["schemas"]["MoveFitnessFinding"];

/** Why a session needs this computer, by the scanner's reason code. */
export type FitnessReason = FitnessFinding["code"];

export interface SessionFitness {
	verdict: FitnessVerdict;
	/** Places outside its worktree, and local services, the session used. */
	touches: number;
	/** Most severe first; the first one's code is the session's reason. */
	findings?: readonly FitnessFinding[];
}

/** What a local session looks like to the engine: durable facts only. */
export interface SessionFact {
	id: string;
	projectId: string;
	kind: "orchestrator" | "worker";
	/** The session's agent process is alive (not terminated, not archived). */
	running: boolean;
	/** An agent turn is in progress right now. */
	turnInProgress: boolean;
	/** Epoch milliseconds the session started; undefined when unknown. */
	startedAt?: number;
	/** Already in Orchestrator Cloud, or moved there. */
	inCloud: boolean;
	/** A move to Orchestrator Cloud is in progress. */
	moving: boolean;
	/** Owned by another computer's daemon (a remote host). */
	remoteHost: boolean;
	/** Checked for local workers only; undefined until checked, which counts as unknown. */
	fitness?: SessionFitness;
}

export interface ProjectFact {
	id: string;
	/** The project's repository has a GitHub remote, so cloud can clone it. Undefined while unknown. */
	githubRemote?: boolean;
}

export interface MemorySignal {
	usedPct: number;
	pressure?: "normal" | "warn" | "critical";
}

export interface PowerSignal {
	/** Undefined when neither the main process nor the Battery API can tell. */
	onBattery?: boolean;
	/** Battery level 0 to 100; undefined without a battery reading. */
	batteryPct?: number;
	/** Undefined without a battery reading. */
	charging?: boolean;
}

export interface WorkerBurst {
	/** The orchestrator the workers belong to. */
	orchestratorId: string;
	projectId: string;
	/** Local workers started within the burst window, newest last. */
	workerIds: string[];
}

export interface CloudAccountSignal {
	/** Cloud is on in this app (the daemon's cloud setting). */
	cloudEnabled: boolean;
	signedIn: boolean;
	orgId?: string;
	/** The org's offering has somewhere to run cloud sessions; undefined while unknown or signed out. */
	offeringAvailable?: boolean;
}

/** The org's free first hour, as lib/cloud-free.ts reads it from billing. */
export type FreeCloudSignal = FreeCloudState;

export interface PlanOfferSignal {
	name: string;
	/** Smallest currency unit (cents). */
	unitAmount?: number;
	currency?: string;
	interval?: string;
	trialDays?: number;
}

export interface EntitlementSignal {
	/** The org has a plan that runs cloud sessions (trial or paid). */
	entitled: boolean;
	/** "self_serve", "contract" or "off"; undefined while unknown. */
	billingMode?: string;
	/** The cheapest plan on offer, for the price line. */
	planOffer?: PlanOfferSignal;
	freeCloud: FreeCloudSignal | null;
}

/** An `ao cloud suggest` call from an agent, relayed by the daemon. */
export interface AgentSuggestionRequest {
	id: string;
	sessionId: string;
	/** Already length-limited and sanitised by the daemon; sanitised again before display. */
	reason: string;
	workers?: number;
	/** Epoch milliseconds. */
	requestedAt: number;
}

/** A suggestion on screen and not yet answered; it keeps its place until it is. */
export interface OpenSuggestion {
	suggestion: CloudSuggestion;
	/** Epoch milliseconds it was first shown. */
	openedAt: number;
}

export interface SuggestionHistory {
	/** Epoch milliseconds until which every suggestion stays quiet. */
	snoozedUntil?: number;
	/** How many suggestions each subject session has shown, by cap key ("session:<id>"). */
	shown: Record<string, number>;
	/** Agent requests already answered (accepted, dismissed, snoozed or refused), so a reload does not repeat them. */
	handledRequests: string[];
	/** Suggestions on screen and not yet answered, by instance key. */
	open: Record<string, OpenSuggestion>;
}

/** Every signal the built-in providers produce, by id. */
export interface SignalValues {
	memory: MemorySignal;
	power: PowerSignal;
	thermal: "nominal" | "fair" | "serious" | "critical";
	lidClosedKeepAwake: boolean;
	sessions: SessionFact[];
	projects: ProjectFact[];
	runningLocalSessions: number;
	workerBursts: WorkerBurst[];
	cloudAccount: CloudAccountSignal;
	entitlement: EntitlementSignal;
	config: CloudSuggestionsConfig;
	userEnabled: boolean;
	remoteHost: boolean;
	agentRequests: AgentSuggestionRequest[];
	history: SuggestionHistory;
}

export type SignalId = keyof SignalValues;

/** Signals read so far; a provider that has not answered (or failed) is absent. */
export type SignalSnapshot = Partial<SignalValues>;

/** The structured reason a card shows, rendered by the surface in the user's language. */
export interface SuggestionReason {
	memoryUsedPct?: number;
	onBattery?: boolean;
	batteryPct?: number;
	runMinutes?: number;
	runningSessions?: number;
	/** An agent's own words (agent_requested only), sanitised. */
	agentText?: string;
}

export interface CloudSuggestion {
	ruleId: string;
	surface: CloudSuggestionSurface;
	priority: number;
	/**
	 * The session the suggestion is about and frequency caps count against:
	 * the orchestrator for a worker plan, the session for a long task.
	 * Undefined for suggestions about this Mac as a whole.
	 */
	subjectSessionId?: string;
	projectId?: string;
	/** Sessions that accepting offers to move to Orchestrator Cloud; those in reviewSessionIds move only once the person ticks them. */
	targetSessionIds: string[];
	/**
	 * Set by the local dependency gate. Targets with something to keep on this
	 * computer (warn): listed, never pre-selected.
	 */
	reviewSessionIds?: string[];
	/** Workers the rule proposed that would break in the cloud (block): the move dialog lists them as staying here. */
	keptSessionIds?: string[];
	/** agent_requested only: workers its card would have named that it leaves here, since it moves only fit ones. */
	heldSessionIds?: string[];
	/** Workers the plan starts (shown as "Run N in cloud"); defaults to the target count. */
	workers?: number;
	reason: SuggestionReason;
	/** Set for agent_requested: the request this answers. */
	requestId?: string;
	/**
	 * Set for agent_requested: when the agent asked and how many workers it
	 * named. A request leaves the daemon's pending list once shown, so an open
	 * card is rebuilt from these, with the workers it showed with.
	 */
	requestedAt?: number;
	requestedWorkers?: number;
}

/** What a rule sees when it evaluates. */
export interface RuleContext {
	now: number;
	config: CloudSuggestionsConfig;
	signals: SignalSnapshot;
}

export interface CloudSuggestionRule {
	id: string;
	/** Signals the rule reads; it is skipped while any of them is missing. */
	signals: readonly SignalId[];
	/** Higher wins when two suggestions want the same surface and subject. */
	priority: number;
	surface: CloudSuggestionSurface;
	/** Pure: no clocks, no I/O; everything comes from ctx. */
	evaluate(ctx: RuleContext): CloudSuggestion | CloudSuggestion[] | null;
}
