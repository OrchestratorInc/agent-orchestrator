import { useEffect, useRef, useState, type ReactNode, type CSSProperties, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Check, Maximize2, Minimize2, Pause, Play, Repeat, Volume2, VolumeX } from "@/components/app-icons";
import { cn } from "../lib/utils";
import { OptionMenu, OptionMenuContent, OptionMenuItem, OptionMenuTrigger } from "./ui/option-menu";
import { TooltipProvider } from "./ui/tooltip";
import { COMPACT_HIDDEN, ControlButton, MediaSlider, PLAYBACK_SPEEDS, STAGE_MARK_CLASS, VOLUME_STEP } from "./VideoPlayer";

/** Centres the picture; left unpositioned so the bar sits at the player's bottom edge, not the picture's. */
export function VideoFrame({ children, fit, ratio }: { children: ReactNode; fit: boolean; ratio: number }) {
	return (
		<div className={cn("flex min-h-0 min-w-0 flex-1 items-center justify-center", fit && "[container-type:size]")}>
			<div
				className={cn("flex min-h-0 flex-col", fit ? "max-h-full w-[max(min(100cqw,20rem),min(100cqw,100cqh*var(--video-ratio)))]" : "w-full")}
				style={{ "--video-ratio": ratio } as CSSProperties}
			>
				{children}
			</div>
		</div>
	);
}

/** The artifact zoom toolbar's idle time. */
const CONTROLS_IDLE_MS = 1_500;
const IN_USE = ":hover, :focus-visible, [data-scrubbing], [data-state='open']";

/** The bar shows while paused, held or in use, and for a moment after the pointer or a key moves. */
function useControlsShown(rootRef: RefObject<HTMLElement | null>, controlsRef: RefObject<HTMLElement | null>, pinned: boolean): boolean {
	const [shown, setShown] = useState(true);
	useEffect(() => {
		const root = rootRef.current;
		if (!root || pinned) return;
		let timer: number | undefined;
		const hide = () => {
			const controls = controlsRef.current;
			if (controls && (controls.matches(":hover") || controls.querySelector(IN_USE))) reveal();
			else setShown(false);
		};
		const reveal = () => {
			setShown(true);
			window.clearTimeout(timer);
			timer = window.setTimeout(hide, CONTROLS_IDLE_MS);
		};
		reveal();
		root.addEventListener("pointermove", reveal);
		root.addEventListener("pointerleave", hide);
		root.addEventListener("keydown", reveal);
		root.addEventListener("focusin", reveal);
		return () => {
			window.clearTimeout(timer);
			root.removeEventListener("pointermove", reveal);
			root.removeEventListener("pointerleave", hide);
			root.removeEventListener("keydown", reveal);
			root.removeEventListener("focusin", reveal);
		};
	}, [controlsRef, pinned, rootRef]);
	return pinned || shown;
}

/** What the person last did to playback; `id` tells two presses apart. */
export type PlaybackPress = { id: number; play: boolean };

/** Two icons in one place, fading from one to the other. */
function IconSwap({ off, on, showOn }: { off: ReactNode; on: ReactNode; showOn: boolean }) {
	const fade = "col-start-1 row-start-1 transition-opacity duration-(--duration-fast) ease-out motion-reduce:transition-none";
	return (
		<span className="grid">
			<span className={cn(fade, showOn && "opacity-0")}>{off}</span>
			<span className={cn(fade, !showOn && "opacity-0")}>{on}</span>
		</span>
	);
}

