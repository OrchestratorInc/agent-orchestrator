# Toasts and notifications

Everything here is behind the **Notifications revamp** switch (Developer mode, off by default). With it off, toasts use `LegacyGlobalToast`, and system notifications show only while Orchestrator isn't in front.

## The deck

Every toast goes through `showGlobalToast` into one deck (`components/ui/toast-stack.tsx`). Don't build another toast, position or stack.

**Where it sits**

- With the left sidebar open, the deck takes space above the sidebar's footer, and the list above shrinks. When empty it takes none.
- With the sidebar collapsed or hidden, it floats 12px from the window's left and bottom edges, clear of the icon rail.

**How it stacks**

- The newest card is in front, with up to two older ones as edges behind it.
- A click fans out every card, older ones above the newest. Leaving folds them back. Only the floating deck peeks on hover, so the sidebar stays still.
- Swipe left to dismiss. Closed, a swipe clears the deck. Open, a swipe or × clears one card.
- With more than one card, a focusable **Show all notifications** control opens it from the keyboard. An open deck taller than the panel scrolls.

**Timing:** 3.5 seconds, or 8 for an error. Timers stop while the deck is pointed at or open, or the window is hidden.

## A card

One row: a 36px tile, the title (13px, medium) over at most two lines of help (11px, muted), one action, and the ×.

- The tile shows the session's agent with the sidebar's marker for the event, or only the tone's mark.
- A notification card opens its session when pressed. It has no Open button.
- In the sidebar, cards have no shadow and the large radius.
- Floating cards use the menu surface with the popover fill (lifted in translucent dark), its 5% edge and shadow, and the overlay radius. The tile's radius is that minus the card's 8px padding. Buttons keep the control radius.

## The bell

- With the sidebar open, the bell shows or hides the Notifications section above the footer.
- The section starts at 30% of the window's height and grows to at most half. Its divider resizes it separately from Orchestrators and Sessions. It remembers the height until the divider is double-clicked.
- Rows are 32px. The title and muted details share one line that fades where it's cut and scrolls on hover.
- The list fades at the top and bottom only when there is more that way.
- Hovering a row, or tabbing to Clear, swaps the time and unread dot for the trash icon. On devices without hover the trash icon always shows.

## When a popup shows

- With the sidebar open, a new notification only updates the bell. Opening the sidebar removes notification cards without marking them read.
- With it collapsed or hidden, a notification that the system didn't already show pops up as it arrives. The bell keeps all of them.
- Nothing pops up about the session open on screen: its own page, or the orchestrator page it runs.
- A notification popup has no timer. It stays until the person uses its ×, swipes it (which also marks it read), opens it, or clears it in the bell. Clear all takes down every one. It stays even if the notification is read another way: its session is viewed, the panel is opened, the daemon resolves it, or the session is archived.
- System notifications show even while Orchestrator is in front, except for the session open on screen when Settings doesn't cover it.

**The bell rings** on a new popup: it swings about 15° and settles in under a second (`BELL_RING_SPRING` in `motion.ts`, moving only `transform`). Updating a popup doesn't ring, a ring during a swing lets that swing finish, and reduced motion keeps it still.

## Replies

- When a session finishes replying to a message the person sent, they get "<session> replied" with the start of the reply. Settings › Manage notifications › Replies turns it off.
- Turns started by Orchestrator, another session or an automation don't notify. Neither does a new session's first task.
- A session has at most one unread reply. A newer one marks the last as read, which stays in the bell's history. Ending the session marks it read.
- The app keeps the daemon's copy of the revamp switch in step. While it's off the daemon records no replies, and turning it off clears the ones it has, so neither the bell nor the phone shows them. With it on, they reach the phone like any other notification.
