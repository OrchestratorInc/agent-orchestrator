import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type HTMLAttributeReferrerPolicy,
	type ReactNode,
	type RefObject,
	type SyntheticEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, Check, Copy, Download, FilePlus, Image, Play, X } from "@/components/app-icons";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { MAX_ARTIFACT_ZOOM, steppedZoom, wheelZoomFactor, zoomShortcut } from "../lib/artifact-zoom";
import { mediaCrossOrigin } from "../lib/file-media";
import { claimSwipe } from "../lib/swipe-ownership";
import { useUiStore } from "../stores/ui-store";
import { CopySaveMenu } from "./MediaContextMenu";
import { useCopyFeedback } from "./chat/CopyButton";
import { copyChatImage, saveChatImage } from "./chat/chat-image-actions";
import { ProductExternalLink } from "./ProductExternalLink";
import { Button, type ButtonProps } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { VideoPlayer } from "./VideoPlayer";

export interface MediaViewerItem {
	kind: "image" | "video";
	src?: string;
	name: string;
	details?: string;
	key?: string;
	/** Explicit CORS mode; omitted defaults to `mediaCrossOrigin(src)`. */
	crossOrigin?: "anonymous" | "use-credentials";
	referrerPolicy?: HTMLAttributeReferrerPolicy;
	openOriginalUrl?: string;
	canSave?: boolean;
	saveName?: string;
	onSave?: () => void;
	onSaveAsArtifact?: () => void;
	artifactBusy?: boolean;
	autoPlay?: boolean;
	onError?: () => void;
	errorFallback?: ReactNode;
	loadingFallback?: ReactNode;
	extraActions?: ReactNode;
}

