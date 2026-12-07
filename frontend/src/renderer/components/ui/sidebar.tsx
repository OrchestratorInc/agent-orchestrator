"use client";

import { hideActiveSessionPreview } from "../../hooks/useSessionPreviewHover";
import { setSidebarChromeGeometry, useSidebarChromeGeometry } from "../../hooks/useSidebarChromeGeometry";
import { SHELL_SPRING, stepSpring, type SpringState } from "../../lib/motion";
import { SHELL_PANEL_SPRING } from "../../lib/motion-spring";
import { isMacPlatform } from "../../lib/platform";
import { beginShellSweep } from "../../lib/shell-sweep";

import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { PanelLeftIcon } from "@/components/app-icons";
import { useReducedMotion } from "motion/react";
import { Slot } from "radix-ui";
import { useTranslation } from "react-i18next";

import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Pressable } from "@/components/ui/pressable";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const SIDEBAR_COOKIE_NAME = "sidebar_state";
const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;
const SIDEBAR_WIDTH = "var(--size-sidebar-default)";
const SIDEBAR_WIDTH_MOBILE = "var(--size-sidebar-mobile)";
const SIDEBAR_WIDTH_ICON = "var(--size-sidebar-icon)";
type SidebarContextProps = {
	state: "expanded" | "collapsed";
	open: boolean;
	setOpen: (open: boolean) => void;
	openMobile: boolean;
	setOpenMobile: (open: boolean) => void;
	isMobile: boolean;
	toggleSidebar: () => void;
	/** False until after the first paint — suppresses open/close transitions on initial load. */
	isReady: boolean;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);

function useSidebar() {
	const context = React.useContext(SidebarContext);
	if (!context) {
		throw new Error("useSidebar must be used within a SidebarProvider.");
	}

	return context;
}

function SidebarProvider({
	defaultOpen = true,
	open: openProp,
	onOpenChange: setOpenProp,
	className,
	style,
	children,
	keyboardShortcut = true,
	...props
}: React.ComponentProps<"div"> & {
	defaultOpen?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	keyboardShortcut?: boolean;
}) {
	const isMobile = useIsMobile();
	const [openMobile, setOpenMobile] = React.useState(false);

	// This is the internal state of the sidebar.
	// We use openProp and setOpenProp for control from outside the component.
	const [_open, _setOpen] = React.useState(defaultOpen);
	const open = openProp ?? _open;

	const [isReady, setIsReady] = React.useState(false);
	React.useEffect(() => {
		// Arm animations once mounted, open or not: the mount itself is instant
		// (Motion's initial={false}), and a sidebar that launches collapsed must
		// spring on its first expand like every later one.
		setIsReady(true);
	}, []);
	const setOpen = React.useCallback(
		(value: boolean | ((value: boolean) => boolean)) => {
			const openState = typeof value === "function" ? value(open) : value;
			if (setOpenProp) {
				setOpenProp(openState);
			} else {
				_setOpen(openState);
			}

			// This sets the cookie to keep the sidebar state.
			document.cookie = `${SIDEBAR_COOKIE_NAME}=${openState}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`;
		},
		[setOpenProp, open],
	);

	// Helper to toggle the sidebar.
	const toggleSidebar = React.useCallback(() => {
		return isMobile ? setOpenMobile((open) => !open) : setOpen((open) => !open);
	}, [isMobile, setOpen, setOpenMobile]);

	// Adds a keyboard shortcut to toggle the sidebar.
	React.useEffect(() => {
		if (!keyboardShortcut) return;
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key === "b" && (event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				toggleSidebar();
			}
		};

		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [keyboardShortcut, toggleSidebar]);

	// We add a state so that we can do data-state="expanded" or "collapsed".
	// This makes it easier to style the sidebar with Tailwind classes.
	const state = open ? "expanded" : "collapsed";

	const contextValue = React.useMemo<SidebarContextProps>(
		() => ({
			state,
			open,
			setOpen,
			isMobile,
			openMobile,
			setOpenMobile,
			toggleSidebar,
			isReady,
		}),
		[state, open, setOpen, isMobile, openMobile, setOpenMobile, toggleSidebar, isReady],
	);

	return (
		<SidebarContext.Provider value={contextValue}>
			<div
				data-slot="sidebar-wrapper"
				style={
					{
						"--sidebar-width": SIDEBAR_WIDTH,
						"--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
						...style,
					} as React.CSSProperties
				}
				className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
				{...props}
			>
				{children}
			</div>
		</SidebarContext.Provider>
	);
}

