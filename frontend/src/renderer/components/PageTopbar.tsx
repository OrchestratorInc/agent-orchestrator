import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentPropsWithoutRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { hasLinuxWindowChrome, hasMacWindowChrome } from "../lib/window-chrome";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { cn } from "../lib/utils";
import { NotificationCenter } from "./NotificationCenter";
import { useIsMobile } from "../hooks/use-mobile";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { useSidebarChromeClearanceRef } from "../hooks/useSidebarChromeGeometry";
import { sidebarOccupiesLayout, useUiStore } from "../stores/ui-store";

/**
 * The one page topbar. Every center-panel page (board, automations, archive,
 * settings, artifacts, session chrome) renders its header through this module.
 * The panel owns trailing workspace controls; page and session headers reserve
 * their measured width. Pages supply a lead (where am I) and actions.
 *
 * - `PageTopbar` is the page header row (lead + actions).
 * - `SessionTabsTopbar` is the same frame around a session's tab strip.
 */

// Only macOS draws app content under a hidden titlebar. Windows has its own
// titlebar above the panel and Linux keeps the native frame.
const usesNativeDragRegion = hasMacWindowChrome();
export const dragStyle = usesNativeDragRegion ? ({ WebkitAppRegion: "drag" } as CSSProperties) : undefined;
export const noDragStyle = usesNativeDragRegion ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;

const TopbarTrailingActionsContext = createContext<HTMLDivElement | null>(null);

/** The panel owns the trailing group and its measured width. With the Notifications
 * revamp the bell lives in the sidebar footer, and joins this group only while the
 * window hides the sidebar. */
export function PageTopbarSurface({ children, notifications = false }: { children: ReactNode; notifications?: boolean }) {
	// Global settings replaces the visible page while its routed session stays
	// mounted: session controls must not portal over it.
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const revamp = useNotificationsRevampEnabled();
	const sidebarHidden = useIsMobile();
	const showBell = !revamp || sidebarHidden;
	const [hasControls, setHasControls] = useState(false);
	const surfaceRef = useRef<HTMLDivElement>(null);
	const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		const surface = surfaceRef.current;
		const controls = actionsHost?.parentElement;
		if (!surface || !controls) return;
		let lastWidth = -1;
		const applyWidth = (width: number) => {
			const rounded = Math.round(width * 2) / 2;
			if (rounded === lastWidth) return;
			lastWidth = rounded;
			surface.style.setProperty("--topbar-trailing-width", `${rounded}px`);
			setHasControls(rounded > 0);
		};
		applyWidth(controls.getBoundingClientRect().width);
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			const width = entry?.borderBoxSize?.[0]?.inlineSize ?? controls.getBoundingClientRect().width;
			applyWidth(width);
		});
		observer.observe(controls);
		return () => {
			observer.disconnect();
			surface.style.removeProperty("--topbar-trailing-width");
			setHasControls(false);
		};
	}, [actionsHost]);

	return (
		<TopbarTrailingActionsContext.Provider value={notifications && !settingsOpen ? actionsHost : null}>
			<div className={cn("center-panel-surface relative", (revamp ? hasControls : notifications) && "has-topbar-controls")} ref={surfaceRef}>
				{dragStyle ? <div aria-hidden="true" className="panel-topbar-drag-band" data-testid="panel-topbar-drag-band" style={dragStyle} /> : null}
				{children}
				{/* MUST follow the page in the DOM: Electron builds the macOS window-drag
				    region in document order, so a no-drag group placed before the page
				    header would be swallowed by the header's drag rect. */}
				{notifications ? (
					<PageTopbarActions className="panel-topbar-controls" data-testid="panel-topbar-controls">
						<div className="contents" ref={setActionsHost} />
						{showBell ? <NotificationCenter style={noDragStyle} /> : null}
					</PageTopbarActions>
				) : null}
			</div>
		</TopbarTrailingActionsContext.Provider>
	);
}

/** Session controls join the panel's trailing group. */
export function PageTopbarTrailingAction({ children }: { children: ReactNode }) {
	const host = useContext(TopbarTrailingActionsContext);
	return host ? createPortal(children, host) : null;
}

/**
 * Gives a view kept alive by KeepRecentAlive its own place in the trailing
 * group, attached only while the view is shown: a hidden Activity hides the
 * view's DOM but not what it portals.
 */
export function PageTopbarTrailingScope({ children }: { children: ReactNode }) {
	const host = useContext(TopbarTrailingActionsContext);
	const [container] = useState(() => {
		const element = document.createElement("div");
		element.style.display = "contents";
		return element;
	});
	return (
		<TopbarTrailingActionsContext.Provider value={host ? container : null}>
			<AttachTrailingScope container={container} host={host} />
			{children}
		</TopbarTrailingActionsContext.Provider>
	);
}

function AttachTrailingScope({ container, host }: { container: HTMLDivElement; host: HTMLDivElement | null }) {
	useLayoutEffect(() => {
		if (!host) return;
		host.append(container);
		return () => container.remove();
	}, [container, host]);
	return null;
}

