import { cloudSuggestionsFromOffering, parseCloudSuggestionsConfig } from "../config";
import { defineSignal } from "./environment";

/** The thresholds: the server's offering.cloudSuggestions over the defaults. */
export const configSignal = defineSignal({
	id: "config",
	source: "cloud",
	freshnessMs: 0,
	read: (env) => parseCloudSuggestionsConfig(cloudSuggestionsFromOffering(env.cloud.offering)),
});
