/**
 * The composer's suggestion list.
 *
 * Presentation only: it renders ranked rows and reports clicks. Which rows exist,
 * which is highlighted, and what a selection inserts are all decided by the
 * composer, so the keyboard and the mouse cannot disagree about what is selected.
 *
 * Not a Popover or a Command: both want focus. The editor must keep it — the user
 * is still typing, and every keystroke has to reach the field and re-filter the
 * list. So this is a plain positioned panel wired to the editor's own key
 * handling, following the listbox pattern (`aria-activedescendant` on the input
 * rather than a focus move).
 *
 * Rows are entries only: an icon, a name and a quiet line. No section titles or
 * badges. A row that opens a level (Skills, Files, a folder) ends in a chevron,
 * and an opened level starts with a row that goes back, as the + menu's
 * Artifacts list does.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { Box, Chat, ChevronLeft, ChevronRight, Folder, GitPullRequest, Loader2, Minimize2, Package, Users } from "@/components/app-icons";
import { useEdgeFade } from "../../hooks/useEdgeFade";
import type { AccountColor } from "../../lib/account-identity";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { artifactFileIcon } from "../artifact-file-icon";
import { PersonAvatar, TeamTile } from "../teams/TeamVisuals";
import { Pressable } from "../ui/pressable";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { ComposerFeatureIcon, type ComposerFeatureId } from "./composerFeatures";
import { useTranslation } from "react-i18next";
import type { Suggestion, SuggestionIcon, TriggerKind } from "./composerSuggest";

/**
 * One stroke weight for every glyph: Myna and Lucide draw on a 24-unit grid,
 * so their default line reads lighter than the editorial set's at 14px.
 */
const GRID_24_STROKE = 1.9;

const ICON = "size-icon-sm shrink-0";

// Full class names, so Tailwind sees each one.
const TONE_CLASS: Record<AccountColor, string> = {
	red: "text-(--account-color-red)",
	orange: "text-(--account-color-orange)",
	amber: "text-(--account-color-amber)",
	green: "text-(--account-color-green)",
	teal: "text-(--account-color-teal)",
	blue: "text-(--account-color-blue)",
	violet: "text-(--account-color-violet)",
	pink: "text-(--account-color-pink)",
};

const FEATURE_TONE: Record<ComposerFeatureId, AccountColor> = {
	canvas: "pink",
	browser: "teal",
	computerUse: "red",
	review: "green",
	artifact: "orange",
	automation: "amber",
	newSession: "blue",
};

/**
 * A top-level row's color. Every row on a menu's top level gets one, so the
 * level scans by color as well as name; rows inside a level (skills, plugin
 * folders, files, sessions) stay muted, since they are all the same kind. One
 * thing keeps one color across both menus: sessions are blue, pull requests
 * and review green, artifacts orange.
 */
function iconTone(icon: SuggestionIcon | undefined): AccountColor | undefined {
	switch (icon?.kind) {
		case "feature":
			return FEATURE_TONE[icon.id];
		case "compact":
			return "teal";
		case "group":
			switch (icon.group) {
				case "skills":
					return "violet";
				case "people":
					return "pink";
				case "files":
					return "amber";
				case "sessions":
					return "blue";
				case "pullRequests":
					return "green";
				case "artifacts":
					return "orange";
				default:
					return undefined;
			}
		default:
			return undefined;
	}
}

export function ComposerSuggestMenu({
	id,
	kind,
	items,
	highlighted,
	onPick,
	loadingNote,
}: {
	/** Shared with the editor's `aria-controls`, so the pairing is announced. */
	id: string;
	kind: TriggerKind;
	items: Suggestion[];
	highlighted: number;
	onPick: (value: string) => void;
	/**
	 * More candidates are still on their way. Shown as a quiet line, not a row, so
	 * it can stand alone while nothing matches yet without taking Enter.
	 */
	loadingNote?: string;
}) {
	const list = useRef<HTMLUListElement>(null);
	const previousHighlighted = useRef(highlighted);
	// The list unmounts while nothing matches, so the fade reattaches when it returns.
	useEdgeFade(list, "y", [items.length === 0]);

	// Keep the highlighted row visible when it moves by keyboard past the edge of
	// the scroll area.
	useEffect(() => {
		const previous = previousHighlighted.current;
		previousHighlighted.current = highlighted;
		// Index zero is visible whenever the menu opens or its results re-rank.
		// Calling scrollIntoView for it forced a synchronous layout on every typed
		// character, which made `/` and `@` suggestions hitch the composer. It
		// still needs a scroll when filtering reset a keyboard selection to zero.
		if (highlighted === 0 && previous === 0 && (list.current?.scrollTop ?? 0) <= 1) return;
		const row = list.current?.querySelector<HTMLElement>(`[data-index="${highlighted}"]`);
		row?.scrollIntoView({ block: "nearest" });
	}, [highlighted, items]);

	if (items.length === 0 && !loadingNote) return null;

	return (
		<div
			className="absolute bottom-full left-0 z-overlay mb-1.5 flex w-full max-w-md flex-col overflow-hidden rounded-lg border border-(--color-border-overlay) bg-overlay p-1 text-popover-foreground shadow-(--shadow-popover)"
			data-composer-suggest-menu=""
			data-telemetry-surface={kind === "skill" ? "slash_menu" : "mention_menu"}
			// The composer owns the keyboard; a pointerdown here must not pull focus
			// out of the textarea on its way to the click.
			onMouseDown={(event) => event.preventDefault()}
		>
			{items.length > 0 ? (
				<ul
					ref={list}
					id={id}
					role="listbox"
					// Rows are 32px, so ten fit before the list scrolls and the edge fade
					// is short enough to leave a row readable. The scroll padding keeps a
					// keyboard-highlighted row clear of it.
					className="model-menu-scroll edge-fade flex max-h-80 scroll-py-4 flex-col overflow-y-auto overscroll-contain [--edge-fade-size:16px]"
				>
					{items.map((item, index) => (
						<li key={`${item.value}:${index}`} data-index={index} role="presentation">
							<MenuRow id={`${id}-option-${index}`} item={item} kind={kind} active={index === highlighted} onPick={onPick} />
						</li>
					))}
				</ul>
			) : null}

			{loadingNote ? (
				<p
					role="status"
					className={cn(
						"flex h-8 items-center gap-2 px-2 text-xs text-muted-foreground",
						items.length > 0 && "mt-1 border-t border-border",
					)}
				>
					<Loader2 aria-hidden="true" className="size-icon-xs shrink-0 animate-spin" />
					{loadingNote}
				</p>
			) : null}
		</div>
	);
}

