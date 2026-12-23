import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import { Check, Maximize2, Minimize2, Pause, Play, Repeat, Volume2, VolumeX } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { useMainViewVisible } from "../../lib/main-view-visibility";
import { MediaContextMenu } from "../MediaContextMenu";
import { OptionMenu, OptionMenuContent, OptionMenuItem, OptionMenuTrigger } from "../ui/option-menu";
import { TooltipProvider } from "../ui/tooltip";
import { COMPACT_HIDDEN, ControlButton, DEFAULT_VOLUME, handleSeekKey, MediaSlider, PLAYBACK_SPEEDS, VideoStageStatus, VOLUME_STEP } from "../VideoPlayer";
import { VideoSeekBar } from "../VideoSeekBar";
import { cn } from "../../lib/utils";
import {
	artifactCommentAnchorKey,
	artifactCommentAnchorKind,
	artifactCommentContainedBox,
	artifactCommentRegionFromDrag,
	formatArtifactCommentTime,
	groupArtifactCommentThreads,
	imageCommentAnchor,
	isPointRegion,
	videoCommentAnchor,
	type ArtifactCommentAnchor,
	type ArtifactCommentBox,
	type ArtifactCommentGroup,
	type ArtifactCommentPoint,
	type ArtifactCommentRegion,
	type ArtifactCommentThread,
	type CommentsSelectionRect,
} from "../../../shared/artifact-comments";
import type { SharedMediaSource } from "../SharedArtifactFrame";
import { mediaPlayerState, mediaTime, rememberMediaPlayerState, rememberMediaTime } from "../../lib/media-playback";
import { bufferedRanges, dropQueuedSeek, releaseDetachedVideo, repaintPausedFrame, sameRanges, seekTarget, seekVideo, trackPercent, type BufferedRange } from "../../lib/video-playback";
import { artifactCommentAnchorText } from "./anchor-label";
import { Pressable } from "../ui/pressable";

const percent = (value: number) => `${value * 100}%`;
const regionStyle = (region: ArtifactCommentRegion) => ({ left: percent(region.x), top: percent(region.y), width: percent(region.w), height: percent(region.h) });
const pinStyle = (region: ArtifactCommentRegion) => (isPointRegion(region) ? { left: percent(region.x), top: percent(region.y) } : regionStyle(region));

const PIN = "pointer-events-auto absolute flex h-5 min-w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-background bg-logo-accent px-1 hover:bg-logo-accent-bright text-caption leading-none font-semibold text-logo-accent-foreground tabular-nums shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";
// An unsent note's marks, in the chat annotation's look: the primary badge, cornered toward its place.
const NOTE_PIN = "pointer-events-auto absolute flex h-5 min-w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full rounded-bl-none border-2 border-background bg-primary px-1 hover:bg-primary/90 text-caption leading-none font-medium text-primary-foreground tabular-nums shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";

/** The marks' colors: a published thread's (the logo accent) or an unsent note's (as a chat annotation). */
const TONES = {
	thread: { pin: PIN, selected: "ring-2 ring-logo-accent ring-offset-1", border: "border-logo-accent", fill: "bg-logo-accent/15" },
	// Light pins; the open one is blue.
	note: { pin: NOTE_PIN, selected: "bg-logo-accent text-logo-accent-foreground hover:bg-logo-accent-bright", border: "border-primary", fill: "bg-primary/15" },
} as const;
export type ArtifactCommentsMediaTone = keyof typeof TONES;

/** How long a media URL is used for seeking before a fresh one is fetched (its view token lasts 10 minutes). */
const URL_FRESH_FOR = 8 * 60_000;

/** Comments closer than this share one point on the seek bar (a fraction of its length). */
const SAME_POINT = 0.012;

/** A point on the seek bar: the open groups at (about) one moment. */
type TimelinePoint = { time: number; groups: ArtifactCommentGroup[]; count: number };

/** Open video groups as points on the seek bar, those at about the same moment merged. */
export function artifactCommentTimelinePoints(groups: readonly ArtifactCommentGroup[], duration: number): TimelinePoint[] {
	const points: TimelinePoint[] = [];
	const sorted = [...groups].sort((a, b) => (a.anchor.time ?? 0) - (b.anchor.time ?? 0));
	for (const group of sorted) {
		const time = group.anchor.time ?? 0;
		const last = points[points.length - 1];
		if (last && duration > 0 && (time - last.time) / duration < SAME_POINT) {
			last.groups.push(group);
			last.count += group.openCount;
		} else {
			points.push({ time, groups: [group], count: group.openCount });
		}
	}
	return points;
}

