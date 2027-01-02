import { IS_DEV } from "./is-dev";

/** AO_DEV_SKIP_INTRO=1 on a dev build: no onboarding, tips or offers, and nothing recorded as seen. */
export const skipIntroScreens: boolean = IS_DEV && import.meta.env.VITE_AO_SKIP_INTRO === "1";
