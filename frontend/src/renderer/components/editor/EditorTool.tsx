import { forwardRef, type ComponentProps, type FocusEvent, type ReactNode } from "react";
import { ChevronDown } from "@/components/app-icons";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

const MOVE_KEYS = new Set(["Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);
let movedAt = Number.NEGATIVE_INFINITY;
if (typeof document !== "undefined") {
	document.addEventListener("keydown", (event) => {
		if (MOVE_KEYS.has(event.key)) movedAt = performance.now();
	}, true);
}

/** Opens a tooltip on focus only when a key moved focus there, never when a menu opening or closing did. */
export function openOnKeyMoveOnly(event: FocusEvent<HTMLElement>) {
	if (performance.now() - movedAt > 100) event.preventDefault();
}

/**
 * A tool in an editor's toolbar: a ghost button at full text strength with its
 * name as the tooltip. `menu` adds the chevron of a tool that opens choices,
 * `text` a label beside the icon. A popover or menu trigger passes its props through.
 */
export const EditorTool = forwardRef<HTMLButtonElement, Omit<ComponentProps<typeof Button>, "children"> & {
	children?: ReactNode;
	label: string;
	menu?: boolean;
	pressed?: boolean;
	side?: "top" | "bottom";
	text?: ReactNode;
}>(function EditorTool({ children, label, menu = false, pressed, side = "top", text, ...props }, ref) {
	return (
		<Tooltip>
			<TooltipTrigger asChild onFocus={openOnKeyMoveOnly}>
				<Button
					{...props}
					aria-label={label}
					aria-pressed={pressed}
					// oxlint-disable-next-line shadcn/no-restyle -- a tool with words or a caret keeps the toolbar's tighter inset and icon gap
					className={menu || text ? "gap-1 px-1.5" : undefined}
					ref={ref}
					size={menu || text ? "sm" : "icon-sm"}
					type="button"
					variant="ghost"
				>
					{children}
					{text}
					{menu ? <ChevronDown aria-hidden="true" className="size-icon-xs text-muted-foreground" /> : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent side={side}>{label}</TooltipContent>
		</Tooltip>
	);
});

/** A hairline between groups of tools. */
export function EditorToolDivider() {
	return <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />;
}
