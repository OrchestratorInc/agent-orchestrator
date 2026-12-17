import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Maximize2, ZoomIn, ZoomOut } from "@/components/app-icons";
import type { WorkspaceSession } from "../types/workspace";
import { steppedZoom, wheelZoomFactor } from "../lib/artifact-zoom";
import { sessionForest, type SessionTreeNode } from "../lib/session-graph";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type RenderCard = (session: WorkspaceSession) => ReactNode;

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/**
 * The board's graph view: each session's board card above the sessions it
 * started. Cmd/Ctrl + scroll or a pinch zooms around the pointer, and the
 * controls step, reset or fit the whole graph. CSS zoom changes layout, so the
 * scroll area follows the zoomed size. A search passes its matches as
 * `sessions` and every session as `context`: the ancestors that keep a match
 * in its tree are dimmed.
 */
export function SessionsGraph({ sessions, context = sessions, renderSessionCard }: { sessions: WorkspaceSession[]; context?: WorkspaceSession[]; renderSessionCard: RenderCard }) {
	const { t } = useTranslation();
	const { roots, links } = sessionForest(sessions, context);
	const listed = new Set(sessions.map((session) => session.id));
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLUListElement>(null);
	const [zoom, setZoom] = useState(1);
	// The zoom the graph is laid out at, and the one the steps taken so far
	// lead to: several wheel steps can arrive before the next layout.
	const laidOut = useRef(1);
	const target = useRef(1);
	// The graph point under the anchor (the pointer, else the view's centre)
	// stays put across a zoom: recorded here, scrolled back after layout.
	const pending = useRef<{ x: number; y: number; graphX: number; graphY: number } | null>(null);
	const zoomTo = useCallback((next: (current: number) => number, at?: { clientX: number; clientY: number }) => {
		const scroller = scrollRef.current;
		const content = contentRef.current;
		if (!scroller || !content) return;
		const rect = scroller.getBoundingClientRect();
		const x = at ? at.clientX - rect.left : scroller.clientWidth / 2;
		const y = at ? at.clientY - rect.top : scroller.clientHeight / 2;
		// The scroll has not moved for steps still waiting on a layout, so the
		// point is measured at the zoom on screen.
		pending.current = {
			x, y,
			graphX: (scroller.scrollLeft + x - content.offsetLeft) / laidOut.current,
			graphY: (scroller.scrollTop + y - content.offsetTop) / laidOut.current,
		};
		target.current = clampZoom(next(target.current));
		setZoom(target.current);
	}, []);
	useLayoutEffect(() => {
		laidOut.current = zoom;
		const scroller = scrollRef.current;
		const content = contentRef.current;
		const anchor = pending.current;
		if (!scroller || !content || !anchor) return;
		pending.current = null;
		scroller.scrollLeft = anchor.graphX * zoom + content.offsetLeft - anchor.x;
		scroller.scrollTop = anchor.graphY * zoom + content.offsetTop - anchor.y;
	}, [zoom]);
	useEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		// Not React's onWheel: that listener is passive and cannot stop the page scrolling.
		const onWheel = (event: WheelEvent) => {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			zoomTo((current) => current * wheelZoomFactor(event), event);
		};
		scroller.addEventListener("wheel", onWheel, { passive: false });
		return () => scroller.removeEventListener("wheel", onWheel);
	}, [zoomTo]);
	// Shrinks until everything shows, never past 100%. One pass: a narrower
	// graph only wraps its roots into fewer, shorter rows, so it still fits.
	const fit = () => {
		const scroller = scrollRef.current;
		if (!scroller || scroller.scrollWidth === 0 || scroller.scrollHeight === 0) return;
		const scale = Math.min(scroller.clientWidth / scroller.scrollWidth, scroller.clientHeight / scroller.scrollHeight);
		zoomTo((current) => Math.min(1, current * scale));
	};
	const control = (label: string, icon: ReactNode, onClick: () => void, disabled = false) => (
		<Tooltip key={label}>
			<TooltipTrigger asChild>
				<Button aria-label={label} disabled={disabled} onClick={onClick} size="icon-sm" type="button" variant="quiet">
					{icon}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="top">{label}</TooltipContent>
		</Tooltip>
	);
	return (
		<div className="relative h-full min-h-0" data-testid="session-graph">
			<div className="h-full overflow-auto p-4" ref={scrollRef}>
				{links === 0 && context === sessions ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
				<ul aria-label={t("board.view.graph")} className="session-graph-zoom flex flex-wrap items-start gap-8" ref={contentRef} style={{ "--graph-zoom": zoom } as CSSProperties}>
					{roots.map((node) => <GraphBranch key={node.session.id} listed={listed} node={node} renderSessionCard={renderSessionCard} />)}
				</ul>
			</div>
			<div
				aria-label={t("artifacts.zoom")}
				className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-px rounded-lg border border-(--color-border-overlay) bg-overlay p-0.5 text-popover-foreground shadow-(--shadow-popover)"
				role="group"
			>
				{control(t("artifacts.zoomOut"), <ZoomOut aria-hidden="true" className="size-icon-sm" />, () => zoomTo((current) => steppedZoom(current, -1)), zoom <= MIN_ZOOM)}
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={t("artifacts.resetZoom")} className="h-control-md min-w-10" onClick={() => zoomTo(() => 1)} size="none" type="button" variant="quiet">
							<span className="px-1 text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
						</Button>
					</TooltipTrigger>
					<TooltipContent side="top">{t("artifacts.resetZoom")}</TooltipContent>
				</Tooltip>
				{control(t("artifacts.zoomIn"), <ZoomIn aria-hidden="true" className="size-icon-sm" />, () => zoomTo((current) => steppedZoom(current, 1)), zoom >= MAX_ZOOM)}
				{control(t("board.graph.fit"), <Maximize2 aria-hidden="true" className="size-icon-sm" />, fit)}
			</div>
		</div>
	);
}

// Top down, as an org chart. The lines are borders on pseudo-elements: the
// children's list draws the stem down from its parent, and each child draws
// its half of the bar across their tops plus its own drop to its card. Each
// card is centred over its children, so the stem meets the bar whatever the
// cards' heights.
function GraphBranch({ node, listed, renderSessionCard, child = false }: { node: SessionTreeNode; listed: ReadonlySet<string>; renderSessionCard: RenderCard; child?: boolean }) {
	const context = !listed.has(node.session.id);
	return (
		<li
			className={cn(
				"flex flex-col items-center",
				child &&
					"relative px-2 pt-6 before:absolute before:top-0 before:right-1/2 before:h-6 before:w-1/2 before:border-t before:border-passive after:absolute after:top-0 after:left-1/2 after:h-6 after:w-1/2 after:border-s after:border-t after:border-passive first:before:border-t-0 last:after:border-t-0",
			)}
		>
			<div className={cn("w-72 shrink-0", context && "opacity-60")} data-search-context={context ? "" : undefined}>{renderSessionCard(node.session)}</div>
			{node.children.length > 0 ? (
				<ul className="relative flex items-start pt-6 before:absolute before:top-0 before:left-1/2 before:h-6 before:border-s before:border-passive">
					{node.children.map((kid) => <GraphBranch child key={kid.session.id} listed={listed} node={kid} renderSessionCard={renderSessionCard} />)}
				</ul>
			) : null}
		</li>
	);
}
