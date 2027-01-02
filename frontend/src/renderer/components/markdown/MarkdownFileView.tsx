import type { FilesSource } from "../../hooks/useSessionWorkspaceFiles";
/**
 * Shared rendered view for Markdown files, including artifact thumbnails,
 * expanded previews, and the sidebar's file viewer.
 *
 * Also shown alongside a Markdown file's diff. The Markdown structure uses
 * github-markdown-css with AO theme tokens shared across every
 * file surface.
 *
 * Two choices carried over from `ChatMarkdown.tsx`, for the same reasons:
 *
 *   - `rehype-raw` is deliberately absent. A worker's markdown file is agent-
 *     produced content; markdown-only is the whole sanitization story and there
 *     is no schema to get wrong — except ```mermaid fences, which render as
 *     diagrams through the shared `MermaidBlock` (strict mode plus DOMPurify,
 *     active-content tags forbidden), and formulas, which the shared
 *     `MathFormula` typesets with KaTeX's `trust: false`, matching the chat surface.
 *   - Fenced code reuses the app's highlighter (`lib/code-highlight.ts`).
 *     Its WebAssembly runs under the renderer's existing `wasm-unsafe-eval`, and
 *     its syntax classes use AO's existing palette in both themes.
 *
 * Document colors follow AO's active CSS tokens, including custom themes,
 * rather than the operating system's preferred color scheme.
 */

