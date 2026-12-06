import { AoError } from "../../../shared/telemetry/ao-error";
import { toViewState, type BrowserCapabilities, type BrowserCommand, type BrowserControl, type BrowserDialog, type BrowserFrame, type BrowserPickedFile, type BrowserTransport, type BrowserTransportHandlers, type BrowserViewState, type FocusedEditable } from "../browserTransport";
import { HEARTBEAT_INTERVAL_MS } from "../browserStreamSupervisor";
import { request } from "../request";
import { CLOUD_API_PREFIX, cloudWebSocketBase } from "./config";

/**
 * A Cloud session's agent browser, streamed from the sandbox's browser host
 * through the control plane's relay. It speaks the host's viewer protocol
 * (ao-control-plane internal/agentbrowser/host/viewer.go): JSON messages keyed
 * by `t`, and binary frames of `uint32 BE headerLen` + header JSON + JPEG.
 */

type SocketLike = {
	readyState: number;
	binaryType: string;
	send(data: string): void;
	close(): void;
	onopen: (() => void) | null;
	onclose: (() => void) | null;
	onerror: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
};

export type CloudBrowserTransportOptions = {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	getToken(): Promise<string | null>;
	/** Defaults to React Native's WebSocket, which takes headers as a third argument. */
	createSocket?(url: string, headers: Record<string, string>): SocketLike;
	/** Sends one picked file's bytes to the host; defaults to a streamed HTTP POST of the file. */
	upload?(url: string, headers: Record<string, string>, file: BrowserPickedFile): Promise<void>;
	/** Random bytes for an upload's folder name; defaults to expo-crypto (Hermes has no Web Crypto). */
	randomBytes?(count: number): Uint8Array;
};

async function nativeRandomBytes(count: number): Promise<Uint8Array> {
	const Crypto = await import("expo-crypto");
	return Crypto.getRandomBytes(count);
}

/** A picked file's upload: long, but never forever on a stalled network. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

// Through the request layer, like every network call: React Native's Android
// networking has no timeout of its own. The phone's own file is read first.
async function uploadFile(url: string, headers: Record<string, string>, file: BrowserPickedFile): Promise<void> {
	const body = await request(file.uri, { lanes: false, timeoutMs: UPLOAD_TIMEOUT_MS }, (response) => response.blob());
	const response = await request(url, {
		method: "POST",
		headers: { ...headers, ...(file.type ? { "Content-Type": file.type } : {}) },
		body,
		lanePriority: "upload",
		timeoutMs: UPLOAD_TIMEOUT_MS,
	});
	if (!response.ok) throw new TypeError(`The upload was refused (${response.status}).`);
}

const OPEN = 1;
// The host's own viewer pings every 2 s, and so does this one. Without
// traffic a still page sends nothing after its first frame, and a proxy on the
// way closes the socket as idle; the host's pong also tells the phone the
// stream is alive (see BrowserStreamSupervisor). The pings stop with the
// socket, which closes in the background.
const PING_MS = HEARTBEAT_INTERVAL_MS;
// The host's own defaults: the phone shows the desktop layout and doesn't
// resize the agent's page to its own screen (phone layout is a later option).
const HELLO = { t: "hello", w: 1280, h: 800, dpr: 1, quality: 60, maxInFlight: 0 };
/**
 * A navigation that draws no frame within this long gets the host to restart
 * its screencast. The host sends frames only on paint, and its screencast does
 * not survive the renderer swap of the first navigation from about:blank: the
 * page stayed white until Reload.
 */
export const FRESH_FRAME_WAIT_MS = 1_000;
/**
 * When the host is asked again, from the navigation, while still no frame has
 * come. One ask at a second could land before the new renderer painted, and
 * the host then sent nothing: a first frame took 15-30 s (267's iOS run).
 * Until the host captures a still on load (ao-control-plane #328).
 */
export const FRESH_FRAME_RETRY_MS = [FRESH_FRAME_WAIT_MS, 3_000, 6_000] as const;
const KEY_CODES: Record<string, number> = {
	Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, " ": 32,
	PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};
