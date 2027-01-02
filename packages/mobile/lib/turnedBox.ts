import type { ViewStyle } from "react-native";
import type { ScreenTurn } from "../../shared/devices/device-screen";

/** The stream's box inside the screen's, turned `turn` degrees clockwise around its centre. */
export function turnedBox(box: { width: number; height: number }, turn: ScreenTurn): ViewStyle {
	if (turn === 0) return { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 };
	const sideways = turn !== 180;
	const width = sideways ? box.height : box.width;
	const height = sideways ? box.width : box.height;
	return { position: "absolute", width, height, left: (box.width - width) / 2, top: (box.height - height) / 2, transform: [{ rotate: `${turn}deg` }] };
}

/** The largest box of `aspect` (width / height) that fits in `area`, or none before the area is measured. */
export function fitBox(area: { width: number; height: number }, aspect: number): { width: number; height: number } | undefined {
	if (area.width <= 0 || area.height <= 0 || !(aspect > 0)) return undefined;
	return area.width / area.height > aspect ? { width: area.height * aspect, height: area.height } : { width: area.width, height: area.width / aspect };
}
