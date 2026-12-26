import { fitHostLabel } from "../../../../packages/shared/hosts/host-label";
import { apiClient } from "./api-client";
import { aoBridge } from "./bridge";
import { clientForHost } from "./host-clients";

export type RemoteBotTarget = { hostId: string; sessionId: string; name: string; host: string };

const senderText = (value: string) => value.replace(/[\]#\n]/g, "").slice(0, 60);
const relayed = new Set<string>();

/**
 * Sends a message the user wrote to their bots on other machines, as `ao send
 * --host` does: the message arrives there from this chat's bot, with how to
 * answer it here. Resolves with the bots it did not reach.
 */
export async function relayToRemoteBots(targets: readonly RemoteBotTarget[], text: string, origin: { name: string; sessionId: string; clientMessageId?: string }): Promise<RemoteBotTarget[]> {
	if (origin.clientMessageId) {
		if (relayed.has(origin.clientMessageId)) return [];
		relayed.add(origin.clientMessageId);
	}
	const [identity, computer] = await Promise.all([
		apiClient.GET("/api/v1/identity").catch(() => undefined),
		aoBridge.remotes.computerName().catch(() => ""),
	]);
	const sender = senderText(`${origin.name} on ${fitHostLabel(computer) || "another machine"}`);
	const hostId = identity?.data?.hostId;
	const reply = hostId ? `\n\n(To answer in that chat: ao send --host ${hostId} --session ${origin.sessionId} "<reply>")` : "";
	const message = `[via ${sender}] ${text}${reply}`;
	const results = await Promise.all(targets.map(async (target) => {
		try {
			const sent = await clientForHost(target.hostId).POST("/api/v1/sessions/{sessionId}/send", {
				params: { path: { sessionId: target.sessionId } },
				body: { message, senderName: sender, userAuthored: true },
			});
			return sent.response.ok ? undefined : target;
		} catch {
			return target;
		}
	}));
	return results.filter((target): target is RemoteBotTarget => target !== undefined);
}
