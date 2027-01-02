import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { isTimeoutError, request, TimeoutError } from "./request";
import { AoError } from "../../shared/telemetry/ao-error";

// The production AuthKit client (auth.orchestrator.inc), the same one desktop
// release builds get from the VITE_WORKOS_CLIENT_ID repository variable, so a
// phone signs in to the same AO account as the desktop. The HTTPS callback
// returns to ao-app://callback; mobile registers that scheme as well.
const CLIENT_ID = "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X";
const REDIRECT_URI = "https://api.aoagents.dev/app/auth/return";
const APP_CALLBACK = "ao-app://callback";
const AUTH_URL = "https://api.workos.com/user_management/authorize";
const TOKEN_URL = "https://api.workos.com/user_management/authenticate";
const STORE_KEY = "ao.account.session";
const PREVIOUS_KEY = "ao.account.previous";
// Sign-ins started on this phone and not finished yet (see "Sign-in attempts").
const ATTEMPTS_KEY = "ao.account.signInAttempts";
const ATTEMPT_TTL_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
const SESSION_EXPIRED = "Session expired. Sign in again.";

/** `name` and `avatarUrl` are the person's own, from the sign-in provider, when it has them. */
export type Account = { id: string; email: string; name?: string; avatarUrl?: string };
/** clientId is the AuthKit client that issued the refresh token. Sessions from
 * before it was stored came from the previous WorkOS environment. An expired
 * session keeps the person, without a refresh token, until they sign in again
 * or sign out. */
type StoredAccount = Account & { refreshToken?: string; clientId?: string; expired?: true };
type TokenResponse = {
	user?: { id?: string; email?: string; first_name?: string | null; last_name?: string | null; profile_picture_url?: string | null };
	access_token?: string;
	refresh_token?: string;
	error?: string;
};

/**
 * Where this phone's Orchestrator account stands. `expired` is a session WorkOS
 * ended (it refused the refresh token): the person and their machines stay,
 * and the app asks them to sign in again rather than reading as signed out.
 * `signing-in` keeps the person being signed in again, when there is one.
 */
export type AccountState =
	| { kind: "loading" }
	| { kind: "signed-out" }
	// waitingForBrowser: the person came back to the app while the sign-in was
	// still open in the browser (Android); it finishes when the browser returns.
	| { kind: "signing-in"; account?: Account; waitingForBrowser?: true }
	| { kind: "sign-in-failed"; account?: Account; message: string }
	| { kind: "signed-in"; account: Account }
	| { kind: "refreshing"; account: Account }
	| { kind: "expired"; account: Account };

/** What happened to the account, for telemetry. Never carries the person. */
export type AccountEvent =
	| { type: "signed-out"; reason: "user" | "expired" }
	| { type: "sign-in"; result: "succeeded" | "cancelled" | "failed" | "timed-out" };

let accessToken: string | null = null;
let accessTokenExpiresAt = 0;
let refreshing: Promise<string | null> | null = null;
let accountGeneration = 0;
let credentialWrite: Promise<unknown> = Promise.resolve();
let state: AccountState = { kind: "loading" };
let stateLoad: Promise<AccountState> | null = null;
let stateLoadFailed = false;

// Serialize only credential storage, never the browser or network request.
function mutateCredentials<T>(operation: () => Promise<T>): Promise<T> {
	const next = credentialWrite.then(operation);
	credentialWrite = next.catch(() => {});
	return next;
}

function tokenExpiry(token: string): number {
	try {
		const part = token.split(".")[1];
		if (part && typeof atob === "function") {
			const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number };
			if (typeof payload.exp === "number") return payload.exp * 1000;
		}
	} catch { /* An opaque development token uses the short cache window. */ }
	return Date.now() + 5 * 60_000;
}

function randomHex(): string {
	return Array.from(Crypto.getRandomBytes(32), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

class SessionExpiredError extends Error {
	constructor() {
		super(SESSION_EXPIRED);
		this.name = "SessionExpiredError";
	}
}

// Bounded like every request (lib/request.ts). A refresh that never answers is
// transient: WorkOS keeps the rotated token valid for a short grace period, and
// the stored session stays for the next try.
async function authenticate(body: Record<string, string>): Promise<TokenResponse> {
	try {
		const { ok, result } = await request(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ client_id: CLIENT_ID, ...body }),
		}, async (response) => ({ ok: response.ok, result: await response.json() as TokenResponse }));
		if (!ok) throw result.error === "invalid_grant" ? new SessionExpiredError() : new AoError("ACCOUNT_SIGN_IN_FAILED", "Orchestrator sign-in failed. Try again.");
		return result;
	} catch (error) {
		if (isTimeoutError(error)) throw new TimeoutError("Orchestrator sign-in", { cause: error });
		throw error;
	}
}