// The host passes these straight to CDP's Input.dispatchKeyEvent, as the
// desktop's remoteKeyEvent does: modifiers as its bitmask.
const CDP_MODIFIERS: Record<string, number> = { alt: 1, control: 2, meta: 4, shift: 8 };
// Named keys that type a character: Enter's "\r" submits a form or breaks a line,
// and space types a space.
const KEY_TEXT: Record<string, string> = { Enter: "\r", " ": " ", Space: " " };
const EDITABLE_KINDS = new Set(["text", "password", "email", "number", "url", "search", "tel", "textarea", "contenteditable"]);
const DIALOG_KINDS = new Set(["alert", "confirm", "prompt", "beforeunload"]);
// The page writes these: shown as plain text, never longer than this.
const PAGE_TEXT_MAX = 1000;
const OPTION_TEXT_MAX = 200;
/** Far past any real origin; only the shown title is cut to OPTION_TEXT_MAX. */
const ORIGIN_MAX = 4096;
const OPTIONS_MAX = 1000;
const pageText = (value: unknown, max = PAGE_TEXT_MAX) => String(value ?? "").slice(0, max);
/** The picker's filter: whole, or none at all. A cut list would hide a file the page takes. */
const pickerAccept = (value: unknown) => {
	const accept = String(value ?? "");
	return accept.length > OPTION_TEXT_MAX ? "" : accept;
};

