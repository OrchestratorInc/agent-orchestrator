/**
 * PostHog funnel events for AO Cloud (B2C): sign-in, the org's offering, cloud
 * project and session creation with time-to-ready, the Upgrade page, Stripe
 * checkout, plan refusals and limits.
 *
 * Every event goes through captureRendererEvent, so the existing opt-out
 * (no telemetry bootstrap means no client), the operator denylist, the
 * per-name rate limit and the per-event property allowlist in telemetry.ts all
 * apply. No PII leaves here: ids are hashed by the allowlist, and no prompt,
 * repository name, email or error message is ever passed.
 *
 * Instrumentation wraps the renderer's control-plane client
 * (instrumentCloudClient) so call sites stay untouched; the client still
 * returns and throws exactly what it did before.
 */

import type { CloudCpClient } from "./cloud-cp/client";
import type { CloudCpCreateSessionRequest, CloudCpMeResponse, CloudCpSession } from "./cloud-cp/types";
import { captureRendererEvent, setCloudTelemetryContext } from "./telemetry";

/** Pending session creations, keyed by session id, for time-to-ready. */
const pendingSessions = new Map<string, { requestedAt: number; provider: string; kind: string }>();
/** A pending session is forgotten after this long without becoming ready. */
const PENDING_SESSION_TTL_MS = 60 * 60_000;
const PENDING_CHECKOUT_KEY = "ao.telemetry.cloudCheckoutPending";
/** Per org, the plans whose Checkout the control plane last said starts a free trial (trialDays). */
const trialOffers = new Map<string, ReadonlySet<string>>();
/** A plan's key in trialOffers: the plan name, with ":year" for its yearly price. */
function trialOfferKey(plan: string, interval: "month" | "year"): string {
	return interval === "year" ? `${plan}:year` : plan;
}

let reportedOfferings = new Set<string>();
let defaultProvider = "";

function errorCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code !== "" ? code : "unknown";
}

function errorStatus(error: unknown): number | undefined {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : undefined;
}

/** Where a sign-in can start, for cloud_signed_in's source. Anything without a note is "other". */
export type CloudSignInSource = "artifact_publish" | "onboarding";
/** A sign-in started from a source counts as one for this long. */
const SIGN_IN_SOURCE_TTL_MS = 30 * 60_000;
/** The source of the sign-in in progress, kept in memory only. */
let signInSource: { source: CloudSignInSource; expires: number } | undefined;

/** Notes that a sign-in was started from source, e.g. Publish's Sign in button. */
export function noteSignInSource(source: CloudSignInSource, now = Date.now()): void {
	signInSource = { source, expires: now + SIGN_IN_SOURCE_TTL_MS };
}

/** Forgets a note from source, e.g. when the popover that set it closes. */
export function clearSignInSource(source: CloudSignInSource): void {
	if (signInSource?.source === source) signInSource = undefined;
}

/** The source of the sign-in that just finished, used up once read. */
function takeSignInSource(now = Date.now()): CloudSignInSource | "other" {
	const note = signInSource;
	signInSource = undefined;
	return note && note.expires > now ? note.source : "other";
}

/** The signed-in user as last seen by any hook instance; undefined before the first read. */
let knownCloudUser: string | null | undefined;
/**
 * The session stamp (storedAt) of the last sign-in reported. Two paths see a
 * sign-in, the session notification and main's completed sign-in, so each
 * reports it only if the other has not.
 */
let reportedSignIn: string | undefined;

type SignedInAccount = { authProvider: string; user: { id: string }; storedAt?: string };

/**
 * same_account is true for signing in again as the account already signed in
 * (after a server refused its session). Before it was counted, every
 * cloud_signed_in was a change of account, so same_account != true
 * reproduces the earlier count.
 */
function reportSignIn(account: SignedInAccount, sameAccount: boolean): void {
	if (account.storedAt) reportedSignIn = account.storedAt;
	void captureRendererEvent("ao.renderer.cloud_signed_in", { method: account.authProvider, source: takeSignInSource(), same_account: sameAccount });
}

/**
 * Tracks the cloud session and reports a genuine sign-in: a session for a
 * user who was not signed in before. The initial read on mount and background
 * token refreshes (which re-send the same user) are not sign-ins.
 */
