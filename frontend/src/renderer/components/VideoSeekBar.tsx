import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import { cn } from "../lib/utils";
import { releaseVideo, trackPercent, type BufferedRange } from "../lib/video-playback";

/** The drawn track's inset from either end: half the range input's thumb, so the drawn spot is where the pointer grabs. */
const TRACK_INSET = 6;
const POINTER_IDLE_MS = 120;
/** The frame preview's box: 144 px wide for a landscape file, 96 px tall for a portrait one. */
const PREVIEW_MAX_WIDTH = 144;
const PREVIEW_MAX_HEIGHT = 96;
/** Half the time label's width before the preview's size is known. */
const LABEL_HALF_WIDTH = 24;

type Preview = {
	video: HTMLVideoElement;
	/** The moment the pointer is over; drawn as soon as the element can seek there. */
	want: number | null;
	failed: boolean;
};

/**
 * A video's seek bar: a native range input for keyboard, pointer and screen
 * reader behavior, laid invisibly over a drawn track. Show the time at
 * once, preview a settled hover, and seek when a drag settles or ends.
 * Chromium can block even a buffered seek behind an earlier range request.
 */
export function VideoSeekBar({ buffered, className, crossOrigin, disabled, duration, formatTime, label, markers, onSeek, src, trackRef, value, valueText }: {
	buffered: readonly BufferedRange[];
	className?: string;
	crossOrigin?: "anonymous" | "use-credentials";
	disabled?: boolean;
	duration: number;
	formatTime: (seconds: number) => string;
	label: string;
	/** Drawn over the track, above the input, such as comment badges placed by `left` percentages. */
	markers?: ReactNode;
	onSeek: (to: number) => void;
	src: string;
	/**
	 * The drawn track, whose --slider-value sets the fill and thumb. A caller may
	 * move them more often than it renders by writing that variable directly.
	 */
	trackRef?: Ref<HTMLDivElement>;
	value: number;
	valueText: string;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const bubbleRef = useRef<HTMLDivElement>(null);
	const timeRef = useRef<HTMLSpanElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const preview = useRef<Preview | null>(null);
	const previewHalfWidth = useRef(LABEL_HALF_WIDTH);
	// The track's place on screen, read once per hover rather than per move.
	const geometry = useRef<{ left: number; width: number } | null>(null);
	const dragging = useRef(false);
	const previewTimer = useRef<number | undefined>(undefined);
	const [dragValue, setDragValue] = useState<number | null>(null);
	const pending = useRef<{ time: number; timer: number } | null>(null);
	const finishSeek = (commit: boolean) => {
		const next = pending.current;
		if (!next) return;
		window.clearTimeout(next.timer);
		pending.current = null;
		setDragValue(null);
		if (commit) onSeek(next.time);
	};
	const change = (time: number) => {
		if (!dragging.current) return onSeek(time);
		setDragValue(time);
		window.clearTimeout(pending.current?.timer);
		pending.current = { time, timer: window.setTimeout(() => finishSeek(true), POINTER_IDLE_MS) };
	};
	// Where the pointer last was over the bar, to place the bubble again once the preview knows its size.
	const lastX = useRef<number | null>(null);
	// Lets a drag's window listeners go if the bar unmounts before the pointer is released.
	const stopDrag = useRef<(() => void) | null>(null);
	const durationRef = useRef(duration);
	durationRef.current = duration;
	const formatRef = useRef(formatTime);
	formatRef.current = formatTime;
	const usable = !disabled && duration > 0;

	// A new file (or unmounting) lets the preview copy go, decoder and all.
	useEffect(() => () => {
		stopDrag.current?.();
		window.clearTimeout(previewTimer.current);
		lastX.current = null;
		geometry.current = null;
		rootRef.current?.removeAttribute("data-hovering");
		const state = preview.current;
		preview.current = null;
		previewHalfWidth.current = LABEL_HALF_WIDTH;
		rootRef.current?.removeAttribute("data-preview-ready");
		if (state) releaseVideo(state.video);
	}, [src, crossOrigin]);

	const ensurePreview = (): Preview => {
		if (preview.current) return preview.current;
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		// Only what each hovered moment needs: it never plays, so it buffers nothing ahead.
		video.preload = "metadata";
		if (crossOrigin) video.crossOrigin = crossOrigin;
		const state: Preview = { video, want: null, failed: false };
		const seekToWanted = () => {
			if (state.want !== null && !video.seeking && Math.abs(video.currentTime - state.want) > 0.04) video.currentTime = state.want;
		};
		video.addEventListener("loadedmetadata", () => {
			if (preview.current !== state) return;
			const canvas = canvasRef.current;
			if (canvas && video.videoWidth > 0 && video.videoHeight > 0) {
				const ratio = video.videoWidth / video.videoHeight;
				const width = ratio >= PREVIEW_MAX_WIDTH / PREVIEW_MAX_HEIGHT ? PREVIEW_MAX_WIDTH : Math.round(PREVIEW_MAX_HEIGHT * ratio);
				const height = Math.round(width / ratio);
				const scale = window.devicePixelRatio || 1;
				canvas.width = Math.round(width * scale);
				canvas.height = Math.round(height * scale);
				canvas.style.width = `${width}px`;
				canvas.style.height = `${height}px`;
				previewHalfWidth.current = Math.max(width / 2, LABEL_HALF_WIDTH);
			}
			// Still hovering: the bubble was sized for the label alone, so it is placed again (which also seeks to the hovered moment).
			if (lastX.current !== null && state.want !== null) showAt(lastX.current, true);
			else seekToWanted();
		});
		video.addEventListener("seeked", () => {
			if (preview.current !== state || state.want === null) return;
			if (Math.abs(video.currentTime - state.want) > 0.04) {
				seekToWanted();
				return;
			}
			const canvas = canvasRef.current;
			const context = canvas?.getContext("2d");
			if (canvas && context && typeof context.drawImage === "function" && video.videoWidth > 0) {
				context.drawImage(video, 0, 0, canvas.width, canvas.height);
				rootRef.current?.setAttribute("data-preview-ready", "");
			}
		});
		video.addEventListener("error", () => {
			if (preview.current !== state) return;
			state.failed = true;
			rootRef.current?.removeAttribute("data-preview-ready");
		});
		video.src = src;
		preview.current = state;
		return state;
	};

	const measure = () => {
		const root = rootRef.current;
		if (!root) return null;
		const rect = root.getBoundingClientRect();
		geometry.current = { left: rect.left + TRACK_INSET, width: Math.max(rect.width - TRACK_INSET * 2, 0) };
		return geometry.current;
	};

	const showAt = (clientX: number, ready = false) => {
		const root = rootRef.current;
		const bubble = bubbleRef.current;
		const total = durationRef.current;
		const track = geometry.current ?? measure();
		if (!root || !bubble || !track || !(total > 0) || track.width <= 0) return;
		lastX.current = clientX;
		const fraction = Math.min(Math.max((clientX - track.left) / track.width, 0), 1);
		const time = fraction * total;
		root.setAttribute("data-hovering", "");
		root.style.setProperty("--seek-hover", `${fraction * 100}%`);
		if (timeRef.current) timeRef.current.textContent = formatRef.current(time);
		// Centered over the pointer, kept inside the bar so a narrow inspector doesn't clip it.
		const half = previewHalfWidth.current;
		const full = track.width + TRACK_INSET * 2;
		const center = Math.min(Math.max(fraction * track.width + TRACK_INSET, half), Math.max(full - half, half));
		bubble.style.transform = `translateX(${center - half}px)`;
		bubble.style.width = `${half * 2}px`;
		window.clearTimeout(previewTimer.current);
		if (!ready) {
			if (preview.current) preview.current.want = null;
			root.removeAttribute("data-preview-ready");
			if (!dragging.current) previewTimer.current = window.setTimeout(() => showAt(clientX, true), POINTER_IDLE_MS);
			return;
		}
		const state = ensurePreview();
		if (state.failed) return;
		state.want = time;
		if (state.video.readyState >= 1 && !state.video.seeking) state.video.currentTime = time;
	};

	const hide = () => {
		window.clearTimeout(previewTimer.current);
		geometry.current = null;
		lastX.current = null;
		rootRef.current?.removeAttribute("data-hovering");
		if (preview.current) preview.current.want = null;
	};

	// A drag can leave the bar: follow the pointer on the window until it is released.
	const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (!usable || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
		stopDrag.current?.();
		measure();
		dragging.current = true;
		rootRef.current?.setAttribute("data-scrubbing", "");
		showAt(event.clientX);
		const move = (moveEvent: PointerEvent) => {
			if (dragging.current) showAt(moveEvent.clientX);
		};
		const detach = (commit = false) => {
			finishSeek(commit);
			stopDrag.current = null;
			dragging.current = false;
			rootRef.current?.removeAttribute("data-scrubbing");
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", end);
			window.removeEventListener("pointercancel", end);
		};
		const end = (endEvent: PointerEvent) => {
			detach(endEvent.type === "pointerup");
			const root = rootRef.current;
			const rect = root?.getBoundingClientRect();
			if (!rect || endEvent.clientX < rect.left || endEvent.clientX > rect.right || endEvent.clientY < rect.top || endEvent.clientY > rect.bottom) hide();
		};
		stopDrag.current = detach;
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", end);
		window.addEventListener("pointercancel", end);
	};

	return (
		<div
			className={cn(
				"group/seek relative flex h-6 items-center rounded-sm hover:[--slider-thumb:1] data-[scrubbing]:[--slider-thumb:1] has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring has-focus-visible:[--slider-thumb:1]",
				!usable && "opacity-50",
				className,
			)}
			data-video-seek=""
			onPointerDown={startDrag}
			onPointerEnter={() => {
				if (usable) measure();
			}}
			onPointerLeave={() => {
				if (!dragging.current) hide();
			}}
			onPointerMove={(event) => {
				if (usable && !dragging.current && !(event.target as HTMLElement).closest("button")) showAt(event.clientX);
			}}
			ref={rootRef}
			style={{ "--seek-hover": "0%" } as CSSProperties}
		>
			<div
				className="pointer-events-none absolute inset-x-1.5 h-1 rounded-full bg-interactive-active transition-[height] duration-(--duration-fast) group-hover/seek:h-2 group-data-[scrubbing]/seek:h-2 group-data-[focus-visible-within]/seek:h-2 motion-reduce:transition-none"
				ref={trackRef}
				style={{ "--slider-value": trackPercent(value, duration) } as CSSProperties}
			>
				{usable ? buffered.map(([start, end]) => (
					<div className="absolute inset-y-0 rounded-full bg-passive/40" data-video-buffered="" key={start} style={{ left: trackPercent(start, duration), width: trackPercent(end - start, duration) }} />
				)) : null}
				{/* Up to the pointer: lighter than what has played, so both read at once. */}
				<div className="absolute inset-y-0 left-0 w-(--seek-hover) rounded-full bg-foreground/25 opacity-0 group-data-[hovering]/seek:opacity-100" />
				<div className="absolute inset-y-0 left-0 w-(--slider-value) group-data-[scrubbing]/seek:w-(--seek-hover) rounded-full bg-foreground" />
				<div className="absolute top-1/2 left-(--seek-hover) h-4 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-0 group-data-[hovering]/seek:opacity-100" />
				<div className="absolute top-1/2 left-(--slider-value) group-data-[scrubbing]/seek:left-(--seek-hover) size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-[var(--slider-thumb,0)] shadow-sm transition-opacity duration-(--duration-fast) motion-reduce:transition-none" />
			</div>
			<input
				aria-label={label}
				aria-valuetext={dragValue === null ? valueText : formatTime(dragValue)}
				className="absolute inset-0 m-0 w-full appearance-none bg-transparent opacity-0 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none"
				disabled={!usable}
				max={usable ? duration : 0}
				min={0}
				onChange={(event) => change(Number(event.currentTarget.value))}
				onKeyDown={() => stopDrag.current?.()}
				step="any"
				type="range"
				value={usable ? Math.min(dragValue ?? value, duration) : 0}
			/>
			{markers ? <div className="pointer-events-none absolute inset-x-1.5 inset-y-0">{markers}</div> : null}
			<div
				aria-hidden="true"
				className="pointer-events-none absolute bottom-full left-0 z-10 mb-2 flex flex-col items-center gap-1 opacity-0 transition-opacity duration-(--duration-fast) group-data-[hovering]/seek:opacity-100 motion-reduce:transition-none"
				ref={bubbleRef}
			>
				<canvas className="hidden rounded-sm border border-border bg-black shadow-md group-data-[preview-ready]/seek:block" ref={canvasRef} />
				<span className="rounded-sm bg-popover px-1.5 py-0.5 text-caption font-medium text-popover-foreground tabular-nums shadow-md" ref={timeRef} />
			</div>
		</div>
	);
}
