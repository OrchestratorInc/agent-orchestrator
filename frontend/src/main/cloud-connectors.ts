import { createDecipheriv, createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { connectorLeaseExpired } from "../shared/cloud-connector-lease";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { CloudConnectors } from "../../../packages/cloud-client/src/types";
import type { ControlPlaneUrlResolver } from "./cloud-control-plane-url";
import { parseCloudBaseUrl } from "./cloud-cp-proxy";

export const CLOUD_CONNECTORS_STATUS_CHANNEL = "cloudConnectors:status";
export const CLOUD_CONNECTORS_SYNC_CHANNEL = "cloudConnectors:sync";
export const CLOUD_CONNECTORS_STOP_CHANNEL = "cloudConnectors:stop";
export const CLOUD_CONNECTORS_RESYNC_CHANNEL = "cloudConnectors:resync";

export const CLOUD_CONNECTORS_RESYNC_MS = 10 * 60 * 1_000;

export type ConnectorScope = { baseUrl: string; userId: string; orgId: string };

/**
 * Whether this desktop sends its connectors to the signed-in account in an org, and whether a removal from
 * Cloud it asked for is not confirmed yet (retried in the background until it is).
 */
export type CloudConnectorsSending = {
	sending: boolean;
	removalPending: boolean;
	syncId?: string;
	initialRevision?: string;
	failed?: boolean;
	stopNotSaved?: boolean;
	otherWorkspaces?: Array<{ orgId: string; removalPending: boolean; failed?: boolean; stopNotSaved?: boolean }>;
};

export type CloudConnectorsDeps = {
	daemonUrl: () => string | null;
	desktopToken: string;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getCredential: () => Promise<{ token: string; userId: string } | null>;
	/** The signed-in Cloud user's id, read from the stored sign-in. */
	accountId: () => Promise<string | undefined>;
	/** Under ~/.ao: which (control plane, user, org) this desktop sends to. Never holds connector values. */
	stateFile: string;
	trustedSender: (sender: unknown) => boolean;
	confirmOptIn: (scope: ConnectorScope) => Promise<boolean>;
	fetch?: typeof fetch;
};

type Scope = { base: string; userId: string; orgId: string; id: string };

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Consent = { syncId: string; initial: string; removing: boolean };
type State = Record<string, Consent>;

function savedScope(id: string): Scope | undefined {
	try {
		const parts: unknown = JSON.parse(id);
		if (!Array.isArray(parts) || parts.length !== 3 || !parts.every(part => typeof part === "string" && part.length > 0)) return;
		const [base, userId, orgId] = parts;
		if (ORG_ID.test(orgId) && JSON.stringify(parts) === id) return { id, base, userId, orgId };
	} catch {
		// One malformed key must not hide another workspace's stop control.
	}
	return undefined;
}

function checkedBase(raw: unknown) {
	return parseCloudBaseUrl(raw).href.replace(/\/+$/, "");
}

export function createCloudConnectors(deps: CloudConnectorsDeps) {
	const fetchImpl = deps.fetch ?? fetch;
	const failed = new Set<string>();
	const unsavedStops = new Set<string>();
	let generation = 0;
	// Keep the last generation even after a cancelled prompt. An older upload
	// may still be unwinding and must never lose a later stop.
	const changes = new Map<string, number>();
	const exportKey = createHmac("sha256", deps.desktopToken).update("ao-desktop-connector-export-v1").digest();
	let queue: Promise<unknown> = Promise.resolve();
	let queuedResync: Promise<boolean> | null = null;

	const serial = <T>(run: () => Promise<T>): Promise<T> => {
		const next = queue.then(run, run);
		queue = next.catch(() => undefined);
		return next;
	};
	const read = async (): Promise<State> => {
		try {
			const state = JSON.parse(await readFile(deps.stateFile, "utf8")) as State;
			if (!state || typeof state !== "object" || Array.isArray(state) || Object.entries(state).some(([id, entry]) =>
				savedScope(id) && (!entry || !ORG_ID.test(entry.syncId) || typeof entry.initial !== "string" || typeof entry.removing !== "boolean"))) {
				throw new AoError("CLOUD_CONNECTORS_INVALID", "Cannot read connector sync settings.");
			}
			return state;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
	};
	// A stop must reach disk even if an export is blocked. Serialize just the
	// file updates and merge each workspace into the latest state on disk.
	let writes = Promise.resolve();
	const updateConsent = (id: string, update: (prior?: Consent) => Consent | undefined) => {
		const next = writes.then(async () => {
			const state = await read();
			const consent = update(state[id]);
			if (consent) state[id] = consent;
			else delete state[id];
			await mkdir(path.dirname(deps.stateFile), { recursive: true });
			const temp = `${deps.stateFile}.${process.pid}.tmp`;
			await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
			await rename(temp, deps.stateFile);
		});
		writes = next.catch(() => undefined);
		return next;
	};
	const scope = (input: unknown, accountOnly = false): Scope => {
		const { baseUrl, userId, orgId } = (input ?? {}) as ConnectorScope;
		const base = checkedBase(baseUrl);
		if (typeof userId !== "string" || !userId || typeof orgId !== "string" || (!(accountOnly && orgId === "") && !ORG_ID.test(orgId))) {
			throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account or workspace changed.");
		}
		return { base, userId, orgId, id: JSON.stringify([base, userId, orgId]) };
	};
	const checkAccount = async (target: Scope) => {
		if (target.userId !== await deps.accountId()) throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account changed.");
	};
	const persistStop = async (target: Scope) => {
		// A locked keychain must suspend this workspace, but a known different
		// account cannot schedule deletion on the owner's next sign-in.
		const user = await deps.accountId().catch(() => undefined);
		if (!user || user === target.userId) unsavedStops.add(target.id);
		if (user !== target.userId) throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account changed.");
		await updateConsent(target.id, prior => prior && { ...prior, removing: true });
		unsavedStops.delete(target.id);
	};
	const call = async (target: Scope, method: "GET" | "PUT" | "DELETE", revision?: string, upload?: { started: number; body: string }) => {
		const credential = await deps.getCredential();
		if (!credential?.token || credential.userId !== target.userId || checkedBase(await deps.controlPlaneUrl()) !== target.base) {
			throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account or server changed.");
		}
		if (method !== "GET") await checkAccount(target);
		// Stop can be persisted while either account lookup is pending.
		// There must be no await between this check and dispatch.
		if (upload && (unsavedStops.has(target.id) || (changes.get(target.id) ?? 0) > upload.started)) return null;
		const body = upload?.body;
		const response = await fetchImpl(`${target.base}/api/cloud/v1/orgs/${target.orgId}/me/connectors`, {
			method,
			headers: { authorization: `Bearer ${credential.token}`, ...(revision ? { "if-match": JSON.stringify(revision) } : {}), ...(body ? { "content-type": "application/json" } : {}) },
			body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new AoError("CLOUD_CONNECTORS_REFUSED", "Cloud refused connector sync.");
		const answer = await response.json().catch(() => null) as CloudConnectors | null;
		if (answer?.accountId !== target.userId || typeof answer.revision !== "string" || !answer.revision ||
			typeof answer.saved !== "boolean" || !Array.isArray(answer.connectors) || answer.saved !== !!answer.syncId) {
			throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Cloud did not confirm connector sync.");
		}
		return { ...answer, leaseExpired: connectorLeaseExpired(answer.updatedAt, response.headers.get("date")) };
	};
	const send = async (target: Scope, state: State, started: number, optIn = false) => {
		if (unsavedStops.has(target.id)) return false;
		const current = await call(target, "GET");
		if (!current) return false;
		if (optIn) {
			const ownSync = current.saved && current.syncId === state[target.id]?.syncId;
			if (current.saved && !ownSync && !current.leaseExpired) {
				throw new AoError("CLOUD_CONNECTORS_BUSY", "Another desktop is syncing this workspace.");
			}
			if ((changes.get(target.id) ?? 0) > started) return false;
			state[target.id] = { syncId: ownSync ? state[target.id].syncId : randomUUID(), initial: current.revision, removing: false };
			await updateConsent(target.id, () => state[target.id]);
		}
		const consent = state[target.id];
		if (!consent) return false;
		if (current.syncId !== consent.syncId && current.revision !== consent.initial) {
			await updateConsent(target.id, () => undefined);
			return true;
		}
		if (current.saved && current.syncId !== consent.syncId && !current.leaseExpired) {
			throw new AoError("CLOUD_CONNECTORS_BUSY", "Another desktop is syncing this workspace.");
		}
		if (consent.removing) {
			const result = await call(target, "DELETE", current.revision);
			if (!result || result.saved) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Cloud did not confirm removal.");
			await updateConsent(target.id, () => undefined);
			return true;
		}
		const daemon = deps.daemonUrl();
		if (!daemon) throw new AoError("DAEMON_NOT_READY", "AO is still starting.");
		const settings = await fetchImpl(`${daemon}/api/v1/settings`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
		const config = await settings.json() as { cloudEnabled?: boolean; cloudControlPlaneUrl?: string };
		if (!settings.ok || config.cloudEnabled !== true || checkedBase(config.cloudControlPlaneUrl) !== target.base) {
			throw new AoError("CLOUD_NOT_CONFIGURED", "Cloud is unavailable.");
		}
		const challenge = randomUUID();
		const minute = Math.floor(Date.now() / 60_000);
		const renewal = createHmac("sha256", exportKey).update(`renew:${minute}:${challenge}`).digest("base64");
		const response = await fetchImpl(`${daemon}/api/v1/desktop/connectors/cloud`, {
			headers: { "X-AO-Connector-Challenge": challenge, "X-AO-Connector-Renew": renewal },
			redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
		});
		let connectors: unknown;
		try {
			const { sealed } = await response.json() as { sealed: string };
			const envelope = Buffer.from(sealed, "base64");
			const cipher = createDecipheriv("aes-256-gcm", exportKey, envelope.subarray(0, 12));
			cipher.setAAD(Buffer.from(challenge));
			cipher.setAuthTag(envelope.subarray(-16));
			connectors = JSON.parse(Buffer.concat([cipher.update(envelope.subarray(12, -16)), cipher.final()]).toString());
		} catch {
			throw new AoError("CONNECTORS_EXPORT_FAILED", "Could not read connectors.");
		}
		if (!response.ok || !Array.isArray(connectors) || daemon !== deps.daemonUrl()) {
			throw new AoError("CONNECTORS_EXPORT_FAILED", "Could not read connectors.");
		}
		if ((changes.get(target.id) ?? 0) > started) return false;
		const result = await call(target, "PUT", current.revision, { started, body: JSON.stringify({ syncId: consent.syncId, connectors }) });
		if (!result) return false;
		if (result.syncId !== consent.syncId) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Cloud did not confirm the upload.");
		return true;
	};
	const change = async (input: unknown, removing: boolean) => {
		const target = scope(input);
		const started = ++generation;
		changes.set(target.id, started);
		try {
			if (!removing) {
				await checkAccount(target);
				if (unsavedStops.has(target.id) || !await deps.confirmOptIn({ baseUrl: target.base, userId: target.userId, orgId: target.orgId })) return;
				if (changes.get(target.id) !== started) return;
			}
			// Start persistence immediately, but reserve the network queue position
			// synchronously so a later resync cannot overtake the stop.
			const recorded = removing ? persistStop(target) : Promise.resolve();
			const sent = serial(async () => {
				await recorded;
				await checkAccount(target);
				const state = await read();
				if (removing && !state[target.id]?.removing) return;
				await send(target, state, started, !removing);
				failed.delete(target.id);
			});
			await Promise.all([recorded, sent]);
		} catch (error) {
			if (removing) failed.add(target.id);
			throw error;
		}
	};
	return {
		async status(input: unknown): Promise<CloudConnectorsSending> {
			const target = scope(input, true);
			await checkAccount(target);
			const state = await read();
			const consent = state[target.id];
			const otherWorkspaces = Object.entries(state).flatMap(([id, entry]) => {
				const saved = savedScope(id);
				if (!saved || saved.base !== target.base || saved.userId !== target.userId || saved.orgId === target.orgId) return [];
				return [{ orgId: saved.orgId, removalPending: entry.removing, failed: failed.has(id) || undefined, stopNotSaved: unsavedStops.has(id) || undefined }];
			});
			return { otherWorkspaces, sending: consent?.removing === false, removalPending: consent?.removing === true,
				stopNotSaved: unsavedStops.has(target.id) || undefined,
				syncId: consent?.syncId, initialRevision: consent?.initial, failed: failed.has(target.id) || undefined };
		},
		sync: (input: unknown) => change(input, false),
		stop: (input: unknown) => change(input, true),
		resync(): Promise<boolean> {
			if (queuedResync) return queuedResync;
			const started = generation;
			queuedResync = serial(async () => {
				queuedResync = null;
				const state = await read();
				const ids = new Set([...Object.keys(state), ...unsavedStops]);
				const targets = Array.from(ids, savedScope).filter((value): value is Scope => !!value);
				const stopping = (id: string) => unsavedStops.has(id) || state[id]?.removing === true;
				targets.sort((a, b) => Number(stopping(b.id)) - Number(stopping(a.id)));
				if (!targets.length) return false;
				const user = await deps.accountId();
				if (!user) return false;
				const base = checkedBase(await deps.controlPlaneUrl());
				let changed = false;
				let failure: unknown;
				for (const target of targets) {
					if (target.base !== base || target.userId !== user) continue;
					const { id } = target;
					// A later stop owns its persistence and queued deletion.
					if ((changes.get(id) ?? 0) > started) continue;
					try {
						if (unsavedStops.has(id)) {
							await persistStop(target);
							if (state[id]) state[id].removing = true;
						}
						if (await send(target, state, started)) changed = true;
						failed.delete(id);
					} catch (error) {
						failed.add(id);
						failure = error;
					}
				}
				if (failure) throw failure;
				return changed;
			});
			return queuedResync;
		},
	};
}

export function registerCloudConnectorsIpc(
	ipcMain: { handle(channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void },
	deps: CloudConnectorsDeps,
	timers: { setInterval: typeof setInterval } = { setInterval },
) {
	const connectors = createCloudConnectors(deps);
	const guard = <T>(run: (...args: unknown[]) => T) => (event: unknown, ...args: unknown[]): T => {
		const { sender, senderFrame } = (event ?? {}) as { sender?: unknown; senderFrame?: { parent: unknown } | null };
		if (!senderFrame || senderFrame.parent !== null || !deps.trustedSender(sender)) {
			throw new AoError("CLOUD_CONNECTORS_UNTRUSTED_SENDER", "Cloud connectors are only available from the app window.");
		}
		return run(...args);
	};
	ipcMain.handle(CLOUD_CONNECTORS_STATUS_CHANNEL, guard((orgId) => connectors.status(orgId)));
	ipcMain.handle(CLOUD_CONNECTORS_SYNC_CHANNEL, guard((orgId) => connectors.sync(orgId)));
	ipcMain.handle(CLOUD_CONNECTORS_STOP_CHANNEL, guard((orgId) => connectors.stop(orgId)));
	ipcMain.handle(CLOUD_CONNECTORS_RESYNC_CHANNEL, guard(() => connectors.resync()));
	const renew = () => {
		if (deps.daemonUrl()) void connectors.resync().catch(() => undefined);
	};
	renew();
	const timer = timers.setInterval(renew, CLOUD_CONNECTORS_RESYNC_MS);
	(timer as { unref?: () => void }).unref?.();
	return { ...connectors, renew };
}
