import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearArtifactFrameCache } from "../lib/artifact-frame-cache";
import { ArtifactScrollMemory, ArtifactScrollMemoryContext } from "../lib/artifact-scroll-memory";
import { ArtifactZoomContext, ArtifactZoomController } from "../lib/artifact-zoom";
import { aoBridge } from "../lib/bridge";
import { AppBrowserLinkContext } from "./AppLink";
import { ArtifactPageFrame } from "./ArtifactPageFrame";

const URL_TO_OPEN = "https://example.com/docs";

function frame() {
	return screen.getByTitle("report.html") as HTMLIFrameElement;
}

function post(data: unknown, source: MessageEventSource | null) {
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data, source }));
	});
}

const openLink = (url = URL_TO_OPEN) => ({ jsonrpc: "2.0", id: "ao-link-1", method: "ui/open-link", params: { url } });

describe("ArtifactPageFrame links", () => {
	let open: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		open = vi.spyOn(window, "open").mockReturnValue(null);
	});
	afterEach(() => {
		open.mockRestore();
		vi.unstubAllGlobals();
	});

	it("opens a link the reader clicks in the page in the session's Browser tab", () => {
		const openInAppBrowser = vi.fn();
		render(
			<AppBrowserLinkContext.Provider value={openInAppBrowser}>
				<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />
			</AppBrowserLinkContext.Provider>,
		);
		act(() => frame().focus());
		post(openLink(), frame().contentWindow);
		expect(openInAppBrowser).toHaveBeenCalledWith(URL_TO_OPEN);
		expect(open).not.toHaveBeenCalled();
	});

	it("opens a link in the OS browser where no session is in view", () => {
		render(<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />);
		act(() => frame().focus());
		post(openLink(), frame().contentWindow);
		expect(open).toHaveBeenCalledWith(URL_TO_OPEN, "_blank", "noopener,noreferrer");
	});

	it("ignores a link request the page posts while the reader is not using it", () => {
		render(<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />);
		post(openLink(), frame().contentWindow);
		expect(open).not.toHaveBeenCalled();
	});

	it("ignores a link request without a user gesture", () => {
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false, hasBeenActive: false } });
		render(<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />);
		act(() => frame().focus());
		post(openLink(), frame().contentWindow);
		expect(open).not.toHaveBeenCalled();
	});

	it("ignores link requests from other windows and non-web URLs", () => {
		render(<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />);
		act(() => frame().focus());
		post(openLink(), window);
		post(openLink("javascript:alert(1)"), frame().contentWindow);
		post(openLink("file:///etc/passwd"), frame().contentWindow);
		expect(open).not.toHaveBeenCalled();
	});
});

describe("ArtifactPageFrame scroll", () => {
	it("scrolls a page shown again back to where it was left, and keeps up with where it is scrolled", () => {
		const memory = new ArtifactScrollMemory({ x: 0, y: 640 });
		render(
			<ArtifactScrollMemoryContext.Provider value={memory}>
				<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />
			</ArtifactScrollMemoryContext.Provider>,
		);
		const page = frame().contentWindow!;
		const postMessage = vi.spyOn(page, "postMessage");
		act(() => { frame().dispatchEvent(new Event("load")); });
		expect(postMessage).toHaveBeenLastCalledWith({
			jsonrpc: "2.0",
			method: "ui/notifications/host-context-changed",
			params: { scrollReport: true, scrollTo: { x: 0, y: 640 } },
		}, "*");
		expect(memory.pendingPosition()).toBeUndefined();

		post({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 900 } }, page);
		expect(memory.current()).toEqual({ x: 0, y: 900 });
		// Another window's report, or a malformed one, is not the page's.
		post({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 5 } }, window);
		post({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: "12" } }, page);
		expect(memory.current()).toEqual({ x: 0, y: 900 });

		// A reload of the page (the file rewritten) does not jump back to the old spot.
		act(() => { frame().dispatchEvent(new Event("load")); });
		expect(postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { scrollReport: true } }, "*");
	});

	it("restores zoom then the last reading position on a same-file revision change, and does not restore across a file switch", () => {
		const zoom = new ArtifactZoomController(1.5);
		const memory = new ArtifactScrollMemory();
		const { rerender } = render(
			<ArtifactZoomContext.Provider value={zoom}>
				<ArtifactScrollMemoryContext.Provider value={memory}>
					<ArtifactPageFrame revision="v1" src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />
				</ArtifactScrollMemoryContext.Provider>
			</ArtifactZoomContext.Provider>,
		);
		const firstWindow = frame().contentWindow!;
		act(() => { frame().dispatchEvent(new Event("load")); });
		post({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 720 } }, firstWindow);
		expect(memory.current()).toEqual({ x: 0, y: 720 });

		rerender(
			<ArtifactZoomContext.Provider value={zoom}>
				<ArtifactScrollMemoryContext.Provider value={memory}>
					<ArtifactPageFrame revision="v2" src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />
				</ArtifactScrollMemoryContext.Provider>
			</ArtifactZoomContext.Provider>,
		);
		expect(memory.pendingPosition()).toEqual({ x: 0, y: 720 });
		const secondFrame = frame();
		const secondPostMessage = vi.spyOn(secondFrame.contentWindow!, "postMessage");
		act(() => { secondFrame.dispatchEvent(new Event("load")); });
		const messages = secondPostMessage.mock.calls.map(([data]) => data as { params?: Record<string, unknown> });
		const zoomIndex = messages.findIndex((msg) => msg.params?.zoom === 1.5);
		const scrollIndex = messages.findIndex((msg) => msg.params?.scrollReport === true);
		expect(zoomIndex).toBeGreaterThanOrEqual(0);
		expect(scrollIndex).toBeGreaterThan(zoomIndex);
		expect(messages[scrollIndex]?.params?.scrollTo).toEqual({ x: 0, y: 720 });
		expect(memory.pendingPosition()).toBeUndefined();

		memory.clear();
		rerender(
			<ArtifactZoomContext.Provider value={zoom}>
				<ArtifactScrollMemoryContext.Provider value={memory}>
					<ArtifactPageFrame revision="v1" src="http://ao-inline-artifact.sess-1.localhost/other.html" title="other.html" />
				</ArtifactScrollMemoryContext.Provider>
			</ArtifactZoomContext.Provider>,
		);
		const otherFrame = screen.getByTitle("other.html") as HTMLIFrameElement;
		const otherPostMessage = vi.spyOn(otherFrame.contentWindow!, "postMessage");
		act(() => { otherFrame.dispatchEvent(new Event("load")); });
		expect(otherPostMessage).toHaveBeenLastCalledWith({
			jsonrpc: "2.0",
			method: "ui/notifications/host-context-changed",
			params: { scrollReport: true },
		}, "*");
	});

	it("asks for no scroll reports where no scroll is kept", () => {
		render(
			<ArtifactZoomContext.Provider value={new ArtifactZoomController()}>
				<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />
			</ArtifactZoomContext.Provider>,
		);
		const postMessage = vi.spyOn(frame().contentWindow!, "postMessage");
		act(() => { frame().dispatchEvent(new Event("load")); });
		expect(postMessage).toHaveBeenCalled();
		for (const [message] of postMessage.mock.calls) {
			expect((message as { params?: object }).params).not.toHaveProperty("scrollReport");
		}
	});
});

