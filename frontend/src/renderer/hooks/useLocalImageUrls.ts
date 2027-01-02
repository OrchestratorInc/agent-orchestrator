import { useCallback, useLayoutEffect, useRef, useState } from "react";

const SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp"]);

export const isSupportedImageAttachment = (type: string) =>
	SUPPORTED_IMAGE_TYPES.has(type.toLowerCase().trim());

export function useLocalImageUrls(files: readonly File[], maxBytes = Infinity) {
	const owned = useRef<Map<File, string> | null>(null);
	const [urls, setUrls] = useState<ReadonlyMap<File, string>>(() => new Map());
	useLayoutEffect(() => {
		const current = new Map<File, string>();
		owned.current = current;
		return () => {
			owned.current = null;
			for (const url of current.values()) URL.revokeObjectURL(url);
		};
	}, []);

	const startPreviews = useCallback((picked: readonly File[]) => {
		const current = owned.current;
		if (!current || typeof URL.createObjectURL !== "function") return;
		const before = current.size;
		for (const file of picked) {
			if (current.has(file) || file.size > maxBytes || !isSupportedImageAttachment(file.type)) continue;
			let url: string;
			try {
				url = URL.createObjectURL(file);
			} catch {
				continue;
			}
			current.set(file, url);
			const image = new Image();
			image.src = url;
		}
		if (current.size !== before) setUrls(new Map(current));
	}, [maxBytes]);

	useLayoutEffect(() => {
		const current = owned.current!;
		const before = current.size;
		for (const [file, url] of current) {
			if (files.includes(file) && file.size <= maxBytes) continue;
			URL.revokeObjectURL(url);
			current.delete(file);
		}
		if (current.size !== before) setUrls(new Map(current));
		startPreviews(files);
	}, [files, maxBytes, startPreviews]);

	return { urls, startPreviews };
}
