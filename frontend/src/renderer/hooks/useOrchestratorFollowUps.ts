import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { components } from "../../api/schema";
import { cloudPoll } from "../lib/cloud-poll";
import type { CloudCpProjectFollowUpList } from "../lib/cloud-cp/types";
import { apiErrorCode } from "../lib/api-client";
import { ORCHESTRATOR_FOLLOW_UPS_FEATURE } from "../lib/cloud-offering";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import type { OrchestratorTarget } from "./useProjectBot";

/** A reminder or watch an orchestrator set up, the same from its daemon and from Orchestrator Cloud. */
export type OrchestratorFollowUp = {
	id: string;
	kind: "timer" | "event_watch";
	target: "worker" | "user" | "pr";
	workerSessionId?: string;
	/** The event a watch waits for: a worker report state, a user event or a PR event. */
	event?: string;
	/** A PR watch's pull request, as owner/repo#12. */
	pr?: string;
	instruction: string;
	status: "open" | "fired" | "canceled" | "timed_out" | "satisfied";
	dueAt?: string;
	createdAt: string;
	closedAt?: string;
	createdTurnId?: string;
	firedTurnId?: string;
};

/** How often the list is read again, so one the orchestrator just set up shows. A settled turn also reads it. */
export const ORCHESTRATOR_FOLLOW_UPS_REFRESH_MS = 30_000;

export const orchestratorFollowUpsQueryKey = (projectId: string, target: OrchestratorTarget, scope = "") =>
	["orchestrator-follow-ups", target.cloudOrgId ? `cloud:${target.cloudOrgId}` : target.hostId ?? "local", scope, projectId] as const;

type DaemonFollowUp = components["schemas"]["FollowUpResponse"];
type CloudFollowUp = CloudCpProjectFollowUpList["followUps"][number];

function fromDaemon(f: DaemonFollowUp): OrchestratorFollowUp {
	return {
		id: f.id,
		kind: f.kind === "event_watch" ? "event_watch" : "timer",
		target: f.targetKind,
		...(f.targetSessionId ? { workerSessionId: f.targetSessionId } : {}),
		...(f.event || f.state ? { event: f.event || f.state } : {}),
		...(f.targetKind === "pr" && f.relatedRef ? { pr: f.relatedRef } : {}),
		instruction: f.instruction,
		status: f.status,
		...(f.dueAt ? { dueAt: f.dueAt } : {}),
		createdAt: f.createdAt,
		...(f.closedAt ? { closedAt: f.closedAt } : {}),
		...(f.createdTurnId ? { createdTurnId: f.createdTurnId } : {}),
		...(f.firedTurnId ? { firedTurnId: f.firedTurnId } : {}),
	};
}

function fromCloud(f: CloudFollowUp): OrchestratorFollowUp {
	return {
		id: f.id,
		kind: f.kind,
		target: f.target,
		...(f.workerSessionId ? { workerSessionId: f.workerSessionId } : {}),
		...(f.match ? { event: f.match } : {}),
		...(f.pr ? { pr: f.pr } : {}),
		instruction: f.instruction,
		status: f.status,
		...(f.dueAt ? { dueAt: f.dueAt } : {}),
		createdAt: f.createdAt,
		...(f.closedAt ? { closedAt: f.closedAt } : {}),
		...(f.createdTurnId ? { createdTurnId: f.createdTurnId } : {}),
		...(f.firedTurnId ? { firedTurnId: f.firedTurnId } : {}),
	};
}

const noRefetch = () => undefined;

export type OrchestratorFollowUps = {
	/** Open ones, and those that fired into the chat lately. */
	data?: OrchestratorFollowUp[];
	/** False for a control plane that does not offer them. */
	available: boolean;
	failed: boolean;
	refetch: () => unknown;
	/** Removes an open one; absent where they can't be changed from here. */
	cancel?: (id: string) => void;
	/** The ones whose removal is being saved. */
	canceling: readonly string[];
	/** Why a removal failed, by the id it was for. */
	cancelErrors: ReadonlyMap<string, unknown>;
};

