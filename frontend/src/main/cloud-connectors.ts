import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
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
export type CloudConnectorsSending = { sending: boolean; removalPending: boolean; syncId?: string; failed?: boolean };

export type CloudConnectorsDeps = {
	daemonUrl: () => string | null;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getCredential: () => Promise<{ token: string; userId: string } | null>;
	/** The signed-in Cloud user's id, read from the stored sign-in. */
	accountId: () => Promise<string | undefined>;
	/** Under ~/.ao: which (control plane, user, org) this desktop sends to. Never holds connector values. */
	stateFile: string;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
};

type Scope = { base: string; userId: string; orgId: string; id: string };

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Consent = { syncId: string; initial: string; removing: boolean };
type State = Record<string, Consent>;

function checkedBase(raw: unknown) {
	return parseCloudBaseUrl(raw).href.replace(/\/+$/, "");
}

export function createCloudConnectors(deps: CloudConnectorsDeps) {
	const fetchImpl = deps.fetch ?? fetch;
	const failed = new Set<string>();
	let generation = 0;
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
			if (!state || typeof state !== "object" || Array.isArray(state) || Object.values(state).some((entry) =>
				!entry || !ORG_ID.test(entry.syncId) || typeof entry.initial !== "string" || typeof entry.removing !== "boolean")) {
				throw new AoError("CLOUD_CONNECTORS_INVALID", "Cannot read connector sync settings.");
			}
			return state;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
	};
	const save = async (state: State) => {
		await mkdir(path.dirname(deps.stateFile), { recursive: true });
		const temp = `${deps.stateFile}.${process.pid}.tmp`;
		await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
		await rename(temp, deps.stateFile);
	};
	const scope = async (input: unknown): Promise<Scope> => {
		const { baseUrl, userId, orgId } = (input ?? {}) as ConnectorScope;
		const base = checkedBase(await deps.controlPlaneUrl());
		if (!userId || userId !== await deps.accountId() || checkedBase(baseUrl) !== base || typeof orgId !== "string" || !ORG_ID.test(orgId)) {
			throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account or workspace changed.");
		}
		return { base, userId, orgId, id: JSON.stringify([base, userId, orgId]) };
	};
	const call = async (target: Scope, method: "GET" | "PUT" | "DELETE", revision?: string, body?: string) => {
		const credential = await deps.getCredential();
		if (!credential?.token || credential.userId !== target.userId || checkedBase(await deps.controlPlaneUrl()) !== target.base) {
			throw new AoError("CLOUD_ACCOUNT_CHANGED", "Cloud account or server changed.");
		}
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
		return answer;
	};
	const send = async (target: Scope, state: State, started: number, optIn = false) => {
		const current = await call(target, "GET");
		if (optIn) {
			if (current.saved && current.syncId !== state[target.id]?.syncId &&
				(!current.updatedAt || !(Date.parse(current.updatedAt) + 30 * 60_000 < Date.now()))) {
				throw new AoError("CLOUD_CONNECTORS_BUSY", "Another desktop is syncing this workspace.");
			}
			if (started !== generation) return false;
			state[target.id] = { syncId: randomUUID(), initial: current.revision, removing: false };
			await save(state);
		}
		const consent = state[target.id];
		if (!consent) return false;
		if (current.syncId !== consent.syncId && (current.revision !== consent.initial || (consent.removing && current.saved))) {
			delete state[target.id];
			await save(state);
			return true;
		}
		if (consent.removing) {
			const result = await call(target, "DELETE", current.revision);
			if (result.saved) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Cloud did not confirm removal.");
			delete state[target.id];
			await save(state);
			return true;
		}
		const daemon = deps.daemonUrl();
		if (!daemon) throw new AoError("DAEMON_NOT_READY", "AO is still starting.");
		const settings = await fetchImpl(`${daemon}/api/v1/settings`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
		const config = await settings.json() as { cloudEnabled?: boolean; cloudControlPlaneUrl?: string };
		if (!settings.ok || config.cloudEnabled !== true || checkedBase(config.cloudControlPlaneUrl) !== target.base) {
			throw new AoError("CLOUD_NOT_CONFIGURED", "Cloud is unavailable.");
		}
		const response = await fetchImpl(`${daemon}/api/v1/desktop/connectors/cloud`, {
			redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
		});
		const exported = await response.json().catch(() => null) as { connectors?: unknown } | null;
		if (!response.ok || !Array.isArray(exported?.connectors) || daemon !== deps.daemonUrl()) {
			throw new AoError("CONNECTORS_EXPORT_FAILED", "Could not read connectors.");
		}
		if (started !== generation) return false;
		const result = await call(target, "PUT", current.revision, JSON.stringify({ syncId: consent.syncId, connectors: exported.connectors }));
		if (result.syncId !== consent.syncId) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Cloud did not confirm the upload.");
		return true;
	};
	return {
		async status(input: unknown): Promise<CloudConnectorsSending> {
			const target = await scope(input);
			const consent = (await read())[target.id];
			return { sending: consent?.removing === false, removalPending: consent?.removing === true,
				syncId: consent?.syncId, failed: failed.has(target.id) || undefined };
		},
		sync(input: unknown) {
			const started = ++generation;
			return serial(async () => { const target = await scope(input); await send(target, await read(), started, true); failed.delete(target.id); });
		},
		stop(input: unknown) {
			const started = ++generation;
			return serial(async () => {
				const target = await scope(input);
				const state = await read();
				if (!state[target.id]) return;
				state[target.id].removing = true;
				await save(state);
				await send(target, state, started);
				failed.delete(target.id);
			});
		},
		resync(): Promise<boolean> {
			if (queuedResync) return queuedResync;
			const started = generation;
			queuedResync = serial(async () => {
				queuedResync = null;
				const state = await read();
				const ids = Object.keys(state).sort((a, b) => Number(state[b].removing) - Number(state[a].removing));
				if (!ids.length) return false;
				const user = await deps.accountId();
				if (!user) return false;
				const base = checkedBase(await deps.controlPlaneUrl());
				let changed = false;
				let failure: unknown;
				for (const id of ids) {
					const [server, userId, orgId] = JSON.parse(id) as string[];
					if (server !== base || user !== userId || typeof orgId !== "string" || !ORG_ID.test(orgId)) continue;
					try {
						if (await send({ base, userId, orgId, id }, state, started)) changed = true;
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
): ReturnType<typeof createCloudConnectors> {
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
	const timer = timers.setInterval(() => {
		void connectors.resync().catch(() => undefined);
	}, CLOUD_CONNECTORS_RESYNC_MS);
	(timer as { unref?: () => void }).unref?.();
	return connectors;
}
