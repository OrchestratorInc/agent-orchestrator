import AsyncStorage from "@react-native-async-storage/async-storage";
import { AoError } from "../../shared/telemetry/ao-error";
import * as SecureStore from "expo-secure-store";
import type { Endpoint } from "./endpoints";
import type { MachineAppearance } from "./machineAppearance";
import { clearConfig, loadConfig, saveConfig, type ServerConfig } from "./config";
import { pairSavedChatMachines, savedConversationMachines } from "./chat/savedChatMachines";
import { forgetOrchestratorMode } from "./orchestratorMode";

/**
 * A paired machine.
 *
 * Endpoints are a list because the phone races them, and they are refreshed on
 * every successful connect — that is what lets a rotated tunnel hostname or a
 * new LAN address heal itself without the user re-pairing.
 */
export type Host = {
	/** Stable, daemon-issued. Every probe answer is checked against this before
	 * the endpoint is trusted or the token is presented. */
	id: string;
	/** Hostname by default; the user can rename it. */
	name: string;
	/** Phone-local visual identity used to distinguish machines in fleet views. */
	appearance?: MachineAppearance;
	platform: string;
	endpoints: Endpoint[];
	/** Connection token. Lives in the device keystore, never in AsyncStorage. */
	token: string;
	/** The pairing password swapped for the token, used again if the machine forgets the token. Keystore only. */
	fallbackToken?: string;
	lastConnected: number;
	/** Present only for a machine discovered through AO Cloud. */
	accountUserId?: string;
	/** The account's label for the machine at the last sync. A different label
	 * is a rename made elsewhere, and replaces `name`. */
	accountLabel?: string;
	/** The account that `name`, chosen on this phone, still has to be sent to. */
	nameUnsentTo?: string;
	/** Phone-local, for a machine saved without an id. It stays when the machine
	 * adopts one (adoptHostIdentity), so a page or action that read the machine
	 * before can tell it from another machine saved without an id since. */
	unidentifiedKey?: string;
};

/** activeHost() uses explicit selection or the most recent machine. */

/** Ignore recency-only writes so another host reconnecting does not restart live connections. */
export function sameHostConnections(left: Host[], right: Host[]): boolean {
	const connectionFields = (hosts: Host[]) => hosts.map(({ id, name, appearance, platform, endpoints, token, accountUserId }) => [id, name, appearance, platform, endpoints, token, accountUserId]);
	return JSON.stringify(connectionFields(left)) === JSON.stringify(connectionFields(right));
}

const HOSTS_KEY = "ao.hosts";
const ACTIVE_HOST_KEY = "ao.activeHost";
const tokenKey = (id: string) => `ao.hostToken.${id}`;
const fallbackTokenKey = (id: string) => `ao.hostFallbackToken.${id}`;

async function writeSecret(key: string, value: string | undefined): Promise<void> {
	if (value) await SecureStore.setItemAsync(key, value);
	else await SecureStore.deleteItemAsync(key);
}

/** What is written to AsyncStorage: everything except the tokens. */
export type HostMetadata = Omit<Host, "token" | "fallbackToken">;
type StoredHost = HostMetadata;
export type HostNaming = Pick<Host, "name" | "accountLabel" | "nameUnsentTo">;

function isStoredHost(v: unknown): v is StoredHost {
	if (typeof v !== "object" || v === null) return false;
	const h = v as Record<string, unknown>;
	// An empty id is valid: a machine migrated from the single-server config has
	// not been issued one yet and adopts it on first connect.
	return typeof h.id === "string" && Array.isArray(h.endpoints);
}

async function readStored(): Promise<StoredHost[]> {
	try {
		const raw = await AsyncStorage.getItem(HOSTS_KEY);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(isStoredHost);
	} catch {
		// Corrupted storage must not brick the app; the user re-pairs instead.
		return [];
	}
}

function sortHosts(hosts: StoredHost[]): StoredHost[] {
	return [...hosts].sort((a, b) => b.lastConnected - a.lastConnected);
}

async function writeStored(hosts: StoredHost[]): Promise<void> {
	await AsyncStorage.setItem(HOSTS_KEY, JSON.stringify(sortHosts(hosts)));
}

