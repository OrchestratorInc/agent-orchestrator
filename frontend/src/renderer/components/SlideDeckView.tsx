import { closestCenter, DndContext, type Active, type DragEndEvent, type Over } from "@dnd-kit/core";
import { arrayMove, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MoreHorizontal, Plus } from "@/components/app-icons";
import { useArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { usePostDragClickGuard, useReorderSensors } from "../hooks/useRowReorder";
import type { ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { changeSlide, readSlideDeck, type SlideChange } from "../lib/slide-deck";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { useFrameIn } from "./artifact-comments/LocalArtifactPageComments";
import { ArtifactPageFrame } from "./ArtifactPageFrame";
import { ArtifactPageTextEditing } from "./ArtifactPageTextEditor";
import { SortableDropLine } from "./SortableDropLine";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";

const THUMB_WIDTH = 112;
const THUMB_HEIGHT = 63;
const THUMB_GAP = 12;
/** `rounded-xs`, which the pictures need as a number. */
const THUMB_RADIUS = 4;
const noLayoutAnimation = () => false;

const deckPage = (page: string, deck: object) => `${page}#${new URLSearchParams({ "ao-deck": JSON.stringify(deck) }).toString()}`;

/**
 * A local slide deck: the slide being looked at, with every slide small beside
 * it to pick, add, duplicate, move and delete. Each change is written into the
 * deck's one HTML file. A file whose slides cannot be told apart shows as the
 * page it is.
 */
export function SlideDeckView({ name, owner, page, path, rawUrl, readOnly, revision, sessionId, toolbarHost }: {
	name: string;
	owner: ArtifactFrameOwner;
	page: string;
	path: string;
	rawUrl?: string;
	readOnly: boolean;
	revision: string;
	sessionId: string;
	toolbarHost: HTMLElement | null;
}) {
	const { t } = useTranslation();
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	const { change, content, hold, stepHistory, unreadable } = edits;
	useEffect(() => hold(), [hold]);
	const slides = useMemo(() => (content === null ? null : readSlideDeck(content)?.slides ?? null), [content]);
	const [picked, setPicked] = useState(0);
	const count = slides?.length ?? 0;
	const index = Math.max(0, Math.min(picked, count - 1));

	const onChange = useCallback((at: number, made: SlideChange) => {
		const slide = slides?.[at];
		if (slide === undefined) return;
		let show = at;
		change({
			apply: (source) => {
				const result = changeSlide(source, at, slide, made);
				if (result) show = result.index;
				return result?.source ?? null;
			},
			onSaved: () => setPicked(show),
			onRefused: () => useUiStore.getState().showGlobalToast(t("artifacts.slides.changed"), undefined, "error"),
		});
	}, [change, slides, t]);

	if (content === null && !unreadable) return null;
	if (!slides) {
		return (
			<ArtifactPageTextEditing edits={edits} enabled={!readOnly} toolbarHost={toolbarHost}>
				<ArtifactPageFrame owner={owner} revision={edits.shown} src={page} title={name} />
			</ArtifactPageTextEditing>
		);
	}
	return (
		<div className="flex h-full min-h-0">
			{/* First in the document: comments and find take the first page they meet. */}
			<SlideStage count={count} index={index} onHistory={readOnly ? undefined : stepHistory} onPick={setPicked}>
				<ArtifactPageTextEditing edits={edits} enabled={!readOnly} toolbarHost={toolbarHost}>
					<ArtifactPageFrame owner={owner} revision={edits.shown} src={deckPage(page, { mode: "stage" })} title={name} />
				</ArtifactPageTextEditing>
			</SlideStage>
			<SlideRail
				index={index}
				onChange={readOnly ? undefined : onChange}
				onHistory={readOnly ? undefined : stepHistory}
				onPick={setPicked}
				pictures={<SlidePictures height={count * (THUMB_HEIGHT + THUMB_GAP)} page={page} source={content!} />}
				slides={slides}
			/>
		</div>
	);
}

/** The page showing one slide, told which, and the keys pressed in it. */
function SlideStage({ children, count, index, onHistory, onPick }: {
	children: ReactNode;
	count: number;
	index: number;
	onHistory?: (redo: boolean) => void;
	onPick: (index: number) => void;
}) {
	const stageRef = useRef<HTMLDivElement>(null);
	const frame = useFrameIn(stageRef);
	useEffect(() => {
		if (!frame) return;
		const send = () => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { deck: { index } } }, "*");
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow || !event.data || typeof event.data !== "object") return;
			const { jsonrpc, method, params } = event.data as Record<string, unknown>;
			if (jsonrpc !== "2.0") return;
			if (method === "ao/deckReady") return send();
			if (method !== "ao/deckKey") return;
			const { action, index: wanted } = (params ?? {}) as Record<string, unknown>;
			if (action === "next") onPick(Math.min(index + 1, count - 1));
			else if (action === "previous") onPick(Math.max(index - 1, 0));
			else if (action === "show" && Number.isSafeInteger(wanted)) onPick(Math.max(0, Math.min(wanted as number, count - 1)));
			else if (action === "undo" || action === "redo") onHistory?.(action === "redo");
		};
		send();
		frame.addEventListener("load", send);
		window.addEventListener("message", onMessage);
		return () => {
			frame.removeEventListener("load", send);
			window.removeEventListener("message", onMessage);
		};
	}, [count, frame, index, onHistory, onPick]);

	return <div className="relative order-last min-w-0 flex-1" ref={stageRef}>{children}</div>;
}

