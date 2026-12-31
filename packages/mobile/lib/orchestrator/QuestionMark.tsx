import Svg, { Path } from "react-native-svg";
import { useThemeState } from "../ThemeProvider";

// Myna UI's question (MIT) in desktop's colours, its dot set lower to stay apart from the thicker stroke.
const QUESTION = "M12 22.2v-.01m0-5.19c0-5.1 5-3.825 5-8.924 0-6.768-10-6.768-10 0";

/** An orchestrator waits on the user. `halo` outlines the mark, for one drawn over a face. */
export function QuestionMark({ size, halo, testID }: { size: number; halo: string; testID?: string }) {
	const color = useThemeState().scheme === "dark" ? "#f59e0b" : "#d97706";
	return (
		<Svg testID={testID} width={size} height={size} viewBox="-2 -2 28 28" fill="none" strokeLinecap="round" strokeLinejoin="round">
			<Path d={QUESTION} stroke={halo} strokeWidth={8} />
			<Path d={QUESTION} stroke={color} strokeWidth={3} />
		</Svg>
	);
}
