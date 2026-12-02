import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * What AO Cloud last acknowledged, kept beside the opt-out marker under the
 * desktop data directory (~/.ao).
 */
export const CLOUD_ANALYTICS_SYNC_FILE = path.join("telemetry", "cloud-analytics-opt-out.json");

/** PUT /api/cloud/v1/me/analytics, the route the sync writes. */
export const CLOUD_ANALYTICS_PATH = "/api/cloud/v1/me/analytics";

// In-run replay of a failed send. After the last one, the next sign-in, launch
// or change of the switch tries again.
const DEFAULT_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000] as const;
const CLOUD_USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
// An older control plane that has no such route, or one that cannot keep it
// (the same answers the data retention setting treats as "not offered").
const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);
// The accounts the record keeps, newest last. One person rarely signs in to
// more; an account dropped past this keeps whatever AO Cloud last acknowledged.
const MAX_ACKNOWLEDGED_ACCOUNTS = 32;

/** What AO Cloud acknowledged, per account: the record is keyed by account. */
type AcknowledgedRecord = { accounts: Record<string, boolean> };

/**
 * Whether sending the same request again can succeed: a network failure,
 * 401, 408, 429 or 5xx can; any other 4xx is a refusal that only a new
 * sign-in can change. This is the usual client retry rule (the AWS SDK and
 * Google API retry policies).
 */
function retryableStatus(status: number): boolean {
	return status >= 500 || status === 401 || status === 408 || status === 429 || status < 400;
}