export function ViewerAction({ label, children, ...props }: ButtonProps & { label: string }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button variant="media" size="icon-sm" aria-label={label} {...props}>
					{children}
				</Button>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

function resolveCrossOrigin(item: MediaViewerItem): "anonymous" | "use-credentials" | undefined {
	if ("crossOrigin" in item) return item.crossOrigin;
	return item.src ? mediaCrossOrigin(item.src) : undefined;
}

function MinimapThumb({
	item,
	active,
	index,
	onSelect,
}: {
	item: MediaViewerItem;
	active: boolean;
	index: number;
	onSelect: () => void;
}) {
	const { t } = useTranslation();
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const broken = !item.src || failedSrc === item.src;
	const crossOrigin = resolveCrossOrigin(item);

	useEffect(() => {
		if (!active) return;
		buttonRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [active]);

	return (
		<Pressable
			ref={buttonRef}
			aria-current={active ? "true" : undefined}
			aria-label={t("pr.description.showImage", { index: index + 1 })}
			className="media-viewer-thumb focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
			onClick={onSelect}
			type="button"
		>
			{broken ? (
				<Image aria-hidden="true" className="size-icon-sm text-passive" />
			) : item.kind === "video" ? (
				<>
					<video
						crossOrigin={crossOrigin}
						muted
						onError={() => setFailedSrc(item.src ?? null)}
						playsInline
						preload="metadata"
						src={item.src}
						tabIndex={-1}
						className="pointer-events-none size-full object-cover"
					/>
					<span aria-hidden="true" className="media-viewer-thumb-play">
						<Play className="size-icon-xs fill-current" />
					</span>
				</>
			) : (
				<img
					alt=""
					className="size-full object-cover object-top"
					crossOrigin={crossOrigin}
					onError={() => setFailedSrc(item.src ?? null)}
					referrerPolicy={item.referrerPolicy}
					src={item.src}
				/>
			)}
		</Pressable>
	);
}

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "VIDEO" || target.isContentEditable;
}

function ZoomableViewerImage({
	alt,
	onCopy,
	onSave,
	crossOrigin,
	onError,
	referrerPolicy,
	src,
}: {
	alt: string;
	onCopy?: () => void;
	onSave: () => void;
	crossOrigin: "anonymous" | "use-credentials" | undefined;
	onError: () => void;
	referrerPolicy?: HTMLAttributeReferrerPolicy;
	src: string;
}) {
	const boxRef = useRef<HTMLDivElement>(null);
	const imageRef = useRef<HTMLImageElement>(null);

	useEffect(() => {
		const box = boxRef.current;
		const image = imageRef.current;
		if (!box || !image) return;

		let zoom = 1;
		let x = 0;
		let y = 0;

		const room = () => {
			const width = image.clientWidth;
			const height = image.clientHeight;
			return {
				maxX: Math.max(0, (width * zoom - width) / 2),
				maxY: Math.max(0, (height * zoom - height) / 2),
			};
		};

		const pannable = () => {
			const { maxX, maxY } = room();
			return maxX > 0 || maxY > 0;
		};

		const clamp = () => {
			const { maxX, maxY } = room();
			x = Math.max(-maxX, Math.min(maxX, x));
			y = Math.max(-maxY, Math.min(maxY, y));
		};

		const paint = () => {
			image.style.transform = zoom === 1 && x === 0 && y === 0 ? "" : `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
			box.style.cursor = pannable() ? "grab" : "";
		};

		const applyZoom = (nextRaw: number, clientX?: number, clientY?: number) => {
			const next = Math.min(MAX_ARTIFACT_ZOOM, Math.max(1, nextRaw));
			if (Math.abs(next - zoom) < 0.0005) return;
			const rect = box.getBoundingClientRect();
			const px = clientX === undefined ? 0 : clientX - rect.left - rect.width / 2;
			const py = clientY === undefined ? 0 : clientY - rect.top - rect.height / 2;
			const ratio = next / zoom;
			x = px - ratio * (px - x);
			y = py - ratio * (py - y);
			zoom = next;
			if (zoom <= 1.001) {
				zoom = 1;
				x = 0;
				y = 0;
			}
			clamp();
			paint();
		};

		const onWindowWheel = (event: WheelEvent) => {
			if (!event.ctrlKey) return;
			event.preventDefault();
			applyZoom(zoom * wheelZoomFactor(event), event.clientX, event.clientY);
		};

		const onBoxWheel = (event: WheelEvent) => {
			if (event.ctrlKey || !pannable()) return;
			event.preventDefault();
			claimSwipe();
			x -= event.deltaX;
			y -= event.deltaY;
			clamp();
			paint();
		};

		const onDoubleClick = (event: MouseEvent) => {
			if (zoom > 1.01) {
				applyZoom(1);
			} else {
				applyZoom(2, event.clientX, event.clientY);
			}
		};

		const isMac = /Mac/i.test(navigator.platform || navigator.userAgent || "");
		const onKeyDown = (event: KeyboardEvent) => {
			if (isEditableTarget(event.target)) return;
			const action = zoomShortcut(event, isMac);
			if (!action) return;
			event.preventDefault();
			if (action === "reset") applyZoom(1);
			else if (action === "in") applyZoom(steppedZoom(zoom, 1));
			else applyZoom(Math.max(1, steppedZoom(zoom, -1)));
		};

		let drag: { pointerId: number; x: number; y: number } | null = null;
		const onPointerDown = (event: PointerEvent) => {
			if (!pannable() || event.button !== 0) return;
			event.preventDefault();
			drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
			box.setPointerCapture(event.pointerId);
			box.style.cursor = "grabbing";
		};
		const onPointerMove = (event: PointerEvent) => {
			if (!drag || drag.pointerId !== event.pointerId) return;
			x += event.clientX - drag.x;
			y += event.clientY - drag.y;
			drag = { ...drag, x: event.clientX, y: event.clientY };
			clamp();
			paint();
		};
		const onPointerUp = (event: PointerEvent) => {
			if (!drag || drag.pointerId !== event.pointerId) return;
			drag = null;
			paint();
		};

		const refit = () => {
			clamp();
			paint();
		};
		const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(refit);
		resize?.observe(box);

		window.addEventListener("wheel", onWindowWheel, { passive: false });
		window.addEventListener("keydown", onKeyDown);
		box.addEventListener("wheel", onBoxWheel, { passive: false });
		box.addEventListener("dblclick", onDoubleClick);
		box.addEventListener("pointerdown", onPointerDown);
		box.addEventListener("pointermove", onPointerMove);
		box.addEventListener("pointerup", onPointerUp);
		box.addEventListener("pointercancel", onPointerUp);

		return () => {
			resize?.disconnect();
			window.removeEventListener("wheel", onWindowWheel);
			window.removeEventListener("keydown", onKeyDown);
			box.removeEventListener("wheel", onBoxWheel);
			box.removeEventListener("dblclick", onDoubleClick);
			box.removeEventListener("pointerdown", onPointerDown);
			box.removeEventListener("pointermove", onPointerMove);
			box.removeEventListener("pointerup", onPointerUp);
			box.removeEventListener("pointercancel", onPointerUp);
			image.style.transform = "";
			box.style.cursor = "";
		};
	}, []);

	const frame = (
		<div className="media-viewer-image-frame" ref={boxRef} tabIndex={onCopy ? 0 : undefined}>
			<img
				alt={alt}
				className="media-viewer-image"
				crossOrigin={crossOrigin}
				draggable={false}
				onError={onError}
				ref={imageRef}
				referrerPolicy={referrerPolicy}
				src={src}
			/>
		</div>
	);
	return onCopy ? <CopySaveMenu kind="image" onCopy={onCopy} onSave={onSave}>{frame}</CopySaveMenu> : frame;
}

export function MediaViewer({
	items,
	index,
	onIndexChange,
	onOpenChange,
	ariaDescription,
	testId,
}: {
	items: readonly MediaViewerItem[];
	/** Active item index, or null when closed. */
	index: number | null;
	onIndexChange?: (index: number | null) => void;
	onOpenChange?: (open: boolean) => void;
	ariaDescription?: string;
	testId?: string;
}) {
	const { t } = useTranslation();
	const open = index !== null;
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const pressStartedOutside = useRef(false);
	const actions = useRef({ copy: 0, save: 0 });
	const [actionError, setActionError] = useState<{ key: string; message: string }>();
	const [last, setLast] = useState(0);
	const [failedKeys, setFailedKeys] = useState<ReadonlySet<string>>(() => new Set());

	const close = useCallback(() => {
		onIndexChange?.(null);
		onOpenChange?.(false);
	}, [onIndexChange, onOpenChange]);

	const select = useCallback((next: number) => {
		onIndexChange?.(next);
	}, [onIndexChange]);

	useEffect(() => {
		if (index !== null) setLast(index);
	}, [index]);

	useEffect(() => {
		if (index !== null && index >= items.length) close();
	}, [close, index, items.length]);

	const count = items.length;
	const shown = Math.min(index ?? last, Math.max(0, count - 1));
	const item = items[shown];
	const { copied, confirm, reset } = useCopyFeedback(item?.src);
	useLayoutEffect(() => {
		const active = actions.current;
		setActionError(undefined);
		return () => {
			active.copy++;
			active.save++;
		};
	}, [index, item?.src]);

	const step = useCallback((delta: number) => {
		if (index === null || count < 2) return;
		select((index + delta + count) % count);
	}, [count, index, select]);

	useEffect(() => {
		if (index === null || count < 2) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isEditableTarget(event.target)) return;
			if (event.key === "ArrowRight" || event.key === "ArrowDown") {
				event.preventDefault();
				step(1);
			} else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
				event.preventDefault();
				step(-1);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [count, index, step]);

	if (!item) return null;

	const itemKey = item.key ?? `${item.src ?? ""}-${shown}`;
	const crossOrigin = resolveCrossOrigin(item);
	const broken = Boolean(item.src && failedKeys.has(itemKey));
	const hasMinimap = count > 1;

	const handleError = () => {
		if (item.errorFallback) {
			setFailedKeys((current) => new Set(current).add(itemKey));
		}
		item.onError?.();
	};

	const canSave = item.canSave ?? (item.kind === "image" && Boolean(item.src) && !item.openOriginalUrl);
	const copySrc = item.kind === "image" && canSave && !broken ? item.src : undefined;
	const copy = copySrc ? () => {
		const id = ++actions.current.copy;
		setActionError(undefined);
		reset();
		const isCurrent = () => id === actions.current.copy;
		void copyChatImage(copySrc, isCurrent).then(
			() => { if (isCurrent()) confirm(); },
			() => { if (isCurrent()) setActionError({ key: itemKey, message: t("chat.image.copyFailed") }); },
		);
	} : undefined;
	const copyIfNoSelection = (event: SyntheticEvent) => {
		if (!copy || event.defaultPrevented) return;
		if (isEditableTarget(event.target) || window.getSelection()?.toString()) {
			actions.current.copy++;
			reset();
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		copy();
	};
	const save = () => {
		if (item.onSave) {
			item.onSave();
			return;
		}
		if (!item.src) return;
		const id = ++actions.current.save;
		setActionError(undefined);
		void saveChatImage(item.src, item.saveName ? { fileName: item.saveName } : item.name).catch(() => {
			const message = t("chat.image.saveFailed");
			if (id === actions.current.save) setActionError({ key: itemKey, message });
			else useUiStore.getState().showGlobalToast(message, item.saveName || item.name, "error");
		});
	};

	let bare: ReactNode;
	if (!item.src && item.loadingFallback) {
		bare = <div className="media-viewer-fallback">{item.loadingFallback}</div>;
	} else if (broken && item.errorFallback) {
		bare = <div className="media-viewer-fallback">{item.errorFallback}</div>;
	} else if (!item.src) {
		bare = (
			<div className="media-viewer-fallback">
				<Image aria-hidden="true" className="size-icon-md text-passive" />
			</div>
		);
	} else if (item.kind === "video") {
		bare = (
			<div className="media-viewer-video">
				<VideoPlayer
					autoPlay={item.autoPlay ?? true}
					crossOrigin={crossOrigin}
					key={itemKey}
					label={item.name}
					onError={handleError}
					preload="auto"
					src={item.src}
				/>
			</div>
		);
	} else {
		bare = (
			<ZoomableViewerImage
				alt={item.name}
				onCopy={copy}
				onSave={save}
				crossOrigin={crossOrigin}
				key={itemKey}
				onError={handleError}
				referrerPolicy={item.referrerPolicy}
				src={item.src}
			/>
		);
	}

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
			<DialogContent
				showCloseButton={false}
				surface="bare"
				{...(ariaDescription ? {} : { "aria-describedby": undefined })}
				data-has-minimap={hasMinimap ? "" : undefined}
				data-testid={testId}
				onCloseAutoFocus={restoreFocusOnClose}
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					(event.target as HTMLElement).focus({ preventScroll: true });
				}}
				onCopy={copyIfNoSelection}
				onKeyDown={(event) => {
					if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c") {
						copyIfNoSelection(event);
					}
				}}
				onMouseDown={(event) => {
					pressStartedOutside.current = event.target === event.currentTarget;
				}}
				onClick={(event) => {
					if (pressStartedOutside.current && event.target === event.currentTarget) close();
					pressStartedOutside.current = false;
				}}
				className="flex flex-col items-center justify-center"
			>
				{ariaDescription ? <DialogDescription className="sr-only">{ariaDescription}</DialogDescription> : null}
				<TooltipProvider>
					<div className="media-viewer-stage">
						<div className="relative">
							<div className="pointer-events-auto absolute end-2 top-2 z-10 flex items-center gap-1">
								{item.extraActions}
								{item.openOriginalUrl ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<Button asChild variant="media" size="icon-sm">
												<ProductExternalLink ariaLabel={t("pr.description.openOriginal")} href={item.openOriginalUrl}>
													<ArrowUpRight aria-hidden="true" className="size-icon-sm" />
												</ProductExternalLink>
											</Button>
										</TooltipTrigger>
										<TooltipContent>{t("pr.description.openOriginal")}</TooltipContent>
									</Tooltip>
								) : null}
								{copy ? (
									<ViewerAction label={t("chat.image.copy")} onClick={copy} aria-keyshortcuts="Control+C Meta+C">
										{copied ? <Check aria-hidden="true" className="size-icon-sm" /> : <Copy aria-hidden="true" className="size-icon-sm" />}
									</ViewerAction>
								) : null}
								{canSave ? (
									<ViewerAction label={t("chat.media.save")} onClick={save}>
										<Download aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								) : null}
								{item.onSaveAsArtifact ? (
									<ViewerAction label={t("chat.media.saveAsArtifact")} disabled={item.artifactBusy} onClick={item.onSaveAsArtifact}>
										<FilePlus aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								) : null}
								<DialogClose asChild>
									<ViewerAction label={t("common.close")}>
										<X aria-hidden="true" className="size-icon-sm" />
									</ViewerAction>
								</DialogClose>
							</div>
							{bare}
						</div>
						<div className="media-viewer-caption pointer-events-none flex flex-col items-center gap-0.5 text-center leading-tight">
							{actionError?.key === itemKey ? (
								<span role="alert" className="absolute top-full mt-1 text-label text-destructive">{actionError.message}</span>
							) : copy ? (
								<span role="status" className="absolute top-full mt-1 text-label text-foreground">{copied ? t("chat.attachment.copied") : null}</span>
							) : null}
							<div className="flex max-w-full items-baseline gap-2">
								<DialogTitle className="min-w-0 truncate text-control font-normal text-foreground">{item.name}</DialogTitle>
								{hasMinimap ? (
									<span className="shrink-0 text-label text-muted-foreground tabular-nums">
										{t("pr.description.imagePosition", { index: shown + 1, count })}
									</span>
								) : null}
							</div>
							{item.details ? <span className="max-w-full truncate text-label text-muted-foreground tabular-nums">{item.details}</span> : null}
						</div>
						{hasMinimap ? (
							<div className="media-viewer-minimap" role="group" aria-label={t("chat.image.gallery")}>
								{items.map((entry, i) => (
									<MinimapThumb
										key={entry.key ?? `${entry.src ?? ""}-${i}`}
										item={entry}
										active={i === shown}
										index={i}
										onSelect={() => select(i)}
									/>
								))}
							</div>
						) : null}
					</div>
				</TooltipProvider>
			</DialogContent>
		</Dialog>
	);
}

interface GalleryEntry {
	id: string;
	order: number;
	elementRef?: RefObject<HTMLElement | null>;
	item: MediaViewerItem;
}

interface MediaGalleryContextValue {
	register: (id: string, item: MediaViewerItem, elementRef?: RefObject<HTMLElement | null>) => void;
	unregister: (id: string) => void;
	open: (id: string) => void;
}

const MediaGalleryContext = createContext<MediaGalleryContextValue | null>(null);

function compareEntries(a: GalleryEntry, b: GalleryEntry): number {
	const aEl = a.elementRef?.current ?? null;
	const bEl = b.elementRef?.current ?? null;
	if (aEl && bEl && aEl !== bEl && typeof aEl.compareDocumentPosition === "function") {
		const pos = aEl.compareDocumentPosition(bEl);
		if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
		if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
	}
	if (aEl && !bEl) return -1;
	if (!aEl && bEl) return 1;
	return a.order - b.order;
}

export function MediaGalleryProvider({ children }: { children: ReactNode }) {
	const entriesRef = useRef<Map<string, GalleryEntry>>(new Map());
	const nextOrderRef = useRef(0);
	const [openId, setOpenId] = useState<string | null>(null);
	const openIdRef = useRef<string | null>(null);
	openIdRef.current = openId;
	const [snapshot, setSnapshot] = useState<GalleryEntry[]>([]);

	const syncSnapshot = useCallback(() => {
		const sorted = [...entriesRef.current.values()].sort(compareEntries);
		setSnapshot(sorted);
	}, []);

	const register = useCallback((id: string, item: MediaViewerItem, elementRef?: RefObject<HTMLElement | null>) => {
		const existing = entriesRef.current.get(id);
		entriesRef.current.set(id, {
			id,
			order: existing?.order ?? nextOrderRef.current++,
			elementRef,
			item,
		});
		if (openIdRef.current !== null) syncSnapshot();
	}, [syncSnapshot]);

	const unregister = useCallback((id: string) => {
		entriesRef.current.delete(id);
		if (openIdRef.current !== null) {
			syncSnapshot();
			if (openIdRef.current === id) setOpenId(null);
		}
	}, [syncSnapshot]);

	const open = useCallback((id: string) => {
		openIdRef.current = id;
		syncSnapshot();
		setOpenId(id);
	}, [syncSnapshot]);

	const value = useMemo<MediaGalleryContextValue>(() => ({ register, unregister, open }), [open, register, unregister]);
	const items = useMemo(() => snapshot.map((entry) => entry.item), [snapshot]);
	const activeIndex = useMemo(() => {
		if (openId === null) return null;
		const found = snapshot.findIndex((entry) => entry.id === openId);
		return found >= 0 ? found : null;
	}, [openId, snapshot]);

	return (
		<MediaGalleryContext.Provider value={value}>
			{children}
			<MediaViewer
				items={items}
				index={activeIndex}
				onIndexChange={(next) => {
					if (next === null) {
						setOpenId(null);
						return;
					}
					const target = snapshot[next];
					if (target) setOpenId(target.id);
				}}
			/>
		</MediaGalleryContext.Provider>
	);
}

export function useMediaGalleryItem(id: string, item: MediaViewerItem | null, elementRef?: RefObject<HTMLElement | null>): (() => void) | null {
	const gallery = useContext(MediaGalleryContext);
	const itemRef = useRef(item);
	itemRef.current = item;
	const enabled = Boolean(item);
	const kind = item?.kind;
	const src = item?.src;
	const name = item?.name;
	const details = item?.details;
	const artifactBusy = item?.artifactBusy;
	const openOriginalUrl = item?.openOriginalUrl;

	useLayoutEffect(() => {
		if (!gallery || !enabled) return;
		return () => gallery.unregister(id);
	}, [gallery, id, enabled]);

	useLayoutEffect(() => {
		if (!gallery || !enabled || !itemRef.current) return;
		gallery.register(id, itemRef.current, elementRef);
	}, [gallery, id, enabled, kind, src, name, details, artifactBusy, openOriginalUrl, elementRef]);

	const openInGallery = useCallback(() => {
		if (!gallery || !itemRef.current) return;
		gallery.register(id, itemRef.current, elementRef);
		gallery.open(id);
	}, [gallery, id, elementRef]);

	return gallery && enabled ? openInGallery : null;
}
