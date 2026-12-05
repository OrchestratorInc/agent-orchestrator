import { AoError } from "../../../shared/telemetry/ao-error";
import { toViewState, type BrowserCapabilities, type BrowserCommand, type BrowserControl, type BrowserDialog, type BrowserFrame, type BrowserPickedFile, type BrowserTransport, type BrowserTransportHandlers, type BrowserViewState, type FocusedEditable } from "../browserTransport";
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
	/** App foreground/background changes; the stream closes in the background so the sandbox's browser can idle out. */
	subscribeAppState?(listener: (state: string) => void): () => void;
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
// The host's own viewer pings every 2 s. Without traffic a still page sends
// nothing after its first frame, and a proxy on the way closes the socket as idle.
const PING_MS = 5_000;
// The host's own defaults: the phone shows the desktop layout and doesn't
// resize the agent's page to its own screen (phone layout is a later option).
const HELLO = { t: "hello", w: 1280, h: 800, dpr: 1, quality: 60, maxInFlight: 0 };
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
/**
 * How long the stream stays open in the background while the page's file
 * chooser waits: a system picker sends the app there, and the host keeps the
 * chooser only for this connection.
 */
export const CHOOSER_HOLD_MS = 5 * 60_000;
/** After the app comes back, a dial that fails is tried again after these waits. */
const RESUME_RETRY_MS = [500, 1_000, 2_000];
const OPTIONS_MAX = 1000;
const pageText = (value: unknown, max = PAGE_TEXT_MAX) => String(value ?? "").slice(0, max);
/** The picker's filter: whole, or none at all. A cut list would hide a file the page takes. */
const pickerAccept = (value: unknown) => {
	const accept = String(value ?? "");
	return accept.length > OPTION_TEXT_MAX ? "" : accept;
};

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
	private unsubscribe: (() => void) | null = null;
	// The page's file chooser waits for the person's files.
	private chooserWaiting = false;
	// Bumped by every file chooser the page opens: files picked for one it has
	// since replaced must not answer the new one.
	private chooserGeneration = 0;
	private holdTimer: ReturnType<typeof setTimeout> | null = null;
	// Closes the stream for the trip to the background a chooser's hold delayed.
	private pauseHeld: (() => void) | null = null;
	private pinger: ReturnType<typeof setInterval> | null = null;
	// A stream opened here before: a failed dial is then a dropped connection,
	// never a browser that hasn't started.
	private everOpened = false;
	// Dials still to try after the app came back, and the wait before the next.
	private resumeRetries = 0;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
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
		this.unsubscribe?.();
		this.unsubscribe = this.options.subscribeAppState?.((next) => {
			if (next !== "background") {
				this.stopHolding();
				// Back from Home or a system picker: the stream it paused, or that
				// the phone dropped meanwhile, comes back by itself.
				if (next === "active" && !this.closed && !this.socket) this.redial(RESUME_RETRY_MS.length);
				return;
			}
			if (this.closed) return;
			const pause = () => {
				this.generation++;
				this.drop();
				handlers.onStatus("error", "The browser stream paused while the app was in the background.");
			};
			if (!this.chooserWaiting) pause();
			else {
				this.pauseHeld = pause;
				this.holdTimer ??= setTimeout(pause, CHOOSER_HOLD_MS);
			}
		}) ?? null;
		void this.dial(generation);
	}

	// Dials again, keeping the pane on "connecting" (and its last frame up).
	private redial(retries: number): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.resumeRetries = retries;
		const generation = ++this.generation;
		this.handlers.onStatus("connecting");
		void this.dial(generation);
	}

	// A dial after coming back failed: tries again shortly, if any tries are left.
	private retryAfterResume(): boolean {
		if (this.closed || this.resumeRetries <= 0) return false;
		const wait = RESUME_RETRY_MS[RESUME_RETRY_MS.length - this.resumeRetries] ?? RESUME_RETRY_MS[RESUME_RETRY_MS.length - 1]!;
		const left = this.resumeRetries - 1;
		this.retryTimer = setTimeout(() => this.redial(left), wait);
		return true;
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
			if (this.retryAfterResume()) return;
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
			if (this.retryAfterResume()) return;
			this.handlers.onStatus("error", error instanceof Error ? error.message : "The browser stream could not connect.");
			return;
		}
		socket.binaryType = "arraybuffer";
		this.socket = socket;
		socket.onopen = () => {
			if (this.socket !== socket) return;
			opened = true;
			this.everOpened = true;
			this.resumeRetries = 0;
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
			if (!opened && this.retryAfterResume()) {
				this.socket = null;
				return;
			}
			this.handlers.onStatus("error", opened || this.everOpened
				? "The connection to this session's browser dropped. Try reconnecting."
				: "Couldn't reach this session's browser. It starts when the agent first uses it.");
		};
		socket.onclose = () => {
			if (this.socket !== socket) return;
			this.socket = null;
			this.stopPinging();
			if (this.closed) this.handlers.onStatus("closed");
			else if (!failed) this.handlers.onStatus("error", "The browser stream ended. Try reconnecting.");
		};
		socket.onmessage = (event) => { void this.receive(socket, event.data); };
	}

	send(command: BrowserCommand): void {
		if (command.type === "files") {
			// The hold lasts until the files reach the host (or fail to): the
			// upload needs this stream to hand them to the page.
			const chooser = this.chooserGeneration;
			void this.sendFiles(command.payload.files, command.payload.folder, chooser).finally(() => this.chooserAnswered(chooser));
			return;
		}
		const message = this.encode(command);
		if (message && this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message));
	}

	close(): void {
		this.closed = true;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.generation++;
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.drop();
	}

	private stopPinging(): void {
		if (this.pinger) clearInterval(this.pinger);
		this.pinger = null;
	}

	private stopHolding(): void {
		if (this.holdTimer) clearTimeout(this.holdTimer);
		this.holdTimer = null;
		this.pauseHeld = null;
	}

	// The chooser has its answer: the hold ends, and a trip to the background it
	// delayed closes the stream now.
	private chooserAnswered(chooser: number): void {
		if (this.chooserGeneration !== chooser) return;
		this.chooserWaiting = false;
		const pause = this.holdTimer ? this.pauseHeld : null;
		this.stopHolding();
		pause?.();
	}

	private drop(): void {
		this.stopPinging();
		this.stopHolding();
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
			case "quality": return { t: "quality", quality: command.payload.quality };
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
	private async sendFiles(files: BrowserPickedFile[], folder: boolean, chooser: number): Promise<void> {
		if (!files.length) return;
		const socket = this.socket;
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
			if (this.socket === socket && socket?.readyState === OPEN) socket.send(JSON.stringify({ t: "upload", dir, names, folder }));
		} catch {
			if (this.socket === socket) this.handlers.onStatus("open", `Couldn't send ${current.name} to the page.`);
		}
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
			case "url": s.url = String(message.url ?? ""); break;
			case "loading": s.loading = Boolean(message.on); break;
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
					this.chooserWaiting = false;
					this.handlers.onDialogClosed?.();
					this.handlers.onStatus("open", "This page asks for a folder, which the phone can't send.");
					return;
				}
				this.chooserWaiting = true;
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
