// An error ID is ten digits naming where a failure came from: 1 digit for the
// codebase, 3 for the area, 4 for the place and 2 for the cause. IDs are
// assigned in contracts/errors/ids.json and reach code only as the generated
// constants in ./error-ids, or parsed here from a value read from outside.
export type ErrorId = string & { readonly __errorId: true };

// The one place the pattern lives. It is not safeSentryCode's pattern, which
// requires a leading letter.
const ERROR_ID = /^[1-9][0-9]{9}$/;

/** Reads an ID in its plain ("1418000101") or grouped ("1-418-0001-01") form. */
export function parseErrorId(value: unknown): ErrorId | undefined {
	if (typeof value !== "string") return undefined;
	const plain = value.replace(/-/g, "");
	return ERROR_ID.test(plain) ? (plain as ErrorId) : undefined;
}

/** The grouped form shown to people: "1-418-0001-01". */
export function formatErrorId(id: ErrorId): string {
	return `${id.slice(0, 1)}-${id.slice(1, 4)}-${id.slice(4, 8)}-${id.slice(8)}`;
}

/**
 * The ID of an error: the deepest valid `errorId` on its `cause` chain, so the
 * first place that attached one wins over every layer above it. It reads the
 * property from Error objects and from plain objects, such as a daemon error
 * body kept as a cause.
 */
export function errorIdOf(error: unknown): ErrorId | undefined {
	let found: ErrorId | undefined;
	// Bound traversal for cyclic causes and non-Error rejection objects.
	for (let depth = 0; depth < 16 && error !== null && typeof error === "object"; depth++) {
		try {
			const candidate = error as { errorId?: unknown; cause?: unknown };
			found = parseErrorId(candidate.errorId) ?? found;
			error = candidate.cause;
		} catch {
			break;
		}
	}
	return found;
}
