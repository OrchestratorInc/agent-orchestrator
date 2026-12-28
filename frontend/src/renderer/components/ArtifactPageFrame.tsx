import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { acquireArtifactFrame, commitArtifactFramesInside, type ArtifactFrameOwner } from "../lib/artifact-frame-cache";
import { useArtifactScrollMemory } from "../lib/artifact-scroll-memory";
import { useArtifactZoomTarget, wheelZoomFactor, ZOOM_CONTROLS_REVEAL_PX } from "../lib/artifact-zoom";
import { aoBridge } from "../lib/bridge";
import { handleRenderClipboardWrite, readRenderLinkRequest } from "../lib/render-frame";
import { AppBrowserLinkContext } from "./AppLink";

type ZoomRequest = { action?: unknown; deltaMode?: unknown; deltaY?: unknown; reveal?: unknown; x?: unknown; y?: unknown };

function readZoomRequest(data: unknown): ZoomRequest | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const message = data as Record<string, unknown>;
	if (message.jsonrpc !== "2.0" || message.method !== "ao/zoom") return undefined;
	return typeof message.params === "object" && message.params !== null ? message.params as ZoomRequest : undefined;
}

/** Where the page reports it is scrolled (`ao/scroll`), if the message is one. */
function readScrollReport(data: unknown): { x: number; y: number } | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const message = data as Record<string, unknown>;
	if (message.jsonrpc !== "2.0" || message.method !== "ao/scroll") return undefined;
	const params = message.params as Record<string, unknown> | null | undefined;
	const x = params?.x, y = params?.y;
	return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
}

/**
 * An HTML artifact on its isolated inline origin. The page is cross-origin, so
 * its pinch and zoom keys reach the viewer through the render bootstrap
 * (render_bootstrap.js), and the viewer's zoom goes back to it to apply as
 * browser zoom, around the pinch point. The page also reports the pointer
 * nearing its bottom edge, where the zoom controls float, to bring them back.
 * A link the reader clicks in the page is cancelled there and handed to the
 * viewer, which opens it in the session's Browser tab, as other links in a
 * session do, or in the OS browser where no session is in view. In the
 * artifact viewer the page reports where it is scrolled, and a page shown
 * again (on a return to its session or tab) is scrolled back there.
 */
