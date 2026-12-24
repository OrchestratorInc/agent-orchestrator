import * as React from "react";
import { X } from "@/components/app-icons";
import { Button, type ButtonProps } from "./button";
import { cn } from "../../lib/utils";

/**
 * The ✕ that closes a dialog, sheet or panel. Replaces the old
 * `settings-close-button` utility. Pass `floating` to pin it to the top-right
 * corner of a dialog (the old `settings-dialog-close-button`).
 */
export const CloseButton = React.forwardRef<
	HTMLButtonElement,
	Omit<ButtonProps, "variant" | "children"> & { "aria-label": string; floating?: boolean }
>(({ className, floating = false, size = "icon", type = "button", ...props }, ref) => {
	const localRef = React.useRef<HTMLButtonElement | null>(null);
	const setRef = React.useCallback(
		(node: HTMLButtonElement | null): (() => void) | undefined => {
			localRef.current = node;
			if (typeof ref === "function") {
				const cleanup: unknown = ref(node);
				if (typeof cleanup === "function") {
					return () => {
						localRef.current = null;
						(cleanup as () => void)();
					};
				}
				return undefined;
			}
			if (ref) ref.current = node;
			return undefined;
		},
		[ref],
	);
	// Publish `data-has-dialog-x` on a direct DialogContent parent when a dialog
	// renders its own floating CloseButton with `showCloseButton={false}`, keeping
	// header clearance without `:has(> [data-dialog-x])`.
	React.useLayoutEffect(() => {
		if (!floating) return;
		const parent = localRef.current?.parentElement;
		if (!parent?.matches('[data-slot="dialog-content"]') || parent.hasAttribute("data-has-dialog-x")) return;
		parent.setAttribute("data-has-dialog-x", "");
		return () => parent.removeAttribute("data-has-dialog-x");
	}, [floating]);
	return (
		<Button
			className={cn(floating && "absolute top-3 right-3 z-(--z-chrome)", className)}
			// Marks a dialog's corner ✕, which Interface v2 pins at the dialog's inset.
			data-dialog-x={floating ? "" : undefined}
			ref={setRef}
			size={size}
			type={type}
			variant="quiet"
			{...props}
		>
			<X aria-hidden="true" className={size === "icon-xs" ? "size-icon-xs" : size === "icon-sm" ? "size-icon-sm" : "size-icon-md"} />
		</Button>
	);
});

CloseButton.displayName = "CloseButton";
