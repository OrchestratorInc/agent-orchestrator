import { useViewport } from "@xyflow/react";
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { PICKED_ELEMENT_PREFIX } from "../../../shared/artifact-comments";
import type { BoardItem, BoardKind } from "../../lib/board-file";
import type { Rect } from "../../lib/board-layout";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { placeBeside, useArtifactOverlay } from "../artifact-comments/artifact-overlay";
import { ShownLocalNote, useDismissShown } from "../artifact-comments/LocalArtifactComments";
import { usePageComments, type PageComments } from "../artifact-comments/page-comments";
import { Button } from "../ui/button";
import { FileAnnotationComposer, fileAnnotationKey } from "../WorkspaceDiffView";

const GAP = 6;
const PIN_STEP = 26;
const NAME_LENGTH = 80;

/** What an item is called in the comment the agent gets. */
const WORDS: Record<BoardKind, string> = { box: "box", ellipse: "ellipse", diamond: "diamond", database: "database", note: "sticky note", text: "text", frame: "section", arrow: "arrow", pen: "pen drawing", image: "picture" };

const quoted = (text: string) => `"${text.replace(/\s+/g, " ").trim().slice(0, NAME_LENGTH).replaceAll("\"", "'")}"`;

function describeItem(item: BoardItem, byId: ReadonlyMap<string, BoardItem>): string {
	const nameOf = (end: BoardItem["from"]) => typeof end === "string" && byId.get(end)?.text.trim() ? quoted(byId.get(end)!.text) : null;
	const ends = item.kind === "arrow" ? [["from", nameOf(item.from)], ["to", nameOf(item.to)]].flatMap(([word, name]) => name ? [`${word} ${name}`] : []) : [];
	return `${PICKED_ELEMENT_PREFIX}${[WORDS[item.kind], item.text.trim() ? quoted(item.text) : null, ...ends].filter(Boolean).join(" ")} (id ${item.id})`;
}

const itemIn = (where: string | undefined) => where?.startsWith(PICKED_ELEMENT_PREFIX) ? / \(id (.+)\)$/.exec(where)?.[1] : undefined;

/** Comment mode on a board, and what a press on an item does in it. */
export function useBoardPicking(byId: ReadonlyMap<string, BoardItem>) {
	const page = usePageComments();
	const picking = useArtifactCommentsStore((state) => page !== null && state.pickingFor === page.queue.key);
	const pick = (id: string) => {
		const item = byId.get(id);
		if (!page || !item) return;
		const { annotation, path } = page;
		const next = { path, side: "file" as const, surface: "focused" as const, element: describeItem(item, byId) };
		const key = fileAnnotationKey(next);
		for (const open of annotation.targets) if (open.path === path && itemIn(open.element) && fileAnnotationKey(open) !== key && !annotation.draftFor(open).trim()) annotation.cancel(open);
		useArtifactCommentsStore.getState().setShown(null);
		const open = annotation.targets.find((target) => fileAnnotationKey(target) === key);
		if (!open || open.restored) annotation.begin(next);
	};
	return { page, picking, pick };
}

