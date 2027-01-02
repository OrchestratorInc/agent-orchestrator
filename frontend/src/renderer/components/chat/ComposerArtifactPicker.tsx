import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronLeft, Search, Users } from "@/components/app-icons";
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { useAllArtifacts } from "../../hooks/useAllArtifacts";
import { useCloudCp } from "../../hooks/useCloudCp";
import { readArtifactAsFile } from "../../lib/artifact-attachment";
import {
	artifactDateBucket,
	artifactMenuSections,
	contextProjectId,
	nameMatchRange,
	pickerArtifacts,
	pickerTime,
	pickerTimeIsOpen,
	rankArtifacts,
	searchArtifacts,
	type ArtifactDateBucket,
	type PickerArtifact,
} from "../../lib/artifact-picker";
import { artifactTitle, type ArtifactRow } from "../../lib/artifacts";
import { aoBridge } from "../../lib/bridge";
import { formatTimeCompact } from "../../lib/format-time";
import { readOpenedArtifacts } from "../../lib/opened-artifacts";
import { isMacPlatform } from "../../lib/platform";
import { cn } from "../../lib/utils";
import { artifactFileIcon, artifactTypeLabel } from "../artifact-file-icon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { OptionMenuItem, OptionMenuLabel } from "../ui/option-menu";


import type { AddArtifacts, ArtifactFileReader } from "./ComposerArtifactEntry";
import type { ComposerArtifactCandidate } from "./composerMenuTree";

const MENU_RECENT = 6;
const MENU_SHARED = 3;
const MENU_RESULTS = 8;

/** The artifact reader for this window: daemons directly, Cloud and shared links through the main process. */
function useArtifactFileReader(): ArtifactFileReader {
	const { client, ready, baseUrl } = useCloudCp();
	return useCallback((row: ArtifactRow) => readArtifactAsFile(row, {
		fetch: (url, init) => fetch(url, init),
		fetchCloudFile: (url) => aoBridge.cloudArtifact.fetch(url),
		fetchSharedFile: (linkId) => aoBridge.cloudArtifact.fetchShared(linkId),
		cloudBaseUrl: ready ? baseUrl : "",
		...(ready ? {
			createSessionArtifactAccess: (orgId: string, sessionId: string, options?: { signal?: AbortSignal }) => client.createSessionArtifactAccess(orgId, sessionId, options),
		} : {}),
	}), [client, ready, baseUrl]);
}

/**
 * Every artifact, ranked for a picker opened from `sessionId`'s composer in
 * project `knownProjectId` (read off the session's artifacts when not given).
 * Opens are read once per mount.
 */
function useRankedArtifacts(sessionId: string | undefined, knownProjectId?: string) {
	const { groups, pending } = useAllArtifacts();
	const opened = useMemo(() => readOpenedArtifacts(), []);
	const items = useMemo(() => pickerArtifacts(groups, opened), [groups, opened]);
	const projectId = useMemo(() => knownProjectId ?? contextProjectId(items, sessionId), [knownProjectId, items, sessionId]);
	const ranked = useMemo(() => rankArtifacts(items, { sessionId, projectId }), [items, sessionId, projectId]);
	// Nothing yet while every source loads; once some are in, their rows show and
	// `more` says the rest are still on their way.
	return { ranked, projectId, loading: pending && items.length === 0, more: pending && items.length > 0 };
}

function MatchedName({ name, query }: { name: string; query: string }) {
	const range = nameMatchRange(name, query);
	if (!range) return <>{name}</>;
	return (
		<>
			{name.slice(0, range[0])}
			<span className="font-semibold text-foreground">{name.slice(range[0], range[1])}</span>
			{name.slice(range[1])}
		</>
	);
}

function SharedMark({ className }: { className?: string }) {
	return <Users aria-hidden="true" className={cn("size-icon-xs shrink-0 text-muted-foreground", className)} />;
}

