import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiRequest, SESSION_SWITCH_TIMEOUT_MS } from "./api";
import type { SessionInterfaceTransition } from "./chat/api";
import type { ServerConfig } from "./config";
import { QUOTA_CRITICAL_PERCENT, QUOTA_WARN_PERCENT, resetLabel } from "./chat/conversationChrome";
import type { PickerOption } from "./NativePickerList";
import { createReadMemo } from "./reuseOnReturn";

const API = "/api/v1/agents/accounts";
const READ_TIMEOUT_MS = 50_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * The daemon's name for whose login an account is ("claude", "codex", "agy",
 * …). Open-ended: a provider the daemon adds shows up here without a change.
 */
export type AgentAccountProvider = string;

export type AgentAccount = {
	id: string;
	provider: AgentAccountProvider;
	/** The harness that runs on the account. Daemons before it was sent leave it out. */
	harness?: string;
	email?: string;
	device?: boolean;
	orgId?: string;
	orgName?: string;
	/** On the CLI's own login: the saved account signed in as the same login. */
	sameLoginAs?: string;
	signedIn: boolean;
	default: boolean;
	/** An API key account's own name. */
	name?: string;
	/** The subscription's usage meters, when the machine could read them. */
	limits?: { windows?: AgentAccountLimitWindow[] };
	/** The machine is reading the usage again; what is here is its last reading. */
	refreshing?: boolean;
};

export type AgentAccountLimitWindow = {
	id: string;
	label: string;
	usedPercent: number;
	resetsAt?: string;
};

export type AgentAccountUsageSeverity = "normal" | "warn" | "critical";

// The harness each provider runs, for a daemon that does not name it on each
// account. New providers come with daemons that do, so this list stays as is.
const LEGACY_PROVIDER_HARNESS: Readonly<Record<string, string>> = { claude: "claude-code", codex: "codex", agy: "agy" };

/** The harness that runs on an account. */
export function agentAccountHarness(account: Pick<AgentAccount, "harness" | "provider">): string | undefined {
	return account.harness || LEGACY_PROVIDER_HARNESS[account.provider];
}

// The names the desktop gives the providers it knows (useAgentAccounts.ts);
// any other provider is named after its id.
const PROVIDER_NAMES: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", agy: "AGY" };

export function agentAccountProviderName(provider: AgentAccountProvider): string {
	return PROVIDER_NAMES[provider] ?? (provider.charAt(0).toUpperCase() + provider.slice(1));
}

/** An account's name: its email, else what its login is. A Claude login without an email is a CLAUDE_CODE_OAUTH_TOKEN one. */
export function agentAccountName(account: Pick<AgentAccount, "email" | "provider">): string {
	if (account.email) return account.email;
	return account.provider === "claude" ? "OAuth token" : `${agentAccountProviderName(account.provider)} CLI login`;
}

/**
 * Lists a login once: the CLI's own login and the saved account signed in as
 * it are one login. `keepId`, the account shown as chosen, stays whichever of
 * the two it is, and its twin goes.
 */
export function oneRowPerLogin<T extends Pick<AgentAccount, "id" | "sameLoginAs">>(accounts: readonly T[], keepId?: string): T[] {
	const ids = new Set(accounts.map((account) => account.id));
	const keptTwin = accounts.find((account) => account.id === keepId)?.sameLoginAs;
	return accounts.filter((account) => account.id === keepId
		? true
		: account.id !== keptTwin && !(account.sameLoginAs && ids.has(account.sameLoginAs)));
}

type LabelPeer = Pick<AgentAccount, "id" | "email" | "orgId" | "orgName">;

export function agentAccountLabel(account: Pick<AgentAccount, "id" | "email" | "provider" | "device" | "orgId" | "orgName">, peers: readonly LabelPeer[]): string {
	const name = agentAccountName(account);
	const email = account.email?.toLowerCase();
	const twins = email ? peers.filter((peer) => peer.id !== account.id && peer.email?.toLowerCase() === email) : [];
	if (twins.length === 0) return name;
	const org = (peer: Pick<AgentAccount, "orgId" | "orgName">) => peer.orgId ?? `name:${peer.orgName ?? ""}`;
	const otherOrgs = twins.filter((twin) => org(twin) !== org(account));
	const parts = [name];
	if (otherOrgs.length > 0 && account.orgName) parts.push(account.orgName);
	if (account.orgId && otherOrgs.some((twin) => (twin.orgName ?? "") === (account.orgName ?? ""))) parts.push(account.orgId.slice(0, 8));
	if (account.device && twins.some((twin) => org(twin) === org(account))) parts.push(`${agentAccountProviderName(account.provider)} CLI login`);
	return parts.join(" · ");
}

