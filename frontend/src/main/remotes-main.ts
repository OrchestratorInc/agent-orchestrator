import { fitHostLabel } from "../../../packages/shared/hosts/host-label";
import { AoError, sentryErrorCode } from "../../../packages/shared/telemetry/ao-error";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { IncompatibleRemoteVersionError, checkHostUpdate, checkRemote, pairDevice, readAuthErrorCode, readHostUpdate, readRemoteIdentity, remoteFailureCode, remoteUrl, startHostUpdate, type HostUpdateView, type PairDeviceResult, type RemoteCheck, type RemoteHealth, type SavedElsewhere } from "./remote-request";
import { RemoteCheckLog } from "./remote-check-log";
import { IDENTITY_CHANGED_MESSAGE, LOCAL_NOT_READY_MESSAGE } from "../shared/remote-host-health";
import { findRemote, removeSavedRemote, toHostViews, updateSavedRemote, type LendState } from "./remotes-ipc";
import type { ConnectedHostView, RemoteRegistry } from "./remote-registry";
import { ACCOUNT_TOKEN, DEVICE_TOKEN_PREFIX, addRemote, completeDeviceStops, forgetRevoked, pendingDeviceStops, holdsAccountToken, holdsPairingPassword, readRemotes, updateRemote, type RemoteChanges, type RemoteEntry } from "./remotes-store";
import { captureMainError, ExpectedIpcError } from "./main-error-capture";
import { isUnreachableFetchError } from "./network-unreachable";

// An isolated desktop run must not read or write the real user's credentials.
// Without an override, keep the existing ~/.ao location.
export function remotesFilePath(): string {
	return path.join(process.env.AO_DATA_DIR?.trim() || path.join(os.homedir(), ".ao"), "remotes.json");
}

