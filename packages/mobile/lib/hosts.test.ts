import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Endpoint } from "./endpoints";

const plain = new Map<string, string>();
const secure = new Map<string, string>();

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: vi.fn(async (k: string) => plain.get(k) ?? null),
		setItem: vi.fn(async (k: string, v: string) => void plain.set(k, v)),
		removeItem: vi.fn(async (k: string) => void plain.delete(k)),
	},
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(async (k: string) => secure.get(k) ?? null),
	setItemAsync: vi.fn(async (k: string, v: string) => void secure.set(k, v)),
	deleteItemAsync: vi.fn(async (k: string) => void secure.delete(k)),
}));

const lan = (host: string): Endpoint => ({ kind: "lan", host, port: 3011, secure: false });

async function mod() {
	return await import("./hosts");
}

describe("host store", () => {
	beforeEach(() => {
		plain.clear();
		secure.clear();
		vi.resetModules();
	});

	it("saves a host and reads it back", async () => {
		const { saveHost, loadHosts } = await mod();
		await saveHost({
			id: "h_one",
			name: "prasad-mbp",
			platform: "darwin",
			endpoints: [lan("192.168.1.42")],
			token: "pw",
			lastConnected: 1,
		});

		const got = await loadHosts();
		expect(got).toHaveLength(1);
		expect(got[0].id).toBe("h_one");
		expect(got[0].endpoints).toEqual([lan("192.168.1.42")]);
	});

	// The whole point of the workstream: more than one machine.
	it("keeps several machines, most recently connected first", async () => {
		const { saveHost, loadHosts } = await mod();
		await saveHost({ id: "h_old", name: "a", platform: "linux", endpoints: [], token: "", lastConnected: 10 });
		await saveHost({ id: "h_new", name: "b", platform: "darwin", endpoints: [], token: "", lastConnected: 99 });

		const got = await loadHosts();
		expect(got.map((h) => h.id)).toEqual(["h_new", "h_old"]);
	});

	it("does not restart another live connection for a recency-only write", async () => {
		const { sameHostConnections } = await mod();
		const original = { id: "b", name: "B", platform: "linux", endpoints: [lan("host-b")], token: "pw", lastConnected: 1 };
		expect(sameHostConnections([original], [{ ...original, lastConnected: 2 }])).toBe(true);
		expect(sameHostConnections([original], [{ ...original, endpoints: [lan("new-host-b")] }])).toBe(false);
		expect(sameHostConnections([original], [{ ...original, appearance: { symbol: "cloud" } }])).toBe(false);
	});

	it("keeps simultaneous endpoint updates from different machines", async () => {
		const { saveHost, updateHostEndpoints, touchHost, loadHosts } = await mod();
		await saveHost({ id: "a", name: "A", platform: "linux", endpoints: [lan("old-a")], token: "", lastConnected: 1 });
		await saveHost({ id: "b", name: "B", platform: "linux", endpoints: [lan("old-b")], token: "", lastConnected: 1 });
		const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
		const delayedRead = vi.spyOn(AsyncStorage, "getItem").mockImplementation(async (key: string) => {
			const value = plain.get(key) ?? null;
			await new Promise((resolve) => setTimeout(resolve, 1));
			return value;
		});
		try {
			await Promise.all([updateHostEndpoints("a", [lan("new-a")]), touchHost("b", 77)]);
			const hosts = await loadHosts();
			expect(hosts.find((host) => host.id === "a")?.endpoints).toEqual([lan("new-a")]);
			expect(hosts.find((host) => host.id === "b")?.lastConnected).toBe(77);
		} finally {
			delayedRead.mockRestore();
		}
	});

	it("replaces a host rather than duplicating it on re-pair", async () => {
		const { saveHost, loadHosts } = await mod();
		await saveHost({ id: "h_one", name: "before", platform: "darwin", endpoints: [], token: "", lastConnected: 1 });
		await saveHost({ id: "h_one", name: "after", platform: "darwin", endpoints: [], token: "", lastConnected: 2 });

		const got = await loadHosts();
		expect(got).toHaveLength(1);
		expect(got[0].name).toBe("after");
	});

	it("renames a machine without changing its endpoint or credential", async () => {
		const { saveHost, renameHeldHost, loadHosts } = await mod();
		await saveHost({ id: "h_one", name: "old", platform: "linux", endpoints: [lan("host")], token: "secret", lastConnected: 1 });
		await renameHeldHost({ id: "h_one" }, " AzureLinux ");
		expect((await loadHosts())[0]).toEqual(expect.objectContaining({ name: "AzureLinux", endpoints: [lan("host")], token: "secret" }));
	});

	it("persists a machine appearance without changing its connection or credential", async () => {
		const { saveHost, updateHostAppearance, loadHosts } = await mod();
		await saveHost({ id: "h_one", name: "Studio Mac", platform: "darwin", endpoints: [lan("host")], token: "secret", lastConnected: 1 });

		await updateHostAppearance("h_one", { symbol: "server" });

		expect((await loadHosts())[0]).toEqual(expect.objectContaining({
			appearance: { symbol: "server" },
			endpoints: [lan("host")],
			token: "secret",
		}));
	});

	// The connection token authorises terminal input, spawns and PR actions. It
	// must never reach AsyncStorage, which is plaintext in the app sandbox.
	it("keeps the token out of plaintext storage", async () => {
		const { saveHost } = await mod();
		await saveHost({
			id: "h_one", name: "a", platform: "darwin",
			endpoints: [], token: "super-secret", lastConnected: 1,
		});

		const plaintext = JSON.stringify([...plain.values()]);
		expect(plaintext).not.toContain("super-secret");
		expect([...secure.values()]).toContain("super-secret");
	});

	it("forgets both tiers when a machine is removed", async () => {
		const { saveHost, removeHost, loadHosts } = await mod();
		await saveHost({
			id: "h_one", name: "a", platform: "darwin",
			endpoints: [], token: "super-secret", lastConnected: 1,
		});

		await removeHost("h_one");

		expect(await loadHosts()).toHaveLength(0);
		// Leaving the token behind would silently resurrect it on a later re-pair.
		expect([...secure.values()]).not.toContain("super-secret");
	});

	// Endpoints are refreshed on every successful connect, which is what makes a
	// rotated tunnel hostname or a new LAN address self-heal.
	it("refreshes a host's endpoints without touching its token", async () => {
		const { saveHost, updateHostEndpoints, loadHosts } = await mod();
		await saveHost({
			id: "h_one", name: "a", platform: "darwin",
			endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1,
		});

		await updateHostEndpoints("h_one", [lan("10.0.0.5")]);

		const got = await loadHosts();
		expect(got[0].endpoints).toEqual([lan("10.0.0.5")]);
		expect(got[0].token).toBe("pw");
	});

	it("skips a refresh that read an older revision than the endpoints now stored", async () => {
		const { saveHost, updateHostEndpoints, hostEndpointRevision, loadHosts } = await mod();
		await saveHost({
			id: "h_one", name: "a", platform: "darwin",
			endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1,
		});
		const slowRefreshRead = hostEndpointRevision("h_one");
		await updateHostEndpoints("h_one", [lan("10.0.0.5")], hostEndpointRevision("h_one"));
		await updateHostEndpoints("h_one", [lan("10.0.0.9")], slowRefreshRead);

		expect((await loadHosts())[0].endpoints).toEqual([lan("10.0.0.5")]);
	});

	it("hands back the endpoint revision each host was read at", async () => {
		const { saveHost, updateHostEndpoints, endpointRevisionOf, findHost } = await mod();
		await saveHost({
			id: "h_one", name: "a", platform: "darwin",
			endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1,
		});
		const before = (await findHost("h_one"))!;
		await updateHostEndpoints("h_one", [lan("10.0.0.5")]);
		const after = (await findHost("h_one"))!;
		expect(endpointRevisionOf(after)).toBe(endpointRevisionOf(before)! + 1);
		// A refresh merged into the older snapshot is not saved over the newer list.
		await updateHostEndpoints("h_one", [lan("10.0.0.9")], endpointRevisionOf(before));
		expect((await findHost("h_one"))!.endpoints).toEqual([lan("10.0.0.5")]);
	});

	it("does not let a refresh read before a re-pair save over its endpoints", async () => {
		const { saveHost, updateHostEndpoints, endpointRevisionOf, findHost } = await mod();
		const paired = { id: "h_one", name: "a", platform: "darwin" as const, endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1 };
		await saveHost(paired);
		const before = (await findHost("h_one"))!;
		await saveHost({ ...paired, endpoints: [lan("10.0.0.5")] });
		await updateHostEndpoints("h_one", [lan("10.0.0.9")], endpointRevisionOf(before));
		expect((await findHost("h_one"))!.endpoints).toEqual([lan("10.0.0.5")]);
	});

	it("keeps every paired host available for explicit removal", async () => {
		const { saveHost, loadHosts } = await mod();
		for (let i = 0; i < 15; i++) {
			await saveHost({
				id: `h_${i}`, name: `m${i}`, platform: "darwin",
				endpoints: [], token: `pw-${i}`, lastConnected: i,
			});
		}

		const got = await loadHosts();
		expect(got).toHaveLength(15);
		expect(got[0].id).toBe("h_14");
		expect(got[14]).toMatchObject({ id: "h_0", token: "pw-0" });
	});

	it("survives corrupted storage instead of crashing the app", async () => {
		plain.set("ao.hosts", "{not json");
		const { loadHosts } = await mod();
		expect(await loadHosts()).toEqual([]);
	});
});