/** The letter an account's avatar shows: its email's or name's first, else the provider's. */
export function agentAccountInitial(account: Pick<AgentAccount, "email" | "name" | "provider">): string {
	const source = account.email?.trim() || account.name?.trim() || account.provider;
	// By code point: a name led by an emoji keeps both halves of its surrogate pair.
	return (Array.from(source)[0] ?? "").toUpperCase();
}

function reportedWindows(account: Pick<AgentAccount, "limits">): AgentAccountLimitWindow[] {
	return (account.limits?.windows ?? []).filter((window) => Number.isFinite(window.usedPercent));
}

/** The fullest meter's use, 0..100, or undefined when the machine reported none. */
export function agentAccountPeakUsage(account: Pick<AgentAccount, "limits">): number | undefined {
	const windows = reportedWindows(account);
	if (!windows.length) return undefined;
	return Math.min(100, Math.max(0, ...windows.map((window) => window.usedPercent)));
}

export function agentAccountUsageSeverity(percent: number | undefined): AgentAccountUsageSeverity {
	if (percent === undefined) return "normal";
	return percent >= QUOTA_CRITICAL_PERCENT ? "critical" : percent >= QUOTA_WARN_PERCENT ? "warn" : "normal";
}

/**
 * Each meter's use on one line, "Session (5h) 42% · Weekly 18%". A full meter
 * says when it frees up, since that is what decides whether to pick it.
 */
export function agentAccountUsageSummary(account: Pick<AgentAccount, "limits">, nowMs = Date.now()): string | undefined {
	const windows = reportedWindows(account);
	if (!windows.length) return undefined;
	return windows.map((window) => {
		const percent = Math.round(Math.min(100, Math.max(0, window.usedPercent)));
		const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
		const reset = percent >= 100 && Number.isFinite(resetsAt) ? resetLabel(Math.max(0, (resetsAt - nowMs) / 1000)) : undefined;
		return reset ? `${window.label} full, resets in ${reset}` : `${window.label} ${percent}%`;
	}).join(" · ");
}

/** What a screen reader says for the avatar's button. */
export function accountUsageAccessibilityLabel(name: string | undefined, account: Pick<AgentAccount, "limits" | "signedIn"> | undefined): string {
	if (!account || !name) return "Account, choose an account";
	if (!account.signedIn) return `Account, ${name}, signed out`;
	const percent = agentAccountPeakUsage(account);
	return percent === undefined ? `Account, ${name}` : `Account, ${name}, ${Math.round(percent)}% of usage limit used`;
}

// What each machine's last account list said: the provider whose accounts run
// each harness there. A harness missing from it has no accounts on that machine,
// so its sessions read nothing, until the answer is older than the daemon's own
// readings (it lists agy only once agy is installed, say).
const HARNESS_MEMORY_MS = 5 * 60_000;
const machineHarnesses = new Map<string, { at: number; providers: ReadonlyMap<string, AgentAccountProvider>; accounts: readonly AgentAccount[] }>();
const listing = new Map<string, Promise<AgentAccount[]>>();

const machineKey = (cfg: ServerConfig) => JSON.stringify(cfg);

/** Forgets what every machine listed. For tests. */
export function forgetAgentAccountHarnesses(): void {
	machineHarnesses.clear();
	listing.clear();
}

/** What the machine's last account list said, while it is recent. */
export function recentAgentAccounts(cfg: ServerConfig, nowMs = Date.now()): readonly AgentAccount[] | undefined {
	const listed = machineHarnesses.get(machineKey(cfg));
	return listed && nowMs - listed.at < HARNESS_MEMORY_MS ? listed.accounts : undefined;
}

/**
 * The provider whose accounts run `harness` on the machine: from its last list,
 * else the known providers' harnesses. Null when the machine lately listed no
 * accounts for the harness; undefined when only a read can tell.
 */
