import { createHash } from "node:crypto";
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

export type { CloudConnectors };

/**
 * Whether this desktop sends its connectors to the signed-in account in an org, and whether a removal from
 * Cloud it asked for is not confirmed yet (retried in the background until it is).
 */
export type CloudConnectorsSending = { sending: boolean; removalPending: boolean };

export type CloudConnectorsDeps = {
	daemonUrl: () => string | null;
	controlPlaneUrl: ControlPlaneUrlResolver;
	getToken: () => Promise<string | null>;
	/** The signed-in Cloud user's id, read from the stored sign-in. */
	accountId: () => Promise<string | undefined>;
	/** Under ~/.ao: which (control plane, user, org) this desktop sends to. Never holds connector values. */
	stateFile: string;
	trustedSender: (sender: unknown) => boolean;
	fetch?: typeof fetch;
};

type Scope = { base: string; userId: string; orgId: string; id: string };

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCloudConnectors(value: unknown): value is CloudConnectors {
	const body = value as Partial<CloudConnectors> | null;
	return typeof body === "object" && body !== null && typeof body.saved === "boolean" && Array.isArray(body.connectors);
}

const hashOf = (body: string) => createHash("sha256").update(body).digest("hex");

/**
 * Sends this desktop's connectors to Orchestrator Cloud. Sending is turned on
 * per control plane, Cloud user and org, on this desktop only, and kept in
 * `stateFile`; the 10-minute resync sends only to those. Every operation runs
 * one at a time, and turning sending on or off supersedes a resync already
 * running, so a stop is never undone by an upload that started before it.
 */
