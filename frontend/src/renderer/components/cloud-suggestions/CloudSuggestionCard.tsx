import { useTranslation } from "react-i18next";
import { Loader2 } from "@/components/app-icons";
import { useCloudSuggestion, useMarkShown, useSuggestionActions } from "../../lib/cloud-suggestions/hooks";
import { Button } from "../ui/button";
import { useSuggestionCopy, useSuggestionReview, useSuggestionTargets } from "./useSuggestionCopy";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";

/**
 * The orchestrator's offer to run its workers in Orchestrator Cloud, drawn in
 * its chat under the latest reply (plan_workers_strain and agent_requested).
 * Nothing renders when no suggestion is meant for this session.
 */
export function CloudSuggestionChatCard({ sessionId }: { sessionId: string }) {
	const suggestion = useCloudSuggestion("orchestrator_chat", sessionId);
	if (!suggestion) return null;
	return <SuggestionCard suggestion={suggestion} />;
}

function SuggestionCard({ suggestion }: { suggestion: CloudSuggestion }) {
	const { t } = useTranslation();
	useMarkShown(suggestion, "orchestrator_chat");
	const copy = useSuggestionCopy(suggestion);
	const targets = useSuggestionTargets(suggestion);
	const review = useSuggestionReview(suggestion);
	const { accept, dismiss, signingIn } = useSuggestionActions(suggestion, "orchestrator_chat");
	return (
		<section
			aria-label={t("cloudSuggest.region")}
			data-testid="cloud-suggestion-card"
			data-cloud-suggestion={suggestion.ruleId}
			className="cursor-chat-activity-panel rounded-lg border border-border px-3 py-2.5"
		>
			<p className="text-sm font-medium leading-[1.4] text-foreground">{copy.title}</p>
			<p className="mt-0.5 text-xs leading-snug text-muted-foreground">{copy.reason}</p>
			{targets ? (
				<p className="mt-1 text-xs leading-snug text-foreground" data-testid="cloud-suggestion-targets">
					{targets}
				</p>
			) : null}
			{review ? (
				<p className="mt-1 text-xs leading-snug text-foreground" data-testid="cloud-suggestion-review">
					{review}
				</p>
			) : null}
			<p className="mt-1 text-xs leading-snug text-muted-foreground" data-testid="cloud-suggestion-stays">
				{t("cloudSuggest.staysHere")}
			</p>
			{copy.price ? (
				<p className="mt-1 text-xs tabular-nums text-muted-foreground" data-testid="cloud-suggestion-price">
					{copy.price}
				</p>
			) : null}
			<div className="mt-2 flex flex-wrap items-center gap-1.5">
				{signingIn ? (
					<span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
						<Loader2 className="size-icon-xs animate-spin" aria-hidden="true" />
						{t("cloudSuggest.signingIn")}
					</span>
				) : null}
				<span className="flex-1" />
				<Button type="button" variant="secondary" size="sm" onClick={dismiss} data-testid="cloud-suggestion-dismiss">
					{copy.dismiss}
				</Button>
				<Button type="button" variant="primary" size="sm" onClick={accept} disabled={signingIn} data-testid="cloud-suggestion-accept">
					{copy.accept}
				</Button>
			</div>
		</section>
	);
}