// Several hosts can reconnect together. Serialize read-modify-write so one
// host's endpoint refresh cannot overwrite another's update.
let pendingWrite: Promise<void> = Promise.resolve();
function mutateStored(
	change: (hosts: StoredHost[]) => StoredHost[] | Promise<StoredHost[]>,
	afterWrite?: () => void | Promise<void>,
	// Undoes what `change` did outside the list (credentials) when `change`
	// itself or the list write fails, still inside the serialized step.
	onWriteFailed?: () => Promise<void>,
): Promise<void> {
	const write = pendingWrite.then(async () => {
		try {
			await writeStored(await change(await readStored()));
		} catch (error) {
			await onWriteFailed?.();
			throw error;
		}
		await afterWrite?.();
	});
	pendingWrite = write.then(() => {}, () => {});
	return write;
}

const newUnidentifiedKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** Every paired machine, most recently connected first. */
export async function loadHosts(): Promise<Host[]> {
	let stored = sortHosts(await readStored());
	// A machine an older build saved without an id has no key yet: give it one
	// that stays, so every read describes it the same way.
	if (stored.some((h) => h.id === "" && !h.unidentifiedKey)) {
		await mutateStored((current) => current.map((h) => h.id === "" && !h.unidentifiedKey ? { ...h, unidentifiedKey: newUnidentifiedKey() } : h));
		stored = sortHosts(await readStored());
	}
	// Taken with the list it describes, before the keystore reads below can
	// let another save land.
	const revisions = new Map(stored.map((h) => [h.id, hostEndpointRevision(h.id)]));
	return Promise.all(
		stored.map(async (h) => {
			const fallbackToken = await SecureStore.getItemAsync(fallbackTokenKey(h.id));
			const host: Host = {
				...h,
				token: (await SecureStore.getItemAsync(tokenKey(h.id))) ?? "",
				...(fallbackToken ? { fallbackToken } : {}),
			};
			snapshotRevisions.set(host, revisions.get(h.id) ?? 0);
			return host;
		}),
	);
}

/** One machine by id, or null. */
export async function findHost(id: string): Promise<Host | null> {
	return (await loadHosts()).find((h) => h.id === id) ?? null;
}

/** Adds or replaces a machine. Re-pairing the same machine updates it in place
 * rather than adding a second entry for it. `naming` decides the name fields
 * from the record as saved now, so a rename made since `host` was read is kept. */
export async function saveHost(host: Host, naming?: (saved: HostMetadata | undefined) => HostNaming): Promise<void> {
	const { token, fallbackToken, ...saved } = host;
	const rest = saved.id === "" && !saved.unidentifiedKey ? { ...saved, unidentifiedKey: newUnidentifiedKey() } : saved;
	// Its endpoints are replaced too: a refresh that read the list before must not save over them.
	await mutateStored(
		(stored) => [{ ...rest, ...naming?.(stored.find((h) => h.id === host.id)) }, ...stored.filter((h) => h.id !== host.id)],
		() => { endpointRevisions.set(host.id, hostEndpointRevision(host.id) + 1); },
	);
	await writeSecret(tokenKey(host.id), token);
	await writeSecret(fallbackTokenKey(host.id), fallbackToken);
	// Paired (again): its chats may be saved on the phone, even if it was forgotten before.
	pairSavedChatMachines(savedConversationMachines(host));
}

/** Changes a saved machine's record as it is now, leaving its credentials and its other fields alone. */
export async function updateHost(id: string, change: (saved: HostMetadata) => Partial<HostMetadata>): Promise<void> {
	let moved = false;
	await mutateStored((stored) => stored.map((host) => {
		if (host.id !== id) return host;
		const next = { ...host, ...change(host) };
		moved = JSON.stringify(next.endpoints) !== JSON.stringify(host.endpoints);
		return next;
	}), () => { if (moved) endpointRevisions.set(id, hostEndpointRevision(id) + 1); });
}

/** Queued with the other credential writes: an edit rolling back its own
 * credentials can't restore an older token over this one. */
export function updateHostToken(id: string, token: string, fallbackToken?: string): Promise<void> {
	const write = pendingWrite.then(async () => {
		await writeSecret(tokenKey(id), token);
		await writeSecret(fallbackTokenKey(id), fallbackToken);
	});
	pendingWrite = write.then(() => {}, () => {});
	return write;
}

/** Change only the phone-local visual identity for a paired machine. */
export async function updateHostAppearance(id: string, appearance: MachineAppearance): Promise<void> {
	await mutateStored((stored) => stored.map((host) => host.id === id ? { ...host, appearance } : host));
}

/**
 * Replaces a machine's endpoint list, leaving its token alone.
 *
 * Called after every successful connect with whatever the daemon now
 * advertises, so a rotated tunnel hostname or a changed LAN address is picked
 * up without the user doing anything.
 */