/** Where a picked artifact is from: its session and project, kept, or shared with this person. */
function useArtifactSource() {
	const { t } = useTranslation();
	return useCallback((item: PickerArtifact, sessionId: string | undefined): string => {
		const { row } = item;
		if (row.shared) return item.groupName ? `${t("artifacts.owner.shared")} · ${item.groupName}` : t("artifacts.owner.shared");
		if (row.kept) return `${t(row.kept === "session-deleted" ? "artifacts.deletedSession" : "artifacts.removedProject")} · ${item.groupName}`;
		if (sessionId && row.sessionId === sessionId) return `${t("artifactPicker.thisSession")} · ${item.groupName}`;
		return row.sessionTitle ? `${row.sessionTitle} · ${item.groupName}` : item.groupName;
	}, [t]);
}

/**
 * The + menu's artifact list: a search, what was opened last, links shared
 * with this person, and Browse all. It mounts only while shown, so a composer
 * that never opens it reads nothing.
 */
export function ArtifactMenuPanel({ sessionId, projectId, onAdd, onBrowse, onClose, onBack }: {
	sessionId?: string;
	/** The session's project; undefined for a Scratchpad session. */
	projectId?: string;
	onAdd: AddArtifacts;
	onBrowse: () => void;
	/** Closes the whole + menu, after a pick made from the search field. */
	onClose: () => void;
	/** Back to the + menu's own rows. */
	onBack: () => void;
}) {
	const { t } = useTranslation();
	return (
		<>
			<OptionMenuItem
				className="gap-2"
				onSelect={(event) => {
					event.preventDefault();
					onBack();
				}}
			>
				<ChevronLeft aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="text-foreground">{t("artifactPicker.title")}</span>
			</OptionMenuItem>
			<ArtifactMenuList sessionId={sessionId} projectId={projectId} onAdd={onAdd} onBrowse={onBrowse} onClose={onClose} onBack={onBack} />
		</>
	);
}

function ArtifactMenuList({ sessionId, projectId, onAdd, onBrowse, onClose, onBack }: { sessionId?: string; projectId?: string; onAdd: AddArtifacts; onBrowse: () => void; onClose: () => void; onBack: () => void }) {
	const { t } = useTranslation();
	const { ranked, loading, more } = useRankedArtifacts(sessionId, projectId);
	const read = useArtifactFileReader();
	const [query, setQuery] = useState("");
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		// Opened by pointer or key, the search takes the typing.
		const frame = requestAnimationFrame(() => searchRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, []);
	const results = useMemo(() => query.trim() ? searchArtifacts(ranked, query).slice(0, MENU_RESULTS) : undefined, [ranked, query]);
	const sections = useMemo(() => artifactMenuSections(ranked, { recent: MENU_RECENT, shared: MENU_SHARED }), [ranked]);
	const pick = (item: PickerArtifact) => onAdd([item.row], read);
	const row = (item: PickerArtifact) => <ArtifactMenuRow key={item.key} item={item} query={query} onPick={pick} />;
	const onSearchKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.nativeEvent.isComposing) {
			event.stopPropagation();
			return;
		}
		if (event.key === "Escape") return;
		if (event.key === "Backspace" && query === "") {
			event.preventDefault();
			event.stopPropagation();
			onBack();
			return;
		}
		// The search's keys are its own, never the menu's typeahead.
		event.stopPropagation();
		if (event.key === "Enter") {
			event.preventDefault();
			// With a search, only its own first match; no match picks nothing.
			const first = results ? results[0] : sections.recent[0];
			if (!first) return;
			pick(first);
			// Picking from the field closes the menu as a selected row does.
			onClose();
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const items = listRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([data-disabled])');
			(event.key === "ArrowDown" ? items?.[0] : items?.[items.length - 1])?.focus();
		}
	};
	const empty = results ? results.length === 0 : ranked.length === 0;
	return (
		<div className="flex min-h-0 flex-col">
			<div
				className="relative -mx-(--space-1) shrink-0 border-y border-border px-(--space-1)"
				onClick={(event) => event.stopPropagation()}
				onKeyDown={onSearchKeyDown}
			>
				<Search aria-hidden="true" className="pointer-events-none absolute left-[calc(var(--space-1)+0.25rem)] top-1/2 size-icon-sm -translate-y-1/2 text-settings-muted" />
				<input
					ref={searchRef}
					type="search"
					aria-label={t("artifactPicker.search")}
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={t("artifactPicker.search")}
					className="menu-search-input h-auto! w-full rounded-none border-transparent! bg-transparent! py-[7px]! pl-6! text-xs! outline-none"
				/>
			</div>
			<div ref={listRef} className="max-h-[19rem] min-h-0 overflow-y-auto py-1 settings-thin-scrollbar">
				{loading || (more && empty) ? (
					<OptionMenuItem disabled>{t("common.loading")}</OptionMenuItem>
				) : empty ? (
					<OptionMenuItem disabled>{t(results ? "artifactPicker.noMatches" : "artifactPicker.empty")}</OptionMenuItem>
				) : results ? results.map(row) : (
					<>
						<OptionMenuLabel>{t("artifactPicker.recent")}</OptionMenuLabel>
						{sections.recent.map(row)}
						{sections.shared.length > 0 ? (
							<>
								<OptionMenuLabel>{t("artifacts.ownerFilter.shared")}</OptionMenuLabel>
								{sections.shared.map(row)}
							</>
						) : null}
					</>
				)}
				{/* Rows already in stay; the sources still loading add theirs below. */}
				{more && !empty ? <OptionMenuItem disabled>{t("common.loading")}</OptionMenuItem> : null}
			</div>
			<div className="-mx-(--space-1) -mb-(--space-1) shrink-0 border-t border-border px-(--space-1) py-1">
				<OptionMenuItem onSelect={onBrowse} data-telemetry-id="composer.artifacts.browse">
					<span className="min-w-0 flex-1 truncate">{t("artifactPicker.browseAll")}</span>
				</OptionMenuItem>
			</div>
		</div>
	);
}

