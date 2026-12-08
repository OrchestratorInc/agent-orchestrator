import {
	type KeyboardEvent,
	type ReactElement,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type Ref,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { AnimatePresence, motion, Reorder, useDragControls, useMotionValue, useReducedMotion } from "motion/react";
import type { ExternalLinkComponent } from "./external-link";
import {
	ArrowUpRightIcon,
	BotIcon,
	CheckIcon,
	ChevronIcon,
	GitPullRequestIcon,
	LayoutGridIcon,
	MoreHorizontalIcon,
	PlusIcon,
	XIcon,
} from "./icons";
import {
	PRCardStatusSummary,
	PRSummaryMeta,
	type CountNounLabel,
} from "./PRSummaryDisplay";
import type {
	PRCardPresentation,
	PRSummaryMetadata,
} from "./pull-request-models";
import { scmUserAvatarUrl } from "./scm-avatar";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { cn } from "./utils";
import { commentTextLines } from "./comment-text";
import { UserAvatar } from "./UserAvatar";

// Usage telemetry names for each inspector view: the desktop's
// `inspector_<name>` surfaces and `inspector.tab_<name>` controls.
const INSPECTOR_TELEMETRY_NAMES: Record<InspectorPanel, string> = {
	summary: "summary",
	reviews: "reviews",
	browser: "browser",
	device: "device",
	sideChat: "side_chat",
	subagents: "subagents",
	files: "files",
	artifacts: "artifacts",
	canvas: "canvas",
	task: "background_tasks",
	computerUse: "computer_use",
	pr: "pr",
};

/** The kinds of panel the inspector can show. */
export type InspectorPanel = "summary" | "reviews" | "browser" | "device" | "sideChat" | "subagents" | "files" | "artifacts" | "canvas" | "task" | "computerUse" | "pr";
/** A tab's id: a panel, or one pull request's own tab (`pr:<url>`), so several can be open at once. */
export type InspectorView = InspectorPanel | `pr:${string}`;

/** The panel a tab shows: every `pr:<url>` tab is a "pr" panel. */
export function inspectorViewKind(view: InspectorView): InspectorPanel {
	return view.startsWith("pr:") ? "pr" : view as InspectorPanel;
}

export type InspectorTab = {
	badge?: boolean;
	/** Modular tabs opened via `+` can be closed; pinned tabs (Summary) cannot. */
	closable?: boolean;
	/** Corner badge count, e.g. changed files; hidden at zero. */
	count?: number;
	displayLabel?: string;
	icon: ReactNode;
	id: InspectorView;
	label: string;
	/** A steady status dot on the icon (its colour class), e.g. a PR's failing checks. */
	statusDotClassName?: string;
};

export type InspectorLauncherItem = {
	badge?: boolean;
	count?: number;
	icon: ReactNode;
	id: InspectorView;
	/** Whether this panel is already open as a tab in the bar. */
	isOpen?: boolean;
	label: string;
	/** Optional display shortcut shown on the right, e.g. `⌥⇧D`. */
	shortcut?: string;
};

const inspectorShellClass = "@container/inspector flex h-full min-h-0 flex-col overflow-hidden";
const inspectorBodyBaseClass = "min-h-0 flex-1";
const inspectorScrollableBodyClass = "board-scrollbar overflow-x-hidden overflow-y-auto pt-0.5 pb-3";
export const inspectorEmptyClass = "text-xs text-settings-muted leading-normal";
const INSPECTOR_TAB_DRAG_IGNORE = "[data-terminal-tab-action],input,a";

/**
 * A press on a modular tab that may lift it out of the strip (to drop it
 * somewhere else in the app). The host starts its own drag from it and calls
 * `settle` when the tab leaves the strip, which stops the strip's reorder.
 */
export type InspectorTabDragStart = (
	event: ReactPointerEvent<HTMLElement>,
	id: InspectorView,
	element: HTMLElement,
	settle: () => void,
) => void;

/**
 * Reorderable modular inspector tab matching CenterPane's DraggableWorkspaceTab:
 * tracks the pointer directly against the strip's live box so horizontal edge
 * scrolling and neighbor swaps never leave the dragged tab lagging behind.
 */
function DraggableInspectorTab({
	children,
	onDragStateChange,
	onLiftStart,
	reducedMotion,
	stripDragging,
	value,
}: {
	children: ReactNode;
	onDragStateChange: (dragging: boolean) => void;
	onLiftStart?: InspectorTabDragStart;
	reducedMotion: boolean;
	stripDragging: boolean;
	value: InspectorView;
}) {
	const dragControls = useDragControls();
	const itemRef = useRef<HTMLDivElement>(null);
	const x = useMotionValue(0);
	const [dragging, setDragging] = useState(false);
	const dragRef = useRef<{ pointerX: number; grabOffset: number; scroller: HTMLElement | null } | null>(null);
	const onDragStateChangeRef = useRef(onDragStateChange);
	onDragStateChangeRef.current = onDragStateChange;

	const followPointer = useCallback(() => {
		const drag = dragRef.current;
		const item = itemRef.current;
		const group = item?.parentElement;
		if (!drag || !item || !group) return;
		const offset = item.offsetLeft - group.offsetLeft;
		const layoutLeft = group.getBoundingClientRect().left + offset;
		const max = group.offsetWidth - item.offsetWidth - offset;
		const next = Math.min(max, Math.max(-offset, drag.pointerX - drag.grabOffset - layoutLeft));
		if (Math.abs(x.get() - next) > 0.01) x.set(next);
	}, [x]);

	useEffect(() => x.on("change", followPointer), [x, followPointer]);
	useEffect(
		() => () => {
			dragRef.current?.scroller?.removeEventListener("scroll", followPointer);
			if (dragRef.current) {
				dragRef.current = null;
				onDragStateChangeRef.current(false);
			}
		},
		[followPointer],
	);
	useLayoutEffect(followPointer);

	// The tab lifted out of the strip: its reorder stops and it goes back to
	// its slot at once, as CenterPane's tab does, so no gap is left behind.
	const settleInSlot = useCallback(() => {
		dragRef.current?.scroller?.removeEventListener("scroll", followPointer);
		dragRef.current = null;
		dragControls.cancel();
		x.stop();
		x.set(0);
		setDragging(false);
		onDragStateChangeRef.current(false);
	}, [dragControls, followPointer, x]);

	const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0 || (event.target as HTMLElement).closest(INSPECTOR_TAB_DRAG_IGNORE)) return;
		dragControls.start(event);
		const item = itemRef.current;
		if (item) onLiftStart?.(event, value, item, settleInSlot);
	};

	return (
		<Reorder.Item
			as="div"
			className="flex h-full shrink-0 self-stretch touch-pan-y bg-background"
			data-dragging={dragging || undefined}
			data-terminal-tab-key={value}
			drag="x"
			dragControls={dragControls}
			dragListener={false}
			onDrag={(event) => {
				if (!dragRef.current) return;
				dragRef.current.pointerX = (event as globalThis.PointerEvent).clientX;
				followPointer();
			}}
			onDragEnd={() => {
				dragRef.current?.scroller?.removeEventListener("scroll", followPointer);
				dragRef.current = null;
				setDragging(false);
				onDragStateChange(false);
			}}
			onDragStart={(event) => {
				const item = itemRef.current;
				if (!item) return;
				const pointerX = (event as globalThis.PointerEvent).clientX;
				const scroller = item.closest<HTMLElement>("[data-tab-scroll-region]");
				dragRef.current = { pointerX, grabOffset: pointerX - item.getBoundingClientRect().left, scroller };
				scroller?.addEventListener("scroll", followPointer);
				setDragging(true);
				onDragStateChange(true);
			}}
			onPointerDown={startDrag}
			ref={itemRef}
			style={{ x }}
			transition={stripDragging && !reducedMotion ? { layout: { duration: 0.16, ease: "easeOut" } } : { layout: { duration: 0 } }}
			value={value}
		>
			{children}
		</Reorder.Item>
	);
}

