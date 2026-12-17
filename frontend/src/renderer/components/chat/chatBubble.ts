import { createContext } from "react";

/**
 * The user's message bubble shape (the chat's own radius and leading tokens).
 * A tagged message's dashed box and a mention's focused steer draw with it
 * too, so they read as the same shape as an ordinary message. `chat-bubble`
 * gives them the bubble's text size, line height and (Interface v2) padding in
 * the timeline, which styles.css sets for the bubble (`.cursor-chat-human-message`).
 */
export const CHAT_BUBBLE_SHAPE = "chat-bubble rounded-lg px-3 py-2.5 text-sm leading-body-md";

/**
 * A chat whose messages always go straight to the agent (a bot's): one sent while
 * it works steers the turn under way, and the composer offers no queue. A draft
 * that cannot steer still queues, since it has no other way in.
 */
export const SendsDirectly = createContext(false);

/** The agent's reply in a chat drawn as bubbles: the user's bubble shape, on the left, in a quieter fill (styles.css). */
export const REPLY_BUBBLE_CLASS = `chat-reply-bubble w-fit max-w-[min(78%,560px)] break-words text-foreground ${CHAT_BUBBLE_SHAPE}`;
