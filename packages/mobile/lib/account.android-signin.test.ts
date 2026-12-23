import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Signing in on Android happens in a Custom Tab, outside the app: to read an
// email code the person leaves for their mail app and comes back however they
// like. The sign-in must survive that, survive a Custom Tab left open from an
// earlier try, and survive Android reclaiming the app before the browser
// returns to it.

const secure = vi.hoisted(() => new Map<string, string>());
/** Holds an async step open while set: the PKCE digest, or a SecureStore read. */
const gates = vi.hoisted(() => ({ digest: null as null | Promise<void>, read: null as null | Promise<void>, saveSession: null as null | Promise<void>, failAttemptsDelete: false }));
const platform = vi.hoisted(() => ({ OS: "android" }));
const browser = vi.hoisted(() => ({ openAuthSessionAsync: vi.fn(), openBrowserAsync: vi.fn(), dismissBrowser: vi.fn() }));

const appState = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));
vi.mock("react-native", () => ({ Platform: platform, AppState: { currentState: "active", addEventListener: (_event: string, listener: (state: string) => void) => {
	appState.listeners.add(listener);
	return { remove: () => appState.listeners.delete(listener) };
} } }));
vi.mock("expo-crypto", () => {
	let n = 0;
	return {
		// A fresh value per call, as the real one: each attempt has its own state and verifier.
		getRandomBytes: () => new Uint8Array(32).fill(++n % 255),
		digestStringAsync: async (_algorithm: string, input: string) => { if (gates.digest) await gates.digest; return `digest-${input.slice(0, 6)}=`; },
		CryptoDigestAlgorithm: { SHA256: "SHA-256" },
		CryptoEncoding: { BASE64: "base64" },
	};
});
vi.mock("expo-web-browser", () => browser);
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (key: string) => { if (gates.read) await gates.read; return secure.get(key) ?? null; }),
	setItemAsync: vi.fn(async (key: string, value: string) => { if (key === "ao.account.session" && gates.saveSession) await gates.saveSession; secure.set(key, value); }),
	deleteItemAsync: vi.fn(async (key: string) => {
		if (key === "ao.account.signInAttempts" && gates.failAttemptsDelete) { gates.failAttemptsDelete = false; throw new Error("Keystore unavailable"); }
		secure.delete(key);
	}),
}));
vi.mock("./telemetry/uiUsageRegistry", () => ({ reportOpenedBy: vi.fn(), sessionTargetInPath: () => undefined }));

const PERSON = { id: "user_1", email: "person@example.com", name: "Ada Lovelace" };
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

/** WorkOS: every code exchanges for the person; records what was sent. */
const exchanges: { code: string; code_verifier: string }[] = [];
function workos() {
	return vi.fn(async (_url: string, init: RequestInit) => {
		const body = JSON.parse(init.body as string) as { code: string; code_verifier: string };
		exchanges.push({ code: body.code, code_verifier: body.code_verifier });
		return { ok: true, json: async () => ({ user: { id: "user_1", email: "person@example.com", first_name: "Ada", last_name: "Lovelace" }, access_token: "access", refresh_token: `refresh-${body.code}` }) };
	});
}

/** The authorize URLs the app opened, newest last, whichever browser API it used. */
function opened(): URL[] {
	return [...browser.openBrowserAsync.mock.calls, ...browser.openAuthSessionAsync.mock.calls].map(([url]) => new URL(url as string));
}
const callback = (state: string, code = "c1") => `ao-app://callback?code=${code}&state=${state}`;

async function load() {
	const account = await import("./account");
	const { redirectSystemPath } = await import("./auth-callback-intent");
	return { account, redirectSystemPath };
}

function track<T>(promise: Promise<T>) {
	const outcome: { state: "pending" | "resolved" | "rejected"; value?: T; error?: unknown } = { state: "pending" };
	void promise.then((value) => Object.assign(outcome, { state: "resolved", value }), (error) => Object.assign(outcome, { state: "rejected", error }));
	return outcome;
}

