import { useEffect, useState } from "react";
import { PROJECT_MARK, type ComposerBot } from "../chat/botMentions";
import type { CloudClient } from "./client";
import type { CloudMentionOrchestrator } from "./types";

/** The offering feature of a control plane that passes a message on to the Cloud orchestrators it mentions. */
export const ORCHESTRATOR_MENTIONS_FEATURE = "mentions.orchestrators";

/**
 * The phone's composer holds a mention as its words alone, and Cloud lets a
 * private orchestrator and a shared one have the same name. Those carry the
 * start of their project's id, so the words always say which one was picked. So
 * does one whose own name ends like that, or it could pass for another.
 */
function withDistinctNames(orchestrators: readonly CloudMentionOrchestrator[]): ComposerBot[] {
	const uses = new Map<string, number>();
	for (const { name } of orchestrators) uses.set(name.toLowerCase(), (uses.get(name.toLowerCase()) ?? 0) + 1);
	return orchestrators.map(({ projectId, name, look }) => uses.get(name.toLowerCase())! > 1 || name.search(PROJECT_MARK) >= 0
		? { projectId, name: `${name} (${projectId.split("-", 1)[0]})`, look, sharedName: name }
		: { projectId, name, look });
}

/**
 * The organization's other Cloud orchestrators this person can write to, whom a
 * message in this Cloud chat can mention. Read when the chat opens; Cloud checks
 * access again on every send, so an older list can only be refused.
 */
export function useCloudComposerBots(client: Pick<CloudClient, "listMentionCandidates">, orgId: string | undefined, sessionId: string, enabled: boolean): readonly ComposerBot[] | undefined {
	const key = enabled && orgId ? `${orgId}/${sessionId}` : undefined;
	const [read, setRead] = useState<{ key: string; bots: readonly ComposerBot[] }>();
	useEffect(() => {
		if (!key || !orgId) return;
		const abort = new AbortController();
		client.listMentionCandidates(orgId, sessionId, abort.signal).then(
			({ orchestrators = [] }) => setRead({ key, bots: withDistinctNames(orchestrators) }),
			// Without the list the chat offers no mentions; the message itself still sends.
			() => undefined,
		);
		return () => abort.abort();
	}, [client, key, orgId, sessionId]);
	return read && read.key === key && read.bots.length ? read.bots : undefined;
}
