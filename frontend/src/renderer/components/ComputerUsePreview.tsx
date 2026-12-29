import { useLayoutEffect, useRef, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { MousePointerClick } from "@/components/app-icons";
import type { ComputerUseTimelineEntry } from "../hooks/useComputerUseTimeline";
import { mediaCrossOrigin } from "../lib/file-media";
import { computerUseSteps } from "./ComputerUsePanel";
import { QUICK_DETAILS_INSET_PX, QUICK_DETAILS_WIDTH_PX } from "./SessionQuickDetails";
import { CloseButton } from "./ui/close-button";
import { Pressable } from "./ui/pressable";

/**
 * A live thumbnail of a computer-use run, floating where Quick Details sits
 * (or under it), on the same card. Clicking it opens the Computer use tab.
 */
export function ComputerUsePreview({
	entries,
	sessionId,
	docked,
	top,
	onOpen,
	onDismiss,
	onHeightChange,
}: {
	entries: ComputerUseTimelineEntry[];
	sessionId: string;
	/** Stacked under a docked Quick Details card, which has no shadow. */
	docked: boolean;
	top: CSSProperties["top"];
	onOpen: () => void;
	onDismiss: () => void;
	onHeightChange?: (height: number) => void;
}) {
	const { t } = useTranslation();
	const cardRef = useRef<HTMLElement>(null);
	const steps = computerUseSteps(entries, sessionId);
	const shown = steps.find((step) => step.screenshot) ?? steps[0];

	useLayoutEffect(() => {
		const card = cardRef.current;
		if (!card || !onHeightChange) return;
		onHeightChange(card.offsetHeight);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => onHeightChange(card.offsetHeight));
		observer.observe(card);
		return () => observer.disconnect();
	}, [onHeightChange]);

	return (
		<aside
			aria-label={t("inspector.computerUse")}
			className="pointer-events-auto absolute flex flex-col overflow-hidden border border-border text-card-foreground shadow-md select-none"
			data-mode={docked ? "docked" : "floating"}
			data-slot="computer-use-preview"
			data-testid="computer-use-preview"
			ref={cardRef}
			// oxlint-disable-next-line shadcn/no-inline-styles -- the card's place follows Quick Details, measured at run time
			style={{ top, right: QUICK_DETAILS_INSET_PX, width: QUICK_DETAILS_WIDTH_PX }}
		>
			<div className="flex items-center justify-between gap-2 py-2 pr-2 pl-3.5">
				<div className="flex min-w-0 items-center gap-2 text-sm font-medium text-muted-foreground">
					<MousePointerClick aria-hidden="true" className="size-icon-sm shrink-0" />
					<span className="truncate">{t("inspector.computerUse")}</span>
				</div>
				<CloseButton aria-label={t("common.close")} className="shrink-0" data-testid="computer-use-preview-dismiss" onClick={onDismiss} size="icon-xs" />
			</div>
			<Pressable
				aria-label={t("computerUse.openPreview")}
				className="grid aspect-16/10 w-full place-items-center bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
				data-testid="computer-use-preview-open"
				onClick={onOpen}
				title={shown?.label}
				type="button"
			>
				{shown?.screenshot ? (
					<img alt="" className="size-full object-cover object-top" crossOrigin={mediaCrossOrigin(shown.screenshot)} src={shown.screenshot} />
				) : (
					<MousePointerClick aria-hidden="true" className="size-icon-sm text-passive" />
				)}
			</Pressable>
		</aside>
	);
}