describe("ArtifactPageFrame clipboard", () => {
	let writeText: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
	});

	afterEach(() => {
		writeText.mockRestore();
		vi.unstubAllGlobals();
	});

	it("delegates clipboard-write permission and fulfills guarded ao/clipboard-write fallback requests", async () => {
		render(<ArtifactPageFrame src="http://ao-inline-artifact.sess-1.localhost/report.html" title="report.html" />);
		const iframe = frame();
		expect(iframe).toHaveAttribute("allow", "clipboard-write");
		const reply = vi.spyOn(iframe.contentWindow!, "postMessage");

		// Denied when frame is not focused.
		post({ jsonrpc: "2.0", id: "ao-copy-1", method: "ao/clipboard-write", params: { text: "secret" } }, iframe.contentWindow);
		expect(writeText).not.toHaveBeenCalled();
		expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-1", error: { code: -32000, message: "Clipboard write denied" } }, "*");

		// Granted when focused with active user gesture and window focus.
		act(() => iframe.focus());
		post({ jsonrpc: "2.0", id: "ao-copy-2", method: "ao/clipboard-write", params: { text: "turn=45" } }, iframe.contentWindow);
		await waitFor(() => expect(writeText).toHaveBeenCalledWith("turn=45"));
		expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-2", result: {} }, "*");

		// Denied when the window no longer has system focus.
		const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
		try {
			post({ jsonrpc: "2.0", id: "ao-copy-3", method: "ao/clipboard-write", params: { text: "bg" } }, iframe.contentWindow);
			expect(writeText).toHaveBeenCalledTimes(1);
			expect(reply).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "ao-copy-3", error: { code: -32000, message: "Clipboard write denied" } }, "*");
		} finally {
			hasFocus.mockRestore();
		}
	});
});

describe("ArtifactPageFrame persistence", () => {
	const elementProto = Element.prototype as unknown as { moveBefore?: (node: Node, child: Node | null) => void };
	const originalMoveBefore = elementProto.moveBefore;

	beforeEach(() => {
		elementProto.moveBefore = function (this: Element, node: Node, child: Node | null) {
			this.insertBefore(node, child);
		};
	});

	afterEach(() => {
		clearArtifactFrameCache();
		if (originalMoveBefore) {
			elementProto.moveBefore = originalMoveBefore;
		} else {
			Reflect.deleteProperty(Element.prototype, "moveBefore");
		}
	});

	it("preserves the same iframe instance across unmount/remount for the same revision and reloads on revision change", () => {
		const first = render(<ArtifactPageFrame revision="v1" src="http://ao-inline-artifact.sess-1.localhost/studio.html" title="studio.html" />);
		const initialFrame = screen.getByTitle("studio.html") as HTMLIFrameElement;
		first.unmount();

		const memory = new ArtifactScrollMemory({ x: 0, y: 200 });
		const second = render(
			<ArtifactScrollMemoryContext.Provider value={memory}>
				<ArtifactPageFrame revision="v1" src="http://ao-inline-artifact.sess-1.localhost/studio.html" title="studio.html" />
			</ArtifactScrollMemoryContext.Provider>,
		);
		const reusedFrame = screen.getByTitle("studio.html") as HTMLIFrameElement;
		expect(reusedFrame).toBe(initialFrame);
		expect(memory.pendingPosition()).toBeUndefined();
		second.unmount();

		render(<ArtifactPageFrame revision="v2" src="http://ao-inline-artifact.sess-1.localhost/studio.html" title="studio.html" />);
		const updatedFrame = screen.getByTitle("studio.html") as HTMLIFrameElement;
		expect(updatedFrame).not.toBe(initialFrame);
	});
});
