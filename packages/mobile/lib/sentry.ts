import type { ErrorEvent, StackFrame } from "@sentry/react-native";
import { classifyError, type ClassifyInput } from "./observability";
import { safeSentryExceptionType, sentryIdentityTitle, sentryMessageIdentity, sentryExceptionValue } from "../../shared/telemetry/sentry-message";
import { safeSentryCode, sentryErrorCode } from "../../shared/telemetry/ao-error";
import { EXPERIMENT_IDS } from "./experiments/registry";
import { isApiOperation } from "./apiOperation";
import { DEFAULT_SENTRY_DSN } from "./sentry-config";

const SAFE_CATEGORIES = new Set(["native_crash", "render_crash", "http_5xx", "http_4xx", "offline", "timeout"]);
const INSTALL_ID = /^ins_[0-9a-f-]{36}$/;
const UPDATE_ID = /^(?:embedded|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

let initialized = false;
let permitted = false;
let initPromise: Promise<void> | null = null;
let sentry: typeof import("@sentry/react-native") | null = null;
let pairedInstallId: string | null = null;
// The experiments running now (Settings › Experimental), as one tag.
let experimentsTag: string | null = null;
// Each connected desktop's daemon version, by host id, and whether every
// connected desktop reported one (an older daemon or a failed fetch does not).
let daemonVersions: Record<string, string> = {};
let daemonVersionsComplete = false;
const DAEMON_VERSION = /^\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.]+)?$/;
// The kind of route a request went over (endpoints.ts EndpointKind), never its address.
const TRANSPORTS = new Set(["lan", "tailscale", "tunnel", "relay"]);
const HTTP_STATUS = /^[1-5]\d\d$/;
// One event per route, status, code and machine per window, as the desktop's
// API_ERROR_DEDUPE_MS: a poll that keeps failing reports once, not every tick.
const API_ERROR_DEDUPE_MS = 30_000;
const MAX_API_ERROR_KEYS = 256;
const lastApiErrorAt = new Map<string, number>();
let observabilityContext: MobileObservabilityContext = {};
let consentGeneration = 0;
const allowedEventIds = new Set<string>();

function dsn(): string {
	const override = process.env.EXPO_PUBLIC_SENTRY_DSN;
	return override === undefined ? DEFAULT_SENTRY_DSN : override.trim();
}

function environment(channel?: string): string {
	return channel === "production" ? "stable" : channel === "preview" ? "preview" : "development";
}

function safeFrame(frame: StackFrame): StackFrame {
	return {
		function: "mobile_frame",
		lineno: Number.isSafeInteger(frame.lineno) && (frame.lineno ?? 0) > 0 ? frame.lineno : undefined,
		colno: Number.isSafeInteger(frame.colno) && (frame.colno ?? 0) > 0 ? frame.colno : undefined,
	};
}

export async function sanitizeMobileSentryEvent(event: ErrorEvent, hint?: { originalException?: unknown }): Promise<ErrorEvent | null> {
	if (!permitted) return null;
	if (event.tags?.["ao.consent_generation"] !== String(consentGeneration)) return null;
	const category = typeof event.tags?.["ao.category"] === "string" && SAFE_CATEGORIES.has(event.tags["ao.category"])
		? event.tags["ao.category"] : "other";
	const severity = typeof event.tags?.["ao.severity"] === "string" && /^P[0-3]$/.test(event.tags["ao.severity"])
		? event.tags["ao.severity"] : undefined;
	const kindTitle = event.tags?.["ao.kind"] === "api" ? "Mobile API error" : "Mobile error";
	// Checked word by word against the route list, not by character class.
	const operation = isApiOperation(event.tags?.["ao.operation"]) ? event.tags["ao.operation"] : undefined;
	const title = operation ? `${kindTitle} in ${operation}` : kindTitle;
	const updateId = observabilityContext.updateId && UPDATE_ID.test(observabilityContext.updateId) ? observabilityContext.updateId : undefined;
	const exceptions = event.exception?.values ?? [];
	const identity = sentryMessageIdentity(
		exceptions.at(-1)?.value ?? (event.message === "Mobile API error" ? undefined : event.message),
		sentryErrorCode(hint?.originalException) ?? event.tags?.["ao.code"],
		safeSentryExceptionType(exceptions.at(-1)?.type),
	);
	let messageFingerprint: string[] = [];
	if (identity.hashInput !== undefined) {
		try {
			const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
			const hash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, identity.hashInput);
			messageFingerprint = ["sha256", hash.slice(0, 10)];
		} catch { /* Keep the fallback title if the device could not hash. */ }
		// Opt-out can happen while the native digest is pending.
		if (!permitted || event.tags?.["ao.consent_generation"] !== String(consentGeneration)) return null;
	}
	const values = exceptions.map((value, index) => {
		const frames = value.stacktrace?.frames?.map(safeFrame);
		const top = frames?.at(-1);
		const location = top?.lineno ? `mobile:${top.lineno}` : "mobile";
		return {
			type: safeSentryExceptionType(value.type),
			value: sentryExceptionValue(index === exceptions.length - 1 ? sentryIdentityTitle(identity, "") : "", title, location, category),
			stacktrace: frames ? { frames } : undefined,
		};
	});
	const primary = values.at(-1);
	const clean: ErrorEvent = {
		type: undefined,
		event_id: event.event_id,
		timestamp: event.timestamp,
		level: event.level,
		platform: "javascript",
		release: observabilityContext.release,
		// The OTA bundle under this release; one store build runs several.
		...(updateId ? { dist: updateId } : {}),
		environment: environment(observabilityContext.channel),
		message: sentryIdentityTitle(identity, title),
		exception: values?.length ? { values } : undefined,
		tags: {
			"ao.platform": "mobile",
			"ao.category": category,
			...(operation ? { "ao.operation": operation } : {}),
			...(updateId ? { "ao.update_id": updateId } : {}),
			...(experimentsTag ? { "ao.experiments": experimentsTag } : {}),
			...(identity.code ? { "ao.code": identity.code } : {}),
			...(severity ? { "ao.severity": severity } : {}),
			...(typeof event.tags?.["ao.daemon_version"] === "string" && DAEMON_VERSION.test(event.tags["ao.daemon_version"]) ? { "ao.daemon_version": event.tags["ao.daemon_version"] } : {}),
			...(typeof event.tags?.["ao.http_status"] === "string" && HTTP_STATUS.test(event.tags["ao.http_status"]) ? { "ao.http_status": event.tags["ao.http_status"] } : {}),
			...(typeof event.tags?.["ao.transport"] === "string" && TRANSPORTS.has(event.tags["ao.transport"]) ? { "ao.transport": event.tags["ao.transport"] } : {}),
		},
		fingerprint: ["mobile", kindTitle, category, ...(operation ? [operation] : []), ...(primary ? [primary.type] : []),
			...(identity.code ? ["code", identity.code] : messageFingerprint)],
		user: pairedInstallId ? { id: pairedInstallId } : undefined,
	};
	if (clean.event_id) allowedEventIds.add(clean.event_id);
	return clean;
}

