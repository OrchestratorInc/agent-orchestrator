// Electron main is the only desktop Sentry sender. The policy controller owns
// this transport's lifetime. beforeSend rebuilds events before transport.
import * as Sentry from "@sentry/electron/main";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { RendererTelemetryCapture } from "../shared/telemetry-policy";
import { safeRendererErrorClass } from "../shared/renderer-error-class";
import { DEFAULT_ELECTRON_SENTRY_DSN, NIGHTLY_ELECTRON_SENTRY_DSN, isPublishedSentryBuild, SAFE_APP_ASSET, SAFE_FUNCTION, SAFE_QUERY_KEY_HASH, SAFE_REQUEST_ID, safeSentryExceptionType, safeSentryFunctionName, sentryEnvironment } from "../shared/sentry-config";
import { AoError, safeSentryCode, sentryErrorCode } from "../../../packages/shared/telemetry/ao-error";
import { sentryIdentityTitle, sentryMessageIdentity, sentryExceptionValue } from "../../../packages/shared/telemetry/sentry-message";
import { loadOrCreateTelemetryInstallId } from "../shared/telemetry";
import type { DesktopTelemetryTransport } from "./desktop-telemetry-controller";
import { isSafeMainErrorRoute } from "./cloud-cp-routes";
import { isSafeOpenRequests, isSafeMainErrorDetail, MAIN_ERROR_CATEGORIES, MAIN_ERROR_REASONS, sanitizeMainErrorCapture, type MainErrorCapture } from "./main-error-capture";
import { onboardingFailureCause, onboardingInstallMethod, onboardingSentryTarget, parseOnboardingFailureCode } from "../shared/onboarding-failures";
import { cloudPlan, isPaidCloudPlan, type CloudPlan } from "../shared/cloud-plan";

export function electronMainSentryDsn(version: string, isDev: boolean): string {
	const override = process.env.AO_ELECTRON_SENTRY_DSN;
	if (override !== undefined) return override;
	if (!isPublishedSentryBuild(version, isDev)) return "";
	return sentryEnvironment(version) === "nightly" ? NIGHTLY_ELECTRON_SENTRY_DSN : DEFAULT_ELECTRON_SENTRY_DSN;
}

// Nightly and stable send every install. Other builds sample one install in ten: sha256(install_id) read as a
// big-endian uint32, modulo 10, equals 0. The daemon uses the same hash
// (sentryobs.InstallInErrorSample), so an install is in or out everywhere.
// Main-process crashes and uncaught exceptions send from every install, and
// so do failed onboarding installs and sign-ins: they are rare and block a
// new user's first run, and the daily caps below still bound them.
const ERROR_SAMPLE_RATE = "0.1";
const ALWAYS_SENT_KINDS = new Set(["uncaught_exception", "process_exit"]);

// The install's AO Cloud plan, as the renderer last reported it (telemetry:setPlan).
// Every event is tagged with it, and a paid plan sends outside the sample.
let currentPlan: CloudPlan = "unknown";

export function setMainSentryPlan(plan: unknown): void {
	currentPlan = cloudPlan(plan);
}

function alwaysSentEvent(event: Sentry.ErrorEvent): boolean {
	if (ALWAYS_SENT_KINDS.has(String(event.tags?.kind))) return true;
	if (isPaidCloudPlan(currentPlan)) return true;
	return event.tags?.category === "onboarding" && parseOnboardingFailureCode(event.tags?.code) !== undefined;
}

export function installInErrorSample(installId: string): boolean {
	return installId !== "" && createHash("sha256").update(installId).digest().readUInt32BE(0) % 10 === 0;
}

// Per install and UTC day, keyed on the final scrubbed fingerprint. The
// counters live on disk so a reload, a new window or a restart cannot hand a
// crash loop a fresh budget.
const ERRORS_PER_FINGERPRINT_PER_DAY = 3;
const ERRORS_PER_INSTALL_PER_DAY = 25;
export const ERROR_BUDGET_FILE = "telemetry_sentry_budget.json";
type ErrorBudgetState = { day: string; total: number; fingerprints: Record<string, number> };

function readErrorBudget(file: string): ErrorBudgetState {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<ErrorBudgetState> | null;
		if (parsed && typeof parsed.day === "string" && Number.isSafeInteger(parsed.total) && parsed.fingerprints && typeof parsed.fingerprints === "object" && !Array.isArray(parsed.fingerprints)) {
			const fingerprints = Object.fromEntries(Object.entries(parsed.fingerprints).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1])));
			return { day: parsed.day, total: parsed.total as number, fingerprints };
		}
	} catch { /* missing or corrupt: start a fresh day */ }
	return { day: "", total: 0, fingerprints: {} };
}