export function SessionInspectorShellView({
	activeView,
	ariaLabel,
	artifactsView,
	browserPoppedOut,
	browserView,
	closeTabLabel,
	canvasView,
	deviceView,
	computerUseView,
	sideChatView,
	subagentsView,
	filesView,
	headerActions,
	isVisible = true,
	launcherAriaLabel,
	launcherOpen: launcherOpenProp,
	launcherTabs,
	loadingText,
	newTabIcon,
	newTabLabel,
	newTabOpen: newTabOpenProp,
	onCloseTab,
	onLauncherOpenChange,
	onNewTabOpenChange,
	onOpenLauncherTab,
	renderAddTab,
	onReorderTabs,
	onTabDragStart,
	onViewChange,
	prView,
	reviewsView,
	summaryView,
	tabStripRef,
	tabs,
	taskView,
	toolbar,
}: {
	activeView: InspectorView;
	ariaLabel: string;
	artifactsView?: ReactNode;
	browserPoppedOut: boolean;
	browserView?: ReactNode;
	closeTabLabel?: (label: string) => string;
	/** The design canvas an agent draws frames on. */
	canvasView?: ReactNode;
	deviceView?: ReactNode;
	computerUseView?: ReactNode;
	sideChatView?: ReactNode;
	subagentsView?: ReactNode;
	filesView?: ReactNode;
	headerActions?: ReactNode;
	isVisible?: boolean;
	launcherAriaLabel?: string;
	launcherOpen?: boolean;
	/** Modular panels offered when clicking the `+` new-tab button. */
	launcherTabs?: InspectorLauncherItem[];
	loadingText?: string;
	/** Optional leading icon for the temporary "New tab" tab (defaults to a grid icon). */
	newTabIcon?: ReactNode;
	newTabLabel?: string;
	/** Whether the temporary "New tab" tab is present in the modular tab strip. */
	newTabOpen?: boolean;
	onCloseTab?: (view: InspectorView) => void;
	onLauncherOpenChange?: (open: boolean) => void;
	onNewTabOpenChange?: (open: boolean) => void;
	onOpenLauncherTab?: (view: InspectorView) => void;
	/**
	 * Wraps the `+` button, so the host can open its own menu of panels from it.
	 * Given, `+` no longer opens the New tab page; the page still stands in when
	 * the last tab closes.
	 */
	renderAddTab?: (button: ReactElement) => ReactNode;
	/** Reorders open modular tabs when dragged horizontally in the tab strip. */
	onReorderTabs?: (orderedIds: InspectorView[]) => void;
	/** A press on a reorderable tab, for a host that lets tabs leave the strip. */
	onTabDragStart?: InspectorTabDragStart;
	onViewChange: (view: InspectorView) => void;
	/** A pull request's own view (description, comments, checks), opened from its card. */
	prView?: ReactNode;
	reviewsView?: ReactNode;
	summaryView?: ReactNode;
	/** Optional ref to the horizontally scrolling modular tab strip (e.g. for edge fades & wheel scroll). */
	tabStripRef?: Ref<HTMLDivElement>;
	tabs: InspectorTab[];
	/** The Background tasks tab: its list, or the task it has open. */
	taskView?: ReactNode;
	/** Optional second-row toolbar (Browser address bar, Files filter/actions) beneath modular tabs. */
	toolbar?: ReactNode;
}) {
	const [internalLauncherOpen, setInternalLauncherOpen] = useState(false);
	const [internalNewTabOpen, setInternalNewTabOpen] = useState(false);
	const [draggingTab, setDraggingTab] = useState(false);
	const prefersReducedMotion = Boolean(useReducedMotion());
	const modular = launcherTabs !== undefined;
	const activeKind = inspectorViewKind(activeView);
	const launcherOpen = modular && (launcherOpenProp ?? internalLauncherOpen);
	const newTabOpen = modular && ((newTabOpenProp ?? internalNewTabOpen) || launcherOpen);
	const setLauncherOpen = (next: boolean) => {
		setInternalLauncherOpen(next);
		onLauncherOpenChange?.(next);
	};
	const setNewTabOpen = (next: boolean) => {
		setInternalNewTabOpen(next);
		onNewTabOpenChange?.(next);
	};
	const openNewTab = () => {
		setNewTabOpen(true);
		setLauncherOpen(true);
	};
	const shellRef = useRef<HTMLElement>(null);
	const closeNewTab = () => {
		// Closing removes the focused New tab control; hand focus to the tab that
		// becomes selected, unless focus already sits outside the inspector.
		const shell = shellRef.current;
		const active = typeof document === "undefined" ? null : document.activeElement;
		const focusInside = Boolean(shell && active && shell.contains(active));
		setNewTabOpen(false);
		setLauncherOpen(false);
		if (focusInside) {
			requestAnimationFrame(() => {
				shell?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
			});
		}
	};
	const closeNewTabRef = useRef(closeNewTab);
	closeNewTabRef.current = closeNewTab;

	useEffect(() => {
		if (!isVisible || !launcherOpen) return;
		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector("[role='dialog'], [role='menu'], [data-radix-popper-content-wrapper]")) return;
			const active = document.activeElement as HTMLElement | null;
			if (
				active
				&& !shellRef.current?.contains(active)
				&& (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)
			) {
				return;
			}
			event.preventDefault();
			closeNewTabRef.current();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [isVisible, launcherOpen]);

	if (loadingText) {
		return (
			<aside className={inspectorShellClass} aria-label={ariaLabel}>
				<div className={cn(inspectorBodyBaseClass, inspectorScrollableBodyClass)}>
					<p className={inspectorEmptyClass}>{loadingText}</p>
				</div>
			</aside>
		);
	}

	const totalTabCount = tabs.length + (modular && newTabOpen ? 1 : 0);
	const selectAdjacentTab = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		let nextIndex: number;
		switch (event.key) {
			case "ArrowLeft":
				nextIndex = (index - 1 + totalTabCount) % totalTabCount;
				break;
			case "ArrowRight":
				nextIndex = (index + 1) % totalTabCount;
				break;
			case "Home":
				nextIndex = 0;
				break;
			case "End":
				nextIndex = totalTabCount - 1;
				break;
			default:
				return;
		}
		event.preventDefault();
		if (modular && newTabOpen && nextIndex === tabs.length) {
			setLauncherOpen(true);
		} else {
			const nextId = tabs[nextIndex].id;
			if (launcherOpen) {
				setLauncherOpen(false);
				if (nextId !== activeView) onViewChange(nextId);
			} else {
				onViewChange(nextId);
			}
		}
		event.currentTarget
			.closest('[role="tablist"]')
			?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
			.item(nextIndex)
			?.focus();
	};

	const hasHiddenBadge = modular && launcherTabs.some((item) => item.badge && !item.isOpen);
	const showToolbar = Boolean(toolbar) && !launcherOpen;
	const resolvedNewTabLabel = newTabLabel ?? "New tab";

	return (
		<aside className={inspectorShellClass} aria-label={ariaLabel} data-tab-dock-body="sidebar" ref={shellRef}>
			<div
				className={cn(
					"session-inspector__topbar flex h-inspector-tabs shrink-0 items-center border-b border-border-strong",
					modular ? "session-inspector__topbar--modular" : "pl-1",
					!modular && activeView === "browser" && "session-inspector__topbar--browser",
				)}
			>
				{isVisible && !modular && tabs.length === 1 ? (
					<span className="min-w-0 flex-1 px-2 text-sm text-passive">{tabs[0].label}</span>
				) : isVisible && modular ? (
					<div className="flex h-full min-w-0 flex-1 items-center">
						<div
							className="session-inspector__tablist session-inspector__tablist--modular edge-fade edge-fade-x flex h-full min-w-0 items-center overflow-x-auto"
							data-tab-dock-strip="sidebar"
							data-tab-scroll-region=""
							data-tab-strip=""
							ref={tabStripRef}
							role="tablist"
						>
							{(() => {
								const renderModularTab = (tab: InspectorTab, index: number) => {
									const selected = !launcherOpen && activeView === tab.id;
									const closable = Boolean(tab.closable && onCloseTab);
									return (
										<span
											className={cn(
												"session-inspector__modular-tab group relative inline-flex h-full min-w-0 max-w-shell-tab-max shrink-0 self-stretch items-center border-r border-border",
												selected
													? "bg-overlay text-foreground"
													: "text-passive hover:bg-raised hover:text-foreground has-[:focus-visible]:bg-raised has-[:focus-visible]:text-foreground in-data-dragging:bg-raised in-data-dragging:text-foreground",
											)}
											data-active={selected || undefined}
											data-terminal-tab-frame=""
											data-testid={`inspector-tab-${tab.id}`}
											onMouseDown={closable ? (event) => { if (event.button === 1) event.preventDefault(); } : undefined}
											onAuxClick={closable ? (event) => {
												if (event.button !== 1) return;
												event.preventDefault();
												onCloseTab?.(tab.id);
											} : undefined}
										>
											<button
												aria-label={tab.label}
												aria-selected={selected}
												data-telemetry-id={`inspector.tab_${INSPECTOR_TELEMETRY_NAMES[inspectorViewKind(tab.id)]}`}
												className={cn(
													"inline-flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-control leading-4 outline-none in-data-dragging:cursor-grabbing!",
													closable ? "pl-2 pr-1.5" : "px-2",
												)}
												onClick={() => {
													if (launcherOpen) {
														setLauncherOpen(false);
														if (tab.id === activeView) return;
													}
													onViewChange(tab.id);
												}}
												onKeyDown={(event) => selectAdjacentTab(event, index)}
												role="tab"
												tabIndex={selected ? 0 : -1}
												title={tab.label}
												type="button"
											>
												<span className="pointer-events-none relative grid size-icon-base shrink-0 place-items-center [&_svg]:size-3.5">
													{tab.icon}
													{tab.badge ? (
														<span
															aria-hidden="true"
															className="absolute -right-0.5 -top-0.5 inline-flex size-dot-sm"
															data-testid="browser-unseen-indicator"
														>
															<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
															<span className="relative inline-flex size-dot-sm rounded-full bg-primary ring-2 ring-background" />
														</span>
													) : tab.statusDotClassName ? (
														<span
															aria-hidden="true"
															className={cn("absolute -right-0.5 -top-0.5 inline-flex size-dot-sm rounded-full ring-2 ring-background", tab.statusDotClassName)}
															data-testid="inspector-tab-status-dot"
														/>
													) : null}
												</span>
												<span className="truncate">{tab.displayLabel ?? tab.label}</span>
												{tab.count && tab.displayLabel === tab.label ? (
													<span
														aria-hidden="true"
														className="shrink-0 font-mono text-[11px] tabular-nums text-passive"
													>
														{tab.count > 99 ? "99+" : tab.count}
													</span>
												) : null}
											</button>
											{closable ? (
												<span className="mr-2 grid size-icon-base shrink-0 place-items-center" data-terminal-tab-action="">
													<button
														aria-label={closeTabLabel ? closeTabLabel(tab.label) : tab.label}
														className={cn(
															"relative isolate grid size-icon-base cursor-pointer place-items-center text-foreground before:absolute before:-inset-1.5 before:-z-10 before:rounded-(--radius-control) before:content-[''] focus-visible:before:bg-foreground/12",
															!selected && "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 in-data-dragging:pointer-events-auto in-data-dragging:opacity-100",
														)}
														data-testid={`inspector-close-tab-${tab.id}`}
														onClick={(event) => {
															event.stopPropagation();
															onCloseTab?.(tab.id);
														}}
														onDoubleClick={(event) => event.stopPropagation()}
														type="button"
													>
														<XIcon className="size-icon-sm" />
													</button>
												</span>
											) : null}
										</span>
									);
								};

								if (onReorderTabs) {
									return (
										<Reorder.Group
											as="div"
											axis="x"
											className="flex h-full items-stretch self-stretch [-webkit-app-region:no-drag]"
											data-tab-dock-items=""
											onReorder={onReorderTabs}
											values={tabs.map((tab) => tab.id)}
										>
											{tabs.map((tab, index) => (
												<DraggableInspectorTab
													key={tab.id}
													onDragStateChange={setDraggingTab}
													onLiftStart={onTabDragStart}
													reducedMotion={prefersReducedMotion}
													stripDragging={draggingTab}
													value={tab.id}
												>
													{renderModularTab(tab, index)}
												</DraggableInspectorTab>
											))}
										</Reorder.Group>
									);
								}

								return tabs.map((tab, index) => (
									<div className="inline-flex h-full shrink-0 items-center [-webkit-app-region:no-drag]" data-terminal-tab-key={tab.id} key={tab.id}>
										{renderModularTab(tab, index)}
									</div>
								));
							})()}
							{newTabOpen ? (
								<div className="inline-flex h-full shrink-0 items-center [-webkit-app-region:no-drag]" data-terminal-tab-key="__new-tab__" key="__new-tab__">
									<span
										className={cn(
											"session-inspector__modular-tab group relative inline-flex h-full min-w-0 max-w-shell-tab-max shrink-0 self-stretch items-center border-r border-border",
											launcherOpen
												? "bg-overlay text-foreground"
												: "text-passive hover:bg-raised hover:text-foreground has-[:focus-visible]:bg-raised has-[:focus-visible]:text-foreground",
										)}
										data-active={launcherOpen || undefined}
										data-terminal-tab-frame=""
										data-testid="inspector-tab-new"
										onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
										onAuxClick={(event) => {
											if (event.button !== 1) return;
											event.preventDefault();
											closeNewTab();
										}}
									>
										<button
											aria-label={resolvedNewTabLabel}
											aria-selected={launcherOpen}
											className="inline-flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 pl-2 pr-1.5 text-control leading-4 outline-none"
											onClick={() => setLauncherOpen(true)}
											onKeyDown={(event) => selectAdjacentTab(event, tabs.length)}
											role="tab"
											tabIndex={launcherOpen ? 0 : -1}
											title={resolvedNewTabLabel}
											type="button"
										>
											<span className="pointer-events-none relative grid size-icon-base shrink-0 place-items-center [&_svg]:size-3.5">
												{newTabIcon ?? <LayoutGridIcon />}
											</span>
											<span className="truncate">{resolvedNewTabLabel}</span>
										</button>
										<span className="mr-2 grid size-icon-base shrink-0 place-items-center" data-terminal-tab-action="">
											<button
												aria-label={closeTabLabel ? closeTabLabel(resolvedNewTabLabel) : resolvedNewTabLabel}
												className={cn(
													"relative isolate grid size-icon-base cursor-pointer place-items-center text-foreground before:absolute before:-inset-1.5 before:-z-10 before:rounded-(--radius-control) before:content-[''] focus-visible:before:bg-foreground/12",
													!launcherOpen && "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100",
												)}
												data-testid="inspector-close-tab-new"
												onClick={(event) => {
													event.stopPropagation();
													closeNewTab();
												}}
												onDoubleClick={(event) => event.stopPropagation()}
												type="button"
											>
												<XIcon className="size-icon-sm" />
											</button>
										</span>
									</span>
								</div>
							) : null}
						</div>
						{launcherTabs.length > 0 ? (
							<div className="workspace-topbar-actions flex shrink-0 items-center pl-(--gap-topbar-control)" data-tab-strip-action="">
								{(() => {
									const addTab = (
									<button
										aria-label={resolvedNewTabLabel}
										className="session-inspector__add-tab group/button relative isolate inline-flex size-control-md shrink-0 cursor-pointer items-center justify-center rounded-(--radius-control) border-0 text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground before:pointer-events-none before:absolute before:inset-1 before:-z-10 before:rounded-[inherit] before:bg-interactive-hover before:opacity-0 hover:before:inset-0 hover:before:opacity-100 focus-visible:before:inset-0 focus-visible:before:opacity-100 active:before:inset-0 active:before:opacity-100 active:before:bg-interactive-active"
										data-testid="inspector-add-tab"
										onClick={renderAddTab ? undefined : openNewTab}
										title={resolvedNewTabLabel}
										type="button"
									>
										<PlusIcon className="size-icon-md" />
										{hasHiddenBadge ? (
											<span
												aria-hidden="true"
												className="absolute right-1 top-1 inline-flex size-dot-sm"
												data-testid="browser-unseen-indicator"
											>
												<span className="relative inline-flex size-dot-sm rounded-full bg-primary ring-2 ring-background" />
											</span>
										) : null}
									</button>
									);
									return renderAddTab ? renderAddTab(addTab) : addTab;
								})()}
							</div>
						) : null}
					</div>
				) : isVisible ? (
					<div
						className={cn(
							"session-inspector__tablist flex min-w-0 items-center justify-start gap-1",
							activeView === "browser" ? "shrink-0" : "flex-1",
						)}
						role="tablist"
					>
						{tabs.map((tab, index) => (
							<button
								aria-label={tab.label}
								key={tab.id}
								type="button"
								role="tab"
								data-telemetry-id={`inspector.tab_${INSPECTOR_TELEMETRY_NAMES[inspectorViewKind(tab.id)]}`}
								aria-selected={activeView === tab.id}
								tabIndex={activeView === tab.id ? 0 : -1}
								className={cn(
									"session-inspector__tab-button relative inline-flex size-control-md shrink-0 items-center justify-center rounded-md border border-transparent p-0 font-medium text-passive outline-none hover:bg-interactive-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2",
									activeView === tab.id && "text-foreground",
								)}
								onClick={() => onViewChange(tab.id)}
								onKeyDown={(event) => selectAdjacentTab(event, index)}
								title={tab.label}
							>
								<span className="relative z-[1] inline-flex shrink-0 [&_svg]:size-icon-md">
									{tab.icon}
									{tab.badge ? (
										<span
											aria-hidden="true"
											className="absolute right-0 top-0 inline-flex size-dot-sm"
											data-testid="browser-unseen-indicator"
										>
											<span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
											<span className="relative inline-flex size-dot-sm rounded-full bg-primary ring-2 ring-background" />
										</span>
									) : null}
								</span>
								{tab.count ? (
									// Same corner count as the notification bell (NotificationCenter).
									<span
										aria-hidden="true"
										className="pointer-events-none absolute right-px top-px z-[2] grid h-3 min-w-3 place-items-center rounded-full bg-accent-strong px-0.5 font-mono text-glyph-xs font-semibold leading-none text-accent-foreground shadow-sm ring-1 ring-background"
									>
										{tab.count > 99 ? "99+" : tab.count}
									</span>
								) : null}
								<span className="sr-only">
									{tab.displayLabel ?? tab.label}
								</span>
							</button>
						))}
					</div>
				) : null}
				{isVisible && !modular ? headerActions : null}
			</div>

			{isVisible && showToolbar ? (
				<div
					className={cn(
						"session-inspector__toolbar flex h-inspector-tabs shrink-0 items-center gap-1 border-b border-border-strong px-2",
						activeView === "browser" && "session-inspector__toolbar--browser",
					)}
					data-testid="inspector-toolbar"
				>
					{toolbar}
				</div>
			) : null}

			<div
				aria-hidden={!isVisible}
				className={cn(
					inspectorBodyBaseClass,
					!isVisible && "invisible pointer-events-none",
					launcherOpen && "flex flex-col overflow-y-auto p-0",
					!launcherOpen && activeKind !== "browser" && activeKind !== "files" && activeKind !== "sideChat" && activeKind !== "subagents" && activeKind !== "artifacts" && activeKind !== "canvas" && activeKind !== "task" && activeKind !== "device" && activeKind !== "computerUse" && activeKind !== "pr" && inspectorScrollableBodyClass,
					// Read-only details opt out of the app-wide `user-select: none` so they can be copied.
					!launcherOpen && (activeKind === "summary" || activeKind === "reviews" || activeKind === "pr") && "select-text",
					// The PR view scrolls itself, under its own sticky tabs.
					!launcherOpen && (activeKind === "sideChat" || activeKind === "subagents" || activeKind === "artifacts" || activeKind === "canvas" || activeKind === "task" || activeKind === "device" || activeKind === "computerUse" || activeKind === "pr") && "p-0 overflow-hidden",
					!launcherOpen && activeView === "browser" &&
						!browserPoppedOut &&
						"session-inspector__body--browser p-0 overflow-hidden [&>[role=tabpanel]]:border-0 [&>[role=tabpanel]]:rounded-none",
					!launcherOpen && activeView === "files" && "p-0 overflow-hidden [&>[role=tabpanel]]:h-full",
				)}
				inert={!isVisible}
				data-telemetry-surface={`inspector_${INSPECTOR_TELEMETRY_NAMES[activeKind]}`}
			>
				{launcherOpen ? (
					<div
						aria-label={launcherAriaLabel}
						className="flex h-full min-h-0 flex-1 flex-col items-center px-6 py-8 select-none"
						data-testid="inspector-tab-launcher"
						role="region"
					>
						{/* my-auto centers the list when it fits and starts it at the top when it
						    overflows, so the first entries stay reachable by scrolling. */}
						<div className="my-auto flex w-full max-w-[232px] flex-col gap-0.5">
							{launcherTabs.map((item) => (
								<button
									className="group/launcher flex w-full cursor-pointer items-center justify-between gap-4 rounded-md px-2.5 py-2 text-left text-sm text-foreground/90 outline-none hover:bg-interactive-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
									data-inspector-launcher-item=""
									data-testid={`inspector-launcher-item-${item.id}`}
									key={item.id}
									onClick={() => {
										// Open first: closing the New tab when it stands alone closes the sidebar.
										if (onOpenLauncherTab) onOpenLauncherTab(item.id);
										else onViewChange(item.id);
										closeNewTab();
									}}
									type="button"
								>
									<span className="inline-flex min-w-0 items-center gap-2.5">
										<span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground group-hover/launcher:text-foreground [&_svg]:size-4">
											{item.icon}
										</span>
										<span className="truncate">{item.label}</span>
										{item.badge ? (
											<span
												aria-hidden="true"
												className="inline-flex size-dot-sm shrink-0 rounded-full bg-primary"
											/>
										) : null}
									</span>
									<span className="inline-flex shrink-0 items-center gap-2 text-xs text-passive">
										{item.count ? (
											<span className="font-mono tabular-nums">{item.count > 99 ? "99+" : item.count}</span>
										) : null}
										{item.shortcut ? (
											<span className="tracking-wide" data-inspector-launcher-shortcut="">{item.shortcut}</span>
										) : null}
									</span>
								</button>
							))}
						</div>
					</div>
				) : (
					<>
						{activeView === "summary" ? summaryView : null}
						{activeView === "reviews" ? reviewsView : null}
						{activeView === "browser" ? browserView : null}
						{activeView === "device" ? deviceView : null}
						{activeView === "sideChat" ? sideChatView : null}
						{activeView === "subagents" ? subagentsView : null}
						{activeView === "files" ? filesView : null}
						{activeView === "artifacts" ? artifactsView : null}
						{activeView === "canvas" ? canvasView : null}
						{activeView === "task" ? taskView : null}
						{activeView === "computerUse" ? computerUseView : null}
						{activeKind === "pr" ? prView : null}
					</>
				)}
			</div>
		</aside>
	);
}

