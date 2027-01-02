import { defaultScheduler, notifyManager, type Query, type QueryClient } from "@tanstack/react-query";
import { pullRequestPreviewQueryKey, type PullRequestPreview } from "../hooks/usePullRequestPreview";
import type { PRState } from "../types/workspace";
import { LOCAL_HOST } from "./hosts";
import { canonicalPRUrl, newerPRState, toCIState } from "./pr-display";

/** What is known of one pull request, wherever in the app it was learned. */
type PRFacts = { state: PRState; draft: boolean; stateChangedAt?: string; updatedAt: string; checks?: string; checksAt: number; title?: string; titleAt: number };
type PRItem = { url: string; title?: string; state: PRState; stateChangedAt?: string; updatedAt?: string; observedAt?: string; ciObservedAt?: string; ci?: string | { state: string }; checks?: unknown };
type PRStore = { facts: Map<string, PRFacts>; pending: Map<string, { state: PRState }[]>; applying: boolean };

const PREVIEW_ROOT = "pr-preview";
const PR_QUERY_ROOTS = new Set<unknown>([PREVIEW_ROOT, "session-scm-summary", "cloud-session-scm-summary", "workspaces", "remote-workspaces", "cloud-sessions", "cloud-shared-workspaces", "cloud-session-pull-requests"]);
const stores = new WeakMap<QueryClient, PRStore>();
const ownedByQuery = new Map<string, { hostId: string; urls: Set<string> }>();

/** The machine whose sessions hold a pull request; the one asking when it does too. */
export function owningHost(url: string, askingHostId: string): string {
	let owner: string | undefined;
	for (const { hostId, urls } of ownedByQuery.values()) {
		if (!urls.has(url)) continue;
		if (hostId === askingHostId) return hostId;
		owner ??= hostId;
	}
	return owner ?? askingHostId;
}

function sessionsHost({ queryKey: [root, hostId] }: Query): string | undefined {
	if (root === "workspaces") return LOCAL_HOST;
	return root === "remote-workspaces" && typeof hostId === "string" ? hostId : undefined;
}

function storeOf(client: QueryClient): PRStore {
	let store = stores.get(client);
	if (!store) stores.set(client, store = { facts: new Map(), pending: new Map(), applying: false });
	return store;
}

/** The state of the last action on it that is still being sent. */
const pendingState = (store: PRStore, key: string) => store.pending.get(key)?.at(-1)?.state;
const keyOf = (url: string) => canonicalPRUrl(url) ?? url;
const time = (at?: string | null) => (at && Date.parse(at)) || 0;
const seenAt = (item: PRItem, preview: boolean) => (preview ? item.observedAt : item.updatedAt) ?? "";

function checksOf(item: PRItem, preview: boolean): string | undefined {
	const raw = preview ? item.checks : typeof item.ci === "object" ? item.ci.state : item.ci;
	const checks = typeof raw === "string" ? toCIState(raw) : "unknown";
	return checks === "unknown" ? undefined : checks;
}

function isPR(value: unknown): value is PRItem {
	const item = value as PRItem | null;
	return typeof item === "object" && item !== null && typeof item.url === "string" && item.url !== "" && typeof item.state === "string";
}

/** Maps every pull request in a cached answer, keeping the identity of whatever did not change. */
function mapPRs(value: unknown, change: (item: PRItem) => PRItem): unknown {
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((entry) => {
			const mapped = mapPRs(entry, change);
			changed ||= mapped !== entry;
			return mapped;
		});
		return changed ? next : value;
	}
	if (typeof value !== "object" || value === null) return value;
	let next = value as Record<string, unknown>;
	for (const key of ["workspaces", "sessions", "prs", "pullRequests"]) {
		const child = next[key];
		if (!Array.isArray(child)) continue;
		const mapped = key === "prs" || key === "pullRequests" ? mapList(child, change) : mapPRs(child, change);
		if (mapped !== child) next = { ...next, [key]: mapped };
	}
	return next;
}

function mapList(items: unknown[], change: (item: PRItem) => PRItem): unknown[] {
	let changed = false;
	const next = items.map((item) => {
		const mapped = isPR(item) ? change(item) : item;
		changed ||= mapped !== item;
		return mapped;
	});
	return changed ? next : items;
}

const isPreview = (query: Query) => query.queryKey[0] === PREVIEW_ROOT;

function mapQuery(query: Query, change: (item: PRItem) => PRItem): unknown {
	const data = query.state.data;
	return isPreview(query) ? (isPR(data) ? change(data) : data) : mapPRs(data, change);
}

function learn(store: PRStore, item: PRItem, preview: boolean): boolean {
	const key = keyOf(item.url);
	const known = store.facts.get(key);
	const updatedAt = seenAt(item, preview);
	const at = time(updatedAt);
	const checks = checksOf(item, preview);
	const checksAt = item.ciObservedAt && !preview ? time(item.ciObservedAt) : at;
	if (!known) {
		if (pendingState(store, key) === item.state) return false;
		store.facts.set(key, { state: item.state, draft: item.state === "draft", stateChangedAt: item.stateChangedAt, updatedAt, checks, checksAt, title: item.title, titleAt: at });
		return true;
	}
	const next = { ...known };
	const shownEarly = pendingState(store, key) === item.state && at <= time(known.updatedAt);
	if (!shownEarly && newerPRState({ state: item.state, updatedAt }, known)) {
		next.stateChangedAt = item.stateChangedAt ?? (item.state === known.state ? known.stateChangedAt : undefined);
		next.state = item.state;
		if (item.state === "draft" || item.state === "open") next.draft = item.state === "draft";
		next.updatedAt = updatedAt;
	}
	if (checks && checksAt > known.checksAt) {
		next.checks = checks;
		next.checksAt = checksAt;
	}
	if (item.title && at > known.titleAt) {
		next.title = item.title;
		next.titleAt = at;
	}
	store.facts.set(key, next);
	return next.state !== known.state || next.checks !== known.checks || next.title !== known.title;
}

