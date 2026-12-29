import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { DEAD_LINK_MS, DesktopKeys, desktopPoint, readDesktopFrame, RETRY_BASE_MS, RETRY_MAX_MS } from "../lib/desktop-stream";

const PING_MS = 1_000;
/** The machine takes control back after two minutes without input, so after half of that it is taken again first. */
const CONTROL_SURE_MS = 60_000;

/** The live screen of a sign-in's private window. Nothing typed here is kept, logged or shown elsewhere in the app. */
export function SignInScreen({ baseUrl, orgId, sessionId, signInId, hintId, onLeave, onPage, onShown }: {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	signInId: string;
	hintId: string;
	onLeave: () => void;
	/** The address of the page open in the window, "" when it shows none. */
	onPage: (address: string) => void;
	onShown: (shown: boolean) => void;
}) {
	const { t } = useTranslation();
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const accentRef = useRef(false);
	const holdingRef = useRef(false);
	const lastInputRef = useRef(0);
	const socketRef = useRef<WebSocket | null>(null);
	const keysRef = useRef(new DesktopKeys());
	const buttonsRef = useRef(new Set<number>());
	const [shown, setShown] = useState(false);
	const [paused, setPaused] = useState(false);
	const onPageRef = useRef(onPage);
	onPageRef.current = onPage;
	const onShownRef = useRef(onShown);
	onShownRef.current = onShown;
	useEffect(() => onShownRef.current(shown), [shown]);

	const send = useCallback((message: Record<string, unknown>) => {
		const socket = socketRef.current;
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	}, []);
	const release = useCallback(() => {
		keysRef.current.release(send);
		for (const button of buttonsRef.current) send({ type: "pointer", kind: "up_here", button });
		buttonsRef.current.clear();
	}, [send]);
	const input = useCallback((message: Record<string, unknown>) => {
		const now = Date.now();
		if (!holdingRef.current || now - lastInputRef.current > CONTROL_SURE_MS) send({ type: "control", action: "take" });
		lastInputRef.current = now;
		send(message);
	}, [send]);
	const point = (message: Record<string, unknown>) => {
		if (!holdingRef.current) return;
		if (Date.now() - lastInputRef.current <= CONTROL_SURE_MS) lastInputRef.current = Date.now();
		send(message);
	};
	/** Sends what an accent key, an input method or the emoji picker composed. */
	const sendComposed = () => {
		const field = inputRef.current;
		const text = field?.value;
		if (!field || !text) return;
		field.value = "";
		accentRef.current = false;
		keysRef.current.text(text, input);
	};

	useEffect(() => {
		let ended = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let retake: ReturnType<typeof setTimeout> | undefined;
		let attempt = 0;
		let unansweredSince: number | undefined;
		const again = () => {
			if (ended) return;
			clearTimeout(retake);
			socketRef.current = null;
			holdingRef.current = false;
			setShown(false);
			setPaused(false);
			retry = setTimeout(() => void connect(), Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS));
			attempt += 1;
		};
		const ping = setInterval(() => {
			const socket = socketRef.current;
			if (socket?.readyState !== WebSocket.OPEN) return;
			if (unansweredSince !== undefined && Date.now() - unansweredSince > DEAD_LINK_MS) {
				socket.onclose = null;
				socket.close();
				again();
				return;
			}
			unansweredSince ??= Date.now();
			send({ type: "ping", ts: performance.now() });
		}, PING_MS);
		const connect = async () => {
			onPageRef.current("");
			const endpoint = await aoBridge.cloudCp.desktopEndpoint(baseUrl, orgId, sessionId).catch(() => null);
			if (ended) return;
			if (!endpoint) return again();
			const socket = new WebSocket(`${endpoint.signInWsUrl}${encodeURIComponent(signInId)}`);
			socket.binaryType = "arraybuffer";
			socketRef.current = socket;
			let drawn = Promise.resolve();
			unansweredSince = undefined;
			socket.onopen = () => {
				if (socketRef.current !== socket) return;
				keysRef.current.forget();
				buttonsRef.current.clear();
				send({ type: "control", action: "take" });
				inputRef.current?.focus();
			};
			socket.onmessage = (event) => {
				if (socketRef.current !== socket) return;
				attempt = 0;
				unansweredSince = undefined;
				if (typeof event.data === "string") {
					try {
						const message = JSON.parse(event.data) as { type?: string; address?: unknown; holding?: unknown; code?: unknown };
						if (message.type === "page" && typeof message.address === "string") onPageRef.current(message.address);
						if (message.type === "state") {
							const holding = message.holding === true;
							if (holding || holdingRef.current) setPaused(!holding);
							if (holdingRef.current && !holding) {
								keysRef.current.forget();
								buttonsRef.current.clear();
							}
							if (holding && !holdingRef.current) lastInputRef.current = Date.now();
							holdingRef.current = holding;
						}
						if (message.type === "error" && message.code === "CONTROL_BUSY") {
							setPaused(true);
							clearTimeout(retake);
							retake = setTimeout(() => send({ type: "control", action: "take" }), RETRY_BASE_MS);
						}
					} catch {
						// Not a message this app knows.
					}
					return;
				}
				const frame = readDesktopFrame(event.data);
				if (!frame) return;
				drawn = drawn.then(async () => {
					const bitmap = await frame.bitmap;
					const canvas = canvasRef.current;
					if (bitmap && canvas && socketRef.current === socket) {
						if (canvas.width !== frame.fullW || canvas.height !== frame.fullH) {
							canvas.width = frame.fullW;
							canvas.height = frame.fullH;
						}
						canvas.getContext("2d")?.drawImage(bitmap, frame.x, frame.y, frame.w, frame.h);
						setShown(true);
					}
					bitmap?.close();
					send({ type: "ack", seq: frame.seq });
				});
			};
			socket.onclose = again;
		};
		void connect();
		return () => {
			ended = true;
			clearTimeout(retry);
			clearTimeout(retake);
			clearInterval(ping);
			release();
			socketRef.current?.close();
			socketRef.current = null;
		};
	}, [baseUrl, orgId, release, send, sessionId, signInId]);

	useEffect(() => {
		window.addEventListener("blur", release);
		return () => window.removeEventListener("blur", release);
	}, [release]);

	const at = (event: { clientX: number; clientY: number }) => {
		const canvas = canvasRef.current;
		return desktopPoint(canvas, event, canvas?.width ?? 0, canvas?.height ?? 0);
	};

	return (
		<div className="relative flex min-h-0 flex-1 items-center justify-center bg-muted">
			<canvas
				ref={canvasRef}
				className="block h-auto max-h-full w-auto max-w-full object-contain"
				data-testid="sign-in-screen"
				width={1280}
				height={800}
				onContextMenu={(event) => event.preventDefault()}
				onPointerDown={(event) => {
					event.preventDefault();
					inputRef.current?.focus();
					event.currentTarget.setPointerCapture?.(event.pointerId);
					buttonsRef.current.add(event.button + 1);
					input({ type: "pointer", kind: "down", button: event.button + 1, ...at(event) });
				}}
				onPointerMove={(event) => point({ type: "pointer", kind: "move", ...at(event) })}
				onPointerUp={(event) => {
					if (buttonsRef.current.delete(event.button + 1)) send({ type: "pointer", kind: "up", button: event.button + 1, ...at(event) });
				}}
				onPointerCancel={release}
				onWheel={(event) => input({ type: "pointer", kind: "wheel", deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY), ...at(event) })}
			/>
			<textarea
				ref={inputRef}
				aria-describedby={hintId}
				aria-label={t("signIns.window.screen")}
				autoCapitalize="off"
				autoComplete="off"
				autoCorrect="off"
				className="pointer-events-none absolute inset-x-0 bottom-0 h-px resize-none opacity-0 outline-none"
				data-testid="sign-in-keys"
				spellCheck={false}
				onBlur={() => {
					accentRef.current = false;
					release();
				}}
				onCompositionEnd={sendComposed}
				onInput={(event) => {
					if (!(event.nativeEvent as InputEvent).isComposing) sendComposed();
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
					const composing = event.nativeEvent.isComposing || event.key === "Process";
					if (event.key === "Dead" || (composing && event.key !== "Tab" && event.key !== "F6") || (accentRef.current && [...event.key].length === 1)) {
						accentRef.current = event.key === "Dead";
						return;
					}
					event.preventDefault();
					if (event.key === "F6") {
						release();
						onLeave();
						return;
					}
					if (!keysRef.current.type(event, input)) keysRef.current.down(event, input);
				}}
				onKeyUp={(event) => {
					event.preventDefault();
					keysRef.current.up(event, send);
				}}
				onPaste={(event) => {
					event.preventDefault();
					release();
					const text = event.clipboardData.getData("text/plain");
					if (text) input({ type: "paste", text });
				}}
			/>
			{shown && paused ? <p role="status" className="pointer-events-none absolute bottom-3 rounded-md border border-border bg-popover px-3 py-1.5 text-xs text-foreground">{t("signIns.window.paused")}</p> : null}
			{shown ? null : <p role="status" className="absolute text-sm text-muted-foreground">{t("signIns.window.connecting")}</p>}
		</div>
	);
}