describe("migration from the single-server config", () => {
	beforeEach(() => {
		plain.clear();
		secure.clear();
		vi.resetModules();
	});

	// Anyone upgrading has one paired machine stored the old way. Losing it
	// would silently unpair every existing user.
	it("carries an existing pairing across the upgrade", async () => {
		plain.set(
			"ao.serverConfig",
			JSON.stringify({ host: "192.168.1.42", httpPort: "3011", muxPort: "14801", secure: false }),
		);
		secure.set("ao.serverPassword", "legacy-pw");

		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();

		const got = await loadHosts();
		expect(got).toHaveLength(1);
		expect(got[0].endpoints).toEqual([
			{ kind: "lan", host: "192.168.1.42", port: 3011, secure: false },
		]);
		expect(got[0].token).toBe("legacy-pw");
	});

	// Builds older still kept the password inside the AsyncStorage config blob;
	// loadConfig() is what moves it into SecureStore, and that runs *after* this
	// migration. Reading SecureStore alone left those users with an empty token
	// and a machine they could not authenticate to.
	it("takes the password from the legacy blob when SecureStore has none", async () => {
		plain.set(
			"ao.serverConfig",
			JSON.stringify({ host: "192.168.1.42", httpPort: "3011", password: "blob-pw" }),
		);

		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();

		expect((await loadHosts())[0].token).toBe("blob-pw");
	});

	// SecureStore is the newer home for it, so it wins where both exist.
	it("prefers the SecureStore password over the legacy blob", async () => {
		plain.set(
			"ao.serverConfig",
			JSON.stringify({ host: "192.168.1.42", httpPort: "3011", password: "blob-pw" }),
		);
		secure.set("ao.serverPassword", "secure-pw");

		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();

		expect((await loadHosts())[0].token).toBe("secure-pw");
	});

	// The old config carries no host id — the daemon issues those, and this
	// pairing predates them. The migrated machine therefore starts unverified
	// and adopts its identity on the first successful connect.
	it("leaves the migrated machine without an identity until it connects", async () => {
		plain.set("ao.serverConfig", JSON.stringify({ host: "192.168.1.42", httpPort: "3011" }));
		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();

		expect((await loadHosts())[0].id).toBe("");
	});

	it("preserves a TLS pairing as a secure endpoint", async () => {
		plain.set(
			"ao.serverConfig",
			JSON.stringify({ host: "mbp.tail1234.ts.net", httpPort: "443", secure: true }),
		);
		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();

		expect((await loadHosts())[0].endpoints[0]).toEqual({
			kind: "tailscale",
			host: "mbp.tail1234.ts.net",
			port: 443,
			secure: true,
		});
	});

	it("is a no-op when there is nothing to migrate", async () => {
		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();
		expect(await loadHosts()).toEqual([]);
	});

	// Running twice must not produce two copies of the same machine.
	it("is idempotent", async () => {
		plain.set("ao.serverConfig", JSON.stringify({ host: "192.168.1.42", httpPort: "3011" }));
		const { migrateLegacyConfig, loadHosts } = await mod();
		await migrateLegacyConfig();
		await migrateLegacyConfig();

		expect(await loadHosts()).toHaveLength(1);
	});

	it("does not migrate over an already-populated host list", async () => {
		plain.set("ao.serverConfig", JSON.stringify({ host: "192.168.1.42", httpPort: "3011" }));
		const { saveHost, migrateLegacyConfig, loadHosts } = await mod();
		await saveHost({
			id: "h_real", name: "a", platform: "darwin",
			endpoints: [], token: "", lastConnected: 5,
		});

		await migrateLegacyConfig();

		const got = await loadHosts();
		expect(got).toHaveLength(1);
		expect(got[0].id).toBe("h_real");
	});
});

