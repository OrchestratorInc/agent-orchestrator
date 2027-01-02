import { invalidatePaints } from "./chat-artifact-paints";
import { aoBridge } from "./bridge";

type AtomicMoveElement = Element & {
	moveBefore?: (node: Node, child: Node | null) => void;
};

export interface ArtifactFrameOwner {
	sessionId: string;
	path: string;
	hostId?: string;
	cloud?: boolean;
}

export interface ArtifactFrameSpec {
	key: string;
	group: string;
	src: string;
	title: string;
	className: string;
	sandbox: string;
	allow?: string;
	referrerPolicy?: string;
	owner?: ArtifactFrameOwner;
}

export interface AcquiredArtifactFrame {
	frame: HTMLIFrameElement;
	reused: boolean;
	release: () => void;
}

interface FrameEntry {
	key: string;
	group: string;
	frame: HTMLIFrameElement;
	holder: HTMLDivElement | null;
	active: boolean;
	evictTimer: number | null;
	owner?: ArtifactFrameOwner;
}

export const MAX_PARKED_FRAMES = 4;
export const PARKED_FRAME_TTL_MS = 15 * 60_000;
const DEFAULT_PARKED_WIDTH = 1000;
const DEFAULT_PARKED_HEIGHT = 700;

const entries = new Map<string, FrameEntry>();
const entryByFrame = new WeakMap<HTMLIFrameElement, FrameEntry>();
const pendingMoves = new Map<Element, FrameEntry>();
let parkingDock: HTMLDivElement | null = null;
let nextFrameId = 0;
let stopParkedNavWatch: (() => void) | null = null;

function postParkedState(frame: HTMLIFrameElement, parked: boolean): void {
	frame.contentWindow?.postMessage({
		jsonrpc: "2.0",
		method: "ui/notifications/host-context-changed",
		params: { parked },
	}, "*");
}

function clearEvictTimer(entry: FrameEntry): void {
	if (entry.evictTimer !== null) {
		window.clearTimeout(entry.evictTimer);
		entry.evictTimer = null;
	}
}

function syncParkedNavWatch(): void {
	let hasParked = false;
	for (const entry of entries.values()) {
		if (!entry.active) {
			hasParked = true;
			break;
		}
	}
	if (hasParked && !stopParkedNavWatch) {
		stopParkedNavWatch = aoBridge.cloudArtifact.onFrameNavigated((navigation) => {
			if (navigation.frameName) invalidateArtifactFrameByName(navigation.frameName);
		});
	} else if (!hasParked && stopParkedNavWatch) {
		stopParkedNavWatch();
		stopParkedNavWatch = null;
	}
}

function supportsAtomicMove(parent: Element): boolean {
	return typeof (parent as AtomicMoveElement).moveBefore === "function";
}

function attachCachedEntry(slot: Element, entry: FrameEntry): void {
	pendingMoves.delete(slot);
	if (!entry.active || !entry.frame.isConnected || !slot.isConnected) return;
	moveElement(slot, entry.frame);
	entry.holder?.remove();
	entry.holder = null;
}

export function commitArtifactFramesInside(container: Element): void {
	if (!container.isConnected || pendingMoves.size === 0) return;
	for (const [slot, entry] of [...pendingMoves.entries()]) {
		if (slot === container || container.contains(slot)) {
			attachCachedEntry(slot, entry);
		}
	}
}

export function moveElement(parent: Element, child: Element): void {
	if (child.parentNode === parent) return;
	if (child.isConnected && parent.isConnected && supportsAtomicMove(parent)) {
		(parent as AtomicMoveElement).moveBefore!(child, null);
	} else {
		parent.append(child);
	}
}

function ensureParkingDock(): HTMLDivElement {
	if (parkingDock && parkingDock.isConnected) return parkingDock;
	const dock = document.createElement("div");
	dock.dataset.artifactFrameCache = "";
	dock.setAttribute("aria-hidden", "true");
	dock.inert = true;
	dock.style.cssText = "position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;overflow:hidden;width:0;height:0";
	document.body.append(dock);
	parkingDock = dock;
	return dock;
}

