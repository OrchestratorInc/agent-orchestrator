import { useEffect, useState } from "react";
import type { ComposerBot } from "../chat/botMentions";
import type { CloudClient } from "./client";

/** The offering feature of a control plane that passes a message on to the Cloud orchestrators it mentions. */
export const ORCHESTRATOR_MENTIONS_FEATURE = "mentions.orchestrators";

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
			({ orchestrators = [] }) => setRead({ key, bots: orchestrators.map(({ projectId, name, look }) => ({ projectId, name, look })) }),
			// Without the list the chat offers no mentions; the message itself still sends.
			() => undefined,
		);
		return () => abort.abort();
	}, [client, key, orgId, sessionId]);
	return read && read.key === key && read.bots.length ? read.bots : undefined;
}