beforeEach(() => {
	vi.resetModules();
	secure.clear();
	exchanges.length = 0;
	gates.digest = null;
	gates.read = null;
	gates.saveSession = null;
	gates.failAttemptsDelete = false;
	platform.OS = "android";
	vi.stubGlobal("fetch", workos());
	// What expo-web-browser's Android polyfill reports when the person comes back
	// to the app some other way than the sign-in redirect (the launcher, Recents).
	browser.openAuthSessionAsync.mockReset().mockResolvedValue({ type: "dismiss" });
	browser.openBrowserAsync.mockReset().mockResolvedValue({ type: "opened" });
	browser.dismissBrowser.mockReset();
});

it("keeps the sign-in going when the person comes back through the launcher, and finishes it from the callback", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	expect(signingIn.state).toBe("pending");
	expect(account.getAccountState().kind).toBe("signing-in");
	const state = opened().at(-1)!.searchParams.get("state")!;

	expect(redirectSystemPath({ path: callback(state), initial: false })).toBeNull();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});

it("finishes from the callback of an earlier try whose Custom Tab was left open", async () => {
	const { account, redirectSystemPath } = await load();
	const first = track(account.signInToAccount());
	await flush();
	const firstState = opened().at(-1)!.searchParams.get("state")!;
	// The person tries again; Chrome brings back the first try's tab, whose
	// page returns with the first try's state.
	browser.openAuthSessionAsync.mockResolvedValueOnce({ type: "success", url: callback(firstState) });
	const second = track(account.signInToAccount());
	await flush();
	redirectSystemPath({ path: callback(firstState), initial: false });
	await flush();
	expect(second).toMatchObject({ state: "resolved", value: PERSON });
	expect(first.state).not.toBe("rejected");
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});

it("finishes the sign-in when the callback cold-starts the app", async () => {
	{
		const { account } = await load();
		void account.signInToAccount();
		await flush();
	}
	const state = opened().at(-1)!.searchParams.get("state")!;
	// Android reclaimed the app while the browser was open: a new runtime.
	vi.resetModules();
	const { account, redirectSystemPath } = await load();
	expect(redirectSystemPath({ path: callback(state), initial: true })).toBe("/");
	await flush();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(JSON.parse(secure.get("ao.account.session") ?? "{}")).toMatchObject({ id: "user_1", refreshToken: "refresh-c1" });
	expect(exchanges).toHaveLength(1);
});

it("ignores the same callback arriving twice", async () => {
	const { account, redirectSystemPath } = await load();
	void account.signInToAccount();
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	expect(exchanges).toHaveLength(1);
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
});

// A callback no try of this phone's knows (expired, or from a sign-in long
// gone) cannot be finished: it says so, with the way to try again.
it("says a sign-in that can't be finished failed, and tries afresh", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	redirectSystemPath({ path: callback("not-ours"), initial: false });
	await flush();
	expect(signingIn.state).toBe("rejected");
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed", message: expect.stringMatching(/try again/i) });
	expect(exchanges).toHaveLength(0);

	const retry = track(account.signInToAccount());
	await flush();
	expect(account.getAccountState().kind).toBe("signing-in");
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!, "c2"), initial: false });
	await flush();
	expect(retry).toMatchObject({ state: "resolved", value: PERSON });
});

it("lets the person cancel a sign-in left in the browser", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	await account.cancelSignIn();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: null });
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
	// The browser finishing afterwards changes nothing.
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	expect(exchanges).toHaveLength(0);
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
});

// Cancel can't close the Custom Tab (Android has no API for it), so the next
// sign-in brings that tab back with its own page: the sign-in it opens is that
// tab's, and finishing there signs in the first time.
it("signs in again after a cancel through the Custom Tab the cancel left open", async () => {
	const { account, redirectSystemPath } = await load();
	void account.signInToAccount();
	await flush();
	const leftOpen = opened().at(-1)!.searchParams.get("state")!;
	await account.cancelSignIn();
	await flush();

	const again = track(account.signInToAccount());
	await flush();
	expect(opened().at(-1)!.searchParams.get("state")).toBe(leftOpen);
	redirectSystemPath({ path: callback(leftOpen), initial: false });
	await flush();
	expect(again).toMatchObject({ state: "resolved", value: PERSON });
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});

