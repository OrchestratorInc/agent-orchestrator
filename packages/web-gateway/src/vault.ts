import type { GatewayConfig } from "./config";
import { isRecord } from "./http";
import { isMachineId, machineOrigin, machineView, pairMachine, probeMachine, readMachines, verifyMachine, type Machine, type MachineHealth, type MachineView } from "./machines";
import { authenticate, jwtClaim, randomToken, type AccountUser, type Grant } from "./workos";
import { fitHostLabel } from "../../shared/hosts/host-label";

export interface VaultStorage {
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<void>;
	delete(key: string): Promise<boolean>;
	deleteAll(): Promise<void>;
	setAlarm(at: number): Promise<void>;
}

type StoredSession = Grant & { storedAt: string; usedAt: number };
type StoredPreview = { hostId: string; sessionId: string; expiresAt: number };

export type Account = { authProvider: "workos"; user: AccountUser; storedAt: string };
export type Credential = { status: "ok"; token: string; userId: string } | { status: "signed-out" } | { status: "unavailable" };
export type MachineTarget = { status: "online"; origin: string; hostId: string; token: string } | { status: MachineFailure };
export type MachineFailure = Exclude<MachineHealth, "online"> | "signed-out" | "unavailable" | "unknown";
export type MachineList = { status: "ok"; hosts: MachineView[] } | { status: "signed-out" | "unavailable" };
export type MachineConnection = { status: "online"; host: MachineView } | { status: MachineFailure };

export const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const TOUCH_MS = 60 * 60 * 1000;
const REFRESH_LEEWAY_MS = 60_000;
const DIRECTORY_FRESH_MS = 10_000;
const VERIFIED_FRESH_MS = 120_000;
const DIRECTORY_TIMEOUT_MS = 15_000;
const PREVIEW_MS = 12 * 60 * 60 * 1000;
const PREVIEW_ID = /^[\w-]{1,128}$/;

type DirectoryRead = { status: "ok"; machines: Machine[]; hostKeys: boolean } | { status: "signed-out" | "unavailable" };

/**
 * One browser session's secrets: its Orchestrator Cloud tokens and its
 * machines' credentials. One instance serves a session, so a rotating refresh
 * token is spent once however many tabs and requests need it.
 */
export class SessionVault {
	private refreshing: Promise<Credential> | null = null;
	private reading: Promise<DirectoryRead> | null = null;
	private directory: { at: number; machines: Machine[]; hostKeys: boolean } | null = null;
	private readonly verified = new Map<string, { url: string; at: number }>();

	constructor(
		private readonly storage: VaultStorage,
		private readonly config: GatewayConfig,
		private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
		private readonly now: () => number = Date.now,
	) {}

	async open(grant: Grant): Promise<void> {
		await this.save({ ...grant, storedAt: new Date(this.now()).toISOString(), usedAt: this.now() });
	}

	async account(): Promise<Account | null> {
		const session = await this.session();
		if (!session) return null;
		if (this.now() - session.usedAt > TOUCH_MS) await this.save({ ...session, usedAt: this.now() });
		return { authProvider: "workos", user: session.user, storedAt: session.storedAt };
	}

	/** Ends the session here and names the WorkOS one to end with it. */
	async close(): Promise<string | null> {
		const session = await this.storage.get<StoredSession>("session");
		await this.forget();
		const id = session ? jwtClaim(session.accessToken, "sid") : undefined;
		return typeof id === "string" && id !== "" ? id : null;
	}

	/** Whether the session has gone unused for its whole life; the alarm calls this. */
	async expireIfIdle(): Promise<void> {
		const session = await this.storage.get<StoredSession>("session");
		if (session && this.now() - session.usedAt < SESSION_IDLE_MS) await this.storage.setAlarm(session.usedAt + SESSION_IDLE_MS);
		else await this.forget();
	}

