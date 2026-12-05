import { cloudSuggestionsConfigFor } from "../config";
import { defineSignal } from "./environment";

/**
 * The thresholds: the server's offering.cloudSuggestions over the defaults.
 * Signed in without it (an older control plane, or the offering still
 * loading), suggestions are off.
 */
export const configSignal = defineSignal({
	id: "config",
	source: "cloud",
	freshnessMs: 0,
	read: (env) => cloudSuggestionsConfigFor(env.cloud.offering, env.cloud.signedIn),
});
