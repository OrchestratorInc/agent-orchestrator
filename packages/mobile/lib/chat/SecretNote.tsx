import { Text, type StyleProp, type TextStyle } from "react-native";
import { openGitHub } from "../openGitHub";

/** A secret card's note, with the page its value comes from as a link. */
export function SecretNote({ text, style, maxFontSizeMultiplier }: { text: string; style: StyleProp<TextStyle>; maxFontSizeMultiplier?: number }) {
	return <Text selectable maxFontSizeMultiplier={maxFontSizeMultiplier} style={style}>
		{text.split(/^(https?:\/\/\S+)$/m).map((part, index) => index % 2
			? <Text key={index} accessibilityRole="link" onPress={() => void openGitHub(part)} style={{ textDecorationLine: "underline" }}>{part}</Text>
			: part)}
	</Text>;
}