it("does not reopen a cancelled sign-in as waiting after a restart", async () => {
	{
		const { account } = await load();
		void account.signInToAccount();
		await flush();
		await account.cancelSignIn();
	}
	vi.resetModules();
	const { account } = await load();
	await expect(account.loadAccountState()).resolves.toEqual({ kind: "signed-out" });
});

// iOS's auth session hands the callback straight back and never leaves the app.
it("signs in on iOS through the auth session, as before", async () => {
	platform.OS = "ios";
	browser.openAuthSessionAsync.mockImplementation(async (url: string, redirect: string) => ({ type: "success", url: `${redirect}?code=c1&state=${new URL(url).searchParams.get("state")}` }));
	const { account } = await load();
	await expect(account.signInToAccount()).resolves.toEqual(PERSON);
	expect(browser.openBrowserAsync).not.toHaveBeenCalled();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
});

it("leaves nothing pending when the iOS auth session is cancelled", async () => {
	platform.OS = "ios";
	browser.openAuthSessionAsync.mockResolvedValue({ type: "cancel" });
	const { account, redirectSystemPath } = await load();
	await expect(account.signInToAccount()).resolves.toBeNull();
	const state = opened().at(-1)!.searchParams.get("state")!;
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	expect(exchanges).toHaveLength(0);
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
});

// Back in the app without the callback: not failed and not spinning. The
// screens offer to continue the sign-in (or cancel it); the callback still finishes it.
it("says the sign-in is waiting for the browser once the person is back without it", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	for (const listener of appState.listeners) listener("active");
	await new Promise((resolve) => setTimeout(resolve, 1_600));
	expect(account.getAccountState()).toEqual({ kind: "signing-in", waitingForBrowser: true });
	expect(signingIn.state).toBe("pending");
	// Continuing reopens the same sign-in rather than starting another.
	void account.signInToAccount({ resume: true });
	await flush();
	expect(opened().map((url) => url.searchParams.get("state"))).toEqual([opened()[0]!.searchParams.get("state"), opened()[0]!.searchParams.get("state")]);
	redirectSystemPath({ path: callback(opened()[0]!.searchParams.get("state")!), initial: false });
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
});

it("reopens as waiting for the browser after a restart with a sign-in still open", async () => {
	{
		const { account } = await load();
		void account.signInToAccount();
		await flush();
	}
	vi.resetModules();
	const { account } = await load();
	await expect(account.loadAccountState()).resolves.toEqual({ kind: "signing-in", waitingForBrowser: true });
});

// Android keeps the newest intent as the activity's (plugins/withAndroidKeepNewIntent),
// so a later cold start can read an old callback again: it changes nothing.
it("ignores an old callback a cold start reads again while a newer sign-in waits", async () => {
	const { account, redirectSystemPath } = await load();
	void account.signInToAccount();
	await flush();
	expect(redirectSystemPath({ path: callback("long-gone"), initial: true })).toBe("/");
	await flush();
	expect(account.getAccountState().kind).toBe("signing-in");
	expect(exchanges).toHaveLength(0);
});

// ---- Overlapping sign-in, cancel and sign-out ------------------------------
// A cancel or a sign-out ends the sign-in under way, wherever it has got to.

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
	return { promise, resolve, reject };
}

/** WorkOS answering only when told to. */
function heldExchange() {
	const answer = deferred<void>();
	const real = workos();
	vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { await answer.promise; return real(url, init); }));
	return answer;
}

it("opens no browser for a sign-in cancelled while it was being prepared", async () => {
	const { account, redirectSystemPath } = await load();
	const digest = deferred();
	gates.digest = digest.promise;
	const signingIn = track(account.signInToAccount());
	await flush();
	await account.cancelSignIn();
	digest.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: null });
	expect(browser.openBrowserAsync).not.toHaveBeenCalled();
	// Nothing it prepared can sign in afterwards, and nothing reads as waiting.
	const stored = JSON.parse(secure.get("ao.account.signInAttempts") ?? "[]") as { state: string; cancelled?: true }[];
	for (const attempt of stored) {
		redirectSystemPath({ path: callback(attempt.state), initial: false });
	}
	await flush();
	expect(exchanges).toHaveLength(0);
	vi.resetModules();
	const restarted = await load();
	await expect(restarted.account.loadAccountState()).resolves.toEqual({ kind: "signed-out" });
});