	async credential(): Promise<Credential> {
		const session = await this.session();
		if (!session) return { status: "signed-out" };
		const expiry = jwtClaim(session.accessToken, "exp");
		if (typeof expiry === "number" && expiry * 1000 > this.now() + REFRESH_LEEWAY_MS) {
			return { status: "ok", token: session.accessToken, userId: session.user.id };
		}
		this.refreshing ??= this.refresh(session).finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	async listMachines(): Promise<MachineList> {
		const read = await this.readDirectory(true);
		return read.status === "ok" ? { status: "ok", hosts: read.machines.map(machineView) } : read;
	}

	async connectMachine(hostId: string): Promise<MachineConnection> {
		const found = await this.machine(hostId);
		if (found.status !== "ok") return found;
		const health = await probeMachine(found.machine, this.config.allowInsecureHosts, this.fetchImpl);
		if (health !== "online") {
			this.verified.delete(hostId);
			return { status: health };
		}
		this.verified.set(hostId, { url: found.machine.url, at: this.now() });
		return { status: "online", host: machineView(found.machine) };
	}

	/** Where a request for this machine goes and what it carries, once the machine has proved who it is. */
	async machineTarget(hostId: string): Promise<MachineTarget> {
		const found = await this.machine(hostId);
		if (found.status !== "ok") return found;
		const { machine } = found;
		const verified = this.verified.get(hostId);
		if (!verified || verified.url !== machine.url || this.now() - verified.at > VERIFIED_FRESH_MS) {
			const health = await verifyMachine(machine, this.config.allowInsecureHosts, this.fetchImpl);
			if (health !== "online") {
				this.verified.delete(hostId);
				return { status: health };
			}
			this.verified.set(hostId, { url: machine.url, at: this.now() });
		}
		return { status: "online", origin: machineOrigin(machine.url, this.config.allowInsecureHosts)!, hostId, token: machine.token };
	}

	/** After a machine refused its credential: the next use reads the account's list again. */
	async distrustMachine(hostId: string): Promise<void> {
		this.verified.delete(hostId);
		this.directory = null;
	}

	async pairMachine(input: { label: string; url: string; password: string; expectedHostId?: string }): Promise<MachineConnection> {
		const directory = await this.readDirectory(true);
		if (directory.status !== "ok") return directory;
		const credential = await this.credential();
		if (credential.status !== "ok") return credential;
		const label = fitHostLabel(input.label);
		const paired = await pairMachine({ ...input, label }, { userId: credential.userId, takesHostKeys: directory.hostKeys }, this.config.allowInsecureHosts, this.fetchImpl);
		if (paired.status !== "paired") return paired;
		if (!await this.writeMachine(paired.hostId, paired.registration)) return { status: "unavailable" };
		return { status: "online", host: { hostId: paired.hostId, label, url: paired.registration.url } };
	}

	async renameMachine(hostId: string, label: string): Promise<boolean> {
		const found = await this.machine(hostId);
		if (found.status !== "ok") return false;
		const { url, token } = found.machine;
		return this.writeMachine(hostId, { label: fitHostLabel(label), url, token });
	}

	/** An unguessable name for each session's files on one machine, usable without the session cookie. */
	async createPreviews(hostId: string, sessionIds: string[]): Promise<Record<string, string> | null> {
		if (!sessionIds.every((id) => PREVIEW_ID.test(id)) || (await this.machine(hostId)).status !== "ok") return null;
		const names = await Promise.all(sessionIds.map(async (sessionId) => {
			const pointer = `preview-of:${hostId}:${sessionId}`;
			const current = await this.storage.get<string>(pointer);
			const kept = current ? await this.storage.get<StoredPreview>(`preview:${current}`) : undefined;
			const id = kept && current ? current : randomToken(24);
			await this.storage.put<StoredPreview>(`preview:${id}`, { hostId, sessionId, expiresAt: this.now() + PREVIEW_MS });
			await this.storage.put(pointer, id);
			return [sessionId, id] as const;
		}));
		return Object.fromEntries(names);
	}

	async preview(id: string): Promise<{ hostId: string; sessionId: string } | null> {
		const preview = await this.storage.get<StoredPreview>(`preview:${id}`);
		if (!preview) return null;
		if (preview.expiresAt > this.now() && await this.session()) return { hostId: preview.hostId, sessionId: preview.sessionId };
		await this.storage.delete(`preview:${id}`);
		return null;
	}

	private async session(): Promise<StoredSession | null> {
		const session = await this.storage.get<StoredSession>("session");
		if (!session) return null;
		if (this.now() - session.usedAt < SESSION_IDLE_MS) return session;
		await this.forget();
		return null;
	}

	private async save(session: StoredSession): Promise<void> {
		await this.storage.put("session", session);
		await this.storage.setAlarm(session.usedAt + SESSION_IDLE_MS);
	}

	private async forget(): Promise<void> {
		this.directory = null;
		this.verified.clear();
		await this.storage.deleteAll();
	}

	private async refresh(session: StoredSession): Promise<Credential> {
		const result = await authenticate(this.config, { grant_type: "refresh_token", refresh_token: session.refreshToken }, this.fetchImpl);
		const current = await this.storage.get<StoredSession>("session");
		if (current?.refreshToken !== session.refreshToken) return { status: current ? "unavailable" : "signed-out" };
		if (result.status === "refused" || (result.status === "ok" && result.grant.user.id !== session.user.id)) {
			await this.forget();
			return { status: "signed-out" };
		}
		if (result.status === "unavailable") return { status: "unavailable" };
		await this.save({ ...result.grant, storedAt: session.storedAt, usedAt: this.now() });
		return { status: "ok", token: result.grant.accessToken, userId: result.grant.user.id };
	}

	private async machine(hostId: string): Promise<{ status: "ok"; machine: Machine } | { status: "signed-out" | "unavailable" | "unknown" }> {
		if (!isMachineId(hostId)) return { status: "unknown" };
		const directory = await this.readDirectory(false);
		if (directory.status !== "ok") return directory;
		const machine = directory.machines.find((candidate) => candidate.hostId === hostId);
		return machine ? { status: "ok", machine } : { status: "unknown" };
	}

	private async readDirectory(fresh: boolean): Promise<DirectoryRead> {
		const cached = this.directory;
		if (cached && this.now() - cached.at < (fresh ? 0 : DIRECTORY_FRESH_MS)) return { status: "ok", machines: cached.machines, hostKeys: cached.hostKeys };
		this.reading ??= this.fetchDirectory().finally(() => {
			this.reading = null;
		});
		const read = await this.reading;
		// A Cloud outage must not cut off machines whose credentials are already known.
		if (read.status === "unavailable" && !fresh && cached && await this.session()) return { status: "ok", machines: cached.machines, hostKeys: cached.hostKeys };
		return read;
	}

	private async fetchDirectory(): Promise<DirectoryRead> {
		const credential = await this.credential();
		if (credential.status !== "ok") return credential;
		try {
			const response = await this.fetchImpl(`${this.config.controlPlaneUrl}/api/cloud/v1/me/hosts`, {
				redirect: "manual",
				headers: { accept: "application/json", authorization: `Bearer ${credential.token}` },
				signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
			});
			if (!response.ok) {
				await response.body?.cancel();
				return { status: "unavailable" };
			}
			const body: unknown = await response.json();
			const machines = readMachines(body);
			const hostKeys = isRecord(body) && body.hostKeys === true;
			if (await this.session()) this.directory = { at: this.now(), machines, hostKeys };
			return { status: "ok", machines, hostKeys };
		} catch {
			return { status: "unavailable" };
		}
	}

	private async writeMachine(hostId: string, registration: { label: string; url: string; token: string; hostKey?: string }): Promise<boolean> {
		const credential = await this.credential();
		if (credential.status !== "ok") return false;
		try {
			const response = await this.fetchImpl(`${this.config.controlPlaneUrl}/api/cloud/v1/me/hosts/${encodeURIComponent(hostId)}`, {
				method: "PUT",
				redirect: "manual",
				headers: { "content-type": "application/json", authorization: `Bearer ${credential.token}` },
				body: JSON.stringify(registration),
			});
			await response.body?.cancel();
			this.directory = null;
			return response.ok;
		} catch {
			return false;
		}
	}
}
