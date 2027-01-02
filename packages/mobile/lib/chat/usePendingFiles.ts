import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { pendingSpawnItems, trayFileKey, type PickedSpawnAttachment, type SpawnAttachment } from "../spawn-attachments";
import type { ComposerTrayItem } from "./ComposerAttachmentTray";
import type { ComposerImageAsset } from "./composerImages";
import { discardPreview, localPreview } from "./localPreview";

export function usePendingFiles(scope?: string | null) {
	const [loading, setLoading] = useState(false);
	const [items, setItems] = useState<ComposerTrayItem[]>([]);
	const active = useRef<ReturnType<typeof begin> | null>(null);
	useLayoutEffect(() => {
		setItems([]);
		return () => { active.current?.end(true); };
	}, [scope]);
	// Loading turns the attach menu off, which must stay up until something is picked from it.
	const begin = useCallback((untilPicked = false) => {
		if (!untilPicked) setLoading(true);
		const cancel = new Map<string, () => void>();
		let queuedPaste: (() => void) | undefined;
		const removed = new Set<string>();
		const slots: ComposerTrayItem[] = [];
		function current(): boolean { return active.current === batch; }
		function publish() {
			if (current()) setItems(slots.filter((slot) => !removed.has(slot.key)));
		}
		const batch = {
			current,
			preview(assets: ComposerImageAsset[]) {
				if (!current()) return;
				setLoading(true);
				assets.forEach((asset) => {
					const slot: ComposerTrayItem = { key: trayFileKey(asset), name: asset.fileName || "Image", previewUri: localPreview(asset.uri, asset.mimeType, true), pending: true };
					slots.push(slot);
					if (asset.cancel) cancel.set(slot.key, asset.cancel);
					void asset.preview?.then((previewUri) => {
						if (!current() || removed.has(slot.key) || !slots.includes(slot)) return discardPreview(previewUri);
						slots[slots.indexOf(slot)] = { ...slot, previewUri };
						publish();
					});
				});
				publish();
			},
			files(files: PickedSpawnAttachment[], maxFileBytes?: number, existing?: readonly SpawnAttachment[]) {
				if (current()) setLoading(true);
				const next = pendingSpawnItems(files, maxFileBytes, existing);
				next.forEach((item, index) => {
					const slot = slots[index];
					if (slot && !files[index].previewUri?.startsWith("data:")) item.key = trayFileKey(files[index], slot.key);
				});
				slots.splice(0, slots.length, ...next);
				publish();
				return files.filter((file) => !removed.has(trayFileKey(file)));
			},
			keep(file: object) { return current() && !removed.has(trayFileKey(file)); },
			remove(key: string) {
				const slot = slots.find((item) => item.key === key);
				if (!slot) return false;
				discardPreview(slot.previewUri);
				removed.add(key);
				cancel.get(key)?.();
				publish();
				return true;
			},
			// Hold one overlapping native paste without interrupting the current
			// picker. Never start it after unmount or a change of account.
			queuePaste(start: () => void) {
				if (!current() || queuedPaste) return false;
				queuedPaste = start;
				return true;
			},
			end(cancelled = false) {
				if (!current()) return;
				for (const slot of slots) if (!removed.has(slot.key)) discardPreview(slot.previewUri);
				if (cancelled) for (const stop of cancel.values()) stop();
				active.current = null;
				setLoading(false);
				setItems([]);
				if (!cancelled) queuedPaste?.();
			},
		};
		active.current = batch;
		return batch;
	}, []);
	return { begin, active, items, loading };
}