it("saves nothing from a code exchange the person cancelled", async () => {
	const { account, redirectSystemPath } = await load();
	const answer = heldExchange();
	const signingIn = track(account.signInToAccount());
	await flush();
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	await account.cancelSignIn();
	answer.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: null });
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
	expect(secure.has("ao.account.session")).toBe(false);
});

it("ignores the same callback again while its code is being exchanged", async () => {
	const { account, redirectSystemPath } = await load();
	const answer = heldExchange();
	const signingIn = track(account.signInToAccount());
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	answer.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});

it("does not sign back in from a callback that was being matched when the person signed out", async () => {
	const { account, redirectSystemPath } = await load();
	void account.signInToAccount().catch(() => {});
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	const read = deferred();
	gates.read = read.promise;
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	const signingOut = account.signOutOfAccount();
	gates.read = null;
	read.resolve();
	await signingOut;
	await flush();
	expect(exchanges).toHaveLength(0);
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
	expect(secure.has("ao.account.session")).toBe(false);
});

it("leaves a newer sign-in alone when an older one's exchange fails after a sign-out", async () => {
	const { account, redirectSystemPath } = await load();
	const answer = deferred<void>();
	vi.stubGlobal("fetch", vi.fn(async () => { await answer.promise; throw new TypeError("Network request failed"); }));
	void account.signInToAccount().catch(() => {});
	await flush();
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	await account.signOutOfAccount();
	vi.stubGlobal("fetch", workos());
	const second = track(account.signInToAccount());
	await flush();
	answer.resolve();
	await flush();
	expect(second.state).toBe("pending");
	expect(account.getAccountState().kind).toBe("signing-in");
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!, "c2"), initial: false });
	await flush();
	expect(second).toMatchObject({ state: "resolved", value: PERSON });
});

// The callback came while the app said "waiting for the browser": it is
// finishing now, and Continue pressed meanwhile joins it rather than starting
// another sign-in that would throw this one's session away.
it("stops waiting for the browser once a callback matches, and lets Continue join the exchange", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	for (const listener of appState.listeners) listener("active");
	await new Promise((resolve) => setTimeout(resolve, 1_600));
	expect(account.getAccountState()).toEqual({ kind: "signing-in", waitingForBrowser: true });
	const answer = heldExchange();
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	expect(account.getAccountState()).toEqual({ kind: "signing-in" });
	const continued = track(account.signInToAccount({ resume: true }));
	await flush();
	expect(opened()).toHaveLength(1);
	answer.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	expect(continued).toMatchObject({ state: "resolved", value: PERSON });
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});

// Cancel landing while the session is being written: the write is undone
// before Cancel reads the account back, so the person is not signed in.
it("undoes a session saved while the person cancelled", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	const write = deferred();
	gates.saveSession = write.promise;
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	const cancelling = account.cancelSignIn();
	gates.saveSession = null;
	write.resolve();
	await cancelling;
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: null });
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
	expect(secure.has("ao.account.session")).toBe(false);
	await expect(account.getAccountAccessToken()).resolves.toBeNull();
});

// A cancelled attempt's callback, arriving late while a newer sign-in waits,
// is that cancelled attempt's: it does nothing, and the newer one goes on.
it("lets a cancelled attempt's late callback leave a newer sign-in alone", async () => {
	platform.OS = "ios";
	const { account, redirectSystemPath } = await load();
	await account.signInToAccount();
	const cancelled = opened()[0]!.searchParams.get("state")!;
	const session = deferred<{ type: string; url?: string }>();
	browser.openAuthSessionAsync.mockImplementationOnce(() => session.promise);
	const newer = track(account.signInToAccount());
	await flush();
	const newerState = opened()[1]!.searchParams.get("state")!;
	expect(newerState).not.toBe(cancelled);
	redirectSystemPath({ path: callback(cancelled), initial: false });
	await flush();
	expect(newer.state).toBe("pending");
	expect(account.getAccountState().kind).toBe("signing-in");
	expect(exchanges).toHaveLength(0);
	session.resolve({ type: "success", url: callback(newerState, "c2") });
	await flush();
	expect(newer).toMatchObject({ state: "resolved", value: PERSON });
});

