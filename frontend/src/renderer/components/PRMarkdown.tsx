import { useState, type ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { commentPlugins, isDecorativeIcon, isReviewAsset } from "../lib/github-html";
import { cn } from "../lib/utils";
import { useResolvedTheme } from "../stores/ui-store";
import { AppLink } from "./AppLink";
import { linksOnlyImages, PRDescriptionImage } from "./PRDescriptionImage";

/**
 * How GitHub's comment HTML reads in AO's type: `<details>` sections fold
 * under their summary, `<dl><dd>` indents, keys look like keys. Shared by
 * the PR's comments and the inspector's reviews so a bot reads the same in both.
 */
export const githubHtmlClass = cn(
	"[&_details]:my-3 [&_details[open]>summary]:mb-2 [&_details_details]:ml-3",
	"[&_summary]:cursor-pointer [&_summary]:font-semibold [&_summary]:text-foreground [&_summary]:select-none",
	"[&_summary>*]:inline [&_summary_p]:my-0",
	"[&_dl]:my-1 [&_dd]:ml-0 [&_dt]:font-semibold [&_dt]:text-foreground",
	"[&_hr]:my-2 [&_hr]:border-border/70",
	"[&_h4]:mt-2 [&_h4]:mb-1 [&_h4]:font-semibold [&_h5]:mt-2 [&_h5]:mb-1 [&_h5]:font-semibold [&_h6]:my-1 [&_h6]:font-normal",
	"[&_kbd]:rounded [&_kbd]:border [&_kbd]:border-border [&_kbd]:bg-muted/60 [&_kbd]:px-1 [&_kbd]:font-mono [&_kbd]:text-[0.92em]",
	"[&_table]:my-1.5 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse",
	"[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:font-semibold [&_th]:text-foreground",
	"[&_input[type=checkbox]]:mr-1.5 [&_input[type=checkbox]]:align-middle [&_li:has(>input[type=checkbox])]:list-none",
);

// The review summary's typography, for PR comments and their preview.
const bodyClass = cn(
	// Comment text reads at full contrast, like a PR page; code stays the size of the words around it.
	"min-w-0 select-text break-words text-control leading-[1.5] text-foreground",
	"[&_a]:text-markdown-link [&_a]:underline [&_a]:underline-offset-2",
	"[&_code]:rounded [&_code]:bg-muted/70 [&_code]:px-1 [&_code]:py-px [&_code]:font-mono [&_code]:text-[0.92em] [&_code]:text-foreground [&_code]:[overflow-wrap:anywhere]",
	"[&_h1]:text-heading [&_h2]:text-heading-sm [&_h3]:text-subtitle",
	"[&_:is(h1,h2,h3)]:mt-5 [&_:is(h1,h2,h3)]:mb-3 [&_:is(h1,h2,h3)]:font-semibold [&_:is(h1,h2,h3)]:leading-tight",
	"[&_:is(h1,h2)]:border-b [&_:is(h1,h2)]:border-border [&_:is(h1,h2)]:pb-2",
	"[&_.markdown-alert]:my-3 [&_.markdown-alert]:border-l-4 [&_.markdown-alert]:px-4 [&_.markdown-alert]:py-1",
	"[&_.markdown-alert-title]:flex [&_.markdown-alert-title]:items-center [&_.markdown-alert-title]:font-semibold [&_.octicon]:fill-current",
	"[&_.markdown-alert-note]:border-markdown-link [&_.markdown-alert-note>.markdown-alert-title]:text-markdown-link",
	"[&_.markdown-alert-tip]:border-success [&_.markdown-alert-tip>.markdown-alert-title]:text-success",
	"[&_.markdown-alert-important]:border-status-merged [&_.markdown-alert-important>.markdown-alert-title]:text-status-merged",
	"[&_.markdown-alert-warning]:border-warning [&_.markdown-alert-warning>.markdown-alert-title]:text-warning",
	"[&_.markdown-alert-caution]:border-destructive [&_.markdown-alert-caution>.markdown-alert-title]:text-destructive",
	"[&_li]:my-0.5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:my-1.5 [&_pre]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md",
	"[&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/40 [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
	"[&_strong]:font-semibold [&_strong]:text-foreground [&_em]:text-muted-foreground [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-4 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
	"[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-2 [&_blockquote]:text-muted-foreground",
	githubHtmlClass,
);

function ReviewAsset({ src, alt, width, height }: ComponentProps<"img">) {
	const [failed, setFailed] = useState(false);
	if (failed) return <>{alt}</>;
	return (
		<img
			alt={alt ?? ""}
			className="inline-block max-w-full align-middle"
			height={height}
			loading="lazy"
			onError={() => setFailed(true)}
			referrerPolicy="no-referrer"
			src={src}
			width={width}
		/>
	);
}

const markdownComponents: Components = {
	a: ({ node, href, children }) => {
		if (linksOnlyImages(node) && node?.children.some((child) => child.type === "element" && !isReviewAsset(child.properties.src))) {
			return <>{children}</>;
		}
		return <AppLink href={href} rel="noopener noreferrer" target="_blank">{children}</AppLink>;
	},
	img: ({ alt, src, width, height }) => {
		if (isReviewAsset(src)) return <ReviewAsset alt={alt} height={height} key={src} src={src} width={width} />;
		if (isDecorativeIcon(alt, width, height)) return null;
		return <PRDescriptionImage alt={alt} src={typeof src === "string" ? src : undefined} />;
	},
};

/**
 * A PR comment's or review's markdown with the HTML GitHub allows in it,
 * sanitized to GitHub's own allowlist (see commentPlugins), without a
 * wrapper: the caller sets the typography.
 */
export function GitHubMarkdown({ body }: { body: string }) {
	const theme = useResolvedTheme();
	return <ReactMarkdown components={markdownComponents} rehypePlugins={commentPlugins(theme)} remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>;
}

/** A PR comment's markdown, in the comments' typography. */
export function PRMarkdown({ body, className }: { body: string; className?: string }) {
	return (
		<div className={cn(bodyClass, className)}>
			<GitHubMarkdown body={body} />
		</div>
	);
}
