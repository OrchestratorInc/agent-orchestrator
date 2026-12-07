import { detectCiEnvironment } from "../shared/install-environment";

/** Product analytics only. Error reporting retains its separate policy. */
export function desktopPostHogEnabled(
	env: Record<string, string | undefined>,
	isPackaged: boolean,
	projectKey: string,
	exists: (file: string) => boolean,
): boolean {
	if (!projectKey.trim() || env.AO_TELEMETRY_RENDERER?.trim().toLowerCase() === "off") return false;
	if (env.AO_TELEMETRY_REMOTE === "posthog") return true;
	const { isCi, isContainer } = detectCiEnvironment(env, exists);
	return isPackaged && !isCi && !isContainer;
}