// Linux's fixed navigation cluster extends beyond the collapsed sidebar.
// macOS clearance comes from the center-panel-titlebar CSS; Windows has its
// own titlebar above the panel.
function usePageTopbarPaddingLeft() {
	const isSidebarOpen = useUiStore(sidebarOccupiesLayout);
	return !isSidebarOpen && hasLinuxWindowChrome()
		? "calc(var(--size-titlebar-content-offset-linux) - var(--size-center-panel-inline-inset))"
		: "var(--space-4_5)";
}

function PageTopbarFrame({ className, ...props }: ComponentProps<"header">) {
	useTelemetrySurface("topbar");
	return <header className={cn("flex h-toolbar w-full shrink-0 items-center", className)} data-telemetry-surface="topbar" style={dragStyle} {...props} />;
}

export const topbarTitleClass = "text-brand font-semibold tracking-tight leading-5 text-foreground whitespace-nowrap";

export function PageTopbar({
	lead,
	actions,
	className,
	...props
}: Omit<ComponentProps<"header">, "children" | "style"> & {
	/** Orientation: the page's title or crumb. */
	lead?: ReactNode;
	/** High-value page actions, right-aligned. */
	actions?: ReactNode;
}) {
	const paddingLeft = usePageTopbarPaddingLeft();
	// On macOS, the sidebar's live width, so the title's clearance
	// (styles.css) follows the sidebar's animation instead of switching at once.
	const clearanceRef = useSidebarChromeClearanceRef<HTMLElement>(hasMacWindowChrome());
	return (
		<PageTopbarFrame
			ref={clearanceRef}
			className={cn("workspace-topbar-container center-panel-titlebar relative z-chrome gap-3 border-b border-border-strong pr-(--gap-topbar-control)", className)}
			style={{ ...dragStyle, paddingLeft: hasMacWindowChrome() ? undefined : paddingLeft }}
			{...props}
		>
			<div className="flex min-w-0 flex-1 items-center gap-2.5">
				{lead}
			</div>
			<PageTopbarActions>
				{actions}
			</PageTopbarActions>
		</PageTopbarFrame>
	);
}

/** Title with an optional leading icon, the standard lead for a page. */
export function PageTopbarTitle({
	as: Component = "span",
	icon,
	children,
	...props
}: Omit<ComponentPropsWithoutRef<"span">, "className"> & { as?: "span" | "h1"; icon?: ReactNode }) {
	return (
		<Component className={cn(topbarTitleClass, "inline-flex min-w-0 items-center gap-1.5")} {...props}>
			{icon}
			<span className="max-w-content-max truncate">{children}</span>
		</Component>
	);
}

/**
 * Right-aligned action cluster. Controls inside never start a window drag
 * (styles.css punches them out of the header's drag region), but the cluster
 * itself stays draggable: it is the band's full height, so a no-drag container
 * would kill drag and double-click-to-zoom in every gap between its controls.
 */
export function PageTopbarActions({ className, children, ...props }: ComponentProps<"div">) {
	return (
		<div
			className={cn("workspace-topbar-actions shrink-0", className)}
			data-testid="workspace-topbar-actions"
			{...props}
		>
			{children}
		</div>
	);
}

/**
 * The session tab strip's frame. Terminal and chat sessions render different
 * tabs but share this chrome: surface, window-control clearance, and the
 * trailing action region.
 */
export function SessionTabsTopbar({
	className,
	leading,
	tabs,
	tabsTrailing,
	actions,
	clearanceRef,
	regionWidth = "100%",
	clearanceClassName,
	hideActions = false,
	fullscreen = false,
}: {
	className?: string;
	/** Sits right before the first tab (e.g. a bot's session: the way back to the bot). */
	leading?: ReactNode;
	tabs: ReactNode;
	/** Sits right after the last tab (e.g. New terminal). */
	tabsTrailing?: ReactNode;
	actions?: ReactNode;
	clearanceRef?: Ref<HTMLDivElement>;
	regionWidth?: number | string;
	/** Window-control clearance classes for the tabs region. */
	clearanceClassName?: string;
	hideActions?: boolean;
	/** Native fullscreen hides the panel-owned controls outside this subtree. */
	fullscreen?: boolean;
}) {
	return (
		<PageTopbarFrame className={cn("items-stretch bg-sidebar", className)}>
			<div className="session-topbar-surface flex min-w-0 flex-1" data-testid="session-workspace-topbar">
				<div
					className={cn("flex min-w-0 shrink items-stretch", clearanceClassName)}
					data-testid="session-terminal-region"
					ref={clearanceRef}
					style={{ width: regionWidth }}
				>
					{leading}
					{tabs}
					{tabsTrailing ? (
						<div className="workspace-topbar-actions shrink-0 pl-(--gap-topbar-control)" data-testid="session-tab-strip-action">
							{tabsTrailing}
						</div>
					) : null}
				</div>
				{!hideActions || fullscreen ? (
					<div
						className="session-topbar-actions ml-auto flex shrink-0 items-center"
						data-testid="session-action-region"
						data-fullscreen={fullscreen || undefined}
					>
						{hideActions ? null : actions}
						{fullscreen ? <NotificationCenter style={noDragStyle} /> : null}
					</div>
				) : null}
			</div>
		</PageTopbarFrame>
	);
}
