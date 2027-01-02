import { useSyncExternalStore } from "react";

/**
 * The image or video an artifact viewer last showed for a file, and where its
 * video was: the comment workspace opens on the same file at the same moment
 * (no second download from the share host), and closing it comes back there.
 */
export type MediaPlayback = {
	src: string;
	crossOrigin?: "anonymous" | "use-credentials";
	/** Seconds into a video. */
	time: number;
};

const playback = new Map<string, MediaPlayback>();
/** Kept for the most recent files only. */
const KEEP = 20;

export function mediaPlaybackKey(sessionId: string, path: string, hostId?: string): string {
	return `${hostId ?? ""}\n${sessionId}\n${path}`;
}

export function mediaPlayback(key: string): MediaPlayback | undefined {
	return playback.get(key);
}

/** The file's source as shown; a new source starts at 00:00. */
export function rememberMediaSource(key: string, src: string, crossOrigin?: MediaPlayback["crossOrigin"]): void {
	const known = playback.get(key);
	playback.delete(key);
	playback.set(key, { src, crossOrigin, time: known?.src === src ? known.time : 0 });
	while (playback.size > KEEP) playback.delete(playback.keys().next().value!);
}

export function rememberMediaTime(key: string, time: number): void {
	const known = playback.get(key);
	if (known && Number.isFinite(time)) known.time = time;
}

/** Where the video was, whatever its source (the published copy of the same file). */
export function mediaTime(key: string): number {
	return playback.get(key)?.time ?? 0;
}

/**
 * How the person left a file's video player: whether it may start on its own
 * (it was playing, not paused by them), its speed and looping. The
 * session inspector is rebuilt when another session is shown, so coming back
 * to this one rebuilds the player; it picks these up and carries on as it was.
 */
export type MediaPlayerState = {
	autoplay?: boolean;
	speed?: number;
	loop?: boolean;
};

const playerStates = new Map<string, MediaPlayerState>();

export function mediaPlayerState(key: string): MediaPlayerState | undefined {
	return playerStates.get(key);
}

export function rememberMediaPlayerState(key: string, state: MediaPlayerState): void {
	const known = playerStates.get(key);
	playerStates.delete(key);
	playerStates.set(key, { ...known, ...state });
	while (playerStates.size > KEEP) playerStates.delete(playerStates.keys().next().value!);
}

export function forgetMediaPlayback(): void {
	playback.clear();
	playerStates.clear();
	forgetMediaSound();
}

/** Videos start at half volume, so one with loud audio does not blast when it autoplays. */
export const DEFAULT_VOLUME = 0.5;

/** One volume and mute for every video player, kept across restarts. */
export type MediaSound = { volume: number; muted: boolean };

const SOUND_STORAGE_KEY = "ao.media.sound.v1";
const soundListeners = new Set<() => void>();
let sound: MediaSound = readSound();

function soundStorage(): Storage | undefined {
	if (typeof window === "undefined") return undefined;
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

function readSound(): MediaSound {
	try {
		const parsed: unknown = JSON.parse(soundStorage()?.getItem(SOUND_STORAGE_KEY) ?? "null");
		const candidate = parsed as { volume?: unknown; muted?: unknown } | null;
		if (candidate && typeof candidate.volume === "number" && candidate.volume >= 0 && candidate.volume <= 1 && typeof candidate.muted === "boolean") {
			return { volume: candidate.volume, muted: candidate.muted };
		}
	} catch {
		// An unreadable saved sound falls back to the default.
	}
	return { volume: DEFAULT_VOLUME, muted: false };
}

export function mediaSound(): MediaSound {
	return sound;
}

export function setMediaSound(next: MediaSound): void {
	if (next.volume === sound.volume && next.muted === sound.muted) return;
	sound = { volume: next.volume, muted: next.muted };
	try {
		soundStorage()?.setItem(SOUND_STORAGE_KEY, JSON.stringify(sound));
	} catch {
		// Remembering the sound is optional; playback must still follow it.
	}
	for (const listener of soundListeners) listener();
}

function forgetMediaSound(): void {
	sound = { volume: DEFAULT_VOLUME, muted: false };
	try {
		soundStorage()?.removeItem(SOUND_STORAGE_KEY);
	} catch {
		// Nothing saved to forget.
	}
}

function subscribeSound(listener: () => void): () => void {
	soundListeners.add(listener);
	return () => soundListeners.delete(listener);
}

export function useMediaSound(): MediaSound {
	return useSyncExternalStore(subscribeSound, mediaSound);
}
