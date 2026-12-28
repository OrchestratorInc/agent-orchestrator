import { Search } from "@/components/app-icons";
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { normalizeModelSearch } from "../../lib/model-search";
import { cn } from "../../lib/utils";

const INITIAL_VISIBLE_COUNT = 100;
const MAX_SEARCH_RESULTS = 50;
const BATCH_SIZE = 50;
const ENABLED_ROW = '[role^="menuitem"]:not([data-disabled]):not([aria-disabled="true"])';

function listTarget(list: HTMLElement | null) {
	return list?.querySelector<HTMLElement>(`${ENABLED_ROW}[aria-checked="true"][role="menuitemradio"]`)
		?? list?.querySelector<HTMLElement>(ENABLED_ROW);
}

// The height held while open, capped by the room Radix leaves the menu less the menu surface's
// padding and border, so it can never hold the menu taller than the window allows.
const HELD_HEIGHT_CLASS = "min-h-[min(var(--model-menu-held,0px),calc(var(--radix-dropdown-menu-content-available-height,100vh)-var(--space-2)-2px))]";

/** Mounted inside menu content so closing either menu also clears its query. */
export function ModelMenuChoices<T extends { id: string; label: string; unavailableReason?: string }>({
	models,
	selectedId,
	openingId = selectedId,
	searchable,
	searchPlaceholder,
	emptyContent,
	browse,
	browseKey,
	rows,
	searchHidesRows = 0,
	header,
	footer,
	pickable,
	getModelId,
	leads,
	onBrowseStep,
	className,
	children,
}: {
	models: T[];
	/** The currently active or selected model, ensuring it is included in initial visible rows if known. */
	selectedId?: string;
	openingId?: string;
	/** Whether to show the search field, ruled off from the list. Unset shows a plain one on a long list. */
	searchable?: boolean;
	/** Set where the rows are a menu that search replaces with matches; nothing is "not found" before a query. */
	searchPlaceholder?: string;
	/** Show catalog status in place of a false "no matches" when discovery has not succeeded. */
	emptyContent?: ReactNode;
	/** The rows listed while nothing is typed, where search reaches more than them (every agent's models). */
	browse?: T[];
	/** Names what `browse` lists (the chosen agent), so a new list opens at its top. */
	browseKey?: string;
	/**
	 * Rows to show before the list scrolls, so a long catalog does not stretch the menu.
	 * Unset takes the pane's own max height. The count includes any rows above the list.
	 */
	rows?: number;
	/** Of `rows`, the ones a search hides (rows above the list), left out of a search's cap. */
	searchHidesRows?: number;
	/**
	 * Controls between the search and the list, such as the agent rail. Up and Shift+Tab
	 * leave them for the search, Down and Tab for the list, and typing goes to the search.
	 * Hidden while a search is typed; a capped list gets a row more in its place.
	 */
	header?: ReactNode;
	/** Rows under the list, kept in view while it scrolls. Hidden while searching, unless `rows` caps the list. */
	footer?: ReactNode;
	pickable?: (model: T) => boolean;
	getModelId?: (model: T) => string | undefined;
	/** Whether a match goes above the rest, as where the query names it outright. */
	leads?: (model: T, query: string) => boolean;
	/**
	 * Called on ArrowLeft (-1) / ArrowRight (1) while browsing the list (not searching), e.g. to
	 * switch agents without leaving the model list. Return false when nothing changes.
	 */
	onBrowseStep?: (direction: -1 | 1) => boolean | void;
	className?: string;
	children: (models: T[], searchActiveID?: string, optionID?: (id: string) => string, query?: string) => ReactNode;
}) {
	const { t } = useTranslation();
	const [search, setSearch] = useState("");
	const [searchFocused, setSearchFocused] = useState(false);
	const showSearch = searchable ?? (models.length >= 10 || searchFocused || search !== "");
	const query = showSearch ? search.trim() : "";
	const normalizedQuery = normalizeModelSearch(query);
	// A query or large catalog can contain hundreds of rows (e.g. OpenCode has 500+ models);
	// rendering them all at once freezes the menu on open. Window initial render and append on scroll.
	const searching = Boolean(normalizedQuery);
	const searchableLabels = useMemo(() => searching ? models.map((model) => normalizeModelSearch(model.label)) : [], [models, searching]);
	const canPick = useCallback((model: T) => !model.unavailableReason && (!pickable || pickable(model)), [pickable]);
	const { allMatches, exactMatch } = useMemo(() => {
		if (!normalizedQuery) {
			const list = browse ?? models;
			const index = openingId && list.length > INITIAL_VISIBLE_COUNT ? list.findIndex((model) => model.id === openingId) : -1;
			const allMatches = index < INITIAL_VISIBLE_COUNT ? list : [list[index], ...list.slice(0, index), ...list.slice(index + 1)];
			return { allMatches, exactMatch: undefined };
		}
		const first: T[] = [];
		const rest: T[] = [];
		let exactMatch: T | undefined;
		for (const [index, model] of models.entries()) {
			const exact = (getModelId ? getModelId(model) : model.id) === query;
			if (!exact && !searchableLabels[index].includes(normalizedQuery)) continue;
			if (exact && !exactMatch && canPick(model)) exactMatch = model;
			if (leads?.(model, normalizedQuery)) first.push(model);
			else rest.push(model);
		}
		return { allMatches: first.concat(rest), exactMatch };
	}, [browse, models, searchableLabels, normalizedQuery, query, getModelId, canPick, leads, openingId]);
	const initialLimit = searching ? MAX_SEARCH_RESULTS : INITIAL_VISIBLE_COUNT;

	// Which list is shown: a query's matches, or the browsed rows.
	const listKey = normalizedQuery ? `query:${normalizedQuery}` : `browse:${browseKey ?? ""}`;
	// Rows loaded past the initial window, per list. Reset while rendering, not in an
	// effect, so a new query never commits the previous query's longer list first.
	const [loaded, setLoaded] = useState({ list: listKey, count: 0 });
	if (loaded.list !== listKey) setLoaded({ list: listKey, count: 0 });
	const visibleCount = loaded.list === listKey ? Math.max(initialLimit, loaded.count) : initialLimit;

	const focusedResult = useRef<{ query: string; id: string } | null>(null);
	const searchTarget = searching ? exactMatch ?? allMatches.find(canPick) : undefined;
	const matches = useMemo(() => {
		if (allMatches.length <= visibleCount) return allMatches;
		const visible = allMatches.slice(0, visibleCount);
		const keep = !searching && selectedId && selectedId !== openingId
			? allMatches.find((model) => model.id === selectedId)
			: searchTarget;
		const focused = focusedResult.current;
		if (searching && focused?.query === query && !searchFocused) {
			const row = allMatches.find((model) => model.id === focused.id);
			if (row && canPick(row) && !visible.includes(row)) visible.push(row);
		}
		if (keep && !visible.includes(keep)) {
			if (searchFocused) visible.pop();
			visible.push(keep);
		}
		return visible;
	}, [allMatches, visibleCount, searching, selectedId, openingId, searchTarget, searchFocused, query, canPick]);
	const hasMore = matches.length < allMatches.length;
	// From the rendered length, so several scroll events before a commit add one batch, not several.
	const loadMore = useCallback(() => {
		if (hasMore) setLoaded({ list: listKey, count: matches.length + BATCH_SIZE });
	}, [hasMore, matches.length, listKey]);
	const searchActiveID = searchFocused ? searchTarget?.id : undefined;
	// Only a change in the results should reveal the target again. Paging moves its
	// pinned copy down the rendered list, and following it would skip the new rows.
	const activeIndex = searchFocused && searchTarget ? allMatches.indexOf(searchTarget) : -1;
	const optionIDPrefix = useId();
	const optionID = useCallback(
		(id: string) => `${optionIDPrefix}-option-${encodeURIComponent(id)}`,
		[optionIDPrefix],
	);
	const searchRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const headerRef = useRef<HTMLDivElement>(null);
	const footerRef = useRef<HTMLDivElement>(null);
	// A search hides the header, and the list takes its room as one more row. Rows it hides above
	// the list leave its cap, so a long list of matches scrolls rather than growing.
	const showHeader = Boolean(header) && !normalizedQuery;
	const listRows = rows === undefined ? undefined
		: normalizedQuery ? Math.max(1, rows - searchHidesRows) + (header ? 1 : 0)
		: rows;
	// A row is the menu item's text line plus its py-1.5, with the surface's 1px gap between rows.
	// The pane's basis is that height whatever it lists, so a search with no matches never shrinks the
	// menu under the pointer. It grows into room the held height below leaves it, and shrinks only
	// when the menu has no room for it (many rows above the list in a short window), scrolling as it does.
	// It keeps two rows even then: past that the menu scrolls as a whole, so the list never closes up.
	const rowCap = listRows === undefined
		? undefined
		: ({
			"--model-list-rows": `calc((var(--line-height-row) + var(--space-1_5) * 2) * ${listRows} + 1px * ${listRows})`,
			"--model-list-min": `calc((var(--line-height-row) + var(--space-1_5) * 2) * ${Math.min(2, listRows)})`,
		} as CSSProperties);
	const rootRef = useRef<HTMLDivElement>(null);
	const holdsHeight = rows !== undefined;
	// While open, the menu never gets shorter: when the rows under the list shrink (another agent
	// has fewer settings), the list takes the room instead of the menu's edge moving under the pointer.
	// The held height is a variable, applied by HELD_HEIGHT_CLASS no taller than the room the menu has
	// now, so a window made shorter while it is open still shrinks the list before the menu scrolls.
	useLayoutEffect(() => {
		const root = rootRef.current;
		if (!holdsHeight || !root || typeof ResizeObserver === "undefined") return;
		let tallest = 0;
		const observer = new ResizeObserver(() => {
			if (root.offsetHeight <= tallest) return;
			tallest = root.offsetHeight;
			root.style.setProperty("--model-menu-held", `${tallest}px`);
		});
		observer.observe(root);
		return () => {
			observer.disconnect();
			root.style.removeProperty("--model-menu-held");
		};
	}, [holdsHeight]);
	// The header's own tab stop (the rail's chosen agent), if it has one.
	const focusHeader = () => {
		const target = headerRef.current?.querySelector<HTMLElement>('[tabindex="0"]');
		target?.focus();
		return Boolean(target);
	};
	// Into the list on its checked row, else its first enabled one; a list with none goes on to
	// the footer's first enabled row. A disabled row is never the landing spot. With nothing below
	// at all (a terminal's rail before another agent is picked), the search takes focus instead.
	const focusList = () => {
		const target = listTarget(scrollRef.current)
			?? footerRef.current?.querySelector<HTMLElement>(ENABLED_ROW)
			?? searchRef.current;
		target?.focus();
	};
	const typeIntoSearch = (event: KeyboardEvent) => {
		if (!searchRef.current) return false;
		if (event.key === "Backspace") {
			event.preventDefault();
			searchRef.current.focus();
			setSearch((current) => Array.from(current).slice(0, -1).join(""));
			return true;
		}
		if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
			// Narrow the catalog instead of letting the menu's typeahead jump
			// to whichever row starts with the typed character. Space stays
			// with the menu, where it selects the focused row.
			event.preventDefault();
			searchRef.current.focus();
			setSearch((current) => current + event.key);
			return true;
		}
		return false;
	};
	const automaticScroll = useRef<number | null>(null);
	const handleScroll = useCallback(() => {
		const element = scrollRef.current;
		if (!element) return;
		const automatic = automaticScroll.current;
		automaticScroll.current = null;
		if (automatic === element.scrollTop) return;
		if (element.scrollHeight - element.scrollTop - element.clientHeight < 150) loadMore();
	}, [loadMore]);
	// A new search or browsed list starts at the top; a refreshed (polled) list keeps its
	// scroll. Not on mount: the list opens at the top, and reading scrollTop then forces a
	// style pass over the whole page while the menu is still being inserted.
	const shownList = useRef(listKey);
	const refocusListAfterStep = useRef(false);
	const listFocusedRef = useRef(false);
	useLayoutEffect(() => {
		if (shownList.current === listKey) return;
		shownList.current = listKey;
		if (scrollRef.current) scrollRef.current.scrollTop = 0;
	}, [listKey]);
	useLayoutEffect(() => {
		const list = scrollRef.current;
		if (!list || searchActiveID === undefined) return;
		const row = document.getElementById(optionID(searchActiveID));
		if (!row || !list.contains(row)) return;
		row.scrollIntoView?.({ block: "nearest" });
		automaticScroll.current = list.scrollTop;
	}, [activeIndex, listKey, optionID, searchActiveID]);
	// When ArrowLeft/ArrowRight on the list switches to another agent, keep focus in the new list
	// (or fall back to the header rail if the new agent has no selectable models). Also restore
	// focus if an async catalog replaces the focused placeholder row and drops focus to <body>.
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		const stepped = refocusListAfterStep.current;
		const active = document.activeElement;
		const lostAfterUpdate = listFocusedRef.current && (active === document.body
			|| (scroller?.contains(active) && active?.matches('[data-disabled], [aria-disabled="true"]')));
		if (!stepped && !lostAfterUpdate) return;
		refocusListAfterStep.current = false;
		const target = listTarget(scroller);
		if (target) target.focus();
		else {
			listFocusedRef.current = false;
			if (!focusHeader()) searchRef.current?.focus();
		}
	}, [browseKey, matches]);
	return (
		<div ref={rootRef} className={cn("flex min-h-0 max-h-[calc(var(--size-select-menu-max)-var(--space-2)*2)] flex-col", holdsHeight && HELD_HEIGHT_CLASS, className)}>
			{showSearch && (
				<div
					// No inline padding: the field then shares the menu rows' silhouette,
					// since their highlight spans the same content box.
					// Flush with the menu's top, its line running through the menu's padding to both edges.
					className={cn("relative shrink-0", searchable ? "-mx-(--space-1) -mt-(--space-1) border-b border-border px-(--space-1)" : "pb-1")}
					onClick={(event) => event.stopPropagation()}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) {
							event.stopPropagation();
							return;
						}
						if (event.key === "Escape") return;
						event.stopPropagation();
						if (event.key === "Enter") {
							event.preventDefault();
							if (searchActiveID === undefined) return;
							const highlighted = document.getElementById(optionID(searchActiveID));
							if (highlighted?.matches(ENABLED_ROW) && scrollRef.current?.contains(highlighted)) highlighted.click();
							return;
						}
						if (
							!search
							&& onBrowseStep
							&& (event.key === "ArrowLeft" || event.key === "ArrowRight")
							&& !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
						) {
							event.preventDefault();
							onBrowseStep(event.key === "ArrowRight" ? 1 : -1);
							return;
						}
						const forward = event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey);
						if (forward && !normalizedQuery && focusHeader()) {
							event.preventDefault();
							return;
						}
						if (forward || event.key === "ArrowUp") {
							const items = scrollRef.current?.querySelectorAll<HTMLElement>(ENABLED_ROW);
							const target = forward ? items?.[0] ?? footerRef.current?.querySelector<HTMLElement>(ENABLED_ROW) : items?.[items.length - 1];
							if (target || event.key !== "Tab") event.preventDefault();
							target?.focus();
						}
					}}
				>
					<div className="relative">
						<Search
							className="pointer-events-none absolute left-1 top-1/2 size-icon-sm -translate-y-1/2 text-settings-muted"
							aria-hidden="true"
						/>
						<input
							ref={searchRef}
							type="search"
							aria-label={t("settings.models.searchPlaceholder")}
							aria-controls={optionIDPrefix}
							aria-activedescendant={searchActiveID !== undefined ? optionID(searchActiveID) : undefined}
							value={search}
							onChange={(event) => setSearch(event.target.value)}
							onFocus={() => {
								refocusListAfterStep.current = false;
								setSearchFocused(true);
							}}
							onBlur={() => setSearchFocused(false)}
							placeholder={searchPlaceholder ?? t("settings.models.searchPlaceholder")}
							// No box or fill: the search is part of the menu's top, its icon at the start.
							className="menu-search-input h-auto! rounded-none border-transparent! bg-transparent! py-[7px]! pl-6! text-xs!"
						/>
					</div>
					{normalizedQuery ? (
						<span className="sr-only" aria-live="polite">
							{t("settings.models.matchingCount", { visible: matches.length, total: allMatches.length })}
						</span>
					) : null}
				</div>
			)}
			{showHeader && header ? (
				<div
					ref={headerRef}
					// Its line runs through the menu's padding to both edges.
					className="-mx-(--space-1) mb-1 shrink-0 border-b border-border px-(--space-1) py-1"
					// Kept from the composer's click-to-focus handler, as the search is.
					onClick={(event) => event.stopPropagation()}
					onFocus={() => { refocusListAfterStep.current = false; }}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || event.key === "Escape") return;
						// The header's keys are its own, never the menu's roving focus or typeahead.
						event.stopPropagation();
						if (event.key === "ArrowUp" || (event.key === "Tab" && event.shiftKey)) {
							event.preventDefault();
							searchRef.current?.focus();
							return;
						}
						if (event.key === "ArrowDown" || event.key === "Tab") {
							event.preventDefault();
							focusList();
							return;
						}
						typeIntoSearch(event);
					}}
				>
					{header}
				</div>
			) : null}
			<div
				// Out to the menu's edges, the list padded back in below: this box and the scroller clip what
				// lies past them, so a line drawn through the menu's padding (a search group's) needs the room.
				className={cn("relative -mx-(--space-1) grid min-h-0 grid-rows-[minmax(0,1fr)] overflow-hidden", rowCap ? "min-h-(--model-list-min) shrink grow basis-(--model-list-rows)" : "flex-1")}
				style={rowCap}
			>
				<div
					ref={scrollRef}
					id={optionIDPrefix}
					className="model-menu-scroll min-h-0 overflow-y-auto overscroll-contain px-(--space-1)"
					onScroll={handleScroll}
					onWheel={(event) => {
						// Revealing the Enter target can put us at the bottom, where a
						// downward wheel gesture won't produce another scroll event.
						const list = event.currentTarget;
						if (!hasMore || event.deltaY <= 0 || event.ctrlKey || !list.contains(event.target as Node)) return;
						if (list.scrollHeight - list.scrollTop - list.clientHeight <= 1) loadMore();
					}}
					onFocus={(event) => {
						listFocusedRef.current = true;
						const row = searching && matches.find((model) => optionID(model.id) === event.target.id);
						focusedResult.current = row ? { query, id: row.id } : null;
					}}
					onBlur={(event) => {
						if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
							listFocusedRef.current = false;
							focusedResult.current = null;
						}
					}}
					onKeyDownCapture={(event) => {
						// A submenu's keys bubble here through React, not the DOM; they are its own.
						if (!event.currentTarget.contains(event.target as Node) || event.nativeEvent.isComposing) return;
						if (
							!normalizedQuery
							&& onBrowseStep
							&& (event.key === "ArrowLeft" || event.key === "ArrowRight")
							&& !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
						) {
							event.preventDefault();
							event.stopPropagation();
							if (onBrowseStep(event.key === "ArrowRight" ? 1 : -1) !== false) {
								refocusListAfterStep.current = true;
							}
							return;
						}
						if (event.key === "ArrowDown" && hasMore) {
							// Load the next batch only as focus nears the last rendered row.
							const items = event.currentTarget.querySelectorAll(ENABLED_ROW);
							const index = Array.prototype.indexOf.call(items, event.target);
							if (index >= 0 && index >= items.length - 10) loadMore();
						}
						if (!searchRef.current) return;
						if ((event.key === "ArrowUp" && event.target === event.currentTarget.querySelector(ENABLED_ROW)) || (event.key === "Tab" && event.shiftKey)) {
							// Back to the header, else the search, before the menu's roving focus handles the key.
							event.preventDefault();
							event.stopPropagation();
							if (!focusHeader()) searchRef.current.focus();
							return;
						}
						if (typeIntoSearch(event)) event.stopPropagation();
					}}
				>
					{children(matches, searchActiveID, optionID, normalizedQuery)}
					{matches.length === 0 && emptyContent}
					{matches.length === 0 && !emptyContent && (searching || !searchPlaceholder) && (
						<p className="px-2 py-1.5 text-xs text-muted-foreground">{t("settings.models.noMatches")}</p>
					)}
				</div>
			</div>
			{/* Hiding the footer during a search only frees room for the list while that list grows
			    with its results. A capped list gains nothing, and the menu would lose a row the
			    moment a key is typed, so the footer stays put. */}
			{footer && (!normalizedQuery || rows !== undefined) ? (
				<div
					ref={footerRef}
					className="shrink-0"
					onKeyDownCapture={(event) => {
						// A submenu's keys bubble here through React, not the DOM; they are its own.
						if (!event.currentTarget.contains(event.target as Node) || event.nativeEvent.isComposing) return;
						// Up from the first row goes to the list's last row through the menu's own focus,
						// unless the list has none; Shift+Tab leaves for the header, as it does from the list.
						const upward = event.key === "ArrowUp"
							&& event.target === event.currentTarget.querySelector(ENABLED_ROW)
							&& !scrollRef.current?.querySelector(ENABLED_ROW);
						if (!upward && !(event.key === "Tab" && event.shiftKey)) return;
						event.preventDefault();
						event.stopPropagation();
						if (!focusHeader()) searchRef.current?.focus();
					}}
				>
					{footer}
				</div>
			) : null}
		</div>
	);
}