export function createErrorBudget(file: string): (fingerprint: readonly string[], now?: number) => boolean {
	let state = readErrorBudget(file);
	return (fingerprint, now = Date.now()) => {
		const day = new Date(now).toISOString().slice(0, 10);
		if (state.day !== day) state = { day, total: 0, fingerprints: {} };
		const key = fingerprint.join("|");
		const count = state.fingerprints[key] ?? 0;
		if (state.total >= ERRORS_PER_INSTALL_PER_DAY || count >= ERRORS_PER_FINGERPRINT_PER_DAY) return false;
		state = { day, total: state.total + 1, fingerprints: { ...state.fingerprints, [key]: count + 1 } };
		try {
			const temporary = `${file}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
			renameSync(temporary, file);
		} catch { /* the in-memory budget still holds for this run */ }
		return true;
	};
}

// fullRate: a nightly or stable install sends every non-fatal error; the daily caps still apply.
function admitMainSentryEvent(event: Sentry.ErrorEvent | null, sampled: boolean, fullRate: boolean, budget: (fingerprint: readonly string[]) => boolean): Sentry.ErrorEvent | null {
	if (!event) return null;
	const alwaysSent = alwaysSentEvent(event);
	if (!alwaysSent && !fullRate && !sampled) return null;
	if (!budget(event.fingerprint ?? [])) return null;
	// Main sends renderer events too, and one desktop process runs both, so its
	// platform and arch describe every event.
	return { ...event, tags: { ...event.tags, plan: currentPlan, sample_rate: alwaysSent || fullRate ? "1" : ERROR_SAMPLE_RATE, "os.name": process.platform, arch: process.arch } };
}

const CAPTURE_KEYS = new Set(["consentGeneration", "kind", "level", "message", "tags", "exception"]);
const TAG_KEYS = new Set([
	"request_id",
	"apierr_kind",
	"category",
	"cause",
	"code",
	"domain",
	"error_class",
	"error_code",
	"flow",
	"frame_loss",
	"http_status",
	"install_method",
	"ipc_channel",
	"operation",
	"owner",
	"platform",
	"query_key_hash",
	"route",
	"severity",
	"surface",
	"target",
]);
const CAPTURE_KINDS = new Set<RendererTelemetryCapture["kind"]>(["exception", "message", "breadcrumb"]);
const CAPTURE_LEVELS = new Set<NonNullable<RendererTelemetryCapture["level"]>>(["fatal", "error", "warning", "info"]);
const LOCAL_URL = /(?:\bfile:\/\/\/\S+|\bapp:\/\/renderer\/\S+|\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\S*)/gi;
const HOME_PATH = /\/(?:Users|home)\/[^\s"']+/g;
const WIN_PATH = /[A-Za-z]:\\[^\s"']+|\\\\[^\s"']+/g;
const SAFE_CATEGORIES = new Set(["renderer_exception", "renderer_rejection", "agent_runtime", "http_5xx", "integration", "native_crash", "onboarding", "render_crash", "update"]);
const MAIN_CATEGORIES = new Set<string>(MAIN_ERROR_CATEGORIES);
const MAIN_REASONS = new Set<string>(MAIN_ERROR_REASONS);
const SAFE_OPERATION = /^[a-z][a-z0-9_-]{0,63}$/;
// A normalized API route template ("GET /api/v1/sessions/:id"): the renderer swaps every identifier for a placeholder before it gets here.
const SAFE_ROUTE = /^(?:GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_\-\/{}:.]{1,110}$/;
const SAFE_OPEN_REQUESTS = /^\d{1,7}$/;
const SAFE_HTTP_STATUS = /^[1-5]\d\d$/;
// Flows a renderer event can be tagged with while they show.
const SAFE_FLOWS = new Set(["onboarding"]);

// Onboarding uses its `action:reason` from the closed onboarding lists.
function safeRendererCode(category: unknown, code: unknown): string {
	if (category === "onboarding") return parseOnboardingFailureCode(code) ? code as string : "unknown";
	return safeSentryCode(code) ?? "unknown";
}
const PROCESS_REASONS = ["abnormal-exit", "crashed", "oom", "launch-failed", "integrity-failure"] as const;
// childProcessIntegration names the process "'<type>' process exited with '<reason>'":
// Electron's child-process-gone type, or "renderer" for render-process-gone.
// Only these fixed types are kept; anything else reads as "unknown".
const PROCESS_TYPES = new Map([
	["renderer", "renderer"], ["GPU", "gpu"], ["Utility", "utility"], ["Zygote", "zygote"],
	["Sandbox helper", "sandbox_helper"], ["Pepper Plugin", "pepper_plugin"], ["Pepper Plugin Broker", "pepper_plugin_broker"], ["Unknown", "unknown"],
]);
// ResizeObserver loop notices are not listed: only the renderer can tell the
// bare notice (no error object) from a thrown error with the same text.
const EXPECTED_NOISE = /^(?:AbortError|net::ERR_NETWORK_CHANGED|net::ERR_INTERNET_DISCONNECTED|net::ERR_NETWORK_IO_SUSPENDED)$/i;
const DRAIN_TIMEOUT_MS = 2_000;
const DEBUG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Electron main's own bundles. Any install path before .vite/build is dropped.
const MAIN_BUNDLE = /[\\/]\.vite[\\/]build[\\/]([A-Za-z0-9_][A-Za-z0-9_.-]{0,80}\.js)$/;

// The app-relative URL Sentry matches against an uploaded source map's debug
// ID: app://renderer/assets/... for the renderer, app:///.vite/build/... for main.
function safeAbsPath(filename: unknown, renderer: boolean): string | undefined {
	if (typeof filename !== "string") return undefined;
	if (renderer) {
		const asset = filename.startsWith("app://renderer/") ? filename.slice("app://renderer/".length) : filename;
		return SAFE_APP_ASSET.test(asset) ? `app://renderer/${asset}` : undefined;
	}
	const bundle = MAIN_BUNDLE.exec(filename)?.[1];
	return bundle ? `app:///.vite/build/${bundle}` : undefined;
}

function absPathOf(frame: { filename?: string; abs_path?: string }, renderer: boolean): { abs_path?: string } {
	const absPath = safeAbsPath(renderer ? frame.filename : frame.abs_path ?? frame.filename, renderer);
	return absPath ? { abs_path: absPath } : {};
}

function safeDebugImages(event: Sentry.ErrorEvent, renderer: boolean): Array<{ type: "sourcemap"; code_file: string; debug_id: string }> {
	const images = new Map<string, string>();
	for (const image of event.debug_meta?.images ?? []) {
		if (image.type !== "sourcemap" || typeof image.debug_id !== "string" || !DEBUG_ID.test(image.debug_id)) continue;
		const codeFile = safeAbsPath(image.code_file, renderer);
		if (codeFile) images.set(codeFile, image.debug_id.toLowerCase());
	}
	return [...images].slice(0, 8).map(([code_file, debug_id]) => ({ type: "sourcemap", code_file, debug_id }));
}
let childProcessHookInstalled = false;

function sentryQueuePath(cacheRoot: string): string {
	return path.join(cacheRoot, "sentry", "queue");
}

export async function clearMainSentryCache(cacheRoot: string): Promise<void> {
	await rm(sentryQueuePath(cacheRoot), { recursive: true, force: true });
}

async function waitForInFlightSends(inFlight: Set<Promise<unknown>>): Promise<void> {
	if (!inFlight.size) return;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		const settled = Promise.allSettled([...inFlight]).then(() => true);
		const timedOut = new Promise<false>((resolve) => { timeout = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS); });
		if (!(await Promise.race([settled, timedOut]))) throw new AoError("SENTRY_RETRY_DRAIN_TIMEOUT", "Electron Sentry retry drain timed out");
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function isExpectedNoise(event: Sentry.ErrorEvent): boolean {
	const values = [event.message, ...(event.exception?.values ?? []).flatMap((value) => [value.type, value.value])];
	return values.some((value) => typeof value === "string" && EXPECTED_NOISE.test(value));
}

// Plain Error text can carry free-form prose, so it never reaches Sentry; the
// hash of its normalized text tells same-titled issues apart instead.
function messageHash(identity: ReturnType<typeof sentryMessageIdentity>): string | undefined {
	return identity.code || identity.hashInput === undefined ? undefined
		: createHash("sha256").update(identity.hashInput).digest("hex").slice(0, 10);
}

// codeFallback groups a coded error without build-specific parts (a minified
// chunk:line:col), so a stable code keeps one issue across builds.
function errorFingerprint(identity: ReturnType<typeof sentryMessageIdentity>, fallback: string[], codeFallback = fallback): string[] {
	const prefix = identity.channel ? ["electron", "ipc", createHash("sha256").update(identity.channel).digest("hex").slice(0, 10)] : undefined;
	if (identity.code) return [...(prefix ?? codeFallback), "code", identity.code];
	const hash = messageHash(identity);
	return [...(prefix ?? fallback), ...(hash ? ["sha256", hash] : [])];
}

// Each exception's safe type and in-app frames: function names, app-relative
// bundle paths, and line and column numbers only.
function safeExceptionValues(event: Sentry.ErrorEvent, renderer: boolean) {
	return (event.exception?.values ?? []).map((value) => ({ type: safeSentryExceptionType(value.type), frames: (value.stacktrace?.frames ?? [])
		.filter((frame) => frame.in_app !== false && typeof frame.function === "string" && frame.function.length <= 128)
		.map((frame) => ({ function: SAFE_FUNCTION.test(frame.function as string) ? safeSentryFunctionName(frame.function, renderer ? "renderer_frame" : "main_frame") : renderer ? "renderer_frame" : "main_frame", ...(renderer && typeof frame.filename === "string" && SAFE_APP_ASSET.test(frame.filename) ? { filename: frame.filename } : {}), ...absPathOf(frame, renderer), ...(typeof frame.lineno === "number" && Number.isSafeInteger(frame.lineno) && frame.lineno >= 1 && frame.lineno <= 1_000_000 ? { lineno: frame.lineno } : {}), ...(typeof frame.colno === "number" && Number.isSafeInteger(frame.colno) && frame.colno >= 1 && frame.colno <= 10_000_000 ? { colno: frame.colno } : {}), in_app: true })) }));
}

function scrubMainSentryEvent(event: Sentry.ErrorEvent, installId: string, version: string, environment: string, originalException?: unknown): Sentry.ErrorEvent | null {
	if (isExpectedNoise(event)) return null;
	if (event.tags?.["ao.origin"] === "main_handled") return scrubMainHandledEvent(event, installId, version, environment);
	const renderer = event.tags?.["ao.origin"] === "renderer";
	const processReason = typeof event.message === "string"
		? PROCESS_REASONS.find((reason) => event.message?.endsWith(`process exited with '${reason}'`))
		: undefined;
	const processType = processReason ? PROCESS_TYPES.get(/^'([^']{1,32})' process exited with '/.exec(event.message ?? "")?.[1] ?? "") ?? "unknown" : undefined;
	const rendererKind = event.tags?.["ao.kind"];
	const kind = renderer
		? (rendererKind === "exception" || rendererKind === "message" ? rendererKind : "unknown")
		: processReason ? "process_exit"
		: event.level === "fatal" && event.exception?.values?.some((value) => value.mechanism?.type === "generic") ? "uncaught_exception"
		: event.exception?.values?.some((value) => value.mechanism?.type === "auto.node.onunhandledrejection") ? "unhandled_rejection"
		: "main_error";
	const category = event.tags?.["ao.category"];
	const code = event.tags?.["ao.code"];
	const operation = event.tags?.["ao.operation"];
	const safeOperation = typeof operation === "string" && SAFE_OPERATION.test(operation) ? operation : undefined;
	const route = renderer ? event.tags?.["ao.route"] : undefined;
	const queryKeyHash = renderer ? event.tags?.["ao.query_key_hash"] : undefined;
	const safeQueryKeyHash = typeof queryKeyHash === "string" && SAFE_QUERY_KEY_HASH.test(queryKeyHash) ? queryKeyHash : undefined;
	const safeRoute = typeof route === "string" && SAFE_ROUTE.test(route) ? route : undefined;
	const errorClass = renderer ? safeRendererErrorClass(event.tags?.["ao.error_class"]) : undefined;
	const httpStatus = renderer ? event.tags?.["ao.http_status"] : undefined;
	const safeHttpStatus = typeof httpStatus === "string" && SAFE_HTTP_STATUS.test(httpStatus) ? httpStatus : undefined;
	const requestId = renderer ? event.tags?.["ao.request_id"] : undefined;
	const safeRequestId = typeof requestId === "string" && SAFE_REQUEST_ID.test(requestId) ? requestId : undefined;
	const safeCategory = typeof category === "string" && SAFE_CATEGORIES.has(category) ? category : "unknown";
	const safeCode = safeRendererCode(safeCategory, code);
	const flow = event.tags?.["ao.flow"];
	const safeFlow = renderer && typeof flow === "string" && SAFE_FLOWS.has(flow) ? flow : undefined;
	// A failed onboarding install or sign-in: titled and grouped by its action and reason alone.
	const onboarding = renderer && kind === "message" ? parseOnboardingFailureCode(safeCategory === "onboarding" ? safeCode : undefined) : undefined;
	if (onboarding) {
		const target = onboardingSentryTarget(event.tags?.["ao.target"]);
		// Like target, a tag to filter by: the issue stays grouped by action and reason.
		const cause = onboarding.reason === "install_failed" ? onboardingFailureCause(event.tags?.["ao.cause"]) : undefined;
		const installMethod = onboardingInstallMethod(event.tags?.["ao.install_method"]);
		const message = `Onboarding ${onboarding.action} failed (${onboarding.reason})`;
		const callerFrames = safeExceptionValues(event, true).at(-1)?.frames ?? [];
		const debugImages = callerFrames.length ? safeDebugImages(event, true) : [];
		return {
			type: undefined,
			platform: "javascript",
			event_id: event.event_id,
			timestamp: event.timestamp,
			level: event.level === "warning" ? "warning" : "error",
			message,
			fingerprint: ["electron", "onboarding", onboarding.action, onboarding.reason, "renderer"],
			tags: { surface: "renderer", kind, category: "onboarding", code: safeCode, action: onboarding.action, reason: onboarding.reason, ...(target ? { target } : {}), ...(cause ? { cause } : {}), ...(installMethod ? { install_method: installMethod } : {}), flow: "onboarding" },
			user: { id: installId },
			release: version,
			environment,
			...(callerFrames.length ? { exception: { values: [{ type: "Error", value: message, mechanism: { type: "generic", handled: true, synthetic: true }, stacktrace: { frames: callerFrames } }] } } : {}),
			...(debugImages.length ? { debug_meta: { images: debugImages } } : {}),
		};
	}
	const exceptionType = safeSentryExceptionType(event.exception?.values?.at(-1)?.type);
	// These are global-handler source labels, so the actual exception text
	// still distinguishes unrelated failures from the same handler.
	const sourceLabel = safeCode === "WINDOW_ERROR" || safeCode === "UNHANDLED_REJECTION";
	const identity = sentryMessageIdentity(
		kind === "process_exit" ? undefined : event.exception?.values?.at(-1)?.value ?? event.message,
		event.tags?.["ao.error_code"] ?? sentryErrorCode(originalException) ?? (renderer && !sourceLabel ? safeCode : undefined),
		exceptionType,
	);
	const values = safeExceptionValues(event, renderer);
	const frames = values.at(-1)?.frames;
	const topFrame = frames?.at(-1);
	const topLocation = renderer && topFrame && "filename" in topFrame && typeof topFrame.filename === "string" && "lineno" in topFrame && typeof topFrame.lineno === "number"
		? `${topFrame.filename.replace(/-[A-Za-z0-9_-]{8,16}\.(?:js|mjs)$/, "")}:${topFrame.lineno}${"colno" in topFrame && typeof topFrame.colno === "number" ? `:${topFrame.colno}` : ""}`
		: undefined;
	const mainLocation = !renderer && topFrame && "lineno" in topFrame && typeof topFrame.lineno === "number"
		? `main:${topFrame.lineno}${"colno" in topFrame && typeof topFrame.colno === "number" ? `:${topFrame.colno}` : ""}`
		: undefined;
	const rendererLocation = renderer && topFrame && "lineno" in topFrame && typeof topFrame.lineno === "number"
		? topLocation ?? `renderer:${topFrame.lineno}${"colno" in topFrame && typeof topFrame.colno === "number" ? `:${topFrame.colno}` : ""}`
		: undefined;
	const topFunction = kind === "message" ? "unknown"
		: topFrame?.function === "renderer_frame" ? rendererLocation ?? "renderer_frame"
		: topFrame?.function === "main_frame" ? mainLocation ?? "main_frame" : topFrame?.function ?? "unknown";
	const rendererLabel = safeCode !== "unknown" ? safeCode : safeCategory;
	const debugImages = values.some((value) => value.frames.length) ? safeDebugImages(event, renderer) : [];
	const ipcChannel = renderer ? identity.channel : undefined;
	const titleLocation = ipcChannel ?? topFunction;
	const title = renderer
		? kind === "message" ? `Renderer API error${safeOperation ? " in " + safeOperation : ""} (${rendererLabel})` : `Renderer ${exceptionType} in ${titleLocation} (${rendererLabel})`
		: processReason ? `Electron ${processType} process failure (${processReason})` : `Electron main ${exceptionType} in ${topFunction}`;
	return {
		type: undefined,
		// Rebuilt events must keep a JS platform: Sentry applies source maps
		// (debug IDs) only to javascript or node events.
		platform: renderer ? "javascript" : "node",
		event_id: event.event_id,
		timestamp: event.timestamp,
		level: event.level === "fatal" || event.level === "error" || event.level === "warning" ? event.level : "error",
		message: ipcChannel && identity.text ? title + ": " + identity.text : sentryIdentityTitle(identity, title),
		fingerprint: errorFingerprint(
			identity,
			["electron", kind, renderer ? rendererLabel : processReason ?? safeCode, ...(processType ? [processType] : []), exceptionType, topFunction, renderer ? "renderer" : "electron-main", ...(safeOperation ? [safeOperation] : []), ...(safeRoute && !identity.code ? [safeRoute] : []), ...(errorClass && !identity.code ? [errorClass] : [])],
			renderer ? ["electron", kind, rendererLabel, exceptionType, "renderer", ...(safeOperation ? [safeOperation] : [])] : undefined,
		),
		tags: { surface: renderer ? "renderer" : "electron-main", kind, ...(messageHash(identity) ? { message_hash: messageHash(identity) as string } : {}), ...(renderer ? { category: safeCategory, code: safeCode, ...(safeOperation ? { operation: safeOperation } : {}), ...(safeRoute ? { route: safeRoute } : {}), ...(safeQueryKeyHash ? { query_key_hash: safeQueryKeyHash } : {}), ...(safeHttpStatus ? { http_status: safeHttpStatus } : {}), ...(safeRequestId ? { request_id: safeRequestId } : {}), ...(errorClass ? { error_class: errorClass } : {}), ...(safeFlow ? { flow: safeFlow } : {}), ...(ipcChannel ? { ipc_channel: ipcChannel } : {}), ...(safeFrameLoss(event.tags?.["ao.frame_loss"]) ? {frame_loss: event.tags?.["ao.frame_loss"] as string} : {}) } : {}), ...(processReason ? { reason: processReason, process: processType } : {}), ...(identity.code ? { error_code: identity.code } : {}) },
		user: { id: installId },
		release: version,
		environment,
		exception: { values: (values.length ? values : [{type: exceptionType, frames: []}]).map((value, index, all) => ({ type: value.type, value: index === all.length - 1 ? sentryExceptionValue(sentryIdentityTitle(identity, ""), title, topFunction, renderer ? rendererLabel : processReason ?? kind) : "", ...(value.frames.length ? { stacktrace: {frames: value.frames} } : {}) })) },
		...(debugImages.length ? { debug_meta: { images: debugImages } } : {}),
	};
}

