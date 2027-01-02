import { useCallback, useContext, useRef, useState } from "react";
import { Check, ChevronRight } from "@/components/app-icons";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";
import { composeMenuCloseAutoFocus, ShieldOutsideClick, skipFocusHopToSibling, swallowClickAfter, useCloseWhenFrameFocused, useMenuReturnTarget } from "./menu-focus";
import {
	actionMenuContentClass,
	actionMenuDestructiveItemClass,
	actionMenuItemClass,
	actionMenuLabelClass,
	actionMenuSeparatorClass,
} from "./menu-styles";

/**
 * Not modal by default. A modal menu locks scrolling (a stylesheet added and removed)
 * and turns off pointer events on <body>; either restyles every element on the page
 * when the menu opens and again when it closes. Unless `modal` is passed, an outside
 * click still only closes the menu, as a modal one's would.
 *
 * A click in a framed page (an artifact preview, a browser view) never reaches
 * this document, so it also closes the menu when such a frame takes focus.
 */
export function DropdownMenu({ modal, open: openProp, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
	const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
	const controlled = openProp !== undefined;
	const open = controlled ? openProp : uncontrolledOpen;
	const setOpen = useCallback((next: boolean) => {
		if (!controlled) setUncontrolledOpen(next);
		onOpenChange?.(next);
	}, [controlled, onOpenChange]);
	useCloseWhenFrameFocused(open, () => setOpen(false));
	return (
		<ShieldOutsideClick.Provider value={modal === undefined}>
			<DropdownMenuPrimitive.Root modal={modal ?? false} open={open} onOpenChange={setOpen} {...props} />
		</ShieldOutsideClick.Provider>
	);
}
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuGroup = DropdownMenuPrimitive.Group;
export const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

export function DropdownMenuContent({
	className,
	onCloseAutoFocus,
	portalContainer,
	sideOffset = 6,
	onPointerDownOutside,
	onContextMenu,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content> & {
	portalContainer?: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>["container"];
}) {
	const rememberReturnTarget = useMenuReturnTarget<HTMLDivElement>();
	const shield = useContext(ShieldOutsideClick);
	const outsideClick = useRef<Promise<void> | undefined>(undefined);
	return (
		<DropdownMenuPrimitive.Portal container={portalContainer}>
			<DropdownMenuPrimitive.Content
				ref={rememberReturnTarget}
				onCloseAutoFocus={composeMenuCloseAutoFocus(onCloseAutoFocus, outsideClick)}
				onPointerDownOutside={(event) => {
					onPointerDownOutside?.(event);
					if (shield) outsideClick.current = swallowClickAfter(event);
				}}
				onContextMenu={(event) => {
					onContextMenu?.(event);
					// Portals bubble React events up the component tree; keep a right-click
					// here from opening the context menu of a row that renders this menu.
					event.stopPropagation();
				}}
				sideOffset={sideOffset}
				className={cn(
					actionMenuContentClass,
					"origin-(--radix-dropdown-menu-content-transform-origin)",
					"data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out",
					className,
				)}
				{...props}
			/>
		</DropdownMenuPrimitive.Portal>
	);
}

export function DropdownMenuItem({
	className,
	inset,
	onPointerLeave,
	variant = "default",
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & { inset?: boolean; variant?: "default" | "destructive" }) {
	return (
		<DropdownMenuPrimitive.Item
			className={cn(
				actionMenuItemClass,
				variant === "destructive" && actionMenuDestructiveItemClass,
				inset && "pl-8",
				className,
			)}
			onPointerLeave={(event) => {
				onPointerLeave?.(event);
				skipFocusHopToSibling(event);
			}}
			{...props}
		/>
	);
}

export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

/**
 * A single-choice row. The trailing check sits in a reserved slot so labels
 * never shift when the selection moves; picking a row closes the menu.
 * `selection="fill"` marks the chosen row with the selected fill instead.
 */
export function DropdownMenuRadioItem({
	className,
	children,
	selection = "check",
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & { selection?: "check" | "fill" }) {
	return (
		<DropdownMenuPrimitive.RadioItem
			className={cn(actionMenuItemClass, selection === "fill" && "data-[state=checked]:bg-interactive-active data-[state=checked]:text-foreground", className)}
			{...props}
		>
			{children}
			{selection === "check" ? (
				<span className="ml-auto flex size-4 shrink-0 items-center justify-center">
					{/* ! because the row's [&_svg] colour outranks a plain utility. */}
					<DropdownMenuPrimitive.ItemIndicator className="flex">
						<Check aria-hidden="true" className="text-logo-accent!" />
					</DropdownMenuPrimitive.ItemIndicator>
				</span>
			) : null}
		</DropdownMenuPrimitive.RadioItem>
	);
}

/**
 * A multi-choice row with a trailing box drawn like the review pane's viewed
 * checkbox, in the same reserved column as a radio row's check. Radix closes
 * the menu on select; callers that toggle several rows in one visit call
 * `event.preventDefault()` in `onSelect`.
 */
export function DropdownMenuCheckboxItem({
	className,
	children,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
	return (
		<DropdownMenuPrimitive.CheckboxItem className={cn(actionMenuItemClass, "group/checkbox-item", className)} {...props}>
			{children}
			{/* The row forces 15px icons; the check fits the 16px box at 12px. */}
			<span
				aria-hidden="true"
				className="ml-auto flex size-4 shrink-0 items-center justify-center rounded-sm border border-muted-foreground/70 group-data-[state=checked]/checkbox-item:border-foreground group-data-[state=checked]/checkbox-item:bg-foreground [&_svg]:size-icon-xs! [&_svg]:text-background!"
			>
				<DropdownMenuPrimitive.ItemIndicator className="flex">
					<Check />
				</DropdownMenuPrimitive.ItemIndicator>
			</span>
		</DropdownMenuPrimitive.CheckboxItem>
	);
}

/**
 * An on/off setting as a menu row with a trailing switch, drawn with the same
 * `switch-inset` styling as {@link Switch} but not a nested control, so the row
 * keeps `menuitemcheckbox` semantics. The menu stays open on toggle so the new
 * state is visible.
 */
export function DropdownMenuSwitchItem({
	checked,
	className,
	children,
	onSelect,
	...props
}: Omit<React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>, "checked"> & { checked: boolean }) {
	return (
		<DropdownMenuPrimitive.CheckboxItem
			checked={checked}
			className={cn(actionMenuItemClass, className)}
			onSelect={(event) => {
				event.preventDefault();
				onSelect?.(event);
			}}
			{...props}
		>
			{children}
			<span
				aria-hidden="true"
				data-slot="switch"
				data-state={checked ? "checked" : "unchecked"}
				className="switch-inset relative ml-auto inline-flex h-4 w-8 shrink-0 items-center rounded-full border border-transparent transition-[background-color,border-color] duration-fast ease-out motion-reduce:transition-none"
			>
				<span
					data-slot="switch-thumb"
					className={cn(
						"block size-3.5 rounded-full transition-transform duration-fast ease-out motion-reduce:transition-none",
						checked ? "translate-x-4" : "translate-x-0",
					)}
				/>
			</span>
		</DropdownMenuPrimitive.CheckboxItem>
	);
}

export function DropdownMenuLabel({
	className,
	inset,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & { inset?: boolean }) {
	return (
		<DropdownMenuPrimitive.Label
			className={cn(
				actionMenuLabelClass,
				inset && "pl-8",
				className,
			)}
			{...props}
		/>
	);
}

export function DropdownMenuSeparator({
	className,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
	return <DropdownMenuPrimitive.Separator className={cn(actionMenuSeparatorClass, className)} {...props} />;
}

export function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<"span">) {
	return <span data-slot="menu-shortcut" className={cn("ml-auto text-caption tracking-wide-md text-passive", className)} {...props} />;
}

export const DropdownMenuSub = DropdownMenuPrimitive.Sub;

/** A row that opens a side submenu; same row styling as DropdownMenuItem. */
export function DropdownMenuSubTrigger({
	className,
	children,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger>) {
	return (
		<DropdownMenuPrimitive.SubTrigger
			className={cn(actionMenuItemClass, "data-[state=open]:bg-interactive-hover", className)}
			{...props}
		>
			{children}
			<ChevronRight aria-hidden="true" className="ml-auto size-icon-sm shrink-0 text-passive" />
		</DropdownMenuPrimitive.SubTrigger>
	);
}

/** The side panel a DropdownMenuSubTrigger opens; same surface as DropdownMenuContent. */
export function DropdownMenuSubContent({
	className,
	// Offsets are measured from the sub-trigger row, which sits inside the parent
	// menu's 1px border + 4px padding: 9 leaves a visible 4px gap instead of the
	// panels touching, and -5 lines the submenu's first row up with the trigger.
	sideOffset = 9,
	alignOffset = -5,
	portalContainer,
	...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent> & {
	portalContainer?: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>["container"];
}) {
	return (
		<DropdownMenuPrimitive.Portal container={portalContainer}>
			<DropdownMenuPrimitive.SubContent
				alignOffset={alignOffset}
				sideOffset={sideOffset}
				className={cn(
					actionMenuContentClass,
					"origin-(--radix-dropdown-menu-content-transform-origin)",
					"data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out",
					className,
				)}
				{...props}
			/>
		</DropdownMenuPrimitive.Portal>
	);
}

/**
 * A view choice as a small block: a muted label, then the options side by
 * side as segments in a track that spans the row, the chosen one filled. The
 * segments are the menu's own radio items, so arrow keys reach them and Enter
 * picks one; callers keep the menu open with
 * `onSelect={(event) => event.preventDefault()}` on each.
 *
 * Corners nest: the track is as wide as a menu row and takes the row's corner
 * (`--radius-menu-track`), and each segment sits 3px inside it and takes that
 * corner less 3px (`--radius-menu-segment`).
 */
export function DropdownMenuSegmentedRow({
	label,
	value,
	onValueChange,
	children,
	className,
	...props
}: {
	label: string;
	value: string;
	onValueChange: (value: string) => void;
	children: React.ReactNode;
	className?: string;
} & Omit<React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>, "value" | "onValueChange" | "children">) {
	return (
		<div className={cn("flex flex-col gap-1 pb-0.5 pt-1", className)}>
			<span aria-hidden="true" className="truncate px-2 text-xs text-muted-foreground">
				{label}
			</span>
			<DropdownMenuPrimitive.RadioGroup
				aria-label={label}
				className="flex min-w-0 gap-0.5 rounded-(--radius-menu-track) bg-foreground/5 p-0.75"
				onValueChange={onValueChange}
				value={value}
				{...props}
			>
				{children}
			</DropdownMenuPrimitive.RadioGroup>
		</div>
	);
}

/** One option in a `DropdownMenuSegmentedRow`. */
export function DropdownMenuSegment({ className, ...props }: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem>) {
	return (
		<DropdownMenuPrimitive.RadioItem
			className={cn(
				// ! throughout: Interface v2's menu rules give every radio row 4px of
				// padding on a 20px line, the row's corner, full-strength text and a
				// 12% highlight, none of which fit a segment.
				"flex h-6 min-w-0 flex-1 cursor-default select-none items-center justify-center truncate rounded-(--radius-menu-segment)! px-1.5 py-0! text-xs leading-6! text-muted-foreground! outline-none",
				// Hover or arrow keys tint a segment; the chosen one is filled, and
				// filled a step further while focused, so focus always shows without
				// an outline (the app's global focus rules strip those).
				"data-[highlighted]:bg-foreground/6! data-[highlighted]:text-foreground!",
				"data-[state=checked]:bg-foreground/12! data-[state=checked]:text-foreground! data-[state=checked]:data-[highlighted]:bg-foreground/16!",
				className,
			)}
			{...props}
		/>
	);
}