type RunFile = (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;

/** The name other devices list this machine under: macOS's Computer Name
 * ("Dhruv’s Mac mini"), else the host name without its mDNS suffix. */
export async function computerName(
	run: RunFile = promisify(execFile),
	platform: NodeJS.Platform = process.platform,
	hostname: () => string = os.hostname,
): Promise<string> {
	if (platform === "darwin") {
		try {
			const name = (await run("/usr/sbin/scutil", ["--get", "ComputerName"], { timeout: 2_000 })).stdout.trim();
			if (name) return name;
		} catch {
			// No Computer Name set; the host name still identifies the machine.
		}
	}
	return hostname().replace(/\.local$/i, "");
}

// The slice of Electron's ipcMain these handlers need, so tests need no Electron.
type IpcMainLike = {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the listener
	// args must unify Electron's IpcMain (any[]) with a test fake (unknown[]),
	// and `never[]` rejects both; `any[]` here leaks nowhere past registration.
	handle(channel: string, listener: (event: unknown, ...args: any[]) => Promise<unknown>): void;
};

export type RemotesIpcDeps = {
	file: string;
	registry: RemoteRegistry;
	requireAccount: () => Promise<void>;
	getAccountId: () => Promise<string>;
	localIdentity: () => Promise<string | null>;
	/** An AO Cloud request made with the signed-in session, and only while it is account's; paths start with /api/cloud/v1. */
	cloudRequest: (method: string, path: string, options?: { body?: unknown; signal?: AbortSignal; account?: string }) => Promise<{ status: number; body: string }>;
	/** How long reading the account's machines from AO Cloud may take. */
	accountDirectoryTimeoutMs?: number;
	/** Called after a lend row is saved, so the lent links follow it. */
	onLendChange?: () => void;
	/** Whether the link for a host with a lend row on is up. */
	lendState?: (hostId: string) => LendState | undefined;
	/** The local daemon's loopback address, or null while it is not ready. */
	localDaemonBase?: () => string | null;
	daemonFetch?: typeof fetch;
	probe?: (entry: RemoteEntry) => Promise<RemoteHealth | RemoteCheck>;
	identity?: (entry: Pick<RemoteEntry, "url">) => Promise<string>;
	pair?: (entry: Pick<RemoteEntry, "url" | "hostId">, secret: string, device: { name: string; platform: string }) => Promise<PairDeviceResult>;
	authErrorCode?: (entry: RemoteEntry) => Promise<string | undefined>;
	deviceName?: () => Promise<string>;
	hostUpdate?: { read: (entry: RemoteEntry) => Promise<HostUpdateView | null>; start: (entry: RemoteEntry, version?: string) => Promise<HostUpdateView | null>; check: (entry: RemoteEntry) => Promise<string> };
};

// Pings run every 10 s, so a connection heard from this recently still works even if a check timed out.
const ANSWERING_WITHIN_MS = 15_000;

export type LendKind = "browser" | "screen";

export type RemotesIpc = {
	setLend: (hostId: string, kind: LendKind, on: boolean) => Promise<void>;
	lendMoved: (hostId: string, to: { name: string; at: string }) => Promise<void>;
	/** The signed-in account's hosts with a lend row on or a turn-off not yet delivered; none while signed out. */
	lendHosts: () => Promise<RemoteEntry[]>;
	/** Forgets a host's undelivered turn-off once the host has it. */
	lendRevoked: (hostId: string) => Promise<void>;
	/** Whether the user turned a row on for the host since the last call, which forgets it. */
	lendTurnedOn: (hostId: string) => boolean;
	/** Clears the daemon's carried-over computer-use target when no one signed in has its host; call when the account changes. */
	reconcileComputerUseTarget: () => Promise<void>;
	/** Applies a clear missed while the daemon was down; call when it becomes ready. */
	syncComputerUseTarget: () => Promise<void>;
};

export class LocalIdentityUnavailableError extends ExpectedIpcError {
	override readonly code: string = "LOCAL_IDENTITY_UNAVAILABLE_ERROR";
	constructor() { super(LOCAL_NOT_READY_MESSAGE); }
}

/** A refused check; `reason` is its fixed code in the log. */
class RemoteCheckError extends ExpectedIpcError {
	constructor(readonly reason: string, message: string, readonly silent = false) { super(message); }
}

const checkErrorCode = (error: unknown): string => error instanceof RemoteCheckError ? error.reason
	: error instanceof LocalIdentityUnavailableError ? "local-not-ready"
	: error instanceof ExpectedIpcError ? "refused-locally" : "unexpected";

type AccountHost = { hostId: string; label: string; url: string; token: string };

/**
 * Saved AO daemons in ~/.ao/remotes.json. Everything the renderer receives back
 * is password-free (see remotes-ipc.ts); a password only travels renderer -> main
 * when the user adds or edits one. Account host tokens never reach the renderer.
 */
export function registerRemotesIpc(
	ipcMain: IpcMainLike,
	{
		file, registry, requireAccount, getAccountId, localIdentity, cloudRequest, accountDirectoryTimeoutMs = 10_000,
		probe = checkRemote, identity = readRemoteIdentity, pair = pairDevice, authErrorCode = readAuthErrorCode, deviceName = computerName,
		onLendChange = () => undefined, lendState, localDaemonBase = () => null, daemonFetch = fetch,
		hostUpdate = { read: readHostUpdate, start: startHostUpdate, check: checkHostUpdate },
	}: RemotesIpcDeps,
): RemotesIpc {
	const checkLog = new RemoteCheckLog();
	const disconnect = (url: string) => registry.disconnect(url);
	const refuseSelf = (hostId: string | undefined, localHostId: string | null) => {
		if (localHostId && hostId === localHostId) throw new RemoteCheckError("self", "This Orchestrator installation is already available locally; a remote connection to itself is not allowed.");
	};
	const requireLocalIdentity = async () => {
		const hostId = await localIdentity();
		if (!hostId) throw new LocalIdentityUnavailableError();
		return hostId;
	};
	const checkConnectionContext = async (localHostId: string, account: string) => {
		const [currentLocalHostId, currentAccount] = await Promise.all([localIdentity(), accountID()]);
		if (currentAccount !== account) throw new RemoteCheckError("account-changed", "Account changed during remote connection.");
		if (!currentLocalHostId) throw new LocalIdentityUnavailableError();
		if (currentLocalHostId !== localHostId) throw new RemoteCheckError("local-identity-changed", `The local identity changed. ${LOCAL_NOT_READY_MESSAGE}`);
	};
	const checkHost = async (entry: RemoteEntry, account: string): Promise<RemoteCheck> => {
		if (!entry.hostId) throw new RemoteCheckError("unpaired", "remote host must be paired again to record its identity");
		const localHostId = await requireLocalIdentity();
		refuseSelf(entry.hostId, localHostId);
		let actual: string;
		try {
			actual = await identity(entry);
		} catch (error) {
			if (error instanceof IncompatibleRemoteVersionError) return { health: "incompatible" };
			return { health: "offline", code: remoteFailureCode(error) };
		}
		refuseSelf(actual, localHostId);
		if (actual !== entry.hostId) throw new RemoteCheckError("identity-mismatch", IDENTITY_CHANGED_MESSAGE);
		await checkConnectionContext(localHostId, account);
		const answer = await probe(entry);
		await checkConnectionContext(localHostId, account);
		return typeof answer === "string" ? { health: answer } : answer;
	};
	const checkedProbe = async (entry: RemoteEntry, account: string): Promise<RemoteHealth> => {
		const { health, code } = await checkHost(entry, account);
		if (health !== "online") checkLog.editFailed(entry.hostId ?? "new", code ?? health);
		return health;
	};
	const askAgainAt = new Map<string, number>();
	const ASK_AGAIN_MS = 60 * 60_000;
	// A password is kept as the fallback; a spent pairing code is not.
	const pairOwnToken = async (entry: RemoteEntry): Promise<{ entry: RemoteEntry; result: PairDeviceResult["kind"] }> => {
		const result = await pair(entry, entry.password, { name: await deviceName(), platform: process.platform });
		if (result.kind === "unsupported" && entry.hostId) askAgainAt.set(entry.hostId, Date.now() + ASK_AGAIN_MS);
		if (result.kind !== "paired") return { entry, result: result.kind };
		const { sealedPassword: _sealed, accountToken: _account, ...kept } = entry;
		return {
			entry: { ...kept, password: result.token, fallbackPassword: result.credential === "password" ? entry.password : undefined },
			result: "paired",
		};
	};
	// A token issued for an add or edit whose probe then failed, by account and host.
	// The code it replaced is spent, so a retry with the same code uses the token. In memory only.
	const unsaved = new Map<string, { typed: string } & Pick<RemoteEntry, "password" | "fallbackPassword">>();
	const unsavedKey = (account: string, hostId: string) => `${account}\n${hostId}`;
	const pairOrReuse = async (account: string, typed: RemoteEntry) => {
		const kept = typed.hostId ? unsaved.get(unsavedKey(account, typed.hostId)) : undefined;
		if (kept?.typed !== typed.password) return pairOwnToken(typed);
		return { entry: { ...typed, password: kept.password, fallbackPassword: kept.fallbackPassword }, result: "paired" as const };
	};
	const remember = (account: string, typed: RemoteEntry, paired: Awaited<ReturnType<typeof pairOwnToken>>, health: RemoteHealth | "unsaved") => {
		if (!typed.hostId) return;
		if (paired.result === "paired" && health !== "online" && health !== "unauthorized") {
			unsaved.set(unsavedKey(account, typed.hostId), { typed: typed.password, password: paired.entry.password, fallbackPassword: paired.entry.fallbackPassword });
		} else {
			unsaved.delete(unsavedKey(account, typed.hostId));
		}
	};
	const settled = (result: Promise<unknown>): Promise<void> => result.then(() => undefined, () => undefined);
	const inOrder = () => {
		let tail: Promise<void> = Promise.resolve();
		return {
			run: <T>(operation: () => Promise<T>): Promise<T> => {
				const result = tail.then(operation);
				tail = settled(result);
				return result;
			},
			after: <T>(operation: () => Promise<T>): Promise<T> => tail.then(operation),
		};
	};
	// Checks queue per address; `commits` never waits on a remote host, so a check confirms its saved host again before it commits.
	const commits = inOrder();
	const localTarget = inOrder();
	const hostTails = new Map<string, Promise<void>>();
	const orderedForHosts = <T>(names: string[], operation: () => Promise<T>): Promise<T> => {
		const keys = [...new Set(names)];
		const result = Promise.all(keys.map((key) => hostTails.get(key))).then(() => commits.after(operation));
		const tail = settled(result);
		for (const key of keys) hostTails.set(key, tail);
		void tail.then(() => { for (const key of keys) if (hostTails.get(key) === tail) hostTails.delete(key); });
		return result;
	};
	const accountID = () => getAccountId();
	const cloudAccountID = async () => {
		await requireAccount();
		const id = await accountID();
		if (!id) throw new ExpectedIpcError("Sign in to Orchestrator Cloud to use remote hosts.");
		return id;
	};
	const owned = async (includeRevoking = false) => {
		const account = await accountID();
		const entries = await readRemotes(file, includeRevoking);
		// Rows without an account stay local-only: show them without attributing them
		// to the signed-in account, while keeping other accounts isolated.
		return entries.filter((item) => !item.accountUserId || item.accountUserId === account);
	};

	let missedWhileDown = false;
	const reconcileComputerUseTarget = async (clearWhenAccountUnknown = true) => {
		const base = localDaemonBase();
		if (!base) {
			missedWhileDown = true;
			return;
		}
		try {
			const response = await daemonFetch(`${base}/api/v1/computer-use/remote`, { redirect: "error", signal: AbortSignal.timeout(8_000) });
			const body = response.ok ? await response.json().catch(() => ({})) as { target?: { hostId?: string } } : {};
			const hostId = body.target?.hostId;
			if (!hostId) return;
			let entries: RemoteEntry[] = [];
			try {
				entries = await owned();
			} catch {
				if (!clearWhenAccountUnknown) return;
			}
			const entry = entries.find((saved) => saved.hostId === hostId);
			if (entry && !entry.password) return;
			const changed = await daemonFetch(`${base}/api/v1/computer-use/remote/target`, entry
				? {
					method: "PATCH", redirect: "error", signal: AbortSignal.timeout(8_000), headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ hostId, url: remoteUrl(entry, "").href.replace(/\/+$/, ""), credential: entry.password }),
				}
				: { method: "DELETE", redirect: "error", signal: AbortSignal.timeout(8_000) });
			if (!changed.ok) throw new AoError("COMPUTER_USE_TARGET_SYNC_FAILED", `changing the computer-use target failed (${changed.status})`);
		} catch (error) {
			console.warn("[remotes] could not change the computer-use target", error);
		}
	};
	const syncComputerUseTarget = async () => {
		const missed = missedWhileDown;
		missedWhileDown = false;
		await retryDeviceStops();
		await reconcileComputerUseTarget(missed);
	};
	const hostsChanged = async () => {
		onLendChange();
		await localTarget.run(() => reconcileComputerUseTarget());
	};
	const requireSameAccount = async (account: string) => {
		if (await accountID() !== account) throw new RemoteCheckError("account-changed", "Account changed during remote connection.");
	};
	const requireUnchanged = async (entry: RemoteEntry) => {
		const saved = (await owned()).find((item) => item.url === entry.url && item.hostId === entry.hostId);
		if (!saved || saved.password !== entry.password || saved.sealedPassword !== entry.sealedPassword) {
			throw new RemoteCheckError("host-changed", "The host was edited or removed while it was being checked.");
		}
		return saved;
	};

	const ownedHost = async (hostId: string) => {
		const entry = (await owned()).find((saved) => saved.hostId === hostId);
		if (!entry) throw new ExpectedIpcError("That computer is not one of your remote hosts.");
		return entry;
	};
	const saveLend = async (entry: RemoteEntry, lend: NonNullable<RemoteEntry["lend"]>) => {
		await updateRemote(file, entry.url, { lend });
		onLendChange();
	};
	const turnedOn = new Set<string>();
	const setLend = async (hostId: string, kind: LendKind, on: boolean) => {
		if (kind !== "browser" && kind !== "screen") throw new ExpectedIpcError("Unknown row.");
		const entry = await ownedHost(hostId);
		const { movedTo: _movedTo, pendingOff: _pendingOff, ...rows } = entry.lend ?? {};
		if (on) {
			rows[kind] = true;
			turnedOn.add(hostId);
		} else delete rows[kind];
		await saveLend(entry, rows.browser || rows.screen ? rows : { pendingOff: true });
	};
	const lendRevoked = async (hostId: string) => {
		const entry = (await owned().catch(() => [] as RemoteEntry[])).find((saved) => saved.hostId === hostId);
		if (entry?.lend?.pendingOff) await updateRemote(file, entry.url, { lend: {} });
		else if (!entry) await forgetRevoked(file, hostId, await accountID());
	};
	const movedAgain = new Set<string>();
	let retry: ReturnType<typeof setTimeout> | undefined;
	const retryDeviceStops = async () => {
		clearTimeout(retry);
		const base = localDaemonBase();
		if (!base) return;
		try {
			movedAgain.clear();
			const pending = await pendingDeviceStops(file);
			if (!pending.length) return;
			const response = await daemonFetch(`${base}/api/v1/computer-use/remote`, { redirect: "error", signal: AbortSignal.timeout(8_000) });
			if (!response.ok) throw new AoError("COMPUTER_USE_DEVICES_UNREADABLE", `reading the paired computers failed (${response.status})`);
			const body = await response.json() as { devices?: Array<{ deviceId: string; hostId?: string; on: boolean }> };
			if (!Array.isArray(body.devices)) throw new Error("Missing paired device list");
			const completed = new Set(pending);
			let failure: unknown;
			for (const device of body.devices) {
				if (!device.on || !device.hostId || !pending.includes(device.hostId)) continue;
				try {
					const off = await daemonFetch(`${base}/api/v1/computer-use/remote/devices/${encodeURIComponent(device.deviceId)}`, {
						method: "PUT", redirect: "error", signal: AbortSignal.timeout(8_000), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: false }),
					});
					if (!off.ok) throw new AoError("COMPUTER_USE_DEVICE_OFF_FAILED", `turning off a paired computer's screen row failed (${off.status})`);
				} catch (error) {
					completed.delete(device.hostId);
					failure = error;
				}
			}
			for (const hostId of movedAgain) completed.delete(hostId);
			if (completed.size) {
				await completeDeviceStops(file, completed);
				onLendChange();
			}
			if (failure) throw failure;
		} catch (error) {
			console.warn("[remotes] could not turn off a moved host's paired-computer rows", error);
			retry = setTimeout(() => void localTarget.run(retryDeviceStops), 30_000);
			retry.unref?.();
		}
	};
	const lendMoved = async (hostId: string, to: { name: string; at: string }) => {
		const entry = await ownedHost(hostId);
		movedAgain.add(hostId);
		await saveLend(entry, { movedTo: to });
	};
	const lendHosts = async () => {
		try {
			return (await owned(true)).filter((entry) => entry.lend?.browser || entry.lend?.screen || entry.lend?.pendingOff);
		} catch {
			return [];
		}
	};

	ipcMain.handle("remotes:list", (_event, includeErrorCode?: true) => commits.after(async () => {
		try {
			const localHostId = await localIdentity();
			const entries = await owned();
			return toHostViews(entries.filter((entry) => !localHostId || entry.hostId !== localHostId), lendState);
		} catch (error) {
			// Electron only serializes the message of an IPC rejection. Send
			// coded failures as a structured result for the renderer bridge.
			const code = includeErrorCode === true ? sentryErrorCode(error) : undefined;
			if (!code || !(error instanceof Error)) throw error;
			captureMainError({ category: "ipc", reason: "handler", detail: "channel:remotes:list", error });
			return { code, message: error.toString(), ...(error instanceof ExpectedIpcError ? { expected: true } : {}) };
		}
	}));
	// A removal never waits for an add, so an add saves nothing the user removed after asking for it.
	const removals: { url: string; hostId?: string; account?: string }[] = [];
	const removedSince = (earlierRemovals: number, url: string, hostId: string) =>
		removals.slice(earlierRemovals).some((removed) => removed.url === url || removed.hostId === hostId);
	const addHost = async (input: RemoteEntry, earlierRemovals: number, replaceUrl?: string): Promise<RemoteHealth | SavedElsewhere> => {
		const account = await accountID();
		const localHostId = await requireLocalIdentity();
		refuseSelf(input.hostId, localHostId);
		// Probe before saving: a host that never answered is worse than no host,
		// because it looks configured.
		let hostId: string;
		try {
			hostId = await identity(input);
		} catch (error) {
			if (error instanceof ExpectedIpcError) throw error;
			checkLog.editFailed("new", remoteFailureCode(error));
			if (error instanceof IncompatibleRemoteVersionError) return "incompatible";
			return "offline";
		}
		refuseSelf(hostId, localHostId);
		const known = (await owned()).find((saved) => saved.hostId === hostId);
		const moves = known !== undefined && new URL(known.url).origin !== new URL(input.url).origin;
		const lent = Boolean(known?.lend?.browser || known?.lend?.screen);
		if (moves && known.url !== replaceUrl) return { savedElsewhere: { label: known.label, url: known.url, lent } };
		const typed: RemoteEntry = { label: input.label, url: input.url, password: input.password, hostId, accountUserId: account || undefined };
		await checkConnectionContext(localHostId, account);
		const paired = await pairOrReuse(account, typed);
		if (paired.result === "unauthorized") return "unauthorized";
		remember(account, typed, paired, "unsaved");
		const entry: RemoteEntry = moves && lent ? { ...paired.entry, lend: { pendingOff: true } } : paired.entry;
		const health = await checkedProbe(entry, account);
		if (health === "online") {
			await commits.run(async () => {
				await requireSameAccount(account);
				if (removedSince(earlierRemovals, entry.url, hostId)) {
					throw new ExpectedIpcError("The host was removed before it was saved again.");
				}
				const previous = (await owned()).find((saved) => saved.hostId === hostId);
				await addRemote(file, entry);
				if (previous && previous.url !== entry.url) await disconnect(previous.url);
				await disconnect(entry.url);
			});
		}
		remember(account, typed, paired, health);
		if (health === "online") await hostsChanged();
		return health;
	};
	ipcMain.handle("remotes:add", async (_event, input: RemoteEntry, replaceUrl?: string) => {
		const earlierRemovals = removals.length;
		return orderedForHosts([input.url], () => addHost(input, earlierRemovals, replaceUrl));
	});
	ipcMain.handle("remotes:update", async (_event, url: string, changes: RemoteChanges) => orderedForHosts([url, changes.url ?? url], async () => {
		const account = await accountID();
		if (!(await owned()).some((entry) => entry.url === url)) throw new ExpectedIpcError("Host does not belong to this account.");
		const editable: RemoteChanges = { label: changes.label, url: changes.url, password: changes.password };
		const current = (await readRemotes(file)).find((entry) => entry.url === url);
		const commit = (write: () => Promise<void>) => commits.run(async () => {
			await requireSameAccount(account);
			const latest = (await owned()).find((entry) => entry.url === url && entry.hostId === current?.hostId);
			const checked = editable.password !== undefined || (latest?.password === current?.password && latest?.sealedPassword === current?.sealedPassword);
			if (!latest || !checked) {
				throw new ExpectedIpcError("The host was changed or removed before this edit was saved.");
			}
			await write();
		});
		const saved = async (health: RemoteHealth) => {
			if (health === "online") await hostsChanged();
			return health;
		};
		if (editable.password !== undefined && current) {
			const typed: RemoteEntry = { ...current, url: editable.url ?? url, password: editable.password, fallbackPassword: undefined, sealedFallbackPassword: undefined };
			const localHostId = await requireLocalIdentity();
			refuseSelf(typed.hostId, localHostId);
			let actual: string;
			try {
				actual = await identity(typed);
			} catch (error) {
				if (error instanceof ExpectedIpcError) throw error;
				checkLog.editFailed(typed.hostId ?? "new", remoteFailureCode(error));
				return error instanceof IncompatibleRemoteVersionError ? "incompatible" : "offline";
			}
			refuseSelf(actual, localHostId);
			if (typed.hostId && actual !== typed.hostId) throw new ExpectedIpcError(IDENTITY_CHANGED_MESSAGE);
			await checkConnectionContext(localHostId, account);
			const paired = await pairOrReuse(account, typed);
			if (paired.result === "unauthorized") return "unauthorized";
			remember(account, typed, paired, "unsaved");
			editable.password = paired.entry.password;
			editable.fallbackPassword = paired.entry.fallbackPassword;
			const health = await updateSavedRemote(file, url, editable, disconnect, (entry) => checkedProbe(entry, account), commit);
			remember(account, typed, paired, health);
			return saved(health);
		}
		return saved(await updateSavedRemote(file, url, editable, disconnect, (entry) => checkedProbe(entry, account), commit));
	}));
	ipcMain.handle("remotes:remove", async (_event, url: string) => {
		const removal: (typeof removals)[number] = { url };
		removals.push(removal);
		await commits.run(async () => {
			const removed = (await owned()).find((entry) => entry.url === url);
			if (!removed) throw new ExpectedIpcError("Host does not belong to this account.");
			removal.hostId = removed.hostId;
			removal.account = await accountID();
			await removeSavedRemote(file, url, disconnect);
			checkLog.forget(removed.hostId);
		});
		await hostsChanged();
	});
	const stillLive = async (account: string, find: () => ConnectedHostView | undefined) =>
		find() && await accountID() === account ? find() : undefined;
	const connectSaved = async (url: string, hostId?: string): Promise<ConnectedHostView> => {
		const account = await accountID();
		if (!(await owned()).some((entry) => entry.url === url && (!hostId || entry.hostId === hostId))) throw new ExpectedIpcError("Host does not belong to this account.");
		const entry = await findRemote(file, url, hostId);
		const startedAt = Date.now();
		const failed = (code: string, kind: Parameters<RemoteCheckLog["failed"]>[3]) => { if (entry.hostId) checkLog.failed(entry.hostId, code, Date.now() - startedAt, kind); };
		try {
			const localHostId = await localIdentity();
			refuseSelf(entry.hostId, localHostId);
			// A local restart must not retire an already verified, unchanged remote proxy.
			if (!localHostId) {
				const connected = await stillLive(account, () => registry.connected(entry));
				if (connected) return connected;
				throw new LocalIdentityUnavailableError();
			}
			let check: RemoteCheck;
			try { check = await checkHost(entry, account); }
			catch (error) {
				const connected = error instanceof LocalIdentityUnavailableError ? await stillLive(account, () => registry.connected(entry)) : undefined;
				if (connected) return connected;
				throw error;
			}
			let { health } = check;
			if (health === "offline") {
				const connected = await stillLive(account, () => registry.heardWithin(entry, ANSWERING_WITHIN_MS));
				if (connected) {
					failed(check.code ?? health, "answering");
					return { ...connected, missedCheck: true };
				}
			}
			let current = entry;
			// Only a release without device tokens, as after a rollback, refuses a token with
			// BAD_PASSWORD; the kept password works there. Any other answer, or none, keeps it out.
			if (health === "unauthorized" && current.fallbackPassword && current.password.startsWith(DEVICE_TOKEN_PREFIX)
				&& await authErrorCode(current) === "BAD_PASSWORD") {
				const previous: RemoteEntry = { ...current, password: current.fallbackPassword, fallbackPassword: undefined };
				if ((await checkHost(previous, account)).health === "online") {
					current = previous;
					health = "online";
				}
			}
			if (health !== "online") throw new RemoteCheckError(check.code ?? health, `host ${url} is ${health}`, health === "offline");
			// Swap a pairing password for this device's own token, but never under a
			// live connection: the new credential restarts the host's proxy.
			if (holdsPairingPassword(current) && !registry.connected(current) && Date.now() >= (askAgainAt.get(current.hostId ?? "") ?? 0)) {
				const paired = await pairOwnToken(current);
				if (paired.result === "paired") current = paired.entry;
			}
			const connected = await commits.run(async () => {
				await requireSameAccount(account);
				const saved = await requireUnchanged(entry);
				return registry.connect(current === entry ? saved
					: await updateRemote(file, url, { password: current.password, fallbackPassword: current.fallbackPassword }));
			});
			if (current !== entry) await hostsChanged();
			if (entry.hostId) checkLog.passed(entry.hostId, Date.now() - startedAt);
			return connected;
		} catch (error) {
			failed(checkErrorCode(error), error instanceof RemoteCheckError && error.silent ? "silent" : "refused");
			throw error;
		}
	};
	// Electron prints every rejection with its message, so an expected failure is a value and no address is logged.
	ipcMain.handle("remotes:connect", async (_event, url: string, hostId?: string, failureAsValue?: true) => {
		try {
			return await orderedForHosts([url], () => connectSaved(url, hostId));
		} catch (error) {
			if (failureAsValue !== true || !(error instanceof ExpectedIpcError)) throw error;
			return { failure: error.message };
		}
	});
	// AO Cloud calls run outside these queues: a slow answer must not hold
	// up list, connect and the other handlers for locally paired hosts.
	const accountHosts = async <T>(method: string, path: string, options: { body?: unknown; timeoutMs?: number; account?: string } = {}): Promise<T> => {
		const signal = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
		let response: { status: number; body: string };
		try {
			const pending = cloudRequest(method, `/api/cloud/v1/me/hosts${path}`, { body: options.body, signal, account: options.account });
			// The signal cancels the fetch; the race also ends a wait that never
			// reaches the fetch, such as a stalled sign-in refresh.
			response = signal
				? await Promise.race([pending, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))])
				: await pending;
		} catch (error) {
			// The Cloud proxy rejects a dropped connection as an expected error with
			// fetch's own text; this sync says it in its own words instead.
			if (error instanceof ExpectedIpcError && !isUnreachableFetchError(error.cause)) throw error;
			throw new ExpectedIpcError("Orchestrator Cloud did not answer the host sync.");
		}
		if (response.status >= 300) throw new ExpectedIpcError(`Orchestrator Cloud host sync failed (${response.status}).`);
		return (response.body ? JSON.parse(response.body) : {}) as T;
	};
	const hostRemoved = () => new ExpectedIpcError("The host was removed before this was saved.");
	// AO Cloud may answer after a removal, and a host left listed there returns with the next sync.
	const publishHost = async (
		{ url, hostId, account, earlierRemovals }: { url: string; hostId: string; account: string; earlierRemovals: number },
		body: unknown, timeoutMs?: number,
	): Promise<boolean> => {
		const savedRows = () => commits.after(async () => (await readRemotes(file))
			.filter((saved) => saved.hostId === hostId && (!saved.accountUserId || saved.accountUserId === account)));
		const before = await savedRows();
		if (!before.length || removedSince(earlierRemovals, url, hostId)) return false;
		const path = `/${encodeURIComponent(hostId)}`;
		const registration = accountHosts("PUT", path, { body, timeoutMs, account });
		await settled(registration);
		await commits.after(async () => undefined);
		const removed = removals.slice(earlierRemovals).some((removal) => removal.hostId === hostId && removal.account === account);
		if (!removed || (await savedRows()).some((saved) => !holdsAccountToken(saved))) {
			await registration;
			return true;
		}
		await accountHosts("DELETE", path, { account });
		return false;
	};
	// One at a time per host, so taking an older listing off cannot remove a newer one.
	const publishInOrder = <T>(account: string, hostId: string, operation: () => Promise<T>) => orderedForHosts([`${account}\n${hostId}`], operation);
	const importAccountHost = async (account: string, host: AccountHost) => {
		if (!host.hostId || !ACCOUNT_TOKEN.test(host.token ?? "")) throw new ExpectedIpcError("Invalid account host credential.");
		const local = (await readRemotes(file)).find((entry) => entry.hostId === host.hostId);
		// Keep the original password on the machine that performed pairing; a
		// Cloud refresh must not replace it with the narrower account token. A
		// password this launch cannot decrypt is kept the same way.
		if (local && (local.sealedPassword || (local.password && !holdsAccountToken(local)))) {
			if (local.label !== host.label || local.url !== host.url) await updateRemote(file, local.url, { label: host.label, url: host.url });
			return;
		}
		await addRemote(file, { hostId: host.hostId, label: host.label, url: host.url, password: host.token, accountUserId: account });
	};
	// Syncs read the directory at the same time. One that started before an
	// already applied one holds an older listing and writes nothing.
	let startedSyncs = 0;
	let appliedSync = 0;
	ipcMain.handle("remotes:syncAccountHosts", async (_event, expectedAccountId: string) => {
		if (await cloudAccountID() !== expectedAccountId) throw new ExpectedIpcError("Account changed during host sync.");
		const sync = ++startedSyncs;
		const { hosts = [] } = await accountHosts<{ hosts?: AccountHost[] }>("GET", "", { timeoutMs: accountDirectoryTimeoutMs, account: expectedAccountId });
		const applied = await commits.run(async () => {
			if (sync < appliedSync) return false;
			const account = await accountID();
			if (account !== expectedAccountId) throw new ExpectedIpcError("Account changed during host sync.");
			appliedSync = sync;
			for (const host of hosts) await importAccountHost(account, host);
			const current = new Set(hosts.map((host) => host.hostId));
			for (const entry of await owned()) {
				// Only account-imported credentials are directory-managed. A machine
				// paired here with its original password remains a local pairing.
				if (entry.hostId && !current.has(entry.hostId) && holdsAccountToken(entry)) {
					await removeSavedRemote(file, entry.url, disconnect);
					checkLog.forget(entry.hostId);
				}
			}
			return true;
		});
		if (applied) await hostsChanged();
	});
	ipcMain.handle("remotes:rename", async (_event, url: string, name: string) => {
		const earlierRemovals = removals.length;
		const account = await accountID();
		const entry = (await owned()).find((saved) => saved.url === url);
		if (!entry?.hostId) throw new ExpectedIpcError("Host does not belong to this account.");
		if (!account) return false;
		const { hostId } = entry;
		const label = fitHostLabel(name);
		const outcome = await publishInOrder(account, hostId, async () => {
			const { hosts = [] } = await accountHosts<{ hosts?: AccountHost[] }>("GET", "", { timeoutMs: accountDirectoryTimeoutMs, account });
			if (await accountID() !== account) throw new ExpectedIpcError("Account changed during host sync.");
			const listed = hosts.find((host) => host.hostId === hostId);
			if (!listed) return "unlisted";
			// A changed token would make AO Cloud replace the machine's tunnel.
			return await publishHost({ url, hostId, account, earlierRemovals }, { label, url: listed.url, token: listed.token }, accountDirectoryTimeoutMs) ? "published" : "removed";
		});
		if (outcome !== "published") return outcome === "removed";
		const renamed = await commits.run(async () => {
			if (await accountID() !== account) return false;
			appliedSync = ++startedSyncs;
			const saved = (await owned()).find((host) => host.hostId === entry.hostId);
			if (saved) await updateRemote(file, saved.url, { label });
			return true;
		});
		if (renamed) await hostsChanged();
		return true;
	});
	ipcMain.handle("remotes:linkAccountHost", async (_event, url: string) => {
		const earlierRemovals = removals.length;
		const expectedAccount = await cloudAccountID();
		// Read before issuing: issuing the token moves it from any other account.
		const { hostKeys } = await accountHosts<{ hostKeys?: boolean }>("GET", "", { timeoutMs: accountDirectoryTimeoutMs, account: expectedAccount });
		const issued = await orderedForHosts([url], async () => {
			const account = await cloudAccountID();
			if (account !== expectedAccount) throw new ExpectedIpcError("Account changed during remote connection.");
			const entry = (await readRemotes(file)).find((saved) => saved.url === url && (!saved.accountUserId || saved.accountUserId === account));
			if (!entry?.hostId) throw new ExpectedIpcError("Pair this host before linking it to your account.");
			const localHostId = await requireLocalIdentity();
			refuseSelf(entry.hostId, localHostId);
			const actual = await identity(entry);
			refuseSelf(actual, localHostId);
			if (actual !== entry.hostId) throw new ExpectedIpcError("Remote host identity changed; connection refused.");
			await checkConnectionContext(localHostId, account);
			if (removedSince(earlierRemovals, url, entry.hostId)) throw hostRemoved();
			const endpoint = new URL("/api/v1/remote-host/account-token", entry.url);
			const response = await fetch(endpoint, {
				method: "POST", redirect: "error",
				headers: { Authorization: `Bearer ${entry.password}`, "X-AO-Expected-Host-ID": entry.hostId, "X-AO-Account-ID": account },
				signal: AbortSignal.timeout(8_000),
			});
			const refusal = response.ok ? null : await response.json().catch(() => null) as { code?: string } | null;
			if (refusal?.code === "VIEW_ONLY") throw new ExpectedIpcError("The host was added, but not to your account, because it allows View only. Choose Full access there, then add it again.");
			if (!response.ok) throw new ExpectedIpcError("The host did not accept account linking. Check its password and version.");
			const result = await response.json() as { hostId?: string; token?: string; hostKey?: string };
			if (result.hostId !== entry.hostId || !ACCOUNT_TOKEN.test(result.token ?? "")) throw new ExpectedIpcError("The host returned an invalid account credential.");
			// With the machine's host key AO Cloud needs its own signature; an AO Cloud
			// that does not say it takes host keys refuses the field.
			const hostKey = hostKeys === true && /^[A-Za-z0-9_-]{43}$/.test(result.hostKey ?? "") ? result.hostKey : undefined;
			return { account, hostId: entry.hostId, registration: { label: entry.label, url: entry.url, token: result.token, hostKey } };
		});
		if (await accountID() !== issued.account) throw new ExpectedIpcError("Account changed during remote connection.");
		// No time limit: AO Cloud may first make the machine's tunnel, which can
		// take more than a minute.
		const published = await publishInOrder(issued.account, issued.hostId, () =>
			publishHost({ url, hostId: issued.hostId, account: issued.account, earlierRemovals }, issued.registration));
		if (!published) throw hostRemoved();
	});
	ipcMain.handle("remotes:setLend", (_event, hostId: string, kind: LendKind, on: boolean) => commits.run(() => setLend(hostId, kind, on === true)));
	ipcMain.handle("remotes:startMove", async (_event, hostId: string, sessionId: string, input: { projectId?: unknown; transferId?: unknown; stopTurn?: unknown; afterTurn?: unknown }) => {
		const entry = (await owned()).find((saved) => saved.hostId === hostId);
		if (!entry?.hostId) throw new ExpectedIpcError("That computer is not one of your remote hosts.");
		if (!entry.password) throw new ExpectedIpcError(`Connect to ${entry.label} again before moving a session to it.`);
		refuseSelf(entry.hostId, await requireLocalIdentity());
		const base = localDaemonBase();
		if (!base) throw new LocalIdentityUnavailableError();
		const response = await daemonFetch(`${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/move`, {
			method: "POST",
			redirect: "error",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				destination: { hostId: entry.hostId, label: entry.label, url: entry.url, token: entry.password },
				projectId: typeof input?.projectId === "string" ? input.projectId : "",
				...(typeof input?.transferId === "string" && input.transferId ? { transferId: input.transferId } : {}),
				...(input?.stopTurn === true ? { stopTurn: true } : {}),
				...(input?.afterTurn === true ? { afterTurn: true } : {}),
			}),
			signal: AbortSignal.timeout(15_000),
		});
		return { ok: response.ok, status: response.status, body: await response.json().catch(() => ({})) as unknown };
	});
	const updatableHost = async (url: string) => {
		const account = await accountID();
		const entry = (await owned()).find((saved) => saved.url === url);
		if (!entry?.hostId) throw new ExpectedIpcError("Host does not belong to this account.");
		const localHostId = await requireLocalIdentity();
		refuseSelf(entry.hostId, localHostId);
		let actual: string | undefined;
		try { actual = await identity(entry); }
		catch (error) {
			if (!(error instanceof IncompatibleRemoteVersionError)) return null;
			actual = error.hostId;
		}
		if (actual !== entry.hostId) throw new ExpectedIpcError(IDENTITY_CHANGED_MESSAGE);
		await checkConnectionContext(localHostId, account);
		return entry;
	};
	ipcMain.handle("remotes:hostUpdate", async (_event, url: string) => {
		const entry = await updatableHost(url);
		return entry ? hostUpdate.read(entry) : null;
	});
	ipcMain.handle("remotes:checkHostUpdate", async (_event, url: string) => {
		const entry = await updatableHost(url);
		if (!entry) throw new ExpectedIpcError("host is offline");
		try { return await hostUpdate.check(entry); }
		catch (error) { throw new ExpectedIpcError(error instanceof Error ? error.message : String(error)); }
	});
	ipcMain.handle("remotes:startHostUpdate", async (_event, url: string, version?: string) => {
		const entry = await updatableHost(url);
		if (!entry) throw new ExpectedIpcError("host is offline");
		try { return await hostUpdate.start(entry, typeof version === "string" && version ? version : undefined); }
		catch (error) { throw new ExpectedIpcError(error instanceof Error ? error.message : String(error)); }
	});
	ipcMain.handle("remotes:logHarnessSync", async (_event, line: unknown) => {
		if (typeof line === "string") console.log(line.slice(0, 500));
	});
	ipcMain.handle("remotes:disconnect", async (_event, url: string) => orderedForHosts([url], () => disconnect(url)));
	ipcMain.handle("remotes:computerName", () => computerName());
	ipcMain.handle("remotes:previewUrl", async (_event, hostId: string, sessionId: string, sourceUrl: string) => {
		const account = await accountID();
		refuseSelf(hostId, await localIdentity());
		if (await accountID() !== account) throw new ExpectedIpcError("Account changed during remote connection.");
		return registry.previewUrl(hostId, sessionId, sourceUrl);
	});
	ipcMain.handle("remotes:agentBrowserUrl", async (_event, hostId: string, sessionId: string) => {
		return registry.agentBrowserUrl(hostId, sessionId);
	});
	// Every artifact a remote session list names, in one call with one account
	// check: a call per artifact on every poll stalls a busy main process.
	ipcMain.handle("remotes:previewUrls", async (_event, hostId: string, requests: unknown) => {
		if (!Array.isArray(requests)) throw new ExpectedIpcError("preview addresses must be a list");
		const account = await accountID();
		refuseSelf(hostId, await localIdentity());
		if (await accountID() !== account) throw new ExpectedIpcError("Account changed during remote connection.");
		return requests.map((request: unknown) => {
			const { sessionId, sourceUrl } = (request ?? {}) as { sessionId?: unknown; sourceUrl?: unknown };
			if (typeof sessionId !== "string" || typeof sourceUrl !== "string") throw new ExpectedIpcError("each preview address needs a session and a source URL");
			return registry.previewUrl(hostId, sessionId, sourceUrl);
		});
	});
	ipcMain.handle("remotes:resolvePreviewUrl", async (_event, hostId: string, sessionId: string, viewedUrl: string) => {
		const account = await accountID();
		refuseSelf(hostId, await localIdentity());
		if (await accountID() !== account) throw new ExpectedIpcError("Account changed during remote connection.");
		return registry.resolvePreviewUrl(hostId, sessionId, viewedUrl);
	});
	ipcMain.handle("remotes:externalUrl", async (_event, hostId: string, url: string) => {
		const account = await accountID();
		refuseSelf(hostId, await localIdentity());
		if (await accountID() !== account) throw new ExpectedIpcError("Account changed during remote connection.");
		return registry.externalUrl(hostId, url);
	});
	ipcMain.handle("remotes:loopbackReach", async (_event, hostId: string) => {
		return registry.loopbackReach(hostId);
	});

	return {
		setLend: (hostId, kind, on) => commits.run(() => setLend(hostId, kind, on)),
		lendMoved: (hostId, to) => commits.run(() => lendMoved(hostId, to)).then(() => localTarget.run(retryDeviceStops)),
		lendHosts,
		lendRevoked: (hostId) => commits.run(() => lendRevoked(hostId)),
		lendTurnedOn: (hostId) => turnedOn.delete(hostId),
		reconcileComputerUseTarget: () => commits.after(() => localTarget.run(() => reconcileComputerUseTarget())),
		syncComputerUseTarget: () => commits.after(() => localTarget.run(syncComputerUseTarget)),
	};
}
