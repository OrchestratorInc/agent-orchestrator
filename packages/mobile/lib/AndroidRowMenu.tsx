import { MenuView, type MenuComponentRef } from "@expo/ui/community/menu";
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { View, type GestureResponderEvent } from "react-native";

type Point = { x: number; y: number };

export function useAndroidRowMenu() {
	const touch = useRef({ x: 0, y: 0 });
	const [anchor, setAnchor] = useState<Point | null>(null);
	const onPressIn = ({ nativeEvent }: GestureResponderEvent) => {
		touch.current = { x: nativeEvent.locationX, y: nativeEvent.locationY };
	};
	const open = () => setAnchor({ ...touch.current });
	const close = () => setAnchor((current) => current === anchor ? null : current);
	return { onPressIn, open, anchor, close };
}

const MENU_TEARDOWN_MS = 400;

export function AndroidRowMenu({ anchor, close, ...props }: Pick<ComponentProps<typeof MenuView>, "actions" | "colorScheme" | "onPressAction" | "testID"> & { anchor: Point; close(): void }) {
	const menu = useRef<MenuComponentRef>(null);
	const teardown = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useLayoutEffect(() => {
		menu.current?.show();
		return () => clearTimeout(teardown.current);
	}, [anchor]);
	return (
		<MenuView
			{...props}
			ref={menu}
			style={[{ position: "absolute", pointerEvents: "none" }, { left: anchor.x, top: anchor.y }]}
			onCloseMenu={() => {
				clearTimeout(teardown.current);
				teardown.current = setTimeout(close, MENU_TEARDOWN_MS);
			}}
		>
			<View pointerEvents="none" style={{ width: 1, height: 1 }} />
		</MenuView>
	);
}