export type MobileObservabilityContext = { release?: string; channel?: string; updateId?: string };

export function setMobileSentryContext(context: MobileObservabilityContext): void {
	observabilityContext = context;
	if (permitted) void initMobileSentry();
}

/** Each connected desktop's daemon version by host id; `complete` when every connected desktop reported one. */
export function setMobileDaemonVersions(byHost: Record<string, string>, complete: boolean): void {
	daemonVersions = { ...byHost };
	daemonVersionsComplete = complete;
}

export function mobileDaemonVersion(hostId: string | undefined): string | undefined {
	return hostId ? daemonVersions[hostId] : undefined;
}

// The daemon an error came from: the host's own version for an API error;
// otherwise the one version every connected desktop runs, known for all of
// them, or none, rather than naming a desktop that may not be involved.
function daemonVersionFor(hostId?: string): Record<string, string> {
	const version = hostId !== undefined
		? daemonVersions[hostId]
		: (() => {
			if (!daemonVersionsComplete) return undefined;
			const distinct = [...new Set(Object.values(daemonVersions))];
			return distinct.length === 1 ? distinct[0] : undefined;
		})();
	return version && DAEMON_VERSION.test(version) ? { "ao.daemon_version": version } : {};
}

/** The experiments running now; only ids the registry lists are kept. */
export function setMobileSentryExperiments(ids: readonly string[]): void {
	const known = ids.filter((id) => EXPERIMENT_IDS.includes(id));
	experimentsTag = known.length ? known.join(",") : null;
}

export function setMobileSentryPairedInstallId(id: string | null): void {
	pairedInstallId = id && INSTALL_ID.test(id) ? id : null;
	sentry?.setUser(pairedInstallId ? { id: pairedInstallId } : null);
}

export function setMobileSentryConsent(allowed: boolean): void {
	if (permitted !== allowed) {
		consentGeneration++;
		allowedEventIds.clear();
	}
	permitted = allowed;
	if (!allowed) {
		pairedInstallId = null;
		sentry?.setUser(null);
	}
	if (allowed) void initMobileSentry();
}

export function initMobileSentry(): Promise<void> {
	if (initialized || !permitted || process.env.EXPO_PUBLIC_AO_TELEMETRY_DISABLED === "1") return Promise.resolve();
	if (initPromise) return initPromise;
	const configuredDsn = dsn();
	if (!configuredDsn) return Promise.resolve();
	const generation = consentGeneration;
	initPromise = initialize(configuredDsn, generation).finally(() => {
		initPromise = null;
		if (permitted && !initialized && generation !== consentGeneration) void initMobileSentry();
	});
	return initPromise;
}

