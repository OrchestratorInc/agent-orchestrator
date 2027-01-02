import type { Element, ElementContent, Root } from "hast";
import { rehypeGithubAlerts } from "rehype-github-alerts";
import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeSlug from "rehype-slug";
import { rehypeGitHubEmoji } from "./github-emoji";
import { rehypeGitHubText } from "./github-references";

/**
 * The HTML GitHub itself allows in descriptions and comments, as GitHub renders it: bots like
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

function rehypeNormalizeWebSchemes() {
	return function walk(parent: Root | Element) {
		for (const node of parent.children) {
			if (node.type !== "element") continue;
			const key = node.tagName === "a" ? "href" : node.tagName === "img" ? "src" : undefined;
			if (key && typeof node.properties[key] === "string") {
				node.properties[key] = node.properties[key].replace(/^https?:/i, (scheme) => scheme.toLowerCase());
			}
			walk(node);
		}
	};
}

export function isReviewAsset(src: unknown): src is string {
	return typeof src === "string" && /^https:\/\/storage\.googleapis\.com\/coderabbit_public_assets\/(?:[\w-]+\/)*[\w-]+\.(?:svg|gif|png)$/.test(src);
}

/** Images on GitHub's own hosts load in place. Any other host only loads once the reader opens the image. */
export function isGitHubImage(src: unknown): src is string {
	return typeof src === "string" && /^https:\/\/(?:github\.com|[\w-]+\.(?:githubusercontent|githubapp)\.com)\/\S*$/.test(src);
}

const GITHUB_ASSET = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+$/i;

/** The player for an attachment link alone in its paragraph or table cell, where GitHub plays it. A link holding a picture shows the picture. */
function assetPlayer({ children: [link, ...rest] }: Element): Element | undefined {
	if (rest.length || link?.type !== "element" || link.tagName !== "a" || link.children.some((child) => child.type !== "text")) return undefined;
	const src = link.properties.href;
	return typeof src === "string" && GITHUB_ASSET.test(src) ? { type: "element", tagName: "video", properties: { src }, children: link.children } : undefined;
}

function prepareComment(theme: string) {
	function prepare(child: ElementContent): ElementContent[] {
		if (child.type !== "element") return [child];
		if (child.tagName === "video") {
			const source = child.children.find((item) => item.type === "element" && item.tagName === "source");
			const src = child.properties.src ?? (source?.type === "element" ? source.properties.src : undefined);
			if (typeof src !== "string") return [];
			return [GITHUB_ASSET.test(src)
				? { type: "element", tagName: "video", properties: { src }, children: [] }
				: { type: "element", tagName: "a", properties: { href: src }, children: [{ type: "text", value: src }] }];
		}
		if (child.tagName === "source") return [];
		const player = child.tagName === "p" || child.tagName === "td" ? assetPlayer(child) : undefined;
		if (player) return [child.tagName === "p" ? player : { ...child, children: [player] }];
		if (child.tagName === "picture") {
			const variant = child.children.find((item) => item.type === "element" && item.tagName === "source"
				&& item.properties.media === `(prefers-color-scheme: ${theme})`);
			const image = child.children.find((item) => item.type === "element" && item.tagName === "img");
			const loads = (src: unknown): src is string => isReviewAsset(src) || isGitHubImage(src);
			if (image?.type === "element" && loads(image.properties.src)
				&& variant?.type === "element" && loads(variant.properties.srcSet)) {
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
		if (child.tagName !== "p") return [child];
		const [only, ...rest] = child.children.filter((item) => item.type !== "text" || item.value.trim());
		return !child.children.length ? [] : only?.type === "element" && only.tagName === "video" && !rest.length ? [only] : [child];
	}
	return (tree: Root) => {
		tree.children = tree.children.flatMap((child) => child.type === "doctype" ? [] : prepare(child));
	};
}

export function commentPlugins(theme: string, prUrl?: string, emoji?: Record<string, string>): Options["rehypePlugins"] {
	// Headings get their ids before sanitizing, which prefixes every id as GitHub does.
	return [rehypeRaw, rehypeNormalizeWebSchemes, rehypeSlug, [rehypeSanitize, {
		...schema,
		tagNames: [...(schema.tagNames ?? []), "picture", "source", "video"],
		attributes: { ...schema.attributes, img: ["src", "alt", "width", "height"], source: ["media", "src", "srcSet"], video: ["src"] },
	}], [prepareComment, theme], [rehypeGithubAlerts, {}], [rehypeGitHubText, prUrl], [rehypeGitHubEmoji, emoji]];
}

/** For chat, which never loads remote images: an `<img>` keeps no attributes. */
export const GITHUB_HTML_REHYPE_NO_IMAGES: Options["rehypePlugins"] = [rehypeRaw, rehypeNormalizeWebSchemes, [rehypeSanitize, {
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
