import type { ElementContent, Root } from "hast";
import { useEffect, useMemo, useState } from "react";
import { decodePath } from "./workspace-file-path";

type EmojiNames = Record<string, string>;

// :rocket:, and :100: only on its own, so a time such as 10:30:45 is not one. `::` is matched to step over paths like a::b::c.
const CODE = /::+|(?<!\w):\d+:(?!\w)|:(?!\d+:|-+:)[a-z\d_+-]{1,64}:/g;

/** Whether a link shows its own address: `www.` links and emails gain a scheme. */
function isBareLink(text: string, href: unknown): boolean {
	const shown = decodePath(text);
	return typeof href === "string" && ["", "http://", "mailto:"].some((scheme) => decodePath(href) === scheme + shown);
}

let loaded: EmojiNames | undefined;

/** GitHub's emoji by name, loaded once a text holds a code outside its own code. */
export function useEmojiNames(body: string): EmojiNames | undefined {
	const [names, setNames] = useState(loaded);
	const needed = useMemo(() => body.replace(/(`+)[^`]+\1/g, "").match(CODE)?.some((code) => !code.startsWith("::")), [body]);
	useEffect(() => {
		if (!needed || names) return;
		void import("gemoji").then(({ nameToEmoji }) => {
			loaded = nameToEmoji;
			setNames(nameToEmoji);
		}).catch(() => undefined);
	}, [needed, names]);
	return names;
}

/** Writes emoji for the codes GitHub knows, and leaves code and bare links as written. Runs after sanitizing, and only changes text. */
export function rehypeGitHubEmoji(names?: EmojiNames) {
	const visit = (children: ElementContent[]) => {
		for (const child of children) {
			if (child.type === "text") {
				child.value = child.value.replace(CODE, (code) => {
					const name = code.slice(1, -1);
					return names && Object.hasOwn(names, name) ? names[name]! : code;
				});
			}
			if (child.type !== "element" || child.tagName === "code" || child.tagName === "pre") continue;
			const [only] = child.children;
			if (child.tagName === "a" && only?.type === "text" && isBareLink(only.value, child.properties.href)) continue;
			visit(child.children);
		}
	};
	return (tree: Root) => {
		if (names) visit(tree.children as ElementContent[]);
	};
}
