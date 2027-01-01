import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight, ChevronLeft, ChevronRight, Maximize2, Pause, Play, RotateCcw, X } from "@/components/app-icons";
import { deckPage } from "../lib/slide-deck";
import { slideNotes } from "../lib/slide-notes";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

const TICK_MS = 250;
const STEPS: Record<string, "next" | "previous" | "first" | "last"> = {
	ArrowRight: "next", ArrowDown: "next", PageDown: "next", " ": "next", Enter: "next",
	ArrowLeft: "previous", ArrowUp: "previous", PageUp: "previous", Backspace: "previous",
	Home: "first", End: "last",
};
/** The largest 16:9 box in a size container. */
// oxlint-disable-next-line shadcn/no-arbitrary-values -- sized from its container on both axes, which no class does
const SLIDE_BOX = "relative aspect-video w-[min(100cqw,calc(100cqh*16/9))] overflow-hidden";
type Deck = { index: number; onStep: (to: number) => void; page: string; revision: string; slides: readonly string[]; title: string };

function toggleFullscreen(page: Document): void {
	if (page.fullscreenElement) void page.exitFullscreen().catch(() => undefined);
	else void page.documentElement.requestFullscreen().catch(() => undefined);
}

function clock(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const two = (value: number) => String(value).padStart(2, "0");
	const hours = Math.floor(seconds / 3600);
	return `${hours ? `${hours}:` : ""}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

/**
 * Presenting with notes. The app shows the speaker's view full screen, or,
 * with a `second` window, the slides, and that window the speaker's view; the
 * two can change places. Closing either ends it.
 */
export function SlidePresenter({ index, onClose, onPick, page, revision, second, slides, title }: Omit<Deck, "onStep"> & {
	onClose: () => void;
	onPick: (index: number) => void;
	second: Window | null;
}) {
	const { t } = useTranslation();
	const [swapped, setSwapped] = useState(false);
	const contentRef = useRef<HTMLDivElement>(null);
	// Kept from here: a window the person has closed no longer gives its document.
	const [secondPage] = useState(() => second?.document ?? null);
	const count = slides.length;
	const onStep = useCallback((to: number) => onPick(Math.max(0, Math.min(to, count - 1))), [count, onPick]);
	const timer = useTimer();

	useEffect(() => {
		if (!second) {
			const onFullscreen = () => {
				if (!document.fullscreenElement) onClose();
			};
			document.addEventListener("fullscreenchange", onFullscreen);
			return () => document.removeEventListener("fullscreenchange", onFullscreen);
		}
		const watch = window.setInterval(() => {
			if (second.closed) onClose();
		}, TICK_MS);
		return () => {
			window.clearInterval(watch);
			second.close();
			if (document.fullscreenElement === document.documentElement) toggleFullscreen(document);
		};
	}, [onClose, second]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing) return;
			const from = event.target as Element | null;
			if ((event.key === " " || event.key === "Enter") && from?.closest?.("button")) return;
			const step = STEPS[event.key];
			const inSecond = from !== null && from.ownerDocument === secondPage;
			if (step) onStep(step === "next" ? index + 1 : step === "previous" ? index - 1 : step === "first" ? 0 : count - 1);
			else if (event.key === "Escape" && inSecond) onClose();
			else if (/^f$/i.test(event.key) && from?.ownerDocument && second) toggleFullscreen(from.ownerDocument);
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		const pages = secondPage ? [document, secondPage] : [document];
		for (const each of pages) each.addEventListener("keydown", onKeyDown, true);
		return () => {
			for (const each of pages) each.removeEventListener("keydown", onKeyDown, true);
		};
	}, [count, index, onClose, onStep, second, secondPage]);

	const deck: Deck = { index, onStep, page, revision, slides, title };
	const speaker = <SpeakerView {...deck} onClose={onClose} onSwap={second ? () => setSwapped(!swapped) : undefined} timer={timer} />;
	const audience = <AudienceView {...deck} onClose={onClose} />;
	return (
		<>
			<Dialog onOpenChange={(open) => { if (!open) onClose(); }} open>
				<DialogContent
					// oxlint-disable-next-line shadcn/no-restyle -- the presentation fills the screen, with its look in styles.css
					className="slide-show"
					onInteractOutside={(event) => event.preventDefault()}
					onOpenAutoFocus={(event) => {
						event.preventDefault();
						contentRef.current?.focus();
						// Leaving full screen ends it; refused full screen, it fills the window instead.
						if (!second) void contentRef.current?.requestFullscreen?.().catch(() => undefined);
					}}
					overlay={false}
					ref={contentRef}
					showCloseButton={false}
					surface="bare"
				>
					<DialogTitle className="sr-only">{title}</DialogTitle>
					<DialogDescription className="sr-only">{t("artifacts.slides.show.position", { number: index + 1, count })}</DialogDescription>
					{second && !swapped ? audience : speaker}
				</DialogContent>
			</Dialog>
			{secondPage ? createPortal(<div className="slide-show fixed inset-0">{swapped ? audience : speaker}</div>, secondPage.body) : null}
		</>
	);
}

type Timer = { elapsed: number; paused: boolean; reset: () => void; toggle: () => void };

function useTimer(): Timer {
	const [now, setNow] = useState(Date.now);
	// `since` is when it last started, null while paused; `before` is what it had counted by then.
	const [run, setRun] = useState<{ before: number; since: number | null }>(() => ({ before: 0, since: Date.now() }));
	useEffect(() => {
		if (run.since === null) return;
		const tick = window.setInterval(() => setNow(Date.now()), TICK_MS);
		return () => window.clearInterval(tick);
	}, [run.since]);
	const elapsed = run.before + (run.since === null ? 0 : Math.max(0, now - run.since));
	const start = () => {
		const at = Date.now();
		setNow(at);
		return at;
	};
	return {
		elapsed,
		paused: run.since === null,
		reset: () => setRun({ before: 0, since: run.since === null ? null : start() }),
		toggle: () => setRun(run.since === null ? { before: run.before, since: start() } : { before: elapsed, since: null }),
	};
}

/** A button named by its title: the app's tooltips open in the app's own window only. */
function ShowButton({ children, disabled, label, onClick }: { children: ReactNode; disabled?: boolean; label: string; onClick: (page: Document) => void }) {
	return (
		<Button aria-label={label} disabled={disabled} onClick={(event) => onClick(event.currentTarget.ownerDocument)} size="icon" title={label} type="button" variant="ghost">
			{children}
		</Button>
	);
}

function SpeakerView({ index, onClose, onStep, onSwap, page, revision, slides, timer, title }: Deck & { onClose: () => void; onSwap?: () => void; timer: Timer }) {
	const { t } = useTranslation();
	const count = slides.length;
	const slide = slides[index];
	const notes = useMemo(() => ({ __html: slide === undefined ? "" : slideNotes(slide) }), [slide]);
	const icon = "size-icon-md";
	return (
		<div className="flex h-full min-h-0 flex-col text-foreground">
			<div className="flex shrink-0 items-center gap-1 border-b border-border px-4 py-2">
				<span aria-label={t("artifacts.slides.show.time")} className="text-heading tabular-nums" role="timer">{clock(timer.elapsed)}</span>
				<ShowButton label={t(timer.paused ? "artifacts.slides.show.resume" : "artifacts.slides.show.pause")} onClick={timer.toggle}>
					{timer.paused ? <Play aria-hidden="true" className={icon} /> : <Pause aria-hidden="true" className={icon} />}
				</ShowButton>
				<ShowButton label={t("artifacts.slides.show.reset")} onClick={timer.reset}><RotateCcw aria-hidden="true" className={icon} /></ShowButton>
				<span className="flex-1" />
				<ShowButton disabled={index === 0} label={t("artifacts.slides.show.previous")} onClick={() => onStep(index - 1)}><ChevronLeft aria-hidden="true" className={icon} /></ShowButton>
				<span className="text-subtitle tabular-nums">{t("artifacts.slides.show.position", { number: index + 1, count })}</span>
				<ShowButton disabled={index === count - 1} label={t("artifacts.slides.show.next")} onClick={() => onStep(index + 1)}><ChevronRight aria-hidden="true" className={icon} /></ShowButton>
				<span className="flex-1" />
				{onSwap ? (
					<>
						<ShowButton label={t("artifacts.slides.show.swap")} onClick={onSwap}><ArrowLeftRight aria-hidden="true" className={icon} /></ShowButton>
						<ShowButton label={t("artifacts.slides.show.fullscreen")} onClick={toggleFullscreen}><Maximize2 aria-hidden="true" className={icon} /></ShowButton>
					</>
				) : null}
				<ShowButton label={t("artifacts.slides.show.end")} onClick={onClose}><X aria-hidden="true" className={icon} /></ShowButton>
			</div>
			<div className="flex min-h-0 flex-1 gap-4 p-4">
				{/* oxlint-disable-next-line shadcn/no-arbitrary-values -- the slide is sized from this box's width and height */}
				<div className="[container-type:size] min-w-0 flex-1" inert>
					<div className={cn(SLIDE_BOX, "ring-1 ring-border")}>
						<DeckFrame index={index} key={`${page} ${revision}`} page={page} title={title} />
					</div>
				</div>
				<div className="flex w-2/5 min-w-0 flex-col gap-4">
					<div className="flex shrink-0 flex-col gap-2">
						<span className="text-xs text-muted-foreground">{t(index === count - 1 ? "artifacts.slides.show.last" : "artifacts.slides.show.next")}</span>
						{/* Kept loaded on the last slide, so going back shows it at once. */}
						<div className="relative aspect-video overflow-hidden ring-1 ring-border" hidden={index === count - 1} inert>
							<DeckFrame index={Math.min(index + 1, count - 1)} key={`${page} ${revision}`} page={page} title={title} />
						</div>
					</div>
					<div className="flex min-h-0 flex-1 flex-col gap-2">
						<span className="text-xs text-muted-foreground">{t("artifacts.slides.notes.title")}</span>
						{notes.__html
							? <div className="slide-notes__text min-h-0 flex-1 overflow-y-auto text-heading-sm" dangerouslySetInnerHTML={notes} key={index} tabIndex={0} />
							: <p className="text-sm text-muted-foreground">{t("artifacts.slides.show.noNotes")}</p>}
					</div>
				</div>
			</div>
		</div>
	);
}

/** The slides alone, live, with the buttons that must be pressed in their own window over a corner. */
function AudienceView({ index, onClose, onStep, page, revision, title }: Deck & { onClose: () => void }) {
	const { t } = useTranslation();
	return (
		<div className="group relative h-full overflow-hidden">
			{/* oxlint-disable-next-line shadcn/no-arbitrary-values -- the slide is sized from this box's width and height */}
			<div className="[container-type:size] grid h-full place-items-center">
				<div className={SLIDE_BOX}>
					<DeckFrame index={index} key={`${page} ${revision}`} onStep={onStep} page={page} title={title} />
				</div>
			</div>
			<div className="editor-surface absolute right-3 bottom-3 flex items-center gap-0.5 rounded-(--radius-overlay) border p-1 opacity-0 shadow-(--shadow-popover) transition-opacity duration-fast group-hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
				<ShowButton label={t("artifacts.slides.show.fullscreen")} onClick={toggleFullscreen}><Maximize2 aria-hidden="true" className="size-icon-md" /></ShowButton>
				<ShowButton label={t("artifacts.slides.show.end")} onClick={onClose}><X aria-hidden="true" className="size-icon-md" /></ShowButton>
			</div>
		</div>
	);
}

/** The deck's page showing one slide, edge to edge. With `onStep`, arrow keys pressed in it turn the slide. */
function DeckFrame({ index, onStep, page, title }: { index: number; onStep?: (to: number) => void; page: string; title: string }) {
	const frameRef = useRef<HTMLIFrameElement>(null);
	const [first] = useState(index);
	const shown = useRef(index);
	useEffect(() => {
		if (shown.current === index) return;
		shown.current = index;
		frameRef.current?.contentWindow?.location.replace(deckPage(page, { mode: "stage", index }));
	}, [index, page]);
	useEffect(() => {
		const frame = frameRef.current;
		const host = frame?.ownerDocument.defaultView;
		if (!frame || !host || !onStep) return;
		const onMessage = ({ data, source }: MessageEvent) => {
			if (source !== frame.contentWindow || data?.jsonrpc !== "2.0" || data.method !== "ao/deckKey") return;
			if (data.params?.action === "next") onStep(index + 1);
			else if (data.params?.action === "previous") onStep(index - 1);
		};
		host.addEventListener("message", onMessage);
		return () => host.removeEventListener("message", onMessage);
	}, [index, onStep]);
	// The page keeps 16px around its slide, which are left outside here with 1px of the slide: the page behind it may be white.
	// oxlint-disable-next-line shadcn/no-arbitrary-values -- the frame is its box plus that 17px on every side
	return <iframe className="absolute -inset-4.25 h-[calc(100%+2.125rem)] w-[calc(100%+2.125rem)] max-w-none border-0" ref={frameRef} sandbox="allow-scripts allow-forms allow-same-origin" src={deckPage(page, { mode: "stage", index: first })} title={title} />;
}
