import { useCallback, useLayoutEffect, useRef } from "react";
import { DeviceEventEmitter, findNodeHandle, NativeModules, Platform, type LayoutChangeEvent } from "react-native";

/** Attach to RN's existing selectable TextView, preserving its text/link layout. */
export function useAndroidResponseSelection(onAddToChat: ((text: string) => void) | null) {
	const tag = useRef<number | null>(null);
	const sync = useRef<(() => void) | null>(null);
	const callback = useRef(onAddToChat);
	useLayoutEffect(() => { callback.current = onAddToChat; }, [onAddToChat]);
	const enabled = Boolean(onAddToChat);
	useLayoutEffect(() => {
		if (Platform.OS !== "android" || !enabled) return;
		const native = NativeModules.AOResponseSelection;
		if (!native) return;
		let attached: number | null = null;
		sync.current = () => {
			if (attached === tag.current) return;
			if (attached) native.detach(attached);
			attached = tag.current;
			if (attached) native.attach(attached);
		};
		const subscription = DeviceEventEmitter.addListener("AOAddSelectedTextToChat", (event: { tag: number; text: string }) => {
			if (event.tag === attached && typeof event.text === "string" && event.text.length) callback.current?.(event.text);
		});
		sync.current();
		return () => {
			sync.current = null;
			subscription.remove();
			if (attached) native.detach(attached);
		};
	}, [enabled]);
	return useCallback((event: LayoutChangeEvent) => {
		// RN exposes a Fabric host instance here; its findNodeHandle typings still
		// describe the older component ref, though the runtime accepts both.
		if (Platform.OS !== "android") return;
		tag.current = findNodeHandle(event.currentTarget as unknown as Parameters<typeof findNodeHandle>[0]) ?? null;
		sync.current?.();
	}, []);
}