function Sidebar({
	side = "left",
	variant = "sidebar",
	collapsible = "offcanvas",
	className,
	children,
	resizeScopeRef,
	...props
}: React.ComponentProps<"div"> & {
	side?: "left" | "right";
	variant?: "sidebar" | "floating" | "inset";
	collapsible?: "offcanvas" | "icon" | "rail" | "none";
	resizeScopeRef?: React.RefObject<HTMLDivElement | null>;
}) {
	const { t } = useTranslation();
	const prefersReducedMotion = useReducedMotion();
	const { isMobile, state, openMobile, setOpenMobile, isReady } = useSidebar();
	const gapRef = React.useRef<HTMLDivElement>(null);
	const containerRef = React.useRef<HTMLDivElement>(null);
	const sidebarRootRef = React.useRef<HTMLDivElement>(null);
	const setRootRef = React.useCallback((node: HTMLDivElement | null) => {
		sidebarRootRef.current = node;
		if (resizeScopeRef) resizeScopeRef.current = node;
	}, [resizeScopeRef]);
	const isRail = collapsible === "rail";
	const chromeGeometryActive = !isMobile && side === "left" && collapsible !== "none";
	useSidebarChromeGeometry(chromeGeometryActive, gapRef, containerRef, isRail);

	const animatesToggle = isReady && !prefersReducedMotion;
	const isOffcanvasCollapsed = state === "collapsed" && collapsible === "offcanvas";
	const isIconCollapsed = state === "collapsed" && collapsible === "icon";
	// A rail keeps the container's full width and layout and clips it to the
	// rail (styles.css), so nothing inside reflows or moves while it narrows.
	const isRailCollapsed = state === "collapsed" && collapsible === "rail";

	const gapTargetWidth =
		isOffcanvasCollapsed
			? "0px"
			: isRailCollapsed
				? "var(--sidebar-width-rail)"
			: isIconCollapsed
				? variant === "floating" || variant === "inset"
					? "calc(var(--sidebar-width-icon) + 1rem)"
					: "var(--sidebar-width-icon)"
				: "var(--ao-sidebar-w, var(--sidebar-width))";
	const gapStyle = React.useMemo(() => ({ width: gapTargetWidth }), [gapTargetWidth]);

	// Drive desktop left/right sidebar toggles with one live-layout spring rAF
	// loop so `<main>`, the sidebar's clip/transform, the macOS inset overlap,
	// and header clearance move together frame-by-frame in lockstep with zero
	// forced sync layout reads and zero post-layout ResizeObserver second passes.
	const springRef = React.useRef<SpringState | null>(null);
	const prevStateRef = React.useRef(state);
	React.useLayoutEffect(() => {
		const prev = prevStateRef.current;
		prevStateRef.current = state;
		const gap = gapRef.current;
		const container = containerRef.current;
		const root = sidebarRootRef.current;
		if (!gap || !container || !root || collapsible === "none" || isMobile) return;
		const clearSweepStyles = () => {
			container.style.removeProperty("clip-path");
			container.style.removeProperty("transform");
			container.style.removeProperty("will-change");
			root.style.removeProperty("margin-right");
			root.removeAttribute("data-sidebar-sweeping");
		};
		if (!animatesToggle || prev === state || collapsible === "icon") {
			springRef.current = null;
			clearSweepStyles();
			gap.style.width = gapTargetWidth;
			if (isOffcanvasCollapsed) {
				container.style.transform = side === "left" ? "translate3d(-100%, 0, 0)" : "translate3d(100%, 0, 0)";
			}
			return;
		}

		// Dismiss any open row preview immediately so Floating UI's autoUpdate
		// does not run getBoundingClientRect() on <html> every frame mid-collapse.
		hideActiveSessionPreview();

		const expandedWidth = container.getBoundingClientRect().width;
		if (expandedWidth <= 0) {
			springRef.current = null;
			clearSweepStyles();
			gap.style.width = gapTargetWidth;
			return;
		}
		const isCollapsed = state === "collapsed";
		const railWidth = isRail
			? (Number.parseFloat(getComputedStyle(gap).getPropertyValue("--sidebar-width-rail")) || 48)
			: 0;
		const macWindowed = isMacPlatform() && !root.closest(".app-shell-root")?.classList.contains("native-fullscreen");
		const macInset = macWindowed
			? (Number.parseFloat(getComputedStyle(root).getPropertyValue("--size-center-panel-inset-mac")) || 8)
			: 0;
		const collapsedWidth = isRail ? railWidth : 0;
		const span = Math.max(1, expandedWidth - collapsedWidth);
		const target = isCollapsed ? collapsedWidth : expandedWidth;

		if (!springRef.current) {
			const start = isCollapsed ? expandedWidth : collapsedWidth;
			springRef.current = { x: start, v: 0 };
		}
		const spring = springRef.current;
		const springConfig = isRail ? SHELL_SPRING : SHELL_PANEL_SPRING;

		root.setAttribute("data-sidebar-sweeping", "true");
		const endSweep = beginShellSweep();
		container.style.willChange = isRail ? "clip-path" : "transform";

		let lastGapPx = -1;
		let lastMarginPx = Number.NaN;
		let lastClip = "";
		let lastTx = Number.NaN;
		const applyFrame = () => {
			const width = Math.round(Math.max(collapsedWidth, Math.min(expandedWidth, spring.x)));
			const openFrac = (width - collapsedWidth) / span;
			if (width !== lastGapPx) {
				gap.style.width = `${width}px`;
				lastGapPx = width;
			}
			if (macInset > 0) {
				const marginPx = Math.round(-macInset * openFrac);
				if (marginPx !== lastMarginPx) {
					root.style.marginRight = `${marginPx}px`;
					lastMarginPx = marginPx;
				}
			}
			if (isRail) {
				const covered = Math.round(expandedWidth - width);
				const nextClip = covered > 0 ? `inset(0 ${covered}px 0 0)` : "";
				if (nextClip !== lastClip) {
					if (nextClip) container.style.clipPath = nextClip;
					else container.style.removeProperty("clip-path");
					lastClip = nextClip;
				}
			} else {
				const sign = side === "left" ? -1 : 1;
				const tx = Math.round(sign * (1 - openFrac) * expandedWidth);
				if (tx !== lastTx) {
					container.style.transform = `translate3d(${tx}px, 0, 0)`;
					lastTx = tx;
				}
			}
			if (chromeGeometryActive && isMacPlatform()) {
				const railProgress = isRail ? Math.round(Math.max(0, Math.min(1, 1 - openFrac)) * 1000) / 1000 : undefined;
				setSidebarChromeGeometry(
					isRail
						? { width, progress: 0, rail: railProgress }
						: { width, progress: Math.round(Math.max(0, Math.min(1, 1 - openFrac)) * 1000) / 1000 },
				);
			}
		};
		applyFrame();

		let frame = 0;
		let last: number | null = null;
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			window.cancelAnimationFrame(frame);
			window.clearTimeout(backstop);
			springRef.current = null;
			clearSweepStyles();
			gap.style.width = gapTargetWidth;
			if (isOffcanvasCollapsed) {
				container.style.transform = side === "left" ? "translate3d(-100%, 0, 0)" : "translate3d(100%, 0, 0)";
			}
			if (chromeGeometryActive && isMacPlatform()) {
				setSidebarChromeGeometry(
					isRail
						? { width: isCollapsed ? collapsedWidth : expandedWidth, progress: 0, rail: isCollapsed ? 1 : 0 }
						: { width: isCollapsed ? 0 : expandedWidth, progress: isCollapsed ? 1 : 0 },
				);
			}
			endSweep();
		};
		const backstop = window.setTimeout(finish, 800);
		const tick = (now: number) => {
			const dt = last === null ? 1 / 60 : (now - last) / 1000;
			last = now;
			const landed = stepSpring(spring, target, dt, springConfig);
			applyFrame();
			if (landed) {
				finish();
				return;
			}
			frame = window.requestAnimationFrame(tick);
		};
		frame = window.requestAnimationFrame(tick);
		return () => {
			window.cancelAnimationFrame(frame);
			window.clearTimeout(backstop);
			if (!settled) endSweep();
		};
	}, [animatesToggle, chromeGeometryActive, collapsible, gapTargetWidth, isMobile, isOffcanvasCollapsed, isRail, side, state]);

	if (collapsible === "none") {
		return (
			<div
				data-slot="sidebar"
				className={cn("flex h-full w-(--sidebar-width) flex-col bg-sidebar text-sidebar-foreground", className)}
				{...props}
			>
				{children}
			</div>
		);
	}

	if (isMobile) {
		return (
			<Sheet open={openMobile} onOpenChange={setOpenMobile} {...props}>
				<SheetContent
					data-sidebar="sidebar"
					data-slot="sidebar"
					data-mobile="true"
					className="w-(--sidebar-width) bg-sidebar p-0 text-sidebar-foreground [&>button]:hidden"
					style={
						{
							"--sidebar-width": SIDEBAR_WIDTH_MOBILE,
						} as React.CSSProperties
					}
					side={side}
				>
					<SheetHeader className="sr-only">
						<SheetTitle>{t("common.sidebar")}</SheetTitle>
						<SheetDescription>{t("common.sidebarDescription")}</SheetDescription>
					</SheetHeader>
					<div className="flex h-full w-full flex-col">{children}</div>
				</SheetContent>
			</Sheet>
		);
	}

	const childList = React.Children.toArray(children);
	const rail = childList.filter((child) => React.isValidElement(child) && child.type === SidebarRail);
	const rest = childList.filter((child) => !rail.includes(child));

	return (
		<div
			className="group peer hidden text-sidebar-foreground md:block"
			data-state={state}
			data-collapsible={state === "collapsed" && !isRail ? collapsible : ""}
			data-rail-collapsed={isRailCollapsed ? "true" : undefined}
			data-variant={variant}
			data-side={side}
			data-slot="sidebar"
			ref={setRootRef}
		>
			<div
				data-slot="sidebar-gap"
				ref={gapRef}
				style={gapStyle}
				className="relative shrink-0 bg-transparent"
			/>
			<div
				data-slot="sidebar-container"
				ref={containerRef}
				className={cn(
					// Prefer top/bottom over inset-y so callers can clear titlebar chrome
					// with `top-(--sidebar-chrome-offset)` without fighting inset-y-0.
					// DO NOT restore `inset-y-0` + `h-svh` — under-topbar offset then clips wrong.
					"fixed top-0 bottom-0 z-chrome hidden w-(--ao-sidebar-w,var(--sidebar-width)) md:flex",
					collapsible === "rail" && "sidebar-rail-clip",
					side === "left" ? "left-0" : "right-0",
					// Adjust the padding for floating and inset variants.
					variant === "floating" || variant === "inset"
						? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
						: "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-r group-data-[side=right]:border-l",
					className,
				)}
				{...props}
			>
				<div
					data-sidebar="sidebar"
					data-slot="sidebar-inner"
					className="flex h-full w-full flex-col bg-sidebar group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:border group-data-[variant=floating]:border-sidebar-border group-data-[variant=floating]:shadow-sm"
				>
					{/* The expand rail stays live while the rest is off-screen: a collapsed
					    sidebar's controls must not be tabbable or readable, but its edge
					    strip is how the pointer reopens it. */}
					{rail}
					<div aria-hidden={isOffcanvasCollapsed ? true : undefined} className="contents" inert={isOffcanvasCollapsed}>
						{rest}
					</div>
				</div>
			</div>
		</div>
	);
}