export interface CloudAnalyticsOptOutOptions {
	/** Absolute path of the sync record (CLOUD_ANALYTICS_SYNC_FILE under the data dir). */
	stateFile: string;
	/** The desktop's "Share usage analytics" switch: true when it is off. */
	isOptedOut: () => boolean;
	/**
	 * PUTs `{ optedOut }` for userId through the main-process Cloud proxy, with
	 * that account's token only: when another account is signed in by the time
	 * the token is read, it answers 401 unsent. Resolves with the HTTP status;
	 * rejects when AO Cloud cannot be reached.
	 */
	send: (optedOut: boolean, userId: string) => Promise<number>;
	retryDelaysMs?: readonly number[];
	setTimer?: (run: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	warn?: (message: string, error?: unknown) => void;
}

/**
 * Sends the desktop's analytics opt-out to AO Cloud for the signed-in account,
 * so the one switch also stops AO Cloud's server-side product analytics.
 *
 * - The choice is the person's own boolean and the last write wins: whatever
 *   the switch says when a send runs is what goes, one send at a time.
 * - It is sent at sign-in (and at launch while signed in), whenever the switch
 *   changes, and replayed while it has not been acknowledged: on a backoff in
 *   this run, then at the next launch, sign-in or change.
 * - It is sent only on change. What AO Cloud acknowledged is kept on disk per
 *   account, so a launch with nothing new sends nothing, and one account
 *   signing in does not erase what another was sent.
 * - Turning analytics back on is sent only to take back an opt-out this
 *   desktop sent for that account. A desktop that was never opted out does not
 *   overwrite an opt-out the person made elsewhere: consent comes back only
 *   by their own act.
 * - An older control plane without the route (404), or a refusal that sending
 *   again cannot change (a 4xx other than 401, 408 and 429), is never
 *   surfaced; the next sign-in tries again.
 * - Signed out, nothing is sent.
 */
export class CloudAnalyticsOptOutSync {
	private userId: string | null = null;
	// The account whose control plane does not offer the route, or refused the
	// value for good, until the next sign-in.
	private unsupportedFor: string | null = null;
	private queue: Promise<void> = Promise.resolve();
	private retryTimer: unknown = null;
	private retryAttempt = 0;
	private readonly retryDelaysMs: readonly number[];
	private readonly setTimer: (run: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private readonly warn: (message: string, error?: unknown) => void;

	constructor(private readonly options: CloudAnalyticsOptOutOptions) {
		this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
		this.setTimer = options.setTimer ?? ((run, ms) => {
			const timer = setTimeout(run, ms);
			// A pending replay must never keep the app from quitting.
			timer.unref?.();
			return timer;
		});
		this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.warn = options.warn ?? ((message, error) => console.warn(`AO: ${message}`, error));
	}

	/**
	 * An AO Cloud (WorkOS) account is signed in: at launch, on a token refresh,
	 * or (newSignIn) a sign-in that just completed, which also retries a
	 * control plane that did not offer the route before.
	 */
	signedIn(userId: string, newSignIn = false): Promise<void> {
		// An account this cannot name is treated as signed out, so a send never
		// goes out for the account that was signed in before it.
		if (!CLOUD_USER_ID.test(userId)) {
			this.signedOut();
			return Promise.resolve();
		}
		if (userId !== this.userId || newSignIn) {
			this.unsupportedFor = null;
			this.cancelRetry();
		}
		this.userId = userId;
		return this.sync();
	}

	/** Signed out (or signed in to something other than AO Cloud): stop sending. */
	signedOut(): void {
		this.userId = null;
		this.unsupportedFor = null;
		this.cancelRetry();
	}

	/** The switch changed; the marker already says the new value. */
	toggled(): Promise<void> {
		return this.sync();
	}

	/** Settles once the sends queued so far have run. */
	idle(): Promise<void> {
		return this.queue;
	}

	private sync(): Promise<void> {
		const run = this.queue.then(() => this.flush());
		this.queue = run.catch((error: unknown) => this.warn("analytics opt-out sync failed", error));
		return this.queue;
	}

	private async flush(): Promise<void> {
		const userId = this.userId;
		if (userId === null || this.unsupportedFor === userId) return;
		const optedOut = this.options.isOptedOut();
		const known = (await this.readAcknowledged()).accounts[userId];
		// AO Cloud already has this value for the account, or it is an opt-in
		// that takes back nothing this desktop sent.
		if (known === optedOut || (!optedOut && known !== true)) {
			this.cancelRetry();
			return;
		}
		if (this.userId !== userId) return;
		let status: number;
		try {
			status = await this.options.send(optedOut, userId);
		} catch {
			// Signed out, or another account signed in, while the request was
			// out: nothing is replayed for this one.
			if (this.userId !== userId) return;
			// Offline or AO Cloud unreachable: replay later.
			this.scheduleRetry();
			return;
		}
		// Another account signed in while the request was out: its own sign-in
		// decides what it needs.
		if (this.userId !== userId) return;
		if (UNSUPPORTED_STATUSES.has(status) || !retryableStatus(status)) {
			this.unsupportedFor = userId;
			this.cancelRetry();
			return;
		}
		if (status < 200 || status >= 300) {
			this.scheduleRetry();
			return;
		}
		this.cancelRetry();
		await this.writeAcknowledged(userId, optedOut);
		// The switch moved while the request was out: the newest value wins.
		if (this.options.isOptedOut() !== optedOut) void this.sync();
	}

	private scheduleRetry(): void {
		if (this.retryTimer !== null) return;
		const delay = this.retryDelaysMs[this.retryAttempt];
		if (delay === undefined) return;
		this.retryAttempt += 1;
		this.retryTimer = this.setTimer(() => {
			this.retryTimer = null;
			void this.sync();
		}, delay);
	}

	private cancelRetry(): void {
		if (this.retryTimer !== null) this.clearTimer(this.retryTimer);
		this.retryTimer = null;
		this.retryAttempt = 0;
	}

	private async readAcknowledged(): Promise<AcknowledgedRecord> {
		// No prototype, so no account ID can read or shadow an inherited key.
		const accounts = Object.create(null) as Record<string, boolean>;
		try {
			const parsed = JSON.parse(await readFile(this.options.stateFile, "utf8")) as { accounts?: unknown };
			if (parsed.accounts !== null && typeof parsed.accounts === "object" && !Array.isArray(parsed.accounts)) {
				for (const [userId, optedOut] of Object.entries(parsed.accounts as Record<string, unknown>)) {
					if (CLOUD_USER_ID.test(userId) && typeof optedOut === "boolean") accounts[userId] = optedOut;
				}
			}
		} catch {
			// Missing or unreadable: nothing acknowledged, so the value is sent again.
		}
		return { accounts };
	}

	private async writeAcknowledged(userId: string, optedOut: boolean): Promise<void> {
		const file = this.options.stateFile;
		const tmp = `${file}.tmp`;
		const { accounts } = await this.readAcknowledged();
		// Newest last; the oldest accounts go past the cap.
		delete accounts[userId];
		accounts[userId] = optedOut;
		const record: AcknowledgedRecord = { accounts: Object.fromEntries(Object.entries(accounts).slice(-MAX_ACKNOWLEDGED_ACCOUNTS)) };
		try {
			await mkdir(path.dirname(file), { recursive: true });
			await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			await rename(tmp, file);
		} catch (error) {
			// Not recorded: the next sync sends the same value again, which is harmless.
			await rm(tmp, { force: true }).catch(() => undefined);
			this.warn("could not record the analytics opt-out AO Cloud acknowledged", error);
		}
	}
}