/** The player's controls as one translucent bar at its bottom edge, on the `media` button fill with no blur; its buttons' hover pills fill them 2px in, so their corner is the bar's less 2px. */
export function FloatingVideoControls({ docked = false, fullscreen, held, level, loop, onFullscreen, onLevel, onLoop, onMute, onPlay, onSpeed, playing, portal, press, rootRef, seekBar, speed, timeText }: {
	/** Flush along the player's bottom edge, full width and square, as a chat's framed video shows it. */
	docked?: boolean;
	fullscreen: boolean;
	/** Keeps the bar showing, such as while a comment is open or the video waits for data. */
	held: boolean;
	level: number;
	loop: boolean;
	onFullscreen?: () => void;
	onLevel: (level: number) => void;
	onLoop: () => void;
	onMute: () => void;
	onPlay: () => void;
	onSpeed: (speed: number) => void;
	playing: boolean;
	portal: HTMLElement | null | undefined;
	press: PlaybackPress | null;
	rootRef: RefObject<HTMLElement | null>;
	seekBar: ReactNode;
	speed: number;
	timeText: string;
}) {
	const { t } = useTranslation();
	const barRef = useRef<HTMLDivElement>(null);
	const shown = useControlsShown(rootRef, barRef, !playing || held);
	const button = { portal, size: "icon-sm", variant: "quiet" } as const;
	return (
		<TooltipProvider>
			{press ? (
				<div aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center motion-reduce:hidden" key={press.id}>
					<div className={cn(STAGE_MARK_CLASS, "size-14 rounded-full [animation:overlay-out_var(--duration-slow)_var(--ease-out)_var(--duration-moderate)_both]")}>
						{press.play ? <Play className="size-icon-display" /> : <Pause className="size-icon-display" />}
					</div>
				</div>
			) : null}
			<div
				className={cn(
					"absolute z-10 flex flex-wrap items-center gap-x-px p-0.5 text-foreground [--radius-control:calc(var(--radius-lg)_-_2px)] [background-color:color-mix(in_oklch,var(--solid-secondary,var(--secondary))_75%,transparent)]",
					docked ? "inset-x-0 bottom-0" : "inset-x-3 bottom-3 mx-auto max-w-2xl rounded-lg @max-[26rem]:inset-x-2 @max-[26rem]:bottom-2",
					"transition-opacity duration-(--duration-normal) ease-out motion-reduce:transition-none",
					!shown && "opacity-0",
				)}
				data-state={shown ? "visible" : "hidden"}
				data-video-controls=""
				ref={barRef}
			>
				<ControlButton {...button} label={playing ? t("files.video.pause") : t("files.video.play")} onClick={onPlay} shortcut="K">
					<IconSwap off={<Play className="size-icon-md" />} on={<Pause className="size-icon-md" />} showOn={playing} />
				</ControlButton>
				{/* A narrow picture gives the seek bar its own row, above the buttons. */}
				<div className="min-w-0 flex-1 @max-[34rem]:order-first @max-[34rem]:basis-full">{seekBar}</div>
				<span className="min-w-0 shrink-0 px-1.5 text-label text-muted-foreground tabular-nums @max-[34rem]:mr-auto">{timeText}</span>
				<ControlButton {...button} label={level === 0 ? t("files.video.unmute") : t("files.video.mute")} onClick={onMute} shortcut="M">
					<IconSwap off={<Volume2 className="size-icon-md" />} on={<VolumeX className="size-icon-md" />} showOn={level === 0} />
				</ControlButton>
				<MediaSlider className={cn("w-16 shrink-0", COMPACT_HIDDEN)} label={t("files.video.volume")} max={1} onChange={onLevel} step={VOLUME_STEP} value={level} valueText={`${Math.round(level * 100)}%`} volume />
				<OptionMenu>
					<OptionMenuTrigger
						aria-label={t("files.video.speed")}
						className="h-control-md min-w-control-md shrink-0 gap-1 rounded-md px-2 text-label font-medium text-muted-foreground tabular-nums hover:text-foreground data-[state=open]:text-foreground"
						variant="ghost"
					>
						{t("files.video.speedValue", { speed })}
					</OptionMenuTrigger>
					<OptionMenuContent align="end" className="min-w-0 w-28" container={portal} side="top">
						{PLAYBACK_SPEEDS.map((choice) => (
							<OptionMenuItem active={choice === speed} key={choice} onSelect={() => onSpeed(choice)} radio>
								<span className="flex-1 tabular-nums">{t("files.video.speedValue", { speed: choice })}</span>
								<Check aria-hidden="true" className={cn("size-icon-xs shrink-0", choice !== speed && "invisible")} />
							</OptionMenuItem>
						))}
					</OptionMenuContent>
				</OptionMenu>
				<ControlButton {...button} label={t("files.video.loop")} onClick={onLoop} pressed={loop}>
					<Repeat className="size-icon-md" />
				</ControlButton>
				{onFullscreen ? (
					<ControlButton {...button} label={fullscreen ? t("files.video.exitFullscreen") : t("files.video.fullscreen")} onClick={onFullscreen} shortcut="F">
						<IconSwap off={<Maximize2 className="size-icon-md" />} on={<Minimize2 className="size-icon-md" />} showOn={fullscreen} />
					</ControlButton>
				) : null}
			</div>
		</TooltipProvider>
	);
}
