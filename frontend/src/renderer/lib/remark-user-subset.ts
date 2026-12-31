import type { Processor } from "unified";

/**
 * What markdown leaves literal in a person's own message. Pasted text keeps its
 * look: `# notes` is not a heading, four spaces are not a code block, a `---`
 * under a line is not a rule, and `<Component>` stays visible text. Images,
 * tables, footnotes, link definitions and strikethrough are out for the same
 * reason. The daemon's find splits these messages the same way
 * (`FindUserBlocks`), so change both together.
 */
const USER_LITERAL_CONSTRUCTS = [
	"headingAtx", "setextUnderline", "thematicBreak", "codeIndented", "htmlFlow", "htmlText",
	"definition", "labelStartImage", "table", "strikethrough",
	"gfmFootnoteDefinition", "gfmFootnoteCall", "gfmPotentialFootnoteCall",
];

export function remarkUserSubset(this: Processor) {
	const data = this.data();
	(data.micromarkExtensions ??= []).push({ disable: { null: USER_LITERAL_CONSTRUCTS } });
}
