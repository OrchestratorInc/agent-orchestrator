import path from "node:path";

export const APP_DISPLAY_NAME = "Orchestrator.inc";
export const DEV_APP_DISPLAY_NAME = "Orchestrator Dev";

// AO_DEV_APP_NAME is set by Forge's preStart hook (scripts/dev-app.mjs) and carries the worktree suffix.
export function appDisplayName(packaged: boolean, env: NodeJS.ProcessEnv): string {
	if (packaged) return APP_DISPLAY_NAME;
	return env.AO_DEV_APP_NAME?.trim() || DEV_APP_DISPLAY_NAME;
}

export function appIconPath(options: {
	packaged: boolean;
	platform: NodeJS.Platform;
	mainDir: string;
	resourcesPath: string;
	exists(file: string): boolean;
}): string | undefined {
	if (!options.packaged) return path.join(options.mainDir, "../../assets/icon-dev.png");
	const candidate = path.join(options.resourcesPath, options.platform === "win32" ? "icon.ico" : "icon.png");
	if (options.exists(candidate)) return candidate;
	const fallback = path.join(options.resourcesPath, "icon.png");
	return options.exists(fallback) ? fallback : undefined;
}