export function noteCloudSession(
	account: SignedInAccount | null,
	initial: boolean,
): void {
	const userId = account?.user.id ?? null;
	const previous = knownCloudUser;
	knownCloudUser = userId;
	if (initial || !account || previous === userId) return;
	if (account.storedAt && account.storedAt === reportedSignIn) return;
	reportSignIn(account, false);
}

/**
 * Reports a sign-in main says just completed, unless the session notification
 * already did. This counts signing in again as the account already signed in,
 * as after a link refused an expired session, which noteCloudSession cannot
 * tell from a token refresh.
 */
export function noteCloudSignInCompleted(account: SignedInAccount): void {
	// Either path may run first; the user before this sign-in is known either way.
	const sameAccount = knownCloudUser === account.user.id;
	knownCloudUser = account.user.id;
	if (account.storedAt && account.storedAt === reportedSignIn) return;
	reportSignIn(account, sameAccount);
}

interface OfferingShape {
	providers?: unknown;
	defaultProvider?: unknown;
	billingMode?: unknown;
	kind?: unknown;
}

/**
 * Records the org's offering from /me (contract: `offering` with kind and
 * billingMode; older control planes omit it) and tags every later event and
 * exception with the hashed org id, kind and billing mode.
 */
export function reportCloudOffering(me: CloudCpMeResponse): void {
	const orgId = me.organizations[0]?.id;
	const offering = ((me as unknown as { offering?: OfferingShape }).offering ?? {}) as OfferingShape;
	const providers = Array.isArray(offering.providers)
		? offering.providers.filter((value): value is string => typeof value === "string")
		: me.sandboxProviders?.available ?? [];
	const fallbackDefault = typeof me.sandboxProviders?.default === "string" ? me.sandboxProviders.default : "";
	defaultProvider = typeof offering.defaultProvider === "string" ? offering.defaultProvider : fallbackDefault;
	const kind = typeof offering.kind === "string" ? offering.kind : "unknown";
	const billingMode = typeof offering.billingMode === "string" ? offering.billingMode : "unknown";
	setCloudTelemetryContext({ orgId, orgKind: kind, billingMode });
	const key = `${orgId ?? ""}:${kind}:${billingMode}:${defaultProvider}`;
	if (reportedOfferings.has(key)) return;
	reportedOfferings.add(key);
	void captureRendererEvent("ao.renderer.cloud_offering_resolved", {
		org_kind: kind,
		billing_mode: billingMode,
		default_provider: defaultProvider,
		provider_count: providers.length,
		org_count: me.organizations.length,
	});
}

export function reportUpgradeViewed(source: string): void {
	void captureRendererEvent("ao.renderer.cloud_upgrade_viewed", { source });
}

/** Limit codes are usage or slot ceilings; anything else (PLAN_REQUIRED) is a plan refusal. */
const LIMIT_CODES = new Set([
	"ORCHESTRATOR_SLOTS_FULL",
	"WORKER_SLOTS_FULL",
	"SESSION_LIMIT_REACHED",
	"WINDOW_LIMIT_REACHED",
	"WEEKLY_LIMIT_REACHED",
]);

/**
 * The control plane refused a request for plan reasons; `shown` is whether
 * Upgrade opened. `source` is "chat" for a refusal read from an agent's tool
 * output, which the desktop never saw itself, so it stays out of the rate of
 * refusals the desktop's own requests turned into an Upgrade prompt.
 */
export function reportPlanRefusal(code: string, shown: boolean, source?: "chat"): void {
	const event = LIMIT_CODES.has(code) ? "ao.renderer.cloud_limit_reached" : "ao.renderer.cloud_plan_refusal_shown";
	void captureRendererEvent(event, source ? { code, shown, source } : { code, shown });
}

function storage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined {
	try {
		return window.sessionStorage;
	} catch {
		return undefined;
	}
}

function markCheckoutPending(plan: string, interval: "month" | "year", now: number): void {
	try {
		storage()?.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({ plan, interval, at: now }));
	} catch {
		// Best effort: without storage the completion is simply not reported.
	}
}

/** A billing period as telemetry reports it: month or year, nothing else. */
function billingInterval(value: unknown): "month" | "year" | undefined {
	return value === "month" || value === "year" ? value : undefined;
}

