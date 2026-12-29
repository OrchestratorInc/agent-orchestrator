import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, LoaderCircle, Maximize2, Minimize2, Pause, Play, Repeat, Volume2, VolumeX } from "@/components/app-icons";
import { useMainViewVisible } from "../lib/main-view-visibility";
import { cn } from "../lib/utils";
import { bufferedRanges, FRAME_STEP_SECONDS, releaseDetachedVideo, repaintPausedFrame, sameRanges, seekTarget, seekVideo, trackPercent, type BufferedRange } from "../lib/video-playback";
import { Button } from "./ui/button";
import { OptionMenu, OptionMenuContent, OptionMenuItem, OptionMenuTrigger } from "./ui/option-menu";
import { Skeleton } from "./ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { VideoSeekBar } from "./VideoSeekBar";

export const PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;
export const SKIP_SECONDS = 5;
export const VOLUME_STEP = 0.05;
/** Videos start at half volume, so one with loud audio does not blast when it autoplays. */
export const DEFAULT_VOLUME = 0.5;
/**
 * How long playback may wait for data before the spinner shows. Resuming after
 * a pause, or a seek, often waits a moment while the decoder catches up from
 * the last keyframe; showing the spinner for that read as constant buffering.
 * The same 200 ms a busy button waits before showing it is working (DESIGN.md).
 */
export const WAITING_SPINNER_DELAY_MS = 200;
/** Controls a narrow player leaves out; see the controls row. */
export const COMPACT_HIDDEN = "@max-[26rem]:hidden";