export async function updateHostEndpoints(id: string, endpoints: Endpoint[], unchangedSince?: number): Promise<void> {
	let saved = false;
	// The revision is counted once the list is on the phone, so a read in
	// between still pairs the old list with the old revision.
	await mutateStored((stored) => {
		// Checked inside the serialized write, so no other save can land between
		// the check and this one.
		if (unchangedSince !== undefined && hostEndpointRevision(id) !== unchangedSince) return stored;
		saved = true;
		return stored.map((h) => (h.id === id ? { ...h, endpoints } : h));
	}, () => { if (saved) endpointRevisions.set(id, hostEndpointRevision(id) + 1); });
}

const endpointRevisions = new Map<string, number>();
const snapshotRevisions = new WeakMap<Host, number>();

/** The endpoint revision a host from loadHosts/findHost was read at. */
export function endpointRevisionOf(host: Host): number | undefined {
	return snapshotRevisions.get(host);
}

/**
 * Counts the endpoint saves for a machine in this process. A refresh that read
 * the stored list at revision N saves only while it is still N, so a slow
 * refresh cannot replace a list a later connection already saved (a rotated
 * tunnel address above all).
 */
export function hostEndpointRevision(id: string): number {
	return endpointRevisions.get(id) ?? 0;
}

/** Records a successful connection, so the list orders by recency. */
export async function touchHost(id: string, at: number = Date.now()): Promise<void> {
	await mutateStored((stored) => stored.map((h) => (h.id === id ? { ...h, lastConnected: at } : h)));
}

/**
 * Forgets a machine.
 *
 * Both tiers are cleared: wiping only the AsyncStorage entry would leave the
 * token in the keystore, and a later re-pair of the same machine would silently
 * resurrect it.
 */
/**
 * The machine the app is talking to.
 *
 * Selection used to be emergent: loadHosts is ordered most-recent-first and
 * callers took the head. Nothing owned it, so nothing could change it — which
 * is why a manual connection snapped back to the previous machine on reload,
 * and why forgetting a server left it reachable.
 *
 * Recency remains the fallback, so a first pairing needs no explicit selection
 * and a stale pointer cannot strand the app with no host at all.
 */
export async function activeHost(): Promise<Host | null> {
	const host = await activeHostMetadata();
	if (!host) return null;
	return { ...host, token: (await SecureStore.getItemAsync(tokenKey(host.id))) ?? "" };
}

/** The selected machine without opening the token store. Cleanup uses this so
 * a keychain read failure cannot prevent the user from forgetting a server. */
export async function activeHostMetadata(): Promise<HostMetadata | null> {
	const hosts = sortHosts(await readStored());
	if (hosts.length === 0) return null;
	const selected = await AsyncStorage.getItem(ACTIVE_HOST_KEY);
	return hosts.find((h) => h.id === selected) ?? hosts[0];
}

/** Point the app at a machine, overriding recency until it changes again. */
export async function setActiveHost(id: string): Promise<void> {
	await AsyncStorage.setItem(ACTIVE_HOST_KEY, id);
}

export async function clearActiveHost(): Promise<void> {
	await AsyncStorage.removeItem(ACTIVE_HOST_KEY);
}

/**
 * Forgets a machine's record and token. For a machine read without an id, pass
 * its unidentified key: another machine saved without an id since, which took
 * the empty id, is left alone.
 */
export async function removeHost(id: string, unidentifiedKey?: string): Promise<void> {
	let removed = true;
	await mutateStored(async (stored) => {
		if (id === "" && unidentifiedKey !== undefined && !stored.some((item) => item.id === "" && item.unidentifiedKey === unidentifiedKey)) {
			removed = false;
			return stored;
		}
		const host = stored.find((item) => item.id === id);
		const cached = await loadConfig();
		// Config also feeds legacy migration. Clear it in the same local queue
		// as connection persistence so a late network result cannot restore it.
		if (cached.hostId === id || (host && !cached.hostId && host.endpoints.some((address) =>
			address.host === cached.host && String(address.port) === cached.httpPort && address.secure === !!cached.secure))) await clearConfig();
		return stored.filter((h) => h.id !== id);
	});
	if (!removed) return;
	await SecureStore.deleteItemAsync(tokenKey(id));
	await SecureStore.deleteItemAsync(fallbackTokenKey(id));
	forgetOrchestratorMode(id);
	// A pointer at a machine that no longer exists would resolve to nothing;
	// clearing it falls back to recency instead.
	if ((await AsyncStorage.getItem(ACTIVE_HOST_KEY)) === id) await clearActiveHost();
}

