import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { appI18n } from "../i18n";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionUiKey } from "../lib/hosts";

export type SessionObjective = components["schemas"]["SessionObjective"];
export type SessionObjectiveCriterion = components["schemas"]["SessionObjectiveCriterion"];
export type SessionObjectiveInput = components["schemas"]["SessionObjectiveInput"];
export type UpdateCriterionStateInput = components["schemas"]["UpdateCriterionStateInput"];

export function sessionObjectiveQueryKey(sessionId: string, hostId?: string) {
	return ["session-objective", sessionUiKey(sessionId, hostId)] as const;
}

export function useSessionObjective(sessionId: string, hostId?: string, enabled = true) {
	return useQuery({
		queryKey: sessionObjectiveQueryKey(sessionId, hostId),
		enabled: enabled && Boolean(sessionId),
		staleTime: 15_000,
		queryFn: async (): Promise<SessionObjective | null> => {
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/objective", {
				params: { path: { sessionId } },
			});
			if (response.status === 501 || response.status === 404) return null;
			if (error || !data) throw apiErrorException(error, appI18n.t("objective.loadFailed"));
			return data.objective ?? null;
		},
	});
}

export function useUpsertSessionObjective(sessionId: string, hostId?: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (body: SessionObjectiveInput): Promise<SessionObjective | null> => {
			const { data, error } = await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/objective", {
				params: { path: { sessionId } },
				body,
			});
			if (error || !data) throw apiErrorException(error, appI18n.t("objective.saveFailed"));
			return data.objective ?? null;
		},
		onSuccess: (objective) => {
			queryClient.setQueryData(sessionObjectiveQueryKey(sessionId, hostId), objective);
		},
	});
}

export function useUpdateObjectiveCriterion(sessionId: string, hostId?: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ criterionId, body }: { criterionId: string; body: UpdateCriterionStateInput }): Promise<SessionObjective | null> => {
			const { data, error } = await clientForSessionHost(hostId).PATCH("/api/v1/sessions/{sessionId}/objective/criteria/{criterionId}", {
				params: { path: { sessionId, criterionId } },
				body,
			});
			if (error || !data) throw apiErrorException(error, appI18n.t("objective.updateCriterionFailed"));
			return data.objective ?? null;
		},
		onSuccess: (objective) => {
			queryClient.setQueryData(sessionObjectiveQueryKey(sessionId, hostId), objective);
		},
	});
}
