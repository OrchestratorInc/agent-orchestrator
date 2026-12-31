import { Text, type StyleProp, type TextStyle } from "react-native";
import { SESSION_LINK, sessionLink } from "./automationMessages";
import { trimBareUrl, useOpenChatLink } from "./ChatMarkdown";
import { chatLinkChip, LinkChip } from "./LinkChip";

const LINK = new RegExp(`${SESSION_LINK.source}|${/https?:\/\/[^\s<]+/.source}`, "g");

/** A message as the person sent it, with the sessions and pull requests it links to under their names. */
export function SentText({ text, style, selectable, tinted }: { text: string; style: StyleProp<TextStyle>; selectable?: boolean; tinted?: boolean }) {
	const open = useOpenChatLink();
	if (!text.includes("](ao://sessions/") && !/https?:\/\//.test(text)) return <Text selectable={selectable} style={style}>{text}</Text>;
	const parts = [];
	let from = 0;
	for (const match of text.matchAll(LINK)) {
		const [whole, title, session] = match;
		// The desktop's `@` menu names a session on another machine this way; this chat cannot open it, so it reads as its title.
		const elsewhere = session !== undefined && title !== undefined && /\?host=[^?#&/]+$/.test(session);
		if (!elsewhere && session && !sessionLink(session)) continue;
		const href = session ?? trimBareUrl(whole);
		const name = title?.replace(/\\(.)/g, "$1");
		const chip = session ? undefined : chatLinkChip(href, href);
		parts.push(text.slice(from, match.index));
		if (elsewhere) parts.push(name);
		else if (chip) parts.push(<LinkChip key={match.index} chip={chip} tinted={tinted} onPress={() => open(href)} />);
		else parts.push(<Text key={match.index} accessibilityRole="link" onPress={() => open(href)} style={{ textDecorationLine: "underline" }}>{name ?? href}</Text>);
		from = match.index + (session ? whole.length : href.length);
	}
	return <Text selectable={selectable} style={style}>{parts}{text.slice(from)}</Text>;
}