/** Every slide small, in one page. The page before stays until the new one has loaded. */
function SlidePictures({ height, page, source }: { height: number; page: string; source: string }) {
	const [pages, setPages] = useState([{ id: 0, source }]);
	const newest = pages.at(-1)!;
	if (newest.source !== source) setPages([pages[0]!, { id: newest.id + 1, source }]);
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0">
			{pages.map(({ id }) => (
				<iframe
					className={cn("absolute top-0 left-0 border-0", id !== pages[0]!.id && "invisible")}
					height={height}
					key={id}
					onLoad={() => setPages((shown) => shown.filter((each) => each.id >= id))}
					sandbox="allow-scripts allow-same-origin"
					src={deckPage(page, { mode: "rail", width: THUMB_WIDTH, gap: THUMB_GAP, radius: THUMB_RADIUS })}
					tabIndex={-1}
					title=""
					width={THUMB_WIDTH}
				/>
			))}
		</div>
	);
}

const slideId = (index: number) => `slide-${index}`;

function SlideRail({ index, onChange, onHistory, onPick, pictures, slides }: {
	index: number;
	onChange?: (index: number, change: SlideChange) => void;
	onHistory?: (redo: boolean) => void;
	onPick: (index: number) => void;
	pictures: ReactNode;
	slides: string[];
}) {
	const { t } = useTranslation();
	const listRef = useRef<HTMLOListElement>(null);
	const sensors = useReorderSensors();
	const clickGuard = usePostDragClickGuard();
	const ids = useMemo(() => slides.map((_, i) => slideId(i)), [slides]);
	const order = useCallback((active: Active, over: Over) => {
		const from = ids.indexOf(String(active.id));
		const to = ids.indexOf(String(over.id));
		return from < 0 || to < 0 ? null : { ids, next: arrayMove(ids, from, to) };
	}, [ids]);
	const onDragEnd = ({ active, over }: DragEndEvent) => {
		clickGuard.markDragEnded(String(active.id));
		const from = ids.indexOf(String(active.id));
		const to = over ? ids.indexOf(String(over.id)) : -1;
		if (from >= 0 && to >= 0 && from !== to) onChange?.(from, { kind: "move", by: to - from });
	};

	useEffect(() => {
		const list = listRef.current;
		const item = list?.children[index]?.querySelector<HTMLElement>("[data-slide-item]");
		item?.scrollIntoView?.({ block: "nearest" });
		if (item && list?.contains(document.activeElement)) item.focus({ preventScroll: true });
	}, [index, slides.length]);

	const onKeyDown = (event: KeyboardEvent, at: number) => {
		const command = event.metaKey || event.ctrlKey;
		const step = /^Arrow(Down|Right)$/.test(event.key) ? 1 : /^Arrow(Up|Left)$/.test(event.key) ? -1 : 0;
		if (!command && step) onPick(Math.max(0, Math.min(at + step, slides.length - 1)));
		else if (!command && onChange && slides.length > 1 && (event.key === "Delete" || event.key === "Backspace")) onChange(at, { kind: "delete" });
		else if (command && onChange && /^d$/i.test(event.key)) onChange(at, { kind: "duplicate" });
		else if (command && onHistory && /^[zy]$/i.test(event.key)) onHistory(event.shiftKey || /y/i.test(event.key));
		else return;
		event.preventDefault();
		event.stopPropagation();
	};

	return (
		<nav aria-label={t("artifacts.slides.list")} className="flex w-44 shrink-0 flex-col border-r border-border">
			<div className="min-h-0 flex-1 overflow-y-auto p-3">
				<DndContext collisionDetection={closestCenter} id="slide-reorder" onDragEnd={onDragEnd} sensors={sensors}>
					<SortableDropLine order={order} />
					<SortableContext items={ids} strategy={verticalListSortingStrategy}>
						<div className="flex gap-2">
							<div aria-hidden="true" className="flex w-4 flex-col text-right text-caption text-muted-foreground tabular-nums" style={{ gap: THUMB_GAP }}>
								{ids.map((id, i) => <span className={cn("shrink-0", i === index && "text-foreground")} key={id} style={{ height: THUMB_HEIGHT }}>{i + 1}</span>)}
							</div>
							<div className="relative shrink-0" style={{ width: THUMB_WIDTH }}>
								{pictures}
								<ol className="relative flex flex-col" ref={listRef} style={{ gap: THUMB_GAP }}>
									{ids.map((id, i) => (
										<SlideItem
											count={slides.length}
											id={id}
											index={i}
											key={id}
											onChange={onChange && ((made) => onChange(i, made))}
											onClick={() => { if (!clickGuard.consumeClick(id)) onPick(i); }}
											onKeyDown={(event) => onKeyDown(event, i)}
											picked={i === index}
										/>
									))}
								</ol>
							</div>
						</div>
					</SortableContext>
				</DndContext>
			</div>
			{onChange ? (
				<div className="border-t border-border p-2">
					<Button
						className="w-full"
						onClick={() => onChange(index, { kind: "add", title: t("artifacts.slides.sampleTitle"), text: t("artifacts.slides.sampleText") })}
						size="sm"
						type="button"
						variant="quiet"
					>
						<Plus aria-hidden="true" className="size-icon-sm" />
						{t("artifacts.slides.add")}
					</Button>
				</div>
			) : null}
		</nav>
	);
}