/** The comments on a board's items: a pin on each, and the open one or a new one beside its item. */
export function BoardComments({ page, rects }: { page: PageComments; rects: ReadonlyMap<string, Rect> }) {
	const { t } = useTranslation();
	const { annotation, path, queue, setPlaced } = page;
	const { comments, key } = queue;
	const { x, y, zoom } = useViewport();
	const layer = useRef<HTMLDivElement>(null);
	const shownId = useArtifactCommentsStore((state) => state.shown?.key === key ? state.shown.id : null);
	const toggleShown = useArtifactCommentsStore((state) => state.toggleShown);
	const pins = useMemo(() => {
		const on = new Map<string, number>();
		return comments.flatMap((comment, index) => {
			const item = comment.place.kind === "described" ? itemIn(comment.place.where) : undefined;
			const rect = item === undefined ? undefined : rects.get(item);
			if (item === undefined || !rect) return [];
			const above = on.get(item) ?? 0;
			on.set(item, above + 1);
			return [{ above, comment, item, number: index + 1, rect }];
		});
	}, [comments, rects]);
	const placed = pins.map(({ comment }) => comment.id).join("\n");
	useLayoutEffect(() => {
		setPlaced(new Set(placed ? placed.split("\n") : []));
		return () => setPlaced(new Set());
	}, [placed, setPlaced]);
	const target = annotation.targets.findLast((open) => open.path === path && rects.has(itemIn(open.element) ?? ""));
	const shown = pins.find(({ comment }) => comment.id === shownId);
	const onScreen = (rect: Rect) => ({ x: x + rect.x * zoom, y: y + rect.y * zoom, w: rect.w * zoom, h: rect.h * zoom });
	return (
		<div className="pointer-events-none absolute inset-0 z-10 overflow-hidden" data-artifact-comment-ui="" ref={layer}>
			{pins.map(({ above, comment, number, rect }) => {
				const at = onScreen(rect);
				return (
					// oxlint-disable-next-line shadcn/no-inline-styles -- the pin follows its item, which is worked out
					<span className="pointer-events-auto absolute flex -translate-x-1/2 -translate-y-1/2" data-artifact-note-pin="" key={comment.id} style={{ left: at.x + at.w, top: at.y + above * PIN_STEP }}>
						<Button
							aria-label={t("chat.annotation.badge", { number })}
							aria-pressed={comment.id === shownId}
							className="text-xs font-medium tabular-nums"
							onClick={() => toggleShown(key, comment.id)}
							onMouseDown={(event) => event.preventDefault()}
							shape="pin"
							size="icon-xs"
							type="button"
							variant={comment.id === shownId ? "accent" : "primary"}
						>
							{number}
						</Button>
					</span>
				);
			})}
			{target ? <Beside at={onScreen(rects.get(itemIn(target.element)!)!)} key={fileAnnotationKey(target)} layer={layer} over><FileAnnotationComposer annotation={annotation} autoFocus target={target} /></Beside> : null}
			{shown ? <Beside at={onScreen(shown.rect)} dismiss key={shown.comment.id} layer={layer}><ShownLocalNote comment={shown.comment} queue={queue} /></Beside> : null}
		</div>
	);
}

/** Beside an item, under it or above it without room, as comments on a page are. */
function Beside({ at, children, dismiss = false, layer, over = false }: { at: Rect; children: ReactNode; dismiss?: boolean; layer: React.RefObject<HTMLDivElement | null>; over?: boolean }) {
	const box = useRef<HTMLDivElement>(null);
	const overlay = useArtifactOverlay();
	const { h, w, x, y } = at;
	useLayoutEffect(() => {
		const element = box.current!;
		const place = () => {
			const around = layer.current?.getBoundingClientRect();
			if (!around) return;
			const anchor = { top: Math.max(around.top, around.top + y), bottom: Math.min(around.bottom, around.top + y + h), left: Math.min(around.right, Math.max(around.left, around.left + x)) };
			const placed = placeBeside(overlay, anchor, element.offsetWidth, element.offsetHeight, GAP);
			element.style.top = `${placed.top}px`;
			element.style.left = `${placed.left}px`;
			element.style.maxHeight = `${placed.maxHeight}px`;
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(element);
		window.addEventListener("resize", place);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", place);
		};
	}, [h, layer, overlay, w, x, y]);
	useDismissShown(box, dismiss);
	return createPortal(
		// oxlint-disable-next-line shadcn/no-inline-styles -- placed beside its item, as LocalArtifactPageComments places its boxes
		<div className="fixed flex flex-col" data-artifact-comment-ui="" ref={box} style={{ left: 0, top: 0, zIndex: over ? "calc(var(--z-overlay) + 1)" : "var(--z-overlay)" }}>{children}</div>,
		overlay.container,
	);
}

/** Escape ends comment mode, once no box of its own takes it. */
export function useEscapePicking(page: PageComments | null, picking: boolean) {
	const open = Boolean(page?.annotation.targets.some((target) => target.path === page.path && itemIn(target.element)));
	useEffect(() => {
		if (!picking || open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || useArtifactCommentsStore.getState().shown) return;
			event.preventDefault();
			event.stopPropagation();
			useArtifactCommentsStore.getState().setPicking(null);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [open, picking]);
}
