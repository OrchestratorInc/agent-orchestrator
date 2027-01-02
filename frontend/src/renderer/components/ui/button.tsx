import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { useDelayedLoading } from "../../hooks/useDelayedLoading";
import { cn } from "../../lib/utils";
import { ButtonWidthTransition } from "./button-width-transition";
import { Spinner } from "./spinner";

// The app's one action button. Rows, cards and tabs use `Pressable` instead.
// See DESIGN.md → Buttons.
//
// - Filled variants use an inset bevel and a faint outer shadow. Pressing
//   deepens the background without moving the button.
// - Ghost-family variants (ghost, quiet, destructive-ghost) share the sidebar
//   row's hover pill: a fill inset 4px that grows to the button's edge on hover
//   or keyboard focus. The inset animates on entry and resets instantly on exit. While the button
//   is on (aria-pressed, data-state=open, data-active) the pill
//   stays full size with the active fill.

/** The ghost hover pill on its own, for triggers that are not `Button` (menu triggers, composer pickers). */
export const GHOST_PILL_CLASS = [
	"relative isolate hover:bg-transparent data-[state=open]:bg-transparent",
	"before:pointer-events-none before:absolute before:inset-1 before:-z-10 before:rounded-[inherit] before:bg-interactive-hover before:opacity-0",
	"before:transition-none hover:before:transition-[inset] focus-visible:before:transition-[inset] active:before:transition-[inset] before:duration-normal before:ease-out motion-reduce:before:inset-0 motion-reduce:before:transition-none!",
	"hover:before:inset-0 hover:before:opacity-100 focus-visible:before:inset-0 focus-visible:before:opacity-100",
	"active:before:inset-0 active:before:opacity-100 active:before:bg-interactive-active",
	"aria-pressed:before:inset-0 aria-pressed:before:opacity-100 aria-pressed:before:bg-interactive-active aria-pressed:text-foreground",
	"data-[state=open]:before:inset-0 data-[state=open]:before:opacity-100 data-[state=open]:before:bg-interactive-active data-[state=open]:text-foreground",
	"data-[active=true]:before:inset-0 data-[active=true]:before:opacity-100 data-[active=true]:before:bg-interactive-active data-[active=true]:text-foreground",
].join(" ");

// The default 16px icon size has zero specificity (`:where`) so a caller's
// `[&_svg]:size-*` always wins over it.
const buttonVariants = cva(
	"group/button inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-(--radius-control) border bg-clip-padding text-sm font-normal transition-[background-color,border-color,color,box-shadow,opacity] duration-moderate ease-out outline-none select-none motion-reduce:transition-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [:where(&_svg:not([class*='size-']))]:size-4",
	{
		variants: {
			variant: {
				/** The one main action in a region. Accent fill. */
				primary: "button-raised button-classic button-classic-contrast button-emphasis [--button-color:var(--primary)] text-primary-foreground",
				/** Brand-blue fill for a decision the turn is waiting on (approve, open link). */
				accent: "button-raised button-classic button-emphasis [--button-color:var(--color-brand-logo)] text-logo-accent-foreground",
				/** Quiet filled surface for secondary actions. */
				secondary:
					"button-raised [--button-color:var(--secondary)] text-secondary-foreground",
				/** Contrast fallback only — prefer secondary. */
				outline:
					"border-border bg-background text-foreground hover:bg-muted aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-transparent dark:hover:bg-input/30 active:bg-interactive-active dark:active:bg-interactive-active",
				/** Transparent, foreground text, growing hover pill. */
				ghost: `border-0 text-foreground ${GHOST_PILL_CLASS}`,
				/** Ghost that rests muted and brightens on hover — toolbar and row actions. */
				quiet: `border-0 text-muted-foreground hover:text-foreground focus-visible:text-foreground active:text-foreground ${GHOST_PILL_CLASS}`,
				/** A control drawn on a photo or video: a 75% fill of the theme's opaque secondary colour (`--solid-secondary` is the real colour in translucent windows, where `--secondary` is a faint tint), full strength on hover and keyboard focus, a further 10% toward the text colour while pressed, no border and no hover pill. */
				media: "border-0 text-foreground [background-color:color-mix(in_oklch,var(--solid-secondary,var(--secondary))_75%,transparent)] hover:[background-color:var(--solid-secondary,var(--secondary))] focus-visible:[background-color:var(--solid-secondary,var(--secondary))] active:[background-color:color-mix(in_oklch,var(--foreground)_10%,var(--solid-secondary,var(--secondary)))]",
				/** Danger fill for irreversible actions. */
				destructive: "button-raised button-classic button-emphasis [--button-color:var(--color-danger-strong)] text-white",
				/** Quiet action with a red-tinted hover pill — remove, delete, kill. */
				"destructive-ghost": `border-0 text-muted-foreground hover:text-destructive focus-visible:text-destructive active:text-destructive ${GHOST_PILL_CLASS} before:bg-destructive/12 active:before:bg-destructive/20 aria-pressed:before:bg-destructive/20 data-[state=open]:before:bg-destructive/20 data-[active=true]:before:bg-destructive/20`,
				/** Inline text action. Inherits color and font size; ignores size. */
				link: "h-auto border-transparent rounded-sm p-0 text-[length:inherit] text-inherit underline underline-offset-2 hover:text-foreground",
			},
			size: {
				/** 24px */
				xs: "h-control-sm gap-1 px-2 text-xs",
				/** 28px */
				sm: "h-control-md px-2.5 text-xs",
				/** 32px */
				default: "h-control-form px-3",
				"icon-xs": "size-control-sm",
				"icon-sm": "size-control-md",
				icon: "size-control-form",
				// Variants that own their own measurements.
				none: "",
			},
			shape: {
				default: "",
				/** Fully rounded — prompt chips and composer pills only. */
				pill: "rounded-full",
				/** A comment's pin: round, its lower left corner pointing at what it is on. */
				pin: "rounded-full rounded-bl-none",
			},
		},
		defaultVariants: {
			variant: "primary",
			size: "default",
			shape: "default",
		},
	},
);