// A handled main-process failure reported through captureMainError.
function scrubMainHandledEvent(event: Sentry.ErrorEvent, installId: string, version: string, environment: string): Sentry.ErrorEvent | null {
	const category = event.tags?.["ao.category"];
	const reason = event.tags?.["ao.reason"];
	if (typeof category !== "string" || !MAIN_CATEGORIES.has(category) || typeof reason !== "string" || !MAIN_REASONS.has(reason)) return null;
	const detail = event.tags?.["ao.detail"];
	const title = `Electron main ${category} failure (${reason})`;
	// The handled error is the last exception; its causes come before it.
	const exceptionType = safeSentryExceptionType(event.exception?.values?.at(-1)?.type);
	const identity = sentryMessageIdentity(event.exception?.values?.at(-1)?.value, event.tags?.["ao.error_code"], exceptionType);
	const values = safeExceptionValues(event, false);
	const debugImages = values.some((value) => value.frames.length) ? safeDebugImages(event, false) : [];
	const channel = category === "ipc" && isSafeMainErrorDetail(detail) && detail.startsWith("channel:") ? detail.slice(8) : undefined;
	if (channel) identity.channel = channel;
	const route = isSafeMainErrorRoute(event.tags?.["ao.route"]) ? event.tags["ao.route"] : undefined;
	const rawOpenRequests = event.tags?.["ao.open_requests"];
	const openRequests = typeof rawOpenRequests === "string" && SAFE_OPEN_REQUESTS.test(rawOpenRequests) && isSafeOpenRequests(Number(rawOpenRequests)) ? rawOpenRequests : undefined;
	return {
		type: undefined,
		platform: "node",
		event_id: event.event_id,
		timestamp: event.timestamp,
		level: event.level === "fatal" || event.level === "warning" ? event.level : "error",
		message: sentryIdentityTitle(identity, title),
		fingerprint: errorFingerprint(identity, ["electron", "handled", category, reason, "electron-main"]),
		tags: { surface: "electron-main", kind: "handled", category, reason, ...(messageHash(identity) ? { message_hash: messageHash(identity) as string } : {}), ...(isSafeMainErrorDetail(detail) ? { detail } : {}), ...(route ? { route } : {}), ...(openRequests !== undefined ? { open_requests: openRequests } : {}), ...(identity.code ? { error_code: identity.code } : {}) },
		user: { id: installId },
		release: version,
		environment,
		exception: { values: (values.length ? values : [{ type: exceptionType, frames: [] }]).map((value, index, all) => ({ type: value.type, value: index === all.length - 1 ? sentryExceptionValue(sentryIdentityTitle(identity, ""), title, category === "ipc" && isSafeMainErrorDetail(detail) ? detail : "electron-main", `${category}/${reason}`) : "", ...(value.frames.length ? { stacktrace: { frames: value.frames } } : {}) })) },
		...(debugImages.length ? { debug_meta: { images: debugImages } } : {}),
	};
}