// WorkOS user IDs are per environment, so a session from another AuthKit
// client names the same person under a different ID. This client cannot
// refresh it. Its ID and email are kept so account-host sync can move this
// phone's machines to the new ID (adoptPreviousAccount in accountHosts.ts).
function otherClientSession(raw: string | null): StoredAccount | null {
	if (!raw) return null;
	try {
		const stored = JSON.parse(raw) as StoredAccount;
		return stored.clientId !== CLIENT_ID && stored.id && stored.email ? stored : null;
	} catch {
		return null;
	}
}

async function rememberPreviousAccount(raw: string | null, nextId?: string): Promise<void> {
	const previous = otherClientSession(raw);
	if (previous && previous.id !== nextId) {
		await SecureStore.setItemAsync(PREVIOUS_KEY, JSON.stringify({ id: previous.id, email: previous.email } satisfies Account));
	}
}

function person(stored: Account): Account {
	return { id: stored.id, email: stored.email, ...(stored.name ? { name: stored.name } : {}), ...(stored.avatarUrl ? { avatarUrl: stored.avatarUrl } : {}) };
}

// Retire another client's session up front rather than waiting for WorkOS to
// refuse its refresh token: any other failure would leave it looking signed in
// while every sync fails.
async function readStored(): Promise<StoredAccount | null> {
	const raw = await SecureStore.getItemAsync(STORE_KEY);
	if (!raw) return null;
	if (otherClientSession(raw)) {
		await mutateCredentials(async () => {
			if (await SecureStore.getItemAsync(STORE_KEY) !== raw) return;
			await rememberPreviousAccount(raw);
			await SecureStore.deleteItemAsync(STORE_KEY);
		});
		return null;
	}
	try {
		const stored = JSON.parse(raw) as StoredAccount;
		return stored.id && stored.email && (stored.refreshToken || stored.expired) ? stored : null;
	} catch {
		return null;
	}
}

/** A session that can still be refreshed. */
async function readSession(): Promise<(StoredAccount & { refreshToken: string }) | null> {
	const stored = await readStored();
	return stored && !stored.expired && stored.refreshToken ? stored as StoredAccount & { refreshToken: string } : null;
}

/** The person as the desktop's account row shows them: their name, as the provider gives it, and photo. */
function profile(user: NonNullable<TokenResponse["user"]>): Pick<Account, "name" | "avatarUrl"> {
	const name = [user.first_name, user.last_name].map((part) => part?.trim()).filter(Boolean).join(" ");
	return { ...(name ? { name } : {}), ...(user.profile_picture_url ? { avatarUrl: user.profile_picture_url } : {}) };
}

async function saveAccount(result: TokenResponse, generation: number): Promise<Account> {
	const { id, email } = result.user ?? {};
	if (!id || !email || !result.refresh_token || !result.access_token) throw new Error("Orchestrator sign-in returned an incomplete session.");
	// Refreshed with every token, so a name or photo changed at the provider shows up here too.
	const details = profile(result.user!);
	await rememberPreviousAccount(await SecureStore.getItemAsync(STORE_KEY), id);
	await SecureStore.setItemAsync(STORE_KEY, JSON.stringify({ id, email, ...details, refreshToken: result.refresh_token, clientId: CLIENT_ID } satisfies StoredAccount));
	if (generation === accountGeneration) {
		accessToken = result.access_token;
		accessTokenExpiresAt = tokenExpiry(result.access_token);
	}
	return { id, email, ...details };
}

// ---- State ------------------------------------------------------------------

const stateListeners = new Set<() => void>();

function setState(next: AccountState): void {
	if (JSON.stringify(next) === JSON.stringify(state)) return;
	state = next;
	for (const listener of stateListeners) {
		try { listener(); } catch { /* One listener must not stop the others. */ }
	}
}