/** Reports checkout completion the first time a pending checkout's org shows an entitled subscription. */
export function observeBillingSummary(summary: { entitled?: boolean; subscriptionStatus?: string; plan?: string; billingInterval?: string }): void {
	let pending: { plan?: string; interval?: string; at?: number } | null = null;
	try {
		const raw = storage()?.getItem(PENDING_CHECKOUT_KEY);
		pending = raw ? (JSON.parse(raw) as { plan?: string; interval?: string; at?: number }) : null;
	} catch {
		pending = null;
	}
	if (!pending) return;
	const status = summary.subscriptionStatus ?? "";
	if (!(summary.entitled && (status === "active" || status === "trialing"))) return;
	try {
		storage()?.removeItem(PENDING_CHECKOUT_KEY);
	} catch {
		// Ignore: a repeat report is bounded by the rate limiter.
	}
	const elapsed = typeof pending.at === "number" ? Math.max(0, Date.now() - pending.at) : undefined;
	// The period the subscription renews at, as the control plane reports it; from one that
	// does not, the period the Checkout was opened for.
	const interval = billingInterval(summary.billingInterval) ?? billingInterval(pending.interval);
	void captureRendererEvent("ao.renderer.cloud_checkout_completed", {
		plan: summary.plan ?? pending.plan ?? "unknown",
		...(interval === undefined ? {} : { interval }),
		// A free trial starts a subscription too; Stripe marks it trialing until it converts or ends.
		trial: status === "trialing",
		...(elapsed === undefined ? {} : { duration_ms: elapsed }),
	});
}

function prunePending(now: number): void {
	for (const [id, entry] of pendingSessions) {
		if (now - entry.requestedAt > PENDING_SESSION_TTL_MS) pendingSessions.delete(id);
	}
}

/**
 * Watches session snapshots from the control plane for the sessions this app
 * created: the first time one has a connected worker it reports ready with the
 * time since the create request; a startup error the control plane gave up on
 * reports failed.
 */
export function observeCloudSessions(sessions: readonly CloudCpSession[], now = Date.now()): void {
	if (pendingSessions.size === 0) return;
	prunePending(now);
	for (const session of sessions) {
		const pending = pendingSessions.get(session.id);
		if (!pending) continue;
		const ttr = Math.max(0, now - pending.requestedAt);
		if (session.runtimeConnected || session.observedState === "running") {
			pendingSessions.delete(session.id);
			void captureRendererEvent("ao.renderer.cloud_session_ready", {
				provider: session.sandboxProvider ?? pending.provider,
				session_kind: pending.kind,
				ttr_ms: ttr,
			});
		} else if (session.runtimeState === "terminated" || session.isTerminated) {
			pendingSessions.delete(session.id);
			void captureRendererEvent("ao.renderer.cloud_session_failed", {
				provider: session.sandboxProvider ?? pending.provider,
				session_kind: pending.kind,
				stage: "startup",
				code: session.startupError?.code ?? "unknown",
				ttr_ms: ttr,
			});
		}
	}
}

/** Test seam. */
export function resetCloudTelemetryForTest(): void {
	pendingSessions.clear();
	knownCloudUser = undefined;
	reportedSignIn = undefined;
	signInSource = undefined;
	reportedOfferings = new Set();
	defaultProvider = "";
	trialOffers.clear();
}

function projectProvider(config: Record<string, unknown> | undefined): string {
	const chosen = config?.sandboxProvider;
	if (typeof chosen === "string" && chosen !== "") return chosen;
	return defaultProvider || "default";
}

/**
 * Reports a user's request for a cloud session, once per create
 * (createCloudSession): a create that a control plane predating
 * interfaceMode and defaultInterfaceMode rejects is sent again without them, and that retry is
 * not a second request.
 */
export function reportCloudSessionCreateRequested(body: Pick<CloudCpCreateSessionRequest, "provider" | "kind" | "projectId">): void {
	void captureRendererEvent("ao.renderer.cloud_session_create_requested", {
		provider: body.provider || defaultProvider || "default",
		session_kind: body.kind,
		project_id: body.projectId,
	});
}

/**
 * Wraps the funnel calls of a control-plane client with telemetry. Results and
 * errors pass through unchanged; telemetry never throws into the caller.
 */
