import { useEffect, useRef, useState } from "react";
import { NativeModules } from "react-native";

type Tile = { key: string; previewUri?: string };
const keyOf = (item: Tile) => item.previewUri && /^content:/i.test(item.previewUri) ? JSON.stringify([item.key, item.previewUri]) : undefined;

export function checkedThumbnail(value?: string | null): string | undefined {
	return value && value.length <= 175000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

// A provider URI is an input to the bounded native reader, never an image
// source. Key by selection too: providers may reuse a URI for different picks.
export function usePreviewItems<T extends Tile>(items: readonly T[]) {
	const pending = useRef(new Map<string, Promise<string | null>>());
	const [ready, setReady] = useState(new Map<string, string>());
	useEffect(() => {
		const requests = pending.current;
		const live = new Set(items.map(keyOf));
		for (const key of requests.keys()) {
			if (!live.has(key)) requests.delete(key);
		}
		setReady((held) => [...held.keys()].every(key => live.has(key)) ? held : new Map([...held].filter(([key]) => live.has(key))));
		for (const item of items) {
			const key = keyOf(item);
			if (!key || requests.has(key)) continue;
			const request: Promise<string | null> | undefined = NativeModules.AOImagePaste?.thumbnailForContent?.(item.previewUri);
			if (!request) continue;
			requests.set(key, request);
			void request.then((value) => {
				const uri = checkedThumbnail(value);
				if (uri && requests.get(key) === request) setReady((held) => new Map(held).set(key, uri));
			}, () => {});
		}
	}, [items]);
	return items.map((item) => {
		const key = keyOf(item);
		return key ? { ...item, previewUri: ready.get(key) } : item;
	});
}
