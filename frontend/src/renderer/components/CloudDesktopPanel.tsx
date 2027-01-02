import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Camera, ChartBar, CircleAlert, GripVertical, Hand, LoaderCircle, Monitor, MoreHorizontal, MousePointer2, Play, RefreshCw, ScanSearch, Send, TriangleAlert, VolumeX, X } from "@/components/app-icons";
import { aoBridge } from "../lib/bridge";
import { useAddDesktopAnnotationToChat } from "../lib/chat-context-bus";
import type { SharedPerson } from "../lib/person-color";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Switch } from "./ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type DesktopStats = {
	running?: boolean;
	available?: boolean;
	display?: string;
	width?: number;
	height?: number;
	control_owner?: string;
	/** Whether this person may start a stopped desktop (absent from older control planes). */
	canStart?: boolean;
};

type DesktopStateMessage = {
	type: "state";
	viewerId?: string;
	canControl?: boolean;
	owner?: "none" | "person";
	holderId?: string;
	/** Who that is, from a sandbox that is told. */
	holderUserId?: string;
	holding?: boolean;
	width?: number;
	height?: number;
	display?: string;
	viewers?: number;
};

/** Where the person in control points, in desktop pixels. */
type DesktopPointerMessage = {
	type: "pointer";
	x: number;
	y: number;
	down?: boolean;
};

type DesktopPongMessage = {
	type: "pong";
	ts?: number;
};

type DesktopStatus = "loading" | "idle" | "starting" | "connecting" | "connected" | "unavailable" | "error" | "ended";

type HudCorner = "top-right" | "top-left" | "bottom-right" | "bottom-left";

export type DesktopRegionRect = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type CloudDesktopPanelProps = {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	isActive: boolean;
	detectedRunning?: boolean;
	ended?: boolean;
	/** Everyone else in the shared session, to show who is in control. */
	people?: readonly SharedPerson[];
};

const FRAME_HEADER_BYTES = 20;
/** A stream hidden this long (tab not shown, or window minimized) is closed. */
export const HIDDEN_DISCONNECT_MS = 60_000;
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 60_000;
/** A stream with no message (frame, state or pong) for this long is dead. */
export const DEAD_LINK_MS = 10_000;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn"]);

/** Whether a failed desktop request can succeed later on its own. */
export function desktopFailureRetryable(status: number, code?: string): boolean {
	if (status === 409) return code !== "SESSION_PAUSED";
	return status === 429 || status >= 500;
}

function retryAfterMs(res: Response): number {
	const seconds = Number(res.headers?.get?.("retry-after"));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}
const MIN_SELECTION_PX = 8;
const SPARKLINE_POINTS = 24;
const HUD_CORNER_ORDER: HudCorner[] = ["top-right", "top-left", "bottom-left", "bottom-right"];

export function formatCloudDesktopAnnotation(
	rect: DesktopRegionRect,
	screen: { width: number; height: number },
	comment: string,
): string {
	const header = `[Cloud Desktop region: x=${rect.x}, y=${rect.y}, ${rect.width}×${rect.height} on ${screen.width}×${screen.height}]`;
	const trimmed = comment.trim();
	if (!trimmed) return `> ${header}`;
	const quoted = trimmed
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join("\n");
	return `> ${header}\n${quoted}`;
}

