import * as React from "react";
import { cn } from "../../lib/utils";

/** A multi-line field styled like Input. */
export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement> & { variant?: "default" | "answer" | "inline" }>(
	({ className, variant = "default", ...props }, ref) => (
		<textarea
			data-slot={variant === "inline" ? "inline-textarea" : "textarea"}
			className={cn(
				"w-full min-w-0 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:pointer-events-none disabled:opacity-50",
				variant === "inline" ? "block bg-transparent caret-foreground" : "min-h-20 resize-y rounded-(--radius-control) border border-transparent bg-input/50 px-3 py-2 transition-[color,box-shadow,background-color] focus-visible:outline-none aria-invalid:border-destructive dark:aria-invalid:border-destructive/50",
				variant === "answer" && "focus-visible:ring-2 focus-visible:ring-ring/40",
				variant !== "default" && "chat-composer-scrollbar field-sizing-content max-h-40 min-h-0 resize-none overflow-y-auto overscroll-contain leading-6",
				className,
			)}
			ref={ref}
			{...props}
		/>
	),
);

Textarea.displayName = "Textarea";