function stateFrom(stored: StoredAccount | null): AccountState {
	if (!stored) return { kind: "signed-out" };
	return stored.expired ? { kind: "expired", account: person(stored) } : { kind: "signed-in", account: person(stored) };
}

/** The account's state as last known. `loading` until loadAccountState has read it once. */
export function getAccountState(): AccountState {
	return state;
}

export function subscribeAccountState(listener: () => void): () => void {
	stateListeners.add(listener);
	return () => { stateListeners.delete(listener); };
}

/** Read the stored account into the state (once at launch; again is harmless). A sign-in under way keeps its state. */
export function loadAccountState(): Promise<AccountState> {
	const load = (async () => {
		const generation = accountGeneration;
		const stored = await readStored().catch((error: unknown) => { stateLoadFailed = true; throw error; });
		// A sign-in still open in the browser when the app was closed or
		// reclaimed: its callback can still arrive, so it is still signing in.
		// Android only: an iOS auth session can't outlive the app.
		const waiting = Platform.OS === "android" && (!stored || stored.expired) && (await liveAttempts()).length > 0;
		const next: AccountState = waiting ? { kind: "signing-in", ...(stored ? { account: person(stored) } : {}), waitingForBrowser: true } : stateFrom(stored);
		if (generation === accountGeneration && state.kind !== "signing-in") {
			const before = state.kind;
			if (state.kind !== "sign-in-failed") setState(next);
			// A failure published before the stored account was known gives way to it.
			else if (stored && !state.account) setState(stored.expired ? { ...state, account: person(stored) } : next);
			// Whoever's load failed took the phone as signed out. Not on every load: listeners sync the account's machines.
			const now = getAccountState();
			if (stateLoadFailed && before !== "signed-in" && before !== "refreshing" && now.kind === "signed-in") {
				stateLoadFailed = false;
				notifyAccountChange(now.account);
			}
		}
		return state;
	})();
	stateLoad = load;
	return load.finally(() => { if (stateLoad === load) stateLoad = null; });
}

/** The account's state, read from storage on first use. Screens render from this. */
export function useAccountState(): AccountState {
	const current = useSyncExternalStore(subscribeAccountState, getAccountState);
	useEffect(() => {
		if (getAccountState().kind === "loading" && !stateLoad) void loadAccountState().catch(() => { if (state.kind === "loading") setState({ kind: "signed-out" }); });
	}, []);
	return current;
}

/** The signed-in account, or null when signed out or expired: what account APIs and sync may act for. */
export async function loadAccount(): Promise<Account | null> {
	const stored = await readSession();
	return stored ? person(stored) : null;
}

/** The account a retired session from another AuthKit client belonged to. */
export async function loadPreviousAccount(): Promise<Account | null> {
	const raw = await SecureStore.getItemAsync(PREVIOUS_KEY);
	if (!raw) return null;
	try {
		const { id, email } = JSON.parse(raw) as Account;
		return id && email ? { id, email } : null;
	} catch {
		return null;
	}
}

/** Account-host sync calls this once it has dealt with that account's machines. */
export function clearPreviousAccount(id: string): Promise<void> {
	return mutateCredentials(async () => {
		if ((await loadPreviousAccount())?.id === id) await SecureStore.deleteItemAsync(PREVIOUS_KEY);
	});
}

// ---- Sign-in attempts ----------------------------------------------------------
//
// A sign-in is finished by its callback, ao-app://callback?code&state, which
// reaches the app however the browser hands it back: straight to iOS's auth
// session, or as a deep link on Android, where the Custom Tab is outside the
// app and the person may leave for their mail app and come back any way they
// like, or Android may reclaim the app meanwhile. So each attempt's state and
// PKCE verifier are kept in SecureStore until its callback arrives, and any
// recent attempt's callback finishes the sign-in: one whose tab was left open
// from an earlier try included. Whichever arrives first wins; every attempt
// is consumed with it, so the same callback twice does nothing.
//
// Android can't close a Custom Tab, so Cancel leaves its tab open, and the
// next sign-in brings that tab back with its own page rather than a new one.
// A cancelled attempt is therefore kept, marked: its callback alone does
// nothing, and the next sign-in on Android picks it up again.

type Attempt = { state: string; verifier: string; url: string; createdAt: number; cancelled?: true };

