import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "./bridge";
import {
	acquireArtifactFrame,
	clearArtifactFrameCache,
	commitArtifactFramesInside,
	evictArtifactFramesForArtifact,
	evictArtifactFramesForCloud,
	evictArtifactFramesForHost,
	evictArtifactFramesForSession,
	invalidateArtifactFrame,
	invalidateArtifactFrameByName,
	keepArtifactFrameHosts,
	MAX_PARKED_FRAMES,
	moveElement,
	parkArtifactFramesInside,
	PARKED_FRAME_TTL_MS,
} from "./artifact-frame-cache";

type MutableMoveBeforeProto = { moveBefore?: (node: Node, child: Node | null) => void };

describe("artifact-frame-cache", () => {
	const elementProto = Element.prototype as unknown as MutableMoveBeforeProto;
	const originalMoveBefore = elementProto.moveBefore;
	let moveBeforeSpy: ReturnType<typeof vi.fn<(target: Element, node: Node, child: Node | null) => void>>;

	beforeEach(() => {
		moveBeforeSpy = vi.fn<(target: Element, node: Node, child: Node | null) => void>();
		elementProto.moveBefore = function (this: Element, node: Node, child: Node | null) {
			moveBeforeSpy(this, node, child);
			this.insertBefore(node, child);
		};
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		clearArtifactFrameCache();
		document.body.replaceChildren();
		if (originalMoveBefore) {
			elementProto.moveBefore = originalMoveBefore;
		} else {
			Reflect.deleteProperty(Element.prototype, "moveBefore");
		}
	});

	it("parks and reuses an iframe atomically with moveBefore across unmount and remount", () => {
		const slotA = document.createElement("div");
		document.body.append(slotA);
		const first = acquireArtifactFrame(slotA, {
			key: "http://ao-inline-artifact.s1.localhost/app.html\nv1",
			group: "http://ao-inline-artifact.s1.localhost/app.html",
			src: "http://ao-inline-artifact.s1.localhost/app.html",
			title: "app.html",
			className: "h-full w-full",
			sandbox: "allow-scripts allow-same-origin",
			allow: "clipboard-write",
		});
		expect(first.reused).toBe(false);
		expect(slotA.contains(first.frame)).toBe(true);

		first.release();
		expect(slotA.contains(first.frame)).toBe(false);
		expect(first.frame.isConnected).toBe(true);

		const slotB = document.createElement("div");
		document.body.append(slotB);
		const second = acquireArtifactFrame(slotB, {
			key: "http://ao-inline-artifact.s1.localhost/app.html\nv1",
			group: "http://ao-inline-artifact.s1.localhost/app.html",
			src: "http://ao-inline-artifact.s1.localhost/app.html",
			title: "app.html",
			className: "h-full w-full",
			sandbox: "allow-scripts allow-same-origin",
			allow: "clipboard-write",
		});
		expect(second.reused).toBe(true);
		expect(second.frame).toBe(first.frame);
		expect(slotB.contains(second.frame)).toBe(true);
		expect(moveBeforeSpy).toHaveBeenCalled();
	});

	it("parks frames before portal teardown and commits deferred moves once a portal connects", () => {
		const portalA = document.createElement("div");
		const slotA = document.createElement("div");
		portalA.append(slotA);
		document.body.append(portalA);

		const first = acquireArtifactFrame(slotA, {
			key: "k1",
			group: "g1",
			src: "http://ao-inline-artifact.s1.localhost/studio.html",
			title: "studio.html",
			className: "h-full w-full",
			sandbox: "allow-scripts allow-same-origin",
		});

		parkArtifactFramesInside(portalA);
		portalA.remove();
		first.release();
		expect(first.frame.isConnected).toBe(true);

		// Simulate ArtifactViewerFrame mounting children into a detached portal node first.
		const portalB = document.createElement("div");
		const slotB = document.createElement("div");
		portalB.append(slotB);

		const second = acquireArtifactFrame(slotB, {
			key: "k1",
			group: "g1",
			src: "http://ao-inline-artifact.s1.localhost/studio.html",
			title: "studio.html",
			className: "h-full w-full",
			sandbox: "allow-scripts allow-same-origin",
		});
		expect(second.reused).toBe(true);
		expect(second.frame).toBe(first.frame);
		// Still safely connected in the parking dock until portalB connects.
		expect(second.frame.isConnected).toBe(true);
		expect(slotB.contains(second.frame)).toBe(false);

		moveElement(document.body, portalB);
		commitArtifactFramesInside(portalB);
		expect(slotB.contains(second.frame)).toBe(true);
		expect(second.frame.isConnected).toBe(true);
	});

	it("does not steal an active iframe when a second viewer mounts the same key simultaneously", () => {
		const slotA = document.createElement("div");
		const slotB = document.createElement("div");
		document.body.append(slotA, slotB);
		const spec = {
			key: "k1",
			group: "g1",
			src: "http://ao-inline-artifact.s1.localhost/studio.html",
			title: "studio.html",
			className: "h-full w-full",
			sandbox: "allow-scripts allow-same-origin",
		};
		const first = acquireArtifactFrame(slotA, spec);
		const second = acquireArtifactFrame(slotB, spec);
		expect(second.reused).toBe(false);
		expect(second.frame).not.toBe(first.frame);
		expect(slotA.contains(first.frame)).toBe(true);
		expect(slotB.contains(second.frame)).toBe(true);
	});

	it("evicts older parked revisions in the same group and bounds parked frames", () => {
		const slot = document.createElement("div");
		document.body.append(slot);
		const oldFrame = acquireArtifactFrame(slot, {
			key: "same\nv1",
			group: "same",
			src: "http://ao-inline-artifact.s1.localhost/same.html",
			title: "same.html",
			className: "",
			sandbox: "allow-scripts allow-same-origin",
		});
		oldFrame.release();
		expect(oldFrame.frame.isConnected).toBe(true);

		const newFrame = acquireArtifactFrame(slot, {
			key: "same\nv2",
			group: "same",
			src: "http://ao-inline-artifact.s1.localhost/same.html",
			title: "same.html",
			className: "",
			sandbox: "allow-scripts allow-same-origin",
		});
		expect(oldFrame.frame.isConnected).toBe(false);
		newFrame.release();

		const frames: HTMLIFrameElement[] = [];
		for (let i = 0; i < MAX_PARKED_FRAMES + 2; i++) {
			const acquired = acquireArtifactFrame(slot, {
				key: `p-${i}`,
				group: `p-${i}`,
				src: `http://ao-inline-artifact.s1.localhost/p-${i}.html`,
				title: `p-${i}.html`,
				className: "",
				sandbox: "allow-scripts allow-same-origin",
			});
			frames.push(acquired.frame);
			acquired.release();
		}
		expect(frames[0]!.isConnected).toBe(false);
		expect(frames[1]!.isConnected).toBe(false);
		expect(frames.at(-1)!.isConnected).toBe(true);
	});

	it("notifies frames on park/restore, evicts idle parked frames after TTL, and clears by owner", () => {
		vi.useFakeTimers();
		const slot = document.createElement("div");
		document.body.append(slot);
		const first = acquireArtifactFrame(slot, {
			key: "local-1",
			group: "local-1",
			src: "http://ao-inline-artifact.s1.localhost/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-same-origin",
			owner: { sessionId: "s1", path: "a.html" },
		});
		const postMessage = vi.spyOn(first.frame.contentWindow!, "postMessage");
		first.release();
		expect(postMessage).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { parked: true } }, "*");

		vi.advanceTimersByTime(PARKED_FRAME_TTL_MS - 1);
		expect(first.frame.isConnected).toBe(true);
		vi.advanceTimersByTime(1);
		expect(first.frame.isConnected).toBe(false);

		const cloud = acquireArtifactFrame(slot, {
			key: "cloud-1",
			group: "cloud-1",
			src: "https://cp.test/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
			owner: { sessionId: "cs1", path: "a.html", cloud: true },
		});
		const hostA = acquireArtifactFrame(slot, {
			key: "host-a",
			group: "host-a",
			src: "http://host-a.localhost/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
			owner: { sessionId: "hs1", path: "a.html", hostId: "h-a" },
		});
		const hostB = acquireArtifactFrame(slot, {
			key: "host-b",
			group: "host-b",
			src: "http://host-b.localhost/b.html",
			title: "b.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
			owner: { sessionId: "hs2", path: "b.html", hostId: "h-b" },
		});
		const localSession = acquireArtifactFrame(slot, {
			key: "local-s2",
			group: "local-s2",
			src: "http://ao-inline-artifact.s2.localhost/c.html",
			title: "c.html",
			className: "",
			sandbox: "allow-scripts allow-same-origin",
			owner: { sessionId: "s2", path: "c.html" },
		});
		cloud.release();
		hostA.release();
		hostB.release();
		localSession.release();

		evictArtifactFramesForCloud();
		expect(cloud.frame.isConnected).toBe(false);
		expect(hostA.frame.isConnected).toBe(true);

		keepArtifactFrameHosts(["h-a"]);
		expect(hostB.frame.isConnected).toBe(false);
		expect(hostA.frame.isConnected).toBe(true);

		evictArtifactFramesForHost("h-a");
		expect(hostA.frame.isConnected).toBe(false);

		evictArtifactFramesForArtifact("s2", "other.html");
		expect(localSession.frame.isConnected).toBe(true);
		evictArtifactFramesForSession("s2");
		expect(localSession.frame.isConnected).toBe(false);
	});

	it("evicts a parked frame on background cloud navigation without an open viewer and unsubscribes when empty", () => {
		let navListener: ((navigation: { url: string; status: number; frameName?: string }) => void) | undefined;
		const unsubscribe = vi.fn();
		const subscribe = vi.spyOn(aoBridge.cloudArtifact, "onFrameNavigated").mockImplementation((listener) => {
			navListener = listener;
			return unsubscribe;
		});
		const slot = document.createElement("div");
		document.body.append(slot);
		const frameA = acquireArtifactFrame(slot, {
			key: "cloud:s1:a.html:v1",
			group: "cloud:s1:a.html",
			src: "https://cp.test/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		const frameB = acquireArtifactFrame(slot, {
			key: "cloud:s1:b.html:v1",
			group: "cloud:s1:b.html",
			src: "https://cp.test/b.html",
			title: "b.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		expect(subscribe).not.toHaveBeenCalled();

		frameA.release();
		frameB.release();
		expect(subscribe).toHaveBeenCalledTimes(1);

		navListener?.({ url: "https://cp.test/other.html", status: 200, frameName: frameA.frame.name });
		expect(frameA.frame.isConnected).toBe(false);
		expect(frameB.frame.isConnected).toBe(true);
		expect(unsubscribe).not.toHaveBeenCalled();

		const reopenedA = acquireArtifactFrame(slot, {
			key: "cloud:s1:a.html:v1",
			group: "cloud:s1:a.html",
			src: "https://cp.test/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		expect(reopenedA.reused).toBe(false);
		expect(reopenedA.frame).not.toBe(frameA.frame);

		// Reclaiming the last parked frame unsubscribes the cache-level listener.
		const reopenedB = acquireArtifactFrame(slot, {
			key: "cloud:s1:b.html:v1",
			group: "cloud:s1:b.html",
			src: "https://cp.test/b.html",
			title: "b.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		expect(reopenedB.reused).toBe(true);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
	});

	it("drops active or parked entries when invalidated by key or frame name", () => {
		const slot = document.createElement("div");
		document.body.append(slot);
		const first = acquireArtifactFrame(slot, {
			key: "cloud:s1:a.html:v1",
			group: "cloud:s1:a.html",
			src: "https://cp.test/a.html",
			title: "a.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		invalidateArtifactFrame("cloud:s1:a.html:v1");
		first.release();
		expect(first.frame.isConnected).toBe(false);

		const second = acquireArtifactFrame(slot, {
			key: "cloud:s1:b.html:v1",
			group: "cloud:s1:b.html",
			src: "https://cp.test/b.html",
			title: "b.html",
			className: "",
			sandbox: "allow-scripts allow-forms",
		});
		second.release();
		expect(second.frame.isConnected).toBe(true);
		invalidateArtifactFrameByName(second.frame.name);
		expect(second.frame.isConnected).toBe(false);
	});
});