async function initialize(configuredDsn: string, generation: number): Promise<void> {
	let sdk: typeof import("@sentry/react-native");
	let makeFetchTransport: typeof import("@sentry/browser")["makeFetchTransport"];
	try {
		[{ default: sdk }, { makeFetchTransport }] = await Promise.all([
			import("@sentry/react-native").then((module) => ({ default: module })),
			import("@sentry/browser"),
		]);
	} catch {
		return;
	}
	if (!permitted || generation !== consentGeneration) return;
	sdk.init({
		dsn: configuredDsn,
		release: observabilityContext.release,
		environment: environment(observabilityContext.channel),
		sendDefaultPii: false,
		enableNative: false,
		enableAutoSessionTracking: false,
		enableAutoPerformanceTracing: false,
		enableCaptureFailedRequests: false,
		tracesSampleRate: 0,
		maxBreadcrumbs: 0,
		maxValueLength: 4097,
		maxQueueSize: 1,
		// TelemetryManager owns uncaught JS capture so it can attach the consent
		// generation before Sentry's duplicate-event guard sees the exception.
		integrations: (defaults) => defaults.filter((integration) => integration.name !== "ReactNativeErrorHandlers"),
		// The native transport persists offline envelopes without a consent-aware
		// purge. The fetch transport discards failed sends and checks consent again.
		transport: (options) => {
			const guardedFetch: typeof fetch = (...args) =>
				permitted ? fetch(...args) : Promise.reject(new Error("Telemetry disabled"));
			const transport = makeFetchTransport(options, guardedFetch);
			return {
				send: (envelope) => {
					const ids = envelope[1]
						.filter(([header]) => header.type === "event")
						.map(([, payload]) => (payload as { event_id?: unknown }).event_id)
						.filter((id): id is string => typeof id === "string");
					if (!permitted || !ids.length || ids.some((id) => !allowedEventIds.has(id))) return Promise.resolve({});
					for (const id of ids) allowedEventIds.delete(id);
					return transport.send(envelope);
				},
				flush: (timeout) => permitted ? transport.flush(timeout) : Promise.resolve(true),
			};
		},
		beforeSend: sanitizeMobileSentryEvent,
	});
	sentry = sdk;
	initialized = true;
	sdk.setUser(pairedInstallId ? { id: pairedInstallId } : null);
}

type CaptureMeta = ClassifyInput & { operation?: string; surface?: string; domain?: string; requestId?: string };

export function captureMobileException(error: unknown, meta: CaptureMeta = {}): void {
	if (!initialized || !permitted) return;
	const triage = classifyError(meta);
	if (!triage.report) return;
	const code = sentryErrorCode(error) ?? safeSentryCode(meta.code);
	sentry?.captureException(error, {
		level: triage.level,
		tags: { "ao.category": SAFE_CATEGORIES.has(meta.category ?? "") ? meta.category : "other", ...(code ? { "ao.code": code } : {}), ...daemonVersionFor(), "ao.severity": triage.severity, "ao.consent_generation": String(consentGeneration) },
	});
}

function seenApiErrorRecently(key: string): boolean {
	const now = Date.now();
	const last = lastApiErrorAt.get(key);
	if (last !== undefined && now - last < API_ERROR_DEDUPE_MS) return true;
	if (lastApiErrorAt.size >= MAX_API_ERROR_KEYS) {
		for (const [stale, at] of lastApiErrorAt) if (now - at >= API_ERROR_DEDUPE_MS) lastApiErrorAt.delete(stale);
		if (lastApiErrorAt.size >= MAX_API_ERROR_KEYS) lastApiErrorAt.clear();
	}
	lastApiErrorAt.set(key, now);
	return false;
}

/**
 * `operation` is apiOperation()'s route name; anything else is dropped at send.
 * `hostId` is the machine the request went to, which names its daemon version.
 * `transport` is the kind of route it went over (lan, tailscale, tunnel, relay).
 */
export function captureMobileApiError(operation: string, category: string, status?: number, code?: string, message?: string, hostId?: string, transport?: string): void {
	if (!initialized || !permitted) return;
	const triage = classifyError({ category, httpStatus: status, code });
	if (!triage.report) return;
	if (seenApiErrorRecently([operation, category, status ?? "", code ?? "", hostId ?? ""].join("\u0000"))) return;
	const httpStatus = status !== undefined && HTTP_STATUS.test(String(status)) ? String(status) : undefined;
	sentry?.captureMessage(typeof message === "string" && message.length <= 4096 && message ? message : "Mobile API error", {
		level: triage.level,
		tags: {
			"ao.category": SAFE_CATEGORIES.has(category) ? category : "other", "ao.kind": "api", "ao.operation": operation,
			...daemonVersionFor(hostId ?? ""), ...(safeSentryCode(code) ? { "ao.code": code } : {}),
			...(httpStatus ? { "ao.http_status": httpStatus } : {}), ...(transport && TRANSPORTS.has(transport) ? { "ao.transport": transport } : {}),
			"ao.severity": triage.severity, "ao.consent_generation": String(consentGeneration),
		},
	});
}

export function httpCategory(status: number): string {
	return status >= 500 ? "http_5xx" : "http_4xx";
}