function dropEntry(entry: FrameEntry): void {
	clearEvictTimer(entry);
	if (entries.get(entry.key) === entry) entries.delete(entry.key);
	for (const [slot, pending] of pendingMoves.entries()) {
		if (pending === entry) pendingMoves.delete(slot);
	}
	entryByFrame.delete(entry.frame);
	entry.active = false;
	entry.frame.remove();
	entry.holder?.remove();
	entry.holder = null;
	syncParkedNavWatch();
}

function evictExcessParked(): void {
	let parked = 0;
	for (const entry of entries.values()) {
		if (!entry.active) parked++;
	}
	if (parked <= MAX_PARKED_FRAMES) return;
	for (const entry of entries.values()) {
		if (parked <= MAX_PARKED_FRAMES) break;
		if (!entry.active) {
			dropEntry(entry);
			parked--;
		}
	}
}

function scheduleParkedEviction(entry: FrameEntry): void {
	clearEvictTimer(entry);
	entry.evictTimer = window.setTimeout(() => {
		entry.evictTimer = null;
		if (!entry.active) dropEntry(entry);
	}, PARKED_FRAME_TTL_MS);
}

function parkEntry(entry: FrameEntry): void {
	if (!entry.active) return;
	for (const [slot, pending] of pendingMoves.entries()) {
		if (pending === entry) pendingMoves.delete(slot);
	}
	if (entries.get(entry.key) !== entry) {
		clearEvictTimer(entry);
		entry.active = false;
		entry.frame.remove();
		return;
	}
	entry.active = false;
	const dock = ensureParkingDock();
	if (!entry.frame.isConnected || !supportsAtomicMove(dock)) {
		dropEntry(entry);
		return;
	}
	postParkedState(entry.frame, true);
	if (entry.holder && entry.frame.parentNode === entry.holder && dock.contains(entry.holder)) {
		entries.delete(entry.key);
		entries.set(entry.key, entry);
		scheduleParkedEviction(entry);
		evictExcessParked();
		syncParkedNavWatch();
		return;
	}
	const rect = entry.frame.getBoundingClientRect();
	const holder = document.createElement("div");
	holder.style.position = "relative";
	holder.style.width = `${rect.width > 0 ? Math.round(rect.width) : DEFAULT_PARKED_WIDTH}px`;
	holder.style.height = `${rect.height > 0 ? Math.round(rect.height) : DEFAULT_PARKED_HEIGHT}px`;
	dock.append(holder);
	moveElement(holder, entry.frame);
	entry.holder = holder;
	entries.delete(entry.key);
	entries.set(entry.key, entry);
	scheduleParkedEviction(entry);
	evictExcessParked();
	syncParkedNavWatch();
}

export function evictArtifactFrameGroup(group: string, keepKey?: string): void {
	for (const entry of [...entries.values()]) {
		if (entry.group === group && entry.key !== keepKey && !entry.active) {
			dropEntry(entry);
		}
	}
}

export function invalidateArtifactFrame(key: string): void {
	const entry = entries.get(key);
	if (!entry) return;
	if (!entry.active) {
		dropEntry(entry);
		return;
	}
	clearEvictTimer(entry);
	entries.delete(key);
	entryByFrame.delete(entry.frame);
}

export function invalidateArtifactFrameByName(name: string): void {
	if (!name) return;
	for (const entry of [...entries.values()]) {
		if (!entry.active && entry.frame.name === name) {
			dropEntry(entry);
		}
	}
}

function invalidateMatching(predicate: (entry: Pick<FrameEntry, "owner">) => boolean): void {
	invalidatePaints((owner) => predicate({ owner }));
	for (const entry of [...entries.values()]) {
		if (predicate(entry)) invalidateArtifactFrame(entry.key);
	}
}

