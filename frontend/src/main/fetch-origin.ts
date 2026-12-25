const NOT_APP_FRAME = /\((?:node:|electron\/js2c\/|native\)|<anonymous>\))|^\s*at (?:node:|electron\/js2c\/|<anonymous>|native)/;

function namesAppCode(error: Error): boolean {
	return (error.stack ?? "").split("\n").some((line) => /^\s*at /.test(line) && !NOT_APP_FRAME.test(line));
}

// fetch errors are made inside undici or Chromium, so rethrow them from the AO call site.
export function withAppOrigin(error: unknown): unknown {
	if (!(error instanceof Error) || namesAppCode(error)) return error;
	const rethrown = error instanceof TypeError ? new TypeError(error.message, { cause: error }) : new Error(error.message, { cause: error });
	if (rethrown.name !== error.name) Object.defineProperty(rethrown, "name", { value: error.name, configurable: true, writable: true });
	return rethrown;
}
