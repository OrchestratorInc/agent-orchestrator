import { useQueryClient } from "@tanstack/react-query";
import { DndContext, pointerWithin, useDroppable, type ClientRect, type CollisionDetection, type KeyboardCoordinateGetter, type UniqueIdentifier } from "@dnd-kit/core";
import { SortableContext, useSortable } from "@dnd-kit/sortable";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Folder, FolderOpen, FolderPlus, MoreHorizontal, Pencil, Pin, Trash2 } from "@/components/app-icons";
import { createFolder, deleteFolder, folderOfSession, moveSessionToFolder, renameFolder, useProjectFolders, type FolderScope, type ListedFolder } from "../hooks/useSessionFolders";
import { usePinSession, useUnpinSession } from "../hooks/usePinSession";
import { KEYBOARD_SENSOR_OPTIONS, REORDER_ACCESSIBILITY, usePostDragClickGuard, useReorderSensors } from "../hooks/useRowReorder";
import { setSessionPreviewDragSuppressed } from "../hooks/useSessionPreviewHover";
import { useLatestCallback } from "../hooks/useStable";
import { useTitleMarquee } from "../hooks/useTitleMarquee";
import { apiErrorMessage } from "../lib/api-client";
import { cloudHostOrg, sessionUiKey } from "../lib/hosts";
import type { SessionRowIndicator } from "../lib/session-presentation";
import { dropZoneAt, folderDropZones, groupEndDropId, isPinnedWorker, sessionDropZones, type DropGroup, type PlaceSession, type SessionSlot } from "../lib/sidebar-order";
import { cn } from "../lib/utils";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "./menu-model";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { SessionContextMenuItems, type SessionMenuOptions } from "./SessionContextMenuItems";
import { SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";
import { SessionStatusDot } from "./SessionRowStatus";
import { SortableDropLine, type SortableDropOrder } from "./SortableDropLine";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";

const MAX_FOLDER_NAME_LENGTH = 80;
const FOLDER_TOGGLE_REPEAT_MS = 800;
const FOLDER_DOUBLE_CLICK_SLOP_PX = 6;

/** Marks the row a dragged session would land in. */
export function DropOutline() {
	return <span aria-hidden="true" className="pointer-events-none absolute inset-0 z-1 rounded-lg outline-1 -outline-offset-1 outline-sidebar-ring" />;
}

/** The project whose folders take the session rows below; null where rows have no folders. */
export const FolderScopeContext = createContext<FolderScope | null>(null);

/** Returning focus to a closing menu's trigger would blur the new folder's name field and end the edit. */
export function keepFocusWhileNamingFolder(event: Event) {
	const { editingFolderId, folderDraft } = useSidebarViewStore.getState();
	if (editingFolderId || folderDraft) event.preventDefault();
}

export function SessionRowMenuItems({ session, ...options }: { session: WorkspaceSession } & Omit<SessionMenuOptions, "beforeArchive">) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const scope = useContext(FolderScopeContext);
	const folders = useProjectFolders(Boolean(session.cloud) === Boolean(cloudHostOrg(scope?.hostId)) ? scope : null);
	const setFolderDraft = useSidebarViewStore((state) => state.setFolderDraft);
	const key = sessionUiKey(session.id, session.hostId);
	const current = folders?.find((folder) => folder.sessionKeys.includes(key));
	const beforeArchive: MenuEntry[] = !scope || !folders ? [] : [
		{ kind: "separator", id: "session-folder-sep" },
		{
			kind: "submenu",
			id: "session-move-to-folder",
			icon: <Folder aria-hidden="true" />,
			label: t("shell.moveToFolder"),
			items: [
				...folders.map((folder): MenuEntry => ({
					kind: "item",
					id: `session-folder-${folder.id}`,
					icon: <Folder aria-hidden="true" />,
					label: folder.name,
					disabled: folder === current,
					onSelect: () => void moveSessionToFolder(queryClient, scope, key, folder.id),
				})),
				{ kind: "separator", id: "session-folder-new-sep" },
				{
					kind: "item",
					id: "session-folder-new",
					icon: <FolderPlus aria-hidden="true" />,
					label: t("shell.newFolder"),
					onSelect: () => setFolderDraft({ scopeKey: scope.key, sessionKeys: [key] }),
				},
			],
		},
		...(current ? [{
			kind: "item" as const,
			id: "session-remove-from-folder",
			icon: <FolderOpen aria-hidden="true" />,
			label: t("shell.removeFromFolder"),
			onSelect: () => void moveSessionToFolder(queryClient, scope, key, null),
		}] : []),
	];
	return <SessionContextMenuItems beforeArchive={beforeArchive} session={session} {...options} />;
}

