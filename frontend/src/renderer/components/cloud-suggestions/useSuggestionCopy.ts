import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { workspaceQueryOptions } from "../../hooks/useWorkspaceQuery";
import { suggestionCopy, targetsLine, type SuggestionCopy } from "../../lib/cloud-suggestions/copy";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import type { CloudSuggestion } from "../../lib/cloud-suggestions/types";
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

/**
 * "Moves: …", naming the local sessions a suggestion moves, so nobody moves a
 * session without seeing which. Empty for a suggestion about its own session.
 */
export function useSuggestionTargets(suggestion: CloudSuggestion): string {
	const { t } = useTranslation();
	const ids = suggestion.targetSessionIds;
	const own = ids.length === 1 && ids[0] === suggestion.subjectSessionId;
	const key = own ? "" : ids.join(",");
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
	return targetsLine(names ? names.split("\u0000") : [], t);
}
