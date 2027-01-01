# Sidebar

How the sidebar works. General rules for rows are in [DESIGN.md](../../DESIGN.md#4-lists-and-rows). "V2" below means Left sidebar v2 with Orchestrator V2.

The sidebar is a compact directory, not a second dashboard.

## Rows

- Projects share one list: no gaps, no border around each row, and a thin divider between siblings only where needed.
- The project's icon and name are what people scan for. Don't add status pills, branches, diffs or PR counts by default.
- Sessions sit under their project through indentation, lower contrast and the muted tree rail (`.sidebar-tree`).
- The active row has a slightly different surface and a clear cue. Blue may mark its edge, never fill the row.
- The collapsed rail shows icons, each with a tooltip and keyboard focus. The titlebar controls stay usable.
- Set the sidebar's height with `top` and `bottom`, not `inset-y` and `h-svh`, so that `top-(--sidebar-chrome-offset)` can clear the titlebar.

## Status glyphs

Each state has its own shape, so color is never the only signal.

| State | Glyph |
| --- | --- |
| Working | Blue spoke spinner. Rose (`--color-status-validating`) while fixing CI, with a `Fixing CI` label in detailed rows |
| Waiting for the person: a question, a decision or a permission | Amber question mark, no circle. Never red, because a question isn't an error |
| CI failing, conflicts or changes requested | Red alert |
| A person's review is next | Amber alert |
| Ready to merge | Green pull request icon |
| Merged | Dimmed purple merge icon |
| Changed since last opened | Filled muted dot |
| Opened | Hollow muted ring |

- The question mark and the review alert share amber. `?` means the agent is asking you, and `!` means the review is yours.
- Dots stay gray, so color goes to work in progress and to what needs the person.
- A working row's title doesn't shimmer. `.sidebar-title-shimmer` is only for a title that is still being generated, and it fades in once the title lands. Reduced motion stops the spinner and the shimmer.
- **Collapsed project:** shows its strongest state. An amber question mark replaces its icon when any session waits for the person (an amber corner dot in the icon rail). Otherwise its icon keeps the orchestrator button's corner dot: breathing and muted while any agent works, solid accent for a finished turn nobody has opened.
- **Collapsed folder:** shows, before its count, the question mark with the number waiting (same amber, caption size), and the spinner while any session works. With neither, it shows the marker of the session that asks the most of the person.

## V2: orchestrators

- An expanded orchestrator's row stays at the top of the list, on the sidebar's surface, while its workers scroll under it. The next orchestrator's row pushes it out. A collapsed one never sticks.
- Workers follow the Orchestrators list's **Sort by**.

### Places

When orchestrators run in more than one place (this computer, the cloud or a remote machine), or any are pinned, the list groups them under a label for each place. With one place and no pins, there are no labels.

- Order: This computer, Cloud, then each machine by name. Rows carry no host pill or Cloud mark then.
- The label is passive `text-label`, lined up with the Orchestrators title.
- On hover, keyboard focus or an open menu, its name, caret and any initials turn `text-foreground` at once. Status text keeps its color.
- On hover, every label shows its caret after the name. A machine's label also shows a ⋯ button at its right end.
- A machine's label says Connecting…, Reconnecting…, Can't reach, or why it needs action, such as Access rejected, with Retry. An offline machine's rows dim to 75%.
- The ⋯ button and a right-click open the machine's menu. **Rename** edits in place (Enter saves, Escape cancels) and renames the machine on the account. **Retry** shows while it's offline. **Remote hosts** opens that settings page. **Remove** asks first. This computer and Cloud have no menu.
- Clicking a place's name folds it. The fold is kept per place.
- Dragging a label moves its whole group. From the keyboard, press Space and then the arrow keys. The order is kept on this computer.
- Sorting and dragging orchestrators work within a place.

### Pinned

- Pinned orchestrators from every place sit once in a **Pinned** group, first inside Orchestrators, in pin order.
- Its label looks like a place label and folds the same way, instantly. It has no menu and doesn't drag among the places.
- A remote one carries its machine's name as a pill, and a Cloud one the Cloud mark.
- Dragging reorders pins among themselves.
- ⌘1 to ⌘9 open the rows that show, top to bottom: Pinned, then each place, skipping folded groups. In the collapsed rail, which shows every orchestrator's face, they follow the faces.

## V2: sessions

- Sessions drag within their own list: workers under their orchestrator, and standalone sessions in theirs. Pins drag only among pins.
- The Standalone sessions ⋯ menu has its own **Sort by** (Recent, Name, Manual) above Density. Name sorts by title.
- A drag, or choosing Manual, keeps every list as it looks at that moment. Manual brings back an earlier manual order if it still places the list. New sessions land on top. The order is kept on this computer.
- The previous and next session shortcuts follow the order shown.

### Folders

One drag both orders and files.

- **The 2px drop line** starts past the row's tree indent and places a session there: in its folder, among the loose sessions, among the pins, or between two rows of another of those. Dropping it there files, pins or unpins it too.
- **A folder, or the list's own row, lit with an outline** only files the session.
- A session that can't be filed still moves within its own group.
- Folders drag among themselves, open or closed, with their sessions. They always stay below Pinned, which doesn't move, and above the loose sessions. The order is kept per list on this computer, whatever the Sort by. A new folder comes last.
- From the keyboard, Space and then the arrow keys do the same. So Enter, not Space, folds a folder.

In an orchestrator's list with folders, two kinds of worker sit below Pinned and above the folders, as ordinary rows:

- one that is waiting for the person. Once answered, it goes back to its folder;
- one started while the app runs that is in no folder, until the person has opened it and then opened something else.

Folders never move for activity. These rows can be dragged into a folder or out of one, but dropping among them changes nothing. Opening one opens its collapsed folder, so it stays in view once answered. A new worker's row flashes once like a jumped-to message (`[data-chat-flash]`), and a collapsed folder it was started in opens.

### Shared with you

- Standalone sessions holds only the person's own sessions.
- Sessions someone shared with them, or that someone else in their Cloud workspace started, sit in a **Shared with you** section under it. This is the Artifacts page's Shared with you rule. The section is hidden when empty.
- A session from a whole project shared as an orchestrator stays under that orchestrator.
- The section folds like Standalone sessions and follows its Sort by and Density.
- Each person's sessions sit under a place label with their name and avatar: their sign-in photo, else initials, or a team tile when only a team is known. The label folds them, and the fold is kept.
- Groups follow the sort: by name under Name, else the latest activity first.
- Rows drag within one person's group. The previous and next shortcuts reach them after Standalone sessions.
