import { useTranslation } from "react-i18next";
import { Cloud } from "@/components/app-icons";
import { useCloudSuggestion, useMarkShown, useSuggestionActions } from "../../lib/cloud-suggestions/hooks";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
import { Button } from "../ui/button";
import { SettingsRow } from "../settings/SettingsRow";
import { useSuggestionCopy, useSuggestionReview, useSuggestionTargets } from "./useSuggestionCopy";

/**
 * Under the lid-closed keep-awake setting while it is on (lid_closed): the
 * alternative of moving the running agents to Orchestrator Cloud.
 */
export function CloudSuggestionLidRow() {
	const suggestion = useCloudSuggestion("lid_setting");
	if (!suggestion) return null;
	return <LidRow suggestion={suggestion} />;
}

function LidRow({ suggestion }: { suggestion: CloudSuggestion }) {
	const { t } = useTranslation();
	useMarkShown(suggestion, "lid_setting");
	const copy = useSuggestionCopy(suggestion);
	const targets = useSuggestionTargets(suggestion);
	const review = useSuggestionReview(suggestion);
	const { accept, signingIn } = useSuggestionActions(suggestion, "lid_setting");
	return (
		// An icon like its neighbours, so its label lines up with Keep this Mac awake above it.
		<SettingsRow icon={Cloud} label={copy.title} description={[copy.reason, targets, review].filter(Boolean).join(" ")} data-testid="cloud-suggestion-lid">
			<Button type="button" variant="secondary" size="sm" onClick={accept} loading={signingIn} loadingLabel={t("cloudSuggest.signingInShort")} data-testid="cloud-suggestion-accept">
				{copy.accept}
			</Button>
		</SettingsRow>
	);
}
