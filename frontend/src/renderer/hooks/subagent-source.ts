import { createContext } from "react";
import type { SubagentSession } from "../components/chat/subagent-team";
import { useConversation, useConversationCommands, type ConversationQueryResult } from "./useConversation";
import { useSubagentSessions } from "./useSubagentSessions";

type ConversationCommands = ReturnType<typeof useConversationCommands>;

/** Where a chat's subagents are read, messaged and answered: this machine's daemon or a host's, unless a chat provides its own. */
export interface SubagentSource {
	useSessions(parentSessionId: string | undefined, hostId?: string): ReadonlyMap<string, SubagentSession>;
	useConversation(sessionId: string | undefined, hostId?: string): Omit<ConversationQueryResult, "isLoading">;
	useCommands(sessionId: string, hostId: string | undefined, activeTurnId: string | undefined): Pick<ConversationCommands,
		"busy" | "error" | "interrupt" | "stoppingTurn" | "resolve" | "resolveInput" | "pendingAcceptedTurnId" | "acknowledgeAcceptedTurn"> & {
		send(input: { text: string; clientMessageId?: string }): Promise<unknown>;
	};
}

export const SubagentSourceContext = createContext<SubagentSource>({
	useSessions: (parentSessionId, hostId) => useSubagentSessions(parentSessionId, hostId),
	useConversation: (sessionId, hostId) => useConversation(sessionId, hostId),
	useCommands: (sessionId, hostId, activeTurnId) => useConversationCommands(sessionId, hostId, false, Boolean(activeTurnId), activeTurnId),
});
