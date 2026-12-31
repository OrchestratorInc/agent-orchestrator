import { Text, type StyleProp, type TextStyle } from "react-native";
import { SESSION_LINK, sessionLink } from "./automationMessages";
import { useOpenChatLink } from "./ChatMarkdown";

const LINK = new RegExp(`${SESSION_LINK.source}|${/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?![\w/#?-])/.source}`, "g");

/** A message as the person sent it, with the sessions and pull requests it links to under their names. */
export function SentText({ text, style, selectable }: { text: string; style: StyleProp<TextStyle>; selectable?: boolean }) {
	const open = useOpenChatLink();
	if (!text.includes("](ao://sessions/") && !text.includes("/pull/")) return <Text selectable={selectable} style={style}>{text}</Text>;
	const parts = [];
	let from = 0;
	for (const match of text.matchAll(LINK)) {
		const [whole, title, session, pr] = match;
		// The desktop's `@` menu names a session on another machine this way; this chat cannot open it, so it reads as its title.
		const elsewhere = session !== undefined && title !== undefined && /\?host=[^?#&/]+$/.test(session);
		if (!elsewhere && (session ? !sessionLink(session) : !pr)) continue;
		const href = session ?? whole;
		if (elsewhere) parts.push(text.slice(from, match.index), title.replace(/\\(.)/g, "$1"));
		else parts.push(text.slice(from, match.index), <Text key={match.index} accessibilityRole="link" onPress={() => open(href)} style={{ textDecorationLine: "underline" }}>{title?.replace(/\\(.)/g, "$1") ?? `#${pr}`}</Text>);
		from = match.index + whole.length;
	}
	return <Text selectable={selectable} style={style}>{parts}{text.slice(from)}</Text>;
}
