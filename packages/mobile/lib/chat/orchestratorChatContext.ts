import { createContext, useContext } from "react";

export type OrchestratorChat = {
	/** The chat is a V2 orchestrator's: wake turns are hidden and its messages draw as replies. */
	v2: boolean;
	/** The person's bubble colour in its chat (the orchestrator's, darkened for white text), when it has one. */
	tint?: string;
};

export const OrchestratorChatContext = createContext<OrchestratorChat>({ v2: false });

export function useOrchestratorChat(): OrchestratorChat {
	return useContext(OrchestratorChatContext);
}
