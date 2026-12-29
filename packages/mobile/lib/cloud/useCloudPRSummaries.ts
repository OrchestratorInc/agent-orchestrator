import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionPRSummary } from "../api";
import type { CloudClient } from "./client";
import { useCloud } from "./CloudProvider";
import { useCloudSessionOrgs } from "./sessionOrg";
import { cloudPRSummary } from "./pullRequests";
import { forgetOnCloudAccountChange } from "./accountCaches";

// The cloud half of usePRSummaries: a cloud session's pull-request detail
// (title, branches, diff size, CI and review) from the control plane, fetched
// once per visit and reused across tabs for a minute, as the paired machines'
// is. The board's session list carries PR facts only. A target's stamp (its
// pull requests' states, say) is part of what is reused: a pull request merged
// or closed in Cloud reads afresh instead of keeping its open card for a minute.

const BATCH = 6;
const REUSE_MS = 60_000;
const MAX_ENTRIES = 256;
let accountGeneration = 0;
const retained = new Map<string, { expiresAt: number; summaries: SessionPRSummary[] }>();

function cacheKey(client: CloudClient, orgId: string, sessionId: string, stamp = ""): string {
	return JSON.stringify([client.baseUrl, orgId, sessionId, stamp]);
}

/** A session whose pull requests to read, and what its reused detail must still match. */
export type CloudPRSummaryTarget = string | { sessionId: string; stamp?: string };

function retainedSummaries(key: string): SessionPRSummary[] | undefined {
	const entry = retained.get(key);
	if (!entry) return undefined;
	if (entry.expiresAt > Date.now()) return entry.summaries;
	retained.delete(key);
	return undefined;
}

function retain(key: string, summaries: SessionPRSummary[]) {
	retained.delete(key);
	retained.set(key, { expiresAt: Date.now() + REUSE_MS, summaries });
	if (retained.size > MAX_ENTRIES) retained.delete(retained.keys().next().value!);
}

/** Forget what was retained; for tests and sign-out. */
export function clearCloudPRSummaries() {
	accountGeneration++;
	retained.clear();
}
forgetOnCloudAccountChange(clearCloudPRSummaries);

export type CloudPRSummaryLookup = {
	summaryFor(sessionId: string, number: number): SessionPRSummary | undefined;
	/** Fetch everything again: pull-to-refresh. */
	reload(): void;
};

export function useCloudPRSummaries(targetList: readonly CloudPRSummaryTarget[]): CloudPRSummaryLookup {
	const { client, org, status } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	// Each session's own organization: one shared from another lives there.
	const sessionIds = targetList.map((target) => typeof target === "string" ? target : target.sessionId);
	const sessionOrgsKey = sessionIds.join("\n");
	// eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the ids, not the list's identity
	const sessionOrgs = useCloudSessionOrgs(useMemo(() => sessionIds, [sessionOrgsKey]));
	const orgsKey = JSON.stringify([...sessionOrgs]);
	const orgFor = useCallback((sessionId: string) => sessionOrgs.get(sessionId) ?? orgId, [orgId, sessionOrgs]);
	const currentAccount = accountGeneration;
	const { account, cache, inFlight } = useMemo(() => ({
		account: currentAccount,
		cache: {} as Record<string, SessionPRSummary[]>,
		inFlight: new Set<string>(),
	}), [currentAccount]);
	const [, bump] = useState(0);
	const [generation, setGeneration] = useState(0);
	const fetchedGeneration = useRef(0);
	const entries = new Map(targetList.map((target) => typeof target === "string" ? [target, ""] : [target.sessionId, target.stamp ?? ""]));
	const ids = JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)));
	const stamps = useRef(entries);
	stamps.current = entries;

	useEffect(() => {
		if (!orgId) return;
		const force = fetchedGeneration.current !== generation;
		fetchedGeneration.current = generation;
		const targets = (JSON.parse(ids) as [string, string][]).filter(([sessionId, stamp]) => {
			const key = cacheKey(client, orgFor(sessionId)!, sessionId, stamp);
			if (!force && cache[key] === undefined) {
				const kept = retainedSummaries(key);
				if (kept) cache[key] = kept;
			}
			return !inFlight.has(key) && (force || cache[key] === undefined);
		});
		if (targets.length === 0) return;
		const keys = targets.map(([sessionId, stamp]) => cacheKey(client, orgFor(sessionId)!, sessionId, stamp));
		for (const key of keys) inFlight.add(key);
		let cancelled = false;
		void (async () => {
			for (let index = 0; index < targets.length; index += BATCH) {
				if (cancelled || account !== accountGeneration) return;
				const chunk = targets.slice(index, index + BATCH);
				const results = await Promise.all(chunk.map(async ([sessionId]) => {
					try {
						const { pullRequests } = await client.listSessionPullRequests(orgFor(sessionId)!, sessionId);
						return pullRequests.map(cloudPRSummary);
					} catch {
						return null;
					}
				}));
				if (cancelled || account !== accountGeneration) return;
				results.forEach((summaries, offset) => {
					const key = keys[index + offset]!;
					// A failed refresh keeps what is on screen rather than thinning the cards.
					if (summaries) {
						cache[key] = summaries;
						retain(key, summaries);
					} else cache[key] ??= [];
					inFlight.delete(key);
				});
				bump((count) => count + 1);
			}
		})();
		return () => {
			cancelled = true;
			for (const key of keys) inFlight.delete(key);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- orgFor changes with orgsKey
	}, [account, cache, client, generation, ids, inFlight, orgId, orgsKey]);

	const reload = useCallback(() => setGeneration((count) => count + 1), []);
	const summaryFor = useCallback((sessionId: string, number: number) => {
		if (account !== accountGeneration) return undefined;
		const sessionOrg = orgId ? orgFor(sessionId) : undefined;
		if (!sessionOrg) return undefined;
		const key = cacheKey(client, sessionOrg, sessionId, stamps.current.get(sessionId));
		return (cache[key] ?? retainedSummaries(key))?.find((pr) => pr.number === number);
	}, [account, cache, client, orgFor, orgId]);
	return { summaryFor, reload };
}