// The error and every Error in its cause chain, oldest cause first as Sentry
// expects, each with the frames parsed from its own stack.
// ponytail: chain capped at 16 links (cycle-safe); raise if deeper chains show up.
function mainExceptionValues(error: unknown): Array<{ type: string; value: string | undefined; stacktrace?: { frames: ReturnType<typeof Sentry.defaultStackParser> } }> {
	if (!(error instanceof Error)) return [{ type: "Error", value: typeof error === "string" ? error : undefined }];
	const chain: Error[] = [];
	for (let link: unknown = error; link instanceof Error && !chain.includes(link) && chain.length < 16; link = link.cause) chain.unshift(link);
	return chain.map((link) => {
		const frames = Sentry.defaultStackParser(link.stack ?? "");
		return { type: errorTypeOf(link), value: link.message, ...(frames.length ? { stacktrace: { frames } } : {}) };
	});
}

function errorTypeOf(error: unknown): string {
	return error instanceof Error ? safeSentryExceptionType(error.name) : "Error";
}

export async function initMainSentry(version: string, dataDir: string, cacheRoot: string, isDev = false): Promise<DesktopTelemetryTransport> {
	const appVersion = process.env.AO_TELEMETRY_APP_VERSION ?? version;
	const dsn = electronMainSentryDsn(appVersion, isDev);
	if (!dsn) return { capture: () => undefined, closeAndDrain: async () => undefined, clearCache: async () => undefined };
	const installId = await loadOrCreateTelemetryInstallId(dataDir);
	const sampled = installInErrorSample(installId);
	const budget = createErrorBudget(path.join(dataDir, ERROR_BUDGET_FILE));
	const environment = sentryEnvironment(appVersion);
	const fullRate = environment === "nightly" || environment === "stable";
	const queuePath = sentryQueuePath(cacheRoot);
	let accepting = true;
	const inFlight = new Set<Promise<unknown>>();
	const priorUncaught = new Set(process.listeners("uncaughtException"));
	const priorRejections = new Set(process.listeners("unhandledRejection"));
	Sentry.init({
		dsn,
		release: version,
		environment,
		transport: Sentry.makeElectronOfflineTransport((options) => {
			const base = Sentry.makeElectronTransport(options);
			return {
				send(envelope) {
					if (!accepting) return Promise.reject(new Error("Electron Sentry sender is closed"));
					const sending = Promise.resolve(base.send(envelope));
					inFlight.add(sending);
					void sending.then(() => inFlight.delete(sending), () => inFlight.delete(sending));
					return sending;
				},
				flush: (timeout) => base.flush(timeout),
			};
		}),
		transportOptions: { queuePath, shouldSend: () => accepting, shouldStore: () => accepting },
		ipcMode: 0 as Sentry.IPCMode,
		defaultIntegrations: [],
		integrations: [
			Sentry.onUncaughtExceptionIntegration(),
			Sentry.onUnhandledRejectionIntegration(),
			Sentry.linkedErrorsIntegration({limit: 5}),
			...(childProcessHookInstalled ? [] : [Sentry.childProcessIntegration({ breadcrumbs: false, events: [...PROCESS_REASONS] })]),
		],
		maxBreadcrumbs: 0,
		maxValueLength: 4097,
		sendDefaultPii: false,
		// Sampling is per install, not per event, and happens in beforeSend
		// together with the persisted per-fingerprint and per-install caps.
		sampleRate: 1,
		tracesSampleRate: 0,
		skipOpenTelemetrySetup: true,
		beforeBreadcrumb: () => null,
		beforeSend: (event, hint) => admitMainSentryEvent(scrubMainSentryEvent(event, installId, version, environment, hint?.originalException), sampled, fullRate, budget),
	});
	const uncaughtListeners = process.listeners("uncaughtException").filter((listener) => !priorUncaught.has(listener));
	const rejectionListeners = process.listeners("unhandledRejection").filter((listener) => !priorRejections.has(listener));
	childProcessHookInstalled = true;
	Sentry.setUser({ id: installId });
	return {
		capture(request) {
			if (!accepting) return;
			const safe = sanitizeRendererCapture(request);
			if (!safe || safe.kind === "breadcrumb" || safe.tags?.category === "daemon_unavailable" || EXPECTED_NOISE.test(safe.message)) return;
			const category = safe.tags?.category;
			const code = safe.tags?.code;
			// The SDK replaces frame debug IDs with main's own lookup, so renderer
			// chunk IDs travel as images keyed by the frame's app URL.
			const exceptions = safe.exception ? [...(safe.exception.causes ?? []).slice().reverse(), safe.exception] : [];
			const debugImages = [...new Map(exceptions.flatMap((value) => value.frames).filter((frame) => frame.filename && frame.debug_id).map((frame) => [`app://renderer/${frame.filename}`, frame.debug_id as string])).entries()]
				.map(([code_file, debug_id]) => ({ type: "sourcemap" as const, code_file, debug_id }));
			Sentry.captureEvent({
				message: safe.message,
				level: safe.level ?? "error",
				...(safe.exception ? { exception: { values: exceptions.map((value, index) => ({type: value.type, value: index === exceptions.length - 1 ? safe.message : "", stacktrace: {frames: value.frames.map(({debug_id: _debugId, ...frame}) => ({...frame, in_app: true}))}})) } } : {}),
				...(debugImages.length ? { debug_meta: { images: debugImages } } : {}),
				tags: {
					"ao.origin": "renderer",
					...(safeFrameLoss(safe.tags?.frame_loss) ? {"ao.frame_loss": safe.tags?.frame_loss} : {}),
					"ao.kind": safe.kind,
					"ao.category": category && SAFE_CATEGORIES.has(category) ? category : "unknown",
					"ao.code": safeRendererCode(category, code),
					...(safeSentryCode(safe.tags?.error_code) ? { "ao.error_code": safe.tags?.error_code } : {}),
					...(safe.tags?.operation && SAFE_OPERATION.test(safe.tags.operation) ? { "ao.operation": safe.tags.operation } : {}),
					...(safeRendererErrorClass(safe.tags?.error_class) ? { "ao.error_class": safe.tags?.error_class as string } : {}),
					...(safe.tags?.route && SAFE_ROUTE.test(safe.tags.route) ? { "ao.route": safe.tags.route } : {}),
					...(safe.tags?.query_key_hash && SAFE_QUERY_KEY_HASH.test(safe.tags.query_key_hash) ? { "ao.query_key_hash": safe.tags.query_key_hash } : {}),
					...(safe.tags?.http_status && SAFE_HTTP_STATUS.test(safe.tags.http_status) ? { "ao.http_status": safe.tags.http_status } : {}),
					...(safe.tags?.request_id && SAFE_REQUEST_ID.test(safe.tags.request_id) ? { "ao.request_id": safe.tags.request_id } : {}),
					...(safe.tags?.flow && SAFE_FLOWS.has(safe.tags.flow) ? { "ao.flow": safe.tags.flow } : {}),
					...(category === "onboarding" && onboardingSentryTarget(safe.tags?.target) ? { "ao.target": onboardingSentryTarget(safe.tags?.target) as string } : {}),
					...(category === "onboarding" && onboardingFailureCause(safe.tags?.cause) ? { "ao.cause": onboardingFailureCause(safe.tags?.cause) as string } : {}),
					...(category === "onboarding" && onboardingInstallMethod(safe.tags?.install_method) ? { "ao.install_method": onboardingInstallMethod(safe.tags?.install_method) as string } : {}),
				},
			});
		},
		captureMain(request: MainErrorCapture) {
			if (!accepting) return;
			const safe = sanitizeMainErrorCapture(request);
			if (!safe) return;
			const code = sentryErrorCode(safe.error);
			const values = mainExceptionValues(safe.error);
			if (!values.some((value) => value.stacktrace?.frames.some((frame) => frame.in_app !== false))) {
				const site: { stack?: string } = {};
				Error.captureStackTrace(site);
				const frames = Sentry.defaultStackParser(safe.callSite ?? site.stack ?? "", 0, 1);
				if (frames.length) values[values.length - 1] = { ...values[values.length - 1], stacktrace: { frames } };
			}
			Sentry.captureEvent({
				message: "Electron main handled error",
				level: "error",
				exception: { values },
				tags: {
					"ao.origin": "main_handled",
					"ao.category": safe.category,
					"ao.reason": safe.reason,
					...(code ? { "ao.error_code": code } : {}),
					...(safe.detail ? { "ao.detail": safe.detail } : {}),
					...(safe.route ? { "ao.route": safe.route } : {}),
					...(safe.openRequests !== undefined ? { "ao.open_requests": String(safe.openRequests) } : {}),
				},
			});
		},
		async closeAndDrain() {
			accepting = false;
			let drained = false;
			try {
				drained = await Sentry.close(DRAIN_TIMEOUT_MS);
			} finally {
				for (const listener of uncaughtListeners) process.removeListener("uncaughtException", listener);
				for (const listener of rejectionListeners) process.removeListener("unhandledRejection", listener);
				await waitForInFlightSends(inFlight);
			}
			if (!drained) throw new Error("Electron Sentry drain timed out");
		},
		async clearCache() {
			await clearMainSentryCache(cacheRoot);
			Sentry.getCurrentScope().clear();
			Sentry.getIsolationScope().clear();
		},
	};
}