/** `m:ss`, or `h:mm:ss` once the time passes an hour. Unknown times read 0:00. */
export function formatMediaTime(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const total = Math.floor(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = String(total % 60).padStart(2, "0");
	return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}` : `${minutes}:${secs}`;
}

/**
 * The player keys both players share, beyond play, mute and full screen:
 * ←/→ skip 5 s, `,`/`.` step one frame back or on (pausing first), Home and
 * End go to either end, and 0–9 jump to that tenth of the video. Returns
 * whether the key was one of them.
 */
export function handleSeekKey(key: string, video: HTMLVideoElement, duration: number, seek: (to: number) => void): boolean {
	const at = seekTarget(video);
	if (key === "arrowleft") seek(at - SKIP_SECONDS);
	else if (key === "arrowright") seek(at + SKIP_SECONDS);
	else if (key === "," || key === ".") {
		if (!video.paused) video.pause();
		seek(at + (key === "," ? -FRAME_STEP_SECONDS : FRAME_STEP_SECONDS));
	} else if (key === "home") seek(0);
	else if (key === "end" && duration > 0) seek(duration);
	else if (/^[0-9]$/.test(key) && duration > 0) seek((Number(key) / 10) * duration);
	else return false;
	return true;
}

/**
 * Drawn over the middle of the frame: a play mark while the video is paused,
 * and a spinner while it loads or playback waits for data.
 * A click goes through to the video, which plays or pauses. The play mark is
 * decorative; the spinner is announced with `loadingLabel`.
 */
export function VideoStageStatus({ loadingLabel, paused, waiting, initial = false }: { loadingLabel: string; paused: boolean; waiting: boolean; initial?: boolean }) {
	// The spinner shows only once a wait outlasts WAITING_SPINNER_DELAY_MS.
	const [waitShown, setWaitShown] = useState(false);
	useEffect(() => {
		if (!waiting || initial) return;
		const timer = window.setTimeout(() => setWaitShown(true), WAITING_SPINNER_DELAY_MS);
		return () => {
			window.clearTimeout(timer);
			setWaitShown(false);
		};
	}, [waiting, initial]);
	const busy = initial || (waiting && waitShown);
	if (!busy && !paused) return null;
	return (
		<div className="pointer-events-none absolute inset-0 flex items-center justify-center">
			<div
				aria-hidden={busy ? undefined : true}
				aria-label={busy ? loadingLabel : undefined}
				className="flex size-control-lg items-center justify-center rounded-(--radius-control) text-foreground [background-color:color-mix(in_oklch,var(--solid-secondary,var(--secondary))_75%,transparent)]"
				data-video-status={busy ? "waiting" : "paused"}
				role={busy ? "status" : undefined}
			>
				{busy ? <LoaderCircle aria-hidden="true" className="size-icon-lg animate-spin motion-reduce:animate-none" /> : <Play className="size-icon-lg" />}
			</div>
		</div>
	);
}

/** Plays a video with the app's own controls instead of Chromium's. */
export function VideoPlayer({ active = true, autoPlay = true, src, label, crossOrigin, onError, className, videoClassName, aspectRatio, controlsClassName, poster, placeholder = false, preload = "metadata" }: {
	/**
	 * False while the player is mounted in a hidden pane, such as an inactive file
	 * tab. It then does not autoplay, and pauses if it was playing.
	 */
	active?: boolean;
	/** Whether the video starts playing automatically when first shown. Defaults to true. */
	autoPlay?: boolean;
	src: string;
	/** Accessible name of the video itself, usually its path. */
	label: string;
	crossOrigin?: "anonymous" | "use-credentials";
	onError?: () => void;
	className?: string;
	videoClassName?: string;
	/** The frame's aspect ratio (CSS `aspect-ratio`, such as "1280 / 800"), which holds its shape before the file loads. */
	aspectRatio?: string;
	/**
	 * The video's first frame as an image, drawn over the frame until playback
	 * starts or the person seeks. A <video> that has just mounted, or that a
	 * hidden view kept, is black until Chromium decodes a frame for it; an image
	 * paints at once.
	 */
	poster?: string;
	/** Shows the loading shimmer over the frame until its first frame or poster is in. */
	placeholder?: boolean;
	/** Extra classes for the seek bar and buttons under the video, such as an inset when the video runs edge to edge. */
	controlsClassName?: string;
	/**
	 * "auto" for a file on this machine or the daemon, which loads fast and then
	 * plays and seeks without waiting; chat threads keep "metadata" for large or
	 * remote videos so only the one played loads (small local ones load whole).
	 */
	preload?: "auto" | "metadata";
}) {
	const { t } = useTranslation();
	const rootRef = useRef<HTMLDivElement>(null);
	const videoRef = useRef<HTMLVideoElement>(null);
	const seekTrackRef = useRef<HTMLDivElement>(null);
	const [playing, setPlaying] = useState(false);
	const [started, setStarted] = useState(false);
	// The first frame has loaded, and the poster has given way to the video.
	const [frameReady, setFrameReady] = useState(false);
	const [posterDone, setPosterDone] = useState(false);
	const [waiting, setWaiting] = useState(false);
	const [time, setTime] = useState(0);
	const [duration, setDuration] = useState(0);
	const [buffered, setBuffered] = useState<readonly BufferedRange[]>([]);
	const [muted, setMuted] = useState(false);
	const [volume, setVolume] = useState(DEFAULT_VOLUME);
	const [loop, setLoop] = useState(false);
	const [speed, setSpeed] = useState(1);
	const [fullscreen, setFullscreen] = useState(false);
	// Whether the video may start on its own, when first shown or when a new file
	// version replaces it. The person pausing it, or letting it finish, turns this
	// off, so an agent rewriting a recording does not restart one they stopped.
	const [autoplay, setAutoplay] = useState(autoPlay);
	// A new file version gets a fresh element (see the video's key) that starts
	// from the beginning; loop, speed, volume, and autoplay carry over to it.
	const [shownSrc, setShownSrc] = useState(src);
	if (shownSrc !== src) {
		setShownSrc(src);
		setPlaying(false);
		setStarted(false);
		setFrameReady(false);
		setPosterDone(false);
		setWaiting(false);
		setTime(0);
		setDuration(0);
		setBuffered([]);
	}
	const seekable = Number.isFinite(duration) && duration > 0;
	// Whether an event comes from the element showing the current file version.
	// Compared by its source, not videoRef: a hidden <Activity> detaches refs, and
	// the pause that hiding makes must still reach the controls.
	const srcRef = useRef(src);
	srcRef.current = src;
	const isCurrent = (element: HTMLVideoElement) => element.getAttribute("src") === srcRef.current;
	// Menus and tooltips portal to <body>, which a fullscreen element hides.
	const portal = fullscreen ? rootRef.current : undefined;

	// Loading resets the element's rate to its default, so set both.
	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		video.defaultPlaybackRate = speed;
		video.playbackRate = speed;
	}, [speed, src]);

	// Hidden panes, the main view behind global Settings or the maximized
	// Browser, and a whole session kept in a hidden <Activity> while another is
	// shown all stay mounted, so only a visible player may play. Hiding pauses it
	// (the cleanup below, which a hidden <Activity> runs too); showing gives a
	// video that has never played its autoplay, and repaints a paused one's
	// frame. One the person paused stays paused.
	const mainViewVisible = useMainViewVisible();
	const visible = active && mainViewVisible;
	const wasVisible = useRef(visible);
	// A pause the player made because it was hidden, not the person's.
	const hidePause = useRef(false);
	// Read through a ref so this effect runs only when visibility or the file changes.
	const autoplayRef = useRef(autoplay);
	autoplayRef.current = autoplay;
	useEffect(() => {
		const shown = visible && !wasVisible.current;
		wasVisible.current = visible;
		const video = videoRef.current;
		if (!video || !visible) return;
		if (shown && autoplayRef.current && video.paused && (video.played?.length ?? 0) === 0) void Promise.resolve(video.play()).catch(() => {});
		else repaintPausedFrame(video);
		return () => {
			if (video.paused) return;
			// A replaced file version's element is already gone; its pause is not this player's.
			if (videoRef.current === video || videoRef.current === null) hidePause.current = true;
			video.pause();
		};
	}, [visible, src]);

	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		video.volume = volume;
		video.muted = muted;
	}, [muted, volume, src]);

	// Each file version's element stops downloading once it leaves the page.
	useEffect(() => {
		const video = videoRef.current;
		return () => {
			if (video) releaseDetachedVideo(video);
		};
	}, [src]);

	// timeupdate fires a few times a second, which is enough for the time label
	// but makes the scrubber step. While playing, follow the frame clock and move
	// only the seek track's fill, straight in the DOM: setting state every frame
	// would re-render every control 60 times a second.
	useEffect(() => {
		if (!playing) return;
		let frame = 0;
		const tick = () => {
			const video = videoRef.current;
			const track = seekTrackRef.current;
			// A seek queued behind one still decoding keeps the fill where it's going.
			if (video && track && Number.isFinite(video.duration)) track.style.setProperty("--slider-value", trackPercent(seekTarget(video), video.duration));
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [playing]);

	useEffect(() => {
		const sync = () => setFullscreen(document.fullscreenElement !== null && document.fullscreenElement === rootRef.current);
		document.addEventListener("fullscreenchange", sync);
		return () => document.removeEventListener("fullscreenchange", sync);
	}, []);

	const togglePlay = useCallback(() => {
		const video = videoRef.current;
		if (!video) return;
		// play() rejects when a pause or new source interrupts it; that is not an error.
		if (video.paused || video.ended) void Promise.resolve(video.play()).catch(() => {});
		else video.pause();
	}, []);

	const seek = useCallback((to: number) => {
		const video = videoRef.current;
		if (!video || !Number.isFinite(video.duration)) return;
		const next = Math.min(Math.max(to, 0), video.duration);
		// The person moved the playhead: show that frame, not the first.
		setPosterDone(true);
		seekVideo(video, next);
		setTime(next);
		seekTrackRef.current?.style.setProperty("--slider-value", trackPercent(next, video.duration));
	}, []);

	const syncBuffered = (video: HTMLVideoElement) => {
		const next = bufferedRanges(video);
		setBuffered((known) => (sameRanges(known, next) ? known : next));
	};

	const setLevel = useCallback((level: number) => {
		const video = videoRef.current;
		if (!video) return;
		video.volume = Math.min(Math.max(level, 0), 1);
		video.muted = video.volume === 0;
	}, []);

	const toggleMute = useCallback(() => {
		const video = videoRef.current;
		if (!video) return;
		if (video.muted || video.volume === 0) {
			if (video.volume === 0) video.volume = DEFAULT_VOLUME;
			video.muted = false;
		} else {
			video.muted = true;
		}
	}, []);

	const fullscreenAvailable = typeof document !== "undefined" && document.fullscreenEnabled === true;
	const toggleFullscreen = useCallback(() => {
		if (!document.fullscreenEnabled) return;
		if (document.fullscreenElement) void Promise.resolve(document.exitFullscreen()).catch(() => {});
		else void Promise.resolve(rootRef.current?.requestFullscreen()).catch(() => {});
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement;
		// Keys typed in the speed menu bubble here through its portal, which sits
		// inside the player while it is fullscreen; leave them to the menu.
		if (!rootRef.current?.contains(target) || target.closest('[role="menu"]')) return;
		const onButton = target.closest("button") !== null;
		const onVolume = target.dataset.videoVolume !== undefined;
		const key = event.key.toLowerCase();
		const video = videoRef.current;
		if ((key === " " && !onButton) || key === "k") togglePlay();
		else if (key === "m") toggleMute();
		else if (key === "f") toggleFullscreen();
		else if (onVolume || !video || !handleSeekKey(key, video, duration, seek)) return;
		event.preventDefault();
	};

	const level = muted ? 0 : volume;
	const timeText = t("files.video.time", { current: formatMediaTime(time), duration: formatMediaTime(duration) });
	return (
		<div
			ref={rootRef}
			data-video-player=""
			onKeyDown={onKeyDown}
			className={cn("@container flex size-full min-h-0 min-w-0 flex-col [&:fullscreen]:bg-background [&:fullscreen]:p-3", className)}
		>
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<video
					ref={videoRef}
					aria-label={label}
					autoPlay={visible && autoplay}
					className={cn("min-h-0 w-full flex-1 rounded-md object-contain outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", aspectRatio && "aspect-(--video-aspect-ratio)", videoClassName)}
					crossOrigin={crossOrigin}
					data-pointer-control=""
					key={src}
					loop={loop}
					onClick={(event) => {
						// Later clicks of a double-click are ignored, so it toggles playback once
						// rather than stopping and restarting it. Fullscreen has its own button
						// and the F key: a click cannot wait for a double-click without either
						// lagging or still interrupting a slow one.
						if (event.detail > 1) return;
						togglePlay();
					}}
					onDurationChange={(event) => setDuration(event.currentTarget.duration)}
					onEnded={(event) => {
						if (!isCurrent(event.currentTarget)) return;
						setPlaying(false);
						setAutoplay(false);
					}}
					onError={() => {
						setWaiting(false);
						onError?.();
					}}
					onLoadedData={() => setFrameReady(true)}
					onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
					onPause={(event) => {
						// The element a new file version replaced can still report its pause.
						if (!isCurrent(event.currentTarget)) return;
						setPlaying(false);
						setWaiting(false);
						// Only a pause while the player is visible is the person's: hiding it
						// pauses it for them, and its next version should still play when shown.
						if (hidePause.current) hidePause.current = false;
						else if (wasVisible.current) setAutoplay(false);
					}}
					onPlay={(event) => {
						if (!isCurrent(event.currentTarget)) return;
						hidePause.current = false;
						setPlaying(true);
						setStarted(true);
						setAutoplay(true);
					}}
					onPlaying={() => {
						setWaiting(false);
						// Only once frames are moving: until then the poster covers a black frame.
						setPosterDone(true);
					}}
					onProgress={(event) => syncBuffered(event.currentTarget)}
					onSeeked={() => setWaiting(false)}
					onSeeking={(event) => {
						if (event.currentTarget.paused && event.currentTarget.seeking) setWaiting(true);
					}}
					onTimeUpdate={(event) => {
						setTime(seekTarget(event.currentTarget));
						syncBuffered(event.currentTarget);
					}}
					onVolumeChange={(event) => {
						setMuted(event.currentTarget.muted);
						setVolume(event.currentTarget.volume);
					}}
					onWaiting={(event) => {
						if (!event.currentTarget.paused) setWaiting(true);
					}}
					playsInline
					// A hidden pane only needs the length; it loads the rest once shown.
					preload={visible ? preload : "metadata"}
					src={src}
					style={{ "--video-aspect-ratio": aspectRatio } as CSSProperties}
					tabIndex={0}
				/>
				{poster && !posterDone ? (
					<img alt="" aria-hidden="true" className="pointer-events-none absolute inset-0 size-full object-contain" data-video-poster="" decoding="sync" draggable={false} src={poster} />
				) : placeholder && !frameReady ? (
					<Skeleton aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-none motion-reduce:animate-none" data-media-loading="" />
				) : null}
				{/* A video about to autoplay shows no mark before it starts. */}
				<VideoStageStatus loadingLabel={t("common.loading")} paused={!playing && (started || !(visible && autoplay))} waiting={waiting} />
			</div>
			<TooltipProvider>
				<div className={cn("flex shrink-0 flex-col pt-1.5", controlsClassName)}>
					<VideoSeekBar
						buffered={buffered}
						crossOrigin={crossOrigin}
						disabled={!seekable}
						duration={seekable ? duration : 0}
						formatTime={formatMediaTime}
						label={t("files.video.seek")}
						onSeek={seek}
						src={src}
						trackRef={seekTrackRef}
						value={seekable ? Math.min(time, duration) : 0}
						valueText={timeText}
					/>
					{/* Narrow previews, such as a 300 px inspector, drop the volume
					    slider (mute still covers it); the row wraps rather than clip if it
					    is narrower still. ←/→ skip 5 s and , . step a frame; there are no
					    skip buttons. */}
					<div className="flex min-w-0 flex-wrap items-center gap-1 @max-[22rem]:gap-0">
						<ControlButton label={playing ? t("files.video.pause") : t("files.video.play")} onClick={togglePlay} portal={portal} shortcut="K">
							{playing ? <Pause className="size-icon-lg" /> : <Play className="size-icon-lg" />}
						</ControlButton>
						<ControlButton label={level === 0 ? t("files.video.unmute") : t("files.video.mute")} onClick={toggleMute} portal={portal} shortcut="M">
							{level === 0 ? <VolumeX className="size-icon-lg" /> : <Volume2 className="size-icon-lg" />}
						</ControlButton>
						<MediaSlider
							className={cn("w-20 shrink-0", COMPACT_HIDDEN)}
							label={t("files.video.volume")}
							max={1}
							onChange={setLevel}
							step={VOLUME_STEP}
							value={level}
							valueText={`${Math.round(level * 100)}%`}
							volume
						/>
						<span className="mr-auto min-w-0 truncate px-2 text-label text-muted-foreground tabular-nums @max-[22rem]:px-1 @max-[22rem]:text-caption">{timeText}</span>
						<OptionMenu>
							<OptionMenuTrigger
								aria-label={t("files.video.speed")}
								className="h-control-form min-w-control-form shrink-0 gap-1 rounded-md px-2 font-medium text-muted-foreground tabular-nums hover:text-foreground data-[state=open]:text-foreground @max-[20rem]:[&_[data-option-caret]]:hidden"
								variant="ghost"
							>
								{t("files.video.speedValue", { speed })}
							</OptionMenuTrigger>
							<OptionMenuContent align="end" className="min-w-0 w-28" container={portal} side="top">
								{PLAYBACK_SPEEDS.map((choice) => (
									<OptionMenuItem active={choice === speed} key={choice} onSelect={() => setSpeed(choice)} radio>
										<span className="flex-1 tabular-nums">{t("files.video.speedValue", { speed: choice })}</span>
										<Check aria-hidden="true" className={cn("size-icon-xs shrink-0", choice !== speed && "invisible")} />
									</OptionMenuItem>
								))}
							</OptionMenuContent>
						</OptionMenu>
						<ControlButton label={t("files.video.loop")} onClick={() => setLoop((on) => !on)} portal={portal} pressed={loop}>
							<Repeat className="size-icon-lg" />
						</ControlButton>
						{fullscreenAvailable ? (
							<ControlButton label={fullscreen ? t("files.video.exitFullscreen") : t("files.video.fullscreen")} onClick={toggleFullscreen} portal={portal} shortcut="F">
								{fullscreen ? <Minimize2 className="size-icon-lg" /> : <Maximize2 className="size-icon-lg" />}
							</ControlButton>
						) : null}
					</div>
				</div>
			</TooltipProvider>
		</div>
	);
}

/** An icon button of the player's controls row, with its label as a tooltip. Shared with the artifact comments player. */
export function ControlButton({ children, className, disabled, label, onClick, portal, pressed, shortcut }: {
	children: ReactNode;
	className?: string;
	disabled?: boolean;
	label: string;
	onClick: () => void;
	portal: HTMLElement | null | undefined;
	pressed?: boolean;
	shortcut?: "K" | "M" | "F";
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button aria-keyshortcuts={shortcut} aria-label={label} aria-pressed={pressed} className={className} disabled={disabled} onClick={onClick} size="icon" variant="ghost">
					{children}
				</Button>
			</TooltipTrigger>
			<TooltipContent container={portal} keys={shortcut ? [shortcut] : undefined} side="top">{label}</TooltipContent>
		</Tooltip>
	);
}

/**
 * A native range input, kept for its keyboard, pointer, and screen reader
 * behavior, laid invisibly over a drawn track. The track is inset by half the
 * input's thumb so the drawn position matches where the pointer grabs. Hover
 * and keyboard focus show the thumb through --slider-thumb rather than a
 * group-has variant, which would restyle the whole app on DOM changes.
 */
export function MediaSlider({ className, disabled, label, max, onChange, step, value, valueText, volume }: {
	className?: string;
	disabled?: boolean;
	label: string;
	max: number;
	onChange: (value: number) => void;
	step: number | "any";
	value: number;
	valueText: string;
	/** Arrow keys adjust this slider natively instead of skipping through the video. */
	volume?: boolean;
}) {
	return (
		<div
			className={cn(
				"relative flex h-6 items-center rounded-sm hover:[--slider-thumb:1] has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring has-focus-visible:[--slider-thumb:1]",
				disabled && "opacity-50",
				className,
			)}
		>
			<div
				className="pointer-events-none absolute inset-x-1.5 h-1 rounded-full bg-interactive-active"
				style={{ "--slider-value": trackPercent(value, max) } as CSSProperties}
			>
				<div className="absolute inset-y-0 left-0 w-(--slider-value) rounded-full bg-foreground" />
				<div
					className="absolute top-1/2 left-(--slider-value) size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground opacity-[var(--slider-thumb,0)] transition-opacity duration-(--duration-fast) motion-reduce:transition-none"
				/>
			</div>
			<input
				aria-label={label}
				aria-valuetext={valueText}
				className="absolute inset-0 m-0 w-full appearance-none bg-transparent opacity-0 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none"
				data-video-volume={volume ? "" : undefined}
				disabled={disabled}
				max={max}
				min={0}
				onChange={(event) => onChange(Number(event.currentTarget.value))}
				step={step}
				type="range"
				value={value}
			/>
		</div>
	);
}