const ArtifactMenuRow = memo(function ArtifactMenuRow({ item, query, onPick }: { item: PickerArtifact; query: string; onPick: (item: PickerArtifact) => void }) {
	const Icon = artifactFileIcon(item.row);
	return (
		<OptionMenuItem onSelect={() => onPick(item)} title={item.row.path} className="gap-2">
			<Icon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
			<span className="min-w-0 flex-1 truncate text-foreground"><MatchedName name={artifactTitle(item.row.name)} query={query} /></span>
			{item.shared ? <SharedMark /> : null}
			<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatTimeCompact(new Date(pickerTime(item)).toISOString())}</span>
		</OptionMenuItem>
	);
});

type BrowseFilter = "all" | "session" | "project" | "shared";
type BrowseEntry = { kind: "heading"; bucket: ArtifactDateBucket } | { kind: "row"; item: PickerArtifact };

const BUCKET_LABEL: Record<ArtifactDateBucket, "artifactPicker.today" | "artifactPicker.thisWeek" | "artifactPicker.earlier"> = {
	today: "artifactPicker.today",
	week: "artifactPicker.thisWeek",
	earlier: "artifactPicker.earlier",
};

/**
 * Every artifact in one searchable list, to add several at once: by last open
 * (grouped Today, This week, Earlier) with nothing typed, by match while
 * searching. Only the rows in view are drawn, so thousands cost no more than
 * a few. `room` is how many more files the message can carry.
 */
export function ArtifactBrowseDialog({ open, onOpenChange, sessionId, projectId, room, onAdd }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	sessionId?: string;
	/** The session's project; undefined for a Scratchpad session. */
	projectId?: string;
	room: number;
	onAdd: AddArtifacts;
}) {
	const { t } = useTranslation();
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent showCloseButton={false} className="flex h-[min(34rem,calc(100svh-var(--space-8)))] w-[min(36rem,calc(100vw-var(--space-8)))] max-w-none flex-col gap-0 overflow-hidden p-0">
				<DialogTitle className="shrink-0 px-4 pt-4 text-sm">{t("artifactPicker.browseTitle")}</DialogTitle>
				<DialogDescription className="sr-only">{t("artifactPicker.description")}</DialogDescription>
				{open ? <ArtifactBrowseBody sessionId={sessionId} knownProjectId={projectId} room={room} onAdd={onAdd} onClose={() => onOpenChange(false)} /> : null}
			</DialogContent>
		</Dialog>
	);
}