export function InspectorSection({
	children,
	defaultOpen = true,
	meta,
	surface = true,
	title,
}: {
	children: ReactNode;
	/** Off for reference detail the reader opens on demand (a Setup log). */
	defaultOpen?: boolean;
	/** A short fact beside the title, such as a count. */
	meta?: ReactNode;
	surface?: boolean;
	title: string;
}) {
	const contentId = useId();
	const [open, setOpen] = useState(defaultOpen);
	const reduceMotion = useReducedMotion();
	// Header: 6px slot + 6px button inset puts the label 12px from the edge; collapsed headers sit 4px apart.
	return (
		<section className="flex flex-col" data-testid="inspector-section">
			<div className="px-1.5 py-0.5">
				<button
					aria-controls={contentId}
					aria-expanded={open}
					className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "relative flex w-full select-none items-center rounded-lg p-1.5 text-left text-muted-foreground")}
					onClick={() => setOpen((current) => !current)}
					type="button"
				>
					<NavRowHighlight />
					<span className="relative z-[1] flex w-full min-w-0 items-center justify-between gap-2 text-sm">
						<span className="min-w-0 flex-1">{title}</span>
						{meta ? <span className="shrink-0 pr-1.5 text-xs text-passive">{meta}</span> : null}
						<ChevronIcon aria-hidden="true" className="size-icon-2xs shrink-0 text-passive" direction={open ? "down" : "right"} />
					</span>
				</button>
			</div>
			<AnimatePresence initial={false}>
				{open ? (
					// Clips only while animating, so open sections never cut off action menus.
					<motion.div
						animate={{ height: "auto", opacity: 1, transitionEnd: { overflow: "visible" } }}
						exit={{ height: 0, opacity: 0, overflow: "hidden" }}
						initial={{ height: 0, opacity: 0, overflow: "hidden" }}
						transition={reduceMotion ? { duration: 0 } : { duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
					>
						{/*
						 * The last section drops its bottom padding. Match the section as this div's
						 * grandparent, not as any ancestor (`group-last/...`): an any-ancestor
						 * `:last-child` makes Chromium restyle the whole document whenever a node is
						 * added to <body>, which every tooltip and hover card does.
						 */}
						<div className="min-w-0 px-3 pt-0.5 pb-3.5 [:last-child>*>&]:pb-0" data-inspector-section-body="" id={contentId}>
							{surface ? <div className="overflow-hidden bg-settings-row py-1">{children}</div> : children}
						</div>
					</motion.div>
				) : null}
			</AnimatePresence>
		</section>
	);
}