/**
 * A project orchestrator's reminders and watches, from its daemon (target.hostId,
 * or this machine's) or from Orchestrator Cloud (target.cloudOrgId) when its
 * control plane offers them. The daemon or control plane keeps them; this only
 * reads them and removes one the user no longer wants.
 */
export function useOrchestratorFollowUps(projectId: string, target: OrchestratorTarget, { enabled = true, readOnly = false }: { enabled?: boolean; readOnly?: boolean } = {}): OrchestratorFollowUps {
	const queryClient = useQueryClient();
	const cloudOrgId = target.cloudOrgId;
	const { client: cloudClient, userId } = useCloudCp(Boolean(cloudOrgId));
	const offering = useCloudOffering(Boolean(cloudOrgId) && enabled, cloudOrgId);
	const offered = !cloudOrgId || offering.features.includes(ORCHESTRATOR_FOLLOW_UPS_FEATURE);
	// Kept per account in Cloud: the next person to sign in here may not be allowed to read them.
	const active = enabled && offered && !readOnly && projectId !== "";
	const key = orchestratorFollowUpsQueryKey(projectId, target, cloudOrgId ? userId ?? "" : "");
	const query = useQuery({
		queryKey: key,
		queryFn: async ({ signal }): Promise<OrchestratorFollowUp[]> => {
			if (cloudOrgId) return (await cloudClient.listProjectFollowUps(cloudOrgId, projectId, { signal })).followUps.map(fromCloud);
			const { data, error } = await clientForSessionHost(target.hostId).GET("/api/v1/projects/{id}/follow-ups", { params: { path: { id: projectId } }, signal });
			// A host on an older version has none to list.
			if (apiErrorCode(error) === "ROUTE_NOT_FOUND") return [];
			if (error) throw error;
			return (data.followUps ?? []).map(fromDaemon);
		},
		refetchInterval: (query) => cloudOrgId ? cloudPoll(query, ORCHESTRATOR_FOLLOW_UPS_REFRESH_MS) : ORCHESTRATOR_FOLLOW_UPS_REFRESH_MS,
		retry: false,
		enabled: active,
	});
	const [canceling, setCanceling] = useState<readonly string[]>([]);
	const [cancelErrors, setCancelErrors] = useState<ReadonlyMap<string, unknown>>(new Map());
	const { mutate } = useMutation({
		mutationFn: async (id: string) => {
			if (cloudOrgId) {
				await cloudClient.cancelProjectFollowUp(cloudOrgId, projectId, id);
				return;
			}
			const { error } = await clientForSessionHost(target.hostId).POST("/api/v1/projects/{id}/follow-ups/{followUpId}/cancel", { params: { path: { id: projectId, followUpId: id } } });
			if (error) throw error;
		},
		onMutate: (id) => {
			setCanceling((ids) => [...ids, id]);
			setCancelErrors((errors) => new Map([...errors].filter(([other]) => other !== id)));
		},
		onError: (error, id) => setCancelErrors((errors) => new Map(errors).set(id, error)),
		onSuccess: (_data, id) => queryClient.setQueryData<OrchestratorFollowUp[]>(key, (list) => list?.filter((f) => f.id !== id)),
		onSettled: (_data, _error, id) => {
			setCanceling((ids) => ids.filter((other) => other !== id));
			return queryClient.invalidateQueries({ queryKey: key });
		},
	});
	const { data, isError, refetch } = query;
	return useMemo(() => ({
		data: active ? data : undefined,
		available: offered,
		failed: isError,
		refetch: active ? refetch : noRefetch,
		...(active ? { cancel: (id: string) => mutate(id) } : {}),
		canceling,
		cancelErrors,
	}), [active, cancelErrors, canceling, data, isError, mutate, offered, refetch]);
}
