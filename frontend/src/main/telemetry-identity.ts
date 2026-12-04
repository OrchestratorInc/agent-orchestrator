import { randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** Same file the daemon's telemetry Identity reads (adapters/telemetry/identity.go). */
export const TELEMETRY_OPT_OUT_FILE = "telemetry_opt_out";
/**
 * Present only while "Include my account identity" is on (off by default). The
 * daemon reads it before attaching github_actor or github_org to any export
 * (adapters/telemetry.ShareIdentityFile).
 */
export const TELEMETRY_SHARE_IDENTITY_FILE = "telemetry_share_identity";

/** What the daemon resolved about GitHub: the login only when sharing is on. */
export type TelemetryGithubIdentity = { login: string | null; signedIn: boolean };

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

/** The newest sequence the daemon applied, from the details of its 409. */
async function daemonSequence(response: Response): Promise<number | null> {
	try {
		const body = (await response.json()) as { details?: { lastSequence?: unknown } };
		const last = body.details?.lastSequence;
		return typeof last === "number" && Number.isFinite(last) ? last : null;
	} catch {
		return null;
	}
}

const CLOUD_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Desktop side of the PostHog identity: the opt-out and account-identity
 * switches (marker files the daemon also reads) and the loopback hand-off of the
 * signed-in AO Cloud user ID to the daemon. The email never goes through here and
 * is never sent to PostHog.
 */
export class TelemetryIdentityController {
	private cloudUserId: string | null = null;
	// The renderer has not resolved its Cloud session until the first hand-off.
	private known = false;
	private pushed = true;
	// Bumped whenever the daemon's copy goes stale (restart, or a new user), so an
	// in-flight hand-off to the previous daemon cannot mark the new one as synced.
	private generation = 0;
	// The generation whose state the daemon acknowledged (2xx), i.e. durably
	// recorded. Tracked apart from `pushed`, which also stops retrying against an
	// older daemon that has no such route.
	private ackedGeneration = -1;
	private unsupportedGeneration = -1;
	// Hand-offs run one at a time. A request cannot be recalled once sent, so two
	// in flight could commit in the opposite order and leave the daemon on the
	// older user; queued runs always send the latest state when their turn comes.
	private queue: Promise<void> = Promise.resolve();
	// Stamped on every POST so the daemon can refuse one that was delayed in
	// transit (a client timeout cannot recall it) until after a newer one landed.
	private sequence = 0;
	// The AO Cloud plan for the daemon's Sentry tag and sampling, in memory on
	// both sides, so it is replayed to a restarted daemon like the user.
	private plan: string | null = null;
	private planPushed = true;
	// Bumped on every invalidate, so a late answer from a daemon that already
	// left `ready` cannot mark the plan pushed for the next one.
	private planGeneration = 0;
	// Orders plan-only POSTs on the daemon's own plan counter, apart from the
	// identity sequence.
	private planSequence = 0;
	// Marker writes (opt-out, account identity) run one at a time in request
	// order, so an earlier request still awaiting mkdir cannot land after a
	// later one: the file and the broadcast always match the last request.
	private markerQueue: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly dataDir: string,
		private readonly origin: () => string | null,
		private readonly fetcher: Fetcher = fetch,
		private readonly broadcast: (optedOut: boolean) => void = () => undefined,
		private readonly broadcastShareIdentity: (share: boolean) => void = () => undefined,
	) {}

	isSharingIdentity(): boolean {
		return existsSync(path.join(this.dataDir, TELEMETRY_SHARE_IDENTITY_FILE));
	}

	setShareIdentity(share: boolean): Promise<boolean> {
		return this.serializeMarkerWrite(async () => {
			const file = path.join(this.dataDir, TELEMETRY_SHARE_IDENTITY_FILE);
			if (share) {
				await mkdir(this.dataDir, { recursive: true });
				await writeFile(file, "1\n", { mode: 0o600 });
			} else {
				await rm(file, { force: true });
			}
			this.broadcastShareIdentity(share);
			return share;
		});
	}

	private serializeMarkerWrite<T>(write: () => Promise<T>): Promise<T> {
		const run = this.markerQueue.then(write, write);
		this.markerQueue = run.catch(() => undefined);
		return run;
	}

	isOptedOut(): boolean {
		return existsSync(path.join(this.dataDir, TELEMETRY_OPT_OUT_FILE));
	}

	setOptedOut(optedOut: boolean): Promise<boolean> {
		return this.serializeMarkerWrite(async () => {
			const file = path.join(this.dataDir, TELEMETRY_OPT_OUT_FILE);
			if (optedOut) {
				await mkdir(this.dataDir, { recursive: true });
				await writeFile(file, "1\n", { mode: 0o600 });
				await rm(path.join(this.dataDir, "telemetry", "cli-usage-daily.json"), { force: true });
			} else {
				await rm(file, { force: true });
			}
			this.broadcast(optedOut);
			return optedOut;
		});
	}

	/**
	 * Records the signed-in user (null on sign-out) and pushes it to the daemon.
	 * Resolves true only when the daemon acknowledged exactly this state; the
	 * renderer notes the user only then. The daemon's record of the binding lets a
	 * sign-out or account switch rotate the anonymous install-scoped ID. Nothing
	 * is identified to PostHog. Unreachable daemon, an error response or a
	 * superseding call all resolve false.
	 */
	async setCloudUser(userId: string | null): Promise<boolean | "unsupported"> {
		if (userId !== null && !CLOUD_USER_ID_PATTERN.test(userId)) throw new Error("invalid cloud user id");
		this.known = true;
		this.cloudUserId = userId;
		this.pushed = false;
		const mine = ++this.generation;
		// A sign-out must hold even if the daemon never hears it (down,
		// restarting, or the app quits first): a daemon started later, for
		// example by the CLI, would otherwise restore the old binding.
		// Serialized with the hand-offs, and skipped if a later sign-in already
		// replaced this sign-out, so it cannot remove that account's binding.
		if (userId === null) await this.retireSignedOutBinding();
		await this.flush();
		if (this.ackedGeneration === mine) return true;
		return this.unsupportedGeneration === mine ? "unsupported" : false;
	}

	/**
	 * Marks the daemon's copy stale. Called whenever the daemon leaves `ready`: a
	 * restarted daemon (even on the same port) starts with an empty identity, so
	 * the next ready transition must replay the signed-in user.
	 */
	invalidate(): void {
		this.planGeneration++;
		if (this.plan !== null) this.planPushed = false;
		if (!this.known) return;
		this.pushed = false;
		this.generation++;
	}

	/**
	 * An explicit sign-out: records the signed-out state at once (so a later
	 * sign-in still orders after it), durably retires the binding before
	 * returning, then hands the sign-out to the daemon in the background. Used
	 * by cloud:signOut so the sign-out holds even if the app quits before the
	 * renderer reports it or the daemon is reachable.
	 */
	async signOut(): Promise<void> {
		this.known = true;
		this.cloudUserId = null;
		this.pushed = false;
		this.generation++;
		await this.retireSignedOutBinding();
		void this.flush();
	}

	/**
	 * Retires the Cloud binding of a signed-out desktop, serialized with the
	 * hand-offs and skipped if a later sign-in already replaced the sign-out, so
	 * it cannot remove that account's binding. Never rejects.
	 */
	retireSignedOutBinding(): Promise<void> {
		const retire = this.queue.then(() => (this.cloudUserId === null ? this.retireBinding() : undefined));
		this.queue = retire.catch(() => undefined);
		return this.queue;
	}

	/**
	 * Does what the daemon does on sign-out, durably: a new anonymous ID is
	 * written before the binding is removed, so no reader sees an unbound install
	 * still using the anonymous ID that may be linked to the account. The CLI
	 * usage summary of the retired identity is dropped too.
	 */
	private async retireBinding(): Promise<void> {
		const bound = path.join(this.dataDir, "telemetry_bound_user");
		try {
			if (!(await lstat(bound)).isFile()) return;
		} catch {
			return;
		}
		const anonymous = path.join(this.dataDir, "telemetry_anonymous_id");
		const temporary = `${anonymous}.${randomUUID()}.tmp`;
		await writeFile(temporary, `anon_${randomUUID()}\n`, { mode: 0o600 });
		await rename(temporary, anonymous);
		await rm(path.join(this.dataDir, "telemetry", "cli-usage-daily.json"), { force: true });
		await rm(bound, { force: true });
	}

	/** Retries the hand-off; called when the daemon becomes ready. */
	flush(): Promise<void> {
		const run = this.queue.then(() => this.flushOnce()).then(() => this.flushPlan());
		this.queue = run.catch(() => undefined);
		return run;
	}

	/** Records the plan (already from the fixed vocabulary) and hands it to the daemon. */
	setPlan(plan: string): Promise<void> {
		// Only a delivered plan is skipped; a pending one is retried.
		if (plan === this.plan && this.planPushed) return Promise.resolve();
		this.plan = plan;
		this.planPushed = false;
		return this.flush();
	}

	// A plan-only body on the identity route: no cloudUserId, so the daemon
	// leaves the identity alone, and its own sequence, so a delayed older plan
	// cannot replace a newer one.
	private async flushPlan(): Promise<void> {
		const plan = this.plan;
		if (plan === null || this.planPushed) return;
		const base = this.origin();
		if (!base) return;
		const generation = this.planGeneration;
		try {
			// As for the identity: a 409 on the first attempt means this process is
			// behind the daemon's plan counter, so it jumps past it once.
			for (let attempt = 0; attempt < 2; attempt++) {
				this.planSequence = Math.max(this.planSequence + 1, Date.now());
				const response = await this.request(base, "/internal/telemetry/identity", { method: "POST", body: { plan, sequence: this.planSequence } });
				if (this.plan !== plan || this.planGeneration !== generation) return;
				if (response.status === 409 && attempt === 0) {
					const last = await daemonSequence(response);
					if (last !== null) {
						this.planSequence = Math.max(this.planSequence, last);
						// Reading the body awaited: a newer plan, or a restart, leaves this one to the queued flush.
						if (this.plan !== plan || this.planGeneration !== generation) return;
						continue;
					}
				}
				// A daemon without plan support refuses the field (400) or the route (404/405): nothing to retry.
				this.planPushed = response.ok || response.status === 400 || response.status === 404 || response.status === 405;
				return;
			}
		} catch {
			// Daemon not reachable yet; flush() runs again on the next ready transition.
		}
	}

	/** Strictly increasing and still increasing across an app restart (wall-clock based). */
	private nextSequence(): number {
		this.sequence = Math.max(this.sequence + 1, Date.now());
		return this.sequence;
	}

	private async flushOnce(): Promise<void> {
		if (!this.known || this.pushed) return;
		const base = this.origin();
		if (!base) return;
		const sent = this.cloudUserId ?? "";
		const generation = this.generation;
		try {
			// Two attempts: a 409 on the first means this process's sequence is behind
			// the daemon's (an earlier app process, or the clock moved backward), so it
			// jumps past the daemon's value and sends the same, newest, state again.
			for (let attempt = 0; attempt < 2; attempt++) {
				const response = await this.request(base, "/internal/telemetry/identity", { method: "POST", body: { cloudUserId: sent, sequence: this.nextSequence() } });
				// An older daemon without the route answers 404/405; nothing to retry.
				if (generation !== this.generation) return;
				if (response.status === 409 && attempt === 0) {
					const last = await daemonSequence(response);
					if (last !== null) {
						this.sequence = Math.max(this.sequence, last);
						continue;
					}
				}
				const unsupported = response.status === 404 || response.status === 405;
				this.pushed = response.ok || unsupported;
				if (response.ok) this.ackedGeneration = generation;
				if (unsupported) this.unsupportedGeneration = generation;
				return;
			}
		} catch {
			// Daemon not reachable yet; flush() runs again on the next ready transition.
		}
	}

	/**
	 * What the daemon resolved from the authenticated GitHub account. The daemon
	 * returns the login only while sharing it is on; signedIn alone tells
	 * onboarding that GitHub sign-in is done.
	 */
	async githubIdentity(): Promise<TelemetryGithubIdentity> {
		const none = { login: null, signedIn: false };
		const base = this.origin();
		if (!base) return none;
		try {
			const response = await this.request(base, "/api/v1/telemetry/identity", { method: "GET" });
			if (!response.ok) return none;
			const body = (await response.json()) as { githubLogin?: unknown; githubSignedIn?: unknown };
			const login = typeof body.githubLogin === "string" && body.githubLogin !== "" ? body.githubLogin : null;
			return { login, signedIn: login !== null || body.githubSignedIn === true };
		} catch {
			return none;
		}
	}

	/**
	 * Records one renderer event, as handed to PostHog, in the daemon's local
	 * telemetry log (`ao telemetry log`). Best effort: a down daemon loses the
	 * log line, never the event.
	 */
	async recordExported(entry: { event: string; distinctId: string; properties: Record<string, unknown> }): Promise<void> {
		const base = this.origin();
		if (!base || this.isOptedOut()) return;
		try {
			await this.request(base, "/internal/telemetry/exported", { method: "POST", body: entry });
		} catch {
			// The log is a convenience; the export path does not depend on it.
		}
	}

	/**
	 * Watches the opt-out and account-identity markers, so a change made outside
	 * this app (`ao telemetry off` in a terminal) reaches the renderer at once,
	 * not on the next launch. Returns a stop function.
	 */
	watchMarkers(): () => void {
		let optedOut = this.isOptedOut();
		let share = this.isSharingIdentity();
		let watcher: FSWatcher | null = null;
		const check = () => {
			const nextOptedOut = this.isOptedOut();
			const nextShare = this.isSharingIdentity();
			if (nextOptedOut !== optedOut) {
				optedOut = nextOptedOut;
				this.broadcast(nextOptedOut);
			}
			if (nextShare !== share) {
				share = nextShare;
				this.broadcastShareIdentity(nextShare);
			}
		};
		try {
			watcher = watch(this.dataDir, (_event, filename) => {
				if (filename === null || filename === TELEMETRY_OPT_OUT_FILE || filename === TELEMETRY_SHARE_IDENTITY_FILE) check();
			});
			watcher.on("error", () => watcher?.close());
		} catch {
			// No watcher (missing dir, platform limit): the switch still applies at the next launch.
		}
		return () => watcher?.close();
	}

	private async request(base: string, pathname: string, init: { method: string; body?: object }): Promise<Response> {
		const parsed = new URL(base);
		if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
			throw new Error("daemon telemetry identity origin must be exact loopback HTTP");
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 2_000);
		try {
			return await this.fetcher(`${parsed.origin}${pathname}`, {
				method: init.method,
				signal: controller.signal,
				headers: init.body ? { "content-type": "application/json" } : undefined,
				body: init.body ? JSON.stringify(init.body) : undefined,
			});
		} finally {
			clearTimeout(timer);
		}
	}
}
