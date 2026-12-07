import type { BrowserLiveFrame } from "./browserLiveProtocol";
import type { BrowserLiveCommand, BrowserLiveState } from "./browserLive";

/** How often a host sends its heartbeat: the daemon's `/browser/live` message, Cloud's pong. */
export const HEARTBEAT_INTERVAL_MS = 2_000;

/**
 * The seam between the phone's browser pane and whatever streams the page to
 * it: the desktop through the daemon (LocalBrowserTransport) or a Cloud
 * sandbox's browser host. The pane speaks only these types.
 */

export type BrowserControl = "agent" | "human" | "none";
export type FocusedEditable = {
	kind: "text" | "password" | "email" | "number" | "url" | "search" | "tel" | "textarea" | "contenteditable";
	value?: string;
	/** An opaque name for the field, the same only while that field keeps focus. */
	field?: string;
} | null;
export type BrowserViewState = BrowserLiveState & { control: BrowserControl; focusedEditable: FocusedEditable };
export type BrowserFrame = BrowserLiveFrame & {
	/**
	 * Only the image's top-left `width`×`height` pixels show the page (a
	 * fullscreen frame, padded to the window); the rest is drawn clipped away.
	 */
	crop?: { width: number; height: number; imageWidth: number; imageHeight: number };
};
export type BrowserCommand =
	| BrowserLiveCommand
	| { type: "viewport"; payload: { width: number; height: number; dpr: number; mobile: boolean } | null }
	| { type: "quality"; payload: { quality: number; maxFps: number } }
	| { type: "control"; payload: { action: "take" | "release" } }
	| { type: "dialog"; payload: { accept: boolean; promptText?: string } }
	// Typed on the phone and sent straight to the host: never stored or logged.
	| { type: "auth"; payload: { origin: string; username: string; password: string } | { origin: string; cancel: true } }
	| { type: "select"; payload: { id: string; index: number; ctx?: string } }
	// The files the person picked for the page's file input; none cancels it.
	| { type: "files"; payload: { files: BrowserPickedFile[]; folder: boolean; chooser?: string } };
export type BrowserPickedFile = { uri: string; name: string; type?: string };
export type BrowserCapabilities = {
	text: boolean; keys: boolean; viewport: boolean; quality: boolean; control: boolean; dialogs: boolean;
	auth: boolean; select: boolean; files: boolean; downloads: boolean;
};
export type BrowserStatus = "connecting" | "open" | "closed" | "error";
/** Something the page asks the person. All its text comes from the page. */
export type BrowserDialog =
	| { kind: "alert" | "confirm" | "beforeunload"; message: string }
	| { kind: "prompt"; message: string; defaultPrompt?: string }
	| { kind: "auth"; origin: string; realm?: string; failed: boolean }
	| { kind: "select"; id: string; ctx?: string; options: Array<{ label: string; disabled?: boolean }>; selected: number }
	// `id` names the desktop's chooser; the files sent for it name it back.
	| { kind: "filechooser"; id?: string; multiple: boolean; accept: string; folder: boolean };
/** A file the page downloaded on the host. */
export type BrowserDownload = { id: string; name: string; size: number };
export type BrowserTransportHandlers = {
	onStatus(status: BrowserStatus, message?: string): void;
	onState(state: BrowserViewState): void;
	onFrame(frame: BrowserFrame): void;
	onDialog?(dialog: BrowserDialog): void;
	/** The host closed the page's dialog itself, as when the page navigated. */
	onDialogClosed?(): void;
	onDownload?(download: BrowserDownload): void;
	/**
	 * Something for the person to know, even from a stream that has since been
	 * replaced: their files didn't arrive. `lasting` asks for a notice that stays
	 * until read and can be dismissed, for something they must act on.
	 */
	onNotice?(text: string, options?: NoticeOptions): void;
	/** What made the transport ask to be held in the background is over (holdsInBackground). */
	onHoldEnded?(): void;
	// Also used when an older desktop does not support browser streaming.
	/** The host stopped the stream for good; `reason` says why when it isn't "sharing is off". */
	onDisabled?(reason?: string): void;
	/**
	 * Any message arrived. `heartbeat` is true for a host that sends one on a
	 * schedule (a Cloud pong, the daemon's heartbeat): only then does silence
	 * mean the stream is gone, since a still page sends nothing.
	 */
	onAlive?(info: { heartbeat: boolean }): void;
};

export type NoticeOptions = { lasting?: boolean };

export interface BrowserTransport {
	readonly capabilities: BrowserCapabilities;
	connect(handlers: BrowserTransportHandlers): void;
	send(command: BrowserCommand): void;
	close(): void;
	/** The stream is needed through a trip to the background, as while the page's file chooser waits. */
	holdsInBackground?(): boolean;
	/** Where to fetch a download the host listed, with whatever sign-in it needs. */
	downloadRequest?(id: string): Promise<{ url: string; headers: Record<string, string> }>;
}

const CONTROLS = new Set<BrowserControl>(["agent", "human", "none"]);

/** Hosts that predate control and focus reporting leave them out. */
export function toViewState(state: BrowserLiveState & { control?: BrowserControl; focusedEditable?: FocusedEditable }): BrowserViewState {
	return {
		...state,
		control: state.control && CONTROLS.has(state.control) ? state.control : "none",
		focusedEditable: state.focusedEditable ?? null,
	};
}

/** Whether a transport with these capabilities can carry the command at all. */
export function commandSupported(capabilities: BrowserCapabilities, command: BrowserCommand): boolean {
	switch (command.type) {
		case "input": {
			const kind = command.payload.kind;
			if (kind === "text") return capabilities.text;
			if (kind === "key") return capabilities.keys;
			return true;
		}
		case "viewport": return capabilities.viewport;
		case "quality": return capabilities.quality;
		case "control": return capabilities.control;
		case "dialog": return capabilities.dialogs;
		case "auth": return capabilities.auth;
		case "select": return capabilities.select;
		case "files": return capabilities.files;
		default: return true;
	}
}
