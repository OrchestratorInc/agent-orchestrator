import { useLayoutEffect, useRef, useState, type Ref } from "react";
import { TextInput, type TextInputInstance, type TextInputProps } from "react-native";
import { textSelectionColors } from "./textSelection";
import { useTheme } from "./ThemeProvider";

// React Native measures text set from code one update late; a changed prop makes it measure again.
export function GrowingTextInput({ value, onChangeText, ref, ...props }: TextInputProps & { ref?: Ref<TextInputInstance> }) {
	const t = useTheme();
	const measured = useRef(value);
	const [pass, setPass] = useState(0);
	useLayoutEffect(() => {
		if (value === measured.current) return;
		measured.current = value;
		setPass((current) => current + 1);
	}, [value]);
	return <TextInput
		{...textSelectionColors(t)}
		{...props}
		ref={ref}
		nativeID={`growing-field-${pass % 2}`}
		value={value}
		onChangeText={(text: string) => {
			measured.current = text;
			onChangeText?.(text);
		}}
	/>;
}