/** Commit a connection only while its pairing and credential are still current. */
export function persistResolvedConfig(config: ServerConfig): Promise<boolean> {
	const write = pendingWrite.then(async () => {
		const selected = await activeHost();
		if (!selected || selected.id !== config.hostId || selected.token !== config.password) return false;
		await saveConfig(config);
		return true;
	});
	pendingWrite = write.then(() => {}, () => {});
	return write;
}

const LEGACY_CONFIG_KEY = "ao.serverConfig";
const LEGACY_PASSWORD_KEY = "ao.serverPassword";

/**
 * Brings a pre-existing pairing forward into the host list.
 *
 * Every current user has exactly one machine stored the old way — a single
 * address, port, TLS flag and password. Skipping this would silently unpair all
 * of them on upgrade.
 *
 * The old config carries no host id, because the daemon only started issuing
 * them alongside the endpoint race. A migrated machine therefore starts with an
 * empty id and adopts one on its first successful connect. Until then its
 * identity cannot be verified — which is exactly how the app behaved before
 * this change, so nothing regresses, and it self-corrects after one connect.
 *
 * Idempotent, and it never runs over an existing list.
 */
/** The password older builds kept inside the AsyncStorage config blob. */
function legacyPassword(legacy: Record<string, unknown>): string {
	return typeof legacy.password === "string" ? legacy.password : "";
}

export async function migrateLegacyConfig(): Promise<void> {
	if ((await readStored()).length > 0) return;

	let legacy: Record<string, unknown>;
	try {
		const raw = await AsyncStorage.getItem(LEGACY_CONFIG_KEY);
		if (!raw) return;
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return;
		legacy = parsed as Record<string, unknown>;
	} catch {
		return;
	}

	const host = typeof legacy.host === "string" ? legacy.host.trim() : "";
	if (!host) return;

	const port = Number(legacy.httpPort) || 3011;
	const isSecure = legacy.secure === true;
	// A Tailscale pairing is the only way the old flow produced a TLS endpoint,
	// so secure implies the tailnet path; everything else was plain LAN.
	const kind = isSecure ? "tailscale" : "lan";

	await saveHost({
		id: "",
		name: host,
		platform: "",
		endpoints: [{ kind, host, port, secure: isSecure }],
		// SecureStore first, then the config blob. Builds older than the
		// SecureStore move kept the password inside ao.serverConfig, and the
		// code that relocates it (loadConfig) runs *after* this migration — so
		// reading SecureStore alone handed those users an empty token and a
		// machine they could not authenticate to.
		token: (await SecureStore.getItemAsync(LEGACY_PASSWORD_KEY)) || legacyPassword(legacy),
		lastConnected: Date.now(),
	});
}

/**
 * The id a machine read as `held` has now among the `stored` machines, or null
 * when it is no longer saved.
 *
 * A page or action can hold a machine read while it had no id; it adopts one
 * on its first connect (adoptHostIdentity). Acting on the empty id after that
 * forgets or renames nothing, and once another machine is saved without an id
 * (Connect manually does that when its identity probe fails), the empty id
 * names that machine instead. The machine's unidentified key tells them apart.
 */
export function followHostId(held: Pick<Host, "id" | "unidentifiedKey">, stored: readonly Pick<Host, "id" | "unidentifiedKey">[]): string | null {
	if (held.id !== "") return held.id;
	// Not read yet (a page opened by its address): the machine without an id.
	if (!held.unidentifiedKey) return stored.some((host) => host.id === "") ? "" : null;
	return stored.find((host) => host.unidentifiedKey === held.unidentifiedKey)?.id ?? null;
}

/** The machine as saved now, for one read before it adopted an id; null when it is no longer saved. */
export async function currentHost(host: Host): Promise<Host | null> {
	if (host.id !== "") return host;
	const stored = await loadHosts();
	const id = followHostId(host, stored);
	return id === null ? null : stored.find((candidate) => candidate.id === id) ?? null;
}

/**
 * Changes the record a machine read as `held` is now (see followHostId), inside
 * the serialized write, and no other record. The id it changed, or null when
 * that machine is no longer saved.
 */
async function changeHeldHost(held: Pick<Host, "id" | "unidentifiedKey">, change: (host: StoredHost) => StoredHost): Promise<string | null> {
	let id: string | null = null;
	await mutateStored((stored) => {
		const found = followHostId(held, stored);
		if (found === null || !stored.some((host) => host.id === found)) return stored;
		id = found;
		return stored.map((host) => host.id === found ? change(host) : host);
	});
	return id;
}

