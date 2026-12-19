import { StyleSheet } from "react-native";
import { rowDividerWidth } from "../divider";
import { onCamera } from "../tokens";

/** The control's surface where Liquid Glass doesn't draw (see ./control-glass). */
export const controlDisc = StyleSheet.create({
	disc: {
		position: "absolute",
		top: 0,
		right: 0,
		bottom: 0,
		left: 0,
		borderCurve: "continuous",
		borderWidth: rowDividerWidth,
		borderColor: onCamera.controlRim,
		backgroundColor: onCamera.control,
	},
});
