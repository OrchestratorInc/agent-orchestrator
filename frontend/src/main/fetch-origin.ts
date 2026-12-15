// fetch rejects with an error made inside undici or Chromium's network stack,
// so its stack names no app code and Sentry could show only where the failure
// was captured. withAppOrigin rethrows such an error from the AO code that
// made the request: same name and message, the original as its cause. An
// error whose stack already names app code is returned as it is.

// Frames that are not app code: Node and Electron internals, and frames with
// no source location.
const NOT_APP_FRAME = /\((?:node:|electron\/js2c\/|native\)|<anonymous>\))|^\s*at (?:node:|electron\/js2c\/|<anonymous>|native)/;

function namesAppCode(error: Error): boolean {
	return (error.stack ?? "").split("\n").some((line) => /^\s*at /.test(line) && !NOT_APP_FRAME.test(line));
}

export function withAppOrigin(error: unknown): unknown {
	if (!(error instanceof Error) || namesAppCode(error)) return error;
	const rethrown = error instanceof TypeError ? new TypeError(error.message, { cause: error }) : new Error(error.message, { cause: error });
	// Keep names such as AbortError and TimeoutError that callers match on.
	if (rethrown.name !== error.name) Object.defineProperty(rethrown, "name", { value: error.name, configurable: true, writable: true });
	return rethrown;
}