async function storedAttempts(now = Date.now()): Promise<Attempt[]> {
	const raw = await SecureStore.getItemAsync(ATTEMPTS_KEY);
	try {
		const attempts = raw ? JSON.parse(raw) as Attempt[] : [];
		return Array.isArray(attempts) ? attempts.filter((item) => item?.state && item.verifier && now - item.createdAt < ATTEMPT_TTL_MS) : [];
	} catch {
		return [];
	}
}

function readAttempts(): Promise<Attempt[]> {
	return storedAttempts().catch(() => []);
}

/** Attempts whose callback may still sign in: not cancelled. */
async function liveAttempts(): Promise<Attempt[]> {
	return (await readAttempts()).filter((attempt) => !attempt.cancelled);
}

function writeAttempts(attempts: Attempt[]): Promise<void> {
	return SecureStore.setItemAsync(ATTEMPTS_KEY, JSON.stringify(attempts.slice(-MAX_ATTEMPTS)));
}

function clearAttempts(): Promise<void> {
	return SecureStore.deleteItemAsync(ATTEMPTS_KEY);
}

/**
 * Whose sign-in work this is. A cancel or a sign-out moves it on, so whatever
 * an earlier sign-in still had in flight (preparing its attempt, matching or
 * exchanging its callback) finds it is no longer the owner and changes nothing.
 */
let signInOwner = 0;
/** Callbacks whose code is being exchanged, with their owner: the same one again meanwhile is a duplicate. */
const completing = new Map<string, number>();

/** The sign-in under way in this runtime: everyone who asked to sign in hears how it ends. */
let waiter: { promise: Promise<Account | null>; resolve(account: Account | null): void; reject(error: unknown): void } | null = null;
let stopWaitingForBrowser: (() => void) | null = null;

function currentWaiter() {
	if (!waiter) {
		let resolve!: (account: Account | null) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<Account | null>((ok, fail) => { resolve = ok; reject = fail; });
		waiter = { promise, resolve, reject };
	}
	return waiter;
}

function settleSignIn(outcome: { account: Account | null } | { error: unknown }): void {
	stopWaitingForBrowser?.();
	stopWaitingForBrowser = null;
	const pending = waiter;
	waiter = null;
	if (!pending) return;
	if ("error" in outcome) pending.reject(outcome.error);
	else pending.resolve(outcome.account);
}

function shownPerson(from: AccountState): Account | undefined {
	return "account" in from ? from.account : undefined;
}

/** What the account is when a sign-in ends without signing in: what storage says. */
async function restoreAfterSignIn(): Promise<void> {
	setState(stateFrom(await readStored().catch(() => null)));
}

// Android: back in the app with the sign-in still open in the browser. Not an
// end: the callback may still come (the person went to read an email code).
// Said once the app has been in front a moment, so the callback that brought
// it there wins.
function watchForReturn(): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const sub = AppState.addEventListener("change", (next) => {
		if (next !== "active") return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (state.kind === "signing-in" && !state.waitingForBrowser) setState({ ...state, waitingForBrowser: true });
		}, 1_500);
	});
	return () => { clearTimeout(timer); sub.remove(); };
}

async function startAttempt(owns: () => boolean): Promise<Attempt | null> {
	const verifier = randomHex();
	const attemptState = randomHex();
	const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
	const challenge = digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	const url = new URL(AUTH_URL);
	for (const [key, value] of Object.entries({
		response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
		provider: "authkit", prompt: "login", max_age: "0", state: attemptState,
		code_challenge_method: "S256", code_challenge: challenge,
	})) url.searchParams.set(key, value);
	const attempt = { state: attemptState, verifier, url: url.toString(), createdAt: Date.now() };
	// Kept before the browser opens: the callback may come to a runtime that
	// has never seen this one.
	// Cancelled while it was being prepared: nothing is kept, and no browser opens.
	const kept = await mutateCredentials(async () => {
		if (!owns()) return false;
		await writeAttempts([...(await readAttempts()), attempt]);
		return true;
	});
	return kept ? attempt : null;
}

/**
 * The latest attempt, taken back up to open again: Continue (a live one), or
 * on Android a new Sign in, since the browser shows that attempt's tab rather
 * than a new page (a cancelled one included). Its 15 minutes start again, so
 * an email code finished just after the first 15 still signs in.
 */
