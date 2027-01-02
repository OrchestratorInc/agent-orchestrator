import { useCallback, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { File } from "@/components/app-icons";
import { artifactTitle, type ArtifactRow } from "../lib/artifacts";
import { artifactTypeLabel } from "./artifact-file-icon";
import { formatTimeCompact } from "../lib/format-time";
import { cn } from "../lib/utils";
import { artifactDragProps } from "../lib/reference-drag";
import { ArtifactShareMark } from "./ArtifactShareMark";
import { ArtifactSnapshotThumbnail } from "./ArtifactSnapshotThumbnail";
import { SharedArtifactThumbnail } from "./SharedArtifactThumbnail";
import { Checkbox } from "./ui/checkbox";
import { Pressable } from "./ui/pressable";

/**
 * While the page is selecting, the card toggles its checkbox instead of
 * opening a preview. The checkbox is the control keyboard and screen-reader
 * users reach; the card is a larger target for the pointer.
 */
export type ArtifactCardSelection = {
	selected: boolean;
	/** Set when this person may not delete the file, with why. */
	disabledReason?: string;
	label: string;
	/**
	 * Which project, session and path the file belongs to. The card is hidden
	 * from assistive technology while selecting, so this describes the
	 * checkbox and tells same-named files apart.
	 */
	description: string;
	onToggle: () => void;
};

export function ArtifactGalleryCard({ row, context, details, onPreview, actions, previewLive = true, panelVisible = true, selection, className, openedAt, sharedPreview = false }: {
	row: ArtifactRow;
	className?: string;
	/** When someone else's link was last opened here, shown instead of its last change (Recently opened). */
	openedAt?: string;
	/** Draws someone else's link live from its file host (Recently opened) instead of its icon. */
	sharedPreview?: boolean;
	/** The card's line: the context without the usual "On this machine" and "Yours"; empty when nothing is left. */
	context: string;
	/** The full context, for the card's title. */
	details: string;
	onPreview: () => void;
	actions: ReactNode;
	previewLive?: boolean;
	panelVisible?: boolean;
	selection?: ArtifactCardSelection;
}) {
	const { t } = useTranslation();
	const toggle = selection && !selection.disabledReason ? selection.onToggle : undefined;
	const descriptionId = useId();
	const previewKey = `${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`;
	const [seenKey, setSeenKey] = useState<string>();
	const observePreview = useCallback((element: HTMLSpanElement | null) => {
		if (!element) return;
		const viewport = element.closest("[data-artifact-scroll], [data-radix-scroll-area-viewport]")?.getBoundingClientRect();
		const rect = element.getBoundingClientRect();
		if (viewport && rect.width > 0 && rect.height > 0
			&& rect.bottom > Math.max(0, viewport.top) && rect.top < Math.min(window.innerHeight, viewport.bottom)
			&& rect.right > Math.max(0, viewport.left) && rect.left < Math.min(window.innerWidth, viewport.right)) {
			setSeenKey(previewKey);
			return;
		}
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return;
			observer.disconnect();
			setSeenKey(previewKey);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [previewKey]);
	return (
		<li className={cn("group relative min-w-0 rounded-md bg-card ring-1 ring-foreground/10", selection?.selected && "ring-2 ring-primary", className)}>
			<span
				ref={!row.shared && panelVisible && seenKey !== previewKey ? observePreview : undefined}
				className="pointer-events-none absolute inset-x-0 top-0 z-[1] block aspect-16/10 overflow-hidden rounded-t-md border-b border-border"
			>
				{row.shared && sharedPreview
					? <SharedArtifactThumbnail previewLive={previewLive} row={row} />
					: row.shared
					// Someone else's link has no copy here to draw a preview from.
					? <span className="flex size-full items-center justify-center bg-[var(--solid-muted,var(--muted))] text-muted-foreground"><File aria-hidden="true" className="size-icon-display" /></span>
					: seenKey === previewKey && <ArtifactSnapshotThumbnail key={previewKey} panelVisible={panelVisible} row={row} previewLive={previewLive} size="16:10" />}
			</span>
			<Pressable
				aria-disabled={Boolean(selection?.disabledReason) || undefined}
				className={cn("block w-full overflow-hidden rounded-md hover:bg-accent", selection?.disabledReason && "hover:bg-transparent")}
				data-telemetry-id={selection ? undefined : "artifacts.open"}
				onClick={selection ? toggle : onPreview}
				title={selection?.disabledReason ?? [details, row.sessionTitle, row.path].filter(Boolean).join(" · ")}
				{...(selection ? { tabIndex: -1, "aria-hidden": true } : artifactDragProps(row))}
			>
				<span className="relative block aspect-16/10 border-b border-border bg-[var(--solid-muted,var(--muted))]" />
				<span className="block space-y-0.5 px-2.5 py-2">
					<span className="flex min-w-0 items-center gap-1.5 text-control font-medium leading-5 text-foreground">
						<span className="truncate">{artifactTitle(row.name)}</span>
					</span>
					<span className="flex min-w-0 items-center gap-1.5 text-caption leading-4 text-muted-foreground">
						<span className="shrink-0">{artifactTypeLabel(t, row)}</span>
						<span aria-hidden="true">·</span>
						{context ? <><span className="truncate">{context}</span><span aria-hidden="true">·</span></> : null}
						<ArtifactShareMark row={row} className="relative z-[2]" iconClassName="size-3" />
						{/* Under Recently opened, when it was opened here; elsewhere, when it last changed. */}
						<time dateTime={openedAt ?? row.updatedAt} className="shrink-0 tabular-nums">{openedAt ? t("artifacts.recentlyOpened.openedAgo", { time: formatTimeCompact(openedAt) }) : formatTimeCompact(row.updatedAt)}</time>
					</span>
				</span>
			</Pressable>
			{selection ? <span id={descriptionId} className="sr-only">{selection.description}</span> : null}
			{selection ? (
				<Checkbox
					aria-describedby={descriptionId}
					aria-label={selection.label}
					checked={selection.selected}
					className="absolute left-2.5 top-2.5 z-[2] size-5 rounded-sm border-foreground/40 bg-[var(--solid-bg-secondary,var(--color-bg-secondary))] shadow-sm transition-none duration-0 hover:border-foreground/70 data-[state=checked]:border-primary [&_svg]:size-icon-sm"
					disabled={Boolean(selection.disabledReason)}
					onCheckedChange={toggle}
					title={selection.disabledReason}
				/>
			) : null}
			<div className="absolute right-1.5 top-1.5 z-[2] flex items-center gap-1">{actions}</div>
		</li>
	);
}