function SidebarTrigger({ className, onClick, ...props }: React.ComponentProps<typeof Button>) {
	const { t } = useTranslation();
	const { toggleSidebar } = useSidebar();

	return (
		<Button
			data-sidebar="trigger"
			data-slot="sidebar-trigger"
			variant="ghost"
			size="icon-sm"
			className={className}
			onClick={(event) => {
				onClick?.(event);
				toggleSidebar();
			}}
			{...props}
		>
			<PanelLeftIcon />
			<span className="sr-only">{t("shortcut.toggle-sidebar")}</span>
		</Button>
	);
}

function SidebarRail({ className, ...props }: React.ComponentProps<"button">) {
	const { t } = useTranslation();
	const { toggleSidebar } = useSidebar();

	return (
		<Pressable
			data-sidebar="rail"
			data-slot="sidebar-rail"
			aria-label={t("shortcut.toggle-sidebar")}
			tabIndex={-1}
			onClick={toggleSidebar}
			className={cn(
				"absolute inset-y-0 z-titlebar hidden w-4 -translate-x-1/2 transition-all ease-linear group-data-[side=left]:-right-4 group-data-[side=right]:left-0 after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 hover:after:bg-sidebar-border sm:flex",
				"in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize",
				"[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
				"group-data-[collapsible=offcanvas]:translate-x-0 group-data-[collapsible=offcanvas]:after:left-full hover:group-data-[collapsible=offcanvas]:bg-sidebar",
				"[[data-side=left][data-collapsible=offcanvas]_&]:-right-2",
				"[[data-side=right][data-collapsible=offcanvas]_&]:-left-2",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarInset({ className, ...props }: React.ComponentProps<"main">) {
	return (
		<main
			data-slot="sidebar-inset"
			className={cn(
				"relative flex w-full flex-1 flex-col bg-background",
				"md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-2",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarInput({ className, ...props }: React.ComponentProps<typeof Input>) {
	return (
		<Input
			data-slot="sidebar-input"
			data-sidebar="input"
			className={cn("h-control-form w-full bg-background shadow-none", className)}
			{...props}
		/>
	);
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-header"
			data-sidebar="header"
			className={cn("flex flex-col gap-2 p-2", className)}
			{...props}
		/>
	);
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-footer"
			data-sidebar="footer"
			className={cn("flex flex-col gap-2 p-2", className)}
			{...props}
		/>
	);
}

function SidebarSeparator({ className, ...props }: React.ComponentProps<typeof Separator>) {
	return (
		<Separator
			data-slot="sidebar-separator"
			data-sidebar="separator"
			className={cn("mx-2 w-auto bg-sidebar-border", className)}
			{...props}
		/>
	);
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-content"
			data-sidebar="content"
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto group-data-[collapsible=icon]:overflow-hidden",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-group"
			data-sidebar="group"
			className={cn("relative flex w-full min-w-0 flex-col p-2", className)}
			{...props}
		/>
	);
}

function SidebarGroupLabel({
	className,
	asChild = false,
	...props
}: React.ComponentProps<"div"> & { asChild?: boolean }) {
	const Comp = asChild ? Slot.Root : "div";

	return (
		<Comp
			data-slot="sidebar-group-label"
			data-sidebar="group-label"
			className={cn(
				"flex h-control-form shrink-0 items-center rounded-md px-2 text-xs font-medium text-sidebar-foreground/70 outline-hidden transition-[margin,opacity] duration-moderate ease-linear [&>svg]:size-icon-base [&>svg]:shrink-0",
				"group-data-[collapsible=icon]:-mt-8 group-data-[collapsible=icon]:opacity-0",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarGroupAction({
	className,
	asChild = false,
	...props
}: React.ComponentProps<"button"> & { asChild?: boolean }) {
	const Comp = asChild ? Slot.Root : "button";

	return (
		<Comp
			data-slot="sidebar-group-action"
			data-sidebar="group-action"
			className={cn(
				"absolute top-4 right-3 flex aspect-square w-5 items-center justify-center rounded-md p-0 text-sidebar-foreground outline-hidden transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground [&>svg]:size-icon-base [&>svg]:shrink-0",
				// Increases the hit area of the button on mobile.
				"after:absolute after:-inset-2 md:after:hidden",
				"group-data-[collapsible=icon]:hidden",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarGroupContent({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-group-content"
			data-sidebar="group-content"
			className={cn("w-full text-sm", className)}
			{...props}
		/>
	);
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
	return (
		<ul
			data-slot="sidebar-menu"
			data-sidebar="menu"
			className={cn("flex w-full min-w-0 flex-col gap-1", className)}
			{...props}
		/>
	);
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
	return (
		<li
			data-slot="sidebar-menu-item"
			data-sidebar="menu-item"
			className={cn("group/menu-item relative", className)}
			{...props}
		/>
	);
}

const sidebarMenuButtonVariants = cva(
	"peer/menu-button flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm outline-hidden transition-[width,height,padding] [[data-sidebar=menu-item]:has(>[data-sidebar=menu-action])>&]:pr-8 group-data-[collapsible=icon]:size-control-form! group-data-[collapsible=icon]:p-2! hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground data-[state=open]:hover:bg-sidebar-accent data-[state=open]:hover:text-sidebar-accent-foreground [&>span:last-child]:truncate [&>svg]:size-icon-base [&>svg]:shrink-0",
	{
		variants: {
			variant: {
				default: "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
				outline:
					"bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_var(--sidebar-accent)]",
			},
			size: {
				default: "h-control-form text-sm",
				sm: "h-control-md text-xs",
				lg: "h-12 text-sm group-data-[collapsible=icon]:p-0!",
			},
		},
		defaultVariants: {
			variant: "default",
			size: "default",
		},
	},
);

function SidebarMenuButton({
	asChild = false,
	isActive = false,
	variant = "default",
	size = "default",
	tooltip,
	className,
	...props
}: React.ComponentProps<"button"> & {
	asChild?: boolean;
	isActive?: boolean;
	tooltip?: string | React.ComponentProps<typeof TooltipContent>;
} & VariantProps<typeof sidebarMenuButtonVariants>) {
	const Comp = asChild ? Slot.Root : "button";

	const button = (
		<Comp
			data-slot="sidebar-menu-button"
			data-sidebar="menu-button"
			data-size={size}
			data-active={isActive}
			className={cn(sidebarMenuButtonVariants({ variant, size }), className)}
			{...props}
		/>
	);

	if (!tooltip) {
		return button;
	}

	if (typeof tooltip === "string") {
		tooltip = {
			children: tooltip,
		};
	}

	return (
		<Tooltip>
			<TooltipTrigger asChild>{button}</TooltipTrigger>
			<SidebarMenuButtonTooltipContent {...tooltip} />
		</Tooltip>
	);
}

// Reads the sidebar state here rather than in SidebarMenuButton, so collapsing
// or expanding the sidebar re-renders only each tooltip's content, not every
// row button with its trigger.
function SidebarMenuButtonTooltipContent(props: React.ComponentProps<typeof TooltipContent>) {
	const { isMobile, state } = useSidebar();
	return <TooltipContent side="right" align="center" hidden={state !== "collapsed" || isMobile} {...props} />;
}

function SidebarMenuAction({
	className,
	asChild = false,
	showOnHover = false,
	...props
}: React.ComponentProps<"button"> & {
	asChild?: boolean;
	showOnHover?: boolean;
}) {
	const Comp = asChild ? Slot.Root : "button";

	return (
		<Comp
			data-slot="sidebar-menu-action"
			data-sidebar="menu-action"
			className={cn(
				"absolute top-1.5 right-1 flex aspect-square w-5 items-center justify-center rounded-md p-0 text-sidebar-foreground outline-hidden transition-transform peer-hover/menu-button:text-sidebar-accent-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground [&>svg]:size-icon-base [&>svg]:shrink-0",
				// Increases the hit area of the button on mobile.
				"after:absolute after:-inset-2 md:after:hidden",
				"peer-data-[size=sm]/menu-button:top-1",
				"peer-data-[size=default]/menu-button:top-1.5",
				"peer-data-[size=lg]/menu-button:top-2.5",
				"group-data-[collapsible=icon]:hidden",
				showOnHover &&
					"group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 peer-data-[active=true]/menu-button:text-sidebar-accent-foreground data-[state=open]:opacity-100 md:opacity-0",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarMenuBadge({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sidebar-menu-badge"
			data-sidebar="menu-badge"
			className={cn(
				"pointer-events-none absolute right-1 flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-xs font-medium text-sidebar-foreground tabular-nums select-none",
				"peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[active=true]/menu-button:text-sidebar-accent-foreground",
				"peer-data-[size=sm]/menu-button:top-1",
				"peer-data-[size=default]/menu-button:top-1.5",
				"peer-data-[size=lg]/menu-button:top-2.5",
				"group-data-[collapsible=icon]:hidden",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarMenuSkeleton({
	className,
	showIcon = false,
	...props
}: React.ComponentProps<"div"> & {
	showIcon?: boolean;
}) {
	// Random width between 50 to 90%.
	const width = React.useMemo(() => {
		return `${Math.floor(Math.random() * 40) + 50}%`;
	}, []);

	return (
		<div
			data-slot="sidebar-menu-skeleton"
			data-sidebar="menu-skeleton"
			className={cn("flex h-control-form items-center gap-2 rounded-md px-2", className)}
			{...props}
		>
			{showIcon && <Skeleton className="size-icon-base rounded-md" data-sidebar="menu-skeleton-icon" />}
			<Skeleton
				className="h-4 max-w-(--skeleton-width) flex-1"
				data-sidebar="menu-skeleton-text"
				style={
					{
						"--skeleton-width": width,
					} as React.CSSProperties
				}
			/>
		</div>
	);
}

function SidebarMenuSub({ className, ...props }: React.ComponentProps<"ul">) {
	return (
		<ul
			data-slot="sidebar-menu-sub"
			data-sidebar="menu-sub"
			className={cn(
				"mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-l border-sidebar-border px-2.5 py-0.5",
				"group-data-[collapsible=icon]:hidden",
				className,
			)}
			{...props}
		/>
	);
}

function SidebarMenuSubItem({ className, ...props }: React.ComponentProps<"li">) {
	return (
		<li
			data-slot="sidebar-menu-sub-item"
			data-sidebar="menu-sub-item"
			className={cn("group/menu-sub-item relative", className)}
			{...props}
		/>
	);
}

function SidebarMenuSubButton({
	asChild = false,
	size = "md",
	isActive = false,
	className,
	...props
}: React.ComponentProps<"a"> & {
	asChild?: boolean;
	size?: "sm" | "md";
	isActive?: boolean;
}) {
	const Comp = asChild ? Slot.Root : "a";

	return (
		<Comp
			data-slot="sidebar-menu-sub-button"
			data-sidebar="menu-sub-button"
			data-size={size}
			data-active={isActive}
			className={cn(
				"flex h-control-md min-w-0 -translate-x-px items-center gap-2 overflow-hidden rounded-md px-2 text-sidebar-foreground outline-hidden hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&>span:last-child]:truncate [&>svg]:size-icon-base [&>svg]:shrink-0 [&>svg]:text-sidebar-accent-foreground",
				"data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground",
				size === "sm" && "text-xs",
				size === "md" && "text-sm",
				"group-data-[collapsible=icon]:hidden",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupAction,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarInput,
	SidebarInset,
	SidebarMenu,
	SidebarMenuAction,
	SidebarMenuBadge,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMenuSkeleton,
	SidebarMenuSub,
	SidebarMenuSubButton,
	SidebarMenuSubItem,
	SidebarProvider,
	SidebarRail,
	SidebarSeparator,
	SidebarTrigger,
	useSidebar,
};