/**
 * Saves an edit of a machine read as `held` over the record it is now: one read
 * before it adopted an id lands on the adopted record, and one replaced by
 * another machine saved without an id changes nothing. A name the edit left
 * alone stays as saved now; a new one is marked for `accountId`. The id it
 * saved, or null.
 */
export async function saveHeldHost(held: Pick<Host, "id" | "name" | "unidentifiedKey">, edited: Host, accountId?: string): Promise<string | null> {
	const { token, fallbackToken, ...fields } = edited;
	let id: string | null = null;
	let previous: [string | undefined, string | undefined] | undefined;
	// The credentials are written in the same serialized step that resolves the
	// machine's id: adoptHostIdentity moves them in its own step, so it can't
	// move the old token over these or delete them half-way. If the record write
	// fails, the old credentials go back with the old record.
	await mutateStored(async (stored) => {
		const found = followHostId(held, stored);
		if (found === null || !stored.some((host) => host.id === found)) return stored;
		id = found;
		previous = [
			(await SecureStore.getItemAsync(tokenKey(found))) ?? undefined,
			(await SecureStore.getItemAsync(fallbackTokenKey(found))) ?? undefined,
		];
		await writeSecret(tokenKey(found), token);
		await writeSecret(fallbackTokenKey(found), fallbackToken);
		return stored.map((host) => host.id === found ? {
			...fields, id: host.id, unidentifiedKey: host.unidentifiedKey, accountLabel: host.accountLabel,
			...(edited.name === held.name ? { name: host.name, nameUnsentTo: host.nameUnsentTo } : { nameUnsentTo: accountId ?? host.nameUnsentTo }),
		} : host);
	}, undefined, async () => {
		if (id === null || !previous) return;
		await writeSecret(tokenKey(id), previous[0]);
		await writeSecret(fallbackTokenKey(id), previous[1]);
	});
	if (id === null) return null;
	endpointRevisions.set(id, hostEndpointRevision(id) + 1);
	pairSavedChatMachines(savedConversationMachines({ ...edited, id }));
	return id;
}

/** Renames a machine read as `held` (see saveHeldHost), leaving its credential and endpoints; marked in the same write to be sent to `accountId`. */
export async function renameHeldHost(held: Pick<Host, "id" | "unidentifiedKey">, name: string, accountId?: string): Promise<string | null> {
	const trimmed = name.trim();
	if (!trimmed) throw new AoError("HOST_NAME_EMPTY", "Machine name cannot be empty");
	return changeHeldHost(held, (host) => ({ ...host, name: trimmed, nameUnsentTo: accountId ?? host.nameUnsentTo }));
}

/** updateHostAppearance for a machine read as `held` (see saveHeldHost). */
export async function updateHeldHostAppearance(held: Pick<Host, "id" | "unidentifiedKey">, appearance: MachineAppearance): Promise<string | null> {
	return changeHeldHost(held, (host) => ({ ...host, appearance }));
}

/**
 * Gives a migrated machine the identity it just reported.
 *
 * A pairing carried over from the single-server config has no id — the daemon
 * only began issuing them alongside the endpoint race — so it connects once
 * unverified and adopts one here. From then on every endpoint it races is
 * checked against this value.
 *
 * The token is moved to the new key as part of the same operation. Leaving it
 * under the old one would strand it, and the next connect would find a machine
 * it cannot authenticate to.
 *
 * Only rekeys a machine that genuinely has no identity; a machine that already
 * has one must never be renamed by whatever answered.
 */
export async function adoptHostIdentity(oldId: string, hostId: string): Promise<void> {
	if (oldId !== "" || hostId === "") return;

	// Moved inside the serialized step, so a save of the same machine
	// (saveHeldHost) lands entirely before or after the move. The credentials
	// are copied before the record takes the new id and removed from the empty
	// id only once it has: a failed write leaves the record and its credentials
	// where they were.
	const moved: string[] = [];
	await mutateStored(async (stored) => {
		if (!stored.some((h) => h.id === "")) return stored;
		for (const key of [tokenKey, fallbackTokenKey]) {
			const value = await SecureStore.getItemAsync(key(""));
			if (!value) continue;
			await SecureStore.setItemAsync(key(hostId), value);
			moved.push(key(""));
		}
		return stored.map((h) => (h.id === "" ? { ...h, id: hostId } : h));
	}, async () => {
		for (const key of moved) await SecureStore.deleteItemAsync(key);
	});
}
