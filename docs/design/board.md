# Board and archive

General rules are in [DESIGN.md](../../DESIGN.md).

## Board

The board shows how a project's work is going. It isn't a KPI dashboard.

- **Lanes** are Building, Validating, In review and Ready. The archive is separate. The logic is in `packages/product-ui/src/session-presentation.ts`.
- Lanes are one grid with shared vertical dividers. Each has a small header: a colored dot, its name in sentence case, and a count. Don't make each lane a rounded panel.
- **A card is one session.** It's the one place where an individual border is right, because you can click it and drag it. Keep the edge quiet. Show attention through its one status, not with strips, badges or shadows.
- **Order on a card:** avatar and title, then the branch if it adds something, pull request and review facts if there are any, one status line, then time and usage.
- The title carries the weight. The avatar is small, the branch is mono and muted, pull requests are compact links, and numbers use tabular figures.
- Don't repeat status words or the provider's name.
- One action slot may appear on hover or focus without moving the title. A destructive action stays quiet until then, but a keyboard can always reach it.
- Something that needs the person may use its color and a little motion. Don't pulse several cards or animate counts.

## Archive

The archive is a modal in the Cmd+K surface, not part of the board. It opens over any page and never navigates. Only opening or restoring a session from it moves the person, and closing it leaves the page as it was.

**Ways in:** the button under the lanes, **Archived sessions (current project)** in Cmd+K, and **Archived sessions** in a sidebar project's ⋮ and right-click menus. The menus show the count at the end and hide the item while the archive is empty. It's always called Archived sessions, a place. A bare "Archive" reads as archiving the whole project, so keep that as the verb for one session.

**The button** is 30px tall, with an even 4px gap to the divider and the panel's bottom and left edges. Its label lines up with the sidebar's account row.

**The modal** is as wide as Cmd+K and taller, and keeps its size however few rows match. A focused search field sits over the sessions, newest first. The search bar ends in the ✕.

**A row** is 32px and holds:

1. the agent's logo and the title;
2. in muted text, the project (only when the list has more than one) and the branch;
3. up to two pull request links in their state's color, then "+N more";
4. when it was last updated.

It has no Terminated label, because everything here is archived. A restore error, or where a moved session went, sits on a second line under the title.

**Selection**

- One row is lit, with Cmd+K's highlight, instantly. The pointer takes the selection only when it actually moves.
- The selected row shows Restore and Delete in place of the time, in a slot of fixed width, so nothing shifts. Copying the branch is in the right-click menu, which is the session menu.
- The search field keeps focus and points at the selected row. It's a combobox over a one-column grid, because rows hold their own links and buttons.

| Key | Does |
| --- | --- |
| Up, Down, Home, End, PageUp, PageDown | Move the selection |
| Left, Right | Move the caret in the search field |
| Enter, or a click | Open the session |
| ⌘↵ | Restore it |
| ⌘⌫ | Ask to delete it, with the same confirmation as its trash button. From the search field, only when there's no text before the caret |
| Tab | The row's own controls, then the ✕, then the search field |
