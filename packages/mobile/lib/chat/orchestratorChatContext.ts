import { createContext, useContext } from "react";
import type { BotCharacter } from "../../../shared/orchestrator/bot-look";

export type OrchestratorChat = {
	/** The Orchestrator V2 experiment is on: the lines V2 writes into a chat draw as its messages. */
	on: boolean;
	/** The chat is a V2 orchestrator's: wake turns are hidden and its messages draw as replies. */
	v2: boolean;
	/** Its messages can mention orchestrators whatever kind of chat it is, so their answers draw here (Cloud). */
	botReplies?: boolean;
	/** The person's bubble colour in its chat (the orchestrator's, darkened for white text), when it has one. */
	tint?: string;
	/**
	 * Its name and face, when the app shows it as an orchestrator. The chat then
	 * reads as the desktop's: replies in bubbles, its face in place of the live
	 * steps, and every message going straight in.
	 */
	face?: { name: string; look: string; character: BotCharacter };
	/** It is still on its way to its hello (useOrchestratorSetup). */
	settingUp?: boolean;
	/** Its machine isn't answering: what it was doing is the last thing heard, so its face rests. */
	resting?: boolean;
	/** Its machine can't take an answer now; the message box says why. */
	blocked?: boolean;
	/** Its turn is over, but agents it started are still at work (useWaitsOnAgents). */
	waitsOnAgents?: boolean;
	/** The look of another orchestrator on its machine, for the answers it brings here. */
	lookOf?(projectId: string): string | undefined;
	/** Shown as V1, the project has an orchestrator identity: its chat's V2 stretches keep their V2 look. */
	hadOrchestrator?: boolean;
};

export const OrchestratorChatContext = createContext<OrchestratorChat>({ on: false, v2: false });

export function useOrchestratorChat(): OrchestratorChat {
	return useContext(OrchestratorChatContext);
}

/** Whether the turn being drawn is one of an orchestrator's, in bubbles; its chat from before it became one is not. */
export const OrchestratorTurnContext = createContext(false);
