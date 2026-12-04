import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpClient } from "../lib/cloud-cp";
import { readChatSkills, rememberChatSkills } from "../lib/chat-settings-template";
import type { ChatSkill } from "../types/conversation";
import type { WorkspaceSession } from "../types/workspace";
import { useCloudCp } from "./useCloudCp";
import { useCloudWorkspaceReady } from "./useCloudWorkspaceReady";

const NO_SKILLS: ChatSkill[] = [];

/** How often a shown Cloud chat asks for its skills again: a skill written since shows up. */
export const CLOUD_SKILLS_POLL_INTERVAL_MS = 60_000;

/** What one read of a Cloud session's skills found. */
export type CloudChatSkillsAnswer =
	/** The worker's list. */
	| { kind: "listed"; skills: ChatSkill[] }
	/** No list could be read now (a paused session, an older worker): keep the one shown. */
	| { kind: "unavailable" }
	/** The control plane has no skill list (404/501): offer no "/" menu at all. */
	| { kind: "unsupported" };

export function cloudChatSkillsQueryKey(baseUrl: string, orgId: string, sessionId: string, harness: string) {
	return ["cloud-chat-skills", baseUrl, orgId, sessionId, harness] as const;
}

/** The remembered lists of Cloud skills are kept apart from each machine's, per organization. */
export function cloudSkillsHostId(orgId: string): string {
	return `cloud:${orgId}`;
}

/** Reads a Cloud session's skills once, folding the control plane's answers into what the menu needs. */
export async function readCloudChatSkills(client: CloudCpClient, orgId: string, sessionId: string, signal?: AbortSignal): Promise<CloudChatSkillsAnswer> {
	try {
		const answer = await client.listChatSkills(orgId, sessionId, { signal });
		if (answer.unavailable) return { kind: "unavailable" };
		return { kind: "listed", skills: Array.isArray(answer.skills) ? answer.skills as ChatSkill[] : [] };
	} catch (error) {
		if (error instanceof CloudCpError && (error.status === 404 || error.status === 501)) return { kind: "unsupported" };
		throw error;
	}
}

/**
 * The skills a Cloud chat's "/" menu offers, as a local chat's does
 * (useConversationSkills): read from the session's worker, which lists what
 * the agent reported and the skill folders it loads them from.
 *
 * Asked only while the session's worker answers (useCloudWorkspaceReady), so a
 * paused session is never asked; the control plane also answers a paused
 * session without waking it. Until a list arrives, and while none can be read,
 * the list this agent last reported in this project stands in. A control
 * plane without the list (an older one) answers 404: the menu then stays shut,
 * with no error.
 */
export function useCloudChatSkills(session: WorkspaceSession, enabled: boolean): { skills: ChatSkill[]; loading: boolean } {
	const { client, ready, baseUrl } = useCloudCp();
	const orgId = session.cloud?.orgId ?? "";
	const harness = session.provider ?? "";
	const projectId = session.workspaceId;
	const workspaceReady = useCloudWorkspaceReady(session);
	const remembered = useMemo(
		() => (orgId && harness ? readChatSkills(harness, cloudSkillsHostId(orgId), projectId) : NO_SKILLS),
		[harness, orgId, projectId],
	);
	const query = useQuery<CloudChatSkillsAnswer>({
		queryKey: cloudChatSkillsQueryKey(baseUrl, orgId, session.id, harness),
		enabled: enabled && ready && Boolean(orgId && harness) && workspaceReady && session.isTerminated !== true,
		staleTime: CLOUD_SKILLS_POLL_INTERVAL_MS,
		// A control plane without the list is not asked again.
		refetchInterval: (current) => current.state.data?.kind === "unsupported" ? false : CLOUD_SKILLS_POLL_INTERVAL_MS,
		retry: false,
		queryFn: ({ signal }) => readCloudChatSkills(client, orgId, session.id, signal),
		// An unavailable answer keeps the list already read.
		structuralSharing: (previous, next) =>
			(next as CloudChatSkillsAnswer).kind === "unavailable" && (previous as CloudChatSkillsAnswer | undefined)?.kind === "listed" ? previous : next,
	});
	const answer = query.data;
	const listed = answer?.kind === "listed" ? answer.skills : undefined;
	// An empty list is not remembered: an agent that has not reported yet lists
	// none, and would wipe the stand-in a later chat needs.
	useEffect(() => {
		if (orgId && harness && listed?.length) rememberChatSkills(harness, cloudSkillsHostId(orgId), listed, projectId);
	}, [harness, listed, orgId, projectId]);
	if (answer?.kind === "unsupported") return { skills: NO_SKILLS, loading: false };
	const skills = listed?.length ? listed : remembered;
	return {
		skills,
		loading: query.isFetching && answer === undefined && skills.length === 0,
	};
}
