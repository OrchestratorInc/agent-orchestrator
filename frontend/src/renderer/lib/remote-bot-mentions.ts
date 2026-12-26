import { fitHostLabel } from "../../../../packages/shared/hosts/host-label";
import { apiClient } from "./api-client";
import { aoBridge } from "./bridge";
import { clientForHost } from "./host-clients";
import type { SenderHost } from "../types/conversation";

export type RemoteBotTarget = { hostId: string; sessionId: string; name: string; host: string };
export type RemoteRelay = { message: string; sender: string; senderHost?: SenderHost };

const MAX_SEND_BYTES = 4096;
const senderText = (value: string) => value.replace(/[\]#\n]/g, "").slice(0, 60);
const relayed = new Set<string>();

/**
 * The message the user's bots on other machines receive, as `ao send --host`
 * sends it: from this chat's bot, with how to answer it here. Undefined when
 * it is over the send limit of those machines.
 */
export async function remoteRelay(text: string, origin: { name: string; sessionId: string; projectId?: string }): Promise<RemoteRelay | undefined> {
	const [identity, computer] = await Promise.all([
		apiClient.GET("/api/v1/identity").catch(() => undefined),
		aoBridge.remotes.computerName().catch(() => ""),
	]);
	const sender = senderText(`${origin.name} on ${fitHostLabel(computer) || "another machine"}`);
	const hostId = identity?.data?.hostId;
	const reply = hostId ? `\n\n(To answer in that chat: ao send --host ${hostId} --session ${origin.sessionId} "<reply>")` : "";
	const message = `[via ${sender}] ${text}${reply}`;
	const senderHost = hostId ? { hostId, sessionId: origin.sessionId, ...(origin.projectId ? { projectId: origin.projectId } : {}) } : undefined;
	return new TextEncoder().encode(message).length > MAX_SEND_BYTES ? undefined : { message, sender, senderHost };
}

/** Sends a relay to each bot once per message. Resolves with the bots it did not reach. */
export async function relayToRemoteBots(targets: readonly RemoteBotTarget[], relay: RemoteRelay, clientMessageId?: string): Promise<RemoteBotTarget[]> {
	if (clientMessageId) {
		if (relayed.has(clientMessageId)) return [];
		relayed.add(clientMessageId);
	}
	const results = await Promise.all(targets.map(async (target) => {
		try {
			const sent = await clientForHost(target.hostId).POST("/api/v1/sessions/{sessionId}/send", {
				params: { path: { sessionId: target.sessionId } },
				body: { message: relay.message, senderName: relay.sender, senderHost: relay.senderHost, userAuthored: true },
			});
			return sent.response.ok ? undefined : target;
		} catch {
			return target;
		}
	}));
	return results.filter((target): target is RemoteBotTarget => target !== undefined);
}
