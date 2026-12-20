// Renderer Sentry intake is deliberately transport-free. Trusted preload adds
// the latest main-owned generation before forwarding to Electron main.
import { classifyError, type ClassifyInput, type Triage } from "../../shared/observability";
import { SAFE_APP_ASSET, SAFE_FUNCTION, SAFE_QUERY_KEY_HASH, safeRequestIdTag, safeSentryExceptionType, safeSentryFunctionName } from "../../shared/sentry-config";
import { isExpectedSentryError, sentryErrorCode } from "../../../../packages/shared/telemetry/ao-error";
import { rendererErrorClass } from "../../shared/renderer-error-class";
import { onboardingFailureCode, ONBOARDING_SENTRY_REASONS, type OnboardingAction, type OnboardingFailureCause, type OnboardingFailureReason, type OnboardingInstallMethod } from "../../shared/onboarding-failures";
import { aoBridge } from "./bridge";
import { onboardingSentryFlow } from "./onboarding-flow";
import type { RendererTelemetryCaptureInput } from "../../shared/telemetry-policy";

function forwardCapture(input: RendererTelemetryCaptureInput): void {
	try { void Promise.resolve(aoBridge.telemetry?.capture(input)).catch(() => undefined); }
	catch { /* a failing reporter must not become an unhandled rejection */ }
}

export type ObservabilityContext = { release?: string; channel?: string; platform?: string; distinctId?: string };
export type CaptureMeta = ClassifyInput & { operation?: string; surface?: string; domain?: string; requestId?: string; queryKeyHash?: string };
let context: ObservabilityContext = {};
export async function initSentry(next: ObservabilityContext): Promise<void> { context = next; }

