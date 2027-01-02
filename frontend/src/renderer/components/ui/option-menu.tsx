import { createContext, forwardRef, useCallback, useContext, useRef, useState, type ButtonHTMLAttributes } from "react";
import { ChevronDown, ChevronRight } from "@/components/app-icons";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";
import { GHOST_PILL_CLASS } from "./button";
import { ShieldOutsideClick, skipFocusHopToSibling, swallowClickAfter } from "./menu-focus";

export const OPTION_MENU_SURFACE =
	"settings-menu-surface min-w-[14rem] rounded-(--radius-settings-panel) border border-(--color-border-overlay) bg-settings-menu shadow-(--shadow-popover)";

export const OPTION_MENU_ROW =
	"relative isolate flex min-w-0 items-center gap-2.5 rounded-none px-2 py-1.5 text-control text-muted-foreground outline-none whitespace-nowrap transition-none! before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-md focus:before:bg-interactive-hover focus:text-foreground data-highlighted:before:bg-interactive-hover data-highlighted:text-foreground data-[search-active=true]:before:bg-interactive-hover data-[search-active=true]:text-foreground data-[active=true]:before:bg-interactive-hover data-[active=true]:text-foreground";

export const OPTION_MENU_LABEL =
	"px-2 py-1.5 text-caption text-muted-foreground";

/**
 * The quiet filled trigger both this menu and the Settings pickers wear —
 * everything except the `group/*` token, which each owner names for itself so
 * its own chevron can key off it. Shared because the two are meant to be the
 * same control: a visual tweak here should never need making twice.
 * Keyboard focus takes the hover face, since the app-wide focus reset removes
 * button-raised's focus outline.
 */
export const MENU_TRIGGER_CHROME =
	"settings-option-trigger button-raised max-w-full min-w-0 border [--button-color:var(--secondary)] text-secondary-foreground focus-visible:[--button-face:color-mix(in_oklab,var(--button-color),#000_7%)] dark:focus-visible:[--button-face:color-mix(in_oklab,var(--button-color),#fff_6%)] motion-reduce:transition-none disabled:opacity-50";

export const MENU_GHOST_TRIGGER_CHROME = cn(
	"settings-option-trigger max-w-full min-w-0 border-0 text-foreground motion-reduce:transition-none disabled:opacity-50",
	GHOST_PILL_CLASS,
);
const CloseSubmenu = createContext<(() => void) | undefined>(undefined);

// ---------------------------------------------------------------------------
// Root — re-export for convenience
// ---------------------------------------------------------------------------

/**
 * Not modal by default. A modal menu locks scrolling (a stylesheet added and removed)
 * and turns off pointer events on <body>; either restyles every element on the page
 * when the menu opens and again when it closes. Unless `modal` is passed, an outside
 * click still only closes the menu, as a modal one's would.
 */
