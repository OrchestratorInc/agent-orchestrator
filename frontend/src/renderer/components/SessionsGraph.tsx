import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Maximize2, ZoomIn, ZoomOut } from "@/components/app-icons";
import type { WorkspaceSession } from "../types/workspace";
import { steppedZoom, wheelZoomFactor } from "../lib/artifact-zoom";
import { blockerGraph, type BlockerEdge } from "../lib/session-graph";
import { isBaseFailureNode, withBaseFailureNodes } from "../lib/base-ci";
import { BaseCIFailureNode } from "./BaseCIFailure";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type RenderCard = (session: WorkspaceSession) => ReactNode;

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/**
 * The board's graph view: each session's board card below every session whose
 * PR it waits on to merge, with a line from each blocker to each session it
 * holds up. Pointing at a card lights the chain it is part of. Cmd/Ctrl +
 * scroll or a pinch zooms around the pointer, and the controls step, reset or
 * fit the whole graph. CSS zoom changes layout, so the scroll area follows the
 * zoomed size. A search passes its matches as `sessions` and every session as
 * `context`: the blockers that keep a match in its group are dimmed. A check
 * failing on the base branch is a node above the sessions it holds, or above
 * the session fixing it once that one is shown.
 */
export function SessionsGraph({ sessions, context = sessions, openSessionFor, renderSessionCard }: {
	sessions: WorkspaceSession[];
	context?: WorkspaceSession[];
	/** Opens a session a base-failure node names. */
	openSessionFor?: (sessionId: string, sessionHost?: string) => (() => void) | undefined;
	renderSessionCard: RenderCard;
}) {
	const { t } = useTranslation();
	const shown = useMemo(() => withBaseFailureNodes(sessions), [sessions]);
	const known = useMemo(() => (context === sessions ? shown : withBaseFailureNodes(context)), [context, sessions, shown]);
	const graph = useMemo(() => blockerGraph(shown, known), [shown, known]);
	const listed = useMemo(() => new Set(shown.map((session) => session.id)), [shown]);
	const renderNode = (session: WorkspaceSession) => (isBaseFailureNode(session) ? <BaseCIFailureNode node={session} openSessionFor={openSessionFor} /> : renderSessionCard(session));
	const [pointed, setPointed] = useState<string | null>(null);
	const lit = useMemo(() => (pointed ? chainThrough(graph.edges, pointed) : null), [graph, pointed]);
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
	// graph only wraps its groups into fewer, shorter rows, so it still fits.
	// Measures the groups, not scrollWidth: a group wider than the view spills
	// out of the list, and scrollWidth then leaves out the view's end padding.
	const fit = () => {
		const scroller = scrollRef.current;
		const content = contentRef.current;
		if (!scroller || !content) return;
		const origin = content.getBoundingClientRect();
		let width = 0;
		let height = 0;
		for (const group of content.children) {
			const box = group.getBoundingClientRect();
			width = Math.max(width, box.right - origin.left);
			height = Math.max(height, box.bottom - origin.top);
		}
		if (width === 0 || height === 0) return;
		const view = scroller.getBoundingClientRect();
		const padX = 2 * (origin.left + scroller.scrollLeft - view.left - scroller.clientLeft);
		const padY = 2 * (origin.top + scroller.scrollTop - view.top - scroller.clientTop);
		const scale = Math.min((scroller.clientWidth - padX) / width, (scroller.clientHeight - padY) / height);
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
				{graph.edges.length === 0 && context === sessions ? <p className="mb-3 text-xs text-muted-foreground" role="status">{t("board.graph.noLinks")}</p> : null}
				<ul aria-label={t("board.view.graph")} className="session-graph-zoom flex flex-wrap items-start gap-12" ref={contentRef} style={{ "--graph-zoom": zoom } as CSSProperties}>
					{graph.groups.map((layers) => (
						<GraphGroup
							edges={graph.edges}
							key={layers[0][0].id}
							layers={layers}
							listed={listed}
							lit={lit}
							onPoint={setPointed}
							renderSessionCard={renderNode}
						/>
					))}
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

/** The links on a path through `id`: from everything it waits on, and to everything waiting on it. */
function chainThrough(edges: BlockerEdge[], id: string): ReadonlySet<BlockerEdge> {
	const reach = (forward: boolean) => {
		const seen = new Set([id]);
		for (let grew = true; grew; ) {
			grew = false;
			for (const edge of edges) {
				const [near, far] = forward ? [edge.from, edge.to] : [edge.to, edge.from];
				if (seen.has(near) && !seen.has(far)) {
					seen.add(far);
					grew = true;
				}
			}
		}
		return seen;
	};
	const above = reach(false);
	const below = reach(true);
	return new Set(edges.filter((edge) => (above.has(edge.from) && above.has(edge.to)) || (below.has(edge.from) && below.has(edge.to))));
}

type Box = { x: number; y: number; width: number; height: number };

// One group of linked sessions, a row per layer. The links are drawn under the
// cards from where each card actually lays out, measured in the group's own
// (zoomed) coordinates, and again whenever a card changes size.
function GraphGroup({ edges, layers, listed, lit, onPoint, renderSessionCard }: {
	edges: BlockerEdge[];
	layers: WorkspaceSession[][];
	listed: ReadonlySet<string>;
	lit: ReadonlySet<BlockerEdge> | null;
	onPoint: (id: string | null) => void;
	renderSessionCard: RenderCard;
}) {
	const ref = useRef<HTMLLIElement>(null);
	const [boxes, setBoxes] = useState<ReadonlyMap<string, Box>>(new Map());
	const members = new Set(layers.flat().map((session) => session.id));
	const links = edges.filter((edge) => members.has(edge.from) && members.has(edge.to));
	const shape = layers.map((row) => row.map((session) => session.id).join(" ")).join("\n");
	useLayoutEffect(() => {
		const group = ref.current;
		if (!group || links.length === 0) return;
		const measure = () => {
			const next = new Map<string, Box>();
			for (const node of group.querySelectorAll<HTMLElement>("[data-graph-node]")) {
				next.set(node.dataset.graphNode!, { x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight });
			}
			setBoxes((current) => (sameBoxes(current, next) ? current : next));
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(group);
		for (const node of group.querySelectorAll("[data-graph-node]")) observer.observe(node);
		return () => observer.disconnect();
	}, [shape, links.length]);
	return (
		<li className="relative flex flex-col items-center gap-12" ref={ref}>
			{links.length > 0 ? (
				<svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full overflow-visible">
					{links.map((edge) => (
						<BlockerLink from={boxes.get(edge.from)} key={`${edge.from} ${edge.to}`} lit={lit?.has(edge) ?? false} link={edge} to={boxes.get(edge.to)} />
					))}
				</svg>
			) : null}
			{layers.map((row, depth) => (
				<div className="flex items-start justify-center gap-6" key={depth}>
					{row.map((session) => {
						const context = !listed.has(session.id);
						return (
							<div
								className={cn("w-72 shrink-0", context && "opacity-60")}
								data-graph-node={session.id}
								data-search-context={context ? "" : undefined}
								key={session.id}
								onBlur={() => onPoint(null)}
								onFocus={() => onPoint(session.id)}
								onPointerEnter={() => onPoint(session.id)}
								onPointerLeave={() => onPoint(null)}
							>
								{renderSessionCard(session)}
							</div>
						);
					})}
				</div>
			))}
		</li>
	);
}

function sameBoxes(a: ReadonlyMap<string, Box>, b: ReadonlyMap<string, Box>) {
	if (a.size !== b.size) return false;
	for (const [id, box] of b) {
		const other = a.get(id);
		if (!other || other.x !== box.x || other.y !== box.y || other.width !== box.width || other.height !== box.height) return false;
	}
	return true;
}

// A curve from the bottom of the blocker's card to the top of the card it holds
// up, ending in an arrow. A link that closes a loop points up instead.
function BlockerLink({ from, link, lit, to }: { from?: Box; link: BlockerEdge; lit: boolean; to?: Box }) {
	if (!from || !to) return null;
	const down = to.y > from.y;
	const x1 = from.x + from.width / 2;
	const x2 = to.x + to.width / 2;
	const y1 = down ? from.y + from.height : from.y;
	const y2 = down ? to.y : to.y + to.height;
	const bend = (down ? 1 : -1) * Math.max(16, Math.abs(y2 - y1) / 2);
	const back = down ? -7 : 7;
	return (
		<g
			className={cn("transition-colors duration-fast ease-out", lit ? "text-muted-foreground" : "text-passive")}
			data-blocker-link={`${link.from} ${link.to}`}
			data-lit={lit || undefined}
		>
			<path d={`M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`} fill="none" stroke="currentColor" strokeWidth={lit ? 2 : 1.5} />
			<path d={`M ${x2 - 4} ${y2 + back} L ${x2} ${y2} L ${x2 + 4} ${y2 + back} Z`} fill="currentColor" />
		</g>
	);
}
