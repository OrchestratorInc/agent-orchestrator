import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useSyncExternalStore } from "react";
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
	| { kind: "signing-in"; account?: Account }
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
		const next = stateFrom(await readStored());
		if (generation === accountGeneration && state.kind !== "signing-in") setState(next);
		return state;
	})();
	stateLoad = load;
	return load.finally(() => { if (stateLoad === load) stateLoad = null; });
}

/** The account's state, read from storage on first use. Screens render from this. */
export function useAccountState(): AccountState {
	const current = useSyncExternalStore(subscribeAccountState, getAccountState);
	useEffect(() => {
		if (getAccountState().kind === "loading" && !stateLoad) void loadAccountState().catch(() => setState({ kind: "signed-out" }));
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

export async function signInToAccount(): Promise<Account | null> {
	const generation = ++accountGeneration;
	refreshing = null;
	const before = state;
	const shown = before.kind === "signed-in" || before.kind === "refreshing" || before.kind === "expired" ? before.account : before.kind === "signing-in" ? before.account : undefined;
	setState({ kind: "signing-in", ...(shown ? { account: shown } : {}) });
	// A sign-in that did not finish leaves the account as it was.
	const restore = () => { if (generation === accountGeneration && state.kind === "signing-in") setState(before.kind === "signing-in" || before.kind === "loading" ? stateFrom(null) : before); };
	try {
		const verifier = randomHex();
		const sessionState = randomHex();
		const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 });
		const challenge = digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const url = new URL(AUTH_URL);
		for (const [key, value] of Object.entries({
			response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
			provider: "authkit", prompt: "login", max_age: "0", state: sessionState,
			code_challenge_method: "S256", code_challenge: challenge,
		})) url.searchParams.set(key, value);
		const result = await WebBrowser.openAuthSessionAsync(url.toString(), APP_CALLBACK);
		if (result.type !== "success") {
			restore();
			emit({ type: "sign-in", result: "cancelled" });
			return null;
		}
		const callback = new URL(result.url);
		if (callback.protocol !== "ao-app:" || callback.hostname !== "callback" || callback.searchParams.get("state") !== sessionState) {
			throw new AoError("ACCOUNT_SIGN_IN_UNVERIFIED", "Orchestrator sign-in response could not be verified.");
		}
		if (callback.searchParams.has("error")) throw new AoError("ACCOUNT_SIGN_IN_INCOMPLETE", "Orchestrator sign-in was not completed.");
		const code = callback.searchParams.get("code");
		if (!code) throw new AoError("ACCOUNT_SIGN_IN_NO_CODE", "Orchestrator sign-in did not return a code.");
		const session = await authenticate({ grant_type: "authorization_code", code, code_verifier: verifier });
		const account = await mutateCredentials(async () => generation === accountGeneration ? saveAccount(session, generation) : null);
		if (!account) return null;
		setState({ kind: "signed-in", account });
		emit({ type: "sign-in", result: "succeeded" });
		notifyAccountChange(account);
		return account;
	} catch (error) {
		restore();
		emit({ type: "sign-in", result: isTimeoutError(error) ? "timed-out" : "failed" });
		throw error;
	}
}

export async function signOutOfAccount(): Promise<void> {
	accountGeneration++;
	refreshing = null;
	accessToken = null;
	accessTokenExpiresAt = 0;
	const wasSignedIn = state.kind !== "signed-out" && state.kind !== "loading";
	await mutateCredentials(() => SecureStore.deleteItemAsync(STORE_KEY));
	setState({ kind: "signed-out" });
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
