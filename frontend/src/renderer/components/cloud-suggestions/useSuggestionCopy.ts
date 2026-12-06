import { useTranslation } from "react-i18next";
import { suggestionCopy, type SuggestionCopy } from "../../lib/cloud-suggestions/copy";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "../../lib/cloud-suggestions/config";
import { isMacPlatform } from "../../lib/platform";

/** The words of a suggestion in the user's language, with the current plan's price line. */
export function useSuggestionCopy(suggestion: CloudSuggestion): SuggestionCopy {
	const { t } = useTranslation();
	const entitlement = useCloudSuggestionsStore((state) => state.signals.entitlement);
	const snoozeDays = useCloudSuggestionsStore((state) => state.signals.config?.snoozeDays ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG.snoozeDays);
	return suggestionCopy(suggestion, { entitlement, snoozeDays, t, mac: isMacPlatform() });
}
