import type { MenuComponentRef } from "@expo/ui/community/menu";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GestureResponderEvent, ViewInstance } from "react-native";

/** Long enough for Compose's menu exit animation to finish; unmounting its host at once would cut it off. */
const MENU_TEARDOWN_MS = 400;

/**
 * A list row's Android long-press menu, mounted only while it is open and
 * anchored where the finger came down.
 *
 * Every mounted Compose host measures itself again on each frame a list
 * scrolls, so a menu kept under every row made the whole list scroll slowly.
 */
export function useMenuAtFinger() {
	const row = useRef<ViewInstance>(null);
	const menu = useRef<MenuComponentRef>(null);
	const touch = useRef({ x: 0, y: 0 });
	const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
	const teardown = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => {
		if (!anchor) return;
		const frame = requestAnimationFrame(() => menu.current?.show());
		return () => cancelAnimationFrame(frame);
	}, [anchor]);
	useEffect(() => () => clearTimeout(teardown.current), []);
	const onPressIn = useCallback((event: GestureResponderEvent) => {
		// Android gives locationX/Y in the space of the view under the finger, such
		// as the row's text, so the page position is rebased onto the row.
		const { pageX, pageY, locationX, locationY } = event.nativeEvent;
		touch.current = { x: locationX, y: locationY };
		row.current?.measure((_x, _y, _width, _height, left, top) => {
			touch.current = { x: pageX - left, y: pageY - top };
		});
	}, []);
	const open = useCallback(() => {
		clearTimeout(teardown.current);
		setAnchor({ ...touch.current });
	}, []);
	const onCloseMenu = useCallback(() => {
		clearTimeout(teardown.current);
		teardown.current = setTimeout(() => setAnchor(null), MENU_TEARDOWN_MS);
	}, []);
	return { row, menu, anchor, onPressIn, open, onCloseMenu };
}
