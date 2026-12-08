import type { MenuAction } from "@expo/ui/community/menu";
import type { ShareModeCap, ShareRole } from "../../../shared/share/share-access";
import { capLabel, roleLabel, SHARE_COPY } from "./shareCopy";

const ALL_CAPS: readonly ShareModeCap[] = ["read-only", "standard", "trusted"];

/** One choice in a share menu; `checked` draws the system's check beside it. */
export type ShareMenuItem = { id: string; title: string; checked?: boolean; destructive?: boolean; disabled?: boolean };
/** Items drawn together, under a title on iOS. */
export type ShareMenuGroup = { title?: string; items: readonly ShareMenuItem[] };

/**
 * The groups as MenuView actions: each its own inline section, so iOS draws a
 * separator (and title) between them. Android's menu draws an inline section's
 * dividers but drops its title, so with `headings` a titled group starts with
 * its title as a row that can't be picked, which the menu draws greyed.
 */
export function shareMenuActions(groups: readonly ShareMenuGroup[], { headings = false }: { headings?: boolean } = {}): MenuAction[] {
	return groups.filter((group) => group.items.length > 0).map((group, index) => ({
		id: `group:${index}`,
		title: group.title ?? "",
		displayInline: true,
		subactions: [
			...(headings && group.title ? [{ id: `heading:${index}`, title: group.title, attributes: { disabled: true } }] : []),
			...group.items.map((item) => ({
				id: item.id,
				title: item.title,
				...(item.checked ? { state: "on" as const } : {}),
				...(item.destructive || item.disabled ? { attributes: { ...(item.destructive ? { destructive: true } : {}), ...(item.disabled ? { disabled: true } : {}) } } : {}),
			})),
		],
	}));
}

/** The menu that sets a level and, for writing, the agent's permissions; Remove access last when the row can be stopped. */
export function accessMenuGroups({ role, modeCap, caps = ALL_CAPS, removable = false, scope = "session", stopLabel = SHARE_COPY.removeAccess }: {
	role: ShareRole;
	modeCap: ShareModeCap;
	caps?: readonly ShareModeCap[];
	removable?: boolean;
	/** A whole project's writing level reads "Can start sessions". */
	scope?: "session" | "project";
	stopLabel?: string;
}): ShareMenuGroup[] {
	return [
		{ items: (["viewer", "editor"] as const).map((level) => ({ id: `role:${level}`, title: roleLabel(level, scope), checked: role === level })) },
		...(role === "editor" ? [{ title: SHARE_COPY.modeCap, items: caps.map((cap) => ({ id: `cap:${cap}`, title: capLabel(cap), checked: modeCap === cap })) }] : []),
		...(removable ? [{ items: [{ id: "stop", title: stopLabel, destructive: true }] }] : []),
	];
}

/** What a choice from accessMenuGroups asks for: new access, Remove, or nothing (already set). */
export function accessChoice(id: string, current: { role: ShareRole; modeCap: ShareModeCap }, caps: readonly ShareModeCap[] = ALL_CAPS): { role: ShareRole; modeCap: ShareModeCap } | "stop" | undefined {
	if (id === "stop") return "stop";
	let next: { role: ShareRole; modeCap: ShareModeCap } | undefined;
	if (id === "role:viewer") next = { role: "viewer", modeCap: "read-only" };
	// Writing keeps the permissions it had; from watching it starts at Standard.
	else if (id === "role:editor") next = { role: "editor", modeCap: current.role === "editor" && caps.includes(current.modeCap) ? current.modeCap : "standard" };
	else if (id.startsWith("cap:")) next = { role: "editor", modeCap: id.slice(4) as ShareModeCap };
	if (!next || (next.role === current.role && next.modeCap === current.modeCap)) return undefined;
	return next;
}

