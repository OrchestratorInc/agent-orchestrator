import type { PublicFreeCloudOffer } from "../../cloud-free";
import type { CloudCpBillingSummary, CloudCpOffering } from "../../cloud-cp/types";
import type { WorkspaceSummary } from "../../../types/workspace";
import type { SystemLoadReading } from "../../../../shared/system-load";
import type { AgentSuggestionRequest, FreeCloudSignal, SessionFitness, SignalId, SignalSnapshot, SignalValues, SuggestionHistory } from "../types";

/** A worker to check, and what changes when its check may have: a turn starting or ending. */
export interface FitnessQuery {
	id: string;
	stamp: string;
}

/** A Battery API reading (navigator.getBattery). */
export interface BatteryReading {
	/** 0 to 1. */
	level: number;
	charging: boolean;
}

/**
 * Everything signal providers read from: the host component gathers it from
 * the app's hooks and bridges, and tests build it by hand. Providers never
 * reach past it, so each one is a pure mapping (or one async read) that can be
 * tested with a mocked environment.
 */
export interface SignalEnvironment {
	/** Main process (IPC `systemLoad:read`): memory, power and heat in one reading. */
	readSystemLoad?: () => Promise<SystemLoadReading | undefined>;
	/** Renderer: the Battery API. */
	readBattery?: () => Promise<BatteryReading | undefined>;
	/** Daemon: the local daemon's projects with their sessions; undefined while loading. */
	workspaces?: readonly WorkspaceSummary[];
	/** Daemon: each local project's origin URL ("" when it has none); a project absent here is not known yet. */
	projectRepos: Readonly<Record<string, string>>;
	/** Sessions a move to Orchestrator Cloud is running for in this app right now. */
	movingSessionIds: ReadonlySet<string>;
	/**
	 * Daemon: whether each local worker can run in Orchestrator Cloud, in one
	 * batched read that reuses what it read (lib/cloud-suggestions/fitness.ts).
	 * Absent while nothing could show; every worker is then unchecked.
	 */
	readFitness?: (workers: readonly FitnessQuery[], now: number) => Promise<ReadonlyMap<string, SessionFitness>>;
	/** Daemon: the lid-closed keep-awake setting; undefined while unknown. */
	lidClosedKeepAwake?: boolean;
	cloud: {
		/** Cloud is on in this app. */
		cloudEnabled: boolean;
		signedIn: boolean;
		orgId?: string;
		/** The active org's offering (it carries cloudSuggestions); undefined signed out or while loading. */
		offering?: CloudCpOffering;
		billing?: CloudCpBillingSummary;
		freeCloud: FreeCloudSignal | null;
		/** Signed out: the deployment's public free-hour offer (GET /public/free-cloud), when known. */
		publicFreeCloud?: PublicFreeCloudOffer;
	};
	/** The user's switch: Suggest Orchestrator Cloud when this Mac is busy. */
	userEnabled: boolean;
	/** A remote host's page is in view. */
	remoteHostInView: boolean;
	agentRequests: readonly AgentSuggestionRequest[];
	history: SuggestionHistory;
}

/** Where a signal comes from. */
export type SignalSource = "main" | "renderer" | "daemon" | "cloud" | "storage" | "derived";

export interface SignalReadContext {
	now: number;
	/** Signals read earlier in this cycle: a provider may read any provider registered before it. */
	signals: SignalSnapshot;
}

/**
 * A signal (a "tool" the engine reads): one typed fact about this Mac, its
 * sessions or the account. `read` returns undefined when the fact is not
 * available; rules that need it are then skipped, never guessed.
 */
export interface SignalProvider<K extends SignalId = SignalId> {
	id: K;
	source: SignalSource;
	/** How long a reading stays valid, in milliseconds; 0 reads it on every cycle. */
	freshnessMs: number;
	read(env: SignalEnvironment, ctx: SignalReadContext): SignalValues[K] | undefined | Promise<SignalValues[K] | undefined>;
}

/** Declares a provider with its value type checked against its id. */
export function defineSignal<K extends SignalId>(provider: SignalProvider<K>): SignalProvider<K> {
	return provider;
}
