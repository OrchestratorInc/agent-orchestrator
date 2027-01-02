import { createContext } from "react";

/** Messages waiting for the agent that show in the chat itself, in a Cloud session several people write in. */
export type WaitingMessages = {
	/** Each queued turn: whether the agent is taking it into its turn right now, and what this person may do with it. */
	turns: ReadonlyMap<string, { steering: boolean; steer: boolean; delete: boolean }>;
	steer(turnId: string): Promise<unknown>;
	delete(turnId: string): Promise<unknown>;
};

export const WaitingMessagesContext = createContext<WaitingMessages | undefined>(undefined);

/** Sequences of the open requests only someone else may answer, in a Cloud session several people write in. */
export const OthersRequestsContext = createContext<ReadonlySet<number> | undefined>(undefined);