describe("adopting an identity", () => {
	beforeEach(() => {
		plain.clear();
		secure.clear();
		vi.resetModules();
	});

	// A machine migrated from the single-server config connects once with no id
	// and learns one. Its token has to move with it, or the next connect finds
	// a machine it cannot authenticate to.
	it("rekeys a migrated machine and carries its token across", async () => {
		const { saveHost, adoptHostIdentity, loadHosts } = await mod();
		await saveHost({
			id: "", name: "192.168.1.42", platform: "",
			endpoints: [lan("192.168.1.42")], token: "legacy-pw", lastConnected: 1,
		});

		await adoptHostIdentity("", "h_learned");

		const got = await loadHosts();
		expect(got).toHaveLength(1);
		expect(got[0].id).toBe("h_learned");
		expect(got[0].token).toBe("legacy-pw");
	});

	// A page opened on the machine while it had no id still holds the empty one
	// after it connects; acting on it would forget or rename nothing.
	it("follows a machine from no id to the one it adopted", async () => {
		const { saveHost, adoptHostIdentity, loadHosts, followHostId } = await mod();
		await saveHost({
			id: "", name: "192.168.1.42", platform: "",
			endpoints: [lan("192.168.1.42")], token: "legacy-pw", lastConnected: 1,
		});
		const [held] = await loadHosts();
		expect(followHostId(held, await loadHosts())).toBe("");
		// Opened by its address, before any read: the machine without an id.
		expect(followHostId({ id: "" }, await loadHosts())).toBe("");

		await adoptHostIdentity("", "h_learned");

		expect(followHostId(held, await loadHosts())).toBe("h_learned");
		expect(followHostId({ id: "h_other" }, await loadHosts())).toBe("h_other");
	});

	// Connect manually saves another machine without an id when its identity
	// probe fails. A read of the first must never land on it, before or after
	// either adopts an id.
	it("never follows a machine to another one saved without an id", async () => {
		const { saveHost, adoptHostIdentity, loadHosts, followHostId } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1 });
		const [heldA] = await loadHosts();
		await adoptHostIdentity("", "h_a");
		await saveHost({ id: "", name: "B", platform: "", endpoints: [lan("192.168.1.50")], token: "pw2", lastConnected: 2 });
		const heldB = (await loadHosts()).find((host) => host.name === "B")!;

		expect(followHostId(heldA, await loadHosts())).toBe("h_a");
		expect(followHostId(heldB, await loadHosts())).toBe("");

		await adoptHostIdentity("", "h_b");

		expect(followHostId(heldA, await loadHosts())).toBe("h_a");
		expect(followHostId(heldB, await loadHosts())).toBe("h_b");
	});

	// Saving another machine without an id replaces the first: a read of the
	// first names no machine any more, rather than the one that replaced it.
	it("follows a machine replaced by another without an id to nothing", async () => {
		const { saveHost, loadHosts, followHostId, currentHost } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1 });
		const [heldA] = await loadHosts();
		await saveHost({ id: "", name: "B", platform: "", endpoints: [lan("192.168.1.50")], token: "pw2", lastConnected: 2 });

		expect(followHostId(heldA, await loadHosts())).toBeNull();
		expect(await currentHost(heldA)).toBeNull();
	});

	// An edit read the machine before it adopted an id, and saves after: it
	// lands on the adopted record instead of adding a second machine.
	it("saves an edit of a machine read without an id to the record it is now", async () => {
		const { saveHost, adoptHostIdentity, loadHosts, saveHeldHost, renameHeldHost, updateHeldHostAppearance } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1 });
		const [held] = await loadHosts();
		await adoptHostIdentity("", "h_a");

		expect(await saveHeldHost(held, { ...held, name: "Studio", endpoints: [lan("192.168.1.43")], token: "new-pw" })).toBe("h_a");
		expect(await renameHeldHost(held, "Studio Mac")).toBe("h_a");
		expect(await updateHeldHostAppearance(held, { symbol: "server" })).toBe("h_a");

		const hosts = await loadHosts();
		expect(hosts).toHaveLength(1);
		expect(hosts[0]).toMatchObject({ id: "h_a", name: "Studio Mac", endpoints: [lan("192.168.1.43")], token: "new-pw", appearance: { symbol: "server" }, unidentifiedKey: held.unidentifiedKey });
		expect(secure.has("ao.hostToken.")).toBe(false);
	});

	it("keeps a name the account changed while an address edit was checked, and marks a typed one in the same write", async () => {
		const { saveHost, loadHosts, saveHeldHost, renameHeldHost, updateHost } = await mod();
		await saveHost({ id: "h_a", name: "Studio", platform: "", endpoints: [lan("192.168.1.42")], token: "pw", lastConnected: 1, nameUnsentTo: "user-a" });
		const [held] = await loadHosts();
		await updateHost("h_a", () => ({ name: "Office", accountLabel: "Office", nameUnsentTo: undefined }));
		await saveHeldHost(held, { ...held, endpoints: [lan("192.168.1.43")] }, "user-a");
		let [saved] = await loadHosts();
		expect(saved).toMatchObject({ name: "Office", accountLabel: "Office", token: "pw", endpoints: [lan("192.168.1.43")] });
		expect(saved.nameUnsentTo).toBeUndefined();

		await saveHeldHost(held, { ...held, name: "Travel" }, "user-a");
		[saved] = await loadHosts();
		expect(saved).toMatchObject({ name: "Travel", accountLabel: "Office", nameUnsentTo: "user-a" });

		await updateHost("h_a", () => ({ nameUnsentTo: undefined }));
		await renameHeldHost(held, "Desk", "user-a");
		expect((await loadHosts())[0]).toMatchObject({ name: "Desk", nameUnsentTo: "user-a" });
	});

	// The machine adopts its id while an edit of it saves: the token the edit
	// saved must end up under the adopted id, not be moved over or deleted.
	it("keeps an edit's token when the machine adopts its id during the save", async () => {
		const { saveHost, adoptHostIdentity, loadHosts, saveHeldHost } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "old-pw", lastConnected: 1 });
		const [held] = await loadHosts();

		const [saved] = await Promise.all([
			saveHeldHost(held, { ...held, token: "new-pw", fallbackToken: "new-fallback" }),
			adoptHostIdentity("", "h_a"),
		]);

		expect(saved).not.toBeNull();
		const hosts = await loadHosts();
		expect(hosts).toHaveLength(1);
		expect(hosts[0]).toMatchObject({ id: "h_a", token: "new-pw", fallbackToken: "new-fallback" });
		expect(secure.has("ao.hostToken.")).toBe(false);
		expect(secure.has("ao.hostFallbackToken.")).toBe(false);
	});

	// An edit writes its credentials before the record. If the record write
	// fails, the machine keeps its old endpoint, so it must keep the old
	// credentials too, or it can't authenticate.
	it("restores a machine's credentials when saving an edit of it fails", async () => {
		const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
		const { saveHost, loadHosts, saveHeldHost } = await mod();
		await saveHost({ id: "h_a", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw-a", fallbackToken: "fallback-a", lastConnected: 1 });
		const [held] = await loadHosts();

		vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("storage full"));
		await expect(saveHeldHost(held, { ...held, endpoints: [lan("192.168.1.99")], token: "pw-b", fallbackToken: "fallback-b" })).rejects.toThrow("storage full");

		const [host] = await loadHosts();
		expect(host).toMatchObject({ id: "h_a", endpoints: [lan("192.168.1.42")], token: "pw-a", fallbackToken: "fallback-a" });
	});

	// The keystore can refuse a write: the token saved, then the fallback token
	// refused, must not leave the old endpoint with a new token.
	it("restores a machine's credentials when one credential write of an edit fails", async () => {
		const SecureStore = await import("expo-secure-store");
		const { saveHost, loadHosts, saveHeldHost } = await mod();
		await saveHost({ id: "h_a", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw-a", fallbackToken: "fallback-a", lastConnected: 1 });
		const [held] = await loadHosts();

		const write = vi.mocked(SecureStore.setItemAsync).getMockImplementation()!;
		vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => {
			if (key === "ao.hostFallbackToken.h_a" && value === "fallback-b") throw new Error("keychain locked");
			return write(key, value);
		});
		try {
			await expect(saveHeldHost(held, { ...held, endpoints: [lan("192.168.1.99")], token: "pw-b", fallbackToken: "fallback-b" })).rejects.toThrow("keychain locked");
		} finally {
			vi.mocked(SecureStore.setItemAsync).mockImplementation(write);
		}

		const [host] = await loadHosts();
		expect(host).toMatchObject({ id: "h_a", endpoints: [lan("192.168.1.42")], token: "pw-a", fallbackToken: "fallback-a" });
	});

	// A connect can save a new device token while an edit writes its
	// credentials. If that edit then rolls back, the newer token must survive.
	it("keeps a token saved during an edit that rolls back", async () => {
		const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
		const SecureStore = await import("expo-secure-store");
		const { saveHost, loadHosts, saveHeldHost, updateHostToken } = await mod();
		await saveHost({ id: "h_a", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw-a", lastConnected: 1 });
		const [held] = await loadHosts();

		let tokenUpdate: Promise<void> | undefined;
		const write = vi.mocked(SecureStore.setItemAsync).getMockImplementation()!;
		vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key: string, value: string) => {
			if (key === "ao.hostToken.h_a" && value === "pw-b") tokenUpdate ??= updateHostToken("h_a", "device-token");
			return write(key, value);
		});
		vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("storage full"));
		try {
			await expect(saveHeldHost(held, { ...held, token: "pw-b" })).rejects.toThrow("storage full");
			await tokenUpdate;
		} finally {
			vi.mocked(SecureStore.setItemAsync).mockImplementation(write);
		}

		const [host] = await loadHosts();
		expect(host.token).toBe("device-token");
	});

	// The adopted id is written to storage after the credentials are copied. If
	// that write fails the record still has no id, so its credentials must
	// still be under the empty id.
	it("keeps a machine's credentials when saving its adopted id fails", async () => {
		const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
		const { saveHost, adoptHostIdentity, loadHosts } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw", fallbackToken: "fallback", lastConnected: 1 });

		vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("storage full"));
		await expect(adoptHostIdentity("", "h_a")).rejects.toThrow("storage full");

		const hosts = await loadHosts();
		expect(hosts).toHaveLength(1);
		expect(hosts[0]).toMatchObject({ id: "", token: "pw", fallbackToken: "fallback" });
	});

	// Replaced by another machine saved without an id: an edit or a forget of
	// the first must leave that machine, and its token, alone.
	it("changes nothing for a machine read without an id once it was replaced", async () => {
		const { saveHost, loadHosts, saveHeldHost, renameHeldHost, removeHost } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw-a", lastConnected: 1 });
		const [heldA] = await loadHosts();
		await saveHost({ id: "", name: "B", platform: "", endpoints: [lan("192.168.1.50")], token: "pw-b", lastConnected: 2 });

		expect(await saveHeldHost(heldA, { ...heldA, name: "A2", token: "pw-a2" })).toBeNull();
		expect(await renameHeldHost(heldA, "A3")).toBeNull();
		await removeHost("", heldA.unidentifiedKey);

		const hosts = await loadHosts();
		expect(hosts).toHaveLength(1);
		expect(hosts[0]).toMatchObject({ id: "", name: "B", token: "pw-b" });
	});

	it("removes a machine without an id when it is the one read", async () => {
		const { saveHost, loadHosts, removeHost } = await mod();
		await saveHost({ id: "", name: "A", platform: "", endpoints: [lan("192.168.1.42")], token: "pw-a", lastConnected: 1 });
		const [held] = await loadHosts();
		await removeHost("", held.unidentifiedKey);
		expect(await loadHosts()).toEqual([]);
		expect(secure.has("ao.hostToken.")).toBe(false);
	});

	// The reported phone: a machine an older build saved without an id, and
	// without a key. It gets one on the first read, and keeps it.
	it("gives a machine an older build saved without an id a key that stays", async () => {
		plain.set("ao.hosts", JSON.stringify([{ id: "", name: "10.2.161.134", platform: "", endpoints: [lan("10.2.161.134")], lastConnected: 1 }]));
		const { loadHosts, adoptHostIdentity, currentHost } = await mod();
		const [first] = await loadHosts();
		expect(first.unidentifiedKey).toEqual(expect.any(String));
		expect((await loadHosts())[0].unidentifiedKey).toBe(first.unidentifiedKey);

		await adoptHostIdentity("", "h_learned");

		expect(await currentHost(first)).toMatchObject({ id: "h_learned", name: "10.2.161.134", unidentifiedKey: first.unidentifiedKey });
	});

	it("leaves an already-identified machine alone", async () => {
		const { saveHost, adoptHostIdentity, loadHosts } = await mod();
		await saveHost({
			id: "h_real", name: "a", platform: "darwin",
			endpoints: [], token: "pw", lastConnected: 1,
		});

		await adoptHostIdentity("h_real", "h_something_else");

		expect((await loadHosts())[0].id).toBe("h_real");
	});
})

