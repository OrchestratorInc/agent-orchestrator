# Chat and terminal

General rules are in [DESIGN.md](../../DESIGN.md). Chat and the terminal are two views of one session, so the controls around them stay the same when people switch.

## Terminal

- It's a working surface. Keep its own colors, contrast, scrolling and selection.
- Never put translucent UI or a gradient over live terminal content.

## Sending a message

- It appears at once in its final place, with no fade, rise or scale. That goes for a first message, a follow-up, a steer and a queued send.
- The composer clears and the view lands at the end in the same frame.

## A bot's chat

A bot's chat uses bubbles.

- **It never scrolls smoothly.** Someone following the end jumps straight to it, also after sending and with Jump to latest.
- A sent message lands under the last one, just above the composer, with no extra room below. The view stays at the end as the reply arrives. Bubbles keep their entrance.
- The sent bubble and the "Thinking" row show on the first frame, before the daemon has the turn, even while the agent is stopped or starting. Sending to a stopped agent resumes it, so the composer stays open.
- An Orchestrator V2 orchestrator shows the working row only while the person waits for an answer. In background work it shows only "Typing", while it writes text the reader can see.

## Bubbles

- Message bubbles, a bot's question card and its setup card take `--radius-chat-bubble`, in every chat: the option rows' radius plus the card's 6px padding.
- Where two message bubbles from the same side sit 4px apart, the corners between them tighten to 4px. Every other corner stays round.

## Message previews

A change to how the chat shows a message must also be right in the sidebar row's preview. See [frontend/AGENTS.md](../../frontend/AGENTS.md#other-rules).