export function SessionInspectorSummaryView({
	activity: _activity,
	activityTitle: _activityTitle,
	artifactCards,
	artifactTitle,
	branch,
	completion,
	context,
	footer,
	pullRequestCards,
	pullRequestTitle,
	reviews,
	scripts,
	usage,
	workers,
}: {
	activity?: ReactNode;
	activityTitle?: string;
	/** Omit alongside {@link artifactTitle} to skip the artifacts section entirely. */
	artifactCards?: ReactNode;
	artifactTitle?: string;
	branch?: ReactNode;
	completion?: ReactNode;
	context?: ReactNode;
	/**
	 * Rows under the sections (the session's account, Resume agent), on the
	 * sections' content inset. Each may render nothing.
	 */
	footer?: ReactNode;
	/** Omit alongside {@link pullRequestTitle} to skip the PR section entirely (e.g. no known PR output). */
	pullRequestCards?: ReactNode;
	pullRequestTitle?: string;
	reviews?: ReactNode;
	/** The project's Setup and Cleanup runs (Cloud sessions), just before the footer. */
	scripts?: ReactNode;
	usage?: ReactNode;
	/**
	 * The sessions this orchestrator spawned. Rendered first: for an
	 * orchestrator, its workers are the summary's primary content.
	 */
	workers?: ReactNode;
}) {
	return (
		// An empty footer is still the last child, so the section above it drops
		// its bottom padding here, as it would if it were last. The padded body is
		// matched by its attribute, not as `div`: a bare tag after a `:has()` makes
		// Chromium restyle every div under a changed node, the whole chat on each
		// streamed row.
		<div className="[&>section:has(+[data-inspector-footer]:empty:last-child)>*>[data-inspector-section-body]]:pb-0" role="tabpanel">
			{workers}
			{context}
			{branch}
			{pullRequestTitle ? (
				<InspectorSection surface={false} title={pullRequestTitle}>
					<div className="flex flex-col gap-1.5">{pullRequestCards}</div>
				</InspectorSection>
			) : null}
			{artifactTitle ? (
				<InspectorSection surface={false} title={artifactTitle}>
					<div className="flex flex-col gap-1.5">{artifactCards}</div>
				</InspectorSection>
			) : null}
			{reviews}
			{completion}
			{scripts}
			{/* Activity is hidden for now. To restore it, uncomment this:
			{_activityTitle ? <InspectorSection title={_activityTitle}>{_activity}</InspectorSection> : null}
			*/}
			{/* No divider above the first row: sections are set apart by spacing alone. */}
			{footer ? (
				<div className="min-w-0 px-3 empty:hidden [&>:first-child]:mt-0 [&>:first-child]:border-t-0 [&>:first-child]:pt-0" data-inspector-footer="">
					{footer}
				</div>
			) : null}
			{usage}
		</div>
	);
}

export type InspectorPullRequestState = "open" | "draft" | "merged" | "closed";

export type InspectorPullRequest = PRSummaryMetadata & {
	card: PRCardPresentation;
	href: string;
	number: number;
	state: InspectorPullRequestState;
	stateLabel: string;
	title?: string;
	/** owner/name, shown before the number when a session's PRs span several repositories. */
	repositoryLabel?: string;
	reviewDetailsAction?: ReactNode;
};

const prStateTone: Record<InspectorPullRequestState, string> = {
	open: "border-border-strong bg-overlay text-muted-foreground",
	draft: "border-status-in-review/35 bg-status-in-review/10 text-status-in-review",
	merged: "border-border-strong bg-overlay text-success",
	closed: "border-error/40 bg-error/10 text-error",
};

export function InspectorPullRequestCardView({
	compact = false,
	countNounLabel,
	description,
	details,
	externalIcon,
	externalLink: ExternalLink,
	headerless = false,
	hideDiffCounts = false,
	mergeAction,
	mergeError,
	openLabel,
	openedViaLabel,
	pr,
	pullRequestIcon,
	readinessDetails,
	statusNotice,
}: {
	/**
	 * The PR view's denser card: the author and diff stats on one line, and one
	 * dropdown for the facts that decide the merge instead of every status row.
	 */
	compact?: boolean;
	countNounLabel: CountNounLabel;
	/** The PR body, shown under the number and state, before the branches. */
	description?: ReactNode;
	/** Shown under the author and diff stats, such as labels and requested reviewers. */
	details?: ReactNode;
	externalIcon?: ReactNode;
	externalLink: ExternalLinkComponent;
	/**
	 * Drop the card frame, title and number: the host shows them in its own
	 * header row, as the inspector's PR card does with its own state row.
	 */
	headerless?: boolean;
	/** Leave +/− off the branch line: a row under the card states the same numbers. */
	hideDiffCounts?: boolean;
	mergeAction?: ReactNode;
	mergeError?: string | null;
	openLabel: string;
	openedViaLabel?: string;
	pr: InspectorPullRequest;
	pullRequestIcon?: ReactNode;
	/** More under a merge-readiness row, keyed by the row. */
	readinessDetails?: Partial<Record<string, ReactNode>>;
	statusNotice?: ReactNode;
}) {
	const Frame = headerless ? "div" : "article";
	return (
		<Frame
			className={headerless
				? "min-w-0 w-full pb-2"
				: "min-w-0 w-full rounded-lg border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3 py-2.5"}
		>
			{!headerless && pr.title ? (
				<ExternalLink
					className="inline text-sm font-semibold leading-snug tracking-tight text-settings-label underline-offset-2 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					href={pr.href}
					telemetryId="inspector.pr_link"
				>
					{pr.title}
				</ExternalLink>
			) : null}
			{headerless ? null : <div className={cn("flex min-w-0 items-center gap-2", pr.title && "mt-1.5")}>
				<ExternalLink
					ariaLabel={openLabel}
					telemetryId="inspector.pr_link"
					className="inline-flex min-w-0 items-center gap-1 font-mono text-xs font-medium text-settings-label decoration-muted-foreground underline-offset-2 hover:text-settings-label hover:underline focus-visible:rounded-sm focus-visible:text-settings-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
					href={pr.href}
				>
					{pullRequestIcon ?? <GitPullRequestIcon className="size-icon-sm shrink-0" />}
					<span className="truncate">{pr.repositoryLabel ? `${pr.repositoryLabel} ` : ""}PR #{pr.number}</span>
					{externalIcon ?? <ArrowUpRightIcon className="size-icon-2xs shrink-0" />}
				</ExternalLink>
				<span
					className={cn(
						"inline-flex h-5 shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-full border border-transparent px-2 py-0.5 text-xs font-medium transition-[background-color,border-color,color,box-shadow] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&>svg]:pointer-events-none [&>svg]:size-3",
						"border-border text-foreground hover:bg-muted",
						"h-5 px-1.5 text-glyph leading-none font-medium",
						prStateTone[pr.state],
					)}
					data-slot="badge"
				>
					{pr.stateLabel}
				</span>
			</div>}
			{description}
			<PRSummaryMeta
				className="mt-1.5"
				countNounLabel={countNounLabel}
				externalLink={ExternalLink}
				hideDiffCounts={hideDiffCounts}
				inline={compact}
				openedViaLabel={openedViaLabel}
				pr={pr}
			/>
			{details}
			{pr.state !== "merged" ? (
				<>
					<PRCardStatusSummary
						action={mergeAction}
						className="mt-2"
						compactReadiness={compact}
						externalLink={ExternalLink}
						presentation={pr.card}
						readinessDetails={readinessDetails}
						reviewDetailsAction={pr.reviewDetailsAction}
					/>
					{statusNotice}
					{mergeError ? (
						<p className="mt-2 text-xs leading-normal text-error" role="status">
							{mergeError}
						</p>
					) : null}
				</>
			) : null}
		</Frame>
	);
}

export type InspectorTimelineTone = "now" | "good" | "warn" | "neutral";

export type InspectorTimelineEvent = {
	content: ReactNode;
	markerBreathe?: boolean;
	markerTone?: string;
	timestamp: string | null;
	tone: InspectorTimelineTone;
};

const timelineNodeTone: Record<InspectorTimelineTone, string> = {
	neutral: "bg-passive shadow-timeline-dot",
	now: "bg-working shadow-timeline-dot-now",
	good: "bg-success shadow-timeline-dot",
	warn: "bg-warning shadow-timeline-dot",
};

export function InspectorActivityTimelineView({ events }: { events: InspectorTimelineEvent[] }) {
	return (
		<div className="flex flex-col">
			{events.map((event, index) => (
				<div key={index} className="flex min-h-7 items-center gap-2.5" data-testid="inspector-timeline-event">
					<span
						aria-hidden="true"
						className={cn(
							"size-1.5 shrink-0 rounded-full",
							timelineNodeTone[event.tone],
							event.markerBreathe && "animate-status-pulse",
						)}
						style={event.markerTone ? { background: event.markerTone } : undefined}
					/>
					<div className="min-w-0 flex-1 truncate text-sm text-foreground [&_b]:font-semibold">{event.content}</div>
					{event.timestamp ? (
						<span className="shrink-0 font-mono text-xs tabular-nums text-passive">{event.timestamp}</span>
					) : null}
				</div>
			))}
		</div>
	);
}

export type InspectorVerdict = {
	label: string;
	tone: "neutral" | "running" | "success" | "danger";
};

export type InspectorReviewRun = {
	body?: string;
	createdAtLabel: string;
	harness: string;
	id: string;
	inlineComments?: InspectorInlineComment[];
	resolvedComments?: InspectorInlineComment[];
	status: string;
	url?: string | null;
	verdict: InspectorVerdict;
};

export type InspectorReviewSummaryAction = {
	body: string;
	pullRequestUrl?: string;
	reviewerId: string;
	source: "agent" | "external";
	url?: string | null;
};

export type InspectorInlineComment = {
	autoInjectReview?: boolean;
	body?: string;
	file?: string;
	line?: number;
	pullRequestUrl?: string;
	reviewerId?: string;
	resolved?: boolean;
	url?: string;
};

