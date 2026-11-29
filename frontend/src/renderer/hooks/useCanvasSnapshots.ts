import { useEffect, useRef, useState } from "react";
import { aoBridge } from "../lib/bridge";
import { type CanvasFrame, canvasFrameUrl } from "./useSessionCanvas";

/** A rewrite often comes in bursts; a frame is drawn once it has kept a revision this long. */
const SNAPSHOT_DELAY_MS = 600;

/** A frame's picture and the revision it shows; an older one stands in until the new one is drawn. */
export type CanvasSnapshot = { revision: number; url: string };
type Snapshot = CanvasSnapshot;

/**
 * A picture of each frame's page at its current revision, drawn by the desktop
 * app in a hidden window, one frame at a time. The board shows them while it
 * moves and for frames it has unloaded, so nothing goes blank. Without the
 * desktop app (browser preview) there are none and the board stays live.
 */
export function useCanvasSnapshots(sessionId: string, frames: readonly CanvasFrame[], themeFragment: string): ReadonlyMap<string, CanvasSnapshot> {
	const [snapshots, setSnapshots] = useState<ReadonlyMap<string, Snapshot>>(() => new Map());
	const current = useRef(snapshots);
	current.current = snapshots;
	const framesRef = useRef(frames);
	framesRef.current = frames;
	const busy = useRef(false);
	// The latest run's pump: a snapshot that finishes after its run was replaced hands on to it.
	const pumpRef = useRef<() => void>(() => undefined);
	const failed = useRef(new Set<string>());
	const mounted = useRef(true);

	const wanted = frames.map((frame) => `${frame.id}@${frame.revision}:${frame.width}x${frame.height}`).join("|");
	useEffect(() => {
		let cancelled = false;
		const next = (): CanvasFrame | undefined =>
			framesRef.current.find((frame) => current.current.get(frame.id)?.revision !== frame.revision && !failed.current.has(`${frame.id}@${frame.revision}`));
		const pump = async () => {
			if (busy.current || cancelled) return;
			const frame = next();
			if (!frame) return;
			busy.current = true;
			const key = `${frame.id}@${frame.revision}`;
			try {
				const shot = await aoBridge.canvasSnapshot.render({
					url: `${canvasFrameUrl(sessionId, frame)}${themeFragment}`,
					width: frame.width,
					height: frame.height,
				});
				if (!shot) {
					failed.current.add(key);
				} else if (mounted.current) {
					const url = URL.createObjectURL(new Blob([shot.data as Uint8Array<ArrayBuffer>], { type: shot.mimeType }));
					setSnapshots((previous) => {
						const map = new Map(previous);
						const old = map.get(frame.id);
						if (old) URL.revokeObjectURL(old.url);
						map.set(frame.id, { revision: frame.revision, url });
						return map;
					});
				}
			} catch {
				failed.current.add(key);
			} finally {
				busy.current = false;
			}
			pumpRef.current();
		};
		pumpRef.current = () => void pump();
		const timer = setTimeout(() => void pump(), SNAPSHOT_DELAY_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
			pumpRef.current = () => undefined;
		};
	}, [sessionId, themeFragment, wanted]);

	// A deleted frame's picture goes with it.
	useEffect(() => {
		const live = new Set(frames.map((frame) => frame.id));
		if ([...snapshots.keys()].every((id) => live.has(id))) return;
		setSnapshots((previous) => {
			const map = new Map(previous);
			for (const [id, shot] of map) {
				if (!live.has(id)) {
					URL.revokeObjectURL(shot.url);
					map.delete(id);
				}
			}
			return map;
		});
	}, [frames, snapshots]);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			for (const shot of current.current.values()) URL.revokeObjectURL(shot.url);
		};
	}, []);

	return snapshots;
}