import Markdown, { type Components } from "react-markdown";
import type { PluggableList } from "unified";
import remarkGfm from "remark-gfm";
import { rehypeGithubAlerts } from "rehype-github-alerts";
import rehypeSlug from "rehype-slug";
import rehypeAutolinkHeadings from "rehype-autolink-headings";
import { memo, useCallback, useMemo, useRef, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { DRAW_WHOLE_CHARS, useBlocksNearScreen, useCopyUndrawn } from "../../hooks/useBlocksNearScreen";
import { useMarkdownFontsReady } from "../../hooks/useMarkdownFontsReady";
import { usePartlyDrawnFind, type PartlyDrawnText } from "../../hooks/usePartlyDrawnFind";
import { findBlocks } from "../../lib/chat-find";
import { canonicalLanguage } from "../../lib/code-highlight";
import { fenceOf } from "../../lib/markdown-fence";
import { isWebLink } from "../../lib/external-link-policy";
import { isInlineMath, remarkMath } from "../../lib/remark-math";
import { estimatedChunkHeight, headingIndex, markdownDefinitions, rehypeWholeFile, splitMarkdown, withDefinitions, type MarkdownPart } from "../../lib/markdown-chunks";
import { stripMarkdownFrontmatter } from "../../lib/markdown-frontmatter";
import { useUiStore } from "../../stores/ui-store";
import { cn } from "../../lib/utils";
import { CopyButton } from "../chat/CopyButton";
import { HighlightedCode } from "../chat/HighlightedCode";
import { MermaidBlock } from "../chat/MermaidBlock";
import { MathFormula } from "../chat/MathFormula";
import "../chat/code-theme.css";
import "github-markdown-css/github-markdown.css";
import "./markdown-file.css";
import { MarkdownFileContext } from "./markdown-file-context";
import { MarkdownImage, MarkdownImageLinkScope } from "./MarkdownImage";
import { MediaGalleryProvider } from "../MediaViewer";
import { MarkdownExternalLink } from "./MarkdownExternalLink";

const REMARK_PLUGINS = [remarkGfm];
const MATH_REMARK_PLUGINS = [remarkGfm, remarkMath];

// rehype-slug must run before rehype-autolink-headings, which reads the `id`
// the former just attached. The anchor mirrors GitHub's own markup exactly
// (`.anchor` > `.octicon.octicon-link`) so github-markdown-css's own hover-
// reveal CSS applies with no extra styling of our own.
const rehypePlugins = (headingIds?: ReadonlyMap<string, string>, listStart?: number): PluggableList => [
	[rehypeGithubAlerts, {}],
	rehypeSlug,
	...(headingIds ? [[rehypeWholeFile, headingIds, listStart] satisfies PluggableList[number]] : []),
	[
		rehypeAutolinkHeadings,
		{
			properties: { className: ["anchor"], ariaHidden: true, tabIndex: -1 },
			content: { type: "element", tagName: "span", properties: { className: ["octicon", "octicon-link"] }, children: [] },
		},
	],
];
const REHYPE_PLUGINS = rehypePlugins();

const NO_CHUNKS: MarkdownPart[] = [];

const MarkdownChunk = memo(function MarkdownChunk({ components, definitions, headingIds, listStart, remarkPlugins, source }: { components: Components; definitions: ReadonlyMap<string, string>; headingIds: ReadonlyMap<string, string>; listStart?: number; remarkPlugins: PluggableList; source: string }) {
	const plugins = useMemo(() => rehypePlugins(headingIds, listStart), [headingIds, listStart]);
	return <Markdown remarkPlugins={remarkPlugins} rehypePlugins={plugins} components={components}>{withDefinitions(source, definitions)}</Markdown>;
});

export function MarkdownFileView({
	sessionId,
	hostId,
	filePath,
	content,
	truncated,
	version,
	artifactOrigin,
	snapshotSource,
	presentation = "document",
	documentLook = false,
}: {
	sessionId: string;
	hostId?: string;
	filePath: string;
	content: string;
	/** `content` is only the first part of the file, so Find covers no more. */
	truncated: boolean;
	/** The file detail's load timestamp, for cache-busting relative images. */
	version: number;
	/** Origin serving the artifact directory, for artifact markdown images. */
	artifactOrigin?: string;
	snapshotSource?: Extract<FilesSource,{kind:"snapshot"}>;
	/** Thumbnails share document styling without nested links or controls. A card is one of a document its viewer edits. A part is only its content, for a document that has the rest around it. */
	presentation?: "document" | "thumbnail" | "card" | "part";
	/** The look of documents, from the More Artifacts switch. */
	documentLook?: boolean;
}) {
	const { t } = useTranslation();
	const fontsReady = useMarkdownFontsReady();
	const card = presentation === "card";
	const thumbnail = presentation === "thumbnail" || card;
	const body = useMemo(() => presentation === "part" ? content : stripMarkdownFrontmatter(content), [content, presentation]);
	const long = !thumbnail && presentation !== "part" && body.length > DRAW_WHOLE_CHARS;
	const chunks = useMemo(() => long ? splitMarkdown(body) : NO_CHUNKS, [body, long]);
	const definitions = useMemo(() => markdownDefinitions(long ? body : ""), [body, long]);
	const headings = useMemo(() => headingIndex(chunks), [chunks]);
	const estimates = useMemo(() => chunks.map(({ text }) => estimatedChunkHeight(text)), [chunks]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const renderMath = useUiStore((state) => state.renderMath);
	const contextValue = useMemo(() => ({ sessionId, hostId, filePath, version, artifactOrigin, snapshotSource }), [sessionId, hostId, filePath, version, artifactOrigin,snapshotSource]);

	// Heading slugs are unique per rendered file, not per document, and the Files
	// tab expands many files at once — two open READMEs both containing
	// "## Overview" put two `id="overview"` in the same DOM. Resolving inside this
	// file's own container is what keeps a fragment link on the file it was
	// written in; `document.getElementById` would hand back whichever came first.
	// It also leaves a hand-written `[x](#overview)` working, which prefixing the
	// slugs would have broken.
	const { drawn, height, show } = useBlocksNearScreen(bodyRef, chunks.length, chunks);
	const findText = useMemo<PartlyDrawnText | null>(() => {
		if (!long) return null;
		const read = new Map<number, string[]>();
		return {
			count: chunks.length,
			texts: (part) => {
				const texts = read.get(part) ?? findBlocks(withDefinitions(chunks[part]!.text, definitions), true, renderMath);
				read.set(part, texts);
				return texts;
			},
			drawn: () => Array.from(bodyRef.current?.querySelectorAll<HTMLElement>("[data-drawn]") ?? [], (chunk) => [Number(chunk.dataset.block), chunk] as const),
			show,
		};
	}, [chunks, definitions, long, renderMath, show]);
	usePartlyDrawnFind(bodyRef, findText, truncated);
	useCopyUndrawn(bodyRef, ({ first, last, partOf }) => chunks.slice(first, last + 1).map(({ source }, index) => (index === 0 || index === last - first ? partOf(first + index) : undefined) ?? source).join("\n"));
	const onFragmentClick = useCallback((fragment: string) => {
		const id = fragment.slice(1);
		if (!id) return;
		const chunk = headings.chunkOf.get(id);
		if (chunk !== undefined) {
			show(chunk);
			bodyRef.current?.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "start" });
			return;
		}
		bodyRef.current
			?.querySelector(`[id="${CSS.escape(id)}"]`)
			?.scrollIntoView({ behavior: "smooth", block: "start" });
	}, [headings, show]);

	const components = useMemo<Components>(
		() => ({
			pre: ({ children }) => {
				const fence = fenceOf(children);
				if (!fence) return <>{children}</>;
				// Diagrams render through the same sandboxed SVG path as chat;
				// a markdown preview that showed source where chat showed a
				// picture would disagree with the conversation about the file.
				if (fence.language?.toLowerCase() === "mermaid") {
					return <MermaidBlock code={fence.code} interactive={!thumbnail} />;
				}
				if (fence.language?.toLowerCase() === "math") return <MathFormula tex={fence.code} display />;
				return (
					<div className="group/md-code relative">
						<pre className="markdown-code">
							<code>
								<HighlightedCode code={fence.code} language={canonicalLanguage(fence.language)} />
							</code>
						</pre>
						{/* Hover-revealed, and focus-revealed so the keyboard can reach it. */}
						{thumbnail ? null : <div className="pointer-events-none absolute inset-y-2 right-2">
							<CopyButton
								compact
								className="pointer-events-auto sticky top-2 bg-background opacity-0 transition-opacity focus-visible:opacity-100 group-hover/md-code:opacity-100"
								label={t("files.copyCode")}
								text={fence.code}
							/>
						</div>}
					</div>
				);
			},

			code: ({ node: _node, className, children, ...rest }) =>
				isInlineMath(className) ? (
					<MathFormula tex={String(children ?? "")} />
				) : (
					<code className={className} {...rest}>
						{children}
					</code>
				),

			...(documentLook ? { table: ({ node: _node, ...rest }) => <div className="markdown-table board-scrollbar"><table {...rest} /></div> } : {}),

			// Never reachable in a card, and not greyed out, as in the document.
			...(card ? { input: ({ node: _node, disabled: _disabled, ...rest }) => <input {...rest} readOnly /> } : {}),

			img: ({ src, alt }) => <MarkdownImage interactive={!thumbnail} src={typeof src === "string" ? src : undefined} alt={alt} />,

			// A dispatcher, not a single link renderer: a same-page heading fragment
			// scrolls to that heading; a genuine http(s)/mailto link opens
			// externally; a relative link to another repo file (`./OTHER.md`) has no
			// in-app navigation target today, so it renders as inert text rather than
			// a link that would silently do nothing (or worse, navigate the app
			// shell).
			a: ({ href, children, node: _node, ...rest }) => {
				if (thumbnail) return <span data-card-link={card ? "" : undefined}>{children}</span>;
				if (!href) return <>{children}</>;
				if (href.startsWith("#")) {
					return (
						<a
							href={href}
							{...rest}
							onClick={(event) => {
								event.preventDefault();
								onFragmentClick(href);
							}}
						>
							<MarkdownImageLinkScope>{children}</MarkdownImageLinkScope>
						</a>
					);
				}
				if (isWebLink(href) || href.startsWith("mailto:")) {
					return (
						<MarkdownExternalLink href={href}>
							<MarkdownImageLinkScope>{children}</MarkdownImageLinkScope>
						</MarkdownExternalLink>
					);
				}
				return <span>{children}</span>;
			},
		}),
		[card, documentLook, onFragmentClick, t, thumbnail],
	);
	const remarkPlugins = renderMath ? MATH_REMARK_PLUGINS : REMARK_PLUGINS;
	if (presentation === "part") {
		return (
			<MarkdownFileContext.Provider value={contextValue}>
				<Markdown remarkPlugins={remarkPlugins} rehypePlugins={REHYPE_PLUGINS} components={components}>{content}</Markdown>
			</MarkdownFileContext.Provider>
		);
	}
	return (
		<MarkdownFileContext.Provider value={contextValue}>
			<div className={cn("ao-document-surface min-h-full select-text", thumbnail && "h-full")} inert={thumbnail || undefined}>
				{/* github-markdown-css hangs each heading's `.anchor` link icon 20px
				    into the left gutter (`margin-left: -20px`), so the inline padding
				    must be wider than that or the scroll container clips the icon.
				    Once the fonts are ready, inherit the surrounding pane's visibility. */}
				<div className={cn("markdown-body ao-markdown", documentLook && "ao-document", thumbnail && "min-h-full")} data-drawn-in-part={long ? "" : undefined} ref={bodyRef} style={fontsReady ? undefined : { visibility: "hidden" }}>
					{thumbnail ? (
						<Markdown remarkPlugins={remarkPlugins} rehypePlugins={REHYPE_PLUGINS} components={components}>
							{body.slice(0, 4000)}
						</Markdown>
					) : (
						<MediaGalleryProvider>
							{long ? chunks.map((chunk, index) => (
								<div data-block={index} data-drawn={drawn.has(index) ? "" : undefined} key={index}>
									{drawn.has(index)
										? <MarkdownChunk components={components} definitions={definitions} headingIds={headings.ids[index]!} listStart={chunk.start} remarkPlugins={remarkPlugins} source={chunk.text} />
										: <div aria-hidden="true" className="h-(--undrawn-height)" style={{ "--undrawn-height": `${height(index, estimates[index]!)}px` } as CSSProperties} />}
								</div>
							)) : (
								<Markdown remarkPlugins={remarkPlugins} rehypePlugins={REHYPE_PLUGINS} components={components}>
									{body}
								</Markdown>
							)}
						</MediaGalleryProvider>
					)}
				</div>
			</div>
		</MarkdownFileContext.Provider>
	);
}
