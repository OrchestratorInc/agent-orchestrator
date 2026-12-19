import { useTranslation } from "react-i18next";
import { useCloudSuggestion, useMarkShown, useSuggestionActions } from "../../lib/cloud-suggestions/hooks";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
import { Button } from "../ui/button";
import { useSuggestionCopy, useSuggestionReview, useSuggestionTargets } from "./useSuggestionCopy";

/**
 * Over the sidebar's footer, when many agents run on this Mac
 * (parallel_sessions): a filled strip like the update row, offering to move
 * some of them. Not now quiets suggestions for snoozeDays.
 */
export function CloudSuggestionSidebarBanner({ tabIndex }: { tabIndex?: number }) {
	const suggestion = useCloudSuggestion("session_list");
	if (!suggestion) return null;
	return <SidebarBanner suggestion={suggestion} tabIndex={tabIndex} />;
}

function SidebarBanner({ suggestion, tabIndex }: { suggestion: CloudSuggestion; tabIndex?: number }) {
	const { t } = useTranslation();
	useMarkShown(suggestion, "session_list");
	const copy = useSuggestionCopy(suggestion);
	const targets = useSuggestionTargets(suggestion);
	const review = useSuggestionReview(suggestion);
	const { accept, dismiss, snooze, signingIn } = useSuggestionActions(suggestion, "session_list");
	return (
		<section
			aria-label={t("cloudSuggest.region")}
			data-testid="cloud-suggestion-sidebar"
			data-cloud-suggestion={suggestion.ruleId}
			// A filled strip with no outline or shadow, like the update row below it.
			className="flex w-full flex-col gap-1.5 rounded-lg bg-[var(--color-bg-secondary)] py-2 pr-2 pl-3"
		>
			<p className="text-control font-medium tracking-tight text-foreground">{copy.title}</p>
			<p className="text-xs leading-snug text-muted-foreground">{copy.reason}</p>
			{targets ? (
				<p className="text-xs leading-snug text-foreground" data-testid="cloud-suggestion-targets">
					{targets}
				</p>
			) : null}
			{review ? (
				<p className="text-xs leading-snug text-foreground" data-testid="cloud-suggestion-review">
					{review}
				</p>
			) : null}
			<div className="flex items-center justify-end gap-1">
				{/* A filled surface, as the chat card's dismiss: muted text at rest would read as plain text. */}
				<Button type="button" variant="secondary" size="xs" tabIndex={tabIndex} onClick={copy.snooze ? snooze : dismiss} data-testid="cloud-suggestion-snooze">
					{t("cloudSuggest.notNow")}
				</Button>
				<Button type="button" variant="primary" size="xs" tabIndex={tabIndex} onClick={accept} loading={signingIn} loadingLabel={t("cloudSuggest.signingInShort")} data-testid="cloud-suggestion-accept">
					{copy.accept}
				</Button>
			</div>
		</section>
	);
}