export type InspectorGithubReview = {
	body?: string;
	canRequestRereview?: boolean;
	id: string;
	inlineComments?: InspectorInlineComment[];
	isBot?: boolean;
	/** A top-level PR comment rather than a review: its time reads "Commented", not "Reviewed". */
	kind?: "comment";
	pullRequestUrl?: string;
	resolvedComments?: InspectorInlineComment[];
	reviewerId: string;
	reviewUrl?: string;
	submittedAt: string;
	submittedAtLabel: string;
	verdict: InspectorVerdict;
};

export type InspectorUnresolvedReviewer = {
	count: number;
	isBot?: boolean;
	links: {
		autoInjectReview?: boolean;
		body?: string;
		file?: string;
		line?: number;
		reviewId?: string;
		url?: string;
	}[];
	reviewerId: string;
	reviewUrl?: string;
};

export type InspectorReviewGroup = {
	ao?: {
		dimmed?: boolean;
		historical?: boolean;
		notInjected?: boolean;
		runs: InspectorReviewRun[];
	};
	github?: {
		entries: InspectorGithubReview[];
		notInjected?: boolean;
		unresolved: number;
		unresolvedBy: InspectorUnresolvedReviewer[];
	};
	meta: string;
	number: number;
	/** Unique per PR; a multi-repository session can repeat a number across repositories. Defaults to the number. */
	key?: string;
	title: string;
	verdict?: InspectorVerdict;
};

export type InspectorReviewLabels = {
	aoSource: string;
	bot: string;
	earlierPass: string;
	githubSource: string;
	loadingReviews: string;
	loadMoreReviews: (count: number) => string;
	noPastReviewSummaries: string;
	notInjected: string;
	openComments: string;
	openInAOBrowser: string;
	openInSystemBrowser: string;
	openInlineComments: (count: number) => string;
	requestRereviewPR: string;
	reviewActions: string;
	reviews: string;
	reviewedAt: (time: string) => string;
	commentedAt?: (time: string) => string;
	resolvedComments: (count: number) => string;
	rereviewRequested: string;
	rereviewRequestFailed: string;
	resolveComment: string;
	resolvedReview: string;
	resolveReviewFailed: string;
	sendToWorkerAgent: string;
	sentToWorkerAgent: string;
	sendToWorkerAgentError: string;
	workerAgentWorkingOnFeedback: string;
	showLatestReviewOnly: string;
	showLess: string;
	showMore: string;
	commentNumber: (number: number) => string;
	unresolvedCount: (count: number) => string;
	viewInFile: string;
	viewInFileWorkInProgress: string;
	viewOnPR: string;
};

export function InspectorReviewsView({
	externalLink,
	groups,
	isLoading,
	labels,
	onRequestRereview,
	onResolveInlineComment,
	onOpenInAOBrowser,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderAvatar,
	renderMarkdown,
}: {
	externalLink: ExternalLinkComponent;
	groups: InspectorReviewGroup[];
	isLoading: boolean;
	labels: InspectorReviewLabels;
	onRequestRereview?: (review: InspectorGithubReview) => Promise<void> | void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onOpenInAOBrowser?: (url: string) => void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderAvatar: (harness: string) => ReactNode;
	renderMarkdown: (body: string) => ReactNode;
}) {
	if (isLoading && groups.length === 0) {
		return (
			<InspectorSection surface={false} title={labels.reviews}>
				<p className={inspectorEmptyClass}>{labels.loadingReviews}</p>
			</InspectorSection>
		);
	}
	if (groups.length === 0) return null;
	return (
		<InspectorSection surface={false} title={labels.reviews}>
			<div className="flex flex-col gap-2">
				{groups.map((group) => (
					<ReviewDisclosure
						defaultOpen={false}
						key={group.key ?? group.number}
						meta={group.meta}
						title={group.title}
						verdict={group.verdict}
					>
						{group.ao ? (
							<div className="flex min-w-0 flex-col gap-2">
								<ReviewSourceLabel
									icon={<BotIcon />}
								>
									{labels.aoSource}
								</ReviewSourceLabel>
								<ReviewRuns
									dimmed={group.ao.dimmed}
									historical={group.ao.historical}
									labels={labels}
									externalLink={externalLink}
									onOpenInAOBrowser={onOpenInAOBrowser}
									onResolveInlineComment={onResolveInlineComment}
									onSendInlineComment={onSendInlineComment}
									renderAvatar={renderAvatar}
									renderMarkdown={renderMarkdown}
									runs={group.ao.runs}
									onSendReviewSummary={onSendReviewSummary}
									onViewInlineCommentInFile={onViewInlineCommentInFile}
								/>
							</div>
						) : null}
						{group.github && (group.github.entries.length > 0 || group.github.unresolved > 0) ? (
							<div className="flex min-w-0 flex-col gap-2">
								<ReviewSourceLabel
									icon={<GitPullRequestIcon />}
								>
									{labels.githubSource}
								</ReviewSourceLabel>
								<GithubReviewHistory
									entries={group.github.entries}
									externalLink={externalLink}
									labels={labels}
									onOpenInAOBrowser={onOpenInAOBrowser}
									onRequestRereview={onRequestRereview}
									onResolveInlineComment={onResolveInlineComment}
									onSendInlineComment={onSendInlineComment}
									onSendReviewSummary={onSendReviewSummary}
									onViewInlineCommentInFile={onViewInlineCommentInFile}
									renderMarkdown={renderMarkdown}
								/>
							</div>
						) : null}
					</ReviewDisclosure>
				))}
			</div>
		</InspectorSection>
	);
}

const reviewerVerdictTone: Record<InspectorVerdict["tone"], string> = {
	neutral: "text-muted-foreground",
	running: "text-working",
	success: "text-success",
	danger: "text-error",
};

function VerdictBadge({ className, verdict }: { className?: string; verdict: InspectorVerdict }) {
	return (
		<span className={cn("inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-2xs font-medium", reviewerVerdictTone[verdict.tone], className)}>
			<span className="size-1.5 shrink-0 rounded-full bg-current" />
			{verdict.label}
		</span>
	);
}

function ReviewSourceLabel({
	children,
	icon,
	marker,
}: {
	children: ReactNode;
	icon: ReactNode;
	marker?: string;
}) {
	return (
		<div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
			<span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted/55 [&_svg]:size-icon-xs">
				{icon}
			</span>
			<span className="shrink-0 text-2xs font-semibold text-foreground">
				{children}
			</span>
			{marker ? (
				<span
					className={cn(
						"inline-flex h-5 shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-full border border-transparent px-2 py-0.5 text-xs font-medium transition-[background-color,border-color,color,box-shadow] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 [&>svg]:pointer-events-none [&>svg]:size-3",
						"border-border text-foreground hover:bg-muted",
						"h-4 px-1.5 text-glyph leading-none text-passive",
					)}
					data-slot="badge"
				>
					{marker}
				</span>
			) : null}
			<span aria-hidden="true" className="ml-1 h-px min-w-0 flex-1 bg-border/80" />
		</div>
	);
}

function ReviewDisclosure({
	children,
	collapsible = true,
	defaultOpen,
	meta,
	title,
	verdict,
}: {
	children: ReactNode;
	collapsible?: boolean;
	defaultOpen: boolean;
	meta: string;
	title: string;
	verdict?: InspectorVerdict;
}) {
	const [open, setOpen] = useState(defaultOpen);
	if (!collapsible) {
		return (
			<article
				className="relative overflow-visible rounded-lg border border-border bg-settings-row"
				data-testid="review-pr-row"
			>
				<div className="flex min-w-0 flex-col gap-1 border-b border-border/70 px-3 py-2.5">
					<span className="flex min-w-0 items-start justify-between gap-2 @max-[420px]/inspector:flex-col @max-[420px]/inspector:items-stretch">
						<span
							className="min-w-0 whitespace-normal break-words text-sm-md font-semibold leading-snug text-foreground"
							title={title}
						>
							{title}
						</span>
						{verdict ? <VerdictBadge className="@max-[420px]/inspector:self-start" verdict={verdict} /> : null}
					</span>
					<span className="whitespace-normal break-words font-mono text-micro leading-snug text-passive" title={meta}>
						{meta}
					</span>
				</div>
				<div className="flex flex-col gap-3 px-3 py-3">{children}</div>
			</article>
		);
	}
	return (
		<article className="relative overflow-visible rounded-lg border border-border bg-settings-row">
			<button
				aria-expanded={open}
				data-testid="review-pr-row"
				className="flex w-full min-w-0 items-start gap-2 px-3 py-2.5 text-left transition-colors hover:bg-interactive-hover/30 @max-[420px]/inspector:grid @max-[420px]/inspector:grid-cols-[auto_minmax(0,1fr)]"
				onClick={() => setOpen((current) => !current)}
				type="button"
			>
				<ChevronIcon className="mt-[1.65px] size-icon-sm shrink-0 text-passive" direction={open ? "down" : "right"} />
					<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="whitespace-normal break-words text-sm-md font-semibold leading-snug text-foreground" title={title}>
						{title}
					</span>
					<span className="whitespace-normal break-words font-mono text-micro leading-snug text-passive" title={meta}>
						{meta}
					</span>
				</span>
				{verdict ? <VerdictBadge className="@max-[420px]/inspector:col-start-2 @max-[420px]/inspector:row-start-2 @max-[420px]/inspector:justify-self-start" verdict={verdict} /> : null}
			</button>
			{open ? <div className="flex flex-col gap-3 px-3 py-3">{children}</div> : null}
		</article>
	);
}

function ReviewRuns({
	dimmed,
	externalLink,
	historical,
	labels,
	onOpenInAOBrowser,
	onResolveInlineComment,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderAvatar,
	renderMarkdown,
	runs,
}: {
	dimmed?: boolean;
	externalLink: ExternalLinkComponent;
	historical?: boolean;
	labels: InspectorReviewLabels;
	onOpenInAOBrowser?: (url: string) => void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderAvatar: (harness: string) => ReactNode;
	renderMarkdown: (body: string) => ReactNode;
	runs: InspectorReviewRun[];
}) {
	if (runs.length === 0) {
		return <p className={cn(inspectorEmptyClass, "m-0")}>{labels.noPastReviewSummaries}</p>;
	}
	return (
		<ReviewRunHistory
			dimmed={dimmed}
			externalLink={externalLink}
			historical={historical}
			labels={labels}
			onOpenInAOBrowser={onOpenInAOBrowser}
			onResolveInlineComment={onResolveInlineComment}
			onSendInlineComment={onSendInlineComment}
			onSendReviewSummary={onSendReviewSummary}
			onViewInlineCommentInFile={onViewInlineCommentInFile}
			renderAvatar={renderAvatar}
			renderMarkdown={renderMarkdown}
			runs={runs}
		/>
	);
}

