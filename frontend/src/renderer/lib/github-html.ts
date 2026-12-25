import type { ElementContent, Root } from "hast";
import { rehypeGithubAlerts } from "rehype-github-alerts";
import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";

/**
 * The HTML GitHub itself allows in comments, as GitHub renders it: bots like
 * CodeRabbit write `<details>` sections, `<dl>` indents and badge images, and
 * those read as their structure rather than as literal tags. rehype-sanitize's
 * default schema is GitHub's own allowlist; it drops scripts, styles, event
 * handlers and HTML comments (a bot's hidden state). `<picture>`/`<source>`
 * unwrap to the `<img>` inside them, after selecting a trusted theme variant.
 */
const schema = {
	...defaultSchema,
	tagNames: defaultSchema.tagNames?.filter((tag) => tag !== "picture" && tag !== "source"),
	protocols: { ...defaultSchema.protocols, href: [...(defaultSchema.protocols?.href ?? []), "ao"] },
};

export function isReviewAsset(src: unknown): src is string {
	return typeof src === "string" && /^https:\/\/storage\.googleapis\.com\/coderabbit_public_assets\/(?:[\w-]+\/)*[\w-]+\.(?:svg|gif|png)$/.test(src);
}

function prepareComment(theme: string) {
	function prepare(child: ElementContent): ElementContent[] {
		if (child.type !== "element") return [child];
		if (child.tagName === "source") return [];
		if (child.tagName === "picture") {
			const variant = child.children.find((item) => item.type === "element" && item.tagName === "source"
				&& item.properties.media === `(prefers-color-scheme: ${theme})`);
			const image = child.children.find((item) => item.type === "element" && item.tagName === "img");
			if (image?.type === "element" && isReviewAsset(image.properties.src)
				&& variant?.type === "element" && isReviewAsset(variant.properties.srcSet)) {
				image.properties.src = variant.properties.srcSet;
			}
			return child.children.flatMap(prepare);
		}
		child.children = child.children.flatMap(prepare);
		if (child.tagName === "blockquote") {
			const paragraph = child.children.find((item) => item.type === "element" && item.tagName === "p");
			if (paragraph?.type === "element") {
				const [marker, lineBreak] = paragraph.children;
				if (marker?.type === "text" && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i.test(marker.value)
					&& lineBreak?.type === "element" && lineBreak.tagName === "br") {
					paragraph.children[1] = { type: "text", value: "\n" };
				}
			}
		}
		return child.tagName === "p" && !child.children.length ? [] : [child];
	}
	return (tree: Root) => {
		tree.children = tree.children.flatMap((child) => child.type === "doctype" ? [] : prepare(child));
	};
}

export function commentPlugins(theme: string): Options["rehypePlugins"] {
	return [rehypeRaw, [rehypeSanitize, {
		...schema,
		tagNames: [...(schema.tagNames ?? []), "picture", "source"],
		attributes: { ...schema.attributes, img: ["src", "alt", "width", "height"], source: ["media", "srcSet"] },
	}], [prepareComment, theme], [rehypeGithubAlerts, {}]];
}

/** For chat, which never loads remote images: an `<img>` keeps no attributes. */
export const GITHUB_HTML_REHYPE_NO_IMAGES: Options["rehypePlugins"] = [rehypeRaw, [rehypeSanitize, {
	...schema,
	attributes: { ...schema.attributes, img: [], code: [["className", /^language-./, "math-inline", "math-display"]] },
}]];

/**
 * Whether an image is an inline icon (CodeRabbit's 12–16px glyphs beside a
 * heading) rather than content: no alt text, and every size it is given is icon-sized. Such an
 * image adds nothing to read, so it is left out instead of shown as an
 * "Image" chip in the middle of a sentence.
 */
export function isDecorativeIcon(alt: string | undefined, width: unknown, height: unknown): boolean {
	if (alt?.trim()) return false;
	const size = (value: unknown) => {
		const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
		return Number.isFinite(parsed) ? parsed : undefined;
	};
	// Every size it gives is icon-sized: a 600×32 banner is content, not a glyph.
	const sizes = [size(width), size(height)].filter((value): value is number => value !== undefined);
	return sizes.length > 0 && sizes.every((value) => value <= 32);
}
