import type { ComponentType, SVGProps } from "react";
import {
	ArchiveIcon,
	CircleAlertIcon,
	CircleCheckIcon,
	CircleDotIcon,
	GitMergeIcon,
	GitPullRequestClosedIcon,
	GitPullRequestIcon,
	HourglassIcon,
	LoaderCircleIcon,
} from "./icons";
import type { KanbanColumn } from "./session-models";
import { isKanbanColumn } from "./session-models";
import { defaultProductUITranslator, getKanbanColumnView, type ProductUITranslator } from "./session-presentation";
import { cn } from "./utils";

/**
 * One glyph per board lane, so the board and the sidebar speak one status
 * language. Each lane has its own shape, not only its own colour, so colour is
 * never the only signal. Working keeps the spinner.
 */
export const KANBAN_COLUMN_GLYPHS: Record<KanbanColumn, ComponentType<SVGProps<SVGSVGElement>>> = {
	building: LoaderCircleIcon,
	validating: HourglassIcon,
	needs_attention: CircleAlertIcon,
	// An older daemon's lane; toKanbanColumn moves it, so it rarely shows.
	needs_review: CircleAlertIcon,
	ready: GitPullRequestIcon,
	// Finished holds merged PRs, PRs closed without merge and tasks done with
	// no PR, so the lane itself is the plain check; a card says which it was
	// (finishedGlyph).
	finished: CircleCheckIcon,
	archive: ArchiveIcon,
};

/**
 * How a Finished session's work ended: a merged PR, PRs closed without merge,
 * or a task done with no PR at all. Only a merged PR draws the merge.
 */
export function finishedGlyph(prs: readonly { state?: string }[]): ComponentType<SVGProps<SVGSVGElement>> {
	if (prs.some((pr) => pr.state === "merged")) return GitMergeIcon;
	if (prs.some((pr) => pr.state === "closed")) return GitPullRequestClosedIcon;
	return CircleCheckIcon;
}

/**
 * The glyph's accessible name and tooltip: the lane's name, then what happens
 * next when the daemon says (its `nextStep`).
 */
export function kanbanColumnGlyphLabel(
	column: string | undefined,
	nextStep?: string,
	translate: ProductUITranslator = defaultProductUITranslator,
): string {
	const lane = column && isKanbanColumn(column) ? getKanbanColumnView(column, translate).label : undefined;
	return [lane, nextStep?.trim()].filter(Boolean).join(" · ");
}

export type KanbanColumnGlyphProps = {
	/** The lane, as the daemon sends it; an unknown one gets a quiet dot. */
	column: string | undefined;
	/** The daemon's next step, added to the label and tooltip. */
	nextStep?: string;
	/** The session's PRs, so a Finished card says how its work ended; a lane header passes none. */
	prs?: readonly { state?: string }[];
	/** Beside its lane's visible name (a lane header): no label or tooltip of its own. */
	decorative?: boolean;
	className?: string;
	translate?: ProductUITranslator;
} & Record<`data-${string}`, string | undefined>;

/** The lane's glyph, in the lane's semantic colour, with its name as a tooltip. */
export function KanbanColumnGlyph({ column, nextStep, prs, decorative, className, translate, ...rest }: KanbanColumnGlyphProps) {
	const known = column && isKanbanColumn(column) ? column : undefined;
	const Glyph = !known ? CircleDotIcon : known === "finished" && prs ? finishedGlyph(prs) : KANBAN_COLUMN_GLYPHS[known];
	const label = decorative ? undefined : kanbanColumnGlyphLabel(known, nextStep, translate) || undefined;
	return (
		<span
			aria-hidden={label ? undefined : true}
			aria-label={label}
			className={cn(
				"inline-flex shrink-0 items-center justify-center",
				known ? getKanbanColumnView(known, translate).titleClassName : "text-muted-foreground",
				className,
			)}
			data-kanban-glyph={known ?? "unknown"}
			role={label ? "img" : undefined}
			title={label}
			{...rest}
		>
			{known === "building" ? (
				// The span spins, not the SVG: Chromium composites animations
				// only on HTML elements, so a spinning SVG repaints every frame.
				<span className="block size-full animate-spin motion-reduce:animate-none" data-kanban-glyph-spin="">
					<Glyph className="size-full" />
				</span>
			) : (
				<Glyph className="size-full" />
			)}
		</span>
	);
}
