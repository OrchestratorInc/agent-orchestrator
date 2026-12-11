import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../lib/utils";
import { RutoIllustration } from "./illustrations/RutoIllustration";
import type { RutoScene } from "./illustrations/ruto-scenes";

/**
 * The one layout every empty page and panel uses: Ruto's drawing, a short title,
 * one muted line saying where things will show up, and small buttons. The
 * surface keeps its own placement (centred, under templates, in a panel); only
 * what sits inside is shared, so empty states read alike everywhere.
 */
export function EmptyState({
	scene,
	size = "page",
	title,
	description,
	actions,
	children,
	className,
	...props
}: {
	/** Leave out in a filtered, failed or no-agent state: those show no drawing. */
	scene?: RutoScene;
	size?: "page" | "panel";
	title: ReactNode;
	description?: ReactNode;
	/** Small buttons in a row; the main action is the primary one. */
	actions?: ReactNode;
	/** Anything a surface needs under the copy that is not a plain button row. */
	children?: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "title">) {
	return (
		<div className={cn("flex flex-col items-center text-center", className)} {...props}>
			{scene ? <RutoIllustration className="mb-3" scene={scene} size={size} /> : null}
			<h2 className="text-heading-sm font-semibold text-foreground">{title}</h2>
			{description ? <p className="mt-1 max-w-md text-balance text-control text-muted-foreground">{description}</p> : null}
			{actions ? <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{actions}</div> : null}
			{children}
		</div>
	);
}