function MenuRow({ id, item, kind, active, onPick }: { id: string; item: Suggestion; kind: TriggerKind; active: boolean; onPick: (value: string) => void }) {
	const { t } = useTranslation();
	const opens = Boolean(item.opens) && !item.back;
	const tone = iconTone(item.icon);
	return (
		<Pressable
			tabIndex={-1}
			role="option"
			id={id}
			aria-selected={active}
			aria-expanded={opens ? false : undefined}
			data-suggest-back={item.back ? "" : undefined}
			// A back row shows its level's name; read it as the way out of that level.
			aria-label={item.back ? `${t("command.back")}, ${item.label}` : undefined}
			onClick={() => onPick(item.value)}
			className={cn(
				"flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-xs outline-none !transition-none",
				active ? "bg-interactive-active" : "bg-transparent hover:bg-interactive-hover",
			)}
		>
			{/* A top-level row's glyph takes its own color, the same across the
			    level; rows inside a level stay muted. File types and agent logos
			    keep their own colors. */}
			<span aria-hidden="true" className={cn("flex shrink-0 items-center", tone ? TONE_CLASS[tone] : "text-muted-foreground")}>
				{rowIcon(item, kind)}
			</span>
			{/* Name first, then its description or folder on the same line, so a
			    row stays one line tall. The name is what the eye scans for. */}
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className={cn("truncate text-foreground", item.detail ? "max-w-3/5 shrink-0" : "min-w-0")}>
					{item.label}
				</span>
				{item.detail ? (
					<span className={cn("min-w-0 flex-1 truncate text-muted-foreground", kind === "file" && !item.reference && !item.artifact && "text-caption")}>
						{item.detail}
					</span>
				) : null}
			</span>
			{opens ? <ChevronRight aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" /> : null}
		</Pressable>
	);
}

function rowIcon(item: Suggestion, kind: TriggerKind): ReactNode {
	if (item.back) return <ChevronLeft className={ICON} />;
	if (item.icon) return iconFor(item.icon);
	if (item.mention) {
		return item.mention.kind === "person"
			? <PersonAvatar name={item.mention.name} size="xs" />
			: <TeamTile name={item.mention.name} size="xs" />;
	}
	if (item.reference) {
		return item.reference.kind === "session"
			? <AgentAvatar className="size-icon-sm!" decorative provider={item.reference.provider} />
			: <GitPullRequest className={ICON} />;
	}
	if (kind === "file") {
		return item.value.endsWith("/")
			? <WorkspaceEntryIcon kind="dir" name={item.label.replace(/\/$/, "")} />
			: <WorkspaceEntryIcon kind="file" name={item.label} />;
	}
	return <Box className={ICON} />;
}

function iconFor(icon: SuggestionIcon): ReactNode {
	switch (icon.kind) {
		case "feature":
			return <ComposerFeatureIcon id={icon.id} className={ICON} />;
		case "skill":
			return <Box className={ICON} />;
		case "compact":
			return <Minimize2 className={ICON} strokeWidth={GRID_24_STROKE} />;
		case "agent":
			return <AgentAvatar className="size-icon-sm!" decorative provider={icon.provider} />;
		case "artifact": {
			const Icon = artifactFileIcon(icon.artifact);
			return <Icon className={ICON} />;
		}
		case "group":
			switch (icon.group) {
				case "skills":
					return <Box className={ICON} />;
				case "plugin":
				case "files":
					return <Folder className={ICON} />;
				case "sessions":
					return <Chat className={ICON} />;
				case "pullRequests":
					return <GitPullRequest className={ICON} />;
				case "artifacts":
					return <Package className={ICON} />;
				case "people":
					return <Users className={ICON} />;
			}
	}
}
