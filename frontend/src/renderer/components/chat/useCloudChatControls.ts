import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import type { CloudCpClientEvent } from "../../lib/cloud-cp";
import type { CloudCpChatBranches } from "../../lib/cloud-cp/types";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { CHAT_COMPACT_FEATURE, MESSAGE_RERUN_FEATURE, TURN_RETRY_FEATURE } from "../../lib/cloud-offering";
import { trackCloudTurn } from "../../lib/cloud-sent-messages";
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

/** A chat no edit has branched: every turn is shown. */
const UNBRANCHED: CloudChatBranchView = { hiddenTurnIds: new Set(), branchPoints: [], activeBranchId: "main" };
const BRANCHES_RETRY_MS = 5_000;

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
	// The branches are read again whenever another one is shown, and stay unknown until that read answers:
	// the previous answer would show the turns the new branch replaced.
	const lastActivation = useMemo(
		() => events?.findLast((event) => event.type === "chat.branch_activated")?.sequence ?? 0,
		[events],
	);
	const branchesQuery = useQuery<CloudCpChatBranches>({
		queryKey: ["cloud-chat-branches", orgId ?? "", sessionId, lastActivation],
		enabled: rerunOffered && lastActivation > 0,
		staleTime: Number.POSITIVE_INFINITY,
		refetchInterval: (query) => (query.state.status === "error" ? BRANCHES_RETRY_MS : false),
		queryFn: ({ signal }) => client.getChatBranches(orgId as string, sessionId, { signal }),
	});
	const branches = useMemo<CloudChatBranchView | undefined>(() => {
		const data = branchesQuery.data;
		if (!data) return rerunOffered && lastActivation === 0 ? UNBRANCHED : undefined;
		return { hiddenTurnIds: new Set(data.hiddenTurnIds), branchPoints: data.branchPoints, activeBranchId: data.activeBranchId };
	}, [branchesQuery.data, lastActivation, rerunOffered]);
	// An edit branched the chat, but which turns its shown branch holds is not known yet (or could not be read):
	// the conversation waits for it rather than showing every branch's turns together.
	const branchesUnknown = rerunOffered && branches === undefined;
	const queryClient = useQueryClient();
	const retry = useMutation({
		mutationFn: (turnId: string) => trackCloudTurn(queryClient, orgId as string, sessionId,
			client.retryTurn(orgId as string, sessionId, turnId, { composerEpoch: composerEpoch() })),
		onSettled: refresh,
	});
	const rerun = useMutation({
		mutationFn: ({ turnId, text, clientMessageId }: { turnId: string; text: string; clientMessageId?: string }) =>
			trackCloudTurn(queryClient, orgId as string, sessionId,
				client.rerunEditedMessage(orgId as string, sessionId, turnId, { text, composerEpoch: composerEpoch() },
					clientMessageId ? { idempotencyKey: clientMessageId } : undefined)),
		onSettled: refresh,
	});
	const activate = useMutation({
		mutationFn: (branchId: string) => client.activateChatBranch(orgId as string, sessionId, branchId),
		onSettled: refresh,
	});
	// Its variable is the chat's latest event when asked, so a refusal can be told apart from a later chat.
	const compact = useMutation({
		mutationFn: (_askedAt: number) => client.compactChat(orgId as string, sessionId),
		onSettled: refresh,
	});
	const retryControl: ChatRetryControl | undefined = retryOffered && !branchesUnknown ? {
		retry: (turnId) => retry.mutateAsync(turnId),
		pending: retry.isPending,
		error: errorText(retry.error),
		turnId: retry.variables,
	} : undefined;
	// A refusal (a turn running, nothing yet to compact) holds until the chat moves on.
	const latestSequence = events?.at(-1)?.sequence ?? 0;
	const compactCode = compact.error instanceof CloudCpError && compact.variables === latestSequence ? compact.error.code : undefined;
	const editable = rerunOffered && !disabled && !branchesUnknown;
	return {
		branches,
		branchesUnknown,
		branchesFailed: branchesUnknown && branchesQuery.isError,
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
		onCompact: compactOffered ? () => compact.mutateAsync(latestSequence) : undefined,
		compacting: compact.isPending,
		compactUnavailable: compactCode === "SESSION_BUSY"
			? "Stop the current turn before compacting"
			: compactCode === "NOTHING_TO_COMPACT" ? "There is nothing to compact yet" : undefined,
	};
}
