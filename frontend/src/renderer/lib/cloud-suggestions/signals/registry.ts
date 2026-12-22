// Signal providers, in read order: a provider may read any signal registered
// before it (ctx.signals). To add a signal, add its value type to SignalValues
// in ../types.ts, write a provider file next to these, and list it here.

import type { SignalId, SignalSnapshot } from "../types";
import type { SignalEnvironment, SignalProvider } from "./environment";
import { agentRequestsSignal, historySignal, remoteHostSignal, userEnabledSignal } from "./misc";
import { cloudAccountSignal } from "./cloud-account";
import { configSignal } from "./config";
import { diskSignal } from "./disk";
import { entitlementSignal } from "./entitlement";
import { lidClosedSignal } from "./lid-closed";
import { memorySignal } from "./memory";
import { powerSignal } from "./power";
import { projectsSignal } from "./projects";
import { runningLocalSessionsSignal } from "./running-local-sessions";
import { sessionsSignal } from "./sessions";
import { thermalSignal } from "./thermal";
import { workerBurstsSignal } from "./worker-bursts";

export const SIGNAL_PROVIDERS: readonly SignalProvider[] = [
	configSignal,
	userEnabledSignal,
	historySignal,
	cloudAccountSignal,
	entitlementSignal,
	remoteHostSignal,
	agentRequestsSignal,
	memorySignal,
	diskSignal,
	powerSignal,
	thermalSignal,
	lidClosedSignal,
	sessionsSignal,
	projectsSignal,
	runningLocalSessionsSignal,
	workerBurstsSignal,
] as readonly SignalProvider[];

export interface SignalCacheEntry {
	value: unknown;
	readAt: number;
}

export type SignalCache = Map<SignalId, SignalCacheEntry>;

/**
 * Reads every provider once, reusing a cached reading while it is fresh. A
 * provider that throws keeps its last reading for up to twice its freshness,
 * then counts as missing. The main-process reading is shared by every
 * provider in one cycle.
 */
export async function readSignals(
	env: SignalEnvironment,
	options: { now: number; cache: SignalCache; providers?: readonly SignalProvider[] },
): Promise<SignalSnapshot> {
	const { now, cache, providers = SIGNAL_PROVIDERS } = options;
	const shared: SignalEnvironment = { ...env, readSystemLoad: once(env.readSystemLoad), readBattery: once(env.readBattery) };
	const signals: Record<string, unknown> = {};
	for (const provider of providers) {
		const cached = cache.get(provider.id);
		if (cached && provider.freshnessMs > 0 && now - cached.readAt < provider.freshnessMs) {
			signals[provider.id] = cached.value;
			continue;
		}
		try {
			const value = await provider.read(shared, { now, signals: signals as SignalSnapshot });
			if (value === undefined) {
				cache.delete(provider.id);
				continue;
			}
			signals[provider.id] = value;
			if (provider.freshnessMs > 0) cache.set(provider.id, { value, readAt: now });
		} catch {
			if (cached && now - cached.readAt < provider.freshnessMs * 2) signals[provider.id] = cached.value;
			else cache.delete(provider.id);
		}
	}
	return signals as SignalSnapshot;
}

function once<T>(read: (() => Promise<T>) | undefined): (() => Promise<T>) | undefined {
	if (!read) return undefined;
	let pending: Promise<T> | undefined;
	return () => (pending ??= read());
}