function current(store: PRStore, item: PRItem, preview: boolean): PRItem {
	const key = keyOf(item.url);
	const known = store.facts.get(key);
	const pending = pendingState(store, key);
	let next = item;
	if (pending) {
		if (pending !== item.state) next = { ...next, state: pending };
	} else if (known && known.state !== item.state && newerPRState(known, { state: item.state, updatedAt: seenAt(item, preview) })) {
		next = { ...next, state: known.state, stateChangedAt: known.stateChangedAt, [preview ? "observedAt" : "updatedAt"]: known.updatedAt };
	}
	if (item.title && known?.title && known.title !== item.title && known.titleAt > time(seenAt(item, preview))) next = { ...next, title: known.title };
	// A session summary keeps its own check list; sessionPRDisplaySummaries joins newer facts into it.
	if (!known?.checks || typeof item.ci === "object" || checksOf(item, preview) === known.checks || known.checksAt <= time(seenAt(item, preview))) return next;
	const checksAt = new Date(known.checksAt).toISOString();
	return preview ? { ...next, checks: known.checks, observedAt: checksAt } : { ...next, ci: known.checks, checks: undefined, updatedAt: checksAt };
}

function write(client: QueryClient, store: PRStore, query: Query, change: (item: PRItem) => PRItem) {
	const data = mapQuery(query, change);
	if (data === query.state.data) return;
	const { dataUpdatedAt, isInvalidated } = query.state;
	store.applying = true;
	try {
		client.setQueryData(query.queryKey, data, { updatedAt: dataUpdatedAt });
		if (isInvalidated) query.invalidate();
	} finally {
		store.applying = false;
	}
}

const apply = (client: QueryClient, store: PRStore, query: Query) => write(client, store, query, (item) => current(store, item, isPreview(query)));

const prQueries = (client: QueryClient) => client.getQueryCache().findAll({ predicate: ({ queryKey, state }) => PR_QUERY_ROOTS.has(queryKey[0]) && state.data !== undefined });

function applyEverywhere(client: QueryClient, store: PRStore) {
	notifyManager.batch(() => {
		for (const query of prQueries(client)) apply(client, store, query);
	});
}

function learnFrom(store: PRStore, query: Query): boolean {
	let learned = false;
	const hostId = sessionsHost(query);
	const urls = new Set<string>();
	mapQuery(query, (item) => {
		learned = learn(store, item, isPreview(query)) || learned;
		if (hostId) urls.add(keyOf(item.url));
		return item;
	});
	if (hostId && urls.size > 0) ownedByQuery.set(query.queryHash, { hostId, urls });
	else ownedByQuery.delete(query.queryHash);
	return learned;
}

/**
 * Keeps every cached answer that names a pull request on the newest state any of them carries, in the same frame.
 * Returns a stop function.
 */
export function followPullRequests(client: QueryClient): () => void {
	const store = storeOf(client);
	for (const query of prQueries(client)) learnFrom(store, query);
	applyEverywhere(client, store);
	return client.getQueryCache().subscribe((event) => {
		if (store.applying || event.type !== "updated" || event.action.type !== "success" || !PR_QUERY_ROOTS.has(event.query.queryKey[0])) return;
		if (learnFrom(store, event.query)) applyEverywhere(client, store);
		else apply(client, store, event.query);
	});
}

/** Shows a state everywhere before the provider confirms it. The returned function ends that and shows what is known. */
export function showPRStateEarly(client: QueryClient, url: string, state: PRState): () => void {
	const store = storeOf(client);
	const key = keyOf(url);
	const known = store.facts.get(key);
	const reopened = state === "open" && (pendingState(store, key) ?? known?.state) === "closed";
	const shown = { state: reopened && known?.draft ? "draft" : state };
	store.pending.set(key, [...(store.pending.get(key) ?? []), shown]);
	// In the click's own frame, not the next one.
	notifyManager.setScheduler((run) => run());
	try {
		applyEverywhere(client, store);
	} finally {
		notifyManager.setScheduler(defaultScheduler);
	}
	return () => {
		const rest = (store.pending.get(key) ?? []).filter((entry) => entry !== shown);
		if (rest.length > 0) store.pending.set(key, rest);
		else store.pending.delete(key);
		const confirmed = rest.at(-1)?.state ?? store.facts.get(key)?.state;
		notifyManager.batch(() => {
			for (const query of prQueries(client)) {
				write(client, store, query, (item) => confirmed && item.state === shown.state && keyOf(item.url) === key ? { ...item, state: confirmed } : item);
			}
			applyEverywhere(client, store);
		});
	};
}

/** Whether the state shown is still waiting for the provider. */
export const isPRStateEarly = (client: QueryClient, url: string) => stores.get(client)?.pending.has(keyOf(url)) ?? false;

/** Takes the daemon's pull_request_changed frame. */
export function applyPullRequestChanged(client: QueryClient, data: unknown) {
	let preview: PullRequestPreview;
	try {
		preview = JSON.parse(String(data)) as PullRequestPreview;
	} catch {
		return;
	}
	if (!isPR(preview)) return;
	const key = pullRequestPreviewQueryKey(preview.url);
	const cached = client.getQueryData<PullRequestPreview>(key);
	if (cached && time(cached.observedAt) > time(preview.observedAt)) return;
	client.setQueryData(key, preview);
}