export function ArtifactPageFrame({ src, title, revision = "", owner, className = "absolute inset-0 h-full w-full border-0 bg-background" }: { src: string; title: string; revision?: string; owner?: ArtifactFrameOwner; className?: string }) {
	const slotRef = useRef<HTMLDivElement>(null);
	const [frameState, setFrameState] = useState<{ frame: HTMLIFrameElement; reused: boolean } | null>(null);
	const frame = frameState?.frame ?? null;
	const reused = frameState?.reused ?? false;
	const titleRef = useRef(title);
	titleRef.current = title;
	const classNameRef = useRef(className);
	classNameRef.current = className;
	const ownerRef = useRef(owner);
	ownerRef.current = owner;
	const { controller } = useArtifactZoomTarget();
	const scrollMemory = useArtifactScrollMemory();
	const scrollMemoryRef = useRef(scrollMemory);
	scrollMemoryRef.current = scrollMemory;
	const previousTargetRef = useRef<{ src: string; revision: string } | null>(null);
	const openInAppBrowser = useContext(AppBrowserLinkContext);
	const openInAppBrowserRef = useRef(openInAppBrowser);
	openInAppBrowserRef.current = openInAppBrowser;

	useLayoutEffect(() => {
		const slot = slotRef.current;
		if (!slot) return;
		const previous = previousTargetRef.current;
		if (previous && previous.src === src && previous.revision !== revision) {
			// Pixel offset is clamped and retried for 3 s by render_bootstrap.js if the new revision changes height.
			scrollMemoryRef.current?.restoreCurrent();
		}
		previousTargetRef.current = { src, revision };
		const acquired = acquireArtifactFrame(slot, {
			key: `${src}\n${revision}`,
			group: src,
			src,
			title: titleRef.current,
			className: classNameRef.current,
			sandbox: "allow-scripts allow-forms allow-same-origin",
			allow: "clipboard-write",
			owner: ownerRef.current,
		});
		setFrameState({ frame: acquired.frame, reused: acquired.reused });
		return () => {
			acquired.release();
		};
	}, [src, revision]);

	useLayoutEffect(() => {
		if (!frame) return;
		frame.title = title;
		frame.className = className;
	}, [frame, title, className]);

	useEffect(() => {
		if (slotRef.current) commitArtifactFramesInside(slotRef.current);
	}, [frame]);

	useEffect(() => {
		if (!frame) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const active = document.activeElement === frame && navigator.userActivation?.isActive !== false;
			if (handleRenderClipboardWrite(event.data, frame, active && document.hasFocus(), (text) => aoBridge.clipboard.writeText(text))) return;
			const url = readRenderLinkRequest(event.data);
			if (!url || !active) return;
			if (openInAppBrowserRef.current) openInAppBrowserRef.current(url);
			else window.open(url, "_blank", "noopener,noreferrer");
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [frame]);

	useEffect(() => {
		if (!frame || !controller) return;
		const send = (anchor?: { clientX: number; clientY: number }) => {
			const rect = frame.getBoundingClientRect();
			frame.contentWindow?.postMessage({
				jsonrpc: "2.0",
				method: "ui/notifications/host-context-changed",
				params: {
					zoomable: true,
					zoomRevealPx: ZOOM_CONTROLS_REVEAL_PX,
					zoom: controller.getZoom(),
					...(anchor ? { zoomAnchor: { x: anchor.clientX - rect.left, y: anchor.clientY - rect.top } } : {}),
				},
			}, "*");
		};
		const onLoad = () => send();
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const request = readZoomRequest(event.data);
			if (!request) return;
			if (request.reveal === true) controller.reveal();
			else if (request.action === "in") controller.step(1);
			else if (request.action === "out") controller.step(-1);
			else if (request.action === "reset") controller.reset();
			else if (typeof request.deltaY === "number" && typeof request.x === "number" && typeof request.y === "number") {
				const rect = frame.getBoundingClientRect();
				controller.zoomBy(
					wheelZoomFactor({ deltaY: request.deltaY, deltaMode: request.deltaMode === 1 ? 1 : 0 }),
					{ clientX: rect.left + request.x, clientY: rect.top + request.y },
				);
			}
		};
		const unsubscribe = controller.subscribe(() => send(controller.takeAnchor()));
		frame.addEventListener("load", onLoad);
		window.addEventListener("message", onMessage);
		send();
		return () => {
			unsubscribe();
			frame.removeEventListener("load", onLoad);
			window.removeEventListener("message", onMessage);
		};
	}, [controller, frame]);

	useEffect(() => {
		if (!frame || !scrollMemory) return;
		const sendScroll = (restore: boolean) => {
			const scrollTo = restore ? scrollMemory.pendingPosition() : undefined;
			scrollMemory.settle();
			frame.contentWindow?.postMessage({
				jsonrpc: "2.0",
				method: "ui/notifications/host-context-changed",
				params: { scrollReport: true, ...(scrollTo ? { scrollTo } : {}) },
			}, "*");
		};
		const onLoad = () => sendScroll(true);
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const position = readScrollReport(event.data);
			if (position) scrollMemory.record(position);
		};
		frame.addEventListener("load", onLoad);
		window.addEventListener("message", onMessage);
		if (reused) sendScroll(false);
		return () => {
			frame.removeEventListener("load", onLoad);
			window.removeEventListener("message", onMessage);
		};
	}, [frame, reused, scrollMemory]);

	return <div className="contents" ref={slotRef} />;
}