/**
 * A published image or video in the app's comment workspace. The app draws
 * the file itself, so an overlay on the drawn picture picks: a click is a
 * point, a drag a rectangle, as fractions of the picture. Open groups show as
 * numbered pins or outlined rectangles; a click opens the group. On an image
 * a click is a point and a drag a box. A video is one player, like a text
 * page's markers: its seek bar has a numbered badge per comment moment (the
 * count of comments there), and a click on one opens its popover beside it,
 * seeks to its frame and outlines its boxes there; nothing else is drawn on
 * the frame. On the frame a drag draws a box (pausing there) and a click
 * plays or pauses.
 */
const NO_THREADS: readonly ArtifactCommentThread[] = [];
const ignore = () => undefined;

/**
 * The artifact viewer's video player: the same player as the comment
 * workspace's (without comments), so opening comments keeps the player and
 * the moment it was at.
 */
export function ArtifactVideoPlayer({ active = true, crossOrigin, onError, onStale, positionKey, src, title }: {
	/** False while the viewer is mounted but hidden: the video then doesn't start, and pauses if playing. */
	active?: boolean;
	crossOrigin?: "anonymous" | "use-credentials";
	onError?: () => void;
	onStale?: () => boolean | void;
	positionKey?: string;
	src: string;
	title: string;
}) {
	return (
		<ArtifactCommentsMedia
			active={active}
			autoPlay
			crossOrigin={crossOrigin}
			kind="video"
			onError={onError}
			onSelect={ignore}
			onStale={onStale}
			onSelection={ignore}
			picked={null}
			positionKey={positionKey}
			selected={null}
			src={src}
			threads={NO_THREADS}
			title={title}
		/>
	);
}

