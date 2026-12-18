import * as React from "react";
import { cn } from "../../lib/utils";

const INPUT_VARIANTS = {
	default: "rounded-(--radius-control) border border-transparent bg-input/50 px-3 py-1 text-sm",
	/** No field of its own, for one drawn around it (the New orchestrator name pill). */
	bare: "bg-transparent text-body",
} as const;

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement> & { variant?: keyof typeof INPUT_VARIANTS }>(
	({ className, type = "text", variant = "default", ...props }, ref) => (
		<input
			data-slot="input"
			// The new desktop UI draws every field's edge and fill (styles.css); a bare one opts out.
			data-field={variant === "bare" ? "none" : undefined}
			className={cn(
				"h-control-form w-full min-w-0 text-foreground transition-[color,box-shadow,background-color] outline-none placeholder:text-muted-foreground focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50",
				INPUT_VARIANTS[variant],
				className,
			)}
			ref={ref}
			type={type}
			{...props}
		/>
	),
);

Input.displayName = "Input";