function ReviewRunHistory({
	dimmed,
	externalLink,
	historical,
	labels,
	onOpenInAOBrowser,
	onResolveInlineComment,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderAvatar,
	renderMarkdown,
	runs,
}: {
	dimmed?: boolean;
	externalLink: ExternalLinkComponent;
	historical?: boolean;
	labels: InspectorReviewLabels;
	onOpenInAOBrowser?: (url: string) => void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderAvatar: (harness: string) => ReactNode;
	renderMarkdown: (body: string) => ReactNode;
	runs: InspectorReviewRun[];
}) {
	const latestKey = runs[0]?.id ?? "";
	const [visibleCount, setVisibleCount] = useState(1);
	useEffect(() => setVisibleCount(1), [latestKey]);
	const visible = runs.slice(0, visibleCount);
	const remaining = Math.max(0, runs.length - visible.length);
	return (
		<div className={cn("flex min-w-0 flex-col gap-2", dimmed && "opacity-70")}>
			{visible.map((run, index) => (
				<ReviewSummaryCard
					actor={run.harness || "reviewer"}
					body={run.status === "cancelled" || run.status === "failed" ? "" : run.body}
					externalLink={externalLink}
					isEarlier={historical || index > 0}
					key={run.id}
					labels={labels}
					renderAvatar={renderAvatar}
					renderMarkdown={renderMarkdown}
					onOpenInAOBrowser={onOpenInAOBrowser}
					onResolveInlineComment={onResolveInlineComment}
					onSendInlineComment={onSendInlineComment}
					onSendReviewSummary={onSendReviewSummary}
					onViewInlineCommentInFile={onViewInlineCommentInFile}
					inlineComments={run.inlineComments}
					resolvedComments={run.resolvedComments}
					source="agent"
					testId="review-run-summary"
					timestamp={run.createdAtLabel}
					url={run.url}
					verdict={run.verdict}
				/>
			))}
			<ReviewHistoryPager
				labels={labels}
				onCollapse={visibleCount > 1 ? () => setVisibleCount(1) : undefined}
				onLoadMore={
					remaining > 0
						? () => setVisibleCount((count) => Math.min(runs.length, count + REVIEW_HISTORY_PAGE_SIZE))
						: undefined
				}
				remaining={remaining}
			/>
		</div>
	);
}

const REVIEW_HISTORY_PAGE_SIZE = 3;

function ReviewHistoryPager({
	labels,
	onCollapse,
	onLoadMore,
	remaining,
}: {
	labels: InspectorReviewLabels;
	onCollapse?: () => void;
	onLoadMore?: () => void;
	remaining: number;
}) {
	if (!onCollapse && (!onLoadMore || remaining === 0)) return null;
	return (
		<div className="flex min-w-0 gap-1.5">
			{onCollapse ? (
				<button
					className="flex min-h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1.5 text-xs font-medium leading-4 text-muted-foreground transition-colors hover:border-border-strong hover:bg-interactive-hover/30 hover:text-foreground"
					onClick={onCollapse}
					type="button"
				>
					<ChevronIcon className="size-icon-2xs shrink-0" direction="up" />
					<span className="truncate">{labels.showLatestReviewOnly}</span>
				</button>
			) : null}
			{remaining > 0 && onLoadMore ? (
				<button
					className="flex min-h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-dashed border-border px-2 py-1.5 text-xs font-medium leading-4 text-muted-foreground transition-colors hover:border-border-strong hover:bg-interactive-hover/30 hover:text-foreground"
					onClick={onLoadMore}
					type="button"
				>
					<ChevronIcon className="size-icon-2xs shrink-0" direction="down" />
					<span className="truncate">{labels.loadMoreReviews(remaining)}</span>
				</button>
			) : null}
		</div>
	);
}

function GithubReviewHistory({
	entries,
	externalLink,
	labels,
	onOpenInAOBrowser,
	onRequestRereview,
	onResolveInlineComment,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderMarkdown,
}: {
	entries: InspectorGithubReview[];
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onOpenInAOBrowser?: (url: string) => void;
	onRequestRereview?: (review: InspectorGithubReview) => Promise<void> | void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderMarkdown: (body: string) => ReactNode;
}) {
	const sorted = [...entries].sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
	if (entries.length === 0) return null;
	return (
		<div className="flex min-w-0 flex-col gap-2">
			{sorted.map((entry) => (
				<ExternalReviewCard
					defaultOpen={false}
					entry={entry}
					externalLink={externalLink}
					key={entry.id}
					labels={labels}
					onRequestRereview={onRequestRereview}
					onResolveInlineComment={onResolveInlineComment}
					onOpenInAOBrowser={onOpenInAOBrowser}
					onSendInlineComment={onSendInlineComment}
					onSendReviewSummary={onSendReviewSummary}
					onViewInlineCommentInFile={onViewInlineCommentInFile}
					renderMarkdown={renderMarkdown}
				/>
			))}
		</div>
	);
}