export function sanitizeRendererCapture(request: unknown): RendererTelemetryCapture | null {
	if (!request || typeof request !== "object" || Array.isArray(request)) return null;
	const input = request as Record<string, unknown>;
	if (Object.keys(input).some((key) => !CAPTURE_KEYS.has(key))) return null;
	if (typeof input.message !== "string" || input.message.length > 4096) return null;
	if (typeof input.consentGeneration !== "string" || input.consentGeneration.length > 256) return null;
	if (typeof input.kind !== "string" || !CAPTURE_KINDS.has(input.kind as RendererTelemetryCapture["kind"])) return null;
	if (input.level !== undefined && (typeof input.level !== "string" || !CAPTURE_LEVELS.has(input.level as NonNullable<RendererTelemetryCapture["level"]>))) return null;
	let exception: RendererTelemetryCapture["exception"];
	if (input.exception !== undefined) {
		if (input.kind === "breadcrumb" || !input.exception || typeof input.exception !== "object" || Array.isArray(input.exception)) return null;
		const value = input.exception as Record<string, unknown>;
		if (Object.keys(value).some((key) => key !== "type" && key !== "frames" && key !== "causes")) return null;
		if (typeof value.type !== "string" || safeSentryExceptionType(value.type) !== value.type) return null;
		if (!Array.isArray(value.frames) || value.frames.length > 1024) return null;
		const frames: NonNullable<RendererTelemetryCapture["exception"]>["frames"] = [];
		for (const frame of value.frames) {
			if (!frame || typeof frame !== "object" || Array.isArray(frame)) continue;
			const entry = frame as Record<string, unknown>;
			if (Object.keys(entry).some((key) => key !== "function" && key !== "filename" && key !== "lineno" && key !== "colno" && key !== "debug_id")) continue;
			if (entry.filename !== undefined && (typeof entry.filename !== "string" || !SAFE_APP_ASSET.test(entry.filename))) continue;
			if (entry.lineno !== undefined && (typeof entry.lineno !== "number" || !Number.isSafeInteger(entry.lineno) || entry.lineno < 1 || entry.lineno > 1_000_000)) continue;
			if (entry.colno !== undefined && (typeof entry.colno !== "number" || !Number.isSafeInteger(entry.colno) || entry.colno < 1 || entry.colno > 10_000_000)) continue;
			const debugId = entry.filename !== undefined && typeof entry.debug_id === "string" && DEBUG_ID.test(entry.debug_id) ? entry.debug_id.toLowerCase() : undefined;
			frames.push({ function: safeSentryFunctionName(entry.function, "renderer_frame"), ...(entry.filename === undefined ? {} : { filename: entry.filename as string }), ...(entry.lineno === undefined ? {} : { lineno: entry.lineno as number }), ...(entry.colno === undefined ? {} : { colno: entry.colno as number }), ...(debugId ? { debug_id: debugId } : {}) });
		}
		exception = { type: value.type, frames };
		if (value.causes !== undefined) {
			if (!Array.isArray(value.causes) || value.causes.length > 5) return null;
			const causes: NonNullable<RendererTelemetryCapture["exception"]>[] = [];
			for (const cause of value.causes) {
				if (!cause || typeof cause !== "object" || Array.isArray(cause) || Object.keys(cause).some((key) => key !== "type" && key !== "frames")) return null;
				const safe = sanitizeRendererCapture({ consentGeneration: input.consentGeneration, kind: "exception", message: "", exception: cause });
				if (!safe?.exception) return null;
				causes.push(safe.exception);
			}
			exception.causes = causes;
		}
	}

	let tags: Record<string, string> | undefined;
	if (input.tags !== undefined) {
		if (!input.tags || typeof input.tags !== "object" || Array.isArray(input.tags)) return null;
		const entries = Object.entries(input.tags as Record<string, unknown>);
		if (entries.length > TAG_KEYS.size) return null;
		tags = {};
		for (const [key, value] of entries) {
			if (!TAG_KEYS.has(key) || typeof value !== "string" || value.length > 128) return null;
			tags[key] = scrubTelemetryText(value);
		}
	}

	return {
		consentGeneration: input.consentGeneration,
		kind: input.kind as RendererTelemetryCapture["kind"],
		message: input.kind === "breadcrumb" ? scrubTelemetryText(input.message) : input.message,
		...(input.level === undefined ? {} : { level: input.level as NonNullable<RendererTelemetryCapture["level"]> }),
		...(tags === undefined ? {} : { tags }),
		...(exception === undefined ? {} : { exception }),
	};
}

function scrubTelemetryText(value: string): string {
	return value
		.replace(LOCAL_URL, "[redacted-url]")
		.replace(HOME_PATH, "[redacted-path]")
		.replace(WIN_PATH, "[redacted-path]");
}

function safeFrameLoss(value: unknown): boolean { return value === "no_error_object" || value === "no_stack" || value === "no_app_frames"; }
