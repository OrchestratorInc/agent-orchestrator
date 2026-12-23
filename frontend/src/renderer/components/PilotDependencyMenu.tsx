import { Fragment, useState, type ComponentType, type ReactNode } from "react";
import { canPlan, type PilotTask } from "../../shared/pilot-tree";
import { prerequisiteCandidates } from "../lib/pilot-deps";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "./ui/context-menu";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "./ui/dropdown-menu";

/** An action that the task menu can offer. */
export type TaskAction =
	| { kind: "edit" } | { kind: "add" } | { kind: "move" } | { kind: "approve" } | { kind: "return" }
	| { kind: "archive" } | { kind: "restore" } | { kind: "remove"; prerequisite: string };

/** A choice that the user made in the menu. A move names its group. */
export type TaskCommand = Exclude<TaskAction, { kind: "move" }> | { kind: "move"; parent: string | null };

/**
 * The actions that the user can do on a task now. These follow the queue rules:
 * planning needs an open task that is not archived, and the principal or the
 * creator. A review needs the principal. Archive and restore need the principal
 * and a closed task.
 */
export function taskActions(task: PilotTask, actor: string, archiveAllowed: boolean): TaskAction[] {
	const actions: TaskAction[] = [];
	if (canPlan(task, actor)) {
		actions.push({ kind: "edit" }, { kind: "add" });
		for (const prerequisite of task.dependencies ?? []) actions.push({ kind: "remove", prerequisite });
		actions.push({ kind: "move" });
	}
	if (task.state === "review" && task.reviewer === "principal" && actor === "principal") {
		actions.push({ kind: "approve" }, { kind: "return" });
	}
	if (actor === "principal" && archiveAllowed) actions.push({ kind: task.archived_at ? "restore" : "archive" });
	return actions;
}

type Part = ComponentType<{ children?: ReactNode; onSelect?: () => void; disabled?: boolean }>;
/** The menu parts. The dropdown menu and the context menu use the same items. */
export type MenuParts = { Item: Part; Separator: ComponentType; Sub: ComponentType<{ children?: ReactNode }>; SubTrigger: Part; SubContent: Part };
export const dropdownParts: MenuParts = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator, Sub: DropdownMenuSub, SubTrigger: DropdownMenuSubTrigger, SubContent: DropdownMenuSubContent };
export const contextParts: MenuParts = { Item: ContextMenuItem, Separator: ContextMenuSeparator, Sub: ContextMenuSub, SubTrigger: ContextMenuSubTrigger, SubContent: ContextMenuSubContent };

const labels = { edit: "Edit", add: "Add prerequisite…", approve: "Approve…", return: "Return…", archive: "Archive", restore: "Restore" } as const;

export function TaskMenuItems({ parts, task, actor, archiveAllowed, groups, run }: {
	parts: MenuParts; task: PilotTask; actor: string; archiveAllowed: boolean; groups: PilotTask[]; run: (command: TaskCommand) => void;
}) {
	const { Item, Separator, Sub, SubTrigger, SubContent } = parts;
	const actions = taskActions(task, actor, archiveAllowed);
	if (!actions.length) return <Item disabled>No actions</Item>;
	const destinations = groups.filter(group => group.summary && !group.archived_at && group.id !== task.parent);
	return <>{actions.map((action, position) => {
		const divide = position > 0 && (action.kind === "approve" || action.kind === "archive" || action.kind === "restore");
		let item: ReactNode;
		if (action.kind === "remove") item = <Item onSelect={() => run(action)}>Remove prerequisite {action.prerequisite}</Item>;
		else if (action.kind === "move") item = <Sub>
			<SubTrigger>Move to group</SubTrigger>
			<SubContent>
				{task.parent !== null && <Item onSelect={() => run({ kind: "move", parent: null })}>Top level</Item>}
				{destinations.map(group => <Item key={group.id} onSelect={() => run({ kind: "move", parent: group.id })}>{group.id} · {group.title}</Item>)}
				{!destinations.length && task.parent === null && <Item disabled>No other group</Item>}
			</SubContent>
		</Sub>;
		else item = <Item onSelect={() => run(action)}>{labels[action.kind]}</Item>;
		return <Fragment key={action.kind + (action.kind === "remove" ? action.prerequisite : "")}>{divide && <Separator />}{item}</Fragment>;
	})}</>;
}

/** The list of tasks to pick a new prerequisite from. It never offers a task that would make a loop. */
export function PrerequisitePicker({ task, tree, pick, close }: { task: PilotTask; tree: PilotTask[]; pick: (prerequisite: PilotTask) => void; close: () => void }) {
	const [filter, setFilter] = useState("");
	const term = filter.trim().toLowerCase();
	const candidates = prerequisiteCandidates(task, tree).filter(item => (item.id + " " + item.title).toLowerCase().includes(term));
	return <Dialog open onOpenChange={open => { if (!open) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined}>
			<DialogTitle>Add prerequisite to {task.id}</DialogTitle>
			<label>Find a task<input type="search" autoFocus value={filter} onChange={event => setFilter(event.target.value)} placeholder="Find a prerequisite by ID or title" /></label>
			<p>{task.id} waits for the task that you select. The list leaves out tasks that would make a loop.</p>
			<div className="plan-deps">
				{!candidates.length && <p>No matching tasks</p>}
				{candidates.map(item => <div key={item.id}>
					<button type="button" onClick={() => pick(item)}>{item.id} · {item.title}</button><small>{item.state}</small>
				</div>)}
			</div>
		</DialogContent>
	</Dialog>;
}