function normalizeRect(x0: number, y0: number, x1: number, y1: number): DesktopRegionRect {
	const x = Math.min(x0, x1);
	const y = Math.min(y0, y1);
	return { x, y, width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
}

function emptySeries(): number[] {
	return Array.from({ length: SPARKLINE_POINTS }, () => 0);
}

/** The code in the control plane's error envelope, which names why it refused; the status alone does not. */
async function controlPlaneErrorCode(res: Response): Promise<string | undefined> {
	try {
		const body = (await res.json()) as { code?: unknown } | null;
		return typeof body?.code === "string" && body.code !== "" ? body.code : undefined;
	} catch {
		return undefined;
	}
}

function Sparkline({ samples, minCeiling }: { samples: number[]; minCeiling: number }) {
	const ceiling = Math.max(minCeiling, ...samples);
	const points = samples
		.map((val, idx) => {
			const x = (idx / Math.max(1, samples.length - 1)) * 80;
			const y = 15 - (val / ceiling) * 13;
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(" ");
	return (
		<svg aria-hidden="true" className="h-4 w-20" viewBox="0 0 80 16">
			<line className="stroke-border" strokeWidth="1" x1="0" x2="80" y1="15" y2="15" />
			<polyline className="fill-none stroke-status-working" points={points} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
		</svg>
	);
}

async function cropCanvasRegion(
	source: HTMLCanvasElement,
	rect: DesktopRegionRect,
): Promise<{ file?: File; previewUrl?: string }> {
	if (rect.width <= 0 || rect.height <= 0) return {};
	try {
		const crop = document.createElement("canvas");
		crop.width = rect.width;
		crop.height = rect.height;
		const ctx = crop.getContext("2d");
		if (!ctx) return {};
		ctx.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
		const filename = `cloud-desktop-region-${rect.x}x${rect.y}-${rect.width}x${rect.height}.png`;
		let previewUrl: string | undefined;
		try {
			previewUrl = crop.toDataURL("image/png");
		} catch {
			previewUrl = undefined;
		}
		if (typeof crop.toBlob === "function") {
			const blob = await new Promise<Blob | null>((resolve) => crop.toBlob(resolve, "image/png"));
			if (blob) {
				return { file: new File([blob], filename, { type: "image/png" }), previewUrl };
			}
		}
		return { previewUrl };
	} catch {
		return {};
	}
}

/** The pointer of whoever is in control, in their colour, over the desktop's own. */
function SharedPointer({ person, left, top, down }: { person: SharedPerson; left: number; top: number; down: boolean }) {
	return (
		<span
			aria-hidden="true"
			className="pointer-events-none absolute top-(--pointer-top) left-(--pointer-left) z-10 text-(color:--person-color) transition-all duration-quick ease-linear motion-reduce:transition-none"
			data-testid="cloud-desktop-pointer"
			style={{ "--pointer-left": `${left * 100}%`, "--pointer-top": `${top * 100}%`, "--person-color": person.color } as CSSProperties}
		>
			{down ? <span className="absolute size-6 -translate-1/2 rounded-full border-2 border-current" /> : null}
			<svg className="absolute -top-px -left-px h-6 w-5 drop-shadow-sm" viewBox="0 0 20 24">
				<path className="stroke-white" d="M1.5 1.5v17l4.6-4.1 3 6.9 3.4-1.5-3-6.7h6.3z" fill="currentColor" strokeLinejoin="round" strokeWidth="1.5" />
			</svg>
			<span className="absolute top-5 left-4 max-w-40 truncate rounded-sm bg-current px-1.5 text-caption font-medium leading-4.5 whitespace-nowrap">
				<span className="text-(color:--account-badge-foreground)">{person.name}</span>
			</span>
		</span>
	);
}

export function CloudDesktopPanel({ baseUrl, orgId, sessionId, isActive, detectedRunning, ended = false, people }: CloudDesktopPanelProps) {
	const { t } = useTranslation();
	const addDesktopAnnotationToChat = useAddDesktopAnnotationToChat(sessionId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const canvasInitializedRef = useRef(false);
	const needsRefreshRef = useRef(false);
	const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
	const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
	const wsRef = useRef<WebSocket | null>(null);
	const httpUrlRef = useRef<string | null>(null);
	const wsUrlRef = useRef<string | null>(null);
	const opIdRef = useRef(0);
	const selectionGenRef = useRef(0);
	const framesThisSecRef = useRef(0);
	// The stream counts as shown only while its tab is active and the window
	// isn't hidden or minimized.
	const [documentVisible, setDocumentVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
	const shown = isActive && documentVisible;
	const isActiveRef = useRef(shown);
	isActiveRef.current = shown;
	// Keys and buttons the person has down in the desktop, lifted whenever
	// they might otherwise stay down there.
	const pressedKeysRef = useRef(new Map<string, string>());
	const pressedButtonsRef = useRef(new Set<number>());
	const closedWhileHiddenRef = useRef(false);
	const retryRef = useRef({ attempt: 0, notBefore: 0 });
	const [retryToken, setRetryToken] = useState(0);
	const retrySeqRef = useRef(0);
	const lastMessageAtRef = useRef(0);
	const [canStart, setCanStart] = useState(true);

	const [status, setStatus] = useState<DesktopStatus>("loading");
	const [errorText, setErrorText] = useState<string | null>(null);
	const [holding, setHolding] = useState(false);
	const holdingRef = useRef(false);
	holdingRef.current = holding;
	const [canControl, setCanControl] = useState(false);
	const [owner, setOwner] = useState<"none" | "person">("none");
	const [holderUserId, setHolderUserId] = useState<string>();
	const [pointer, setPointer] = useState<{ x: number; y: number; down: boolean }>();
	const shownToRef = useRef(people);
	shownToRef.current = people;
	const holder = owner === "person" && !holding ? people?.find((person) => person.userId === holderUserId) : undefined;
	const [dimensions, setDimensions] = useState<{ width: number; height: number }>({ width: 1280, height: 800 });
	const dimensionsRef = useRef(dimensions);
	dimensionsRef.current = dimensions;

	const bindCanvasRef = useCallback((node: HTMLCanvasElement | null) => {
		canvasRef.current = node;
		if (!node) {
			canvasInitializedRef.current = false;
			return;
		}
		if (!canvasInitializedRef.current) {
			canvasInitializedRef.current = true;
			node.width = dimensionsRef.current.width;
			node.height = dimensionsRef.current.height;
			if (needsRefreshRef.current) {
				needsRefreshRef.current = false;
				const ws = wsRef.current;
				if (ws && ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: "refresh" }));
				}
			}
		}
	}, []);

	// Stream controls & live telemetry HUD state
	const [trackpadMode, setTrackpadMode] = useState(true);
	const [lockPointer, setLockPointer] = useState(false);
	const [showStats, setShowStats] = useState(true);
	const [hudCorner, setHudCorner] = useState<HudCorner>("top-right");
	const [fps, setFps] = useState(0);
	const [fpsSamples, setFpsSamples] = useState<number[]>(emptySeries);
	const [pingMs, setPingMs] = useState<number | null>(null);
	const [pingSamples, setPingSamples] = useState<number[]>(emptySeries);

	// Area selector & comment state
	const [selecting, setSelecting] = useState(false);
	const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
	const [selectionRect, setSelectionRect] = useState<DesktopRegionRect | null>(null);
	const [pendingSelection, setPendingSelection] = useState<{ rect: DesktopRegionRect; file?: File; previewUrl?: string } | null>(null);
	const [commentText, setCommentText] = useState("");
	const [attaching, setAttaching] = useState(false);
	const [attachFeedback, setAttachFeedback] = useState<string | null>(null);
	const [attachError, setAttachError] = useState<string | null>(null);

	const sendMessage = useCallback((msg: Record<string, unknown>) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify(msg));
		}
	}, []);

	const releaseHeldInput = useCallback(() => {
		for (const key of pressedKeysRef.current.values()) sendMessage({ type: "key", key, down: false });
		for (const button of pressedButtonsRef.current) sendMessage({ type: "pointer", kind: "up_here", button });
		pressedKeysRef.current.clear();
		pressedButtonsRef.current.clear();
	}, [sendMessage]);

	// Lift held input before handing control back: the host ignores input
	// from someone not holding control.
	const releaseControl = useCallback(() => {
		releaseHeldInput();
		sendMessage({ type: "control", action: "release" });
	}, [releaseHeldInput, sendMessage]);

	const closeSocket = useCallback(() => {
		const ws = wsRef.current;
		wsRef.current = null;
		if (ws) ws.close();
	}, []);

	const clearSelection = useCallback(() => {
		selectionGenRef.current += 1;
		setDragStart(null);
		setSelectionRect(null);
		setPendingSelection(null);
		setCommentText("");
		setAttachError(null);
	}, []);

	const connectStream = useCallback((wsUrl: string) => {
		closeSocket();
		needsRefreshRef.current = false;
		setStatus("connecting");
		setErrorText(null);
		framesThisSecRef.current = 0;
		setFps(0);
		setPingMs(null);
		setFpsSamples(emptySeries());
		setPingSamples(emptySeries());
		const ws = new WebSocket(wsUrl);
		ws.binaryType = "arraybuffer";
		wsRef.current = ws;
		let drawChain = Promise.resolve();

		ws.onopen = () => {
			if (wsRef.current !== ws) return;
			lastMessageAtRef.current = Date.now();
			setStatus("connected");
			ws.send(JSON.stringify({ type: "visibility", hidden: !isActiveRef.current }));
			ws.send(JSON.stringify({ type: "ping", ts: performance.now() }));
		};

		ws.onmessage = (event) => {
			if (wsRef.current !== ws) return;
			lastMessageAtRef.current = Date.now();
			retryRef.current = { attempt: 0, notBefore: 0 };
			if (typeof event.data === "string") {
				try {
					const msg = JSON.parse(event.data) as DesktopStateMessage | DesktopPointerMessage | DesktopPongMessage | { type: "error"; message?: string };
					if (msg.type === "pong" && typeof msg.ts === "number") {
						const rtt = Math.max(1, Math.round(performance.now() - msg.ts));
						setPingMs(rtt);
						setPingSamples((prev) => [...prev.slice(1), rtt]);
					} else if (msg.type === "state") {
						setHolding(Boolean(msg.holding));
						setCanControl(Boolean(msg.canControl));
						setOwner(msg.owner === "person" ? "person" : "none");
						setHolderUserId(msg.holderUserId);
						if (msg.owner !== "person" || msg.holding) setPointer(undefined);
						if (msg.width && msg.height) {
							setDimensions({ width: msg.width, height: msg.height });
						}
					} else if (msg.type === "pointer") {
						if (shownToRef.current?.length) setPointer({ x: msg.x, y: msg.y, down: Boolean(msg.down) });
					} else if (msg.type === "error" && msg.message) {
						setErrorText(msg.message);
					}
				} catch {
					// Ignore malformed control frame.
				}
				return;
			}

			if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < FRAME_HEADER_BYTES) return;
			const buf = event.data;
			const view = new DataView(buf);
			const seq = view.getUint32(4, false);
			const x = view.getUint16(8, false);
			const y = view.getUint16(10, false);
			const w = view.getUint16(12, false);
			const h = view.getUint16(14, false);
			const fullW = view.getUint16(16, false);
			const fullH = view.getUint16(18, false);

			const blob = new Blob([buf.slice(FRAME_HEADER_BYTES)], { type: "image/jpeg" });
			const decode = fullW > 0 && fullH > 0 && typeof createImageBitmap === "function"
				? createImageBitmap(blob).catch(() => null)
				: Promise.resolve(null);
			drawChain = drawChain.then(async () => {
				const bitmap = await decode;
				if (wsRef.current !== ws) {
					bitmap?.close();
					return;
				}
				const canvas = canvasRef.current;
				if (bitmap && canvas && fullW > 0 && fullH > 0) {
					if (canvas.width !== fullW || canvas.height !== fullH) {
						canvas.width = fullW;
						canvas.height = fullH;
						setDimensions({ width: fullW, height: fullH });
					}
					canvas.getContext("2d")?.drawImage(bitmap, x, y, w, h);
					needsRefreshRef.current = false;
				} else if (!canvas && fullW > 0 && fullH > 0) {
					needsRefreshRef.current = true;
				}
				bitmap?.close();
				framesThisSecRef.current += 1;
				sendMessage({ type: "ack", seq });
			});
		};

		ws.onerror = () => {
			if (wsRef.current !== ws) return;
			setErrorText(t("cloudDesktop.error.interrupted"));
		};

		ws.onclose = () => {
			if (wsRef.current !== ws) return;
			wsRef.current = null;
			setHolding(false);
			setOwner("none");
			setRetryToken(++retrySeqRef.current);
			setStatus((prev) => (prev === "idle" ? prev : "unavailable"));
		};
	}, [closeSocket, sendMessage, t]);

	const probeDesktop = useCallback(async () => {
		const opId = ++opIdRef.current;
		setStatus("loading");
		setErrorText(null);
		setRetryToken(0);
		try {
			const endpoint = await aoBridge.cloudCp.desktopEndpoint(baseUrl, orgId, sessionId);
			if (opIdRef.current !== opId) return;
			if (!endpoint) {
				setStatus("unavailable");
				setErrorText(t("cloudDesktop.error.signIn"));
				return;
			}
			httpUrlRef.current = endpoint.httpUrl;
			wsUrlRef.current = endpoint.wsUrl;

			const res = await fetch(`${endpoint.httpUrl}/stats`);
			if (opIdRef.current !== opId) return;
			if (res.status === 409) {
				// A 409 is a paused session (SESSION_PAUSED) or a desktop relay that
				// isn't connected yet (CLOUD_DESKTOP_UNAVAILABLE).
				const code = await controlPlaneErrorCode(res);
				if (opIdRef.current !== opId) return;
				retryRef.current.notBefore = Date.now() + retryAfterMs(res);
				setRetryToken(desktopFailureRetryable(res.status, code) ? ++retrySeqRef.current : 0);
				setStatus("unavailable");
				setErrorText(code === "SESSION_PAUSED" ? t("cloudDesktop.error.paused") : t("cloudDesktop.error.notConnected"));
				return;
			}
			if (!res.ok) {
				const retry = desktopFailureRetryable(res.status);
				retryRef.current.notBefore = Date.now() + retryAfterMs(res);
				setRetryToken(retry ? ++retrySeqRef.current : 0);
				setStatus(retry ? "unavailable" : "error");
				setErrorText(t("cloudDesktop.error.statusFailed", { status: res.status }));
				return;
			}
			const stats = (await res.json()) as DesktopStats;
			if (opIdRef.current !== opId) return;
			if (stats.running) {
				connectStream(endpoint.wsUrl);
			} else {
				setCanStart(stats.canStart !== false);
				setStatus("idle");
			}
		} catch (error) {
			if (opIdRef.current !== opId) return;
			setRetryToken(++retrySeqRef.current);
			setStatus("unavailable");
			setErrorText(t("cloudDesktop.error.unreachable"));
		}
	}, [baseUrl, connectStream, orgId, sessionId, t]);

	const handleStart = useCallback(async () => {
		const httpUrl = httpUrlRef.current;
		const wsUrl = wsUrlRef.current;
		if (!httpUrl || !wsUrl) {
			await probeDesktop();
			return;
		}
		const opId = ++opIdRef.current;
		setStatus("starting");
		setErrorText(null);
		try {
			const res = await fetch(`${httpUrl}/start`, { method: "POST" });
			if (opIdRef.current !== opId) return;
			if (!res.ok) {
				// The control plane refuses a viewer with 403. An editor's refusal
				// names its reason in the code: a paused session, or a desktop relay
				// that isn't connected (for example during a deploy).
				const code = await controlPlaneErrorCode(res);
				if (opIdRef.current !== opId) return;
				setStatus("error");
				setErrorText(
					res.status === 403
						? t("cloudDesktop.error.editorsOnly")
						: code === "SESSION_PAUSED"
							? t("cloudDesktop.error.paused")
							: code === "CLOUD_DESKTOP_UNAVAILABLE"
								? t("cloudDesktop.error.tryAgain")
								: t("cloudDesktop.error.startFailed", { status: res.status }),
				);
				return;
			}
			connectStream(wsUrl);
		} catch (error) {
			if (opIdRef.current !== opId) return;
			setStatus("error");
			setErrorText(t("cloudDesktop.error.unreachable"));
		}
	}, [connectStream, probeDesktop, t]);

	const handleScreenshot = useCallback(async () => {
		const httpUrl = httpUrlRef.current;
		if (!httpUrl) return;
		try {
			const res = await fetch(`${httpUrl}/screenshot`);
			if (!res.ok) {
				showGlobalToast(t("browser.screenshotFailed"), undefined, "top-center");
				return;
			}
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `cloud-desktop-${sessionId}.png`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch {
			showGlobalToast(t("browser.screenshotFailed"), undefined, "top-center");
		}
	}, [sessionId, showGlobalToast, t]);

	useEffect(() => {
		if (ended) {
			opIdRef.current += 1;
			releaseHeldInput();
			closeSocket();
			setHolding(false);
			setOwner("none");
			setStatus("ended");
			return;
		}
		void probeDesktop();
		return () => {
			opIdRef.current += 1;
			selectionGenRef.current += 1;
			releaseHeldInput();
			closeSocket();
		};
	}, [closeSocket, ended, probeDesktop, releaseHeldInput]);

	useEffect(() => {
		const onVisibilityChange = () => setDocumentVisible(document.visibilityState !== "hidden");
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => document.removeEventListener("visibilitychange", onVisibilityChange);
	}, []);

	// Switching to another app mid-chord must not leave Ctrl or a mouse
	// button down in the desktop.
	useEffect(() => {
		window.addEventListener("blur", releaseHeldInput);
		return () => window.removeEventListener("blur", releaseHeldInput);
	}, [releaseHeldInput]);

	// Control taken away elsewhere: the host lifts what was held.
	useEffect(() => {
		if (holding) return;
		pressedKeysRef.current.clear();
		pressedButtonsRef.current.clear();
	}, [holding]);

	useEffect(() => {
		if (ended || !detectedRunning || status !== "idle") return;
		if (wsUrlRef.current) {
			connectStream(wsUrlRef.current);
		} else {
			void probeDesktop();
		}
	}, [connectStream, detectedRunning, ended, probeDesktop, status]);

	// The app seeing the desktop running wakes a failed panel once, after any probe in flight and any Retry-After.
	const wakeRef = useRef(false);
	useEffect(() => {
		if (!detectedRunning) return;
		retryRef.current.attempt = 0;
		wakeRef.current = true;
	}, [detectedRunning]);

	useEffect(() => {
		if (status === "connected" || status === "idle") wakeRef.current = false;
		if (!wakeRef.current || ended || !detectedRunning || wsRef.current) return;
		if (status !== "unavailable" && status !== "error") return;
		const timer = window.setTimeout(() => {
			wakeRef.current = false;
			void probeDesktop();
		}, Math.max(0, retryRef.current.notBefore - Date.now()));
		return () => window.clearTimeout(timer);
	}, [detectedRunning, ended, probeDesktop, status]);

	useEffect(() => {
		if (ended || !shown || status !== "unavailable" || retryToken === 0) return;
		const retry = retryRef.current;
		const backoff = Math.min(RETRY_BASE_MS * 2 ** retry.attempt, RETRY_MAX_MS);
		const wait = Math.max(backoff, retry.notBefore - Date.now());
		const timer = window.setTimeout(() => {
			retry.attempt += 1;
			void probeDesktop();
		}, wait);
		return () => window.clearTimeout(timer);
	}, [ended, probeDesktop, retryToken, shown, status]);

	useEffect(() => {
		sendMessage({ type: "visibility", hidden: !shown });
		// Hiding the tab or the window hands control back: a person who can't
		// see the desktop mustn't keep the agent blocked. The host does the same
		// on its side.
		if (!shown && holdingRef.current) {
			releaseControl();
			setHolding(false);
		} else if (!shown) {
			releaseHeldInput();
		}
	}, [releaseControl, releaseHeldInput, sendMessage, shown]);

	// A stream nobody can see for HIDDEN_DISCONNECT_MS is closed, and opened
	// again when it is shown.
	useEffect(() => {
		if (shown) {
			if (closedWhileHiddenRef.current) {
				closedWhileHiddenRef.current = false;
				if (!ended) void probeDesktop();
			}
			return;
		}
		if (status !== "connected" && status !== "connecting") return;
		const timer = window.setTimeout(() => {
			closedWhileHiddenRef.current = true;
			opIdRef.current += 1;
			closeSocket();
			setHolding(false);
			setOwner("none");
			setStatus("loading");
		}, HIDDEN_DISCONNECT_MS);
		return () => window.clearTimeout(timer);
	}, [closeSocket, ended, probeDesktop, shown, status]);

	// Sample FPS and send RTT ping once per second while connected.
	useEffect(() => {
		if (status !== "connected") return;
		const timer = window.setInterval(() => {
			if (Date.now() - lastMessageAtRef.current > DEAD_LINK_MS) {
				pressedKeysRef.current.clear();
				pressedButtonsRef.current.clear();
				closeSocket();
				setHolding(false);
				setOwner("none");
				setRetryToken(++retrySeqRef.current);
				setErrorText(t("cloudDesktop.error.interrupted"));
				setStatus("unavailable");
				return;
			}
			const currentFps = framesThisSecRef.current;
			framesThisSecRef.current = 0;
			setFps(currentFps);
			setFpsSamples((prev) => [...prev.slice(1), currentFps]);
			sendMessage({ type: "ping", ts: performance.now() });
		}, 1000);
		return () => window.clearInterval(timer);
	}, [closeSocket, sendMessage, status, t]);

	// Keep Lock pointer switch synced with browser Pointer Lock state.
	useEffect(() => {
		const onLockChange = () => {
			const locked = document.pointerLockElement === canvasRef.current;
			if (!locked) setLockPointer(false);
		};
		document.addEventListener("pointerlockchange", onLockChange);
		return () => document.removeEventListener("pointerlockchange", onLockChange);
	}, []);

	// Draw the selection overlay box directly onto the aligned overlay canvas
	// so it tracks exact desktop pixels with zero inline layout styles.
	useEffect(() => {
		const overlay = overlayCanvasRef.current;
		if (!overlay) return;
		const ctx = overlay.getContext("2d");
		if (!ctx || typeof ctx.clearRect !== "function") return;
		ctx.clearRect(0, 0, overlay.width, overlay.height);
		const activeRect = selectionRect ?? pendingSelection?.rect ?? null;
		if (!selecting && !activeRect) return;

		if (activeRect && activeRect.width > 0 && activeRect.height > 0) {
			ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
			ctx.fillRect(0, 0, overlay.width, overlay.height);
			ctx.clearRect(activeRect.x, activeRect.y, activeRect.width, activeRect.height);
			// The selection takes the brand accent (DESIGN.md: meaningful selected
			// state), as the canvas view's selected frame does. `--color-accent` is a
			// faint surface wash in some themes, too weak for an outline.
			const accent = getComputedStyle(overlay).getPropertyValue("--color-brand-logo").trim();
			if (accent) ctx.strokeStyle = accent;
			ctx.lineWidth = 2;
			ctx.strokeRect(activeRect.x + 1, activeRect.y + 1, Math.max(0, activeRect.width - 2), Math.max(0, activeRect.height - 2));
		}
	}, [dimensions.height, dimensions.width, pendingSelection, selecting, selectionRect]);

	useEffect(() => {
		if (!attachFeedback) return;
		const timer = window.setTimeout(() => setAttachFeedback(null), 2400);
		return () => window.clearTimeout(timer);
	}, [attachFeedback]);

	const toDesktopCoords = (event: ReactPointerEvent<HTMLCanvasElement> | ReactWheelEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current;
		if (!canvas) return { x: 0, y: 0 };
		const rect = canvas.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
		const x = Math.round(((event.clientX - rect.left) / rect.width) * dimensions.width);
		const y = Math.round(((event.clientY - rect.top) / rect.height) * dimensions.height);
		return {
			x: Math.max(0, Math.min(dimensions.width - 1, x)),
			y: Math.max(0, Math.min(dimensions.height - 1, y)),
		};
	};

	const isPointerLocked = () => Boolean(canvasRef.current && document.pointerLockElement === canvasRef.current);

	const handleToggleLockPointer = (next: boolean) => {
		setLockPointer(next);
		const canvas = canvasRef.current;
		if (next) {
			if (selecting) {
				clearSelection();
				setSelecting(false);
			}
			if (!holding && canControl) {
				sendMessage({ type: "control", action: "take" });
			}
			canvas?.focus();
			void canvas?.requestPointerLock?.();
		} else if (canvas && document.pointerLockElement === canvas) {
			document.exitPointerLock?.();
		}
	};

	const cycleHudCorner = () => {
		setHudCorner((prev) => HUD_CORNER_ORDER[(HUD_CORNER_ORDER.indexOf(prev) + 1) % HUD_CORNER_ORDER.length]);
	};

	const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
		if (selecting) {
			if (!dragStart) return;
			const pt = toDesktopCoords(event);
			setSelectionRect(normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y));
			return;
		}
		if (!holding) return;
		if (isPointerLocked()) {
			sendMessage({ type: "pointer", kind: "move_rel", x: Math.round(event.movementX), y: Math.round(event.movementY) });
			return;
		}
		sendMessage({ type: "pointer", kind: "move", ...toDesktopCoords(event) });
	};

	const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
		if (selecting) {
			event.preventDefault();
			selectionGenRef.current += 1;
			const pt = toDesktopCoords(event);
			setPendingSelection(null);
			setDragStart(pt);
			setSelectionRect({ x: pt.x, y: pt.y, width: 0, height: 0 });
			event.currentTarget.setPointerCapture?.(event.pointerId);
			return;
		}
		if (!holding) return;
		event.preventDefault();
		canvasRef.current?.focus();
		if (lockPointer && !isPointerLocked()) {
			void canvasRef.current?.requestPointerLock?.();
		} else {
			event.currentTarget.setPointerCapture?.(event.pointerId);
		}
		pressedButtonsRef.current.add(event.button + 1);
		if (isPointerLocked()) {
			sendMessage({ type: "pointer", kind: "down_here", button: event.button + 1 });
			return;
		}
		sendMessage({ type: "pointer", kind: "down", button: event.button + 1, ...toDesktopCoords(event) });
	};

	const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
		if (selecting) {
			if (!dragStart) return;
			event.preventDefault();
			event.currentTarget.releasePointerCapture?.(event.pointerId);
			const pt = toDesktopCoords(event);
			const rect = normalizeRect(dragStart.x, dragStart.y, pt.x, pt.y);
			setDragStart(null);
			if (rect.width < MIN_SELECTION_PX || rect.height < MIN_SELECTION_PX) {
				setSelectionRect(null);
				return;
			}
			setSelectionRect(rect);
			const source = canvasRef.current;
			if (source) {
				const gen = ++selectionGenRef.current;
				void cropCanvasRegion(source, rect).then(({ file, previewUrl }) => {
					if (selectionGenRef.current !== gen) return;
					setPendingSelection({ rect, file, previewUrl });
					window.requestAnimationFrame(() => commentInputRef.current?.focus());
				});
			} else {
				setPendingSelection({ rect });
			}
			return;
		}
		if (!holding) return;
		event.preventDefault();
		pressedButtonsRef.current.delete(event.button + 1);
		if (isPointerLocked()) {
			sendMessage({ type: "pointer", kind: "up_here", button: event.button + 1 });
			return;
		}
		sendMessage({ type: "pointer", kind: "up", button: event.button + 1, ...toDesktopCoords(event) });
	};

	const handleLostPointer = () => {
		for (const button of pressedButtonsRef.current) sendMessage({ type: "pointer", kind: "up_here", button });
		pressedButtonsRef.current.clear();
	};

	const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
		if (selecting || !holding) return;
		event.preventDefault();
		const scale = trackpadMode ? 1 : 1.5;
		const deltaX = Math.round(event.deltaX * scale);
		const deltaY = Math.round(event.deltaY * scale);
		if (isPointerLocked()) {
			sendMessage({ type: "pointer", kind: "wheel_here", deltaX, deltaY });
			return;
		}
		sendMessage({ type: "pointer", kind: "wheel", deltaX, deltaY, ...toDesktopCoords(event) });
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
		if (selecting) {
			if (event.key === "Escape") {
				clearSelection();
				setSelecting(false);
			}
			return;
		}
		if (!holding) return;
		event.preventDefault();
		if (event.repeat) return;
		// macOS sends no key-up for a key pressed while Cmd is held, so it is tapped.
		if (event.metaKey && !MODIFIER_KEYS.has(event.key)) {
			sendMessage({ type: "key", key: event.key, down: true });
			sendMessage({ type: "key", key: event.key, down: false });
			return;
		}
		const code = event.code || event.key;
		if (pressedKeysRef.current.has(code)) return;
		pressedKeysRef.current.set(code, event.key);
		sendMessage({ type: "key", key: event.key, down: true });
	};

	const handleKeyUp = (event: ReactKeyboardEvent<HTMLCanvasElement>) => {
		if (selecting || !holding) return;
		event.preventDefault();
		const pressed = pressedKeysRef.current;
		const code = event.code || event.key;
		const key = pressed.get(code);
		if (key === undefined) return;
		pressed.delete(code);
		sendMessage({ type: "key", key, down: false });
		// macOS swallows the key-up of any key pressed while Cmd is held.
		if (key !== "Meta") return;
		for (const [heldCode, heldKey] of pressed) {
			if (MODIFIER_KEYS.has(heldKey)) continue;
			pressed.delete(heldCode);
			sendMessage({ type: "key", key: heldKey, down: false });
		}
	};

	const toggleSelectMode = () => {
		if (selecting) {
			clearSelection();
			setSelecting(false);
			return;
		}
		if (lockPointer && isPointerLocked()) {
			document.exitPointerLock?.();
		}
		setLockPointer(false);
		if (holding) {
			releaseControl();
		}
		clearSelection();
		setSelecting(true);
	};

	const toggleControl = () => {
		if (selecting) {
			clearSelection();
			setSelecting(false);
		}
		if (holding && isPointerLocked()) {
			document.exitPointerLock?.();
			setLockPointer(false);
		}
		if (holding) {
			releaseControl();
		} else {
			sendMessage({ type: "control", action: "take" });
			canvasRef.current?.focus();
		}
	};

	const handleAttachSelection = async () => {
		if (!pendingSelection || !addDesktopAnnotationToChat || attaching) return;
		const gen = selectionGenRef.current;
		const text = formatCloudDesktopAnnotation(pendingSelection.rect, dimensions, commentText);
		setAttachError(null);
		setAttaching(true);
		try {
			const result = await addDesktopAnnotationToChat({ file: pendingSelection.file, text });
			if (selectionGenRef.current !== gen) return;
			if (result.accepted) {
				clearSelection();
				setSelecting(false);
				setAttachFeedback(t("cloudDesktop.annotate.attached"));
			} else {
				const message =
					result.reason === "attachment_limit"
						? t("cloudDesktop.annotate.errorLimit")
						: result.reason === "attachments_blocked"
							? t("cloudDesktop.annotate.errorBlocked")
							: result.reason === "upload_failed"
								? t("cloudDesktop.annotate.errorUpload")
								: t("cloudDesktop.annotate.errorBusy");
				setAttachError(message);
			}
		} finally {
			setAttaching(false);
		}
	};

	const handleCommentKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape") {
			event.preventDefault();
			clearSelection();
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void handleAttachSelection();
		}
	};

	const statusLabel =
		status === "ended"
			? t("cloudDesktop.status.ended")
			: status === "connected"
				? holding
					? t("cloudDesktop.status.controlling")
					: owner === "person"
						? holder ? t("cloudDesktop.status.personControls", { name: holder.name }) : t("cloudDesktop.status.otherViewer")
						: t("cloudDesktop.status.viewOnly")
				: status === "starting"
					? t("cloudDesktop.status.starting")
					: status === "connecting"
						? t("cloudDesktop.status.connecting")
						: status === "idle"
							? t("cloudDesktop.status.dormant")
							: t("cloudDesktop.status.offline");

	const hudCornerClass =
		hudCorner === "top-left"
			? "top-3 left-3"
			: hudCorner === "bottom-left"
				? "bottom-3 left-3"
				: hudCorner === "bottom-right"
					? "bottom-3 right-3"
					: "top-3 right-3";

	return (
		<div className="flex h-full min-h-0 flex-col bg-background" data-testid="cloud-desktop-panel">
			<div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-3 py-2" data-testid="cloud-desktop-header">
				<Monitor aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="text-xs font-medium text-foreground">{t("cloudDesktop.title")}</span>
				<span className="rounded-full bg-muted px-2 py-0.5 text-caption text-muted-foreground" data-testid="cloud-desktop-status">
					{holder ? <span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-(--person-color)" style={{ "--person-color": holder.color } as CSSProperties} /> : null}
					{statusLabel}
				</span>
				{status === "connected" ? (
					<span className="text-caption tabular-nums text-passive">
						{dimensions.width}×{dimensions.height}
					</span>
				) : null}
				{attachFeedback ? (
					<span className="text-caption text-success" data-testid="cloud-desktop-attached-feedback">
						{attachFeedback}
					</span>
				) : null}
				{status === "connected" ? (
					<div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2" data-testid="cloud-desktop-toolbar">
						<Tooltip>
							<TooltipTrigger asChild>
								<Button aria-label={t("cloudDesktop.refreshFrame")} onClick={() => sendMessage({ type: "refresh" })} size="icon-sm" type="button" variant="ghost">
									<RefreshCw aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("cloudDesktop.refreshFrame")}</TooltipContent>
						</Tooltip>
						{/* Screenshot downloads are editors-only on the control plane; a
						    read-only viewer (canControl false) watches live only. */}
						{canControl ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button aria-label={t("cloudDesktop.downloadScreenshot")} data-testid="cloud-desktop-screenshot-btn" onClick={() => void handleScreenshot()} size="icon-sm" type="button" variant="ghost">
										<Camera aria-hidden="true" className="size-icon-sm" />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{t("cloudDesktop.downloadScreenshot")}</TooltipContent>
							</Tooltip>
						) : null}
						<Button
							data-testid="cloud-desktop-select-btn"
							onClick={toggleSelectMode}
							size="sm"
							type="button"
							variant={selecting ? "secondary" : "ghost"}
						>
							<ScanSearch aria-hidden="true" className="size-icon-sm" />
							{selecting ? t("cloudDesktop.annotate.cancelSelect") : t("cloudDesktop.annotate.selectArea")}
						</Button>
						<Button
							data-testid="cloud-desktop-control-btn"
							disabled={!canControl || (owner === "person" && !holding)}
							onClick={toggleControl}
							size="sm"
							type="button"
							variant={holding ? "secondary" : "primary"}
						>
							<Hand aria-hidden="true" className="size-icon-sm" />
							{holding ? t("cloudDesktop.giveBack") : t("cloudDesktop.takeControl")}
						</Button>
					</div>
				) : null}
			</div>

			{status === "connected" && holding ? (
				<div className="flex shrink-0 items-start gap-1.5 border-b border-border bg-warning/10 px-3 py-1.5 text-xs text-warning" data-testid="cloud-desktop-control-warning" role="status">
					<TriangleAlert aria-hidden="true" className="mt-0.5 size-icon-xs shrink-0" />
					<span>{t("cloudDesktop.controlWarning")}</span>
				</div>
			) : null}

			{status === "connected" && selecting && !pendingSelection ? (
				<div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted px-3 py-1.5 text-xs text-muted-foreground" data-testid="cloud-desktop-select-hint">
					<span>{t("cloudDesktop.annotate.hint")}</span>
					{selectionRect && selectionRect.width >= MIN_SELECTION_PX && selectionRect.height >= MIN_SELECTION_PX ? (
						<span className="tabular-nums text-foreground">
							{selectionRect.x}, {selectionRect.y} · {selectionRect.width}×{selectionRect.height}
						</span>
					) : null}
				</div>
			) : null}

			<div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3">
				{status === "connected" ? (
					<>
						<div className="relative flex min-h-0 min-w-0 max-h-full max-w-full items-center justify-center">
							<canvas
								aria-label={t("cloudDesktop.screenAria")}
								className={cn(
									"block h-auto w-auto max-h-full max-w-full rounded-md border border-border bg-surface object-contain outline-none",
									selecting && "cursor-crosshair",
								)}
								data-testid="cloud-desktop-canvas"
								onBlur={releaseHeldInput}
								onContextMenu={(event) => { if (holding || selecting) event.preventDefault(); }}
								onKeyDown={handleKeyDown}
								onKeyUp={handleKeyUp}
								onPointerDown={handlePointerDown}
								onPointerMove={handlePointerMove}
								onLostPointerCapture={handleLostPointer}
								onPointerCancel={handleLostPointer}
								onPointerUp={handlePointerUp}
								onWheel={handleWheel}
								ref={bindCanvasRef}
								tabIndex={0}
							/>
							<canvas
								aria-hidden="true"
								className="pointer-events-none absolute inset-0 size-full rounded-md object-contain"
								height={dimensions.height}
								ref={overlayCanvasRef}
								width={dimensions.width}
							/>
							{holder && pointer ? <SharedPointer down={pointer.down} left={pointer.x / dimensions.width} person={holder} top={pointer.y / dimensions.height} /> : null}
						</div>

						<div className={cn("absolute z-10 flex items-start gap-2", hudCornerClass)} data-testid="cloud-desktop-hud">
							{showStats ? (
								<>
									<div className="flex flex-col gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 shadow-sm" data-testid="cloud-desktop-fps-card">
										<div className="flex items-center justify-between gap-3">
											<span className="text-caption text-muted-foreground">{t("cloudDesktop.stats.fps")}</span>
											<span className="text-caption tabular-nums text-foreground" data-testid="cloud-desktop-fps-value">
												{t("cloudDesktop.stats.fpsValue", { value: fps })}
											</span>
										</div>
										<Sparkline minCeiling={15} samples={fpsSamples} />
									</div>

									<div className="flex flex-col gap-1 rounded-lg border border-border bg-surface px-2.5 py-1.5 shadow-sm" data-testid="cloud-desktop-ping-card">
										<div className="flex items-center justify-between gap-3">
											<span className="text-caption text-muted-foreground">{t("cloudDesktop.stats.ping")}</span>
											<span className="text-caption tabular-nums text-foreground" data-testid="cloud-desktop-ping-value">
												{pingMs === null
													? t("cloudDesktop.stats.pingEmpty")
													: t("cloudDesktop.stats.pingValue", { value: pingMs })}
											</span>
										</div>
										<Sparkline minCeiling={50} samples={pingSamples} />
									</div>
								</>
							) : null}

							<div className="flex items-center gap-1 rounded-lg border border-border bg-surface py-1 pr-1 pl-2.5 shadow-sm" data-testid="cloud-desktop-live-pill">
								<span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
								<span className="pr-1 text-xs font-medium text-foreground">{t("cloudDesktop.live")}</span>
								<Popover>
									<PopoverTrigger asChild>
										<Button
											aria-label={t("cloudDesktop.controls.openMenu")}
											data-testid="cloud-desktop-controls-btn"
											size="icon-sm"
											type="button"
											variant="ghost"
										>
											<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
										</Button>
									</PopoverTrigger>
									<PopoverContent align="end" className="w-60" data-testid="cloud-desktop-controls-menu">
										<div className="flex flex-col gap-0.5">
											<div className="flex items-center justify-between gap-2 rounded-sm px-2 py-1.5">
												<div className="flex items-center gap-2.5">
													<Hand aria-hidden="true" className="size-icon-sm text-muted-foreground" />
													<span className="text-control text-foreground">{t("cloudDesktop.controls.trackpadMode")}</span>
												</div>
												<Switch
													aria-label={t("cloudDesktop.controls.trackpadMode")}
													checked={trackpadMode}
													data-testid="cloud-desktop-trackpad-switch"
													onCheckedChange={setTrackpadMode}
												/>
											</div>

											<div className="flex items-center justify-between gap-2 rounded-sm px-2 py-1.5">
												<div className="flex items-center gap-2.5">
													<MousePointer2 aria-hidden="true" className="size-icon-sm text-muted-foreground" />
													<span className="text-control text-foreground">{t("cloudDesktop.controls.lockPointer")}</span>
												</div>
												<Switch
													aria-label={t("cloudDesktop.controls.lockPointer")}
													checked={lockPointer}
													data-testid="cloud-desktop-lock-pointer-switch"
													disabled={!canControl}
													onCheckedChange={handleToggleLockPointer}
												/>
											</div>

											<div className="flex items-center justify-between gap-2 rounded-sm px-2 py-1.5">
												<div className="flex items-center gap-2.5">
													<ChartBar aria-hidden="true" className="size-icon-sm text-muted-foreground" />
													<span className="text-control text-foreground">{t("cloudDesktop.controls.showStats")}</span>
												</div>
												<Switch
													aria-label={t("cloudDesktop.controls.showStats")}
													checked={showStats}
													data-testid="cloud-desktop-show-stats-switch"
													onCheckedChange={setShowStats}
												/>
											</div>

											<Tooltip>
												<TooltipTrigger asChild>
													<div className="flex items-center gap-2.5 rounded-sm px-2 py-1.5">
														<VolumeX aria-hidden="true" className="size-icon-sm text-passive" />
														<span className="text-control text-passive">{t("cloudDesktop.controls.unmute")}</span>
													</div>
												</TooltipTrigger>
												<TooltipContent>{t("cloudDesktop.controls.audioUnavailable")}</TooltipContent>
											</Tooltip>
										</div>
									</PopoverContent>
								</Popover>

								<Tooltip>
									<TooltipTrigger asChild>
										<Button
											aria-label={t("cloudDesktop.controls.moveOverlay")}
											data-testid="cloud-desktop-move-hud-btn"
											onClick={cycleHudCorner}
											size="icon-sm"
											type="button"
											variant="ghost"
										>
											<GripVertical aria-hidden="true" className="size-icon-sm text-muted-foreground" />
										</Button>
									</TooltipTrigger>
									<TooltipContent>{t("cloudDesktop.controls.moveOverlay")}</TooltipContent>
								</Tooltip>
							</div>
						</div>
					</>
				) : status === "idle" ? (
					<div className="flex max-w-xs flex-col items-center gap-3 text-center">
						<Monitor aria-hidden="true" className="size-icon-lg text-muted-foreground" />
						<p className="text-sm font-medium text-foreground">{t("cloudDesktop.idleTitle")}</p>
						<p className="text-xs text-muted-foreground">{canStart ? t("cloudDesktop.idleBody") : t("cloudDesktop.error.editorsOnly")}</p>
						<Button data-testid="cloud-desktop-start-btn" disabled={!canStart} onClick={() => void handleStart()} size="sm" type="button">
							<Play aria-hidden="true" className="size-icon-sm" />
							{t("cloudDesktop.startDesktop")}
						</Button>
					</div>
				) : status === "loading" || status === "starting" || status === "connecting" ? (
					<div className="flex flex-col items-center gap-2 text-center">
						<LoaderCircle aria-hidden="true" className="size-icon-md animate-spin text-muted-foreground" />
						<p className="text-xs text-muted-foreground">{statusLabel}</p>
					</div>
				) : status === "ended" ? (
					<div className="flex max-w-xs flex-col items-center gap-3 text-center" data-testid="cloud-desktop-ended">
						<Monitor aria-hidden="true" className="size-icon-lg text-muted-foreground" />
						<p className="text-xs text-muted-foreground">{t("cloudDesktop.error.sessionEnded")}</p>
					</div>
				) : (
					<div className="flex max-w-xs flex-col items-center gap-3 text-center">
						<CircleAlert aria-hidden="true" className="size-icon-lg text-muted-foreground" />
						<p className="text-xs text-muted-foreground">{errorText ?? t("cloudDesktop.error.unavailable")}</p>
						<Button onClick={() => void probeDesktop()} size="sm" type="button" variant="secondary">
							<RefreshCw aria-hidden="true" className="size-icon-sm" />
							{t("cloudDesktop.retry")}
						</Button>
					</div>
				)}
			</div>

			{status === "connected" && pendingSelection ? (
				<div className="shrink-0 border-t border-border bg-surface p-3" data-testid="cloud-desktop-comment-composer">
					<div className="mb-2 flex items-center justify-between gap-2">
						<div className="flex items-center gap-2">
							<ScanSearch aria-hidden="true" className="size-icon-sm text-muted-foreground" />
							<span className="text-xs font-medium tabular-nums text-foreground" data-testid="cloud-desktop-selection-coords">
								{pendingSelection.rect.x}, {pendingSelection.rect.y} · {pendingSelection.rect.width}×{pendingSelection.rect.height}
							</span>
						</div>
						<Button aria-label={t("cloudDesktop.annotate.cancel")} onClick={clearSelection} size="icon-sm" type="button" variant="ghost">
							<X aria-hidden="true" className="size-icon-sm" />
						</Button>
					</div>
					<div className="flex items-start gap-3">
						{pendingSelection.previewUrl ? (
							<img
								alt={t("cloudDesktop.annotate.regionAria")}
								className="h-14 w-20 shrink-0 rounded-sm border border-border bg-background object-contain"
								src={pendingSelection.previewUrl}
							/>
						) : null}
						<textarea
							className="min-h-14 flex-1 resize-none rounded-sm border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-passive focus:border-primary focus:outline-none disabled:opacity-50"
							data-testid="cloud-desktop-comment-input"
							disabled={attaching}
							onChange={(event) => setCommentText(event.target.value)}
							onKeyDown={handleCommentKeyDown}
							placeholder={t("cloudDesktop.annotate.placeholder")}
							ref={commentInputRef}
							rows={2}
							value={commentText}
						/>
					</div>
					<div className="mt-2 flex items-center justify-end gap-2">
						{!addDesktopAnnotationToChat ? (
							<span className="mr-auto text-caption text-muted-foreground">{t("cloudDesktop.annotate.chatUnavailable")}</span>
						) : attachError ? (
							<span className="mr-auto text-caption text-destructive" data-testid="cloud-desktop-attach-error">
								{attachError}
							</span>
						) : null}
						<Button onClick={clearSelection} size="sm" type="button" variant="secondary">
							{t("cloudDesktop.annotate.cancel")}
						</Button>
						<Button
							data-testid="cloud-desktop-attach-btn"
							disabled={!addDesktopAnnotationToChat || attaching}
							onClick={() => void handleAttachSelection()}
							size="sm"
							type="button"
							variant="primary"
						>
							<Send aria-hidden="true" className="size-icon-sm" />
							{t("cloudDesktop.annotate.attach")}
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}