async function takeUpAttempt({ includeCancelled }: { includeCancelled: boolean }): Promise<Attempt | undefined> {
	return mutateCredentials(async () => {
		const attempts = await readAttempts();
		const latest = (includeCancelled ? attempts : attempts.filter((attempt) => !attempt.cancelled)).at(-1);
		if (!latest) return undefined;
		const taken: Attempt = { state: latest.state, verifier: latest.verifier, url: latest.url, createdAt: Date.now() };
		await writeAttempts(attempts.map((attempt) => attempt === latest ? taken : attempt));
		return taken;
	});
}

/**
 * Sign in to the Orchestrator account. Resolves with the account once the
 * sign-in finishes (in this runtime), with null when it is cancelled, and
 * rejects when it fails; the account state says the same to every screen.
 * `resume` reopens the sign-in still open in the browser instead of starting
 * another (Android).
 */
export async function signInToAccount({ resume = false }: { resume?: boolean } = {}): Promise<Account | null> {
	const ending = currentWaiter();
	// A callback's code is being exchanged: this sign-in is finishing, so a
	// press meanwhile hears how it ends rather than starting another.
	if ([...completing.values()].includes(signInOwner)) return ending.promise;
	const owner = signInOwner;
	const owns = () => owner === signInOwner;
	refreshing = null;
	accountGeneration++;
	const before = state;
	setState({ kind: "signing-in", ...(shownPerson(before) ? { account: shownPerson(before)! } : {}) });
	try {
		const latest = resume ? await takeUpAttempt({ includeCancelled: false }) : Platform.OS === "android" ? await takeUpAttempt({ includeCancelled: true }) : undefined;
		const attempt = latest ?? await startAttempt(owns);
		if (!attempt || !owns()) return ending.promise;
		if (Platform.OS === "android") {
			stopWaitingForBrowser?.();
			stopWaitingForBrowser = watchForReturn();
			await WebBrowser.openBrowserAsync(attempt.url);
		} else {
			// iOS's auth session hands the callback straight back.
			const result = await WebBrowser.openAuthSessionAsync(attempt.url, APP_CALLBACK);
			if (result.type === "success") await completeSignInFromCallback(result.url);
			else if (waiter === ending) await cancelSignIn();
		}
	} catch (error) {
		// A browser that failed to open for a sign-in already ended changes nothing.
		if (owns()) await failSignIn(error);
	}
	return ending.promise;
}

/** Stop the sign-in under way; a callback for it that arrives later changes nothing. */
export async function cancelSignIn(): Promise<void> {
	signInOwner++;
	// Kept, marked: its tab stays open on Android (see Sign-in attempts).
	await mutateCredentials(async () => writeAttempts((await readAttempts()).map((attempt) => ({ ...attempt, cancelled: true as const }))));
	await restoreAfterSignIn();
	emit({ type: "sign-in", result: "cancelled" });
	settleSignIn({ account: null });
}

async function failSignIn(error: unknown, { keepAttempts = false }: { keepAttempts?: boolean } = {}): Promise<void> {
	if (!keepAttempts) await mutateCredentials(clearAttempts).catch(() => {});
	const shown = shownPerson(state);
	const message = error instanceof Error ? error.message : "Orchestrator sign-in failed. Try again.";
	setState({ kind: "sign-in-failed", ...(shown ? { account: shown } : {}), message });
	emit({ type: "sign-in", result: isTimeoutError(error) ? "timed-out" : "failed" });
	settleSignIn({ error });
}

/**
 * Finish a sign-in from its callback, wherever the callback came from (the
 * auth session, a deep link into the running app, or one that cold-started
 * it). A callback no attempt of this phone's knows does nothing, unless it
 * arrives while a sign-in is under way: then that sign-in cannot finish, and
 * it says so.
 */