function ArtifactBrowseBody({ sessionId, knownProjectId, room, onAdd, onClose }: { sessionId?: string; knownProjectId?: string; room: number; onAdd: AddArtifacts; onClose: () => void }) {
	// @tanstack/react-virtual's useVirtualizer mutates its returned instance in place.
	"use no memo";
	const { t } = useTranslation();
	const { ranked, projectId, loading: nothingYet, more } = useRankedArtifacts(sessionId, knownProjectId);
	const read = useArtifactFileReader();
	const source = useArtifactSource();
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<BrowseFilter>("all");
	const [selected, setSelected] = useState<ReadonlyMap<string, PickerArtifact>>(new Map());
	const [active, setActive] = useState(0);
	const scrollRef = useRef<HTMLDivElement>(null);
	const filtered = useMemo(() => {
		const scoped = ranked.filter((item) => filter === "all"
			|| (filter === "session" && Boolean(sessionId) && item.row.sessionId === sessionId)
			|| (filter === "project" && Boolean(projectId) && item.row.projectId === projectId)
			|| (filter === "shared" && item.shared));
		return searchArtifacts(scoped, query);
	}, [ranked, filter, sessionId, projectId, query]);
	const searching = query.trim() !== "";
	const entries = useMemo((): BrowseEntry[] => {
		if (searching) return filtered.map((item) => ({ kind: "row", item }));
		const now = new Date();
		const out: BrowseEntry[] = [];
		let bucket: ArtifactDateBucket | undefined;
		for (const item of filtered) {
			const next = artifactDateBucket(pickerTime(item), now);
			if (next !== bucket) out.push({ kind: "heading", bucket: next });
			bucket = next;
			out.push({ kind: "row", item });
		}
		return out;
	}, [filtered, searching]);
	const rowIndexes = useMemo(() => entries.flatMap((entry, index) => entry.kind === "row" ? [index] : []), [entries]);
	const activeIndex = rowIndexes[Math.min(active, rowIndexes.length - 1)];
	useEffect(() => setActive(0), [query, filter]);
	const virtualizer = useVirtualizer({
		count: entries.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: (index) => (entries[index]?.kind === "heading" ? 28 : 44),
		overscan: 8,
	});
	useEffect(() => {
		if (activeIndex !== undefined) virtualizer.scrollToIndex(activeIndex, { align: "auto" });
	}, [activeIndex, virtualizer]);
	const toggle = (item: PickerArtifact) => setSelected((current) => {
		const next = new Map(current);
		if (next.has(item.key)) next.delete(item.key);
		else next.set(item.key, item);
		return next;
	});
	const add = (items: readonly PickerArtifact[]) => {
		if (items.length === 0 || items.length > room) return;
		onAdd(items.map((item) => item.row), read);
		onClose();
	};
	// A double-click adds the ticked artifacts with the clicked one. Past the
	// message's room it ticks it instead, so the limit notice says why nothing was added.
	const addWith = (item: PickerArtifact) => {
		const items = selected.has(item.key) ? [...selected.values()] : [...selected.values(), item];
		if (items.length > room) {
			setSelected(new Map(items.map((entry) => [entry.key, entry])));
			return;
		}
		add(items);
	};
	const activeItem = activeIndex === undefined ? undefined : (entries[activeIndex] as Extract<BrowseEntry, { kind: "row" }> | undefined)?.item;
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.nativeEvent.isComposing) return;
		// A focused button (a filter, Cancel, Add) keeps its own keys.
		if (event.target instanceof HTMLElement && event.target.closest("button")) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			setActive((current) => Math.max(0, Math.min(rowIndexes.length - 1, current + (event.key === "ArrowDown" ? 1 : -1))));
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			if (event.metaKey || event.ctrlKey) add(selected.size > 0 ? [...selected.values()] : activeItem ? [activeItem] : []);
			else if (activeItem) toggle(activeItem);
		}
	};
	const filters: { id: BrowseFilter; label: string; shown: boolean }[] = [
		{ id: "all", label: t("artifacts.locationAll"), shown: true },
		{ id: "session", label: t("artifactPicker.thisSession"), shown: Boolean(sessionId) },
		{ id: "project", label: t("artifactPicker.thisProject"), shown: Boolean(projectId) },
		{ id: "shared", label: t("artifacts.ownerFilter.shared"), shown: ranked.some((item) => item.shared) },
	];
	const tooMany = selected.size > room;
	const status = tooMany
		? t("artifactPicker.tooMany", { count: room })
		: selected.size > 0
			? searching ? `${t("artifactPicker.selected", { count: selected.size })} · ${t("artifactPicker.matches", { count: filtered.length })}` : t("artifactPicker.selected", { count: selected.size })
			: searching ? t("artifactPicker.matches", { count: filtered.length }) : t("artifactPicker.hint", { mod: isMacPlatform() ? "⌘" : "Ctrl" });
	return (
		<div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
			<div className="shrink-0 px-3 pt-2.5 pb-2">
				<div className="relative">
					<Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-icon-sm -translate-y-1/2 text-muted-foreground" />
					<input
						autoFocus
						type="search"
						aria-label={t("artifactPicker.search")}
						aria-activedescendant={activeItem ? `artifact-browse-${activeIndex}` : undefined}
						aria-controls="artifact-browse-list"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder={t("artifactPicker.searchCount", { count: ranked.length })}
						className="h-8 w-full rounded-md bg-input/60 pr-2 pl-8 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
					/>
				</div>
			</div>
			<div role="radiogroup" aria-label={t("artifacts.filter")} className="flex shrink-0 items-center gap-1 border-b border-border px-3 pb-2">
				{filters.filter((entry) => entry.shown).map((entry) => (
					<Button
						key={entry.id}
						type="button"
						size="sm"
						variant="quiet"
						role="radio"
						aria-checked={filter === entry.id}
						onClick={() => setFilter(entry.id)}
						className={cn("h-6 px-2 text-xs text-muted-foreground", filter === entry.id && "bg-interactive-hover text-foreground")}
					>
						{entry.label}
					</Button>
				))}
			</div>
			<div ref={scrollRef} id="artifact-browse-list" role="listbox" aria-multiselectable="true" aria-label={t("artifactPicker.browseTitle")} className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1 settings-thin-scrollbar">
				{nothingYet || (more && entries.length === 0) ? (
					<p className="px-3 py-8 text-center text-sm text-muted-foreground">{t("common.loading")}</p>
				) : entries.length === 0 ? (
					<p className="px-3 py-8 text-center text-sm text-muted-foreground">{t(searching || filter !== "all" ? "artifactPicker.noMatches" : "artifactPicker.empty")}</p>
				) : (
					<div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
						{virtualizer.getVirtualItems().map((virtual) => {
							const entry = entries[virtual.index];
							if (!entry) return null;
							return (
								<div key={virtual.key} data-index={virtual.index} ref={virtualizer.measureElement} className="absolute inset-x-0" style={{ transform: `translateY(${virtual.start}px)` }}>
									{entry.kind === "heading" ? (
										<p className="px-2 pt-2 pb-1 text-caption text-muted-foreground">{t(BUCKET_LABEL[entry.bucket])}</p>
									) : (
										<BrowseRow
											id={`artifact-browse-${virtual.index}`}
											item={entry.item}
											query={query}
											active={virtual.index === activeIndex}
											checked={selected.has(entry.item.key)}
											source={source(entry.item, sessionId)}
											onToggle={toggle}
											onAdd={addWith}
											onHover={() => setActive(rowIndexes.indexOf(virtual.index))}
										/>
									)}
								</div>
							);
						})}
					</div>
				)}
				{/* Rows already in stay; the sources still loading add theirs. */}
				{more && entries.length > 0 ? <p role="status" className="px-2 py-1.5 text-xs text-muted-foreground">{t("common.loading")}</p> : null}
			</div>
			<div className="flex shrink-0 items-center gap-3 border-t border-border px-3 py-2.5">
				<span role={tooMany ? "alert" : undefined} className={cn("min-w-0 flex-1 truncate text-xs text-muted-foreground", tooMany && "text-destructive")}>{status}</span>
				<Button type="button" size="sm" variant="secondary" onClick={onClose}>{t("confirm.cancel")}</Button>
				<Button type="button" size="sm" disabled={selected.size === 0 || tooMany} onClick={() => add([...selected.values()])}>
					{selected.size > 1 ? t("artifactPicker.addCount", { count: selected.size }) : t("artifactPicker.add")}
				</Button>
			</div>
		</div>
	);
}