export function OptionMenu({ modal, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
	return (
		<ShieldOutsideClick.Provider value={modal === undefined}>
			<DropdownMenuPrimitive.Root modal={modal ?? false} {...props} />
		</ShieldOutsideClick.Provider>
	);
}

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

export const OptionMenuTrigger = forwardRef<
	HTMLButtonElement,
	ButtonHTMLAttributes<HTMLButtonElement> & {
		showCaret?: boolean;
		variant?: "secondary" | "ghost";
		/** Why the menu may not open, as the tooltip. The button's `disabled` alone still opens it on a real press. */
		lockedReason?: string;
	}
>(function OptionMenuTrigger({ className, children, showCaret = true, variant = "secondary", lockedReason, title, ...props }, ref) {
	return (
		<DropdownMenuPrimitive.Trigger asChild disabled={lockedReason !== undefined}>
			<button ref={ref} type="button" title={lockedReason ?? title} className={cn("group/option-menu-trigger", variant === "ghost" ? MENU_GHOST_TRIGGER_CHROME : MENU_TRIGGER_CHROME, className)} {...props}>
				{children}
				{showCaret ? (
					<ChevronDown
						className="size-icon-sm shrink-0 group-data-[state=open]/option-menu-trigger:rotate-180"
						aria-hidden="true"
						data-option-caret=""
					/>
				) : null}
			</button>
		</DropdownMenuPrimitive.Trigger>
	);
});

// ---------------------------------------------------------------------------
// Content (the panel)
// ---------------------------------------------------------------------------

export function OptionMenuContent({
	className,
	sideOffset = 6,
	steady,
	children,
	onPointerDownOutside,
	container,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content> & {
	/** Where the panel portals to; `document.body` by default. A fullscreen element hides everything outside itself. */
	container?: HTMLElement | null;
	/**
	 * Keep the rows still while open. A menu that opens upward is pinned by its bottom
	 * edge, so a row that disappears would pull every row above it down under the pointer.
	 */
	steady?: boolean;
}) {
	const steadyRef = useSteadyHeight(steady);
	const shield = useContext(ShieldOutsideClick);
	return (
		<DropdownMenuPrimitive.Portal container={container}>
			<DropdownMenuPrimitive.Content
				ref={steadyRef}
				onPointerDownOutside={(event) => {
					onPointerDownOutside?.(event);
					if (shield) swallowClickAfter(event);
				}}
				data-browser-native-overlay="true"
				sideOffset={sideOffset}
				collisionPadding={16}
				className={cn(
					"z-overlay",
					OPTION_MENU_SURFACE,
					"origin-(--radix-dropdown-menu-content-transform-origin)",
					"data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out",
					className,
				)}
				{...props}
			>
				{children}
			</DropdownMenuPrimitive.Content>
		</DropdownMenuPrimitive.Portal>
	);
}

/**
 * Shrinks the panel from the bottom while the pointer is on it. The height it loses
 * becomes a bottom margin, which the positioned wrapper still counts, so the top edge
 * and every row stay put; the space sits outside the panel, between it and the
 * trigger. Once the pointer leaves for anywhere but a submenu, the panel settles
 * back onto its trigger.
 */
function useSteadyHeight(enabled: boolean | undefined) {
	const cleanup = useRef<(() => void) | null>(null);
	return useCallback((node: HTMLDivElement | null) => {
		cleanup.current?.();
		cleanup.current = null;
		if (!node || !enabled) return;
		let tallest = 0;
		const observer = new ResizeObserver(() => {
			const height = node.offsetHeight;
			tallest = Math.max(tallest, height);
			node.style.marginBottom = tallest > height ? `${tallest - height}px` : "";
		});
		const settle = (event: PointerEvent) => {
			if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[role="menu"]')) return;
			tallest = node.offsetHeight;
			node.style.marginBottom = "";
		};
		observer.observe(node);
		node.addEventListener("pointerleave", settle);
		cleanup.current = () => {
			observer.disconnect();
			node.removeEventListener("pointerleave", settle);
		};
	}, [enabled]);
}

// ---------------------------------------------------------------------------
// Label
// ---------------------------------------------------------------------------

export function OptionMenuLabel({
	className,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label>) {
	return (
		<DropdownMenuPrimitive.Label
			className={cn(OPTION_MENU_LABEL, className)}
			{...props}
		/>
	);
}

// ---------------------------------------------------------------------------
// Item
// ---------------------------------------------------------------------------

export function useCloseOptionSubmenu() {
	return useContext(CloseSubmenu);
}

export function OptionMenuItem({
	className,
	active,
	searchActive,
	radio,
	onPointerLeave,
	onSelect,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
	active?: boolean;
	/** Visual active descendant used while a menu-owned search field retains focus. */
	searchActive?: boolean;
	radio?: boolean;
}) {
	const closeSubmenu = useContext(CloseSubmenu);
	return (
		<DropdownMenuPrimitive.Item
			{...(radio === undefined
				? {}
			: { role: "menuitemradio" as const, "aria-checked": active })}
			data-active={active || undefined}
			data-search-active={searchActive || undefined}
			className={cn(OPTION_MENU_ROW, className)}
			onPointerLeave={(event) => {
				onPointerLeave?.(event);
				skipFocusHopToSibling(event);
			}}
			onSelect={(event) => {
				onSelect?.(event);
				if (!closeSubmenu || event.defaultPrevented) return;
				const triggerId = event.currentTarget instanceof HTMLElement
					? event.currentTarget.closest('[role="menu"]')?.getAttribute("aria-labelledby")
					: undefined;
				event.preventDefault();
				closeSubmenu();
				if (triggerId) document.getElementById(triggerId)?.focus();
			}}
			{...props}
		/>
	);
}

// ---------------------------------------------------------------------------
// Submenu — trigger row + subcontent panel
// ---------------------------------------------------------------------------

/**
 * Lets a submenu that a selection closed open again, once its trigger is
 * asked for it: a click, a key, or a pointer that actually moves over it.
 */
const AllowSubmenuReopen = createContext<(() => void) | undefined>(undefined);

export function OptionMenuSub({
	closeOnSelect = false,
	open,
	defaultOpen = false,
	onOpenChange,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub> & { closeOnSelect?: boolean }) {
	const [localOpen, setLocalOpen] = useState(defaultOpen);
	// Radix opens a submenu 100ms after the pointer moves onto its trigger and
	// does not cancel that timer when a click opens it at once. A choice made
	// inside that window (a quick click and pick, or a search and Enter) closes
	// the submenu, and the old timer then reopened it. After a selection closes
	// it, only the trigger being asked again (see AllowSubmenuReopen) opens it.
	const closedBySelection = useRef(false);
	const changeOpen = (next: boolean) => {
		if (next && closedBySelection.current) return;
		setLocalOpen(next);
		onOpenChange?.(next);
	};
	const closeAfterSelection = () => {
		closedBySelection.current = true;
		changeOpen(false);
	};
	const allowReopen = useCallback(() => {
		closedBySelection.current = false;
	}, []);
	return (
		<CloseSubmenu.Provider value={closeOnSelect ? closeAfterSelection : undefined}>
			<AllowSubmenuReopen.Provider value={allowReopen}>
				<DropdownMenuPrimitive.Sub open={open ?? localOpen} onOpenChange={changeOpen} {...props} />
			</AllowSubmenuReopen.Provider>
		</CloseSubmenu.Provider>
	);
}

export function OptionMenuSubTrigger({
	className,
	label,
	value,
	children,
	onClick,
	onKeyDown,
	onPointerMove,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
	label?: string;
	value?: string;
}) {
	const allowReopen = useContext(AllowSubmenuReopen);
	return (
		<DropdownMenuPrimitive.SubTrigger
			className={cn(OPTION_MENU_ROW, "justify-between gap-3 text-xs text-foreground data-[state=open]:before:bg-interactive-hover data-[state=open]:text-foreground", className)}
			// Stop the click reaching the composer's click-to-focus handler without
			// calling preventDefault, which Radix's composeEventHandlers reads as a
			// signal to skip its own open/close handling.
			onClick={(e) => {
				e.stopPropagation();
				allowReopen?.();
				onClick?.(e);
			}}
			onKeyDown={(e) => {
				allowReopen?.();
				onKeyDown?.(e);
			}}
			onPointerMove={(e) => {
				// A real move, not the zero-movement one a browser sends when the
				// page changes under a resting pointer.
				if (e.movementX || e.movementY) allowReopen?.();
				onPointerMove?.(e);
			}}
			{...props}
		>
			{children ?? (
				<>
					<span>{label}</span>
					<span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
						<span className="min-w-0 truncate">{value}</span>
						<ChevronRight aria-hidden="true" className="size-icon-xs shrink-0" />
					</span>
				</>
			)}
		</DropdownMenuPrimitive.SubTrigger>
	);
}

export function OptionMenuSubContent({
	className,
	sideOffset = 6,
	alignOffset = -4,
	scrollable,
	children,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent> & {
	scrollable?: boolean;
}) {
	return (
		<DropdownMenuPrimitive.Portal>
			<DropdownMenuPrimitive.SubContent
				data-browser-native-overlay="true"
				sideOffset={sideOffset}
				alignOffset={alignOffset}
				collisionPadding={16}
				className={cn(
					"z-overlay",
					OPTION_MENU_SURFACE,
					"h-fit!",
					"origin-(--radix-dropdown-menu-content-transform-origin)",
					"data-[state=open]:animate-popover-in",
					scrollable && "max-h-select-menu-max! overflow-hidden!",
					className,
				)}
				{...props}
			>
				{children}
			</DropdownMenuPrimitive.SubContent>
		</DropdownMenuPrimitive.Portal>
	);
}
