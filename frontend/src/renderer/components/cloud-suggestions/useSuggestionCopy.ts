import { useTranslation } from "react-i18next";
import { suggestionCopy, type SuggestionCopy } from "../../lib/cloud-suggestions/copy";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import type { CloudSuggestion, FitnessFinding, FitnessVerdict } from "../../lib/cloud-suggestions/types";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "../../lib/cloud-suggestions/config";
import { isMacPlatform } from "../../lib/platform";

/** The words of a suggestion in the user's language, with the current plan's price line. */
export function useSuggestionCopy(suggestion: CloudSuggestion): SuggestionCopy {
	const { t } = useTranslation();
	const entitlement = useCloudSuggestionsStore((state) => state.signals.entitlement);
	const snoozeDays = useCloudSuggestionsStore((state) => state.signals.config?.snoozeDays ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG.snoozeDays);
	return suggestionCopy(suggestion, { entitlement, snoozeDays, t, mac: isMacPlatform() });
}

/** What the session a suggestion is about needs from this computer, when the suggestion leaves it for the person to decide. */
export function useSuggestionStaysHere(suggestion: CloudSuggestion): { verdict: FitnessVerdict; findings: readonly FitnessFinding[] } | undefined {
	const id = suggestion.subjectSessionId;
	const review = id !== undefined && (suggestion.reviewSessionIds ?? []).includes(id);
	const fitness = useCloudSuggestionsStore((state) => (review ? state.signals.sessions?.find((session) => session.id === id)?.fitness : undefined));
	return fitness?.findings?.length ? { verdict: fitness.verdict, findings: fitness.findings } : undefined;
}