export function agentAccountProviderFor(cfg: ServerConfig, harness: string, nowMs = Date.now()): AgentAccountProvider | null | undefined {
	const listed = machineHarnesses.get(machineKey(cfg));
	if (listed && nowMs - listed.at < HARNESS_MEMORY_MS) return listed.providers.get(harness) ?? null;
	return Object.keys(LEGACY_PROVIDER_HARNESS).find((provider) => LEGACY_PROVIDER_HARNESS[provider] === harness);
}

const listingKey = (cfg: ServerConfig, known: boolean) => `${known}|${machineKey(cfg)}`;

/** The account list being read right now, for a caller that needs none newer. */
export function agentAccountsUnderWay(cfg: ServerConfig, known = false): Promise<AgentAccount[]> | undefined {
	return listing.get(listingKey(cfg, known));
}

/** Every account on the machine. `known` answers at once with the usage the machine last read, where a plain read waits for it to ask each provider. */
export function listAgentAccounts(cfg: ServerConfig, known = false): Promise<AgentAccount[]> {
	const key = listingKey(cfg, known);
	const read = readAgentAccounts(cfg, known).finally(() => { if (listing.get(key) === read) listing.delete(key); });
	listing.set(key, read);
	return read;
}

/** Remembers which harnesses the accounts run (see `agentAccountProviderFor`). */
async function readAgentAccounts(cfg: ServerConfig, known: boolean): Promise<AgentAccount[]> {
	const res = await apiRequest(cfg, known ? `${API}?cached=true` : API, undefined, READ_TIMEOUT_MS);
	const accounts = ((await res.json())?.accounts ?? []) as AgentAccount[];
	const providers = new Map<string, AgentAccountProvider>();
	for (const account of accounts) {
		const harness = agentAccountHarness(account);
		if (harness && !providers.has(harness)) providers.set(harness, account.provider);
	}
	machineHarnesses.set(machineKey(cfg), { at: Date.now(), providers, accounts });
	return accounts;
}

/** The accounts a harness runs on. */
export async function getAgentAccounts(cfg: ServerConfig, harness: string, known = false): Promise<AgentAccount[]> {
	return (await listAgentAccounts(cfg, known)).filter((account) => agentAccountHarness(account) === harness);
}

