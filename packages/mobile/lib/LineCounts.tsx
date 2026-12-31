import { Text } from "react-native";
import { useTheme } from "./ThemeProvider";

/** `+1,204 −87` inside a line of text; a side with nothing is left out. */
export function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
	const t = useTheme();
	return <>
		{additions ? <Text style={{ color: t.green }}>+{additions.toLocaleString()}</Text> : null}
		{additions && deletions ? " " : null}
		{deletions ? <Text style={{ color: t.red }}>−{deletions.toLocaleString()}</Text> : null}
	</>;
}
