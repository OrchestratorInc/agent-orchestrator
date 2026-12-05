// Row chrome the sidebar's rows share (project, session and run group rows),
// so a row outside Sidebar.tsx lines its actions and tree indent up with them.

// One row-action layout shared by project rows, session rows, and the section
// header "+": 24px quiet icon buttons (Button size="icon-xs"), 14px icons, a 6px
// gap, and a 4px right inset, vertically centered in the row, so every action's
// right edge lines up. `.sidebar-icon-action` opts out of the sidebar focus fill
// in styles.css; the Button's hover pill owns the fill.
export const ROW_ACTIONS_CLASS = "absolute inset-y-0 right-1 flex items-center gap-0.5";
export const ROW_ACTION_BUTTON_CLASS = "sidebar-icon-action [&_svg]:size-icon-md";

/** A project tree row's pill starts after the rail's arm; this keeps the
 *  indent left of the pill pressable, so the row's hit target never shrinks. */
export const TREE_ROW_HIT_CLASS = "before:absolute before:inset-y-0 before:right-full before:w-(--tree-indent) before:content-['']";
