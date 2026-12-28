// Typed failures for the cloud control-plane client. Callers can branch on
// `instanceof CloudCpAuthError` for sign-in-required handling and read
// `status`/`code`/`requestId` (from the control plane's error envelope) off
// any `CloudCpError` for everything else.

import { markApiError } from "../reported-errors";

export interface CloudCpErrorOptions {
	/** HTTP status of the failed response; 0 when the request never produced one (network failure). */
	status: number;
	/** Machine-readable code from the control plane's error envelope (e.g. "validation_error"). */
	code?: string;
	/** Correlation id from the control plane's error envelope. */
	requestId?: string;
	/** How long the control plane asked the caller to wait (its Retry-After), in milliseconds. */
	retryAfterMs?: number;
	/** The error envelope's details, such as a validation error's field and reason or MOVE_EXPORT_TIMED_OUT's branchMayBePushed. */
	details?: Record<string, unknown>;
	cause?: unknown;
}

export class CloudCpError extends Error {
	readonly telemetryCode: string = "CLOUD_CP_ERROR";
	readonly status: number;
	readonly code?: string;
	readonly requestId?: string;
	readonly retryAfterMs?: number;
	readonly details?: Record<string, unknown>;

	constructor(message: string, options: CloudCpErrorOptions) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "CloudCpError";
		// Control-plane failures have their own monitoring. A client bug thrown
		// outside this typed API boundary still reaches the renderer reporter.
		markApiError(this);
		this.status = options.status;
		this.code = options.code;
		this.requestId = options.requestId;
		this.retryAfterMs = options.retryAfterMs;
		this.details = options.details;
	}
}

/**
 * The control plane rejected the bearer token (HTTP 401), or no token was
 * available to attach. The renderer should treat this as "sign in again",
 * never as a retryable request failure.
 */
export class CloudCpAuthError extends CloudCpError {
	override readonly telemetryCode: string = "CLOUD_CP_AUTH_ERROR";
	constructor(message: string, options: CloudCpErrorOptions) {
		super(message, options);
		this.name = "CloudCpAuthError";
	}
}

/** The message an error carries when the control plane's answer said nothing itself. */
export function statusOnlyCloudCpMessage(status: number): string {
	return `Cloud control plane request failed with status ${status}.`;
}

/** Too many requests of this kind at once (429): the same one works in a moment. */
export function isCloudCpBusy(error: unknown): boolean {
	return error instanceof CloudCpError && error.code === "rate_limited";
}

/** A gateway in front of the org's Coder, such as Cloudflare Access, wants request headers that its connection lacks or has wrong. */
export function isCoderGatewayRefusal(error: unknown): boolean {
	return error instanceof CloudCpError && error.code === "coder_gateway_refused";
}