function ExternalReviewCard({
	defaultOpen,
	entry,
	externalLink,
	labels,
	onOpenInAOBrowser,
	onRequestRereview,
	onResolveInlineComment,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderMarkdown,
}: {
	defaultOpen: boolean;
	entry: InspectorGithubReview;
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onOpenInAOBrowser?: (url: string) => void;
	onRequestRereview?: (review: InspectorGithubReview) => Promise<void> | void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderMarkdown: (body: string) => ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	const body = entry.body?.trim();
	const openComments = (entry.inlineComments ?? []).filter((comment) => comment.body?.trim() || comment.file || comment.url);
	const resolvedComments = (entry.resolvedComments ?? []).filter((comment) => comment.body?.trim() || comment.file || comment.url);
	const { ref: bodyRef, isOverflowing: bodyOverflows } = useRenderedOverflow<HTMLDivElement>(body ?? "", "vertical", !open);
	const hasNestedContent = openComments.length > 0 || resolvedComments.length > 0;
	const collapsible = bodyOverflows || hasNestedContent;
	const headerContent = (
		<>
			<UserAvatar
				className="size-6 shrink-0"
				imageUrl={scmUserAvatarUrl("github", entry.pullRequestUrl, entry.reviewerId)}
				name={entry.reviewerId}
			/>
			<span className="flex min-w-0 flex-col gap-0.5">
				<span className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
					<span className="min-w-0 break-words">{entry.reviewerId}</span>
					{entry.isBot ? <span className="shrink-0 font-mono text-micro text-passive">{labels.bot}</span> : null}
				</span>
				{entry.submittedAtLabel ? <span className="font-mono text-micro text-passive">{entry.kind === "comment" && labels.commentedAt ? labels.commentedAt(entry.submittedAtLabel) : labels.reviewedAt(entry.submittedAtLabel)}</span> : null}
			</span>
			<span className={cn("flex shrink-0 items-center gap-2 whitespace-nowrap pr-1 text-2xs font-medium @max-[420px]/inspector:col-start-2 @max-[420px]/inspector:row-start-2 @max-[420px]/inspector:justify-self-start", reviewerVerdictTone[entry.verdict.tone])}>
				<span>{entry.verdict.label}</span>
				{openComments.length > 0 ? (
					<span className="rounded-sm px-0.5 text-muted-foreground" title={labels.openInlineComments(openComments.length)}>{openComments.length}</span>
				) : null}
			</span>
		</>
	);
	return (
		<article className="relative min-w-0 border-b border-border/70 py-2 first:pt-0 last:border-b-0 last:pb-0" data-testid="github-review-card">
			<div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 rounded-md pr-1" data-testid="external-review-header">
				{collapsible ? (
					<button aria-expanded={open} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-interactive-hover/30 @max-[420px]/inspector:grid-cols-[auto_minmax(0,1fr)] @max-[420px]/inspector:gap-x-2" onClick={() => setOpen((current) => !current)} type="button">
						{headerContent}
					</button>
				) : (
					<div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-1.5 py-1.5 text-left @max-[420px]/inspector:grid-cols-[auto_minmax(0,1fr)] @max-[420px]/inspector:gap-x-2">
						{headerContent}
					</div>
				)}
				<ReviewSummaryActions body={body ?? ""} externalLink={externalLink} labels={labels} onOpenInAOBrowser={onOpenInAOBrowser} onRequestRereview={entry.canRequestRereview ? () => onRequestRereview?.(entry) : undefined} onSendReviewSummary={onSendReviewSummary} pullRequestUrl={entry.pullRequestUrl} reviewerId={entry.reviewerId} source="external" url={entry.reviewUrl || entry.pullRequestUrl} />
			</div>
			<div className="flex min-w-0 flex-col gap-3 px-1 pt-2 text-left">
				{body ? (
					<ReviewMarkdownBody body={body} clamped={!open} elementRef={bodyRef} renderMarkdown={renderMarkdown} testId="github-review-summary" />
				) : null}
				{open ? <GithubInlineComments comments={openComments} externalLink={externalLink} labels={labels} onResolveInlineComment={onResolveInlineComment} onSendInlineComment={onSendInlineComment} onViewInlineCommentInFile={onViewInlineCommentInFile} reviewerId={entry.reviewerId} renderMarkdown={renderMarkdown} reviewUrl={entry.reviewUrl} /> : null}
				{open && resolvedComments.length > 0 ? <ResolvedInlineComments comments={resolvedComments} externalLink={externalLink} labels={labels} onViewInlineCommentInFile={onViewInlineCommentInFile} reviewerId={entry.reviewerId} renderMarkdown={renderMarkdown} reviewUrl={entry.reviewUrl} /> : null}
			</div>
		</article>
	);
}

function GithubInlineComments({
	comments,
	externalLink: ExternalLink,
	labels,
	onResolveInlineComment,
	onSendInlineComment,
	onViewInlineCommentInFile,
	renderMarkdown,
	reviewerId,
	reviewUrl,
}: {
	comments: InspectorInlineComment[];
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	/** Draws an opened comment's text; without it the text shows as written. */
	renderMarkdown?: (body: string) => ReactNode;
	reviewerId: string;
	reviewUrl?: string;
}) {
	const [open, setOpen] = useState(true);
	if (comments.length === 0) return null;
	return (
		<section className="min-w-0" data-testid="github-inline-comments">
			<button aria-expanded={open} className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs font-medium leading-4 text-muted-foreground transition-colors hover:bg-interactive-hover/20 hover:text-foreground" onClick={() => setOpen((current) => !current)} type="button">
				<ChevronIcon className="size-icon-2xs shrink-0" direction={open ? "down" : "right"} />
				<span>{labels.openComments} · {comments.length}</span>
			</button>
			{open ? <InlineCommentList comments={comments} externalLink={ExternalLink} labels={labels} onResolveInlineComment={onResolveInlineComment} onSendInlineComment={onSendInlineComment} onViewInlineCommentInFile={onViewInlineCommentInFile} reviewerId={reviewerId} renderMarkdown={renderMarkdown} reviewUrl={reviewUrl} /> : null}
		</section>
	);
}

function ResolvedInlineComments({
	comments,
	externalLink: ExternalLink,
	labels,
	onViewInlineCommentInFile,
	renderMarkdown,
	reviewerId,
	reviewUrl,
}: {
	comments: InspectorInlineComment[];
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderMarkdown?: (body: string) => ReactNode;
	reviewerId: string;
	reviewUrl?: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<section className="min-w-0 border-t border-border/60 pt-2" data-testid="github-resolved-comments">
			<button aria-expanded={open} className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs font-medium leading-4 text-muted-foreground transition-colors hover:bg-interactive-hover/20 hover:text-foreground" onClick={() => setOpen((current) => !current)} type="button">
				<ChevronIcon className="size-icon-2xs shrink-0" direction={open ? "down" : "right"} />
				<span>{labels.resolvedComments(comments.length)}</span>
			</button>
			{open ? <InlineCommentList comments={comments} externalLink={ExternalLink} labels={labels} onViewInlineCommentInFile={onViewInlineCommentInFile} reviewerId={reviewerId} renderMarkdown={renderMarkdown} reviewUrl={reviewUrl} /> : null}
		</section>
	);
}

function InlineCommentList({
	comments,
	externalLink,
	labels,
	onResolveInlineComment,
	onSendInlineComment,
	onViewInlineCommentInFile,
	renderMarkdown,
	reviewerId,
	reviewUrl,
}: {
	comments: InspectorInlineComment[];
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	/** Draws an opened comment's text; without it the text shows as written. */
	renderMarkdown?: (body: string) => ReactNode;
	reviewerId: string;
	reviewUrl?: string;
}) {
	const [manuallyResolvedCommentIds, setManuallyResolvedCommentIds] = useState<Set<string>>(() => new Set());
	const [manuallySentCommentIds, setManuallySentCommentIds] = useState<Set<string>>(() => new Set());
	const [resolvingCommentIds, setResolvingCommentIds] = useState<Set<string>>(() => new Set());
	const [resolveErrorCommentIds, setResolveErrorCommentIds] = useState<Set<string>>(() => new Set());
	const [sendingCommentIds, setSendingCommentIds] = useState<Set<string>>(() => new Set());
	const [sendErrorCommentIds, setSendErrorCommentIds] = useState<Set<string>>(() => new Set());
	const keyedComments = comments.map((comment, index) => ({
		...comment,
		id: `${reviewerId}:${comment.url ?? `${comment.file ?? ""}:${comment.line ?? ""}:${index}`}`,
		reviewerId: comment.reviewerId || reviewerId,
		url: comment.url || reviewUrl,
	}));
	return (
		<div className="divide-y divide-border/60">
			{keyedComments.map((comment) => (
				<InlineCommentRow
					comment={comment}
					externalLink={externalLink}
					key={comment.id}
					labels={labels}
					onResolve={!comment.resolved && onResolveInlineComment ? async () => {
						setResolvingCommentIds((current) => new Set(current).add(comment.id));
						setResolveErrorCommentIds((current) => {
							const next = new Set(current);
							next.delete(comment.id);
							return next;
						});
						try {
							await onResolveInlineComment(comment);
							setManuallyResolvedCommentIds((current) => new Set(current).add(comment.id));
						} catch {
							setResolveErrorCommentIds((current) => new Set(current).add(comment.id));
						} finally {
							setResolvingCommentIds((current) => {
								const next = new Set(current);
								next.delete(comment.id);
								return next;
							});
						}
					} : undefined}
					onSend={comment.autoInjectReview === false && onSendInlineComment ? async () => {
						setSendingCommentIds((current) => new Set(current).add(comment.id));
						setSendErrorCommentIds((current) => {
							const next = new Set(current);
							next.delete(comment.id);
							return next;
						});
						try {
							await onSendInlineComment(comment);
							setManuallySentCommentIds((current) => new Set(current).add(comment.id));
						} catch {
							setSendErrorCommentIds((current) => new Set(current).add(comment.id));
						} finally {
							setSendingCommentIds((current) => {
								const next = new Set(current);
								next.delete(comment.id);
								return next;
							});
						}
					} : undefined}
					onViewInFile={comment.file && onViewInlineCommentInFile ? () => onViewInlineCommentInFile(comment) : undefined}
					renderMarkdown={renderMarkdown}
					resolveError={resolveErrorCommentIds.has(comment.id)}
					resolvedSuccess={manuallyResolvedCommentIds.has(comment.id)}
					resolving={resolvingCommentIds.has(comment.id)}
					sendError={sendErrorCommentIds.has(comment.id)}
					sent={Boolean(comment.autoInjectReview) || manuallySentCommentIds.has(comment.id)}
					sending={sendingCommentIds.has(comment.id)}
				/>
			))}
		</div>
	);
}

function InlineCommentRow({
	comment,
	externalLink: ExternalLink,
	labels,
	onResolve,
	onSend,
	onViewInFile,
	renderMarkdown,
	resolveError = false,
	resolvedSuccess = false,
	resolving = false,
	sendError = false,
	sending = false,
	sent,
}: {
	comment: InspectorInlineComment & { id: string; reviewerId?: string };
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onResolve?: () => void;
	onSend?: () => void;
	onViewInFile?: () => void;
	renderMarkdown?: (body: string) => ReactNode;
	resolveError?: boolean;
	resolvedSuccess?: boolean;
	resolving?: boolean;
	sendError?: boolean;
	sending?: boolean;
	sent: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const body = comment.body?.trim();
	const fileLabel = comment.file ? `${comment.file}${comment.line ? `:${comment.line}` : ""}` : labels.commentNumber(1);
	// A bot writes HTML and markdown (CodeRabbit opens with a hidden comment and
	// an icon), so the one-line preview is the first line of its words.
	const lines = body ? commentTextLines(body) : [];
	const preview = lines[0] ?? "";
	const hasHiddenLines = lines.length > 1 || Boolean(renderMarkdown && body && body !== preview);
	const rendered = expanded && body && renderMarkdown;
	const { ref: previewRef, isOverflowing: previewOverflows } = useRenderedOverflow<HTMLSpanElement>(preview, "horizontal", !expanded);
	const canExpand = hasHiddenLines || previewOverflows;
	useEffect(() => {
		if (!canExpand && expanded) setExpanded(false);
	}, [canExpand, expanded]);
	const copy = async (value?: string) => {
		if (!value) return;
		try {
			await navigator.clipboard?.writeText(value);
		} catch {
			// Clipboard access may be unavailable in tests or restricted contexts.
		}
	};
	return (
		<div className="relative flex min-w-0 flex-col gap-1.5 py-2.5 text-xs">
			<div
				{...(canExpand ? { "aria-expanded": expanded, role: "button", tabIndex: 0 } : {})}
				className={cn("w-full min-w-0 rounded-md py-1 text-left transition-colors", canExpand && "cursor-pointer hover:bg-interactive-hover/20")}
				onClick={canExpand ? () => setExpanded((current) => !current) : undefined}
				onKeyDown={canExpand ? (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						setExpanded((current) => !current);
					}
				} : undefined}
			>
				<span className="flex min-w-0 items-start gap-2">
					<span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-2xs font-semibold text-foreground">
						{canExpand ? <ChevronIcon className="size-icon-2xs shrink-0 text-passive" direction={expanded ? "down" : "right"} /> : null}
						<span className="truncate" title={fileLabel}>{fileLabel}</span>
					</span>
					<span className="flex shrink-0 items-center justify-end" onClick={(event) => event.stopPropagation()}>
						{sent ? (
							<span aria-label={labels.sentToWorkerAgent} className="inline-flex size-7 items-center justify-center rounded-md text-success" role="status" title={labels.sentToWorkerAgent}>
								<CheckIcon className="size-icon-xs shrink-0" />
							</span>
						) : null}
					</span>
					<span className="relative flex shrink-0 items-start justify-end" onClick={(event) => event.stopPropagation()}>
						<button aria-expanded={menuOpen} aria-label="Comment actions" className="inline-flex size-7 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition-colors hover:border-border-strong hover:bg-interactive-hover hover:text-foreground" onClick={() => setMenuOpen((current) => !current)} type="button">
							<MoreHorizontalIcon className="size-icon-xs" />
						</button>
						{menuOpen ? (
							<div className="isolate absolute right-0 top-8 z-[100] flex w-40 flex-col rounded-md border border-border-strong bg-[var(--color-bg-settings-menu)] p-1 text-2xs shadow-[0_16px_40px_rgba(0,0,0,0.65)]">
								{onSend && !sent ? <button className="rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-60" data-telemetry-id="inspector.comment_send_to_agent" disabled={sending} onClick={() => { setMenuOpen(false); onSend(); }} type="button">{labels.sendToWorkerAgent}</button> : null}
								{onResolve ? <button className="rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-60" data-telemetry-id="inspector.comment_resolve" disabled={resolving} onClick={() => void onResolve()} type="button">{labels.resolveComment}</button> : null}
								{onViewInFile ? <button className="rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-interactive-hover hover:text-foreground" data-telemetry-id="inspector.comment_view_in_file" onClick={onViewInFile} type="button">{labels.viewInFile}</button> : null}
								{comment.url ? <ExternalLink className="rounded px-2 py-1.5 text-muted-foreground no-underline hover:bg-interactive-hover hover:text-foreground" href={comment.url}>Open on GitHub</ExternalLink> : null}
								{comment.url ? <button className="rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-interactive-hover hover:text-foreground" onClick={() => void copy(comment.url)} type="button">Copy comment link</button> : null}
							</div>
						) : null}
					</span>
				</span>
				{body && !rendered ? <span data-overflow-axis="horizontal" ref={previewRef} className={cn("mt-1 block min-w-0 text-muted-foreground", expanded ? "whitespace-pre-wrap break-words" : "truncate")}>{expanded ? body : preview}</span> : null}
			</div>
			{/* Outside the toggle, so a link or a <details> in the text works without folding the comment. */}
			{rendered ? <ReviewMarkdownBody body={body} clamped={false} renderMarkdown={renderMarkdown} testId="inline-comment-body" /> : null}
			{resolvedSuccess ? <p className="m-0 text-2xs font-medium text-success">{labels.resolvedReview}</p> : null}
			{resolveError ? <p className="m-0 text-2xs font-medium text-error">{labels.resolveReviewFailed}</p> : null}
			{sendError && !sent ? <p className="m-0 text-2xs font-medium text-error">{labels.sendToWorkerAgentError}</p> : null}
		</div>
	);
}

function ReviewSummaryCard({
	actor,
	body: rawBody,
	externalLink,
	isBot = false,
	isEarlier = false,
	labels,
	inlineComments = [],
	onOpenInAOBrowser,
	onResolveInlineComment,
	onSendInlineComment,
	onSendReviewSummary,
	onViewInlineCommentInFile,
	renderAvatar,
	renderMarkdown,
	resolvedComments = [],
	source,
	testId,
	timestamp,
	url,
	verdict,
}: {
	actor: string;
	body?: string;
	externalLink: ExternalLinkComponent;
	isBot?: boolean;
	isEarlier?: boolean;
	labels: InspectorReviewLabels;
	inlineComments?: InspectorInlineComment[];
	onOpenInAOBrowser?: (url: string) => void;
	onResolveInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendInlineComment?: (comment: InspectorInlineComment & { reviewerId?: string }) => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	onViewInlineCommentInFile?: (comment: InspectorInlineComment & { reviewerId?: string }) => void;
	renderAvatar: (harness: string) => ReactNode;
	renderMarkdown: (body: string) => ReactNode;
	resolvedComments?: InspectorInlineComment[];
	source: InspectorReviewSummaryAction["source"];
	testId: string;
	timestamp: string;
	url?: string | null;
	verdict: InspectorVerdict;
}) {
	const [expanded, setExpanded] = useState(false);
	const trimmed = rawBody?.trim();
	const body = trimmed ? trimmed.replace(/\n{3,}/g, "\n\n") : trimmed;
	const { ref: bodyRef, isOverflowing } = useRenderedOverflow<HTMLDivElement>(body ?? "", "vertical", !expanded);
	useEffect(() => setExpanded(false), [body]);
	return (
		<article className="flex min-w-0 flex-col gap-1 rounded-md bg-overlay/50 px-2.5 py-2.5">
			<span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-1.5 gap-y-1 @max-[420px]/inspector:grid-cols-[minmax(0,1fr)_auto]">
				<span className="inline-flex min-w-0 items-center gap-1.5">
					<span className="inline-flex min-w-0 flex-1 items-center gap-1 text-micro font-medium text-muted-foreground">
						{renderAvatar(actor)}
						<span className="truncate">{actor}</span>
						{isBot ? <span className="shrink-0 font-mono text-micro text-passive">{labels.bot}</span> : null}
					</span>
					<VerdictBadge className="shrink-0" verdict={verdict} />
				</span>
				<span className="ml-auto inline-flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-right text-micro text-passive @max-[420px]/inspector:col-span-2 @max-[420px]/inspector:col-start-1 @max-[420px]/inspector:row-start-2 @max-[420px]/inspector:ml-0 @max-[420px]/inspector:justify-self-start @max-[420px]/inspector:text-left">
					{isEarlier ? <span>{labels.earlierPass}</span> : null}
					<span className="font-mono">{timestamp}</span>
				</span>
				<ReviewSummaryActions body={body ?? ""} className="@max-[420px]/inspector:col-start-2 @max-[420px]/inspector:row-start-1" externalLink={externalLink} labels={labels} onOpenInAOBrowser={onOpenInAOBrowser} onSendReviewSummary={onSendReviewSummary} reviewerId={actor} source={source} url={url} />
			</span>
			{body ? (
				<ReviewMarkdownBody
					body={body}
					clamped={!expanded}
					elementRef={bodyRef}
					renderMarkdown={renderMarkdown}
					testId={testId}
				/>
			) : null}
			<ReviewLinks
				clamped={isOverflowing}
				expanded={expanded}
				labels={labels}
				onExpandedChange={() => setExpanded((open) => !open)}
			/>
			<GithubInlineComments
				comments={inlineComments}
				externalLink={externalLink}
				labels={labels}
				onResolveInlineComment={onResolveInlineComment}
				onSendInlineComment={onSendInlineComment}
				onViewInlineCommentInFile={onViewInlineCommentInFile}
				renderMarkdown={renderMarkdown}
				reviewerId={actor}
				reviewUrl={url ?? undefined}
			/>
			{resolvedComments.length > 0 ? (
				<ResolvedInlineComments
					comments={resolvedComments}
					externalLink={externalLink}
					labels={labels}
					onViewInlineCommentInFile={onViewInlineCommentInFile}
					renderMarkdown={renderMarkdown}
					reviewerId={actor}
					reviewUrl={url ?? undefined}
				/>
			) : null}
		</article>
	);
}

function ReviewMarkdownBody({
	body,
	clamped,
	elementRef,
	renderMarkdown,
	testId,
}: {
	body: string;
	clamped: boolean;
	elementRef?: RefObject<HTMLDivElement | null>;
	renderMarkdown: (body: string) => ReactNode;
	testId: string;
}) {
	return (
		<div
			className={cn(
				"min-w-0 select-text break-words text-xs leading-relaxed text-muted-foreground",
				"[&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-2",
				"[&_code]:rounded [&_code]:bg-muted/55 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-foreground",
				"[&_li]:my-0.5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:my-1.5 [&_pre]:my-2",
				"[&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/35 [&_pre]:p-2",
				"[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_strong]:text-foreground [&_table]:my-2 [&_table]:w-full",
				"[&_table]:border-collapse [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1",
				"[&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:text-foreground",
				"[&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-4 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
				// line-clamp counts lines of text only: a table or a <details> block in a
				// bot's comment would still show in full, so the height is capped too.
				clamped && "line-clamp-4 max-h-[6lh] overflow-hidden",
			)}
			data-testid={testId}
			data-overflow-axis="vertical"
			ref={elementRef}
		>
			{renderMarkdown(body)}
		</div>
	);
}

function ReviewSummaryActions({
	body,
	className,
	externalLink: ExternalLink,
	labels,
	onOpenInAOBrowser,
	onRequestRereview,
	onSendReviewSummary,
	pullRequestUrl,
	reviewerId,
	source,
	url,
}: {
	body: string;
	className?: string;
	externalLink: ExternalLinkComponent;
	labels: InspectorReviewLabels;
	onOpenInAOBrowser?: (url: string) => void;
	onRequestRereview?: () => Promise<void> | void;
	onSendReviewSummary?: (summary: InspectorReviewSummaryAction) => Promise<void> | void;
	pullRequestUrl?: string;
	reviewerId: string;
	source: InspectorReviewSummaryAction["source"];
	url?: string | null;
}) {
	const [menuOpen, setMenuOpen] = useState(false);
	const menuRef = useClickAway<HTMLSpanElement>(menuOpen, () => setMenuOpen(false));
	const [rereviewState, setRereviewState] = useState<"idle" | "requesting" | "requested" | "error">("idle");
	const [sendState, setSendState] = useState<"idle" | "sending" | "sent" | "error">("idle");
	const canSend = Boolean(body && onSendReviewSummary);
	if (!url && !canSend && !onRequestRereview) return null;
	const requestRereview = async () => {
		if (!onRequestRereview || rereviewState === "requesting") return;
		setRereviewState("requesting");
		try {
			await onRequestRereview();
			setRereviewState("requested");
		} catch {
			setRereviewState("error");
		}
	};
	const send = async () => {
		if (!onSendReviewSummary || !body || sendState === "sending") return;
		setSendState("sending");
		try {
			await onSendReviewSummary({ body, pullRequestUrl, reviewerId, source, url });
			setSendState("sent");
		} catch {
			setSendState("error");
		}
	};
	return (
		<span className={cn("relative flex shrink-0", className)} onClick={(event) => event.stopPropagation()} ref={menuRef}>
			<button aria-expanded={menuOpen} aria-label={labels.reviewActions} className="inline-flex size-7 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition-colors hover:border-border-strong hover:bg-interactive-hover hover:text-foreground" onClick={() => setMenuOpen((current) => !current)} type="button">
				<MoreHorizontalIcon className="size-icon-xs" />
			</button>
			{menuOpen ? (
				<span className="isolate absolute right-0 top-8 z-[100] flex w-48 flex-col rounded-md border border-border-strong bg-[var(--color-bg-settings-menu)] p-1 text-2xs shadow-[0_16px_40px_rgba(0,0,0,0.65)]">
					{canSend ? <button data-telemetry-id="inspector.review_send_to_agent" className={cn("rounded px-2 py-1.5 text-left hover:bg-interactive-hover disabled:pointer-events-none", sendState === "sent" ? "text-success" : sendState === "error" ? "text-error" : "text-muted-foreground hover:text-foreground")} disabled={sendState === "sending" || sendState === "sent"} onClick={() => void send()} type="button">{sendState === "sent" ? labels.sentToWorkerAgent : sendState === "error" ? labels.sendToWorkerAgentError : labels.sendToWorkerAgent}</button> : null}
					{onRequestRereview ? <button data-telemetry-id="inspector.review_rerequest" className={cn("rounded px-2 py-1.5 text-left hover:bg-interactive-hover disabled:pointer-events-none", rereviewState === "requested" ? "text-success" : rereviewState === "error" ? "text-error" : "text-muted-foreground hover:text-foreground")} disabled={rereviewState === "requesting" || rereviewState === "requested"} onClick={() => void requestRereview()} type="button">{rereviewState === "requested" ? labels.rereviewRequested : rereviewState === "error" ? labels.rereviewRequestFailed : labels.requestRereviewPR}</button> : null}
					{url && onOpenInAOBrowser ? <button className="rounded px-2 py-1.5 text-left text-muted-foreground hover:bg-interactive-hover hover:text-foreground" data-telemetry-id="inspector.review_open_in_browser" onClick={() => onOpenInAOBrowser(url)} type="button">{labels.openInAOBrowser}</button> : null}
					{url ? <ExternalLink className="rounded px-2 py-1.5 text-muted-foreground no-underline hover:bg-interactive-hover hover:text-foreground" href={url}>{labels.openInSystemBrowser}</ExternalLink> : null}
				</span>
			) : null}
		</span>
	);
}

function useClickAway<T extends HTMLElement>(open: boolean, onDismiss: () => void) {
	const ref = useRef<T | null>(null);
	const onDismissRef = useRef(onDismiss);
	onDismissRef.current = onDismiss;
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (!ref.current?.contains(event.target as Node)) onDismissRef.current();
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open]);
	return ref;
}