const BrowseRow = memo(function BrowseRow({ id, item, query, active, checked, source, onToggle, onAdd, onHover }: {
	id: string;
	item: PickerArtifact;
	query: string;
	active: boolean;
	checked: boolean;
	source: ReactNode;
	onToggle: (item: PickerArtifact) => void;
	onAdd: (item: PickerArtifact) => void;
	onHover: () => void;
}) {
	const { t } = useTranslation();
	const Icon = artifactFileIcon(item.row);
	const time = new Date(pickerTime(item)).toISOString();
	return (
		<div
			id={id}
			role="option"
			aria-selected={checked}
			title={item.row.path}
			onClick={() => onToggle(item)}
			onDoubleClick={() => onAdd(item)}
			onPointerMove={onHover}
			className={cn("flex items-center gap-2.5 rounded-md px-2 py-1.5", active && "bg-interactive-hover")}
		>
			<Checkbox checked={checked} tabIndex={-1} aria-hidden="true" onClick={(event) => { event.stopPropagation(); onToggle(item); }} />
			<Icon aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-sm text-foreground"><MatchedName name={artifactTitle(item.row.name)} query={query} /></span>
				<span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
					{item.shared ? <SharedMark /> : null}
					<span className="truncate">{artifactTypeLabel(t, item.row)} · {source}</span>
				</span>
			</span>
			<time dateTime={time} className="shrink-0 text-xs tabular-nums text-muted-foreground">
				{pickerTimeIsOpen(item) ? t("artifacts.recentlyOpened.openedAgo", { time: formatTimeCompact(time) }) : formatTimeCompact(time)}
			</time>
		</div>
	);
});

