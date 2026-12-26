import { createContext, useContext, type ReactNode } from "react";
import { cn } from "../../lib/utils";

/**
 * Title of the settings page the section renders on (null outside a single
 * page). A section heading equal to it ("Harness" on Harness) is hidden; any
 * other heading shows. A heading that only rewords the title ("Keyboard
 * shortcuts" on Shortcuts) passes `titleHidden` at its call site.
 */
export const SettingsPageTitleContext = createContext<string | null>(null);

function repeatsPageTitle(title: string, pageTitle: string | null) {
	if (!pageTitle) return false;
	return title.trim().toLocaleLowerCase() === pageTitle.trim().toLocaleLowerCase();
}

/**
 * Figma section: column, gap 12px between heading and rows.
 * `sectionId` (optional) marks the section for the renderer smoke suite as
 * [data-testid="settings-section"][data-section=<id>].
 * `grouped` puts the children in one card (.settings-grouped-rows): direct
 * children are SettingsRow or `.settings-content-row` blocks, separated by space;
 * the card outline is the only border.
 * `toolbar` sits under the heading and above the card — a SettingsSearch, for
 * instance. Its sticky wrapper's bottom padding is the gap to the card.
 * `action` sits at the right end of the heading line, vertically centred: a
 * ghost button or a muted figure, never a second heading.
 * `titleLeading` sits before the heading text: a checkbox for every row.
 * `titleAction` sits right after the heading text on the same line: a small
 * icon button that acts on the whole section, named by its tooltip.
 * `description` is one muted line under the heading saying what the section
 * is for; it shows only with the heading.
 * `testId` replaces the section's data-testid for suites that are not the
 * settings smoke suite.
 * `groupClassName` adds classes to the grouped card, e.g. `settings-even-rows`.
 */
export function SettingsSection({
	title,
	sectionId,
	titleHidden,
	description,
	grouped,
	toolbar,
	action,
	titleLeading,
	titleAction,
	testId,
	groupClassName,
	children,
}: {
	title: string;
	sectionId?: string;
	titleHidden?: boolean;
	description?: ReactNode;
	grouped?: boolean;
	toolbar?: ReactNode;
	action?: ReactNode;
	titleLeading?: ReactNode;
	titleAction?: ReactNode;
	testId?: string;
	groupClassName?: string;
	children: ReactNode;
}) {
	const pageTitle = useContext(SettingsPageTitleContext);
	const showTitle = !titleHidden && !repeatsPageTitle(title, pageTitle);
	const text = <h2 className="min-w-0 text-sm font-medium leading-5 text-foreground" data-telemetry-zone="settings.section_heading">{title}</h2>;
	const heading = titleLeading ? <div className="flex min-w-0 items-center gap-3">{titleLeading}{text}</div> : text;
	const body = (
		<div
			className={cn(
				"w-full",
				grouped
					? "settings-grouped-rows flex w-full flex-col"
					: "flex w-full flex-col gap-1.5",
				grouped && groupClassName,
			)}
		>
			{children}
		</div>
	);
	return (
		<section
			className="flex w-full flex-col items-stretch gap-(--size-settings-section-inner-gap)"
			data-testid={testId ?? (sectionId ? "settings-section" : undefined)}
			data-section={sectionId}
		>
			{action || (showTitle && (titleLeading || titleAction)) ? (
				// h-5, the heading's own line: a taller action (a ghost button)
				// centres on it and overhangs, so heading→card stays 12px.
				<div className="flex h-5 items-center justify-between gap-3 px-(--settings-row-inset)">
					{!showTitle ? <span /> : titleAction ? (
						<div className="flex min-w-0 items-center gap-0.5">
							{heading}
							{titleAction}
						</div>
					) : heading}
					{action ? <div className="flex shrink-0 items-center">{action}</div> : null}
				</div>
			) : showTitle ? (
				<h2 className="px-(--settings-row-inset) text-sm font-medium leading-5 text-foreground" data-telemetry-zone="settings.section_heading">{title}</h2>
			) : null}
			{showTitle && description ? (
				<p className="-mt-2 px-(--settings-row-inset) text-pretty text-control leading-4 text-settings-muted">{description}</p>
			) : null}
			{toolbar !== undefined ? (
				// The wrapper stays whenever the prop is passed, even as null, so a toolbar
				// that comes and goes does not remount the body. A search-first page (no
				// visible title) starts at the page body's top padding like any other
				// first row: the page title lives in the top bar, so there is no in-body
				// heading to tuck under.
				<div className="flex w-full flex-col">
					{toolbar}
					{body}
				</div>
			) : body}
		</section>
	);
}
