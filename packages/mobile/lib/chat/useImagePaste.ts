import { useCallback, useEffect, useRef, useState } from "react";
import { findNodeHandle, NativeEventEmitter, NativeModules, type LayoutChangeEvent } from "react-native";
import { hasPngHeader, sniffImageMimeType } from "../imageMime";
import { checkedThumbnail } from "./usePreviewItems";
import { localPreview } from "./localPreview";
import type { ComposerImageAsset, PasteOverflow } from "./composerImages";

type PastedImage = { uri?: string; mimeType?: string; bytes?: number; data?: string };
type PasteEvent = { batch?: string; pending?: boolean; index?: number; thumbnail?: string; uri?: string; tag: number; images?: PastedImage[]; overflow?: string };

// Older paste modules can send arbitrary clipboard bytes labeled as PNG.
// Keep the slot for index matching, but report an unreadable item without a
// size (New Task interprets a size without a body as an oversized image).
function pasteBody(image: PastedImage): PastedImage {
	if (image.mimeType !== "image/png" || !image.data) return image;
	const type = sniffImageMimeType(image.data);
	if (!type || (type === "image/png" && !hasPngHeader(image.data))) return {};
	return image;
}

/** Maps the native paste event onto picker assets; images without data were too large or unreadable. */
export function pastedImageAssets(tag: number, images: readonly PastedImage[], now = Date.now()): ComposerImageAsset[] {
	return images.map(pasteBody).map((image, index) => ({
		uri: `paste-${tag}-${now}-${index}`,
		fileName: "Pasted image",
		mimeType: image.mimeType,
		fileSize: image.bytes || undefined,
		base64: image.data,
	}));
}

/**
 * Lets the composer's own TextInput take images from Paste (and, on Android, the
 * keyboard's image insertion). Attach the returned handler to the field's onLayout.
 */
export function useImagePaste(onPaste: ((assets: ComposerImageAsset[], overflow?: PasteOverflow) => void) | null) {
	const [tag, setTag] = useState<number>();
	const callback = useRef(onPaste);
	callback.current = onPaste;
	const enabled = Boolean(onPaste);
	useEffect(() => {
		const native = NativeModules.AOImagePaste;
		if (!native || !tag) return;
		let field: typeof callback | undefined = callback;
		const batches = new Map<string, { retained: Set<number>; finish(images?: ComposerImageAsset[]): void; preview(index: number, uri: string): void }>();
		const subscription = new NativeEventEmitter<{ AOImagePaste: [PasteEvent] }>(native).addListener("AOImagePaste", (event) => {
			// Native stops at the composer's batch limits and says which one it hit.
			const overflow = event.overflow === "count" || event.overflow === "size" ? event.overflow : undefined;
			if (event.tag !== tag) return;
			const { batch, images } = event;
			// A recycled field tag may receive new pastes. Only finish batches
			// already claimed by this field's stored Chat or Reviewer draft.
			if (!field && (!batch || event.pending || !batches.has(batch))) return;
			if (batch && event.index !== undefined) {
				const source = checkedThumbnail(event.thumbnail) ?? event.uri;
				if (source) batches.get(batch)?.preview(event.index, source);
				return;
			}
			if (!images?.length) {
				if (batch && !event.pending && images) batches.get(batch)?.finish([]);
				return;
			}
			const assets = pastedImageAssets(tag, images);
			if (!batch) return field?.current?.(assets, overflow);
			if (!event.pending) {
				if (overflow) assets[0].overflow = overflow;
				return batches.get(batch)?.finish(assets);
			}
			if (batches.has(batch)) return;
			if (!field?.current) {
				native.cancelBatch?.(batch);
				return;
			}
			let complete!: (images: ComposerImageAsset[]) => void;
			const result = new Promise<ComposerImageAsset[]>((resolve) => { complete = resolve; });
			const previews: ((uri: string) => void)[] = [];
			const remaining = new Set(assets.keys());
			const retained = new Set<number>();
			batches.set(batch, {
				retained,
				finish(ready) {
					batches.delete(batch);
					if (!field && !batches.size) subscription.remove();
					complete(ready ?? []);
					if (!ready) native.cancelBatch?.(batch);
				},
				preview(index, uri) {
					const safe = checkedThumbnail(uri) ?? localPreview(uri, images[index]?.mimeType);
					if (safe) previews[index]?.(safe);
				},
			});
			field.current(assets.map((asset, index) => ({
				...asset, uri: images[index].uri ?? asset.uri,
				retainForDraft: () => { retained.add(index); },
				cancel: () => {
					const lastSlot = retained.delete(index) && !retained.size;
					if (remaining.delete(index) && (lastSlot || !remaining.size)) batches.get(batch)?.finish();
				},
				preview: new Promise<string>((resolve) => { previews.push(resolve); }),
				prepare: async () => {
					const ready = await result;
					// Pending iOS bytes describe the input, not a size rejection.
					return ready[index] ?? { ...asset, fileSize: undefined, overflow: ready[0]?.overflow };
				},
			})), overflow);
		});
		return () => {
			field = undefined;
			if (!batches.size) subscription.remove();
			// Screen-local pastes still settle on teardown. Stored drafts have
			// their own removal and account invalidation paths.
			for (const batch of batches.values()) if (!batch.retained.size) batch.finish();
		};
	}, [tag]);
	useEffect(() => {
		const native = NativeModules.AOImagePaste;
		if (!native || !tag || !enabled) return;
		native.attach(tag);
		return () => { native.detach(tag); };
	}, [tag, enabled]);
	return useCallback((event: LayoutChangeEvent) => {
		// RN exposes a Fabric host instance here; its findNodeHandle typings still
		// describe the older component ref, though the runtime accepts both.
		setTag(findNodeHandle(event.currentTarget as unknown as Parameters<typeof findNodeHandle>[0]) ?? undefined);
	}, []);
}