export function instrumentCloudClient(client: CloudCpClient): CloudCpClient {
	const instrumented: CloudCpClient = { ...client };
	instrumented.me = async (options) => {
		const me = await client.me(options);
		try {
			reportCloudOffering(me);
		} catch {
			// Telemetry must never break the caller.
		}
		return me;
	};
	instrumented.createGitHubProject = async (orgId, body, options) => {
		const response = await client.createGitHubProject(orgId, body, options);
		void captureRendererEvent("ao.renderer.cloud_project_created", {
			project_id: response.project.id,
			provider: projectProvider(body.config),
		});
		return response;
	};
	instrumented.createStandaloneProject = async (orgId, body, options) => {
		const response = await client.createStandaloneProject(orgId, body, options);
		void captureRendererEvent("ao.renderer.cloud_project_created", {
			project_id: response.project.id,
			provider: projectProvider(body.config),
		});
		return response;
	};
	// The request itself is reported once per user create, by
	// reportCloudSessionCreateRequested: a create can take two calls.
	instrumented.createSession = async (orgId, body, options) => {
		const requestedAt = Date.now();
		const provider = body.provider || defaultProvider || "default";
		try {
			const response = await client.createSession(orgId, body, options);
			pendingSessions.set(response.session.id, {
				requestedAt,
				provider: response.session.sandboxProvider ?? provider,
				kind: body.kind,
			});
			observeCloudSessions([response.session]);
			return response;
		} catch (error) {
			// A control plane that predates interfaceMode and defaultInterfaceMode
			// rejects the body with 400 invalid_request, and createCloudSession
			// sends the create again without them: not a failed session.
			if ((body.interfaceMode !== undefined || body.defaultInterfaceMode !== undefined) && errorStatus(error) === 400 &&
				errorCode(error) === "invalid_request") {
				throw error;
			}
			void captureRendererEvent("ao.renderer.cloud_session_failed", {
				provider,
				session_kind: body.kind,
				stage: "create",
				code: errorCode(error),
				status: errorStatus(error),
				ttr_ms: Math.max(0, Date.now() - requestedAt),
			});
			throw error;
		}
	};
	// A standalone agent's create is its session's: reported as one, timed
	// from here to the session's first connection like any other.
	instrumented.createStandaloneAgent = async (orgId, body, options) => {
		const requestedAt = Date.now();
		const provider = body.provider || defaultProvider || "default";
		try {
			const response = await client.createStandaloneAgent(orgId, body, options);
			pendingSessions.set(response.session.id, {
				requestedAt,
				provider: response.session.sandboxProvider ?? provider,
				kind: "worker",
			});
			observeCloudSessions([response.session]);
			return response;
		} catch (error) {
			void captureRendererEvent("ao.renderer.cloud_session_failed", {
				provider,
				session_kind: "worker",
				stage: "create",
				code: errorCode(error),
				status: errorStatus(error),
				ttr_ms: Math.max(0, Date.now() - requestedAt),
			});
			throw error;
		}
	};
	instrumented.listSessions = async (orgId, query, options) => {
		const response = await client.listSessions(orgId, query, options);
		observeCloudSessions(response.items);
		return response;
	};
	instrumented.getSession = async (orgId, sessionId, options) => {
		const response = await client.getSession(orgId, sessionId, options);
		observeCloudSessions([response.session]);
		return response;
	};
	instrumented.createBillingCheckout = async (orgId, plan, options) => {
		const response = await client.createBillingCheckout(orgId, plan, options);
		const interval = options?.interval === "year" ? "year" : "month";
		markCheckoutPending(plan, interval, Date.now());
		void captureRendererEvent("ao.renderer.cloud_checkout_started", {
			plan, interval, trial: trialOffers.get(orgId)?.has(trialOfferKey(plan, interval)) ?? false,
		});
		return response;
	};
	instrumented.getBilling = async (orgId, options) => {
		const summary = await client.getBilling(orgId, options);
		trialOffers.set(orgId, new Set((summary.plans ?? []).flatMap((offer) => [
			...((offer.trialDays ?? 0) > 0 ? [trialOfferKey(offer.name, "month")] : []),
			...((offer.yearly?.trialDays ?? 0) > 0 ? [trialOfferKey(offer.name, "year")] : []),
		])));
		observeBillingSummary(summary);
		return summary;
	};
	return instrumented;
}
