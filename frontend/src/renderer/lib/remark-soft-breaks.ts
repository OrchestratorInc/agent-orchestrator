import type { Parent, Root, RootContent } from "mdast";

/** A newline the author typed is a line break, in a person's chat message and in text on GitHub. */
function splitSoftBreaks(parent: Parent) {
	parent.children = parent.children.flatMap((child): RootContent[] => {
		if ("children" in child) splitSoftBreaks(child as Parent);
		if (child.type !== "text" || !child.value.includes("\n")) return [child];
		return child.value.split("\n").flatMap((value, index): RootContent[] => [
			...(index > 0 ? [{ type: "break" } as const] : []),
			...(value ? [{ type: "text", value } as const] : []),
		]);
	});
}

export function remarkSoftBreaks() {
	return (tree: Root) => splitSoftBreaks(tree);
}