function ReviewLinks({
	clamped,
	expanded,
	labels,
	onExpandedChange,
}: {
	clamped: boolean;
	expanded: boolean;
	labels: InspectorReviewLabels;
	onExpandedChange: () => void;
}) {
	if (!clamped) return null;
	return (
		<span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-micro text-passive">
			<button className="font-medium transition-colors hover:text-foreground" onClick={onExpandedChange} type="button">
				{expanded ? labels.showLess : labels.showMore}
			</button>
		</span>
	);
}

function useRenderedOverflow<T extends HTMLElement>(contentKey: string, axis: "horizontal" | "vertical", active = true) {
	const ref = useRef<T | null>(null);
	const [isOverflowing, setIsOverflowing] = useState(false);
	useEffect(() => {
		if (!active) return;
		const element = ref.current;
		if (!element) return;
		const update = () => {
			const next = axis === "horizontal"
				? element.scrollWidth > element.clientWidth + 1
				: element.scrollHeight > element.clientHeight + 1;
			setIsOverflowing(next);
		};
		update();
		window.addEventListener("resize", update);
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
		observer?.observe(element);
		return () => {
			window.removeEventListener("resize", update);
			observer?.disconnect();
		};
	}, [active, axis, contentKey]);
	return { ref, isOverflowing };
}
