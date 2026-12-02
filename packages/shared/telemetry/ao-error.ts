import type { ErrorId } from "./error-id";

export interface AoErrorOptions extends ErrorOptions {
	/** The error ID of the place this error is created at. */
	errorId?: ErrorId;
}

// The property exists only on an error that was given an ID, so an error
// without one has the same shape as before.
export interface AoError {
	readonly errorId?: ErrorId;
}

// Application errors carry a stable code independent of their display text.
export class AoError extends Error {
	constructor(readonly code: string, message: string, options?: AoErrorOptions) {
		super(message, options);
		if (options?.errorId) (this as { errorId?: ErrorId }).errorId = options.errorId;
	}
}

export function safeSentryCode(value: unknown): string | undefined {
	return typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(value) ? value : undefined;
}

export function sentryErrorCode(error: unknown): string | undefined {
	// Bound traversal for cyclic causes and non-Error rejection objects.
	let fallback: string | undefined;
	for (let depth = 0; depth < 16 && error !== null && typeof error === "object"; depth++) {
		try {
			const candidate = error as { code?: unknown; cause?: unknown; telemetryCode?: unknown };
			const safe = safeSentryCode(candidate.code);
			if (safe) return safe;
			fallback ??= safeSentryCode(candidate.telemetryCode);
			error = candidate.cause;
		} catch {
			break;
		}
	}
	return fallback;
}

export function isExpectedSentryError(error: unknown): boolean {
	for (let depth = 0; depth < 16 && error !== null && typeof error === "object"; depth++) {
		try {
			const candidate = error as { expected?: unknown; cause?: unknown };
			if (candidate.expected === true) return true;
			error = candidate.cause;
		} catch {
			break;
		}
	}
	return false;
}
