import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils";
import { HoverCardContent } from "./ui/hover-card";

/** The hover card every file and link opens: one width, scrolling inside the window. */
export function PreviewCardContent({ className, ...props }: ComponentProps<typeof HoverCardContent>) {
	return (
		<HoverCardContent
			collisionPadding={8}
			className={cn("max-h-(--radix-hover-card-content-available-height) w-90 overflow-y-auto overscroll-contain", className)}
			{...props}
		/>
	);
}

/** A picture, the title beside its icon, one muted line, then details. Text is trimmed to its ink, so 12px is 12px on every side. */
export function PreviewCard({ picture, icon, title, meta, roomy, children, className, ...props }: Omit<ComponentProps<"div">, "title"> & {
	picture?: ReactNode;
	icon?: ReactNode;
	title: ReactNode;
	meta?: ReactNode;
	roomy?: boolean;
}) {
	return (
		<div className={cn("min-w-0", className)} {...props}>
			{picture}
			<div className={cn("flex min-w-0 flex-col", roomy ? "gap-4 p-4" : "gap-3.5 p-3")}>
				<div className={cn("flex min-w-0 flex-col", roomy ? "gap-3" : "gap-2.5")}>
					<div className="flex min-w-0 items-start gap-1.5">
						{icon ? <span className="-mt-px -mb-1 -ml-px flex size-icon-xs shrink-0 items-center justify-center text-muted-foreground *:size-full">{icon}</span> : null}
						<p className="ink-trim ink-clamp-2 min-w-0 flex-1 text-sm leading-5 font-semibold break-words text-foreground">{title}</p>
					</div>
					{meta ? <p className="ink-trim truncate text-xs text-muted-foreground tabular-nums">{meta}</p> : null}
				</div>
				{children}
			</div>
		</div>
	);
}

/** The picture's box, sized before the picture loads so the card never moves. */
export function PreviewCardPicture({ className, ...props }: ComponentProps<"div">) {
	return <div className={cn("relative aspect-16/10 overflow-hidden border-b border-border bg-surface", className)} {...props} />;
}

export function PreviewCardDescription({ children }: { children: ReactNode }) {
	return <p className="ink-trim ink-clamp-2 text-xs leading-4 break-words text-muted-foreground">{children}</p>;
}