// Callers may swap their own label on click; holding the old one avoids a two-step change.
const HeldContent = React.memo(
	function HeldContent({ children }: { children: React.ReactNode; hold: boolean }) {
		return <>{children}</>;
	},
	(_previous, next) => next.hold,
);

export function WorkingContent({ label, className = "size-icon-sm" }: { label: React.ReactNode; className?: string }) {
	return (
		<>
			<Spinner className={className} />
			{typeof label === "string" ? label.replace(/(?:…|\.{3})\s*$/u, "") : label}
		</>
	);
}

export interface ButtonProps
	extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
	asChild?: boolean;
	loading?: boolean;
	loadingLabel?: string;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
	({ asChild = false, className, shape, size, variant, loading, loadingLabel, children, ...props }, ref) => {
		const button = React.useRef<HTMLButtonElement>(null);
		const buttonRef = React.useCallback(
			(node: HTMLButtonElement | null) => {
				button.current = node;
				if (typeof ref === "function") return ref(node);
				if (ref) ref.current = node;
			},
			[ref],
		);
		const working = useDelayedLoading(loading === true, loadingLabel !== undefined || typeof children !== "string");
		const resolvedSize = variant === "link" ? "none" : size;
		const classes = buttonVariants({ variant, size: resolvedSize, shape, className });
		if (asChild) return <Slot className={cn(classes)} data-variant={variant ?? undefined} ref={ref} {...props}>{children}</Slot>;
		const standardLoading = working && (resolvedSize ?? "default") === "default";
		let content = loading === undefined ? children : <HeldContent hold={loading && !working}>{children}</HeldContent>;
		if (working) {
			const spinnerAndLabel = <WorkingContent label={loadingLabel ?? children} className={standardLoading ? "size-icon-md" : "size-icon-sm"} />;
			content = loadingLabel && typeof children === "string" ? (
				<span className="button-loading-width" data-rest-label={children}>
					<span>{spinnerAndLabel}</span>
				</span>
			) : spinnerAndLabel;
		}
		return (
			<button
				className={cn(classes, loading && "disabled:opacity-100", working && "button-loading", standardLoading && "gap-2")}
				ref={loading === undefined ? ref : buttonRef}
				data-variant={variant ?? undefined}
				{...props}
				disabled={loading || props.disabled}
				aria-busy={loading || props["aria-busy"]}
			>
				{content}
				{loading === undefined ? null : <ButtonWidthTransition button={button} loading={working} />}
			</button>
		);
	},
);

Button.displayName = "Button";

export { buttonVariants };
