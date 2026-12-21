import { createContext, useContext } from "react";

export type OrchestratorChat = {
	/** The chat is a V2 orchestrator's: wake turns are hidden and its messages draw as replies. */
	v2: boolean;
	/** Its bubble colour, when the orchestrator has one. */
	tint?: string;
};

export const OrchestratorChatContext = createContext<OrchestratorChat>({ v2: false });

export function useOrchestratorChat(): OrchestratorChat {
	return useContext(OrchestratorChatContext);
}