// Which machine is "active" used to be emergent — loadHosts is ordered
// most-recent-first and callers took hosts[0]. That is why a manual connection
// snapped back to the previous machine on reload, and why forgetting a server
// left it reachable: nothing owned the selection, so nothing could change it.
describe("the active host", () => {
	beforeEach(() => {
		plain.clear();
		secure.clear();
		vi.resetModules();
	});

	const host = (id: string) => ({
		id,
		name: id,
		platform: "darwin",
		endpoints: [{ kind: "lan" as const, host: "192.168.1.42", port: 3011, secure: false }],
		token: `tok-${id}`,
		lastConnected: 1,
	});

	it("falls back to the most recent machine when nothing is selected", async () => {
		const { saveHost, activeHost } = await mod();
		await saveHost(host("a"));
		await saveHost(host("b"));

		expect((await activeHost())?.id).toBe("b");
	});

	it("keeps the fallback machine when a secondary board reconnects on resume", async () => {
		const { saveHost, activeHost } = await mod();
		const { startOtherHost } = await import("./otherHosts");
		const secondary = { ...host("a"), token: "aod_secondary" };
		await saveHost(secondary);
		await saveHost({ ...host("b"), lastConnected: 2 });
		expect((await activeHost())?.id).toBe("b");

		vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/identity")
			? { hostId: secondary.id, apiVersion: 1 }
			: { endpoints: secondary.endpoints, projects: [], sessions: [], notifications: [] }));
		const runner = startOtherHost(secondary, undefined, () => {});
		try {
			await runner.refresh();
			expect(runner.config?.hostId).toBe("a");
			expect((await activeHost())?.id).toBe("b");
		} finally {
			runner.stop();
			vi.unstubAllGlobals();
		}
	});

	it("honours an explicit selection over recency", async () => {
		const { saveHost, setActiveHost, activeHost } = await mod();
		await saveHost(host("a"));
		await saveHost(host("b"));

		await setActiveHost("a");

		expect((await activeHost())?.id).toBe("a");
	});

	it("reads active host metadata without opening the token store", async () => {
		const SecureStore = await import("expo-secure-store");
		const { saveHost, setActiveHost, activeHostMetadata } = await mod();
		await saveHost(host("a"));
		await setActiveHost("a");
		vi.mocked(SecureStore.getItemAsync).mockClear();

		const got = await activeHostMetadata();

		expect(got?.id).toBe("a");
		expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
	});

	// A selection pointing at a machine that has since been forgotten must not
	// strand the app with no host at all.
	it("falls back to recency when the selected machine is gone", async () => {
		const { saveHost, setActiveHost, removeHost, activeHost } = await mod();
		await saveHost(host("a"));
		await saveHost(host("b"));
		await setActiveHost("a");

		await removeHost("a");

		expect((await activeHost())?.id).toBe("b");
	});

	it("has no active host once every machine is forgotten", async () => {
		const { saveHost, removeHost, activeHost } = await mod();
		await saveHost(host("a"));
		await removeHost("a");

		expect(await activeHost()).toBeNull();
	});

	// Forgetting must take the credential with it, or the machine stays
	// reachable by anything that reads the token store.
	it("drops the token when a machine is forgotten", async () => {
		const { saveHost, removeHost } = await mod();
		await saveHost(host("a"));
		expect(secure.get("ao.hostToken.a")).toBe("tok-a");

		await removeHost("a");

		expect(secure.get("ao.hostToken.a")).toBeUndefined();
	});
});

describe("fallback token", () => {
	beforeEach(() => {
		plain.clear();
		secure.clear();
		vi.resetModules();
	});

	it("keeps the pairing password beside the device token, in the keystore only", async () => {
		const { saveHost, loadHosts, updateHostToken, removeHost } = await mod();
		await saveHost({ id: "a", name: "A", platform: "darwin", endpoints: [lan("192.168.1.2")], token: "aod_token", fallbackToken: "pairing1", lastConnected: 1 });

		expect((await loadHosts())[0]).toMatchObject({ token: "aod_token", fallbackToken: "pairing1" });
		expect(plain.get("ao.hosts")).not.toContain("pairing1");
		expect(secure.get("ao.hostFallbackToken.a")).toBe("pairing1");

		await updateHostToken("a", "pairing1");
		expect((await loadHosts())[0]).toMatchObject({ token: "pairing1" });
		expect((await loadHosts())[0].fallbackToken).toBeUndefined();
		await updateHostToken("a", "aod_next", "pairing1");
		expect((await loadHosts())[0]).toMatchObject({ token: "aod_next", fallbackToken: "pairing1" });

		await removeHost("a");
		expect(secure.get("ao.hostFallbackToken.a")).toBeUndefined();
	});
});