/**
 * Hands artifacts dragged onto the chat to `onAdd` with this window's reader,
 * once the Cloud connection a Cloud artifact is read through has settled.
 * Mounted only while a drop waits, so a chat that never takes one never sets
 * up the reader.
 */
export function ComposerArtifactDrop({ rows, onAdd }: { rows: readonly ArtifactRow[]; onAdd: AddArtifacts }) {
	const { loading } = useCloudCp();
	const read = useArtifactFileReader();
	const onAddRef = useRef(onAdd);
	onAddRef.current = onAdd;
	// A row goes to onAdd once, however often the reader changes before the composer lets it go.
	const handed = useRef(new WeakSet<ArtifactRow>());
	useEffect(() => {
		// Only a Cloud artifact is read through the Cloud session; any other goes at once,
		// even while that session is still being looked up.
		const waiting = rows.filter((row) => !handed.current.has(row) && !(loading && row.cloud));
		if (waiting.length === 0) return;
		for (const row of waiting) handed.current.add(row);
		onAddRef.current(waiting, read);
	}, [loading, rows, read]);
	return null;
}

/** What the composer's `@` menu calls to attach an artifact it listed. */
export type ComposerArtifactSourceHandle = { attach: (key: string, add: AddArtifacts) => void };

/**
 * The artifacts the composer's `@` menu lists. Mounted only while `@` is open,
 * so a chat that never types `@` never reads them; it hands the ranked list up
 * and keeps the reader that turns a picked one into the file the composer attaches.
 */
export function ComposerArtifactSource({ ref, sessionId, projectId, onCandidates }: {
	ref?: Ref<ComposerArtifactSourceHandle | null>;
	sessionId?: string;
	/** The session's project; undefined for a Scratchpad session. */
	projectId?: string;
	onCandidates: (candidates: readonly ComposerArtifactCandidate[]) => void;
}) {
	const { ranked } = useRankedArtifacts(sessionId, projectId);
	const read = useArtifactFileReader();
	useEffect(() => {
		onCandidates(ranked.map((item) => ({
			key: item.key,
			name: artifactTitle(item.row.name),
			detail: item.groupName,
			artifact: { kind: item.row.kind, path: item.row.path },
		})));
	}, [ranked, onCandidates]);
	useImperativeHandle(ref, () => ({
		attach: (key, add) => {
			const item = ranked.find((candidate) => candidate.key === key);
			if (item) add([item.row], read);
		},
	}), [ranked, read]);
	return null;
}