export function ArtifactCommentsMedia({ active = true, autoPlay = false, crossOrigin, focused = null, kind, onError, onPick, onSelect, onSelection, onShown, onStale, picked, positionKey, selected, selectedKeys, source, src, threads, title, tone: toneName = "thread", pinText }: {
	kind: "image" | "video";
	/** A video: the anchor key of the thread open in the popover; the frame outlines only its box. */
	focused?: string | null;
	src: string;
	title: string;
	threads: readonly ArtifactCommentThread[];
	/** The anchor a new comment is being written on. */
	picked: ArtifactCommentAnchor | null;
	/** The open popover's group key. */
	selected: string | null;
	/** A video: every group key at the selected seek-bar badge (several moments can share one). */
	selectedKeys?: readonly string[] | null;
	/** Absent: a plain player (a click on the frame plays or pauses). */
	onPick?: (anchor: ArtifactCommentAnchor) => void;
	/** A pin or badge was clicked: its group, and for a badge every group at it. */
	onSelect: (key: string, keys?: string[]) => void;
	/** The selected pin, rectangle or dot's top and bottom inside this view, for the popover; null when none. */
	onSelection: (rect: CommentsSelectionRect | null) => void;
	onShown?: () => void;
	/** Where src came from, to fetch a fresh one before its view token ends. */
	source?: SharedMediaSource;
	crossOrigin?: "anonymous" | "use-credentials";
	/** The file failed to load (after a fresh view token, when it has a source). */
	onError?: () => void;
	/** Asks for a fresh link after a failed right-click action; without it, a source's own refresh does. */
	onStale?: () => boolean | void;
	/** A video: where it was is kept under this key, and it opens there. */
	positionKey?: string;
	/**
	 * A video: false while the view is mounted but hidden (a closed inspector,
	 * an inactive tab). It pauses then, as the app's VideoPlayer does.
	 */
	active?: boolean;
	/**
	 * A video: start on its own, at half volume, the first time it's shown,
	 * like the app's VideoPlayer. Pausing it turns this off.
	 */
	autoPlay?: boolean;
	/** The marks' colors: a published thread's by default, or an unsent note's. */
	tone?: ArtifactCommentsMediaTone;
	/** What a place's pin reads, by its anchor key, in place of its count: a note's number in its file's card. */
	pinText?: (anchorKey: string) => string | undefined;
}) {
	const { t } = useTranslation();
	const tone = TONES[toneName];
	const rootRef = useRef<HTMLDivElement>(null);
	const imageRef = useRef<HTMLImageElement>(null);
	const videoRef = useRef<HTMLVideoElement>(null);
	const overlayRef = useRef<HTMLDivElement>(null);
	const [box, setBox] = useState<ArtifactCommentBox | null>(null);
	const [drag, setDrag] = useState<{ from: ArtifactCommentPoint; to: ArtifactCommentPoint } | null>(null);
	// How the person left this file's player before (the inspector is rebuilt when
	// another session is shown): it comes back at the same moment, sound and speed.
	const [restored] = useState(() => (positionKey ? mediaPlayerState(positionKey) : undefined));
	const [time, setTime] = useState(() => (positionKey ? mediaTime(positionKey) : 0));
	const [duration, setDuration] = useState(0);
	const [buffered, setBuffered] = useState<readonly BufferedRange[]>([]);
	const [playing, setPlaying] = useState(false);
	const [started, setStarted] = useState(false);
	// Until the first frame shows (for one about to autoplay, until it plays), and
	// whenever playback waits for data: the mark in the middle is a spinner then.
	const [loading, setLoading] = useState(kind === "video");
	const [muted, setMuted] = useState(restored?.muted ?? false);
	const [fullscreen, setFullscreen] = useState(false);
	const seekTrackRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const onChange = () => setFullscreen(document.fullscreenElement !== null && document.fullscreenElement === rootRef.current);
		document.addEventListener("fullscreenchange", onChange);
		return () => document.removeEventListener("fullscreenchange", onChange);
	}, []);

	// Only a visible video plays: hidden panes, the main view behind Settings or
	// the maximized Browser, and a whole session kept in a hidden <Activity>
	// stay mounted. Hiding pauses it (the cleanup below, which a hidden
	// <Activity> runs too); showing gives a video that has never played its
	// autoplay, and repaints a paused one's frame. One the person paused stays paused.
	const mainViewVisible = useMainViewVisible();
	const shownNow = active && mainViewVisible;
	// A file the person paused before stays paused when the player is rebuilt.
	const [mayAutoplay, setMayAutoplay] = useState(autoPlay && (restored?.autoplay ?? true));
	const mayAutoplayRef = useRef(mayAutoplay);
	mayAutoplayRef.current = mayAutoplay;
	const wasShown = useRef(shownNow);
	// A pause the player made because it was hidden, not the person's.
	const hidePause = useRef(false);
	useEffect(() => {
		const shown = shownNow && !wasShown.current;
		wasShown.current = shownNow;
		const video = videoRef.current;
		if (kind !== "video" || !video || !shownNow) return;
		if (shown && mayAutoplayRef.current && video.paused && (video.played?.length ?? 0) === 0) void Promise.resolve(video.play()).catch(() => {});
		else repaintPausedFrame(video);
		return () => {
			if (video.paused) return;
			hidePause.current = true;
			video.pause();
		};
	}, [kind, shownNow]);
	// The element stops downloading once it leaves the page (not while a hidden <Activity> keeps it).
	useEffect(() => {
		const video = videoRef.current;
		if (kind !== "video" || !video) return;
		return () => releaseDetachedVideo(video);
	}, [kind]);
	// The app's VideoPlayer controls: half volume to start (loud audio doesn't
	// blast when it autoplays), loop and playback speed.
	const [volume, setVolume] = useState(restored?.volume ?? DEFAULT_VOLUME);
	const [loop, setLoop] = useState(restored?.loop ?? false);
	const [speed, setSpeed] = useState(restored?.speed ?? 1);
	useEffect(() => {
		const video = videoRef.current;
		if (kind !== "video" || !video) return;
		video.volume = volume;
		video.muted = muted;
	}, [kind, volume, muted, src]);
	// Loading resets the element's rate to its default, so set both.
	useEffect(() => {
		const video = videoRef.current;
		if (kind !== "video" || !video) return;
		video.defaultPlaybackRate = speed;
		video.playbackRate = speed;
	}, [kind, speed, src]);
	// Kept for the next time this file's player is built. Only a player that
	// autoplays keeps whether it may: the comment workspace never starts on its own.
	// Saved only under the file it was built for: a workspace reused for another
	// file still holds the first one's settings, which aren't the new file's.
	const builtFor = useRef(positionKey);
	useEffect(() => {
		if (kind !== "video" || !positionKey || positionKey !== builtFor.current) return;
		rememberMediaPlayerState(positionKey, { speed, loop, volume, muted, ...(autoPlay ? { autoplay: mayAutoplay } : {}) });
	}, [kind, positionKey, speed, loop, volume, muted, autoPlay, mayAutoplay]);
	// timeupdate fires a few times a second: enough for the time label, but the
	// fill would step. While playing, move only the fill, straight in the DOM,
	// every frame.
	useEffect(() => {
		if (kind !== "video" || !playing) return;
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
	}, [kind, playing]);

	useLayoutEffect(() => {
		const element = kind === "image" ? imageRef.current : videoRef.current;
		if (!element) return;
		const measure = () => {
			const natural = element instanceof HTMLImageElement
				? { width: element.naturalWidth, height: element.naturalHeight }
				: { width: element.videoWidth, height: element.videoHeight };
			if (!(natural.width > 0 && natural.height > 0)) return setBox(null);
			setBox(artifactCommentContainedBox(natural, { width: element.clientWidth, height: element.clientHeight }));
		};
		measure();
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
		observer?.observe(element);
		const event = kind === "image" ? "load" : "loadedmetadata";
		element.addEventListener(event, measure);
		return () => {
			observer?.disconnect();
			element.removeEventListener(event, measure);
		};
	}, [kind, src]);

	const groups = useMemo(
		() => groupArtifactCommentThreads(threads).open.filter((group) => artifactCommentAnchorKind(group.anchor) === kind),
		[threads, kind],
	);

	const selectedTime = useMemo(() => {
		if (kind !== "video" || selected === null) return null;
		if (picked && artifactCommentAnchorKey(picked) === selected) return picked.time ?? null;
		return groups.find((group) => group.path === selected)?.anchor.time ?? null;
	}, [kind, selected, picked, groups]);
	// Seeking asks the file host for more bytes, with the URL's view token, so
	// a URL near the token's end is fetched again first; a seek made before
	// the video can take it (or across a new URL) waits for its metadata.
	const sourceRef = useRef(source);
	sourceRef.current = source;
	const pendingSeek = useRef<number | null>(null);
	const lastTime = useRef(0);
	const positionKeyRef = useRef(positionKey);
	positionKeyRef.current = positionKey;
	const noteTime = (at: number) => {
		lastTime.current = at;
		setTime(at);
		if (positionKeyRef.current) rememberMediaTime(positionKeyRef.current, at);
	};
	const seek = (at: number) => {
		const video = videoRef.current;
		if (!video) return;
		// The label and fill go there at once; the frame follows when it has decoded.
		setTime(at);
		if (Number.isFinite(video.duration)) seekTrackRef.current?.style.setProperty("--slider-value", trackPercent(at, video.duration));
		const current = sourceRef.current;
		if (current && Date.now() - current.fetchedAt > URL_FRESH_FOR) {
			pendingSeek.current = at;
			current.refresh();
			// The same URL back (no reload): seek anyway once the fetch has had its moment.
			window.setTimeout(() => {
				const still = videoRef.current;
				if (still && pendingSeek.current === at && still.readyState >= 1) {
					pendingSeek.current = null;
					// This jump is the latest: a scrub queued before it must not replay after it.
					dropQueuedSeek(still);
					still.currentTime = at;
				}
			}, 3000);
			return;
		}
		if (video.readyState < 1) {
			pendingSeek.current = at;
			return;
		}
		// A scrub sends a seek per pointer move; only the latest waits behind the one decoding.
		if (Math.abs(seekTarget(video) - at) > 0.01) seekVideo(video, at);
	};
	const seekRef = useRef(seek);
	seekRef.current = seek;
	useEffect(() => {
		if (selectedTime === null) return;
		videoRef.current?.pause();
		seekRef.current(selectedTime);
	}, [selectedTime]);
	// A new URL reloads the video from 00:00: it comes back where it was (or at the selected moment).
	const firstSrc = useRef(src);
	const selectedTimeRef = useRef(selectedTime);
	selectedTimeRef.current = selectedTime;
	const retriedFor = useRef<string | null>(null);
	useEffect(() => {
		if (src === firstSrc.current) return;
		firstSrc.current = src;
		pendingSeek.current ??= selectedTimeRef.current ?? lastTime.current;
	}, [src]);

	// Where the selected pin, rectangle or dot is, for the popover beside it.
	// Measured when something that moves it changes (the box, the length, the
	// comments and the selection), and reported only when it changes. Not on
	// every render: playback re-renders a few times a second, and reading layout
	// each time made the whole app's layout run with it.
	const onSelectionRef = useRef(onSelection);
	onSelectionRef.current = onSelection;
	const lastSelection = useRef<string | undefined>(undefined);
	// Comment mode draws the draft box, which is the selection while it's open.
	const picking = onPick !== undefined;
	useLayoutEffect(() => {
		const root = rootRef.current;
		const target = root?.querySelector<HTMLElement>("[data-selection-target]");
		let next: CommentsSelectionRect | null = null;
		if (root && target) {
			const origin = root.getBoundingClientRect();
			const rect = target.getBoundingClientRect();
			next = { top: Math.round(rect.top - origin.top), bottom: Math.round(rect.bottom - origin.top) };
		}
		const key = JSON.stringify(next);
		if (key === lastSelection.current) return;
		lastSelection.current = key;
		onSelectionRef.current(next);
	}, [box, drag, duration, focused, fullscreen, groups, kind, picked, picking, selected, selectedKeys, threads]);

	const pointAt = (event: ReactPointerEvent<HTMLDivElement>): ArtifactCommentPoint => {
		const rect = overlayRef.current!.getBoundingClientRect();
		const clamp = (value: number) => Math.min(1, Math.max(0, value));
		return {
			x: rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width) : 0,
			y: rect.height > 0 ? clamp((event.clientY - rect.top) / rect.height) : 0,
		};
	};
	const pickAt = (region: ArtifactCommentRegion) => onPick?.(kind === "image" ? imageCommentAnchor(region) : videoCommentAnchor(videoRef.current?.currentTime ?? 0, region));

	// An image shows every group's pin or box; a video only the selected
	// moment's boxes, on its frame (its badges are on the seek bar).
	const highlighted = new Set(selectedKeys && selectedKeys.length > 0 ? selectedKeys : selected !== null ? [selected] : []);
	// A video with a thread open in the popover outlines only that thread's box (resolved ones too; none for the whole frame).
	const focusedAnchor = kind === "video" && focused !== null ? threads.find((thread) => artifactCommentAnchorKey(thread.anchor) === focused)?.anchor ?? null : null;
	const visible = kind === "video" && focused !== null
		? (focusedAnchor?.region ? [{ path: focused, anchor: focusedAnchor } as ArtifactCommentGroup] : [])
		: groups.filter((group) => group.anchor.region && (kind === "image" || highlighted.has(group.path)));
	const pickedHere = picked && artifactCommentAnchorKind(picked) === kind ? picked : null;
	const draftRegion = !onPick ? undefined : drag ? artifactCommentRegionFromDrag(drag.from, drag.to) : pickedHere?.region;
	const togglePlay = () => {
		const video = videoRef.current;
		if (!video) return;
		if (video.paused) void video.play()?.catch(() => undefined);
		else video.pause();
	};
	const markerLabel = (group: ArtifactCommentGroup) => t("artifactComments.markerLabel", { label: artifactCommentAnchorText(t, group.anchor) ?? "", n: group.openCount });

	const overlay = box ? (
		<div
			className={cn("absolute touch-none", onPick && "cursor-crosshair")}
			data-pointer-control={!onPick && kind === "video" ? "" : undefined}
			data-testid="artifact-comments-media-overlay"
			onPointerCancel={() => setDrag(null)}
			onPointerDown={(event) => {
				if (event.button !== 0) return;
				event.preventDefault();
				event.currentTarget.setPointerCapture?.(event.pointerId);
				const point = pointAt(event);
				setDrag({ from: point, to: point });
			}}
			onPointerMove={(event) => {
				if (!drag || !onPick) return;
				const to = pointAt(event);
				// A video pauses once the press becomes a box.
				if (kind === "video" && !isPointRegion(artifactCommentRegionFromDrag(drag.from, to))) videoRef.current?.pause();
				setDrag({ from: drag.from, to });
			}}
			onPointerUp={(event) => {
				if (!drag) return;
				const region = artifactCommentRegionFromDrag(drag.from, pointAt(event));
				setDrag(null);
				// On a video a click plays or pauses; only a box comments.
				if (kind === "video" && (isPointRegion(region) || !onPick)) togglePlay();
				else if (!onPick) return;
				else pickAt(region);
			}}
			ref={overlayRef}
			style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
		>
			{visible.map((group) => {
				const region = group.anchor.region!;
				if (kind === "video") {
					// The selected moment's box (or point), outlined; the popover sits by its badge.
					return (
						<span
							aria-hidden="true"
							className={cn(
								"pointer-events-none absolute border-2", tone.border, tone.fill,
								isPointRegion(region) ? "size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full" : "rounded-sm",
							)}
							data-testid="artifact-comments-frame-highlight"
							key={group.path}
							style={pinStyle(region)}
						/>
					);
				}
				const isSelected = group.path === selected && !pickedHere;
				const numbered = pinText?.(group.path);
				const count = numbered ?? (group.openCount > 99 ? "99+" : String(group.openCount));
				const stop = (event: ReactPointerEvent) => event.stopPropagation();
				const pin = (
					<Pressable
						// A note's pin shows its number, as a chat annotation's badge does, and is named so.
						aria-label={numbered === undefined ? markerLabel(group) : t("chat.annotation.badge", { number: numbered })}
						className={cn("text-center", tone.pin, !isPointRegion(region) && "top-0 left-full", isSelected && tone.selected)}
						data-artifact-note-pin={numbered === undefined ? undefined : ""}
						data-selection-target={isSelected && isPointRegion(region) ? "" : undefined}
						key={group.path}
						onClick={() => onSelect(group.path)}
						onPointerDown={stop}
						onPointerUp={stop}
						style={isPointRegion(region) ? pinStyle(region) : undefined}
						type="button"
					>
						{count}
					</Pressable>
				);
				if (isPointRegion(region)) return pin;
				return (
					<span
						className={cn("pointer-events-none absolute rounded-sm border-[1.5px]", tone.border, isSelected && cn("border-2", tone.fill))}
						data-selection-target={isSelected ? "" : undefined}
						key={group.path}
						style={regionStyle(region)}
					>
						<span className="pointer-events-auto">{pin}</span>
					</span>
				);
			})}
			{draftRegion ? (
				<span
					aria-hidden="true"
					className={cn(
						"pointer-events-none absolute border-2 border-dashed", tone.border, tone.fill,
						isPointRegion(draftRegion) ? "size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full" : "rounded-sm",
					)}
					data-selection-target={drag ? undefined : ""}
					data-testid="artifact-comments-media-draft"
					style={pinStyle(draftRegion)}
				/>
			) : null}
		</div>
	) : null;

	// Menus portal to <body>, which a fullscreen element hides; a shared link's file is not offered for saving.
	const withMediaMenu = (node: ReactElement) => (
		<MediaContextMenu canSave={!source} cors={crossOrigin !== undefined} disabled={fullscreen} kind={kind} label={title} onStale={onStale ?? source?.refresh} src={src}>{node}</MediaContextMenu>
	);

	if (kind === "image") {
		return withMediaMenu(
			<div className="relative h-full w-full bg-background" ref={rootRef}>
				<img
					alt={title}
					className="absolute inset-0 h-full w-full object-contain select-none"
					crossOrigin={crossOrigin}
					draggable={false}
					onError={() => onError?.()}
					onLoad={() => onShown?.()}
					ref={imageRef}
					referrerPolicy="no-referrer"
					src={src}
				/>
				{overlay}
			</div>
		);
	}

	const level = muted ? 0 : volume;
	// Menus and tooltips portal to <body>, which a fullscreen element hides.
	const portal = fullscreen ? rootRef.current : undefined;
	const setLevel = (next: number) => {
		const video = videoRef.current;
		if (!video) return;
		video.volume = Math.min(Math.max(next, 0), 1);
		video.muted = video.volume === 0;
	};
	const toggleMute = () => {
		const video = videoRef.current;
		if (!video) return;
		if (video.muted || video.volume === 0) {
			if (video.volume === 0) video.volume = DEFAULT_VOLUME;
			video.muted = false;
		} else video.muted = true;
	};
	const toggleFullscreen = () => {
		if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => undefined);
		else void rootRef.current?.requestFullscreen?.()?.catch(() => undefined);
	};
	// The app's VideoPlayer keys: space or K plays and pauses, ←/→ skip 5 s, , and . step a frame, Home/End and 0–9 jump, M mutes, F goes full screen.
	const seekWithin = (to: number) => {
		const video = videoRef.current;
		const end = duration > 0 ? duration : video?.duration;
		seek(Math.max(0, end !== undefined && Number.isFinite(end) ? Math.min(end, to) : to));
	};
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
		const target = event.target as HTMLElement;
		// Keys typed in the speed menu bubble here through its portal while full screen; leave them to the menu.
		if (!rootRef.current?.contains(target) || target.closest('[role="menu"]')) return;
		const onButton = target.closest("button") !== null;
		const onVolume = target.dataset.videoVolume !== undefined;
		const key = event.key.toLowerCase();
		const video = videoRef.current;
		if ((key === " " && !onButton) || key === "k") togglePlay();
		else if (key === "m") toggleMute();
		else if (key === "f") toggleFullscreen();
		else if (onVolume || !video || !handleSeekKey(key, video, duration, seekWithin)) return;
		event.preventDefault();
	};
	const syncBuffered = (video: HTMLVideoElement) => {
		const next = bufferedRanges(video);
		setBuffered((known) => (sameRanges(known, next) ? known : next));
	};
	const showWhenReady = (video: HTMLVideoElement) => {
		// Autoplay waits for more than the first frame: until it starts, the video is still loading.
		if (!(video.autoplay && video.paused)) setLoading(false);
	};
	const timeline = duration > 0
		? artifactCommentTimelinePoints(groups, duration).map((point) => {
			const isSelected = !pickedHere && point.groups.some((group) => highlighted.has(group.path));
			const first = point.groups[0]!;
			// Markers show their notes' lowest number, which a press opens first, with a + when more share the moment.
			const numbers = pinText ? point.groups.flatMap((group) => pinText(group.path) ?? [])
				.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10)) : [];
			return (
				<Pressable
					aria-label={numbers.length > 0
						? t("chat.annotation.badge", { number: numbers.join(", ") })
						: t("artifactComments.timelinePoint", { time: formatArtifactCommentTime(point.time), n: point.count })}
					className={cn("text-center", tone.pin, "top-1/2", isSelected && tone.selected)}
					// A note pin, so a second press closes its thread instead of reopening it.
					data-artifact-note-pin={numbers.length > 0 ? "" : undefined}
					data-selected={isSelected ? "" : undefined}
					data-selection-target={isSelected ? "" : undefined}
					data-testid="artifact-comments-timeline-point"
					key={first.path}
					onClick={() => onSelect(first.path, point.groups.map((group) => group.path))}
					style={{ left: percent(Math.min(1, point.time / duration)) }}
					title={formatArtifactCommentTime(point.time)}
					type="button"
				>
					{/* Like a text page's marker: how many comments are at this moment. */}
					{numbers.length > 0 ? `${numbers[0]!.replace(/\+$/, "")}${numbers.length > 1 || numbers[0]!.endsWith("+") ? "+" : ""}` : point.count > 99 ? "99+" : point.count}
				</Pressable>
			);
		})
		: null;
	return withMediaMenu(
		<div
			className="@container flex h-full w-full flex-col bg-background"
			data-video-player=""
			onKeyDown={onKeyDown}
			ref={rootRef}
		>
			{/* Inset from the edges; the line above the controls below runs the full width. */}
			<div
				className="relative mx-3 mt-3 mb-2 min-h-0 flex-1"
				data-testid="artifact-comments-video-stage"
			>
				<video
					aria-label={title}
					autoPlay={mayAutoplay && shownNow}
					crossOrigin={crossOrigin}
					className="absolute inset-0 h-full w-full object-contain"
					onCanPlay={(event) => showWhenReady(event.currentTarget)}
					onCanPlayThrough={() => setLoading(false)}
					onDurationChange={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
					onError={() => {
						setLoading(false);
						// Its view token ran out (or the host refused it): once per URL, a fresh one, back at the same moment.
						const current = sourceRef.current;
						if (!current || retriedFor.current === src) {
							onError?.();
							return;
						}
						retriedFor.current = src;
						pendingSeek.current ??= selectedTimeRef.current ?? lastTime.current;
						current.refresh();
					}}
					onLoadStart={(event) => {
						// A reload aborts the seek a queued one waited behind; it would replay over the restored moment.
						dropQueuedSeek(event.currentTarget);
						setLoading(true);
						setBuffered([]);
					}}
					onLoadedData={(event) => showWhenReady(event.currentTarget)}
					onLoadedMetadata={(event) => {
						const video = event.currentTarget;
						setDuration(Number.isFinite(video.duration) ? video.duration : 0);
						// A video opens where this file's player last was (the viewer's, or the comment workspace's), read as it loads: the other one may have played on meanwhile.
						if (pendingSeek.current === null && lastTime.current === 0 && positionKeyRef.current) pendingSeek.current = mediaTime(positionKeyRef.current) || null;
						if (pendingSeek.current !== null) {
							video.currentTime = pendingSeek.current;
							pendingSeek.current = null;
						}
						onShown?.();
					}}
					onPause={(event) => {
						setPlaying(false);
						if (event.currentTarget.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) setLoading(false);
						// Paused by the person (not by the view hiding, nor at the end): it stays paused, even across a new file version.
						if (hidePause.current) hidePause.current = false;
						else if (shownNow && !event.currentTarget.ended) setMayAutoplay(false);
					}}
					onEnded={() => setMayAutoplay(false)}
					onPlay={() => {
						hidePause.current = false;
						setPlaying(true);
						setStarted(true);
						// Played again after a pause: it may start on its own again. The comment workspace never does.
						if (autoPlay) setMayAutoplay(true);
					}}
					onPlaying={() => setLoading(false)}
					onProgress={(event) => syncBuffered(event.currentTarget)}
					onSeeked={(event) => noteTime(seekTarget(event.currentTarget))}
					onStalled={(event) => {
						// A stalled download with frames still in hand keeps showing them.
						if (event.currentTarget.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) setLoading(true);
					}}
					onTimeUpdate={(event) => {
						noteTime(seekTarget(event.currentTarget));
						syncBuffered(event.currentTarget);
					}}
					onWaiting={(event) => {
						// A paused video being scrubbed keeps its play mark.
						if (!event.currentTarget.paused) setLoading(true);
					}}
					loop={loop}
					onVolumeChange={(event) => {
						setMuted(event.currentTarget.muted);
						setVolume(event.currentTarget.volume);
					}}
					playsInline
					// Only a player that starts on its own loads the whole file ahead; the comment workspace reads what it shows.
					preload={autoPlay && shownNow ? "auto" : "metadata"}
					ref={videoRef}
					src={src}
				/>
				{/* A spinner while it loads (a video about to autoplay included); otherwise a play mark when paused, except in comment mode, where the frame stays clear to draw on. */}
				<VideoStageStatus loadingLabel={t("common.loading")} paused={!onPick && !playing && (started || !(mayAutoplay && shownNow))} waiting={loading} />
				{overlay}
			</div>
			<TooltipProvider>
				{/* The seek bar, with a badge at each commented moment, over the
				    app's VideoPlayer controls row. Narrow views (a 300 px inspector)
				    drop the volume slider; mute still covers it. */}
				<div className="flex shrink-0 flex-col gap-1 border-t border-border px-3 py-2 text-caption text-muted-foreground" data-testid="artifact-comments-timeline">
					<VideoSeekBar
						buffered={buffered}
						crossOrigin={crossOrigin}
						duration={duration}
						formatTime={formatArtifactCommentTime}
						label={t("artifactComments.seek")}
						markers={timeline}
						onSeek={seekWithin}
						src={src}
						trackRef={seekTrackRef}
						value={Math.min(time, duration)}
						valueText={formatArtifactCommentTime(time)}
					/>
					<div className="flex min-w-0 flex-wrap items-center gap-1">
						<ControlButton label={playing ? t("artifactComments.pause") : t("artifactComments.play")} onClick={togglePlay} portal={portal}>
							{playing ? <Pause /> : <Play />}
						</ControlButton>
						<ControlButton label={level === 0 ? t("artifactComments.unmute") : t("artifactComments.mute")} onClick={toggleMute} portal={portal}>
							{level === 0 ? <VolumeX /> : <Volume2 />}
						</ControlButton>
						<MediaSlider
							className={cn("w-16 shrink-0", COMPACT_HIDDEN)}
							label={t("files.video.volume")}
							max={1}
							onChange={setLevel}
							step={VOLUME_STEP}
							value={level}
							valueText={`${Math.round(level * 100)}%`}
							volume
						/>
						<span className="ml-auto min-w-0 truncate pr-1 tabular-nums">{formatArtifactCommentTime(time)} / {formatArtifactCommentTime(duration)}</span>
						<OptionMenu>
							<OptionMenuTrigger
								aria-label={t("files.video.speed")}
								className="h-7 shrink-0 gap-1 rounded-md px-2 text-caption text-muted-foreground tabular-nums hover:text-foreground data-[state=open]:text-foreground"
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
							<Repeat />
						</ControlButton>
						<ControlButton label={fullscreen ? t("artifactComments.exitFullscreen") : t("artifactComments.fullscreen")} onClick={toggleFullscreen} portal={portal}>
							{fullscreen ? <Minimize2 /> : <Maximize2 />}
						</ControlButton>
					</div>
				</div>
			</TooltipProvider>
		</div>
	);
}
