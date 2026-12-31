import { createContext } from "react";

/**
 * On in a chat drawn as bubbles (a bot's Bubbles style): the agent's replies sit
 * in bubbles and a settled turn shows no "Worked for". Everything else is the same chat.
 */
export const BubbleReplies = createContext(false);