export function evictArtifactFramesForSession(sessionId: string, hostId?: string): void {
	const normalizedHost = hostId ?? "";
	invalidateMatching((entry) => entry.owner?.sessionId === sessionId && (entry.owner.hostId ?? "") === normalizedHost);
}

export function evictArtifactFramesForArtifact(sessionId: string, path: string, hostId?: string): void {
	const normalizedHost = hostId ?? "";
	invalidateMatching((entry) => entry.owner?.sessionId === sessionId && entry.owner.path === path && (entry.owner.hostId ?? "") === normalizedHost);
}

export function evictArtifactFramesForHost(hostId: string): void {
	if (!hostId) return;
	invalidateMatching((entry) => entry.owner?.hostId === hostId);
}

export function keepArtifactFrameHosts(hostIds: readonly string[]): void {
	const allowed = new Set(hostIds);
	invalidateMatching((entry) => Boolean(entry.owner?.hostId) && !allowed.has(entry.owner!.hostId!));
}

export function evictArtifactFramesForCloud(): void {
	invalidateMatching((entry) => entry.owner?.cloud === true);
}

export function parkArtifactFramesInside(container: Element): void {
	for (const frame of container.querySelectorAll("iframe")) {
		const entry = entryByFrame.get(frame);
		if (entry && entry.active) parkEntry(entry);
	}
}

export function acquireArtifactFrame(slot: Element, spec: ArtifactFrameSpec): AcquiredArtifactFrame {
	const existing = entries.get(spec.key);
	if (existing && !existing.active && existing.frame.isConnected && supportsAtomicMove(slot)) {
		clearEvictTimer(existing);
		entries.delete(spec.key);
		entries.set(spec.key, existing);
		existing.active = true;
		existing.owner = spec.owner ?? existing.owner;
		existing.frame.className = spec.className;
		existing.frame.title = spec.title;
		if (slot.isConnected) {
			attachCachedEntry(slot, existing);
		} else {
			// Defer moveBefore until a portal ancestor connects slot to the document.
			pendingMoves.set(slot, existing);
		}
		postParkedState(existing.frame, false);
		syncParkedNavWatch();
		return {
			frame: existing.frame,
			reused: true,
			release: () => parkEntry(existing),
		};
	}

	if (existing && !existing.active && !existing.frame.isConnected) {
		dropEntry(existing);
	}
	evictArtifactFrameGroup(spec.group, spec.key);

	const frame = document.createElement("iframe");
	frame.name = `ao-artifact-frame-${++nextFrameId}`;
	frame.className = spec.className;
	frame.title = spec.title;
	frame.setAttribute("sandbox", spec.sandbox);
	if (spec.allow) frame.setAttribute("allow", spec.allow);
	if (spec.referrerPolicy) frame.setAttribute("referrerpolicy", spec.referrerPolicy);
	// Set src last so initial load uses the configured sandbox and policy.
	frame.setAttribute("src", spec.src);
	slot.append(frame);

	if (!entries.has(spec.key) && supportsAtomicMove(slot)) {
		const entry: FrameEntry = {
			key: spec.key,
			group: spec.group,
			frame,
			holder: null,
			active: true,
			evictTimer: null,
			owner: spec.owner,
		};
		entries.set(spec.key, entry);
		entryByFrame.set(frame, entry);
		return {
			frame,
			reused: false,
			release: () => parkEntry(entry),
		};
	}

	return {
		frame,
		reused: false,
		release: () => frame.remove(),
	};
}

export function clearArtifactFrameCache(): void {
	invalidatePaints(() => true);
	pendingMoves.clear();
	for (const entry of [...entries.values()]) {
		dropEntry(entry);
	}
	stopParkedNavWatch?.();
	stopParkedNavWatch = null;
	parkingDock?.remove();
	parkingDock = null;
}