/**
 * What a collapsed folder's row says about the sessions it hides: how many wait on the user and whether any works,
 * else the one session that asks the most of them (`marker`).
 */
export type FolderSignal = {
	label: string;
	urgent: boolean;
	waiting: number;
	working: "working" | "fixing_ci" | null;
	marker: { indicator: SessionRowIndicator | null; session: WorkspaceSession } | null;
};

function FolderSignalMarks({ signal }: { signal: FolderSignal }) {
	if (signal.marker) return <SessionStatusDot indicator={signal.marker.indicator} session={signal.marker.session} />;
	return (
		<span aria-hidden="true" className="relative z-1 inline-flex shrink-0 items-center gap-1.5 px-1.5" data-folder-marks="">
			{signal.waiting > 0 ? (
				<span className="inline-flex items-center gap-0.5" data-folder-waiting="">
					<SessionMarkerIcon marker="input" />
					<span className="text-caption tabular-nums text-status-in-review">{signal.waiting}</span>
				</span>
			) : null}
			{signal.working ? <SessionActivityGlyph state={signal.working} /> : null}
		</span>
	);
}

/** `builtIn` is the list's Pinned folder: it lists pinned sessions and cannot be renamed, deleted or dragged. */
export function SidebarFolderRow({ scope, folder, count, containsActive, dropOver, detailed, signal, flat = false, builtIn = false, consumeDragClick, children }: {
	scope: FolderScope;
	folder: ListedFolder;
	count: number;
	containsActive: boolean;
	dropOver: boolean;
	detailed: boolean;
	signal: FolderSignal | null;
	flat?: boolean;
	builtIn?: boolean;
	/** True for the click a drop of this folder leaves behind, which must not fold it. */
	consumeDragClick?: (id: string) => boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({
		animateLayoutChanges: noLayoutAnimation,
		disabled: { draggable: builtIn, droppable: false },
		id: folder.id,
	});
	return (
		<li
			className={cn(!flat && "sidebar-tree-item", detailed && "my-0.5", isDragging && "opacity-60")}
			data-dragging={isDragging ? "true" : undefined}
			data-drop-over={dropOver ? "" : undefined}
			data-sidebar-folder={builtIn ? "pinned" : folder.id}
			data-slot="sidebar-menu-sub-item"
			ref={setNodeRef}
		>
			<FolderHeader builtIn={builtIn} drag={builtIn ? null : { attributes, listeners, setActivatorNodeRef, consumeClick: () => consumeDragClick?.(folder.id) === true }} count={count} folder={folder} dropOver={dropOver} highlighted={dropOver || (folder.collapsed && containsActive)} scope={scope} signal={signal} />
			{folder.collapsed ? null : count > 0 ? (
				<ul aria-label={folder.name} className="sidebar-tree-nested flex min-w-0 flex-col gap-0.5 pt-0.5" data-slot="sidebar-menu-sub">
					{children}
				</ul>
			) : (
				<p className="py-1 pl-7 text-caption text-passive">{t("shell.emptyFolder")}</p>
			)}
		</li>
	);
}

function FolderNameField({ initialName, onCancel, onSave, readOnly = false }: {
	initialName: string;
	readOnly?: boolean;
	/** `byKeyboard` when Enter or Escape ended the edit, so focus should go back to the list; a blur keeps it where it went. */
	onCancel: (byKeyboard: boolean) => void;
	/** `byKeyboard` when Enter ended the edit, so focus should stay on the folder. */
	onSave: (name: string, byKeyboard: boolean) => void;
}) {
	const { t } = useTranslation();
	const endedBy = useRef<"Enter" | "Escape" | null>(null);
	return (
		<div className="group/nav-row relative flex h-8 w-full items-center gap-1.5 rounded-lg pl-2 pr-1 text-sm text-foreground [&_svg]:size-icon-sm" data-folder-header="">
			<NavRowHighlight active />
			<FolderOpen aria-hidden="true" className="relative z-1 shrink-0" />
			<input
				aria-label={t("shell.folderName")}
				autoFocus
				className="relative z-1 h-full min-w-0 flex-1 appearance-none border-0 bg-transparent! p-0 text-sm text-foreground outline-none ring-0 focus:outline-none focus:ring-0"
				defaultValue={initialName}
				maxLength={MAX_FOLDER_NAME_LENGTH}
				readOnly={readOnly}
				onBlur={(event) => {
					const name = event.currentTarget.value.trim();
					if (!name || endedBy.current === "Escape") onCancel(endedBy.current !== null);
					else onSave(name, endedBy.current === "Enter");
				}}
				onFocus={(event) => event.currentTarget.select()}
				onKeyDown={(event) => {
					if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
					event.preventDefault();
					event.stopPropagation();
					endedBy.current = event.key;
					event.currentTarget.blur();
				}}
			/>
		</div>
	);
}

/** The row that names a new folder, which is made once it has a name. */
export function FolderDraftRow({ scope, folders, projectRef, detailed, flat = false }: { scope: FolderScope; folders: readonly ListedFolder[]; projectRef: RefObject<HTMLElement | null>; detailed: boolean; flat?: boolean }) {
	const { t } = useTranslation();
	const home = useContext(FolderHomeContext);
	const queryClient = useQueryClient();
	const saving = useRef<unknown>(null);
	const [savingDraft, setSavingDraft] = useState<unknown>(null);
	const draft = useSidebarViewStore((state) => (state.folderDraft?.scopeKey === scope.key ? state.folderDraft : null));
	const setFolderDraft = useSidebarViewStore((state) => state.setFolderDraft);
	if (!draft) return null;
	const taken = new Set(folders.map((folder) => folder.name.toLowerCase()));
	let name = t("shell.newFolder");
	for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${t("shell.newFolder")} ${n}`;
	const close = () => {
		if (useSidebarViewStore.getState().folderDraft === draft) setFolderDraft(null);
	};
	return (
		<li className={cn(!flat && "sidebar-tree-item", detailed && "my-0.5")} data-sidebar-folder="draft" data-slot="sidebar-menu-sub-item">
			<FolderNameField
				initialName={name}
				readOnly={savingDraft === draft}
				onCancel={(byKeyboard) => {
					close();
					if (byKeyboard) focusHome(projectRef.current, home);
				}}
				onSave={(saved, byKeyboard) => {
					if (saving.current === draft) return;
					saving.current = draft;
					setSavingDraft(draft);
					void createFolder(queryClient, scope, saved, draft.sessionKeys).then((id) => {
						if (saving.current === draft) saving.current = null;
						setSavingDraft((current: unknown) => (current === draft ? null : current));
						close();
						if (id && byKeyboard) requestAnimationFrame(() => projectRef.current?.querySelector<HTMLElement>(`[data-sidebar-folder="${id}"] button`)?.focus());
					});
				}}
			/>
		</li>
	);
}

/** The header a list without an orchestrator row returns focus to, and drops on to take a session out of its folder. */
export const FolderHomeContext = createContext<RefObject<HTMLElement | null> | null>(null);

function focusHome(group: Element | null | undefined, home: RefObject<HTMLElement | null> | null) {
	requestAnimationFrame(() => (home ? home.current?.querySelector<HTMLElement>("button") : group?.querySelector<HTMLElement>("[data-orchestrator-open]"))?.focus());
}

type FolderDrag = Pick<ReturnType<typeof useSortable>, "attributes" | "listeners" | "setActivatorNodeRef"> & { consumeClick: () => boolean };

function FolderHeader({ scope, folder, count, dropOver, highlighted, signal, builtIn, drag }: {
	builtIn: boolean;
	drag: FolderDrag | null;
	scope: FolderScope;
	folder: ListedFolder;
	count: number;
	dropOver: boolean;
	highlighted: boolean;
	signal: FolderSignal | null;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const home = useContext(FolderHomeContext);
	const editing = useSidebarViewStore((state) => state.editingFolderId === folder.id);
	const setEditingFolderId = useSidebarViewStore((state) => state.setEditingFolderId);
	const setFolderCollapsed = useSidebarViewStore((state) => state.setFolderCollapsed);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const refocusRef = useRef(false);
	const lastToggleRef = useRef<{ at: number; x: number; y: number; collapsedBefore: boolean; nameClickAfterPause: boolean } | null>(null);
	const { boxRef: nameRef, textRef: nameTrackRef } = useTitleMarquee();
	useEffect(() => {
		if (editing || !refocusRef.current) return;
		refocusRef.current = false;
		buttonRef.current?.focus();
	}, [editing]);
	const beginRename = () => setEditingFolderId(folder.id);

	if (editing) {
		return (
			<FolderNameField
				initialName={folder.name}
				onCancel={(byKeyboard) => {
					refocusRef.current = byKeyboard;
					setEditingFolderId(null);
				}}
				onSave={(name, byKeyboard) => {
					refocusRef.current = byKeyboard;
					if (name !== folder.name) void renameFolder(queryClient, scope, folder.id, name);
					setEditingFolderId(null);
				}}
			/>
		);
	}

	const entries: MenuEntry[] = [
		{ kind: "item", id: "folder-rename", icon: <Pencil aria-hidden="true" />, label: t("shell.renameFolder"), shortcut: "F2", onSelect: beginRename },
		{ kind: "separator", id: "folder-delete-sep" },
		{
			kind: "item",
			id: "folder-delete",
			icon: <Trash2 aria-hidden="true" />,
			label: t("shell.deleteFolder"),
			destructive: true,
			onSelect: () => {
				const project = buttonRef.current?.closest("[data-orchestrator-group]");
				void deleteFolder(queryClient, scope, folder.id);
				setFolderCollapsed(folder.id, false);
				focusHome(project, home);
			},
		},
	];
	const Icon = builtIn ? Pin : folder.collapsed ? Folder : FolderOpen;
	const row = (
		<div
			className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "group/folder group/session-row flex h-8 w-full items-center rounded-lg text-sm hover:text-foreground", highlighted || signal?.urgent ? "text-foreground" : "text-muted-foreground")}
			data-folder-header=""
			data-marquee-ready=""
		>
			<NavRowHighlight active={highlighted} />
			{dropOver ? <DropOutline /> : null}
			<Pressable
				{...drag?.attributes}
				{...drag?.listeners}
				aria-expanded={!folder.collapsed}
				aria-keyshortcuts={builtIn ? undefined : "F2"}
				aria-label={[folder.name, folder.collapsed ? String(count) : "", signal?.label].filter(Boolean).join(", ")}
				className={cn(
					"relative z-1 flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-2 pr-2 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring [&_svg]:size-icon-sm",
					!builtIn && "group-hover/folder:pr-sidebar-project-actions-single [[data-folder-header]:has(>span>[data-state=open])>&]:pr-sidebar-project-actions-single",
				)}
				data-telemetry-id="sidebar.folder_toggle"
				onClick={(event) => {
					if (drag?.consumeClick()) return;
					if (builtIn) {
						setFolderCollapsed(folder.id, !folder.collapsed);
						return;
					}
					const onName = event.target instanceof Element && event.target.closest("[data-folder-name]") !== null;
					const last = lastToggleRef.current;
					const sameSpot = last !== null && Math.abs(event.clientX - last.x) <= FOLDER_DOUBLE_CLICK_SLOP_PX && Math.abs(event.clientY - last.y) <= FOLDER_DOUBLE_CLICK_SLOP_PX;
					if (event.detail === 2 && sameSpot && last?.nameClickAfterPause) {
						lastToggleRef.current = null;
						setFolderCollapsed(folder.id, last.collapsedBefore);
						beginRename();
						return;
					}
					const at = event.timeStamp;
					lastToggleRef.current = {
						at,
						x: event.clientX,
						y: event.clientY,
						collapsedBefore: folder.collapsed,
						nameClickAfterPause: event.detail === 1 && onName && (!last || at - last.at > FOLDER_TOGGLE_REPEAT_MS),
					};
					setFolderCollapsed(folder.id, !folder.collapsed);
				}}
				onKeyDown={(event) => {
					drag?.listeners?.onKeyDown?.(event);
					if (builtIn || event.key !== "F2") return;
					event.preventDefault();
					beginRename();
				}}
				ref={(node) => {
					buttonRef.current = node;
					drag?.setActivatorNodeRef(node);
				}}
				type="button"
			>
				<Icon aria-hidden="true" className="shrink-0" />
				<span className="session-title min-w-0" data-folder-name="" ref={nameRef}>
					<span className="session-title-track" ref={nameTrackRef}>{folder.name}</span>
				</span>
				{folder.collapsed ? (
					<span className={cn("ml-auto inline-flex shrink-0 items-center", !builtIn && "group-hover/folder:hidden [[data-folder-header]:has(>span>[data-state=open])>button>&]:hidden")} data-folder-summary="">
						{signal ? <FolderSignalMarks signal={signal} /> : null}
						<span className="text-caption tabular-nums text-muted-foreground">{count}</span>
					</span>
				) : null}
			</Pressable>
			{builtIn ? null : (
				<span className="absolute inset-y-0 right-1 z-1 inline-flex items-center opacity-0 group-hover/folder:opacity-100 has-[:focus-visible]:opacity-100 has-[[data-state=open]]:opacity-100">
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								aria-label={t("shell.folderActions", { name: folder.name })}
								// oxlint-disable-next-line shadcn/no-restyle -- sidebar row-action classes keep the button's corner concentric with its row and match SidebarV2's 14px row icons
								className="sidebar-icon-action [&_svg]:size-icon-sm"
								data-telemetry-id="sidebar.folder_menu"
								size="icon-xs"
								type="button"
								variant="quiet"
							>
								<MoreHorizontal aria-hidden="true" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="min-w-40" onCloseAutoFocus={keepFocusWhileNamingFolder}>
							<MenuKitContext.Provider value={dropdownMenuKit}>
								<MenuEntries entries={entries} />
							</MenuKitContext.Provider>
						</DropdownMenuContent>
					</DropdownMenu>
				</span>
			)}
		</div>
	);
	if (builtIn) return row;
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40" onCloseAutoFocus={keepFocusWhileNamingFolder}>
				<MenuEntries entries={entries} />
			</ContextMenuContent>
		</ContextMenu>
	);
}

const fileable = () => true;

/** `placed`: the session was dragged to another spot in `home` while this drop was still being saved. */
type PendingDrop = { home: string; done: Promise<unknown>; placed?: boolean };
// Outside the list, so a drop still being saved survives the list folding away and remounting.
const pendingDrops = new Map<string, PendingDrop>();

/** Runs a session's drops one after another. One that only files skips after a failed one, which already said so. */
function queueDrop(sessionKey: string, home: string, run: () => Promise<unknown>, skipAfterFailure: boolean): Promise<unknown> {
	const before = pendingDrops.get(sessionKey)?.done;
	const done = !before ? run() : skipAfterFailure ? before.then(run, () => undefined) : before.catch(() => undefined).then(run);
	const drop: PendingDrop = { home, done };
	pendingDrops.set(sessionKey, drop);
	void done.catch(() => undefined).then(() => {
		if (pendingDrops.get(sessionKey) === drop) pendingDrops.delete(sessionKey);
	});
	return done;
}

/** The drop target for "no folder": everywhere in the project that is not a folder. */
export const PROJECT_ROOT_DROP_ID = "project-root";
export const FOLDER_HOME_DROP_ID = "project-root-home";
// dnd-kit would read out raw session ids.
const SILENT_DRAG = { ...REORDER_ACCESSIBILITY, announcements: { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined } };
const DRAG_AUTO_SCROLL = { canScroll: (element: Element) => element.matches("[data-sidebar-section-scroller]") };
const noDisplacement = () => null;
const noLayoutAnimation = () => false;

/** Where a dragged session goes: a folder, Pinned or the root, and the row it lands beside there, if any. */
type SessionDrop = { home: string; slot: SessionSlot | null };

/** A dragged session's landing slot as the order change SortableDropLine draws its line from. */
function slotOrder(key: string, slot: SessionSlot | null) {
	if (!slot) return { ids: [], next: null };
	return slot.edge === "before" ? { ids: [slot.id, key], next: [key, slot.id] } : { ids: [key, slot.id], next: [slot.id, key] };
}

function ProjectRootDrop({ id, projectRef }: { id: string; projectRef: RefObject<HTMLElement | null> }) {
	const { setNodeRef } = useDroppable({ id });
	useEffect(() => {
		setNodeRef(projectRef.current);
		return () => setNodeRef(null);
	}, [projectRef, setNodeRef]);
	return null;
}

/**
 * Drags sessions within and between one list's folders, and the folders among themselves. A line between rows places the
 * session there; a lit folder files it. `children` gets whether a drag is on, and the folder that would take the drop.
 * Dropping in the Pinned folder pins a session; dragging a pinned one anywhere else unpins it and files it where it landed.
 * A session `canFile` refuses (another computer's or a Cloud one) is only ever unpinned, or moved within its own group.
 */
export function ProjectFolderDrag({ scope, folders, arranged, pinnedFolderId, sessionOf, canFile = fileable, projectRef, onPlace, onRootOver, children }: {
	scope: FolderScope;
	folders: readonly ListedFolder[];
	/** `lifted` rows show above the folders: they drag like any other, but nothing drops among them. */
	arranged: { lifted?: readonly { key: string }[]; pinned: readonly { key: string }[]; folders: readonly { folder: { id: string }; entries: readonly { key: string }[] }[]; rest: readonly { key: string }[] };
	pinnedFolderId: string;
	sessionOf: (sessionKey: string) => WorkspaceSession | undefined;
	canFile?: (sessionKey: string) => boolean;
	projectRef: RefObject<HTMLElement | null>;
	onPlace: PlaceSession;
	onRootOver: (over: boolean) => void;
	children: (dragging: boolean, dropId: string | null, consumeDragClick: (id: string) => boolean) => ReactNode;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { mutateAsync: pinSession } = usePinSession();
	const { mutateAsync: unpinSession } = useUnpinSession();
	const setFolderOrder = useSidebarViewStore((state) => state.setFolderOrder);
	const dragClickGuard = usePostDragClickGuard();
	const [dragging, setDragging] = useState(false);
	const [dropId, setDropId] = useState<string | null>(null);
	const homeRef = useContext(FolderHomeContext);
	const folderIds = useMemo(() => folders.map((folder) => folder.id), [folders]);
	const groups = useMemo((): DropGroup[] => {
		const keys = (entries: readonly { key: string }[]) => entries.map((entry) => entry.key);
		return [
			{ id: pinnedFolderId, keys: keys(arranged.pinned) },
			...arranged.folders.map(({ folder, entries }) => ({ id: folder.id, keys: keys(entries) })),
			{ id: PROJECT_ROOT_DROP_ID, keys: keys(arranged.rest) },
		];
	}, [arranged, pinnedFolderId]);
	const sortableIds = useMemo(() => [...folderIds, ...(arranged.lifted ?? []).map((entry) => entry.key), ...groups.flatMap((group) => group.keys)], [arranged.lifted, folderIds, groups]);
	// Until a drop and its refetch finish, the row still shows its old state, so the next drop reads the requested one.
	const homeOf = (sessionKey: string) => {
		const pending = pendingDrops.get(sessionKey);
		if (pending) return pending.home;
		const session = sessionOf(sessionKey);
		if (session && isPinnedWorker(session)) return pinnedFolderId;
		return folders.find((folder) => folder.sessionKeys.includes(sessionKey))?.id ?? PROJECT_ROOT_DROP_ID;
	};
	const failed = (error: unknown) => useUiStore.getState().showGlobalToast(t("shell.couldNotUpdateFolders"), apiErrorMessage(error), "error");
	/** Null where the session cannot go; its own home without a slot where a drop would change nothing. */
	const sessionDrop = (sessionKey: string, overId: string): SessionDrop | null => {
		const home = homeOf(sessionKey);
		const group = groups.find(({ id, keys }) => overId === groupEndDropId(id) || keys.includes(overId));
		const over = group?.id ?? (overId === FOLDER_HOME_DROP_ID ? PROJECT_ROOT_DROP_ID : overId);
		if (over !== pinnedFolderId && over !== PROJECT_ROOT_DROP_ID && !canFile(sessionKey)) {
			return home === pinnedFolderId ? { home: PROJECT_ROOT_DROP_ID, slot: null } : null;
		}
		if (!group) return { home: over, slot: null };
		const at = group.keys.indexOf(overId);
		const above = group.keys[(at < 0 ? group.keys.length : at) - 1];
		if (overId === sessionKey || above === sessionKey) return { home: over, slot: null };
		return { home: over, slot: at < 0 ? { id: above, edge: "after" } : { id: overId, edge: "before" } };
	};
	const folderOrder = (folderId: string, overId: string) => {
		const others = folderIds.filter((id) => id !== folderId);
		const at = overId === groupEndDropId(PROJECT_ROOT_DROP_ID) ? others.length : others.indexOf(overId);
		const next = at < 0 ? null : [...others.slice(0, at), folderId, ...others.slice(at)];
		return { ids: folderIds, next: next?.some((id, index) => id !== folderIds[index]) ? next : null };
	};
	const changes = (activeId: string, overId: string) => {
		if (folderIds.includes(activeId)) return folderOrder(activeId, overId).next !== null;
		const drop = sessionDrop(activeId, overId);
		return drop !== null && (drop.slot !== null || drop.home !== homeOf(activeId));
	};
	const file = async (sessionKey: string, home: string, after?: Promise<unknown>) => {
		const folderId = home === PROJECT_ROOT_DROP_ID ? null : home;
		if (!canFile(sessionKey) || folderOfSession(queryClient, scope, sessionKey) === folderId) return true;
		return moveSessionToFolder(queryClient, scope, sessionKey, folderId, after);
	};
	const land = (sessionKey: string, { home, slot }: SessionDrop) => {
		const session = sessionOf(sessionKey);
		if (!session) return;
		const pinned = home === pinnedFolderId;
		if (home === homeOf(sessionKey)) {
			if (!slot) return;
			onPlace({ key: sessionKey, pinned, ...slot });
			const pending = pendingDrops.get(sessionKey);
			if (pending) pending.placed = true;
			return;
		}
		const placedSince = (group: string) => {
			const latest = pendingDrops.get(sessionKey);
			return latest?.placed === true && latest.home === group;
		};
		const place = () => (slot && !placedSince(home) ? onPlace({ key: sessionKey, pinned, ...slot }) : undefined);
		// The place is saved once the pin change is under way: until then the list would drop it as the wrong part's.
		if (pinned) {
			void queueDrop(sessionKey, home, () => {
				const saved = pinSession(session);
				place();
				return saved;
			}, false).catch(failed);
			return;
		}
		if (homeOf(sessionKey) === pinnedFolderId) {
			let reported = false;
			void queueDrop(sessionKey, home, async () => {
				const before = folderOfSession(queryClient, scope, sessionKey) ?? PROJECT_ROOT_DROP_ID;
				const saved = unpinSession(session);
				const undo = place();
				// Filing says so itself when it fails, also for a failed unpin.
				reported = !(await file(sessionKey, home, saved));
				// Not filed: it takes the top of its old place, as any unpinned session does.
				if (reported && !placedSince(before)) undo?.(() => false);
				await saved;
			}, false).catch((error: unknown) => {
				if (!reported) failed(error);
			});
			return;
		}
		void queueDrop(sessionKey, home, async () => {
			const before = folderOfSession(queryClient, scope, sessionKey);
			const undo = place();
			if (await file(sessionKey, home) || placedSince(before ?? PROJECT_ROOT_DROP_ID)) return;
			undo?.((key) => {
				const other = sessionOf(key);
				return other !== undefined && !isPinnedWorker(other) && folderOfSession(queryClient, scope, key) === before;
			});
		}, true).catch(failed);
	};
	const zonesFor = (activeId: string, rects: ReadonlyMap<UniqueIdentifier, ClientRect>) => folderIds.includes(activeId)
		? folderDropZones(folderIds, PROJECT_ROOT_DROP_ID, (id) => rects.get(id))
		: sessionDropZones(groups, PROJECT_ROOT_DROP_ID, (id) => rects.get(id));
	const collisions = useLatestCallback<Parameters<CollisionDetection>, ReturnType<CollisionDetection>>((args) => {
		const activeId = String(args.active.id);
		const zones = zonesFor(activeId, args.droppableRects);
		const pointer = args.pointerCoordinates;
		if (!pointer) {
			const zone = dropZoneAt(zones, args.collisionRect.top + 1);
			return zone ? [{ id: zone.over }] : [];
		}
		const hits = pointerWithin(args);
		const movesFolder = folderIds.includes(activeId);
		const homeHit = movesFolder ? undefined : hits.find((hit) => hit.id === FOLDER_HOME_DROP_ID);
		if (homeHit) return [homeHit];
		// Rows scrolled out of view, or under the stuck orchestrator row, still have a position there.
		const view = projectRef.current?.closest("[data-sidebar-section-scroller]")?.getBoundingClientRect();
		if (hits.length === 0 || (view && (pointer.y < view.top || pointer.y > view.bottom))) return [];
		if (movesFolder) {
			const zone = dropZoneAt(zones, pointer.y) ?? zones[0];
			return zone ? [{ id: zone.over }] : [];
		}
		const header = projectRef.current?.querySelector("[data-orchestrator-row]")?.getBoundingClientRect();
		if (header && pointer.y < header.bottom) return [{ id: PROJECT_ROOT_DROP_ID }];
		// Over the rows lifted above the folders a drop changes nothing.
		const liftedRects = (arranged.lifted ?? []).flatMap((entry) => args.droppableRects.get(entry.key) ?? []);
		if (liftedRects.length > 0 && pointer.y >= Math.min(...liftedRects.map((rect) => rect.top)) && pointer.y <= Math.max(...liftedRects.map((rect) => rect.bottom))) return [];
		return [{ id: dropZoneAt(zones, pointer.y)?.over ?? PROJECT_ROOT_DROP_ID }];
	});
	const nextStop = useLatestCallback<Parameters<KeyboardCoordinateGetter>, ReturnType<KeyboardCoordinateGetter>>((event, { currentCoordinates, context }) => {
		const step = event.code === "ArrowDown" ? 1 : event.code === "ArrowUp" ? -1 : 0;
		if (!step || !context.active) return undefined;
		event.preventDefault();
		const activeId = String(context.active.id);
		const zones = zonesFor(activeId, context.droppableRects);
		const from = dropZoneAt(zones, currentCoordinates.y + 1);
		for (let index = (from ? zones.indexOf(from) : -1) + step; index >= 0 && index < zones.length; index += step) {
			const zone = zones[index];
			if (zone.over === activeId || changes(activeId, zone.over)) return { ...currentCoordinates, y: (zone.top + zone.bottom) / 2 };
		}
		return undefined;
	});
	const sensors = useReorderSensors(useMemo(() => ({ ...KEYBOARD_SENSOR_OPTIONS, coordinateGetter: nextStop }), [nextStop]));
	const dropOrder = useLatestCallback<Parameters<SortableDropOrder>, ReturnType<SortableDropOrder>>((active, over) => {
		const activeId = String(active.id);
		if (folderIds.includes(activeId)) return folderOrder(activeId, String(over.id));
		const drop = sessionDrop(activeId, String(over.id));
		return drop && slotOrder(activeId, drop.slot);
	});
	const showTarget = (id: string | null) => {
		setDropId(id);
		onRootOver(id === PROJECT_ROOT_DROP_ID);
	};
	const end = () => {
		setDragging(false);
		showTarget(null);
		setSessionPreviewDragSuppressed(false);
	};
	return (
		<DndContext
			accessibility={SILENT_DRAG}
			autoScroll={DRAG_AUTO_SCROLL}
			collisionDetection={collisions}
			id={`sidebar-folders:${scope.key}`}
			onDragCancel={end}
			onDragEnd={({ active, over }) => {
				const activeId = String(active.id);
				dragClickGuard.markDragEnded(activeId);
				const folderOrderNext = over && folderIds.includes(activeId) ? folderOrder(activeId, String(over.id)).next : null;
				const drop = over && !folderIds.includes(activeId) ? sessionDrop(activeId, String(over.id)) : null;
				const reorders = drop?.home === homeOf(activeId);
				// The new order lands in the same commit that ends the drag, so the first frame after a drop shows it.
				flushSync(() => {
					if (folderOrderNext) setFolderOrder(scope.key, folderOrderNext);
					if (drop && reorders) land(activeId, drop);
					end();
				});
				if (drop && !reorders) land(activeId, drop);
			}}
			onDragOver={({ active, over }) => {
				const activeId = String(active.id);
				const drop = over && !folderIds.includes(activeId) ? sessionDrop(activeId, String(over.id)) : null;
				showTarget(drop && !drop.slot && drop.home !== homeOf(activeId) ? drop.home : null);
			}}
			onDragStart={() => {
				setDragging(true);
				setSessionPreviewDragSuppressed(true);
			}}
			sensors={sensors}
		>
			<ProjectRootDrop id={PROJECT_ROOT_DROP_ID} projectRef={projectRef} />
			{groups.map((group) => <ProjectRootDrop id={groupEndDropId(group.id)} key={group.id} projectRef={projectRef} />)}
			{homeRef ? <ProjectRootDrop id={FOLDER_HOME_DROP_ID} projectRef={homeRef} /> : null}
			<SortableDropLine indented order={dropOrder} />
			<SortableContext items={sortableIds} strategy={noDisplacement}>
				{children(dragging, dropId, dragClickGuard.consumeClick)}
			</SortableContext>
		</DndContext>
	);
}
