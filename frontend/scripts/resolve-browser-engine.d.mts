export type ResolvedBrowserEngineEntries = {
	root: string;
	cdp: string;
	repl: string;
	replWorker: string;
};

export type ResolvedBrowserEngine = {
	root: string;
	entries: ResolvedBrowserEngineEntries;
	nodeModulesDir: string | null;
};

export function resolveBrowserEngine(frontendRoot?: string): ResolvedBrowserEngine | null;

export function resolveBrowserEngineAliases(
	frontendRoot?: string,
): Record<string, string>;

export function resolveExternalBrowserEngineNodeModules(frontendRoot?: string): string | null;

export function buildExternalEngineNodePathBanner(
	nodeModulesDir: string | null | undefined,
): string | undefined;