// The same callback twice in a row, before the first has started its
// exchange: the second is still that sign-in's, and fails nothing.
it("takes the same callback delivered twice back to back as one sign-in", async () => {
	const { account, redirectSystemPath } = await load();
	const answer = heldExchange();
	const signingIn = track(account.signInToAccount());
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	redirectSystemPath({ path: callback(state), initial: false });
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	expect(account.getAccountState().kind).toBe("signing-in");
	answer.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	expect(exchanges).toHaveLength(1);
});

// The session being replaced expires (its refresh is refused) while the new
// sign-in's code is being exchanged: the new sign-in still finishes, and its
// caller hears so.
it("finishes a sign-in whose old session expires during the code exchange", async () => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, refreshToken: "old", clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X" }));
	const { account, redirectSystemPath } = await load();
	await account.loadAccountState();
	const answer = deferred<void>();
	const real = workos();
	vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
		const body = JSON.parse(init.body as string) as { grant_type: string };
		if (body.grant_type === "refresh_token") return { ok: false, json: async () => ({ error: "invalid_grant" }) };
		await answer.promise;
		return real(url, init);
	}));
	const signingIn = track(account.signInToAccount());
	await flush();
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	await account.getAccountAccessToken().catch(() => {});
	await flush();
	answer.resolve();
	await flush();
	expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
});

// Consuming the matched attempt fails (the keystore refused): the sign-in it
// belongs to says so, rather than staying "signing in" with nothing to show.
it("says a sign-in failed when its matched attempt can't be consumed", async () => {
	const { account, redirectSystemPath } = await load();
	const signingIn = track(account.signInToAccount());
	await flush();
	gates.failAttemptsDelete = true;
	redirectSystemPath({ path: callback(opened().at(-1)!.searchParams.get("state")!), initial: false });
	await flush();
	expect(signingIn.state).toBe("rejected");
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed" });
	expect(exchanges).toHaveLength(0);
});

it("says a cold start's sign-in failed when its attempt can't be read, and keeps the attempt", async () => {
	const first = await load();
	void first.account.signInToAccount();
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	const stored = secure.get("ao.account.signInAttempts")!;

	vi.resetModules();
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable"));
	redirectSystemPath({ path: callback(state), initial: true });
	await flush();
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed" });
	expect(secure.get("ao.account.signInAttempts")).toBe(stored);
	expect(exchanges).toHaveLength(0);
});

it.each([true, false])("leaves a signed-in phone alone when an old callback's attempt can't be read (cold: %s)", async (initial) => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, refreshToken: "old", clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X" }));
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable"));
	redirectSystemPath({ path: callback("old"), initial });
	await flush();
	await account.loadAccountState();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
});

it("keeps the expired account on a cold start's unreadable attempt", async () => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X", expired: true }));
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable"));
	redirectSystemPath({ path: callback("old"), initial: true });
	await flush();
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed", account: PERSON });
});

it("leaves a sign-in started during a cold start's session read alone", async () => {
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable"));
	const read = deferred<void>();
	gates.read = read.promise;
	redirectSystemPath({ path: callback("old"), initial: true });
	await flush();
	const signingIn = track(account.signInToAccount());
	read.resolve();
	await flush();
	expect(signingIn.state).toBe("pending");
	expect(account.getAccountState()).toMatchObject({ kind: "signing-in" });
});

it.each([true, false])("lets a startup load supply the account after a cold read failure (expired: %s)", async (expired) => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X", ...(expired ? { expired: true } : { refreshToken: "old" }) }));
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable")).mockRejectedValueOnce(new Error("Keystore unavailable"));
	redirectSystemPath({ path: callback("old"), initial: true });
	await flush();
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed" });
	await account.loadAccountState();
	expect(account.getAccountState()).toMatchObject({ kind: expired ? "sign-in-failed" : "signed-in", account: PERSON });
});

it("keeps a session startup loaded while a cold callback's own reads fail", async () => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, refreshToken: "old", clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X" }));
	const { account, redirectSystemPath } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	const probe = deferred<void>();
	vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable")).mockImplementationOnce(async () => { await probe.promise; throw new Error("Keystore unavailable"); });
	redirectSystemPath({ path: callback("old"), initial: true });
	await flush();
	await account.loadAccountState();
	probe.resolve();
	await flush();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
});

