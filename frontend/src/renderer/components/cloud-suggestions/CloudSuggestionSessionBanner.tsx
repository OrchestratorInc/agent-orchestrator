import { useTranslation } from "react-i18next";
import { useCloudSuggestion, useMarkShown, useSuggestionActions } from "../../lib/cloud-suggestions/hooks";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
import { Button } from "../ui/button";
import { useSuggestionCopy } from "./useSuggestionCopy";

/**
 * Inside one local session, under its top bar, when it has run long on a low
 * battery (long_task_low_battery). Works in Chat and in the terminal.
 */
export function CloudSuggestionSessionBanner({ sessionId }: { sessionId: string }) {
	const suggestion = useCloudSuggestion("session_banner", sessionId);
	if (!suggestion) return null;
	return <SessionBanner suggestion={suggestion} />;
}

function SessionBanner({ suggestion }: { suggestion: CloudSuggestion }) {
	const { t } = useTranslation();
	useMarkShown(suggestion, "session_banner");
	const copy = useSuggestionCopy(suggestion);
	const { accept, dismiss, signingIn } = useSuggestionActions(suggestion, "session_banner");
	return (
		// Docked under the top bar like the approval dock: same surface, edge and entry.
		<div className="relative z-chrome shrink-0 px-3 pt-2">
			<section
				aria-label={t("cloudSuggest.region")}
				data-testid="cloud-suggestion-session"
				data-cloud-suggestion={suggestion.ruleId}
				className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface py-2.5 pr-2.5 pl-4"
			>
				<p className="min-w-0 flex-[1_1_16rem] text-sm leading-snug text-foreground/90">{copy.reason}</p>
				<div className="ml-auto flex items-center gap-1.5">
					<Button type="button" variant="quiet" size="sm" onClick={dismiss} data-testid="cloud-suggestion-dismiss">
						{copy.dismiss}
					</Button>
					<Button type="button" variant="primary" size="sm" onClick={accept} disabled={signingIn} data-testid="cloud-suggestion-accept">
						{signingIn ? t("cloudSuggest.signingInShort") : copy.accept}
					</Button>
				</div>
			</section>
		</div>
	);
}
