import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { DesktopKeys, desktopPoint, readDesktopFrame } from "../lib/desktop-stream";

const RECONNECT_MS = 1_000;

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
	const socketRef = useRef<WebSocket | null>(null);
	const keysRef = useRef(new DesktopKeys());
	const buttonsRef = useRef(new Set<number>());
	const [shown, setShown] = useState(false);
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

	useEffect(() => {
		let ended = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const again = () => {
			if (ended) return;
			socketRef.current = null;
			setShown(false);
			retry = setTimeout(() => void connect(), RECONNECT_MS);
		};
		const connect = async () => {
			const endpoint = await aoBridge.cloudCp.desktopEndpoint(baseUrl, orgId, sessionId).catch(() => null);
			if (ended) return;
			if (!endpoint) return again();
			const socket = new WebSocket(`${endpoint.signInWsUrl}${encodeURIComponent(signInId)}`);
			socket.binaryType = "arraybuffer";
			socketRef.current = socket;
			let drawn = Promise.resolve();
			socket.onopen = () => {
				keysRef.current.forget();
				buttonsRef.current.clear();
				send({ type: "control", action: "take" });
				canvasRef.current?.focus();
			};
			socket.onmessage = (event) => {
				if (typeof event.data === "string") {
					try {
						const message = JSON.parse(event.data) as { type?: string; address?: unknown };
						if (message.type === "page" && typeof message.address === "string") onPageRef.current(message.address);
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
				aria-describedby={hintId}
				aria-label={t("signIns.window.screen")}
				className="block h-auto max-h-full w-auto max-w-full object-contain outline-none"
				data-testid="sign-in-screen"
				width={1280}
				height={800}
				tabIndex={0}
				onBlur={release}
				onContextMenu={(event) => event.preventDefault()}
				onKeyDown={(event) => {
					event.stopPropagation();
					if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
					event.preventDefault();
					if (event.key === "F6") {
						release();
						onLeave();
						return;
					}
					if (!keysRef.current.type(event, send)) keysRef.current.down(event, send);
				}}
				onKeyUp={(event) => {
					event.preventDefault();
					keysRef.current.up(event, send);
				}}
				onPaste={(event) => {
					event.preventDefault();
					release();
					const text = event.clipboardData.getData("text/plain");
					if (text) send({ type: "paste", text });
				}}
				onPointerDown={(event) => {
					event.preventDefault();
					canvasRef.current?.focus();
					event.currentTarget.setPointerCapture?.(event.pointerId);
					buttonsRef.current.add(event.button + 1);
					send({ type: "pointer", kind: "down", button: event.button + 1, ...at(event) });
				}}
				onPointerMove={(event) => send({ type: "pointer", kind: "move", ...at(event) })}
				onPointerUp={(event) => {
					buttonsRef.current.delete(event.button + 1);
					send({ type: "pointer", kind: "up", button: event.button + 1, ...at(event) });
				}}
				onPointerCancel={release}
				onWheel={(event) => send({ type: "pointer", kind: "wheel", deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY), ...at(event) })}
			/>
			{shown ? null : <p role="status" className="absolute text-sm text-muted-foreground">{t("signIns.window.connecting")}</p>}
		</div>
	);
}
