

/** The slice of the preload cloudCp bridge this adapter needs. */
function abortError(reason: unknown): unknown {
	return reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * The main-process fetch cannot be cancelled through the request channel, so
 * aborting only abandons the proxied call renderer-side — matching fetch's
 * observable contract (reject with the abort reason) without cancellation.
 */
export async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return await new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			reject(abortError(signal.reason));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}
