import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { suggestionCopy, targetsLine, type SuggestionCopy } from "../../lib/cloud-suggestions/copy";
import { preselectedTargets } from "../../lib/cloud-suggestions/gates";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import type { CloudSuggestion, FitnessFinding, FitnessVerdict } from "../../lib/cloud-suggestions/types";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "../../lib/cloud-suggestions/config";
import { isMacPlatform } from "../../lib/platform";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../../types/workspace";

/** The words of a suggestion in the user's language, with the current plan's price line. */
export function useSuggestionCopy(suggestion: CloudSuggestion): SuggestionCopy {
	const { t } = useTranslation();
	const entitlement = useCloudSuggestionsStore((state) => state.signals.entitlement);
	const snoozeDays = useCloudSuggestionsStore((state) => state.signals.config?.snoozeDays ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG.snoozeDays);
	return suggestionCopy(suggestion, { entitlement, snoozeDays, t, mac: isMacPlatform() });
}

/** The titles of these local sessions, in order; empty for none. */
function useSessionTitles(ids: readonly string[]): string[] {
	const key = ids.join(",");
	const names = useQuery({
		...workspaceQueryOptions,
		notifyOnChangeProps: ["data"],
		select: useCallback(
			(workspaces: WorkspaceSummary[]) => {
				if (!key) return "";
				const titles = new Map<string, string>();
				for (const workspace of workspaces) {
					if (workspace.kind === CLOUD_PROJECT_KIND || workspace.hostId) continue;
					for (const session of workspace.sessions) titles.set(session.id, session.title);
				}
				return key.split(",").map((id) => titles.get(id) ?? "").filter(Boolean).join("\u0000");
			},
			[key],
		),
	}).data;
	return names ? names.split("\u0000") : [];
}

/** The ids a line names, or none for a suggestion about its own session alone. */
function othersThan(suggestion: CloudSuggestion, ids: readonly string[]): readonly string[] {
	return ids.length === 1 && ids[0] === suggestion.subjectSessionId ? [] : ids;
}

/**
 * "Moves: …", naming the local sessions a suggestion moves (those it ticks by
 * default), so nobody moves a session without seeing which. Empty for a
 * suggestion about its own session.
 */
export function useSuggestionTargets(suggestion: CloudSuggestion): string {
	const { t } = useTranslation();
	return targetsLine(useSessionTitles(othersThan(suggestion, preselectedTargets(suggestion))), t);
}

/** "Check first: …", naming the sessions a suggestion leaves for the person to tick (warn). Empty for its own session. */
export function useSuggestionReview(suggestion: CloudSuggestion): string {
	const { t } = useTranslation();
	return targetsLine(useSessionTitles(othersThan(suggestion, suggestion.reviewSessionIds ?? [])), t, true);
}

/** What the session a suggestion is about needs from this computer, when the suggestion leaves it for the person to decide. */
export function useSuggestionStaysHere(suggestion: CloudSuggestion): { verdict: FitnessVerdict; findings: readonly FitnessFinding[] } | undefined {
	const id = suggestion.subjectSessionId;
	const review = id !== undefined && (suggestion.reviewSessionIds ?? []).includes(id);
	const fitness = useCloudSuggestionsStore((state) => (review ? state.signals.sessions?.find((session) => session.id === id)?.fitness : undefined));
	return fitness?.findings?.length ? { verdict: fitness.verdict, findings: fitness.findings } : undefined;
}
