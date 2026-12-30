import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "../../lib/utils";

export const Popover = PopoverPrimitive.Root;
export const PopoverAnchor = PopoverPrimitive.Anchor;
export const PopoverTrigger = PopoverPrimitive.Trigger;

export function PopoverContent({
	className,
	sideOffset = 6,
	// Clears the 17px corner (--radius-overlay) and the 2px a turned arrow overhangs.
	arrowPadding = 20,
	portalContainer,
	...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { portalContainer?: HTMLElement | null }) {
	return (
		<PopoverPrimitive.Portal container={portalContainer}>
			<PopoverPrimitive.Content
				data-slot="popover-content"
				className={cn(
					"z-overlay rounded-(--radius-overlay) border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover) outline-none",
					"origin-(--radix-popover-content-transform-origin)",
					"data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out",
					className,
				)}
				sideOffset={sideOffset}
				arrowPadding={arrowPadding}
				{...props}
			/>
		</PopoverPrimitive.Portal>
	);
}

/** A popover's pointer at its anchor, the tooltip arrow's recipe with the panel's edge on its two outer sides. */
export function PopoverArrow({ className, ...props }: React.ComponentProps<typeof PopoverPrimitive.Arrow>) {
	return (
		<PopoverPrimitive.Arrow
			data-slot="popover-arrow"
			className={cn("size-2.5 translate-y-[calc(-50%_-_1px)] rotate-45 rounded-(--radius-swatch) border-r border-b border-(--color-border-overlay) bg-overlay fill-transparent", className)}
			{...props}
		/>
	);
}