function SlideItem({ count, id, index, onChange, onClick, onKeyDown, picked }: {
	count: number;
	id: string;
	index: number;
	onChange?: (change: SlideChange) => void;
	onClick: () => void;
	onKeyDown: (event: KeyboardEvent) => void;
	picked: boolean;
}) {
	const { t } = useTranslation();
	const { attributes, isDragging, listeners, setActivatorNodeRef, setNodeRef } = useSortable({ animateLayoutChanges: noLayoutAnimation, disabled: !onChange, id });
	const actions = [
		{ key: "duplicate", label: t("artifacts.slides.duplicate"), change: { kind: "duplicate" } as const, disabled: false },
		{ key: "up", label: t("artifacts.slides.moveUp"), change: { kind: "move", by: -1 } as const, disabled: index === 0 },
		{ key: "down", label: t("artifacts.slides.moveDown"), change: { kind: "move", by: 1 } as const, disabled: index === count - 1 },
		{ key: "delete", label: t("artifacts.slides.delete"), change: { kind: "delete" } as const, disabled: count === 1 },
	];
	const items = (Item: typeof ContextMenuItem | typeof DropdownMenuItem) => actions.map(({ key, label, change, disabled }) => (
		<Item disabled={disabled} key={key} onSelect={() => onChange?.(change)}>{label}</Item>
	));
	const slide = (
		<Pressable
			{...(onChange ? { ...attributes, ...listeners } : {})}
			aria-current={picked ? "true" : undefined}
			aria-label={t("artifacts.slides.item", { number: index + 1 })}
			className={cn(
				"absolute inset-0 rounded-xs border border-border hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring",
				picked && "border-primary ring-1 ring-primary hover:border-primary",
			)}
			data-slide-item=""
			onClick={onClick}
			onKeyDown={(event) => {
				listeners?.onKeyDown?.(event);
				if (!isDragging && !event.defaultPrevented) onKeyDown(event);
			}}
			ref={setActivatorNodeRef}
		/>
	);
	return (
		<li className={cn("group relative shrink-0", isDragging && "opacity-50")} ref={setNodeRef} style={{ height: THUMB_HEIGHT }}>
			{onChange ? (
				<>
					<ContextMenu>
						<ContextMenuTrigger asChild>{slide}</ContextMenuTrigger>
						<ContextMenuContent data-browser-native-overlay="true">{items(ContextMenuItem)}</ContextMenuContent>
					</ContextMenu>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button
								aria-label={t("artifacts.slides.actions", { number: index + 1 })}
								className="absolute top-1 right-1 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100"
								size="icon-xs"
								type="button"
								variant="secondary"
							>
								<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start" data-browser-native-overlay="true">{items(DropdownMenuItem)}</DropdownMenuContent>
					</DropdownMenu>
				</>
			) : slide}
		</li>
	);
}