export async function completeSignInFromCallback(url: string, { coldStart = false }: { coldStart?: boolean } = {}): Promise<Account | null> {
	let callback: URL;
	try { callback = new URL(url); } catch { return null; }
	if (callback.protocol !== "ao-app:" || callback.hostname !== "callback") return null;
	// Owned from its arrival: a cancel or sign-out from here on ends it.
	const owner = signInOwner;
	const owns = () => owner === signInOwner;
	const attemptState = callback.searchParams.get("state") ?? "";
	if (completing.has(attemptState)) return null;
	let match: Attempt | "cancelled" | undefined;
	try {
		match = await mutateCredentials(async () => {
			const attempts = await storedAttempts().catch((cause: unknown) => {
				throw new AoError("ACCOUNT_SIGN_IN_UNREAD", "Couldn't read your saved sign-in. Try again.", { cause });
			});
			const known = attempts.find((attempt) => attempt.state === attemptState);
			// A cancelled attempt's callback is its own: it does nothing, to it or to a newer sign-in.
			if (known?.cancelled) return "cancelled" as const;
			// Consumed together: one sign-in per callback, and no second one from a duplicate.
			if (known) await clearAttempts();
			return known;
		});
	} catch (error) {
		// The attempt couldn't be read or consumed (the keystore refused): the
		// sign-in it belongs to says so, rather than waiting on with nothing to show.
		const unread = error instanceof AoError && error.code === "ACCOUNT_SIGN_IN_UNREAD";
		if (unread) {
			const stored = coldStart ? await readStored().catch(() => null) : null;
			// Never report it over a valid session, to an idle app, or to a newer sign-in.
			const signedIn = state.kind === "signed-in" || state.kind === "refreshing" || (stored && !stored.expired);
			if (coldStart ? waiter || signedIn : !waiter && state.kind !== "signing-in") return null;
			if (stored && state.kind === "loading") setState(stateFrom(stored));
		}
		if (owns() && !completing.has(attemptState)) await failSignIn(error, { keepAttempts: unread });
		return null;
	}
	if (!owns() || match === "cancelled") return null;
	if (!match) {
		// A duplicate of a callback that is still being exchanged: that sign-in finishes it.
		if (completing.has(attemptState)) return null;
		// The URL a cold start reads can be an old callback the activity kept
		// (plugins/withAndroidKeepNewIntent): that is no sign-in failing.
		// Otherwise the sign-in says so, but keeps its live attempts: a callback
		// another app fired, or a long-expired tab's, must not take the real tab
		// down with it.
		if (!coldStart && (state.kind === "signing-in" || waiter)) await failSignIn(new AoError("ACCOUNT_SIGN_IN_UNVERIFIED", "This sign-in couldn't be verified. Try again."), { keepAttempts: true });
		return null;
	}
	// Back from the browser with the sign-in: no longer waiting for it.
	stopWaitingForBrowser?.();
	stopWaitingForBrowser = null;
	setState({ kind: "signing-in", ...(shownPerson(state) ? { account: shownPerson(state)! } : {}) });
	completing.set(attemptState, owner);
	try {
		if (callback.searchParams.has("error")) throw new AoError("ACCOUNT_SIGN_IN_INCOMPLETE", "Orchestrator sign-in was not completed. Try again.");
		const code = callback.searchParams.get("code");
		if (!code) throw new AoError("ACCOUNT_SIGN_IN_NO_CODE", "Orchestrator sign-in did not return a code. Try again.");
		let generation = ++accountGeneration;
		refreshing = null;
		const session = await authenticate({ grant_type: "authorization_code", code, code_verifier: match.verifier });
		// Only a cancel or a sign-out (which settle the sign-in themselves) can
		// stop it now. The session it replaces expiring meanwhile does not: this
		// is the sign-in that fixes that, so it takes the account over.
		const account = await mutateCredentials(async () => {
			if (!owns()) return null;
			if (generation !== accountGeneration) { generation = ++accountGeneration; refreshing = null; }
			const previous = await SecureStore.getItemAsync(STORE_KEY);
			const saved = await saveAccount(session, generation);
			if (owns()) return saved;
			// Cancelled while it was being written: put back what was there, inside
			// this same write, so the cancel reads the account as it was.
			if (previous === null) await SecureStore.deleteItemAsync(STORE_KEY);
			else await SecureStore.setItemAsync(STORE_KEY, previous);
			if (generation === accountGeneration) { accessToken = null; accessTokenExpiresAt = 0; }
			return null;
		});
		if (!account) return null;
		setState({ kind: "signed-in", account });
		emit({ type: "sign-in", result: "succeeded" });
		notifyAccountChange(account);
		settleSignIn({ account });
		return account;
	} catch (error) {
		// Only the sign-in this exchange belongs to can fail with it.
		if (owns()) await failSignIn(error);
		return null;
	} finally {
		completing.delete(attemptState);
	}
}

