import { useContext, useEffect, useMemo, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Image } from "@/components/app-icons";
import { commentPlugins, isDecorativeIcon, isGitHubImage, isReviewAsset } from "../lib/github-html";
import { useMainViewVisible } from "../lib/main-view-visibility";
import { fenceOf } from "../lib/markdown-fence";
import { mayLoadOutsideContent } from "../lib/mermaid-diagram";
import { cn } from "../lib/utils";
import { useResolvedTheme } from "../stores/ui-store";
import { AppBrowserLinkContext, AppLink } from "./AppLink";
import { MermaidBlock } from "./chat/MermaidBlock";
import { InspectorPanelVisibleContext } from "./InspectorPanelVisibleContext";
import { linksOnlyImages, PRDescriptionImage } from "./PRDescriptionImage";
import { PRImageGallery, type DescriptionImage } from "./PRImageGallery";
import { Pressable } from "./ui/pressable";
import { VideoPlayer } from "./VideoPlayer";

/**
 * How GitHub's HTML reads in AO's type: `<details>` sections fold under their
 * summary, `<dl><dd>` indents, keys look like keys, alerts keep their colour.
 * Shared by the PR's description, comments and reviews.
 */
export const githubHtmlClass = cn(
	"[&_details]:my-3 [&_details[open]>summary]:mb-2 [&_details_details]:ml-3",
	"[&_summary]:font-semibold [&_summary]:text-foreground [&_summary]:select-none",
	"[&_summary>*]:inline [&_summary_p]:my-0",
	"[&_dl]:my-1 [&_dd]:ml-0 [&_dt]:font-semibold [&_dt]:text-foreground",
	"[&_hr]:my-2 [&_hr]:border-border/70",
	"[&_h4]:mt-2 [&_h4]:mb-1 [&_h4]:font-semibold [&_h5]:mt-2 [&_h5]:mb-1 [&_h5]:font-semibold [&_h6]:my-1 [&_h6]:font-normal",
	"[&_kbd]:rounded [&_kbd]:border [&_kbd]:border-border [&_kbd]:bg-muted/60 [&_kbd]:px-1 [&_kbd]:font-mono [&_kbd]:text-[0.92em]",
	"[&_table]:my-1.5 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse",
	"[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:px-2 [&_th]:py-1 [&_th]:font-semibold [&_th]:text-foreground",
	"[&_input[type=checkbox]]:mr-1.5 [&_input[type=checkbox]]:align-middle [&_li:has(>input[type=checkbox])]:list-none",
	"[&_.markdown-alert]:my-3 [&_.markdown-alert]:border-l-4 [&_.markdown-alert]:px-4 [&_.markdown-alert]:py-1",
	"[&_.markdown-alert-title]:flex [&_.markdown-alert-title]:items-center [&_.markdown-alert-title]:font-semibold [&_.octicon]:fill-current",
	"[&_.markdown-alert-note]:border-markdown-link [&_.markdown-alert-note>.markdown-alert-title]:text-markdown-link",
	"[&_.markdown-alert-tip]:border-success [&_.markdown-alert-tip>.markdown-alert-title]:text-success",
	"[&_.markdown-alert-important]:border-status-merged [&_.markdown-alert-important>.markdown-alert-title]:text-status-merged",
	"[&_.markdown-alert-warning]:border-warning [&_.markdown-alert-warning>.markdown-alert-title]:text-warning",
	"[&_.markdown-alert-caution]:border-destructive [&_.markdown-alert-caution>.markdown-alert-title]:text-destructive",
	"[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-2 [&_blockquote]:text-muted-foreground",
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
	"[&_li]:my-0.5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-4 [&_p]:my-1.5 [&_pre]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-md",
	"[&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/40 [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
	"[&_strong]:font-semibold [&_strong]:text-foreground [&_em]:text-muted-foreground [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-4 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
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

/** Whether the media can be seen, and whether it failed. GitHub publishes a new attachment minutes after it is posted, so each time it is shown again it gets another try. */
function useMediaState() {
	const [failed, setFailed] = useState(false);
	const mainViewVisible = useMainViewVisible();
	const visible = useContext(InspectorPanelVisibleContext) && mainViewVisible;
	useEffect(() => setFailed(false), [visible]);
	return { failed, setFailed, visible };
}

/** Stops videos whose part of a comment folds away: they stay on the page, so they would play on with no controls. */
export function pauseVideos(folded: Element | null) {
	folded?.querySelectorAll("video").forEach((video) => video.pause());
}

/** A picture on GitHub, at the size its author gave it. It opens the gallery; one that cannot load becomes a link to it. */
function GitHubImage({ alt, src, width, height, onOpen }: { alt?: string; src: string; width?: number | string; height?: number | string; onOpen: (event: MouseEvent<HTMLButtonElement>) => void }) {
	const { t } = useTranslation();
	const { failed, setFailed } = useMediaState();
	const name = alt?.trim() || t("pr.description.image");
	if (failed) return <AppLink href={src} rel="noopener noreferrer" target="_blank"><Image aria-hidden="true" className="mr-1 inline size-icon-xs align-middle" />{name}</AppLink>;
	return (
		<Pressable aria-label={t("pr.description.openImage", { name })} className="my-1 inline-block max-w-full rounded-md align-top focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60" data-alt={alt} data-pr-image={src} onClick={onOpen} type="button">
			<img alt={alt ?? ""} className="max-w-full rounded-md border border-border" height={height} loading="lazy" onError={() => setFailed(true)} referrerPolicy="no-referrer" src={src} width={width} />
		</Pressable>
	);
}

/** A video attached on GitHub; one that cannot load becomes a link to it. */
function GitHubVideo({ src, children }: { src: string; children?: ReactNode }) {
	const { failed, setFailed, visible } = useMediaState();
	if (failed) return <AppLink href={src} rel="noopener noreferrer" target="_blank">{children || src}</AppLink>;
	return (
		<div className="my-2 w-full max-w-2xl overflow-hidden rounded-lg border border-border bg-surface/60">
			<VideoPlayer
				active={visible}
				autoPlay={false}
				className="h-auto [&:fullscreen]:h-full [&:fullscreen_video]:max-h-none"
				controlsClassName="px-2 pb-2 [:fullscreen_&]:p-0 [:fullscreen_&]:pt-2"
				label={src}
				onError={() => setFailed(true)}
				src={src}
				videoClassName="max-h-112 rounded-none bg-black focus-visible:-outline-offset-2 [:fullscreen_&]:rounded-md"
			/>
		</div>
	);
}

// The body's own code styles would outrank the block's on its source view.
const mermaidClass = cn(
	"my-3 [&>*]:my-0",
	"[&_pre]:my-0! [&_pre]:rounded-none! [&_pre]:border-0! [&_pre]:bg-transparent! [&_pre]:px-3! [&_pre]:pt-1! [&_pre]:pb-3! [&_pre_code]:text-xs!",
);

function MermaidFence({ code }: { code: string }) {
	const openBrowser = useContext(AppBrowserLinkContext);
	return <div className={mermaidClass}><MermaidBlock code={code} onLinkOpen={openBrowser} /></div>;
}

/**
 * A PR description's, comment's or review's markdown with the HTML GitHub
 * allows in it, sanitized to GitHub's own allowlist (see commentPlugins). The
 * caller sets the typography.
 */
export function GitHubMarkdown({ body, className }: { body: string; className?: string }) {
	const theme = useResolvedTheme();
	const [gallery, setGallery] = useState<{ images: DescriptionImage[]; index: number | null }>({ images: [], index: null });
	const components = useMemo<Components>(() => {
		const openImage = ({ currentTarget }: MouseEvent<HTMLButtonElement>) => {
			const shown = [...currentTarget.closest("[data-github-markdown]")!.querySelectorAll<HTMLElement>("[data-pr-image]")];
			setGallery({ images: shown.map(({ dataset }) => ({ alt: dataset.alt ?? "", src: dataset.prImage! })), index: shown.indexOf(currentTarget) });
		};
		return {
			a: ({ node, href, children }) => {
				if (linksOnlyImages(node) && node?.children.some((child) => child.type === "element" && !isReviewAsset(child.properties.src))) {
					return <>{children}</>;
				}
				return <AppLink href={href} rel="noopener noreferrer" target="_blank">{children}</AppLink>;
			},
			img: ({ alt, src, width, height }) => {
				if (isReviewAsset(src)) return <ReviewAsset alt={alt} height={height} key={src} src={src} width={width} />;
				if (isDecorativeIcon(alt, width, height)) return null;
				if (isGitHubImage(src)) return <GitHubImage alt={alt} height={height} key={src} onOpen={openImage} src={src} width={width} />;
				return <PRDescriptionImage alt={alt} src={typeof src === "string" ? src : undefined} />;
			},
			details: ({ node: _node, ...props }) => <details {...props} onToggle={({ currentTarget }) => { if (!currentTarget.open) pauseVideos(currentTarget); }} />,
			pre: ({ node: _node, children, ...props }) => {
				const fence = fenceOf(children);
				// Anyone can write a PR: a diagram that could load from another host stays source.
				const drawn = fence?.language?.toLowerCase() === "mermaid" && !mayLoadOutsideContent(fence.code);
				return drawn ? <MermaidFence code={fence.code} /> : <pre {...props}>{children}</pre>;
			},
			video: ({ src, children }) => typeof src === "string" ? <GitHubVideo key={src} src={src}>{children}</GitHubVideo> : null,
		};
	}, []);
	return (
		<div className={className} data-github-markdown="">
			<ReactMarkdown components={components} rehypePlugins={commentPlugins(theme)} remarkPlugins={[remarkGfm]}>{body}</ReactMarkdown>
			<PRImageGallery images={gallery.images} index={gallery.index} onIndexChange={(index) => setGallery((current) => ({ ...current, index }))} />
		</div>
	);
}

/** A PR comment's markdown, in the comments' typography. */
export function PRMarkdown({ body, className }: { body: string; className?: string }) {
	return <GitHubMarkdown body={body} className={cn(bodyClass, className)} />;
}