it.each([true, false])("tells listeners about a session found at startup only after another load failed (failed: %s)", async (failed) => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, refreshToken: "old", clientId: "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X" }));
	const { account } = await load();
	const { getItemAsync } = await import("expo-secure-store");
	const changed = vi.fn();
	account.onAccountChange(changed);
	const read = deferred<void>();
	vi.mocked(getItemAsync).mockImplementationOnce(async (key: string) => { await read.promise; return secure.get(key) ?? null; });
	const first = account.loadAccountState();
	if (failed) {
		vi.mocked(getItemAsync).mockRejectedValueOnce(new Error("Keystore unavailable"));
		await expect(account.loadAccountState()).rejects.toThrow("Keystore unavailable");
	}
	read.resolve();
	expect(await first).toEqual({ kind: "signed-in", account: PERSON });
	expect(changed.mock.calls).toEqual(failed ? [[PERSON, undefined]] : []);
	await account.loadAccountState();
	expect(changed).toHaveBeenCalledTimes(failed ? 1 : 0);
});

// ---- Review: attempt clocks, iOS at launch, unknown callbacks ----------------

// Taking an attempt back up (Sign in after a cancel, or Continue) starts its
// 15 minutes again: an email code finished just after the first 15 still signs in.
describe("an attempt taken back up", () => {
	afterEach(() => { vi.useRealTimers(); });

	it("signs in after a cancel and a re-open that cross the first 15 minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
		const { account, redirectSystemPath } = await load();
		void account.signInToAccount();
		await flush();
		const state = opened().at(-1)!.searchParams.get("state")!;
		vi.setSystemTime(new Date("2026-12-01T10:14:00Z"));
		await account.cancelSignIn();
		const again = track(account.signInToAccount());
		await flush();
		expect(opened().at(-1)!.searchParams.get("state")).toBe(state);
		vi.setSystemTime(new Date("2026-12-01T10:16:00Z"));
		redirectSystemPath({ path: callback(state), initial: false });
		await flush();
		expect(again).toMatchObject({ state: "resolved", value: PERSON });
	});

	it("signs in after Continue crosses the first 15 minutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
		const { account, redirectSystemPath } = await load();
		const signingIn = track(account.signInToAccount());
		await flush();
		const state = opened().at(-1)!.searchParams.get("state")!;
		vi.setSystemTime(new Date("2026-12-01T10:14:00Z"));
		void account.signInToAccount({ resume: true });
		await flush();
		vi.setSystemTime(new Date("2026-12-01T10:16:00Z"));
		redirectSystemPath({ path: callback(state), initial: false });
		await flush();
		expect(signingIn).toMatchObject({ state: "resolved", value: PERSON });
	});
});

// An iOS auth session can't outlive the app: an attempt left by one that was
// killed with the sheet open is not a sign-in waiting in the browser.
it("does not reopen iOS as waiting for the browser after the app was killed mid sign-in", async () => {
	platform.OS = "ios";
	{
		browser.openAuthSessionAsync.mockImplementationOnce(() => new Promise(() => {}));
		const { account } = await load();
		void account.signInToAccount();
		await flush();
	}
	vi.resetModules();
	const { account } = await load();
	await expect(account.loadAccountState()).resolves.toEqual({ kind: "signed-out" });
});

// A callback no attempt knows (another app firing the scheme, a long-expired
// tab) says the sign-in didn't finish, but leaves the live attempt: its tab
// can still finish it.
it("keeps the live attempt when an unknown callback fails the sign-in", async () => {
	const { account, redirectSystemPath } = await load();
	const first = track(account.signInToAccount());
	await flush();
	const state = opened().at(-1)!.searchParams.get("state")!;
	redirectSystemPath({ path: callback("someone-else"), initial: false });
	await flush();
	expect(first.state).toBe("rejected");
	expect(account.getAccountState().kind).toBe("sign-in-failed");
	redirectSystemPath({ path: callback(state), initial: false });
	await flush();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(exchanges).toHaveLength(1);
});