export function createCloudConnectors(deps: CloudConnectorsDeps) {
	const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
	const sent = new Map<string, string>();
	let generation = 0;
	let queue: Promise<unknown> = Promise.resolve();
	let queuedResync: Promise<boolean> | null = null;

	const serial = <T>(run: () => Promise<T>): Promise<T> => {
		const next = queue.then(run, run);
		queue = next.catch(() => undefined);
		return next;
	};

	type State = { sending: string[]; removing: string[] };

	const readState = async (): Promise<State> => {
		const strings = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : []);
		try {
			const body = JSON.parse(await readFile(deps.stateFile, "utf8")) as { sending?: unknown; removing?: unknown };
			return { sending: strings(body.sending), removing: strings(body.removing) };
		} catch {
			return { sending: [], removing: [] };
		}
	};

	/** Records whether this desktop sends to id, and whether a removal from Cloud is still owed for it. */
	const setState = async (id: string, sending: boolean, removing: boolean): Promise<void> => {
		const current = await readState();
		const toggle = (list: string[], on: boolean) => (on ? [...new Set([...list, id])] : list.filter((one) => one !== id));
		const next = { sending: toggle(current.sending, sending), removing: toggle(current.removing, removing) };
		await mkdir(path.dirname(deps.stateFile), { recursive: true });
		const temp = `${deps.stateFile}.${process.pid}.tmp`;
		await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
		await rename(temp, deps.stateFile);
	};

	const scopesOf = (ids: string[], cp: string, userId: string): Scope[] => ids
		.map((id) => { try { return JSON.parse(id) as unknown; } catch { return null; } })
		.filter((one): one is [string, string, string] => Array.isArray(one) && one[0] === cp && one[1] === userId && typeof one[2] === "string")
		.map(([, , orgId]) => ({ base: cp, userId, orgId, id: JSON.stringify([cp, userId, orgId]) }));

	/** Deletes from Cloud and forgets the owed removal only once Cloud confirms it. */
	const remove = async (target: Scope): Promise<CloudConnectors> => {
		const result = await call(target, "DELETE");
		await setState(target.id, false, false);
		return result;
	};

	const base = async (): Promise<string> => {
		const configured = await deps.controlPlaneUrl();
		if (!configured) throw new AoError("CLOUD_NOT_CONFIGURED", "No Orchestrator Cloud control plane is configured.");
		return parseCloudBaseUrl(configured).href.replace(/\/+$/, "");
	};

	const account = async (): Promise<string> => {
		const userId = await deps.accountId().catch(() => undefined);
		if (!userId) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud, then try again.");
		return userId;
	};

	const scope = async (orgId: unknown): Promise<Scope> => {
		if (typeof orgId !== "string" || !ORG_ID.test(orgId)) throw new AoError("INVALID_ORG", "Choose an Orchestrator Cloud workspace.");
		const [cp, userId] = [await base(), await account()];
		return { base: cp, userId, orgId, id: JSON.stringify([cp, userId, orgId]) };
	};

	const call = async (target: Scope, method: string, body?: string): Promise<CloudConnectors> => {
		const token = await deps.getToken().catch(() => null);
		if (!token) throw new AoError("CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud, then try again.");
		// The token must belong to the account sending was turned on for.
		if ((await deps.accountId().catch(() => undefined)) !== target.userId) {
			throw new AoError("CLOUD_ACCOUNT_CHANGED", "The Orchestrator Cloud account changed. Try again.");
		}
		const response = await fetchImpl(`${target.base}/api/cloud/v1/orgs/${target.orgId}/me/connectors`, {
			method,
			headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body } : {}),
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
		});
		const answer = (await response.json().catch(() => null)) as unknown;
		if (response.status === 404 || response.status === 405) throw new AoError("CLOUD_CONNECTORS_UNSUPPORTED", "Orchestrator Cloud does not take connectors yet.");
		if (!response.ok) {
			const message = (answer as { message?: unknown } | null)?.message;
			throw new AoError("CLOUD_CONNECTORS_REFUSED", typeof message === "string" && message ? message : `Orchestrator Cloud answered ${response.status}.`);
		}
		if (!isCloudConnectors(answer)) throw new AoError("CLOUD_CONNECTORS_UNCONFIRMED", "Orchestrator Cloud did not confirm the connectors. Try again.");
		return answer;
	};

	const exported = async (): Promise<string> => {
		const daemon = deps.daemonUrl();
		if (!daemon) throw new AoError("DAEMON_NOT_READY", "AO is still starting. Try again in a moment.");
		const response = await fetchImpl(`${daemon}/api/v1/desktop/connectors/cloud`, { signal: AbortSignal.timeout(60_000) });
		const body = (await response.json().catch(() => null)) as { connectors?: unknown; message?: unknown } | null;
		if (!response.ok || !Array.isArray(body?.connectors)) {
			throw new AoError("CONNECTORS_EXPORT_FAILED", typeof body?.message === "string" ? body.message : "The connectors could not be read.");
		}
		return JSON.stringify({ connectors: body.connectors });
	};

	const superseded = () => new AoError("CLOUD_CONNECTORS_SUPERSEDED", "Sending connectors to Orchestrator Cloud was turned off.");

	const resyncNow = async (): Promise<boolean> => {
		const started = generation;
		const cp = await base();
		const userId = await account();
		const state = await readState();
		const failed: unknown[] = [];
		// A removal Cloud has not confirmed is retried before anything is sent.
		for (const target of scopesOf(state.removing, cp, userId)) {
			try {
				await remove(target);
			} catch (error) {
				if (error instanceof AoError && error.code === "CLOUD_ACCOUNT_CHANGED") throw error;
				failed.push(error);
			}
		}
		const targets = scopesOf(state.sending, cp, userId);
		if (targets.length === 0) {
			if (failed.length > 0) throw failed[0];
			return false;
		}
		const body = await exported();
		const hash = hashOf(body);
		let changed = false;
		for (const target of targets) {
			if (sent.get(target.id) === hash) continue;
			if (started !== generation) break;
			try {
				await call(target, "PUT", body);
				sent.set(target.id, hash);
				changed = true;
			} catch (error) {
				// Another account's token must not reach the remaining orgs; any other org's failure is its own.
				if (error instanceof AoError && error.code === "CLOUD_ACCOUNT_CHANGED") throw error;
				failed.push(error);
			}
		}
		if (failed.length === 1) throw failed[0];
		if (failed.length > 1) {
			throw new AoError("CLOUD_CONNECTORS_PARTIAL", `Connectors could not be sent to ${failed.length} Orchestrator Cloud workspaces; they are retried on the next change or in 10 minutes.`);
		}
		return changed;
	};

	return {
		async status(orgId: unknown): Promise<CloudConnectorsSending> {
			const target = await scope(orgId);
			const state = await readState();
			return { sending: state.sending.includes(target.id), removalPending: state.removing.includes(target.id) };
		},
		sync(orgId: unknown): Promise<CloudConnectors> {
			const started = ++generation;
			return serial(async () => {
				const target = await scope(orgId);
				const body = await exported();
				if (started !== generation) throw superseded();
				// Consent is recorded before any value leaves: Cloud never holds connectors this desktop does not
				// know it sends, and a failed upload stays on and is retried by resync.
				await setState(target.id, true, false);
				const result = await call(target, "PUT", body);
				sent.set(target.id, hashOf(body));
				return result;
			});
		},
		stop(orgId: unknown): Promise<CloudConnectors> {
			++generation;
			return serial(async () => {
				const target = await scope(orgId);
				// Uploads stop at once; the removal stays owed until Cloud confirms it, and resync retries it.
				await setState(target.id, false, true);
				sent.delete(target.id);
				return remove(target);
			});
		},
		/**
		 * Retries removals Cloud has not confirmed, then resends to every org this desktop sends to when the
		 * export changed. Calls made while one waits share it.
		 */
		resync(): Promise<boolean> {
			if (queuedResync) return queuedResync;
			const run = serial(async () => {
				queuedResync = null;
				return resyncNow();
			});
			queuedResync = run;
			return run;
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
