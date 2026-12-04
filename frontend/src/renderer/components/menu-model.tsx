import { createContext, Fragment, useContext, useEffect, type ComponentType, type ReactNode } from "react";
import type { AppShortcutId } from "../../shared/shortcuts";
import { newDesktopUiEnabled } from "../lib/new-desktop-ui";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { actionMenuDestructiveItemClass } from "./ui/menu-styles";
import {
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuShortcut,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
} from "./ui/context-menu";
import {
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "./ui/dropdown-menu";
import { useShortcutKeys } from "./ui/tooltip";

/**
 * One row of an action menu, independent of the menu that shows it. A menu's
 * rows are built once as entries and rendered by `MenuEntries` inside either a
 * right-click ContextMenu or a DropdownMenu, so the two cannot drift apart.
 */
export type MenuEntry =
	| {
			kind: "item";
			id: string;
			label: string;
			icon?: ReactNode;
			/** A literal key hint, such as F2. */
			shortcut?: string;
			/** An app shortcut's key hint, honouring custom keybindings. */
			shortcutId?: AppShortcutId;
			/** One letter that runs this row while its menu is open, shown as the row's hint. */
			accelerator?: string;
			/** A muted trailing count in the hint column; give `ariaLabel` the spoken form. */
			count?: number;
			disabled?: boolean;
			/** A muted line under the label, such as why the item is disabled. */
			description?: string;
			destructive?: boolean;
			title?: string;
			ariaLabel?: string;
			/** Fixed action category only; never include names, IDs or paths. */
			telemetryAction?: string;
			onSelect?: () => void;
	  }
	| {
			kind: "submenu";
			id: string;
			label: string;
			icon?: ReactNode;
			items: MenuEntry[];
			onOpenChange?: (open: boolean) => void;
	  }
	| { kind: "separator"; id: string }
	/** A row with its own controls (the terminal agent picker); `label` names it in tests. */
	| { kind: "custom"; id: string; label: string; render: () => ReactNode };

type ItemProps = {
	asChild?: boolean;
	"data-ph-capture-attribute-ao_action"?: string;
	className?: string;
	disabled?: boolean;
	title?: string;
	"aria-label"?: string;
	"aria-keyshortcuts"?: string;
	"data-menu-accelerator"?: string;
	onSelect?: (event: Event) => void;
	children?: ReactNode;
};

/** The menu primitives a menu's entries render with. */
export type MenuKit = {
	kind: "context" | "dropdown";
	Item: ComponentType<ItemProps>;
	Separator: ComponentType<{ className?: string }>;
	Shortcut: ComponentType<{ children?: ReactNode; "aria-hidden"?: "true" }>;
	Sub: ComponentType<{ children?: ReactNode; onOpenChange?: (open: boolean) => void }>;
	SubTrigger: ComponentType<{ children?: ReactNode }>;
	SubContent: ComponentType<{ children?: ReactNode; className?: string }>;
};

export const contextMenuKit: MenuKit = {
	kind: "context",
	Item: ContextMenuItem,
	Separator: ContextMenuSeparator,
	Shortcut: ContextMenuShortcut,
	Sub: ContextMenuSub,
	SubTrigger: ContextMenuSubTrigger,
	SubContent: ContextMenuSubContent,
};

export const dropdownMenuKit: MenuKit = {
	kind: "dropdown",
	Item: DropdownMenuItem,
	Separator: DropdownMenuSeparator,
	// The context menu's hint keeps a gap from the label; match it.
	Shortcut: ({ children, ...props }) => <DropdownMenuShortcut className="pl-4" {...props}>{children}</DropdownMenuShortcut>,
	Sub: DropdownMenuSub,
	SubTrigger: DropdownMenuSubTrigger,
	SubContent: DropdownMenuSubContent,
};

/** Right-click menus are the default, for rows mounted inside a bare ContextMenu. */
export const MenuKitContext = createContext<MenuKit>(contextMenuKit);

/** Closes the menu that shows the entries, for a custom row that finishes its own work. */
export const MenuCloseContext = createContext<() => void>(() => {});

export function useMenuKit() {
	return useContext(MenuKitContext);
}

export function useCloseMenu() {
	return useContext(MenuCloseContext);
}

/** Separators only between groups: none leading, trailing or doubled. */
export function tidyMenuEntries(entries: MenuEntry[]): MenuEntry[] {
	const out: MenuEntry[] = [];
	for (const entry of entries) {
		if (entry.kind === "separator" && (out.length === 0 || out[out.length - 1]!.kind === "separator")) continue;
		out.push(entry.kind === "submenu" ? { ...entry, items: tidyMenuEntries(entry.items) } : entry);
	}
	while (out.length && out[out.length - 1]!.kind === "separator") out.pop();
	return out;
}

function AppShortcutHint({ id }: { id: AppShortcutId }) {
	const { Shortcut } = useMenuKit();
	const keys = useShortcutKeys(id);
	return keys ? <Shortcut aria-hidden="true">{keys.join(isMacPlatform() ? "" : "+")}</Shortcut> : null;
}

/**
 * A row's letter runs it while its menu holds focus, as a press would: the
 * row is clicked, so selection, closing and focus return stay the menu's own.
 * Only rows of the menu the key came from count, never a parent's or a
 * submenu's, and a field inside the menu keeps its typing.
 */
function runMenuAccelerator(event: KeyboardEvent) {
	if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
	const target = event.target instanceof Element ? event.target : null;
	if (!target || target.closest("input, textarea, select, [contenteditable='true']")) return;
	const menu = target.closest('[role="menu"]');
	if (!menu) return;
	const key = event.key.toLowerCase();
	const row = [...menu.querySelectorAll<HTMLElement>(`[data-menu-accelerator="${CSS.escape(key)}"]`)].find(
		(element) => element.closest('[role="menu"]') === menu && !element.hasAttribute("data-disabled") && element.getAttribute("aria-disabled") !== "true",
	);
	if (!row) return;
	event.preventDefault();
	event.stopPropagation();
	row.click();
}

function useMenuAccelerators(entries: MenuEntry[], enabled: boolean) {
	const active = enabled && entries.some((entry) => entry.kind === "item" && entry.accelerator);
	useEffect(() => {
		if (!active) return;
		// Capture, so the letter is not first taken by the menu's type-to-find.
		document.addEventListener("keydown", runMenuAccelerator, true);
		return () => document.removeEventListener("keydown", runMenuAccelerator, true);
	}, [active]);
}

/** Renders entries with the surrounding menu's primitives. */
export function MenuEntries({ entries }: { entries: MenuEntry[] }) {
	const kit = useMenuKit();
	// Letter keys are part of the Interface v2 preview; without it rows show no letters.
	const lettersOn = useUiStore(newDesktopUiEnabled);
	useMenuAccelerators(entries, lettersOn);
	return (
		<>
			{tidyMenuEntries(entries).map((entry) => {
				switch (entry.kind) {
					case "separator":
						return <kit.Separator key={entry.id} />;
					case "custom":
						return <Fragment key={entry.id}>{entry.render()}</Fragment>;
					case "submenu":
						return (
							<kit.Sub key={entry.id} onOpenChange={entry.onOpenChange}>
								<kit.SubTrigger>
									{entry.icon}
									{entry.label}
								</kit.SubTrigger>
								<kit.SubContent className="min-w-40">
									<MenuEntries entries={entry.items} />
								</kit.SubContent>
							</kit.Sub>
						);
					case "item": {
						const accelerator = lettersOn ? entry.accelerator : undefined;
						const content = (
							<>
								{entry.icon}
								{entry.description ? (
									<span className="flex min-w-0 flex-col">
										<span>{entry.label}</span>
										<span className="text-xs text-muted-foreground">{entry.description}</span>
									</span>
								) : (
									// A fixed-width menu truncates a long label instead of growing.
									<span className="min-w-0 truncate">{entry.label}</span>
								)}
								{entry.shortcut ? <kit.Shortcut aria-hidden="true">{entry.shortcut}</kit.Shortcut> : null}
								{!entry.shortcut && entry.shortcutId ? <AppShortcutHint id={entry.shortcutId} /> : null}
								{!entry.shortcut && !entry.shortcutId && accelerator ? <kit.Shortcut aria-hidden="true">{accelerator.toUpperCase()}</kit.Shortcut> : null}
								{entry.count !== undefined ? <kit.Shortcut aria-hidden="true">{entry.count}</kit.Shortcut> : null}
							</>
						);
						return (
							<kit.Item
								key={entry.id}
								{...(entry.telemetryAction ? { asChild: true, "data-ph-capture-attribute-ao_action": entry.telemetryAction } : {})}
								aria-label={entry.ariaLabel}
								aria-keyshortcuts={accelerator?.toUpperCase()}
								data-menu-accelerator={accelerator?.toLowerCase()}
								className={cn(
									entry.destructive && actionMenuDestructiveItemClass,
									// A disabled row normally ignores the pointer; one that explains why
									// takes it back so its tooltip shows. Radix still won't select it.
									entry.disabled && entry.title && "data-[disabled]:pointer-events-auto",
								)}
								disabled={entry.disabled || !entry.onSelect}
								onSelect={entry.onSelect ? () => entry.onSelect?.() : undefined}
								title={entry.title}
							>
								{entry.telemetryAction ? <button className="w-full" type="button">{content}</button> : content}
							</kit.Item>
						);
					}
				}
			})}
		</>
	);
}
