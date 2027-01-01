import { useRouter } from "expo-router";
import { useMemo } from "react";
import type { OrchestratorBackend } from "../orchestrator/backend";
import { useFollowUps, type ChatFollowUps } from "../orchestrator/useFollowUps";
import type { ConversationTurn } from "./types";

/** An orchestrator chat's reminders and watches: read as it comes into view and as each turn ends, when one may have been set up or gone off. */
export function useChatFollowUps({ backend, projectId, hostId, turns, active, readOnly }: {
	/** Absent for a chat that is no orchestrator's. */
	backend: OrchestratorBackend | undefined;
	projectId: string | undefined;
	hostId: string | undefined;
	turns: readonly ConversationTurn[] | undefined;
	/** Whether the chat can be seen. */
	active: boolean;
	readOnly?: boolean;
}): ChatFollowUps {
	const router = useRouter();
	const ended = turns?.findLast((turn) => turn.state !== "running" && turn.state !== "queued")?.id;
	const followUps = useFollowUps({ backend, projectId, active: active && turns !== undefined, revision: ended, readOnly });
	return useMemo(() => ({
		...followUps,
		...(projectId ? { onManage: () => router.push({ pathname: "/orchestrator/[projectId]", params: { projectId, ...(hostId ? { hostId } : {}) } }) } : {}),
	}), [followUps, hostId, projectId, router]);
}
