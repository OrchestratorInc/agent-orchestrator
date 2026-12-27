import type { AoBridge } from "../preload";
import type { WebBridge } from "../shared/web-bridge";

declare global {
	interface Window {
		ao?: AoBridge;
		/** Set by src/web/main.ts in the hosted web app, before the renderer loads. */
		aoWeb?: WebBridge;
	}

	interface ImportMetaEnv {
		/** "1" in the hosted web app's build (vite.web.config.ts). */
		readonly VITE_AO_WEB?: string;
		readonly VITE_AO_POSTHOG_KEY?: string;
		readonly VITE_AO_POSTHOG_HOST?: string;
		readonly VITE_AO_GIT_BRANCH?: string;
		readonly VITE_AO_GIT_COMMIT?: string;
		readonly VITE_AO_GIT_WORKTREE?: string;
		readonly VITE_AO_GIT_DIRTY?: string;
		/** "on", "off" or "" (unset); see src/shared/teams-flag.ts. */
		readonly VITE_AO_TEAMS?: string;
	}
}

export {};
