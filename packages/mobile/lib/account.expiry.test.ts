import { afterEach, beforeEach, expect, it, vi } from "vitest";

// What happens to the signed-in account when WorkOS stops answering or stops
// accepting its refresh token: never a hang, and never a silent sign-out.

const secure = new Map<string, string>();
const browser = vi.hoisted(() => ({ openAuthSessionAsync: vi.fn() }));

vi.mock("expo-crypto", () => ({
	getRandomBytes: () => new Uint8Array(32).fill(7),
	digestStringAsync: async () => "YWJjZA==",
	CryptoDigestAlgorithm: { SHA256: "SHA-256" },
	CryptoEncoding: { BASE64: "base64" },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("expo-web-browser", () => browser);
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (key: string) => secure.get(key) ?? null),
	setItemAsync: vi.fn(async (key: string, value: string) => void secure.set(key, value)),
	deleteItemAsync: vi.fn(async (key: string) => void secure.delete(key)),
}));

import * as account from "./account";

const CLIENT = "client_01KZ3VRKTDKBZ3JA8AMKTF6W2X";
const PERSON = { id: "user_1", email: "person@example.com", name: "Ada Lovelace" };

function storeSession() {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, refreshToken: "rotating", clientId: CLIENT }));
}

/** A request that is never answered: it settles only when its signal aborts, as a real fetch does. */
function unanswered() {
	return vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
	}));
}

function refused(error: string) {
	return vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error }) }));
}

beforeEach(async () => {
	await account.signOutOfAccount();
	secure.clear();
	vi.unstubAllGlobals();
	browser.openAuthSessionAsync.mockReset().mockImplementation(async (authorizationUrl: string, redirectUrl: string) => {
		const state = new URL(authorizationUrl).searchParams.get("state");
		return { type: "success", url: `${redirectUrl}?code=once&state=${state}` };
	});
});
afterEach(() => { vi.useRealTimers(); });

// React Native's Android networking has no timeout of its own, so a refresh
// whose answer never comes used to wait forever, holding every account call
// behind it. WorkOS has already rotated the token by then, so it must fail as
// a transient error and leave the stored session for the next try.
it("gives up on a token refresh that is never answered and keeps the session", async () => {
	vi.useFakeTimers();
	storeSession();
	vi.stubGlobal("fetch", unanswered());
	let outcome: "pending" | "resolved" | "rejected" = "pending";
	void account.getAccountAccessToken().then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });
	await vi.advanceTimersByTimeAsync(60_000);
	expect(outcome).toBe("rejected");
	expect(JSON.parse(secure.get("ao.account.session") ?? "{}")).toMatchObject({ id: "user_1", refreshToken: "rotating" });
});

// invalid_grant means this phone's WorkOS session ended (expired, or its
// rotation was lost). The person and their machines stay, and the app asks
// them to sign in again instead of quietly showing a signed-out phone.
it("keeps the person as an expired session when WorkOS refuses the refresh token", async () => {
	storeSession();
	vi.stubGlobal("fetch", refused("invalid_grant"));
	await expect(account.getAccountAccessToken()).rejects.toThrow(/expired/i);
	const stored = JSON.parse(secure.get("ao.account.session") ?? "null") as Record<string, unknown> | null;
	expect(stored).toMatchObject({ id: "user_1", email: "person@example.com", name: "Ada Lovelace", expired: true });
	expect(stored).not.toHaveProperty("refreshToken");
	expect(account.getAccountState()).toEqual({ kind: "expired", account: PERSON });
	// No token can be had until the person signs in again.
	expect(await account.loadAccount()).toBeNull();
	await expect(account.getAccountAccessToken()).resolves.toBeNull();
});

it("reads an expired session back as expired after a restart", async () => {
	secure.set("ao.account.session", JSON.stringify({ ...PERSON, clientId: CLIENT, expired: true }));
	await expect(account.loadAccountState()).resolves.toEqual({ kind: "expired", account: PERSON });
});

it("leaves the expired state when the person signs in again", async () => {
	storeSession();
	vi.stubGlobal("fetch", refused("invalid_grant"));
	await account.getAccountAccessToken().catch(() => {});
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({
		user: { id: "user_1", email: "person@example.com", first_name: "Ada", last_name: "Lovelace" }, access_token: "access", refresh_token: "fresh",
	}) })));
	await expect(account.signInToAccount()).resolves.toEqual(PERSON);
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(JSON.parse(secure.get("ao.account.session") ?? "{}")).not.toHaveProperty("expired");
});

it("forgets an expired session on an explicit sign-out", async () => {
	storeSession();
	vi.stubGlobal("fetch", refused("invalid_grant"));
	await account.getAccountAccessToken().catch(() => {});
	await account.signOutOfAccount();
	expect(secure.has("ao.account.session")).toBe(false);
	expect(account.getAccountState()).toEqual({ kind: "signed-out" });
});

// A refusal for any other reason (a WorkOS outage, a bad request) says nothing
// about the session: it stays signed in for the next try.
it("stays signed in when a refresh fails for another reason", async () => {
	storeSession();
	await account.loadAccountState();
	vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
	await expect(account.getAccountAccessToken()).rejects.toThrow();
	expect(account.getAccountState()).toEqual({ kind: "signed-in", account: PERSON });
	expect(JSON.parse(secure.get("ao.account.session") ?? "{}")).toMatchObject({ refreshToken: "rotating" });
});

// The code exchange after the browser is the user's own action: it must end.
it("gives up on a sign-in whose code exchange is never answered", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", unanswered());
	let outcome: "pending" | "resolved" | "rejected" = "pending";
	void account.signInToAccount().then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });
	await vi.advanceTimersByTimeAsync(60_000);
	expect(outcome).toBe("rejected");
	// Said, with the way to try again, rather than quietly back to signed out.
	expect(account.getAccountState()).toMatchObject({ kind: "sign-in-failed", message: expect.stringMatching(/timed out/) });
});
