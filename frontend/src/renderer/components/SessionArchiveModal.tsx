import {
	startTransition,
	useDeferredValue,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type FocusEvent,
	type KeyboardEvent,
	type MouseEvent,
	type PointerEvent,
	type UIEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { WorkerLabelContext } from "./WorkerLabelContext";
import { useTranslation } from "react-i18next";
import { Search } from "@/components/app-icons";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { agentLabel } from "../lib/agent-options";
import {
	boundedListTarget,
	isListNavigationKey,
	listNavigationTarget,
	measureVisibleRows,
	mountLimitForTarget,
	type ListNavigationKey,
} from "../lib/list-navigation";
import { sessionBranchPresentation } from "../lib/session-branch";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { useRestoreSession } from "../hooks/useRestoreSession";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { prefetchEditorHandoffState } from "../hooks/useEditorHandoff";
import { EmptyState } from "./EmptyState";
import { Button } from "./ui/button";
import { RestoreUnavailableDialog } from "./RestoreUnavailableDialog";
import { CloseButton } from "./ui/close-button";
import { ArchiveSessionRow, type ArchiveRowActions } from "./ArchiveSessionRow";
import { DeleteArchivedSessionDialog, SessionRenameDialog } from "./SessionsBoardAdapters";
import { SessionContextMenuItems } from "./SessionContextMenuItems";
import { CommandBar, CommandDialog, CommandFooter, CommandShortcut, commandInputClassName } from "./ui/command";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";

const isMac = isMacPlatform();
const MOD_KEY = isMac ? "⌘" : "Ctrl";
const BACKSPACE_KEY = isMac ? "⌫" : "Backspace";
/** Rows mounted when the modal opens or the search changes: more than fill its height. */
const PAGE_SIZE = 40;
/**
 * The rest mount a few at a time while the page is idle, up to this many, so
 * scrolling never waits on a mount. Past it, scrolling or arrowing near the end
 * mounts the next page.
 */
const IDLE_BATCH = 20;
const IDLE_LIMIT = 200;
/**
 * The most rows one key press may mount past those already mounted. End in a
 * huge archive stops on the furthest row within it, and pressing End again
 * goes on, so no single update mounts the whole archive.
 */
const MAX_MOUNT_PER_MOVE = 96;
const MENU_PREFETCH_DELAY = 100;
const ROW_CONTROLS = "a[href], button:not(:disabled), input:not(:disabled), [tabindex]";

/** Everything a search can match, lowercased once per session. */
function searchText(session: WorkspaceSession): string {
	return [
		session.title,
		sessionBranchPresentation(session).branch,
		session.workspaceName,
		agentLabel(session.provider),
		session.provider,
		...session.prs.map((pr) => `#${pr.number}`),
	]
		.filter(Boolean)
		.join("\n")
		.toLowerCase();
}

/**
 * The archive: a searchable list of ended sessions in the Cmd+K surface,
 * opened over whatever page is showing (see ArchiveModalHost). Sessions arrive
 * newest first. Restore state lives here, and in-flight restores are dropped
 * when the scope changes, the modal closes or this unmounts, so a late
 * completion cannot navigate after the user left.
 *
 * Keys: the search field keeps focus while Up and Down move one selection
 * through the list, Enter opens, Mod+Enter restores, Mod+Backspace asks to
 * delete, and Tab walks the selected row's own links and buttons. The field
 * is a combobox pointing at the selected row (aria-activedescendant).
 */
export function SessionArchiveModal({
	scope,
	workspaces,
	connected,
	hostId,
	initialQuery,
	loadFailed = false,
	loading = false,
	onCloseAutoFocus,
	onRetry,
	onOpenChange,
	onOpenSession,
	open,
	requestId,
	resetKey,
	sessions,
}: {
	scope?: "workers" | "all";
	workspaces?: readonly WorkspaceSummary[];
	connected: boolean;
	hostId?: string;
	/** The search each request starts from. */
	initialQuery?: string;
	/** The archive's sessions failed to load: an empty list is not an empty archive. */
	loadFailed?: boolean;
	/** The first load is still running: an empty list is not an empty archive yet. */
	loading?: boolean;
	onCloseAutoFocus?: (event: Event) => void;
	onRetry?: () => void;
	onOpenChange: (open: boolean) => void;
	onOpenSession: (session: WorkspaceSession) => void;
	open: boolean;
	/** Changes with every request to open, so each starts from its own search. */
	requestId: number;
	/** The scope; a change, like a new request, drops restore state. */
	resetKey: string;
	sessions: WorkspaceSession[];
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const restoreSessionById = useRestoreSession();
	const title = t(scope === "workers" ? "worker.archived" : scope === "all" ? "column.archive" : "shell.archivedSessions");
	const searchLabel = t(scope === "workers" ? "worker.searchArchive" : scope === "all" ? "archive.searchAll" : "archiveModal.searchPlaceholder");
	const baseId = useId();
	const listboxId = `${baseId}-rows`;
	const rowId = (session: WorkspaceSession) => `${baseId}-row-${session.id}`;
	const [query, setQuery] = useState("");
	const deferredQuery = useDeferredValue(query);
	// One selection, drawn on one row: the arrow keys move it, and so does the
	// pointer, but only when it actually moves (a row scrolling under a still
	// pointer does not take it).
	// Held by session, so a poll that adds or drops rows elsewhere leaves it on
	// the same row; by position only when that row is gone (deleted), so it
	// stays in the same place.
	const [active, setActive] = useState<{ id?: string; index: number }>({ index: 0 });
	const [limit, setLimit] = useState(PAGE_SIZE);
	const [restoringSessionId, setRestoringSessionId] = useState<string | undefined>();
	const [restoreErrors, setRestoreErrors] = useState<Record<string, string>>({});
	const [restoreUnavailableSession, setRestoreUnavailableSession] = useState<WorkspaceSession | undefined>();
	const [deleteTarget, setDeleteTarget] = useState<WorkspaceSession | undefined>();
	const [renameTarget, setRenameTarget] = useState<WorkspaceSession | undefined>();
	const [menuSession, setMenuSession] = useState<WorkspaceSession | undefined>();
	const menuPrefetchRef = useRef<{ id?: string; timer?: ReturnType<typeof setTimeout> }>({});
	const restoreGenerationRef = useRef(0);
	const resetKeyRef = useRef(resetKey);
	resetKeyRef.current = resetKey;
	const bodyRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const scrollerRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const scrollToActiveRef = useRef(false);
	const pointerRef = useRef<{ x: number; y: number } | null>(null);

	// Each request starts from its own search (usually empty) at the newest
	// session, including one that retargets the modal while it is open.
	const [seenRequest, setSeenRequest] = useState<number | null>(null);
	const currentRequest = open ? requestId : null;
	if (currentRequest !== seenRequest) {
		setSeenRequest(currentRequest);
		if (currentRequest !== null) {
			setQuery(initialQuery ?? "");
			setLimit(PAGE_SIZE);
			setActive({ index: 0 });
		}
	}

	// A new scope or a new request (even for the same project) starts clean: a
	// restore begun under the last one must not close or navigate this one.
	useEffect(() => {
		setRestoringSessionId(undefined);
		setRestoreErrors({});
		setRestoreUnavailableSession(undefined);
		setDeleteTarget(undefined);
		setRenameTarget(undefined);
		restoreGenerationRef.current += 1;
	}, [requestId, resetKey]);

	// Closed, the modal no longer stands for where the user is: a restore that
	// finishes later must not take them to its session.
	useEffect(() => {
		if (open) return;
		restoreGenerationRef.current += 1;
		setRestoringSessionId(undefined);
	}, [open]);

	useEffect(() => () => {
		restoreGenerationRef.current += 1;
		clearTimeout(menuPrefetchRef.current.timer);
	}, []);

	// Built only while open: the board re-renders on every workspace poll.
	const index = useMemo(
		() => (open ? sessions.map((session) => ({ session, text: searchText(session) })) : []),
		[open, sessions],
	);
	// A new search mounts its first page again, but only once its results
	// arrive: resetting on the keystroke itself would unmount the mounted rows
	// in the urgent render and then remount them a few at a time.
	const [pagedQuery, setPagedQuery] = useState(deferredQuery);
	if (pagedQuery !== deferredQuery) {
		setPagedQuery(deferredQuery);
		setLimit(PAGE_SIZE);
	}
	const results = useMemo(() => {
		const tokens = deferredQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
		if (tokens.length === 0) return sessions;
		return index.filter((entry) => tokens.every((token) => entry.text.includes(token))).map((entry) => entry.session);
	}, [deferredQuery, index, sessions]);
	// The first page renders with the modal, so it never opens empty.
	const shown = useMemo(() => (results.length > limit ? results.slice(0, limit) : results), [limit, results]);
	const shownRef = useRef(shown);
	shownRef.current = shown;
	// Looked up in all results, not just the mounted ones: a poll that adds
	// sessions above it can push the selected row past the mounted window, and
	// it must stay selected (and get mounted), not hand the selection to
	// whichever row took its place.
	const heldPosition = active.id === undefined ? -1 : results.findIndex((session) => session.id === active.id);
	if (heldPosition >= limit) setLimit(heldPosition + 1 + PAGE_SIZE);
	// An index into `results`; mounted, as `shown` is their first `limit`.
	const activePosition = heldPosition >= 0 ? heldPosition : shown.length === 0 ? -1 : Math.min(active.index, shown.length - 1);
	const activeSession = activePosition >= 0 ? results[activePosition] : undefined;
	// Once the held session is gone from the archive (deleted), the row that
	// took its place becomes the held one, so a later poll that adds sessions
	// above it cannot move the selection. A session the search only hides is
	// still held, and is selected again when the search clears.
	if (heldPosition < 0 && active.id !== undefined && !sessions.some((session) => session.id === active.id)) {
		setActive(activeSession ? { id: activeSession.id, index: activePosition } : { index: active.index });
	}
	const restoreAvailable = connected && restoringSessionId === undefined;
	// One project's archive does not repeat its name on every row.
	const showProject = useMemo(() => new Set(sessions.map((session) => session.workspaceId)).size > 1, [sessions]);
	const canDelete = (session: WorkspaceSession) =>
		// The control plane owns a cloud session's record; this daemon cannot delete it.
		!session.cloud && restoringSessionId !== session.id;
	const activeDeletable = activeSession !== undefined && restoreAvailable && canDelete(activeSession);

	// One page per render: a burst of scroll events must not mount several.
	const growingRef = useRef(false);
	useEffect(() => {
		growingRef.current = false;
	}, [limit, results]);
	const showMore = () => {
		if (growingRef.current || limit >= results.length) return;
		growingRef.current = true;
		startTransition(() => setLimit((current) => current + PAGE_SIZE));
	};

	useEffect(() => {
		if (!open || limit >= Math.min(results.length, IDLE_LIMIT)) return;
		const grow = () => setLimit((current) => current + IDLE_BATCH);
		if (typeof requestIdleCallback !== "function") {
			const timer = setTimeout(grow, 50);
			return () => clearTimeout(timer);
		}
		const handle = requestIdleCallback(grow, { timeout: 500 });
		return () => cancelIdleCallback(handle);
	}, [limit, open, results.length]);

	// A key that moved the selection brings its row into view, the least
	// distance and at once (no smooth scroll to wait out between presses).
	useLayoutEffect(() => {
		if (!scrollToActiveRef.current || !activeSession) return;
		const row = document.getElementById(rowId(activeSession));
		if (!row) return;
		scrollToActiveRef.current = false;
		row.scrollIntoView({ block: "nearest", inline: "nearest" });
	});

	// A focused control can unmount with its row or when the selection moves; hand focus back to the search.
	useEffect(() => {
		if (!open || deleteTarget || renameTarget || restoreUnavailableSession) return;
		const body = bodyRef.current;
		const focused = document.activeElement;
		if (!body) return;
		if (!focused || focused === document.body || (focused !== body && focused.contains(body))) inputRef.current?.focus();
	}, [activeSession?.id, deleteTarget, open, renameTarget, restoreUnavailableSession, shown]);

	const openSession = (session: WorkspaceSession) => {
		onOpenChange(false);
		onOpenSession(session);
	};

	const restore = async (session: WorkspaceSession) => {
		// A session that moved to Orchestrator Cloud continues there.
		if (!restoreAvailable || session.movedTo || session.cloud?.movedAway) return;
		const scope = resetKeyRef.current;
		const generation = restoreGenerationRef.current;
		const stillHere = () => generation === restoreGenerationRef.current && resetKeyRef.current === scope;
		setRestoringSessionId(session.id);
		setRestoreErrors((current) => {
			const next = { ...current };
			delete next[session.id];
			return next;
		});
		try {
			const result = await restoreSessionById(session.id, hostId);
			if (!stillHere()) return;
			if (result.status === "success") {
				onOpenChange(false);
				void navigate(sessionNavigateTarget(session.workspaceId, session.id, hostId));
				return;
			}
			if (result.status === "not_resumable") {
				setRestoreUnavailableSession(session);
				return;
			}
			setRestoreErrors((current) => ({ ...current, [session.id]: result.message }));
		} finally {
			if (stillHere()) setRestoringSessionId(undefined);
		}
	};

	const selectSession = (session: WorkspaceSession) => {
		const position = shownRef.current.findIndex((candidate) => candidate.id === session.id);
		if (position >= 0) setActive({ id: session.id, index: position });
	};

	// Cells get one stable set of callbacks that always reach the latest state,
	// so a row re-renders only when its own data or its selection changes.
	const actionsRef = useRef({ openSession, restore, requestDelete: setDeleteTarget, select: selectSession });
	actionsRef.current = { openSession, restore, requestDelete: setDeleteTarget, select: selectSession };
	const actions = useMemo<ArchiveRowActions>(() => ({
		open: (session) => actionsRef.current.openSession(session),
		restore: (session) => void actionsRef.current.restore(session),
		requestDelete: (session) => actionsRef.current.requestDelete(session),
		select: (session) => actionsRef.current.select(session),
	}), []);

	/** Moves the selection through all results, mounting what the move reaches. */
	const move = (key: ListNavigationKey) => {
		if (activePosition < 0) return;
		// Only a page key needs the rows' laid-out heights.
		const pageRows = key === "PageUp" || key === "PageDown"
			? measureVisibleRows(scrollerRef.current, listRef.current, activePosition, key === "PageUp" ? -1 : 1)
			: 1;
		const target = boundedListTarget(
			listNavigationTarget(key, activePosition, results.length, pageRows),
			shown.length,
			MAX_MOUNT_PER_MOVE,
		);
		if (target < 0) return;
		// Onto or near the last mounted row: mount up to the target and a page
		// past it in this same render, so the selection never waits for a row;
		// the page past it fits the same per-press budget.
		if (target >= shown.length - 1) {
			const mountLimit = mountLimitForTarget(target, shown.length, PAGE_SIZE, MAX_MOUNT_PER_MOVE);
			setLimit((current) => Math.max(current, mountLimit));
		}
		scrollToActiveRef.current = true;
		setActive({ id: results[target]?.id, index: target });
	};

	/**
	 * Tab goes from the search into the selected row's controls (PR links,
	 * restore, delete), on to the close button and back to the
	 * search; Shift+Tab walks it backwards.
	 */
	const cycleFocus = (event: KeyboardEvent<HTMLDivElement>, target: HTMLElement) => {
		const input = inputRef.current;
		const close = closeRef.current;
		if (!input) return;
		const row = target.closest<HTMLElement>("[data-archive-session]")
			?? (activeSession ? document.getElementById(rowId(activeSession)) : null);
		const controls = row
			? Array.from(row.querySelectorAll<HTMLElement>(ROW_CONTROLS)).filter((element) => element.tabIndex >= 0)
			: [];
		const order = [input, ...controls, ...(close ? [close] : [])];
		const position = order.indexOf(target);
		if (position < 0) return;
		// The dialog's focus trap also handles Tab, ignoring preventDefault: on
		// the dialog's last (or first) tabbable element it would wrap focus away
		// from where this put it.
		event.preventDefault();
		event.stopPropagation();
		const step = event.shiftKey ? -1 : 1;
		order[(position + step + order.length) % order.length]?.focus();
	};

	const onBodyKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const target = event.target;
		// A row's menus and dialogs portal out but bubble here through React;
		// their keys are their own.
		if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return;
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		const input = inputRef.current;
		const fromInput = target === input;
		const fromRow = !fromInput && Boolean(listRef.current?.contains(target));
		const mod = isMac ? event.metaKey : event.ctrlKey;
		const plain = !event.altKey && !event.ctrlKey && !event.metaKey;

		if (event.key === "Tab") {
			if (plain) cycleFocus(event, target);
			return;
		}
		if (isListNavigationKey(event.key)) {
			// Left and Right, and modified keys, stay the field's text editing.
			if (!plain || event.shiftKey || !(fromInput || fromRow)) return;
			event.preventDefault();
			move(event.key);
			if (fromRow) input?.focus();
			return;
		}
		if (event.key === "Enter") {
			// On a row's own button, Enter is that button's.
			if (!fromInput || !activeSession || event.shiftKey || event.altKey) return;
			event.preventDefault();
			if (mod) void restore(activeSession);
			else openSession(activeSession);
			return;
		}
		if (event.key === "Backspace" && mod && !event.shiftKey && !event.altKey) {
			if (!(fromInput || fromRow) || !activeSession || !activeDeletable) return;
			// In the search it is still text editing while there is text before
			// the caret to delete; it asks to delete the row only from there on.
			if (fromInput && input && (input.selectionStart !== 0 || input.selectionEnd !== 0)) return;
			event.preventDefault();
			setDeleteTarget(activeSession);
			return;
		}
		// Typing while a row's control has focus goes back to the search.
		if (fromRow && plain && event.key.length === 1 && event.key !== " ") input?.focus();
	};

	const rowSessionAt = (target: EventTarget, list: HTMLElement) => {
		if (!(target instanceof Element) || !list.contains(target)) return undefined;
		const sessionId = target.closest<HTMLElement>("[data-archive-session]")?.dataset.archiveSession;
		return sessionId ? shownRef.current.find((session) => session.id === sessionId) : undefined;
	};

	const prefetchMenu = (session: WorkspaceSession | undefined) => {
		if (session) prefetchEditorHandoffState(queryClient, session);
	};
	const prefetchMenuOnRest = (session: WorkspaceSession | undefined) => {
		const pending = menuPrefetchRef.current;
		if (pending.id === session?.id) return;
		clearTimeout(pending.timer);
		menuPrefetchRef.current = session
			? { id: session.id, timer: setTimeout(() => prefetchMenu(session), MENU_PREFETCH_DELAY) }
			: {};
	};

	const onListContextMenu = (event: MouseEvent<HTMLElement>) => {
		const session = rowSessionAt(event.target, event.currentTarget);
		if (!session) {
			event.preventDefault();
			return;
		}
		prefetchMenu(session);
		setMenuSession(session);
	};

	const onListPointerDownCapture = (event: PointerEvent<HTMLDivElement>) => {
		const session = rowSessionAt(event.target, event.currentTarget);
		prefetchMenu(session);
		// Radix opens the menu on a touch or pen long press without a contextmenu event.
		if (event.pointerType !== "mouse") setMenuSession(session);
	};

	const onListPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		const last = pointerRef.current;
		if (last && last.x === event.clientX && last.y === event.clientY) return;
		pointerRef.current = { x: event.clientX, y: event.clientY };
		const session = rowSessionAt(event.target, event.currentTarget);
		prefetchMenuOnRest(session);
		if (!session || session.id === activeSession?.id) return;
		const position = shown.findIndex((candidate) => candidate.id === session.id);
		if (position >= 0) setActive({ id: session.id, index: position });
	};

	// A press on a row's body (not its controls) keeps focus in the search, so
	// typing still filters after a click that does not open anything.
	const onListMouseDown = (event: MouseEvent<HTMLDivElement>) => {
		if (event.button !== 0 || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
		if (event.target.closest("a, button, input")) return;
		event.preventDefault();
	};

	const onListScroll = (event: UIEvent<HTMLDivElement>) => {
		const list = event.currentTarget;
		if (list.scrollTop + list.clientHeight >= list.scrollHeight - 240) showMore();
	};

	return (
		<WorkerLabelContext.Provider value={scope === "workers" || workspaces || false}>
			<CommandDialog
				telemetrySurface="archive_modal"
				plain
				open={open}
				onOpenChange={onOpenChange}
				title={title}
				description={searchLabel}
				contentProps={onCloseAutoFocus ? { onCloseAutoFocus } : undefined}
			>
				<div className="contents" onKeyDown={onBodyKeyDown} ref={bodyRef}>
					<CommandBar>
						<Search className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />
						<input
							aria-activedescendant={activeSession ? rowId(activeSession) : undefined}
							aria-autocomplete="list"
							aria-controls={listboxId}
							aria-expanded={true}
							aria-haspopup="grid"
							aria-label={searchLabel}
							autoComplete="off"
							autoCorrect="off"
							autoFocus
							className={commandInputClassName}
							data-slot="command-input"
							onChange={(event) => {
								setQuery(event.target.value);
								// A new search starts at its first result.
								setActive({ index: 0 });
								scrollToActiveRef.current = true;
							}}
							placeholder={searchLabel}
							ref={inputRef}
							role="combobox"
							spellCheck={false}
							type="text"
							value={query}
						/>
						<CloseButton
							aria-label={t("command.close")}
							className="-my-1 -mr-1.5"
							onClick={() => onOpenChange(false)}
							ref={closeRef}
							size="icon-sm"
						/>
					</CommandBar>
					<div
						className={cn(
							"h-[calc(72vh-6rem)] scrollbar-none scroll-py-1.5 overflow-y-auto overflow-x-hidden overscroll-contain pb-1.5 outline-none",
							sessions.length === 0 && "flex flex-col",
						)}
						data-slot="command-list"
						onScroll={onListScroll}
						ref={scrollerRef}
					>
						{sessions.length === 0 && loadFailed ? (
							<EmptyState
								actions={onRetry ? <Button onClick={onRetry} size="sm" type="button" variant="secondary">{t("archiveModal.retry")}</Button> : undefined}
								className="flex-1 justify-center px-[var(--size-command-pad-x)] pb-empty-offset-y"
								role="alert"
								title={t(scope === "workers" ? "worker.loadArchive" : scope === "all" ? "archive.loadAllFailed" : "archiveModal.loadFailed")}
							/>
						) : sessions.length === 0 && loading ? (
							<p className="flex flex-1 items-center justify-center pb-empty-offset-y text-control text-muted-foreground" role="status">{t("common.loading")}</p>
						) : sessions.length === 0 ? (
							<EmptyState
								className="flex-1 justify-center px-[var(--size-command-pad-x)] pb-empty-offset-y"
								description={scope ? undefined : t("archiveModal.emptyDescription")}
								scene="archive"
								title={t(scope === "workers" ? "worker.emptyArchive" : scope === "all" ? "archive.emptyAll" : "archiveModal.empty")}
							/>
						) : shown.length === 0 ? (
							<div className="px-[var(--size-command-pad-x)] py-8 text-center text-control text-muted-foreground" role="status">
								{t("command.noResults")}
							</div>
						) : null}
						{/* Always this tall, however few rows there are, so the modal keeps
						    one size while searching. One right-click menu serves the whole
						    list, for the row it opened on. */}
						<ContextMenu>
							<ContextMenuTrigger asChild onContextMenu={onListContextMenu}>
								<div
									aria-label={title}
									id={listboxId}
									onFocusCapture={(event: FocusEvent<HTMLDivElement>) => prefetchMenu(rowSessionAt(event.target, event.currentTarget))}
									onMouseDown={onListMouseDown}
									onPointerDownCapture={onListPointerDownCapture}
									onPointerLeave={() => prefetchMenuOnRest(undefined)}
									onPointerMove={onListPointerMove}
									ref={listRef}
									role="grid"
								>
									{shown.map((session) => (
										<ArchiveSessionRow
											key={session.id}
											actions={actions}
											active={session.id === activeSession?.id}
											deletable={canDelete(session)}
											id={rowId(session)}
											restoreDisabled={!restoreAvailable}
											restoreError={restoreErrors[session.id]}
											restoring={restoringSessionId === session.id}
											session={session}
											showProject={showProject}
										/>
									))}
								</div>
							</ContextMenuTrigger>
							{menuSession ? (
								<ContextMenuContent className="w-48">
									<SessionContextMenuItems onRename={() => setRenameTarget(menuSession)} session={menuSession} />
								</ContextMenuContent>
							) : null}
						</ContextMenu>
					</div>
					<CommandFooter aria-hidden="true">
						{sessions.length > 0 ? <FooterHint keys={["↑↓"]} label={t("command.navigate")} /> : null}
						{activeSession ? <FooterHint keys={["Enter"]} label={t("command.open")} /> : null}
						{activeSession && restoreAvailable ? (
							<FooterHint keys={[MOD_KEY, "Enter"]} label={t("archiveModal.restore")} />
						) : null}
						{activeDeletable ? <FooterHint keys={[MOD_KEY, BACKSPACE_KEY]} label={t("deleteSession.confirm")} /> : null}
						<FooterHint keys={["Esc"]} label={t("command.close")} />
					</CommandFooter>
				</div>
			</CommandDialog>
			{/* Outside the list: portals bubble React events up the React tree, and
			    these dialogs' keys must not reach the list's handler. */}
			{deleteTarget ? (
				<DeleteArchivedSessionDialog
					onOpenChange={(next) => {
						if (!next) setDeleteTarget(undefined);
					}}
					open={true}
					session={deleteTarget}
				/>
			) : null}
			{renameTarget ? (
				<SessionRenameDialog
					onOpenChange={(next) => {
						if (!next) setRenameTarget(undefined);
					}}
					open={true}
					session={renameTarget}
				/>
			) : null}
			{restoreUnavailableSession ? (
				<RestoreUnavailableDialog
					open={true}
					session={restoreUnavailableSession}
					hostId={hostId}
					onOpenChange={(next) => {
						if (!next) setRestoreUnavailableSession(undefined);
					}}
					onRecreated={async () => {
						await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
					}}
				/>
			) : null}
		</WorkerLabelContext.Provider>
	);
}

function FooterHint({ keys, label }: { keys: readonly string[]; label: string }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5">
			<CommandShortcut keys={keys} variant="caps" />
			<span>{label}</span>
		</span>
	);
}