export async function signOutOfAccount(): Promise<void> {
	signInOwner++;
	accountGeneration++;
	refreshing = null;
	accessToken = null;
	accessTokenExpiresAt = 0;
	const wasSignedIn = state.kind !== "signed-out" && state.kind !== "loading";
	await mutateCredentials(async () => { await SecureStore.deleteItemAsync(STORE_KEY); await clearAttempts(); });
	setState({ kind: "signed-out" });
	settleSignIn({ account: null });
	if (wasSignedIn) emit({ type: "signed-out", reason: "user" });
	notifyAccountChange(null);
}

// WorkOS ended this session. Keep the person (not the dead refresh token) so
// the app can say so and offer to sign in again; nothing else is forgotten.
async function expireSession(generation: number, refreshToken: string): Promise<void> {
	const account = await mutateCredentials(async () => {
		if (generation !== accountGeneration) return null;
		const raw = await SecureStore.getItemAsync(STORE_KEY);
		const stored = raw ? JSON.parse(raw) as StoredAccount : null;
		if (!stored || stored.refreshToken !== refreshToken) return null;
		const kept = person(stored);
		await SecureStore.setItemAsync(STORE_KEY, JSON.stringify({ ...kept, clientId: CLIENT_ID, expired: true } satisfies StoredAccount));
		return kept;
	});
	if (!account || generation !== accountGeneration) return;
	accountGeneration++;
	refreshing = null;
	accessToken = null;
	accessTokenExpiresAt = 0;
	setState({ kind: "expired", account });
	emit({ type: "signed-out", reason: "expired" });
	notifyAccountChange(null, { expired: true });
}

type AccountListener = (account: Account | null, change?: { expired?: true }) => void;
const accountListeners = new Set<AccountListener>();

function notifyAccountChange(account: Account | null, change?: { expired?: true }): void {
	for (const listener of accountListeners) {
		try { listener(account, change); } catch { /* One listener must not stop the others. */ }
	}
}

/** Hear about sign-in, sign-out and expiry wherever they happen (Settings, Cloud, a refused refresh). */
export function onAccountChange(listener: AccountListener): () => void {
	accountListeners.add(listener);
	return () => { accountListeners.delete(listener); };
}

const eventListeners = new Set<(event: AccountEvent) => void>();

function emit(event: AccountEvent): void {
	for (const listener of eventListeners) {
		try { listener(event); } catch { /* Telemetry must not break the account. */ }
	}
}

/** Sign-in outcomes and sign-outs with their reason, for telemetry. */
export function onAccountEvent(listener: (event: AccountEvent) => void): () => void {
	eventListeners.add(listener);
	return () => { eventListeners.delete(listener); };
}

/** Account APIs use this token; it must never be sent to an AO daemon. */
export async function getAccountAccessToken(): Promise<string | null> {
	if (accessToken && Date.now() < accessTokenExpiresAt - 60_000) return accessToken;
	if (refreshing) return refreshing;
	const pending = refreshAccountToken(accountGeneration);
	refreshing = pending;
	try { return await pending; } finally { if (refreshing === pending) refreshing = null; }
}

async function refreshAccountToken(generation: number): Promise<string | null> {
	const stored = await readSession();
	if (!stored || generation !== accountGeneration) return null;
	const account = person(stored);
	if (state.kind === "signed-in" || state.kind === "loading") setState({ kind: "refreshing", account });
	// Back to signed in after any refresh that did not end the session.
	const settle = () => { if (generation === accountGeneration && state.kind === "refreshing") setState({ kind: "signed-in", account: state.account }); };
	try {
		const result = await authenticate({ grant_type: "refresh_token", refresh_token: stored.refreshToken });
		// A sign-out or a new sign-in during the request must not resurrect the
		// previous account's rotating credentials.
		return await mutateCredentials(async () => {
			if (generation !== accountGeneration) return null;
			const current = await SecureStore.getItemAsync(STORE_KEY);
			if (generation !== accountGeneration || !current || (JSON.parse(current) as StoredAccount).refreshToken !== stored.refreshToken) return null;
			const saved = await saveAccount(result, generation);
			if (generation === accountGeneration && (state.kind === "refreshing" || state.kind === "signed-in")) setState({ kind: "signed-in", account: saved });
			return generation === accountGeneration ? accessToken : null;
		});
	} catch (error) {
		if (generation !== accountGeneration) return null;
		if (error instanceof SessionExpiredError) await expireSession(generation, stored.refreshToken);
		throw error;
	} finally {
		settle();
	}
}