export async function getSessionAgentAccount(cfg: ServerConfig, sessionId: string, provider: AgentAccountProvider): Promise<string | undefined> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}`, undefined, READ_TIMEOUT_MS);
	return ((await res.json()) as Partial<Record<AgentAccountProvider, string>>)?.[provider];
}

/**
 * A harness's accounts and, given a session, the one it runs on. The session's
 * account is read alongside the list when the provider is already known, and
 * after it otherwise.
 */
async function readHarnessAccounts(cfg: ServerConfig, harness: string, sessionId?: string, known = false): Promise<{ accounts: AgentAccount[]; current?: string }> {
	const expected = sessionId ? agentAccountProviderFor(cfg, harness) : undefined;
	const early = sessionId && expected ? getSessionAgentAccount(cfg, sessionId, expected) : undefined;
	// Awaited below, or not needed: a failure it meets then is not an unhandled one.
	early?.catch(() => undefined);
	const accounts = await getAgentAccounts(cfg, harness, known);
	const provider = accounts[0]?.provider;
	if (!sessionId || !provider) return { accounts };
	return { accounts, current: await (provider === expected && early ? early : getSessionAgentAccount(cfg, sessionId, provider)) };
}

/** Starts moving the session to another account; the interface transition reports its progress. */
export async function moveSessionAgentAccount(cfg: ServerConfig, sessionId: string, accountId: string, stopTurn: boolean): Promise<SessionInterfaceTransition | undefined> {
	const res = await apiRequest(cfg, `${API}/sessions/${encodeURIComponent(sessionId)}`, {
		method: "PUT",
		body: JSON.stringify(stopTurn ? { accountId, stopTurn: true } : { accountId }),
	}, SESSION_SWITCH_TIMEOUT_MS);
	return ((await res.json()) as { transition?: SessionInterfaceTransition }).transition;
}

/** `mark` draws each row's avatar, given the account. `keepId` is the account shown as chosen (see `oneRowPerLogin`). */
export function agentAccountOptions(all: readonly AgentAccount[], keepId?: string, mark?: (account: AgentAccount) => PickerOption["mark"], nowMs = Date.now()): PickerOption[] {
	const accounts = oneRowPerLogin(all, keepId);
	return accounts.map((account) => {
		const usage = account.signedIn ? agentAccountUsageSummary(account, nowMs) : undefined;
		const detail = [!account.signedIn ? "Signed out" : account.default ? "Default" : undefined, usage].filter(Boolean).join(" · ");
		const option: PickerOption = {
			id: account.id,
			title: agentAccountLabel(account, accounts),
			detail: detail || undefined,
			disabled: !account.signedIn,
		};
		if (usage && agentAccountUsageSeverity(agentAccountPeakUsage(account)) !== "normal") option.warn = true;
		const drawn = mark?.(account);
		if (drawn) option.mark = drawn;
		return option;
	});
}

function accountReadRetryable(error: unknown): boolean {
	return !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
}

/**
 * Reloads when `reloadKey` changes. An older machine that refuses the phone
 * offers no accounts. What it holds belongs to one scope (the machine, the
 * agent, the session): a read started for another scope, such as a reload
 * still in flight when the person switched machine or agent, is dropped, and a
 * scope change hides the last scope's accounts in the same render rather than
 * an effect later. Any harness the machine has accounts for is read, with no
 * list of them here: an agent the machine lately listed none for reads nothing.
 */
export function useAgentAccounts(cfg: ServerConfig | null | undefined, harness: string | undefined, sessionId?: string, reloadKey?: unknown) {
	const cfgKey = cfg ? JSON.stringify(cfg) : "";
	const scope = JSON.stringify([cfgKey, harness ?? "", sessionId ?? ""]);
	const [loaded, setLoaded] = useState<{ scope: string; accounts: AgentAccount[]; current?: string }>();
	// A connection that only came back (an app switch) does not read again what
	// this scope read a moment ago (see reuseOnReturn.ts); a reload still does.
	const [read] = useState(() => createReadMemo());
	const loadedRef = useRef(loaded);
	loadedRef.current = loaded;
	const [attempt, setAttempt] = useState(0);
	const failures = useRef(0);
	const cfgRef = useRef(cfg);
	cfgRef.current = cfg;
	// Read by a result when it lands, so it knows whether its scope is still the one shown.
	const scopeRef = useRef(scope);
	scopeRef.current = scope;
	// Reads overlap (opening the picker, a move settling): one that lands after a newer one is dropped.
	const started = useRef(0);
	const landed = useRef(0);
	const land = useCallback((order: number, next: NonNullable<typeof loaded>) => {
		if (order < landed.current) return false;
		landed.current = order;
		loadedRef.current = next;
		setLoaded(next);
		return true;
	}, []);
	useEffect(() => {
		const cfg = cfgRef.current;
		if (!cfg || !harness || agentAccountProviderFor(cfg, harness) === null) return;
		const key = `${scope}|${String(reloadKey ?? "")}`;
		if (read.fresh(key) && loadedRef.current?.scope === scope) return;
		let cancelled = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const load = async (known: boolean): Promise<void> => {
			const order = ++started.current;
			const { accounts, current } = await readHarnessAccounts(cfg, harness, sessionId, known);
			if (cancelled) return;
			land(order, { scope, accounts, current });
			if (known && accounts.some((account) => account.refreshing)) return load(false);
			failures.current = 0;
			read.mark(key);
		};
		load(true)
			.catch((error) => {
				if (cancelled || !accountReadRetryable(error)) return;
				const delay = RETRY_MS[Math.min(failures.current++, RETRY_MS.length - 1)];
				retry = setTimeout(() => setAttempt((n) => n + 1), delay);
			});
		return () => { cancelled = true; clearTimeout(retry); };
	}, [attempt, harness, land, read, reloadKey, scope, sessionId]);
	/** Undefined when there is nothing to read, or the scope changed while it read. */
	const reload = useCallback(async () => {
		const cfg = cfgRef.current;
		const startedFor = scopeRef.current;
		if (!cfg || !harness) return undefined;
		const order = ++started.current;
		const fresh = await readHarnessAccounts(cfg, harness, sessionId);
		if (scopeRef.current !== startedFor) return undefined;
		return land(order, { scope: startedFor, ...fresh }) ? fresh : loadedRef.current;
	}, [harness, land, sessionId]);
	const mine = loaded?.scope === scope ? loaded : undefined;
	return { accounts: mine?.accounts ?? NO_ACCOUNTS, current: mine?.current, reload };
}

const NO_ACCOUNTS: AgentAccount[] = [];