function domainOf(operation?: string): string | undefined {
	if (!operation) return undefined;
	const parts = (operation.split(" ").pop() ?? operation).split("/").filter(Boolean);
	const index = parts.indexOf("v1"); return index >= 0 ? parts[index + 1] : parts[0];
}
function tagsFor(meta: CaptureMeta, triage: Triage): Record<string, string> {
	return Object.fromEntries(Object.entries({ platform: context.platform ?? "desktop", surface: meta.surface, domain: meta.domain, operation: meta.operation, category: meta.category, code: meta.code, http_status: meta.httpStatus?.toString(), apierr_kind: meta.kind, severity: triage.severity, owner: triage.owner, flow: onboardingSentryFlow(), request_id: safeRequestIdTag(meta.requestId), query_key_hash: meta.queryKeyHash && SAFE_QUERY_KEY_HASH.test(meta.queryKeyHash) ? meta.queryKeyHash : undefined }).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

type RendererFrame = { function: string; filename?: string; lineno?: number; colno?: number; debug_id?: string };

// The release build's Sentry bundler plugin registers each chunk's debug ID
// under a stack captured inside that chunk. Map the chunk's asset path to it so
// Sentry can apply the uploaded source map.
function debugIdsByAsset(): Map<string, string> {
	const ids = (globalThis as { _sentryDebugIds?: Record<string, string> })._sentryDebugIds;
	const byAsset = new Map<string, string>();
	for (const [stack, id] of Object.entries(ids ?? {})) {
		const asset = /app:\/\/renderer\/(assets\/[^\s:)?#]+)/.exec(stack)?.[1];
		if (asset && SAFE_APP_ASSET.test(asset)) byAsset.set(asset, id);
	}
	return byAsset;
}

// Named ("at fn (location)") and anonymous ("at location") frames are both
// kept when the location is an app asset. Function text crosses only when it is
// an allowlisted name; anything else becomes "renderer_frame", and Electron
// main titles the event by bundle file and line instead.
function safeRendererFrames(error: unknown, event?: ErrorEvent, skipFrames = 0): RendererFrame[] {
	const frames: RendererFrame[] = [];
	const debugIds = debugIdsByAsset();
	const stack = typeof error === "string" ? error : (error instanceof Error || error instanceof DOMException) && typeof error.stack === "string" ? error.stack : "";
	const lines = stack.split("\n");
	const firstFrame = lines.findIndex((line) => /^\s*at\s/.test(line));
	for (const line of firstFrame < 0 ? [] : lines.slice(firstFrame + skipFrames)) {
		const match = /^\s*at\s+(?:(.+?)\s+\((\S+)\)|((?:async )?\S+))\s*$/.exec(line);
		if (!match) continue;
		const name = match[1]?.replace(/^(?:async|new)\s+/, "");
		const location = (match[2] ?? match[3]).replace(/^async\s+/, "");
		if (!location.startsWith("app://renderer/") && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(location)) continue;
		const source = location.replace(/:\d+:\d+$/, "").split(/[?#]/, 1)[0];
		const appPath = source.startsWith("app://renderer/") ? source.slice("app://renderer/".length) : undefined;
		const filename = appPath && SAFE_APP_ASSET.test(appPath) ? appPath : undefined;
		const debugId = filename ? debugIds.get(filename) : undefined;
		const position = /:(\d+):(\d+)$/.exec(location);
		const lineno = position ? Number(position[1]) : undefined;
		const colno = position ? Number(position[2]) : undefined;
		const fn = name && name.length <= 128 && SAFE_FUNCTION.test(name) ? safeSentryFunctionName(name, "renderer_frame") : "renderer_frame";
		frames.push({ function: fn, ...(filename ? { filename } : {}), ...(lineno && Number.isSafeInteger(lineno) && lineno <= 1_000_000 ? { lineno } : {}), ...(colno && Number.isSafeInteger(colno) && colno <= 10_000_000 ? { colno } : {}), ...(debugId ? { debug_id: debugId } : {}) });
	}
	if (!frames.length && event?.filename?.startsWith("app://renderer/")) {
		const filename = event.filename.slice("app://renderer/".length).split(/[?#]/, 1)[0];
		if (SAFE_APP_ASSET.test(filename)) {
			const debugId = debugIds.get(filename);
			frames.push({ function: "renderer_frame", filename,
				...(Number.isSafeInteger(event.lineno) && event.lineno > 0 && event.lineno <= 1_000_000 ? { lineno: event.lineno } : {}),
				...(Number.isSafeInteger(event.colno) && event.colno > 0 && event.colno <= 10_000_000 ? { colno: event.colno } : {}),
				...(debugId ? { debug_id: debugId } : {}),
			});
		}
	}
	return frames.reverse();
}

function currentStack(): string {
	const site: { stack?: string } = {};
	(Error as { captureStackTrace?: (target: object, omitAbove?: unknown) => void }).captureStackTrace?.(site, currentStack);
	return site.stack ?? "";
}

function callerException(): { type: string; frames: RendererFrame[] } {
	return { type: "Error", frames: safeRendererFrames(currentStack(), undefined, 2) };
}

export function captureExceptionToSentry(error: unknown, meta: CaptureMeta = {}, event?: ErrorEvent): void {
	if (isExpectedSentryError(error)) return;
	const triage = classifyError(meta);
	const errorCode = sentryErrorCode(error);
	const isError = error instanceof Error || error instanceof DOMException;
	const message = isError ? error.message : event?.message ?? error;
	const type = isError ? error.name : typeof message === "string" ? /^(?:Uncaught(?: \(in promise\))? )?(\w+): /.exec(message)?.[1] : undefined;
	const frames = safeRendererFrames(error, event);
	const causes: Array<{ type: string; frames: RendererFrame[] }> = [];
	const seen = new Set<unknown>([error]);
	let current: unknown = error;
	for (let i = 0; i < 5; i++) {
		if (!(current instanceof Error || current instanceof DOMException)) break;
		try { current = (current as Error & { cause?: unknown }).cause; } catch { break; }
		if (!(current instanceof Error || current instanceof DOMException) || seen.has(current)) break;
		seen.add(current);
		causes.push({ type: safeSentryExceptionType(current.name), frames: safeRendererFrames(current) });
	}
	const frameLoss = frames.length ? undefined : !isError ? "no_error_object" : !error.stack ? "no_stack" : "no_app_frames";
	forwardCapture({
		kind: triage.report ? "exception" : "breadcrumb",
		message: triage.report && typeof message === "string" && message.length <= 4096 ? message : "",
		level: triage.level,
		tags: { ...tagsFor(meta, triage), ...(frameLoss ? { frame_loss: frameLoss } : {}), ...(errorCode ? { error_code: errorCode } : {}), ...(meta.code === "WINDOW_ERROR" || meta.code === "UNHANDLED_REJECTION" ? { error_class: rendererErrorClass(message, isError) } : {}) },
		...(triage.report ? { exception: { type: safeSentryExceptionType(type), frames, ...(causes.length ? { causes } : {}) } } : {}),
	});
}
export function captureApiErrorToSentry(operation: string, category: string, status?: number, code?: string, requestId?: string, message?: string): void {
	const meta: CaptureMeta = { operation, category, httpStatus: status, code, requestId, domain: domainOf(operation) };
	const triage = classifyError(meta);
	// The operation is a normalized route template ("GET /api/v1/sessions/:id"),
	// never a raw URL. Main's operation tag only takes short identifiers, so the
	// route travels as its own tag; without it every failing endpoint is one
	// anonymous "Renderer API error (http_5xx)" issue.
	forwardCapture({ kind: triage.report ? "message" : "breadcrumb", message: typeof message === "string" && message.length <= 4096 ? message : "", level: triage.level, tags: { ...tagsFor(meta, triage), ...(operation && operation.length <= 120 ? { route: operation } : {}) }, ...(triage.report ? { exception: callerException() } : {}) });
}

/**
 * An onboarding install or sign-in that broke, as its own Sentry issue titled
 * and grouped by action and reason, tagged with what it was for (`target`) and,
 * for a failed install, the daemon's closed-list cause (`cause`); main checks
 * both against its lists. Setup states (a login not finished, no installer for
 * this platform) are not sent. Electron main's consent gate and daily caps
 * decide whether it leaves the machine.
 */
export function captureOnboardingFailureToSentry(action: OnboardingAction, reason: OnboardingFailureReason, target?: string, cause?: OnboardingFailureCause, installMethod?: OnboardingInstallMethod): void {
	if (!ONBOARDING_SENTRY_REASONS.has(reason)) return;
	const meta: CaptureMeta = { category: "onboarding", code: onboardingFailureCode(action, reason) };
	const triage = classifyError(meta);
	const tags = { ...tagsFor(meta, triage), flow: "onboarding", ...(target ? { target } : {}), ...(reason === "install_failed" && cause ? { cause } : {}), ...(installMethod ? { install_method: installMethod } : {}) };
	forwardCapture({ kind: "message", message: "Onboarding action failed", level: triage.level, tags, exception: callerException() });
}
