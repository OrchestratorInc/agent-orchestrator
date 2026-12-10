import { useMemo } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import type { CloudCpClientEvent } from "../../lib/cloud-cp";
import type { CloudCpChatBranches } from "../../lib/cloud-cp/types";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { CHAT_COMPACT_FEATURE, MESSAGE_RERUN_FEATURE, TURN_RETRY_FEATURE } from "../../lib/cloud-offering";
import type { ChatEditOutcome } from "../../types/conversation";
import type { ChatRetryControl } from "./ChatWorkspace";
import type { CloudChatBranchView } from "./CloudSessionChatSurface";

/** What a Cloud chat needs to offer Retry, Edit, branch switching and Compact as a local chat does. */
export interface CloudChatControlsInput {
	client: CloudCpClient;
	orgId?: string;
	sessionId: string;
	features: readonly string[];
	/** The viewer only watches, or the session ended: none of the controls is offered. */
	disabled: boolean;
	events?: readonly CloudCpClientEvent[];
	composerEpoch: () => number | undefined;
	/** Reads the chat's events again after a control changed them. */
	refresh: () => void;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : undefined);

/** Turns a refusal the control plane gave a reason for into the edit's own outcome. */
function editRefusal(error: unknown): ChatEditOutcome | undefined {
	if (error instanceof CloudCpError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
		return { status: "not-accepted", reason: error.message };
	}
	return undefined;
}

export function useCloudChatControls({ client, orgId, sessionId, features, disabled, events, composerEpoch, refresh }: CloudChatControlsInput) {
	const retryOffered = features.includes(TURN_RETRY_FEATURE) && !disabled && Boolean(orgId);
	const rerunOffered = features.includes(MESSAGE_RERUN_FEATURE) && Boolean(orgId);
	const compactOffered = features.includes(CHAT_COMPACT_FEATURE) && !disabled && Boolean(orgId);
	// The branches are read again whenever another one is shown.
	const lastActivation = useMemo(
		() => events?.findLast((event) => event.type === "chat.branch_activated")?.sequence ?? 0,
		[events],
	);
	const branchesQuery = useQuery<CloudCpChatBranches>({
		queryKey: ["cloud-chat-branches", orgId ?? "", sessionId, lastActivation],
		enabled: rerunOffered,
		staleTime: Number.POSITIVE_INFINITY,
		placeholderData: (previous) => previous,
		queryFn: ({ signal }) => client.getChatBranches(orgId as string, sessionId, { signal }),
	});
	const branches = useMemo<CloudChatBranchView | undefined>(() => {
		const data = branchesQuery.data;
		if (!data) return undefined;
		return { hiddenTurnIds: new Set(data.hiddenTurnIds), branchPoints: data.branchPoints, activeBranchId: data.activeBranchId };
	}, [branchesQuery.data]);
	const retry = useMutation({
		mutationFn: (turnId: string) => client.retryTurn(orgId as string, sessionId, turnId, { composerEpoch: composerEpoch() }),
		onSettled: refresh,
	});
	const rerun = useMutation({
		mutationFn: ({ turnId, text, clientMessageId }: { turnId: string; text: string; clientMessageId?: string }) =>
			client.rerunEditedMessage(orgId as string, sessionId, turnId, { text, composerEpoch: composerEpoch() },
				clientMessageId ? { idempotencyKey: clientMessageId } : undefined),
		onSettled: refresh,
	});
	const activate = useMutation({
		mutationFn: (branchId: string) => client.activateChatBranch(orgId as string, sessionId, branchId),
		onSettled: refresh,
	});
	const compact = useMutation({
		mutationFn: () => client.compactChat(orgId as string, sessionId),
		onSettled: refresh,
	});
	const retryControl: ChatRetryControl | undefined = retryOffered ? {
		retry: (turnId) => retry.mutateAsync(turnId),
		pending: retry.isPending,
		error: errorText(retry.error),
		turnId: retry.variables,
	} : undefined;
	const compactCode = compact.error instanceof CloudCpError ? compact.error.code : undefined;
	const editable = rerunOffered && !disabled;
	return {
		branches,
		editable,
		retryControl,
		onEditMessage: editable ? async (turnId: string, text: string, clientMessageId?: string): Promise<ChatEditOutcome> => {
			try {
				await rerun.mutateAsync({ turnId, text, clientMessageId });
				return { status: "accepted" };
			} catch (error) {
				const refusal = editRefusal(error);
				if (refusal) return refusal;
				throw error;
			}
		} : undefined,
		editMessagePending: rerun.isPending,
		editMessageError: errorText(rerun.error),
		onActivateBranch: editable ? (branchId: string) => activate.mutateAsync(branchId) : undefined,
		activateBranchPending: activate.isPending,
		activateBranchTarget: activate.variables,
		activateBranchError: errorText(activate.error),
		onCompact: compactOffered ? () => { compact.mutate(); } : undefined,
		compacting: compact.isPending,
		compactUnavailable: compactCode === "SESSION_BUSY"
			? "Stop the current turn before compacting"
			: compactCode === "NOTHING_TO_COMPACT" ? "There is nothing to compact yet" : undefined,
	};
}