/** "a", "a and b", "a, b and c". */
function listed(names: string[]): string {
	return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Names for one upload folder: a repeated name gets " (2)", " (3)" before its extension. */
function distinctNames(names: string[]): string[] {
	const taken = new Set<string>();
	return names.map((name) => {
		const dot = name.lastIndexOf(".");
		const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
		let candidate = name;
		for (let count = 2; taken.has(candidate); count++) candidate = `${stem} (${count})${extension}`;
		taken.add(candidate);
		return candidate;
	});
}

/** The session's agent browser over HTTP: uploads and downloads. */
export function cloudBrowserHTTPBase(baseUrl: string, orgId: string, sessionId: string): string {
	return `${baseUrl.replace(/\/+$/, "")}${CLOUD_API_PREFIX}/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/agent-browser`;
}

export function cloudBrowserURL(baseUrl: string, orgId: string, sessionId: string): string {
	return `${cloudWebSocketBase(baseUrl.replace(/\/+$/, ""))}${CLOUD_API_PREFIX}/orgs/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}/agent-browser/ws/cdp`;
}

/** A JPEG's pixel size from its start-of-frame marker, or null if it has none. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 4 <= bytes.length) {
		if (bytes[offset] !== 0xff) return null;
		const marker = bytes[offset + 1];
		const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
		// SOF0–SOF15, less DHT (C4), JPG (C8) and DAC (CC).
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			if (offset + 9 > bytes.length) return null;
			const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
			const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
			return width > 0 && height > 0 ? { width, height } : null;
		}
		if (length < 2) return null;
		offset += 2 + length;
	}
	return null;
}

type FrameHeader = { seq: number; ts?: number; inputSeq?: number; q?: number; crop?: number[]; meta?: { deviceWidth?: number; deviceHeight?: number } };

/** A viewer frame as the pane's BrowserFrame, plus the sequence to ack. */
export function parseViewerFrame(buffer: ArrayBuffer, fallback = { width: 1280, height: 800 }): { seq: number; frame: BrowserFrame } {
	if (buffer.byteLength < 4) throw new AoError("BROWSER_FRAME_TRUNCATED", "Browser frame is truncated");
	const headerLength = new DataView(buffer).getUint32(0);
	if (4 + headerLength > buffer.byteLength) throw new AoError("BROWSER_FRAME_TRUNCATED", "Browser frame is truncated");
	const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as FrameHeader;
	if (typeof header.seq !== "number") throw new AoError("BROWSER_FRAME_NO_SEQUENCE", "Browser frame has no sequence");
	// The JPEG's own size isn't known without decoding it; the pane needs only
	// its shape, which the crop (fullscreen) or the page's CSS size gives.
	const [cropWidth, cropHeight] = header.crop ?? [];
	const width = Math.round(cropWidth || header.meta?.deviceWidth || fallback.width);
	const height = Math.round(cropHeight || header.meta?.deviceHeight || fallback.height);
	const jpeg = buffer.slice(4 + headerLength);
	const image = cropWidth && cropHeight ? jpegSize(new Uint8Array(jpeg)) : null;
	const crop = image && cropWidth && cropHeight && (cropWidth < image.width || cropHeight < image.height)
		? { width: Math.min(cropWidth, image.width), height: Math.min(cropHeight, image.height), imageWidth: image.width, imageHeight: image.height }
		: undefined;
	return {
		seq: header.seq,
		frame: {
			sequence: BigInt(Math.trunc(header.seq)),
			capturedAtMs: BigInt(Math.trunc(header.ts ?? 0)),
			width: Math.max(1, width),
			height: Math.max(1, height),
			jpeg,
			...(crop ? { crop } : {}),
		},
	};
}

type HostTab = { id: string; url: string; title: string };

export class CloudBrowserTransport implements BrowserTransport {
	readonly capabilities: BrowserCapabilities = { text: true, keys: true, viewport: true, quality: true, control: true, dialogs: true, auth: true, select: true, files: true, downloads: true };
	private socket: SocketLike | null = null;
	private closed = false;
	// Bumped by every connect, close and trip to the background: a dial that
	// was waiting for the token gives up if its generation has passed.
	private generation = 0;
	private inputSeq = 0;
	// The page's file chooser waits for the person's files.
	private chooserWaiting = false;
	// Bumped by every file chooser the page opens: files picked for one it has
	// since replaced must not answer the new one.
	private chooserGeneration = 0;
	// The connection the waiting chooser opened on. Only it can hand files to
	// the page: the host's upload uses the file input of the viewer that saw the
	// chooser open, and does nothing on any other connection.
	private chooserSocket: SocketLike | null = null;
	private pinger: ReturnType<typeof setInterval> | null = null;
	// A stream opened here before: a failed dial is then a dropped connection,
	// never a browser that hasn't started.
	private everOpened = false;
	// The quality the phone asked for: a fresh-frame nudge asks for it again.
	private quality = HELLO.quality;
	private freshFrameTimers: Array<ReturnType<typeof setTimeout>> = [];
	// Whether a frame has come since the page last moved; loading ending
	// without one asks again.
	private framedSinceNavigation = false;
	private handlers: BrowserTransportHandlers = { onStatus() {}, onState() {}, onFrame() {} };
	private tabs: HostTab[] = [];
	private state = {
		url: "", loading: false, canGoBack: false, canGoForward: false, activeTabId: "",
		width: HELLO.w, height: HELLO.h, control: "none" as BrowserControl, focusedEditable: null as FocusedEditable,
	};

	constructor(private readonly options: CloudBrowserTransportOptions) {}

	connect(handlers: BrowserTransportHandlers): void {
		this.handlers = handlers;
		this.closed = false;
		const generation = ++this.generation;
		handlers.onStatus("connecting");
		void this.dial(generation);
	}

	/**
	 * While the page's file chooser waits for its files, or they upload, this
	 * stream is needed: the supervisor keeps it through a trip to the
	 * background (the system picker's) and closes it once onHoldEnded says so.
	 */
	holdsInBackground(): boolean {
		return this.chooserWaiting;
	}

	private async dial(generation: number): Promise<void> {
		let token: string | null;
		try {
			token = await this.options.getToken();
		} catch {
			token = null;
		}
		if (this.closed || generation !== this.generation) return;
		if (!token) {
			this.handlers.onStatus("error", "Sign in to Orchestrator Cloud first.");
			return;
		}
		const headers = { Authorization: `Bearer ${token}` };
		const url = cloudBrowserURL(this.options.baseUrl, this.options.orgId, this.options.sessionId);
		let socket: SocketLike;
		try {
			socket = this.options.createSocket
				? this.options.createSocket(url, headers)
				: new (WebSocket as unknown as new (url: string, protocols: undefined, options: { headers: Record<string, string> }) => SocketLike)(url, undefined, { headers });
		} catch (error) {
			// The socket's own words are for developers, not the person.
			this.handlers.onStatus("error", "Couldn't open a connection to this session's browser. Check again.");
			return;
		}
		socket.binaryType = "arraybuffer";
		this.socket = socket;
		socket.onopen = () => {
			if (this.socket !== socket) return;
			opened = true;
			this.everOpened = true;
			socket.send(JSON.stringify(HELLO));
			this.stopPinging();
			this.pinger = setInterval(() => {
				if (this.socket === socket && socket.readyState === OPEN) socket.send(JSON.stringify({ t: "ping", c: Date.now() }));
			}, PING_MS);
			this.handlers.onStatus("open");
		};
		// A refused handshake errors and then closes: the close keeps the error's words.
		let failed = false;
		let opened = false;
		socket.onerror = () => {
			if (this.socket !== socket) return;
			failed = true;
			this.handlers.onStatus("error", opened || this.everOpened
				? "The connection to this session's browser dropped."
				: "Couldn't reach this session's browser. Make sure the session is still running, then check again.");
		};
		socket.onclose = () => {
			if (this.socket !== socket) return;
			this.socket = null;
			this.stopPinging();
			if (this.closed) this.handlers.onStatus("closed");
			else if (!failed) this.handlers.onStatus("error", "The connection to this session's browser ended.");
		};
		socket.onmessage = (event) => { void this.receive(socket, event.data); };
	}

	send(command: BrowserCommand): void {
		if (command.type === "files") {
			// The hold lasts until the files reach the host (or fail to): the
			// upload needs this stream to hand them to the page.
			const chooser = this.chooserGeneration;
			// No chooser waits on this connection: the answer outlived the stream
			// its chooser opened on (a picker trip long enough for the stream to be
			// replaced). Sent anyway it would be lost without a word.
			const target = this.chooserWaiting && this.chooserSocket === this.socket ? this.socket : null;
			void this.sendFiles(command.payload.files, command.payload.folder, chooser, target).finally(() => this.chooserAnswered(chooser));
			return;
		}
		const message = this.encode(command);
		if (message && this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message));
	}

	close(): void {
		this.closed = true;
		this.generation++;
		this.drop();
	}

	// The page moved on: while no frame shows it, the host is asked to restart
	// its screencast ("quality" does) at each of FRESH_FRAME_RETRY_MS, then not
	// again. A frame ends the asking.
	private expectFreshFrame(): void {
		this.clearFreshFrame();
		const socket = this.socket;
		this.freshFrameTimers = FRESH_FRAME_RETRY_MS.map((ms) => setTimeout(() => {
			if (this.socket === socket && socket?.readyState === OPEN) socket.send(JSON.stringify({ t: "quality", quality: this.quality }));
		}, ms));
	}

	private clearFreshFrame(): void {
		for (const timer of this.freshFrameTimers) clearTimeout(timer);
		this.freshFrameTimers = [];
	}

	private stopPinging(): void {
		if (this.pinger) clearInterval(this.pinger);
		this.pinger = null;
	}

	// The chooser has its answer: the hold ends, and a trip to the background it
	// delayed may close the stream now.
	private chooserAnswered(chooser: number): void {
		if (this.chooserGeneration !== chooser || !this.chooserWaiting) return;
		this.chooserWaiting = false;
		this.handlers.onHoldEnded?.();
	}

	private drop(): void {
		this.stopPinging();
		this.clearFreshFrame();
		this.chooserWaiting = false;
		const socket = this.socket;
		this.socket = null;
		socket?.close();
	}

	private encode(command: BrowserCommand): Record<string, unknown> | null {
		switch (command.type) {
			case "input": return this.encodeInput(command.payload);
			case "navigate": {
				const { action, url } = command.payload;
				if (action === "open") return url ? { t: "nav", url } : null;
				return { t: action };
			}
			case "tab": {
				const { action, tabId } = command.payload;
				if (action === "new") return { t: "newtab" };
				if (!tabId) return null;
				return action === "select" ? { t: "tab", id: tabId } : { t: "closetab", id: tabId };
			}
			// Null restores the page's own size, the host's default.
			case "viewport": return command.payload
				? { t: "resize", w: command.payload.width, h: command.payload.height, dpr: command.payload.dpr }
				: { t: "resize", w: HELLO.w, h: HELLO.h, dpr: HELLO.dpr };
			case "quality":
				this.quality = command.payload.quality;
				return { t: "quality", quality: command.payload.quality };
			// The host has no explicit take: the person's input takes it.
			case "control": return command.payload.action === "release" ? { t: "release" } : null;
			case "dialog": return { t: "dialog", accept: command.payload.accept, promptText: command.payload.promptText ?? "" };
			case "auth": return "cancel" in command.payload
				? { t: "authResp", origin: command.payload.origin, cancel: true }
				: { t: "authResp", origin: command.payload.origin, username: command.payload.username, password: command.payload.password };
			case "select": return { t: "selectResp", id: command.payload.id, index: command.payload.index, ...(command.payload.ctx !== undefined ? { ctx: command.payload.ctx } : {}) };
			// Sent over HTTP first (sendFiles); the host has no message for a cancel.
			case "files": return null;
		}
	}

	/** Where to fetch a download, with the person's sign-in. */
	async downloadRequest(id: string): Promise<{ url: string; headers: Record<string, string> }> {
		const token = await this.options.getToken();
		return {
			url: `${cloudBrowserHTTPBase(this.options.baseUrl, this.options.orgId, this.options.sessionId)}/download/${encodeURIComponent(id)}`,
			headers: token ? { Authorization: `Bearer ${token}` } : {},
		};
	}

	// Each file reaches the host over HTTP (any size), then the page's input
	// gets them all at once. One that fails leaves the input as it was.
	private async sendFiles(files: BrowserPickedFile[], folder: boolean, chooser: number, socket: SocketLike | null): Promise<void> {
		if (!files.length) return;
		const dropped = () => {
			const names = files.map((file) => file.name);
			this.notice(`The connection dropped before ${listed(names)} reached the page. Pick ${names.length === 1 ? "it" : "them"} again.`, true);
		};
		if (!socket || socket.readyState !== OPEN) {
			dropped();
			return;
		}
		// Every step, getting ready included, reports a failure: send() doesn't wait for this.
		let current = files[0]!;
		try {
			const token = await this.options.getToken();
			if (!token) throw new TypeError("Not signed in");
			const bytes = this.options.randomBytes ? this.options.randomBytes(12) : await nativeRandomBytes(12);
			const dir = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			const base = cloudBrowserHTTPBase(this.options.baseUrl, this.options.orgId, this.options.sessionId);
			const upload = this.options.upload ?? uploadFile;
			const names = distinctNames(files.map((file) => file.name));
			for (const [index, file] of files.entries()) {
				current = file;
				await upload(`${base}/upload?dir=${dir}&name=${encodeURIComponent(names[index]!)}`, { Authorization: `Bearer ${token}` }, file);
			}
			// The page may have opened another chooser while these uploaded, or the
			// agent taken the page: neither gets the person's files.
			if (this.chooserGeneration !== chooser || this.state.control === "agent") return;
			// Only this socket's connection holds the page's chooser: a new one
			// can't take these files, so the person is told to pick them again.
			if (this.socket === socket && socket.readyState === OPEN) socket.send(JSON.stringify({ t: "upload", dir, names, folder }));
			else this.notice(`The connection dropped before ${listed(names)} reached the page. Pick ${names.length === 1 ? "it" : "them"} again.`, true);
		} catch {
			this.notice(`Couldn't send ${current.name} to the page.`, true);
		}
	}

	// Told to the person even once this transport is no longer the stream:
	// about their files, not the stream's health.
	private notice(text: string, lasting = false): void {
		if (this.handlers.onNotice) this.handlers.onNotice(text, lasting ? { lasting } : undefined);
		else this.handlers.onStatus("open", text);
	}

	private encodeInput(payload: Record<string, unknown>): Record<string, unknown> | null {
		const seq = ++this.inputSeq;
		const at = (x: unknown, y: unknown) => ({ x: Number(x) * this.state.width, y: Number(y) * this.state.height });
		switch (payload.kind) {
			case "pointer": {
				const type = payload.phase === "down" ? "mousePressed" : payload.phase === "up" ? "mouseReleased" : "mouseMoved";
				const button = typeof payload.button === "string" ? payload.button : "left";
				return { t: "mouse", type, ...at(payload.x, payload.y), button: type === "mouseMoved" ? "none" : button, buttons: type === "mousePressed" ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1, mods: 0, seq };
			}
			case "wheel":
				// The pane's deltas use Electron's drag sign; CDP's wheel is the opposite.
				return { t: "mouse", type: "mouseWheel", ...at(0.5, 0.5), dx: -Number(payload.deltaX), dy: -Number(payload.deltaY), button: "none", buttons: 0, mods: 0, seq };
			case "key": {
				const key = String(payload.key ?? "");
				const code = String(payload.code ?? key);
				const modifiers = Array.isArray(payload.modifiers) ? payload.modifiers.filter((value): value is string => typeof value === "string") : [];
				const mods = modifiers.reduce((mask, value) => mask | (CDP_MODIFIERS[value] ?? 0), 0);
				const printable = !(key in KEY_CODES) && [...key].length === 1 ? key : undefined;
				const keyCode = KEY_CODES[key] ?? (printable && /^[a-z0-9]$/i.test(printable) ? printable.toUpperCase().charCodeAt(0) : 0);
				if (payload.phase === "up") return { t: "key", type: "keyUp", key, code, keyCode, mods, seq };
				// Text makes the key down type its character; a shortcut types nothing.
				const text = modifiers.some((value) => value !== "shift") ? undefined : KEY_TEXT[key] ?? printable;
				return { t: "key", type: text ? "keyDown" : "rawKeyDown", key, code, keyCode, mods, ...(text ? { text } : {}), seq };
			}
			case "text": {
				const text = typeof payload.value === "string" ? payload.value : "";
				return text ? { t: "text", text, seq } : null;
			}
			default: return null;
		}
	}

	private async receive(socket: SocketLike, data: unknown): Promise<void> {
		if (this.socket !== socket) return;
		// Every message counts: the host answers each ping, so silence means
		// the stream is gone even on a still page.
		this.handlers.onAlive?.({ heartbeat: true });
		if (typeof data === "string") {
			let message: Record<string, unknown>;
			try { message = JSON.parse(data) as Record<string, unknown>; } catch { return; }
			this.onMessage(message);
			return;
		}
		const buffer = data instanceof ArrayBuffer ? data : typeof Blob !== "undefined" && data instanceof Blob ? await data.arrayBuffer() : null;
		if (!buffer || this.socket !== socket) return;
		let parsed: ReturnType<typeof parseViewerFrame>;
		try {
			parsed = parseViewerFrame(buffer, { width: this.state.width, height: this.state.height });
		} catch {
			return;
		}
		// Acked on arrival: the host keeps only its newest frame, so the ack
		// paces it to what reaches the phone.
		if (socket.readyState === OPEN) socket.send(JSON.stringify({ t: "ack", seq: parsed.seq }));
		this.clearFreshFrame();
		this.framedSinceNavigation = true;
		this.handlers.onFrame(parsed.frame);
	}

	private onMessage(message: Record<string, unknown>): void {
		const s = this.state;
		switch (message.t) {
			case "tabs":
				this.tabs = Array.isArray(message.tabs) ? (message.tabs as HostTab[]).map((tab) => ({ id: String(tab.id), url: String(tab.url ?? ""), title: String(tab.title ?? "") })) : [];
				if (!s.url) s.url = this.tabs.find((tab) => tab.id === s.activeTabId)?.url ?? "";
				break;
			case "active":
				s.activeTabId = String(message.id ?? "");
				s.url = this.tabs.find((tab) => tab.id === s.activeTabId)?.url ?? "";
				s.loading = false;
				break;
			case "url":
				s.url = String(message.url ?? "");
				this.framedSinceNavigation = false;
				this.expectFreshFrame();
				break;
			case "loading":
				s.loading = Boolean(message.on);
				if (!s.loading && !this.framedSinceNavigation) this.expectFreshFrame();
				break;
			case "history": s.canGoBack = Boolean(message.back); s.canGoForward = Boolean(message.fwd); break;
			case "viewport":
				if (Number(message.w) > 0 && Number(message.h) > 0) { s.width = Number(message.w); s.height = Number(message.h); }
				break;
			case "control": s.control = message.owner === "agent" || message.owner === "human" ? message.owner : "none"; break;
			case "focus": {
				const kind = String(message.kind ?? "");
				const field = message.field;
				s.focusedEditable = EDITABLE_KINDS.has(kind)
					? {
						kind: kind as NonNullable<FocusedEditable>["kind"],
						...(kind !== "password" && typeof message.value === "string" ? { value: message.value } : {}),
						// The host's name for the field, as the desktop reports it: two
						// password fields are otherwise the same.
						...(Number.isSafeInteger(field) && (field as number) > 0 ? { field: String(field) } : {}),
					}
					: null;
				break;
			}
			case "dialog": {
				const kind = String(message.type ?? "");
				if (!DIALOG_KINDS.has(kind)) return;
				const text = pageText(message.message);
				this.handlers.onDialog?.(kind === "prompt"
					? { kind, message: text, ...(typeof message.defaultPrompt === "string" ? { defaultPrompt: pageText(message.defaultPrompt) } : {}) }
					: { kind: kind as "alert" | "confirm" | "beforeunload", message: text });
				return;
			}
			// The host sends this for the page's own dialogs, never a file chooser.
			case "dialogClosed":
				this.handlers.onDialogClosed?.();
				return;
			case "auth":
				if (typeof message.origin !== "string" || !message.origin) return;
				this.handlers.onDialog?.({
					kind: "auth",
					// Sent back as is: the host pairs the answer with the sign-in by origin.
					origin: message.origin.slice(0, ORIGIN_MAX),
					...(message.realm ? { realm: pageText(message.realm, OPTION_TEXT_MAX) } : {}),
					failed: Boolean(message.failed),
				});
				return;
			case "select": {
				const data = (message.data ?? {}) as { id?: unknown; options?: unknown; selected?: unknown };
				if (typeof data.id !== "string" || !Array.isArray(data.options) || !data.options.length) return;
				const options = (data.options as Array<{ label?: unknown; disabled?: unknown }>).slice(0, OPTIONS_MAX).map((option) => ({
					label: pageText(option?.label, OPTION_TEXT_MAX),
					...(option?.disabled ? { disabled: true } : {}),
				}));
				this.handlers.onDialog?.({
					kind: "select", id: data.id, selected: Number.isInteger(data.selected) ? Number(data.selected) : -1, options,
					...(typeof message.ctx === "string" ? { ctx: message.ctx } : {}),
				});
				return;
			}
			case "filechooser":
				// The host takes a folder from the first name's path, and the
				// phone's pickers give files, not a folder.
				// Either way it replaces any chooser before it, and that one's files.
				this.chooserGeneration++;
				if (message.folder) {
					if (this.chooserWaiting) {
						this.chooserWaiting = false;
						this.handlers.onHoldEnded?.();
					}
					this.handlers.onDialogClosed?.();
					this.handlers.onStatus("open", "This page asks for a folder, which the phone can't send.");
					return;
				}
				this.chooserWaiting = true;
				this.chooserSocket = this.socket;
				this.handlers.onDialog?.({ kind: "filechooser", multiple: message.mode === "selectMultiple", accept: pickerAccept(message.accept), folder: Boolean(message.folder) });
				return;
			case "download":
				if (typeof message.guid !== "string" || !message.guid) return;
				this.handlers.onDownload?.({ id: message.guid, name: pageText(message.name, OPTION_TEXT_MAX) || "download", size: Math.max(0, Number(message.size) || 0) });
				return;
			default: return;
		}
		this.handlers.onState(this.viewState());
	}

	private viewState(): BrowserViewState {
		const s = this.state;
		const active = this.tabs.find((tab) => tab.id === s.activeTabId);
		return toViewState({
			...s,
			title: active?.title ?? "",
			tabs: this.tabs.map((tab) => ({ ...tab, active: tab.id === s.activeTabId })),
		});
	}
}
