import { useTranslation } from "react-i18next";
import { Loader2 } from "@/components/app-icons";
import { useCloudSuggestion, useMarkShown, useSuggestionActions } from "../../lib/cloud-suggestions/hooks";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
import { Button } from "../ui/button";
import { MoveStaysHere } from "../MoveStaysHere";
import { useSuggestionCopy, useSuggestionReview, useSuggestionStaysHere, useSuggestionTargets } from "./useSuggestionCopy";

/**
 * Inside one local session, under its top bar: a long task on a low battery
 * (long_task_low_battery), in Chat and in the terminal. An orchestrator in
 * the terminal has no chat to draw its plan card in, so its worker plan
 * (plan_workers_strain, agent_requested) shows here instead, with the card's
 * words and its two main buttons (a banner over the terminal keeps to Run on
 * this Mac and Run in cloud); telemetry tells the two apart by surface.
 */
export function CloudSuggestionSessionBanner({ sessionId, terminal = false }: { sessionId: string; terminal?: boolean }) {
	const own = useCloudSuggestion("session_banner", sessionId);
	const plan = useCloudSuggestion("orchestrator_chat", sessionId);
	const suggestion = own ?? (terminal ? plan : null);
	if (!suggestion) return null;
	return <SessionBanner suggestion={suggestion} />;
}

function SessionBanner({ suggestion }: { suggestion: CloudSuggestion }) {
	const { t } = useTranslation();
	useMarkShown(suggestion, "session_banner");
	const copy = useSuggestionCopy(suggestion);
	const targets = useSuggestionTargets(suggestion);
	const review = useSuggestionReview(suggestion);
	const staysHere = useSuggestionStaysHere(suggestion);
	const { accept, dismiss, signingIn } = useSuggestionActions(suggestion, "session_banner");
	const plan = suggestion.surface === "orchestrator_chat";
	return (
		// Docked under the top bar like the approval dock: same surface, edge and entry.
		<div className="relative z-chrome shrink-0 px-3 pt-2">
			<section
				aria-label={t("cloudSuggest.region")}
				data-testid="cloud-suggestion-session"
				data-cloud-suggestion={suggestion.ruleId}
				className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface py-2.5 pr-2.5 pl-4"
			>
				{plan ? (
					<div className="min-w-0 flex-[1_1_16rem]">
						<p className="text-sm font-medium leading-snug text-foreground">{copy.title}</p>
						<p className="mt-0.5 text-xs leading-snug text-muted-foreground">{copy.reason}</p>
						{targets ? (
							<p className="mt-0.5 text-xs leading-snug text-foreground" data-testid="cloud-suggestion-targets">
								{targets}
							</p>
						) : null}
						{review ? (
							<p className="mt-0.5 text-xs leading-snug text-foreground" data-testid="cloud-suggestion-review">
								{review}
							</p>
						) : null}
						<p className="mt-0.5 text-xs leading-snug text-muted-foreground">{t("cloudSuggest.staysHere")}</p>
						{copy.price ? (
							<p className="mt-0.5 text-xs tabular-nums text-muted-foreground" data-testid="cloud-suggestion-price">
								{copy.price}
							</p>
						) : null}
					</div>
				) : (
					<p className="min-w-0 flex-[1_1_16rem] text-sm leading-snug text-foreground">{copy.reason}</p>
				)}
				{/* Its own line, under the reason and the buttons. */}
				{!plan && staysHere ? (
					<div className="order-last basis-full">
						<MoveStaysHere compact titled fitness={staysHere} />
					</div>
				) : null}
				<div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
					{plan && signingIn ? (
						<span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
							<Loader2 className="size-icon-xs animate-spin" aria-hidden="true" />
							{t("cloudSuggest.signingIn")}
						</span>
					) : null}
					{/* A filled surface for Not now too: muted text at rest would read as plain text. */}
					<Button type="button" variant="secondary" size="sm" onClick={dismiss} data-testid="cloud-suggestion-dismiss">
						{copy.dismiss}
					</Button>
					<Button type="button" variant="primary" size="sm" onClick={accept} loading={signingIn} loadingLabel={plan ? undefined : t("cloudSuggest.signingInShort")} data-testid="cloud-suggestion-accept">
						{copy.accept}
					</Button>
				</div>
			</section>
		</div>
	);
}
