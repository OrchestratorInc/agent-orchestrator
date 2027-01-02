import type { Element as HastElement } from "hast";
import { rehypeExcerptSource, excerptElementProps } from "../../lib/rehype-excerpt-source";
/**
 * Markdown for agent prose.
 *
 * Agents write markdown — headings, lists, tables, fenced code — and rendering it
 * as preformatted text was showing the syntax instead of the structure. `## Plan`
 * appeared as literal hashes, a table as a wall of pipes, a code block bracketed by
 * visible backticks.
 *
 * Raw HTML is escaped, not rendered. Agent output is only as trustworthy as the
 *     files it just read, so `rehype-raw` runs only where a caller passes it with a
 *     sanitizer (GitHub review bodies); otherwise markdown-only is
 *     the whole sanitization story (a bare `<br>` becomes a markdown line break
 *     via `remark-html-breaks`, never raw HTML) and there is no schema to get wrong, with two
 *     exceptions: ```mermaid fences render as diagrams through `MermaidBlock`,
 *     whose SVG passes through mermaid's strict mode plus DOMPurify with
 *     active-content tags forbidden; and formulas render through `MathFormula`,
 *     whose KaTeX markup is typeset with `trust: false`. Syntax
 *     highlighting keeps that property — it renders a token tree as elements
 *     rather than injecting the highlighter's HTML string.
 *
 * A reply renders through Words while it streams and through react-markdown
 * once it settles. Copy actions continue to use the stored source.
 */

import {
	createContext,
	Fragment,
	memo,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ComponentPropsWithRef,
	type MouseEvent as ReactMouseEvent,
	type ReactElement,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { QueryClientContext } from "@tanstack/react-query";
import { isCloudArtifactFilesQueryKeyOf } from "../../hooks/useCloudArtifacts";
import { cloudSessionsQueryKey, remoteWorkspaceQueryKey, workspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { useTranslation } from "react-i18next";
import { usePointerRest } from "../../hooks/usePointerRest";
import { warmArtifactHoverPreview } from "../../lib/artifact-preview";
import { artifactTitle } from "../../lib/artifacts";
import { artifactFileIcon, artifactTypeLabel } from "../artifact-file-icon";
import { LOCAL_HOST } from "../../lib/hosts";
import Markdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Processor } from "unified";
import { Markdown as WordsMarkdown, type ReactiveIslands } from "@pierre/words/react";
import { ChevronRight, WrapText } from "@/components/app-icons";
import { artifactAtPath } from "../../../../../packages/shared/artifacts/deliverables";
import { ArtifactTileThumbnail } from "../ArtifactSnapshotThumbnail";
import { HoverCard, HoverCardTrigger } from "../ui/hover-card";
import { parseArtifactLink } from "../../lib/session-links";
import { cn } from "../../lib/utils";
import { useLatestCallback } from "../../hooks/useStable";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { isHostLocalWebLink } from "../../lib/loopback";
import { webMarkdownAssetAddress } from "../../lib/markdown-image-resolver";
import { canonicalLanguage, streamingCodeHighlighter } from "../../lib/code-highlight";
import { fenceOf, textOf } from "../../lib/markdown-fence";
import { CODE_ISLAND, COPY_ISLAND, EMOJI_GRAPHEME, GRAPHEME_SEGMENTER, IMAGE_ISLAND, LINK_ISLAND, cellIslands, cellWrap, codeBlockIsland, codeIsland, headingIslands, imageIsland, islandHref, linkIsland, proseIslands, tableScroller, unescapeHtml } from "../../lib/stream-islands";
import { pageHidden } from "../../lib/page-hidden";
import { ChatEntrance, isChatQuiet, isComposerActivelyTyping } from "./chat-entrance";
import { createDollarDelimiters, isInlineMath, remarkMath } from "../../lib/remark-math";
import { remarkSoftBreaks } from "../../lib/remark-soft-breaks";
import { remarkHtmlBreaks } from "../../lib/remark-html-breaks";
import { useUiStore } from "../../stores/ui-store";
import { isAppLink } from "../../lib/app-links";
import { opensInMainView, type SessionOpenOptions } from "../../lib/session-panel";
import { artifactLink, artifactLinkForPath, artifactLinkForTarget, hasArtifactDirectorySegment, isAoLink, isSessionLink, isWebSessionLink, parseSessionLink, remarkSessionLinks, sessionArtifactPath, sessionLinkForWebLink } from "../../lib/session-links";
import { useSessionLinkSource } from "../../lib/use-session-link-navigation";
import type { WorkspaceSummary } from "../../types/workspace";
import {
	isPotentialWorkspaceFileLink,
	isWebLink,
	openLinkInSystemBrowser,
	workspaceFilePath,
} from "../../lib/external-link-policy";
import { AppLink } from "../AppLink";
import { isMarkdownFilePath } from "../../lib/markdown-frontmatter";
import type { MarkdownFilePreviewSource } from "../../lib/markdown-file-preview";
import { MarkdownFrontmatterPreview } from "./MarkdownFrontmatterPreview";
import { LinkFavicon } from "../LinkPreviewCard";
import { GitHubMark, PULL_REQUEST_CHIP_CLASS, PullRequestChipContent, PullRequestHoverCard, pullRequestChipLabel } from "./PullRequestLink";
import { useCachedLinkFavicons } from "../../hooks/useLinkPreview";
import { canLoadLinkFavicon, preloadLinkFavicon, warmArtifactLink } from "../../lib/link-preload";
import { ChatPROwners } from "../../hooks/usePullRequestPreview";
import { readPullRequestLink, remarkPullRequestMentions } from "../../lib/pull-request-link";
import { ChatPathMenu, ChatPathMenuContext } from "../ChatPathMenu";
import { ArtifactLinkPreviewCard, SessionLinkPreviewCard, type SessionLinkPreview } from "../SessionLinkPreviewCard";
import {
	explicitWorkspaceFilePath,
	escapesCurrency,
	createWorkspaceFileLookup,
	isAbsoluteFileReference,
	normalizeWorkspaceFileReference,
	workspaceFileOpenTarget,
	workspaceFileReferenceLine,
	createWorkspaceDirLookup,
	namedPath,
} from "../../lib/workspace-file-path";
import { HighlightedCode } from "./HighlightedCode";
import { MermaidBlock } from "./MermaidBlock";
import { formulaHtml, MathFormula, useKatex } from "./MathFormula";
import { CopyButton } from "./CopyButton";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";
import { CommandRunOutput, RunCommandButton, useCommandSourceId } from "./CommandRuns";
import { commandToRun } from "./replyBubbleParts";
import { ChatFileIcon, FileChip } from "./ChatFileIcon";
import { githubLinkLabel, LINK_CHIP_CLASS, LinkSiteChipContent, LinkSiteIcon, linkSiteLabel } from "./LinkSiteChip";
import { BubbleReplies } from "./BubbleReplies";
import { LinkedSession, LinkedSessionUrl } from "./LinkedSession";
import { PlaceChipContent } from "./PlaceChip";
import { AOMascot } from "../AOMascot";
import { ChipLabel, COMPOSER_CHIP_LINK_CLASS, ComposerChipFace, ComposerChipSourcesContext, composerChipClass, LinkedSessionChipFace } from "./ComposerChip";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { PRDescriptionImage } from "../PRDescriptionImage";
import { ChatImage, ChatImageGallery, ChatImageLinkScope, isImageOnlyParagraph } from "./ChatImage";
import { useChatWorkspaceVideoSrc } from "./chat-image-source";
import { fileMediaKind, mediaCrossOrigin } from "../../lib/file-media";
import { VideoPlayer } from "../VideoPlayer";
import "./code-theme.css";
import { MOTION_MS } from "@/lib/motion";

// Activity titles live inside disclosure buttons: keep inline formatting, but
// unwrap block elements and links so provider text cannot nest interactive UI.
const TITLE_ELEMENTS = ["code", "em", "strong", "del"];
const TITLE_COMPONENTS: Components = {
	code: ({ children }) => <code className="font-mono text-[0.95em]">{children}</code>,
};

export const ActivityTitle = memo(function ActivityTitle({ text }: { text: string }) {
	return (
		<Markdown allowedElements={TITLE_ELEMENTS} unwrapDisallowed components={TITLE_COMPONENTS}>
			{text}
		</Markdown>
	);
});

/**
 * GitHub-flavoured markdown: tables, strikethrough, task lists, autolinks — plus
 * literal `<br>` tags as line breaks, the one HTML tag agents rely on (inside
 * table cells). It becomes a markdown break node, not raw HTML.
 */
const PLUGINS = [remarkGfm, remarkSessionLinks, remarkPullRequestMentions, remarkHtmlBreaks];
const MATH_PLUGINS = [...PLUGINS, remarkMath];
const DEFAULT_EXCERPT_REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [[rehypeExcerptSource, { offset: 0 }]];
const STREAM_HTML = { br: [] };
const STREAM_FADE = { animation: "fadeIn", duration: MOTION_MS.slow } as const;
const MATH_FENCE = /(`{3,}|~{3,})[ \t]*math\b/i;
const MATH_SVG = /^<svg[^>]*data-markdown="math(-display)?"[^>]*aria-label="([^"]*)"/;

export const SETTLED_MARKDOWN_CACHE_MAX_CHARS = 500_000;
const SETTLED_MARKDOWN_CACHE_MAX_ENTRIES = 2_000;

interface SettledMarkdownCacheEntry {
	element: ReactElement;
	chars: number;
}

class SettledMarkdownCache {
	private readonly entries = new Map<string, SettledMarkdownCacheEntry>();
	private totalChars = 0;
	private parseCount = 0;

	constructor(
		private readonly maxChars = SETTLED_MARKDOWN_CACHE_MAX_CHARS,
		private readonly maxEntries = SETTLED_MARKDOWN_CACHE_MAX_ENTRIES,
	) {}

	getOrRender(key: string, chars: number, render: () => ReactElement): ReactElement {
		const cached = this.entries.get(key);
		if (cached !== undefined) {
			this.entries.delete(key);
			this.entries.set(key, cached);
			return cached.element;
		}
		this.parseCount += 1;
		const element = render();
		const cost = Math.max(1, chars);
		if (cost > this.maxChars) return element;
		while (
			this.entries.size > 0 &&
			(this.totalChars + cost > this.maxChars || this.entries.size >= this.maxEntries)
		) {
			const oldest = this.entries.entries().next().value;
			if (!oldest) break;
			this.entries.delete(oldest[0]);
			this.totalChars -= oldest[1].chars;
		}
		this.entries.set(key, { element, chars: cost });
		this.totalChars += cost;
		return element;
	}

	clear(): void {
		this.entries.clear();
		this.totalChars = 0;
		this.parseCount = 0;
	}

	stats(): { entries: number; chars: number; parses: number } {
		return { entries: this.entries.size, chars: this.totalChars, parses: this.parseCount };
	}
}

const settledMarkdownCache = new SettledMarkdownCache();

export function resetSettledMarkdownCacheForTests(): void {
	settledMarkdownCache.clear();
}

export function getSettledMarkdownCacheStatsForTests(): { entries: number; chars: number; parses: number } {
	return settledMarkdownCache.stats();
}

const InsideMarkdownLink = createContext(false);
/** Inside a file or link chip, code takes the chip's surface and colour, not its own. */
const InsideChip = createContext(false);
/** Inside a person's own message, where a session link reads as the chip the composer drew for it. */
const UserMessageChips = createContext(false);
/** Inside a link to an artifact: its name reads in the UI font, as everywhere else artifacts are named. */
const InsideArtifactLink = createContext(false);
const SafeOriginContent = createContext(false);
/** Images read as their alt text and load nothing; links and code keep their chips. */
const InertImages = createContext(false);
/** Web links fetch their site icon on render and their preview on hover or focus. */
const LinkPreviews = createContext(true);
const REMOTE_PREVIEW_UNAVAILABLE = "This link points to the remote host. Preview is unavailable on this device.";
export const TurnArtifactPaths = createContext<{ sessionId: string; paths: Set<string> } | undefined>(undefined);

/**
 * Set by a reply drawn as bubbles (a bot's): each link to an artifact in its text
 * reports itself here, so the reply can show that artifact as a card under its bubbles.
 */
export const ArtifactLinkReport = createContext<((href: string) => void) | undefined>(undefined);

const OpenChatLink = createContext<{
	sessionId?: string;
	open?: (url: string) => void;
	openFile?: (path: string, line?: number) => void;
	openFileDefault?: (path: string) => void | Promise<void>;
	remoteHost?: boolean;
	hostLocalLinks?: boolean;
	sessionLinkHostId?: string;
	sessionLinkSourceKind?: "cloud";
	markdownFileSource?: MarkdownFilePreviewSource;
	openSession?: (url: string, options?: SessionOpenOptions) => void;
	openPullRequest?: (url: string) => boolean;
	workspacePaths: string[];
	findFile: ReturnType<typeof createWorkspaceFileLookup>;
	findDir: (reference: string) => boolean;
	otherWorkspace?: boolean;
}>({ workspacePaths: [], findFile: () => undefined, findDir: () => false });

export function ChatLinkSessionScope({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
	const parent = useContext(OpenChatLink);
	const parentMenu = useContext(ChatPathMenuContext);
	const value = useMemo(
		() => (sessionId ? { ...parent, sessionId, openFile: undefined, openFileDefault: undefined, markdownFileSource: undefined, workspacePaths: EMPTY_WORKSPACE_PATHS, findFile: () => undefined, findDir: () => false, otherWorkspace: true } : parent),
		[parent, sessionId],
	);
	const menu = useMemo(() => (sessionId && parentMenu ? { ...parentMenu, sessionId } : parentMenu), [parentMenu, sessionId]);
	return <ChatPathMenuContext.Provider value={menu}>
		<OpenChatLink.Provider value={value}>{children}</OpenChatLink.Provider>
	</ChatPathMenuContext.Provider>;
}
/** Opens the links to this chat's subagents in its Subagents tab; `open` says whether it took one. */
export function ChatSubagentLinks({ open, children }: { open: (sessionId: string) => boolean; children: ReactNode }) {
	const parent = useContext(OpenChatLink);
	const value = useMemo(
		() => ({
			...parent,
			openSession: (url: string, options?: SessionOpenOptions) => {
				const target = parseSessionLink(url);
				if (target && !target.hostId && !options?.mainView && open(target.sessionId)) return;
				if (options) parent.openSession?.(url, options);
				else parent.openSession?.(url);
			},
		}),
		[parent, open],
	);
	return <OpenChatLink.Provider value={value}>{children}</OpenChatLink.Provider>;
}
/** Opens the links to one session through `open`: a sender on another host, which this chat's links can't reach. */
export function ChatSessionLinkOpener({ projectId, sessionId, open, children }: { projectId: string; sessionId: string; open: () => void; children: ReactNode }) {
	const parent = useContext(OpenChatLink);
	const value = useMemo(
		() => ({
			...parent,
			openSession: (url: string, options?: SessionOpenOptions) => {
				const target = parseSessionLink(url);
				if (target?.projectId === projectId && target.sessionId === sessionId) open();
				else if (options) parent.openSession?.(url, options);
				else parent.openSession?.(url);
			},
		}),
		[parent, projectId, sessionId, open],
	);
	return <OpenChatLink.Provider value={value}>{children}</OpenChatLink.Provider>;
}
/** Session links inside preview their session from another host's list. */
export function ChatLinkHost({ hostId, children }: { hostId: string; children: ReactNode }) {
	const parent = useContext(OpenChatLink);
	const value = useMemo(() => ({ ...parent, sessionLinkHostId: hostId, sessionLinkSourceKind: undefined }), [parent, hostId]);
	return <OpenChatLink.Provider value={value}>{children}</OpenChatLink.Provider>;
}
const EMPTY_WORKSPACE_PATHS: string[] = [];
const EMPTY_LINK_WORKSPACES: WorkspaceSummary[] = [];
/**
 * The workspaces this chat's session and artifact links resolve against,
 * read once for the chat, from the first link that asks, and shared by every
 * link in it. Empty outside a ChatLinkProvider, or without a query client to
 * read them with.
 */
const ChatLinkWorkspaces = createContext<{ workspaces: WorkspaceSummary[]; demand?: () => void }>({ workspaces: EMPTY_LINK_WORKSPACES });
const ChatLinkWorkspacesReady = createContext(false);

/**
 * Reads the link workspaces for its ChatLinkProvider. A leaf beside the chat,
 * not a wrapper around it, so starting the read never remounts the chat.
 */
function ChatLinkWorkspacesSource({ hostId, kind, onWorkspaces, onReady }: { hostId?: string; kind?: "cloud"; onWorkspaces: (workspaces: WorkspaceSummary[]) => void; onReady: (ready: boolean) => void }) {
	const { workspaces, ready } = useSessionLinkSource(hostId, kind);
	// A source with no data answers a fresh [] on every render; one empty list
	// keeps the provider's re-render from asking again.
	const shared = workspaces.length === 0 ? EMPTY_LINK_WORKSPACES : workspaces;
	useLayoutEffect(() => onWorkspaces(shared), [onWorkspaces, shared]);
	useLayoutEffect(() => onReady(ready), [onReady, ready]);
	return null;
}

export function ChatLinkProvider({
	sessionId,
	onLinkOpen,
	onFileOpen,
	onFileOpenDefault,
	remoteHost,
	hostLocalLinks,
	sessionLinkHostId,
	sessionLinkSourceKind,
	markdownFileSource,
	onSessionLinkOpen,
	onPullRequestOpen,
	workspacePaths = EMPTY_WORKSPACE_PATHS,
	filePathsCaseInsensitive = false,
	children,
}: {
	sessionId?: string;
	onLinkOpen?: (url: string) => void;
	onFileOpen?: (path: string, line?: number) => void;
	onFileOpenDefault?: (path: string) => void | Promise<void>;
	remoteHost?: boolean;
	hostLocalLinks?: boolean;
	sessionLinkHostId?: string;
	sessionLinkSourceKind?: "cloud";
	markdownFileSource?: MarkdownFilePreviewSource;
	onSessionLinkOpen?: (url: string, options?: SessionOpenOptions) => void;
	onPullRequestOpen?: (url: string) => boolean;
	workspacePaths?: string[];
	/**
	 * The workspace lives on a case-insensitive host, so a link that differs from
	 * a catalog path only in case still opens it. Off unless the surface knows its
	 * workspace host: a Windows local host, or a remote host whose root says so.
	 */
	filePathsCaseInsensitive?: boolean;
	children: ReactNode;
}) {
	// Already manually memoized; keep React Compiler from skipping ChatLinkWorkspacesSource refreshes.
	"use no memo";
	const openLink = useLatestCallback((url: string) => onLinkOpen?.(url));
	const openFile = useLatestCallback((path: string, line?: number) => line == null ? onFileOpen?.(path) : onFileOpen?.(path, line));
	const openFileDefault = useLatestCallback((path: string) => onFileOpenDefault?.(path));
	const openSession = useLatestCallback((url: string, options?: SessionOpenOptions) => options ? onSessionLinkOpen?.(url, options) : onSessionLinkOpen?.(url));
	const openPullRequest = useLatestCallback((url: string) => onPullRequestOpen?.(url) ?? false);
	const findFile = useMemo(() => createWorkspaceFileLookup(workspacePaths, { caseInsensitive: filePathsCaseInsensitive }), [workspacePaths, filePathsCaseInsensitive]);
	const findDir = useMemo(() => createWorkspaceDirLookup(workspacePaths), [workspacePaths]);
	const canOpenLink = Boolean(onLinkOpen);
	const canOpenFile = Boolean(onFileOpen);
	const canOpenFileDefault = Boolean(onFileOpenDefault);
	const canOpenSession = Boolean(onSessionLinkOpen);
	const canOpenPullRequest = Boolean(onPullRequestOpen);
	const value = useMemo(
		() => ({ sessionId, open: canOpenLink ? openLink : undefined, openFile: canOpenFile ? openFile : undefined, openFileDefault: canOpenFileDefault ? openFileDefault : undefined, openSession: canOpenSession ? openSession : undefined, openPullRequest: canOpenPullRequest ? openPullRequest : undefined, remoteHost, hostLocalLinks, sessionLinkHostId, sessionLinkSourceKind, markdownFileSource, workspacePaths, findFile, findDir }),
		[sessionId, canOpenLink, canOpenFile, canOpenFileDefault, canOpenSession, canOpenPullRequest, openLink, openFile, openFileDefault, openSession, openPullRequest, remoteHost, hostLocalLinks, sessionLinkHostId, sessionLinkSourceKind, markdownFileSource, workspacePaths, findFile, findDir],
	);
	const pathMenuValue = useMemo(
		() => ({ sessionId, remote: Boolean(remoteHost || sessionLinkHostId || sessionLinkSourceKind === "cloud") }),
		[sessionId, remoteHost, sessionLinkHostId, sessionLinkSourceKind],
	);
	// The link workspaces come from queries, read only once something in the
	// chat asks for them. A render without a query client (an isolated tree)
	// links nothing to an artifact rather than throwing.
	const hasQueryClient = useContext(QueryClientContext) !== undefined;
	const [linkWorkspacesDemanded, setLinkWorkspacesDemanded] = useState(false);
	const [linkWorkspaces, setLinkWorkspaces] = useState(EMPTY_LINK_WORKSPACES);
	const [linkWorkspacesReady, setLinkWorkspacesReady] = useState(false);
	const demandLinkWorkspaces = useCallback(() => setLinkWorkspacesDemanded(true), []);
	const linkWorkspacesValue = useMemo(() => ({ workspaces: linkWorkspaces, demand: demandLinkWorkspaces }), [linkWorkspaces, demandLinkWorkspaces]);
	return <ChatPathMenuContext.Provider value={pathMenuValue}>
		<OpenChatLink.Provider value={value}>
			<ChatLinkWorkspaces.Provider value={linkWorkspacesValue}>
				<ChatLinkWorkspacesReady.Provider value={linkWorkspacesReady}>{children}</ChatLinkWorkspacesReady.Provider>
			</ChatLinkWorkspaces.Provider>
		</OpenChatLink.Provider>
		{hasQueryClient && linkWorkspacesDemanded
			? <ChatLinkWorkspacesSource key={`${sessionLinkHostId ?? ""}:${sessionLinkSourceKind ?? ""}`} hostId={sessionLinkHostId} kind={sessionLinkSourceKind} onWorkspaces={setLinkWorkspaces} onReady={setLinkWorkspacesReady} />
			: null}
	</ChatPathMenuContext.Provider>;
}

/** In-app links in a chat's message box and the cards on it, which sit outside its ChatLinkProvider. */
export function ComposerLinkProvider({ children }: { children: ReactNode }) {
	const { sessionHostId, sessionSourceKind, openSession } = useContext(ComposerChipSourcesContext);
	return <ChatLinkProvider sessionLinkHostId={sessionHostId} sessionLinkSourceKind={sessionSourceKind} onSessionLinkOpen={openSession}>{children}</ChatLinkProvider>;
}

function chatUrlTransform(url: string, key: string): string | undefined {
	// react-markdown correctly strips unknown schemes, but a Windows absolute
	// path resembles one (C:). Preserve only hrefs that look like local paths;
	// the click still goes through the workspace-confined preview endpoint.
	if (isAoLink(url)) return url;
	if (key === "href" && isPotentialWorkspaceFileLink(url)) return url;
	return defaultUrlTransform(url);
}

const streamUrlTransform = (url: string, key: "href" | "src") => {
	const safe = chatUrlTransform(url, key);
	return safe ? islandHref(safe) : safe;
};
const inertLinks = (event: ReactMouseEvent<HTMLElement>) => {
	if ((event.target as Element).closest?.("a[href]")) event.preventDefault();
};

export const ChatMarkdown = memo(function ChatMarkdown({
	text,
	streaming = false,
	muted = false,
	className,
	safeOrigin = false,
	inertImages = false,
	linkPreviews = true,
	remarkPlugins,
	rehypePlugins,
	sourceOffset = 0,
}: {
	text: string;
	streaming?: boolean;
	/**
	 * Prose that is not the answer. Reasoning is the case: it reads alongside the
	 * agent's reply and must not compete with it, so it steps back a tone rather than
	 * being dimmed with opacity — which would wash out code and links too.
	 */
	muted?: boolean;
	className?: string;
	safeOrigin?: boolean;
	/** Images show their alt text and load nothing: another session's steer, until the reader opens it. */
	inertImages?: boolean;
	/**
	 * Off for text an agent wrote to ask for something (an approval): its links stay
	 * clickable, but nothing is fetched for them (site icon, hover preview or its
	 * preload) before the reader clicks.
	 */
	linkPreviews?: boolean;
	/** Run after the built-in plugins; keep the array stable, a new one re-parses the text. */
	remarkPlugins?: Options["remarkPlugins"];
	rehypePlugins?: Options["rehypePlugins"];
	/** Where `text` begins in the message it is a part of, so a comment on it quotes the right stretch of the message. */
	sourceOffset?: number;
}) {
	const renderMath = useUiStore((state) => state.renderMath);
	const hasCustomPlugins = Boolean(remarkPlugins?.length || rehypePlugins?.length);
	const settledElement = useMemo(() => {
		if (streaming) return null;
		if (hasCustomPlugins) {
			const baseRemark = renderMath ? MATH_PLUGINS : PLUGINS;
			const mergedRemark = remarkPlugins?.length ? [...baseRemark, ...remarkPlugins] : baseRemark;
			const mergedRehype: NonNullable<Options["rehypePlugins"]> = [
				...(rehypePlugins ?? []),
				[rehypeExcerptSource, { offset: sourceOffset }],
			];
			return (
				<Markdown remarkPlugins={mergedRemark} rehypePlugins={mergedRehype} components={COMPONENTS} urlTransform={chatUrlTransform}>
					{text}
				</Markdown>
			);
		}
		const key = `c:${renderMath ? 1 : 0}:${sourceOffset}:${text}`;
		return settledMarkdownCache.getOrRender(key, text.length, () =>
			Markdown({
				remarkPlugins: renderMath ? MATH_PLUGINS : PLUGINS,
				rehypePlugins: sourceOffset === 0 ? DEFAULT_EXCERPT_REHYPE_PLUGINS : [[rehypeExcerptSource, { offset: sourceOffset }]],
				components: COMPONENTS,
				urlTransform: chatUrlTransform,
				children: text,
			}),
		);
	}, [hasCustomPlugins, rehypePlugins, remarkPlugins, renderMath, sourceOffset, streaming, text]);

	return (
		<SafeOriginContent.Provider value={safeOrigin}>
			<InertImages.Provider value={inertImages}>
			<LinkPreviews.Provider value={linkPreviews}>
			<div
				className={cn(
					"chat-md leading-[1.58]",
					streaming && "chat-md-stream",
					muted ? "text-sm text-muted-foreground" : "text-sm text-foreground",
					className,
				)}
			>
				{streaming ? <StreamingMarkdown text={text} math={renderMath} /> : settledElement}
			</div>
			</LinkPreviews.Provider>
			</InertImages.Provider>
		</SafeOriginContent.Provider>
	);
});

/**
 * Wrapping is a reading preference, not a property of one block: a fence that
 * scrolled out of view and back must not silently lose it, and a reader who
 * turned wrapping on is usually about to want it again — so the last choice seeds
 * the next block. Deliberately not persisted; reflowing every block of a
 * conversation on launch because of a choice made days ago is worse than starting
 * from the readable default.
 */
let preferredWrap = false;

/**
 * A fenced code block: language on the left, quiet actions on the right, its own
 * scroll.
 *
 * The block scrolls rather than wrapping because a wrapped line of code is harder
 * to read than a scrolled one, and it must never widen the conversation column.
 * The toggle is there for the case that argument loses — a single 300-character
 * line, where scrolling means losing the rest of the block.
 */
function CodeBlock({ code, language, sourceNode }: { code: string; language?: string; sourceNode?: HastElement }) {
	const positions = excerptElementProps(sourceNode);
	const grammar = canonicalLanguage(language);
	const [wrap, setWrap] = useState(preferredWrap);
	const runSourceId = useCommandSourceId(sourceNode?.properties["data-fence-open"] ? undefined : positions["data-excerpt-start"], language);
	const command = runSourceId ? commandToRun(code) : "";

	return (
		<>
		<div
			{...positions}
			className={cn(CHAT_BOX_CLASS, "group/code my-2.5")}
			data-wrap={wrap ? "true" : "false"}
		>
			<ChatBoxHeader
				data-excerpt-exclude=""
				data-chat-find-exclude=""
				label={language || "text"}
				extra={
					// Always shown, like every box's copy.
					<div className="flex items-center gap-0.5">
						{runSourceId ? <RunCommandButton command={command} sourceId={runSourceId} /> : null}
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="quiet"
									size="icon-xs"
									onClick={() => {
										preferredWrap = !wrap;
										setWrap(!wrap);
									}}
									aria-pressed={wrap}
									aria-label="Wrap long lines"
									className="[&_svg]:size-icon-sm"
								>
									<WrapText aria-hidden="true" />
								</Button>
							</TooltipTrigger>
							<TooltipContent side="bottom">Wrap long lines</TooltipContent>
						</Tooltip>
						<CopyButton compact size="icon-xs" text={code} label="Copy code" className="[&_svg]:size-icon-sm" />
					</div>
				}
			/>
			<pre data-no-swipe-nav="" className="scrollbar-none overflow-x-auto px-3 pt-1 pb-3">
				<code {...positions} data-excerpt-kind="block-code" className="font-mono text-xs leading-[1.6] text-foreground">
					<HighlightedCode code={code} language={grammar} />
				</code>
			</pre>
		</div>
		{runSourceId ? <CommandRunOutput command={command} sourceId={runSourceId} /> : null}
		</>
	);
}

const LINKED_IMAGE: HastElement = { type: "element", tagName: "a", properties: {}, children: [{ type: "element", tagName: "img", properties: {}, children: [] }] };

const EMPHASIZED_LINKED_IMAGE: HastElement = { type: "element", tagName: "a", properties: {}, children: [LINKED_IMAGE] };

const StreamLink = memo(function StreamLink({ href, label, image }: { href: string; label: string; image: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	const html = useMemo(() => ({ __html: label }), [label]);
	const formattedWords = useMemo(() => (label.includes("<") ? new DOMParser().parseFromString(label, "text/html").body.textContent : undefined), [label]);
	const [images, setImages] = useState<{ content: Element; src: string; alt: string }[]>([]);
	useLayoutEffect(() => setImages([...ref.current?.querySelectorAll(`[data-words-island="${IMAGE_ISLAND}"]`) ?? []].map((host) => {
		host.querySelector("[data-words-island-fallback]")?.remove();
		const { src, alt } = JSON.parse(host.getAttribute("data-words-island-data")!) as { src: string; alt: string };
		return { content: host.querySelector("[data-words-island-content]")!, src, alt };
	})), [label]);
	return (
		<MarkdownLink
			href={href}
			node={image ? LINKED_IMAGE : label.includes(IMAGE_ISLAND) ? EMPHASIZED_LINKED_IMAGE : undefined}
			labelText={label.includes("<") ? undefined : unescapeHtml(label)}
			words={formattedWords}
		>
			<span ref={ref} dangerouslySetInnerHTML={html} />
			{images.map(({ content, src, alt }, index) => createPortal(<MarkdownImage src={src} alt={alt} />, content, index))}
		</MarkdownLink>
	);
});

const StreamCode = memo(function StreamCode({ text }: { text: string }) {
	return <InlineCode>{text}</InlineCode>;
});

const StreamCopy = memo(function StreamCopy() {
	const ref = useRef<HTMLSpanElement>(null);
	const code = () => ref.current?.closest('[data-markdown="code-block"]')?.querySelector("pre code")?.textContent?.replace(/\n$/, "") ?? "";
	return <span ref={ref}><CopyButton compact size="icon-xs" text={code} label="Copy code" className="[&_svg]:size-icon-sm" /></span>;
});

const STREAM_ISLANDS: ReactiveIslands = {
	[LINK_ISLAND]: {
		render: ({ href, label, image }) => typeof href === "string" && typeof label === "string"
			? <StreamLink href={href} label={label} image={image === true} />
			: null,
	},
	[CODE_ISLAND]: { render: ({ text }) => typeof text === "string" ? <StreamCode text={text} /> : null },
	[COPY_ISLAND]: { render: () => <StreamCopy /> },
	[IMAGE_ISLAND]: { render: ({ src, alt }) => typeof src === "string" && typeof alt === "string" ? <MarkdownImage src={src} alt={alt} /> : null },
};

function StreamingMarkdown({ text, math }: { text: string; math: boolean }) {
	// Reads mutable ChatEntrance gate timestamps and a stateful dollarDelimiters closure.
	"use no memo";
	const gate = useContext(ChatEntrance);
	const quiet = isChatQuiet(gate);
	const [mounted, setMounted] = useState(quiet);
	useEffect(() => {
		if (mounted) return;
		setMounted(true);
	}, [mounted]);
	const needsKatex =
		((text.includes("```") || text.includes("~~~")) && MATH_FENCE.test(text)) ||
		(math && (text.includes("$") || text.includes("\\(") || text.includes("\\[")));
	const katex = useKatex(needsKatex);
	const [dollarDelimiters] = useState(createDollarDelimiters);
	const { components, plugins } = useMemo(() => {
		const typeset = new Map<string, string>();
		const formula = (tex: string, display: boolean) => {
			const key = `${display ? "$$" : "$"}${tex}`;
			let html = typeset.get(key);
			if (html !== undefined) return html;
			if (typeset.size >= 256) typeset.clear();
			typeset.set(key, html = formulaHtml(katex, tex, display));
			return html;
		};
		return {
			components: {
				svg: (html: string) => {
					const match = MATH_SVG.exec(html);
					if (!match) return html;
					const tex = unescapeHtml(match[2]);
					return formula(tex, Boolean(match[1]) && tex.endsWith("\n"));
				},
				div: codeBlockIsland,
				img: imageIsland,
				a: linkIsland,
				inlineCode: codeIsland,
				p: proseIslands,
				li: proseIslands,
				table: tableScroller,
				td: cellIslands,
				th: cellIslands,
				h1: headingIslands,
				h2: headingIslands,
				h3: headingIslands,
				h4: headingIslands,
				h5: headingIslands,
				h6: headingIslands,
			},
			plugins: {
				code: streamingCodeHighlighter,
				renderers: [{ language: ["math", "Math", "MATH"], render: ({ code }: { code: string }) => formula(code, true) }],
			},
		};
	}, [katex]);
	return (
		<WordsMarkdown
			isAnimating
			animated={mounted && !quiet && !pageHidden() && !isComposerActivelyTyping() && STREAM_FADE}
			math={math}
			components={components}
			plugins={plugins}
			controls={false}
			lineNumbers={false}
			urlTransform={streamUrlTransform}
			allowedHtml={STREAM_HTML}
			islands={STREAM_ISLANDS}
			onClickCapture={inertLinks}
			onAuxClickCapture={inertLinks}
		>
			{math ? dollarDelimiters(text) : text}
		</WordsMarkdown>
	);
}

function compactEmoji(children: ReactNode): ReactNode {
	if (typeof children === "string") {
		if (!EMOJI_GRAPHEME.test(children)) return children;
		let last = 0;
		const parts: ReactNode[] = [];
		for (const { segment, index } of GRAPHEME_SEGMENTER.segment(children)) {
			if (!EMOJI_GRAPHEME.test(segment)) continue;
			if (index > last) parts.push(children.slice(last, index));
			parts.push(
				<span key={`${index}-${segment}`} className="chat-md-emoji">
					{segment}
				</span>,
			);
			last = index + segment.length;
		}
		if (last === 0) return children;
		if (last < children.length) parts.push(children.slice(last));
		return parts;
	}
	if (Array.isArray(children)) {
		return children.map((child, index) => <Fragment key={index}>{compactEmoji(child)}</Fragment>);
	}
	return children;
}

type MarkdownLinkProps = {
	href?: string;
	children?: ReactNode;
	className?: string;
	menuPath?: string;
	node?: HastElement;
	/** The link's text, where it is plain text; read from node otherwise. */
	labelText?: string;
	/** All the link's text, whatever formatting it wears; read from node otherwise. */
	words?: string;
	/** Where a session link's hover card opens, and an extra line it shows. */
	preview?: SessionLinkPreview;
	sessionRoute?: string;
};

function MarkdownLink(props: MarkdownLinkProps) {
	const { href } = props;
	// Safe-origin text links only its ao:// links and pull requests. Mapping its
	// file links to artifacts first would hand the safe-origin check a link the
	// text never wrote, so they stay text there. A chat that cannot open an
	// artifact link keeps the file link it can open.
	const safeOriginContent = useContext(SafeOriginContent);
	const { openSession } = useContext(OpenChatLink);
	const hasQueryClient = useContext(QueryClientContext) !== undefined;
	if (href && !safeOriginContent && openSession && hasQueryClient && isWebSessionLink(href)) return <WebSessionLink {...props} href={href} />;
	return href && !safeOriginContent && openSession && !isWebLink(href) && !isAoLink(href) && hasArtifactDirectorySegment(href)
		? <ArtifactFileLink {...props} href={href} />
		: <MarkdownLinkTarget {...props} />;
}

/** `#12` in prose: that pull request's chip when the chat's project has one, else the words as written. */
function PullRequestMention({ repo, number, children }: { repo?: string; number?: string; children?: ReactNode }) {
	const owners = useContext(ChatPROwners);
	const insideLink = useContext(InsideMarkdownLink);
	const url = insideLink ? undefined : owners?.findMention(Number(number), repo);
	return url ? <MarkdownLinkTarget href={url} labelText={`${repo ?? ""}#${number}`}>{children}</MarkdownLinkTarget> : <>{children}</>;
}

function WebSessionLink(props: MarkdownLinkProps & { href: string }) {
	const workspaces = useChatLinkWorkspaces();
	const ready = useContext(ChatLinkWorkspacesReady);
	return <MarkdownLinkTarget {...props} sessionRoute={sessionLinkForWebLink(props.href, ready ? workspaces : EMPTY_LINK_WORKSPACES)} />;
}

/**
 * A link to the file a session artifact was written to (the worker writes it
 * under .../artifacts/<session>/<path>), opened as that artifact when the
 * session lists it: the file lives outside the checkout, so the workspace file
 * view cannot read it. Its path actions still name the file linked.
 */
function ArtifactFileLink(props: MarkdownLinkProps & { href: string }) {
	const artifact = artifactLinkForTarget(props.href, useChatLinkWorkspaces());
	const rawTarget = props.href.split(/[?#]/, 1)[0]!;
	return artifact
		? <MarkdownLinkTarget {...props} href={artifact} menuPath={props.menuPath ?? explicitWorkspaceFilePath(rawTarget)} />
		: <MarkdownLinkTarget {...props} />;
}

/**
 * The plain text of a markdown link, or undefined when it wraps anything but
 * text. Settled text arrives wrapped in excerpt spans, which count as text.
 */
function hastLinkText(node: HastElement | undefined): string | undefined {
	if (!node) return undefined;
	let text = "";
	for (const child of node.children) {
		if (child.type === "text") text += child.value;
		else if (child.type === "element" && child.tagName === "span") {
			const inner = hastLinkText(child);
			if (inner === undefined) return undefined;
			text += inner;
		} else return undefined;
	}
	return text;
}

/** All the text in an element, whatever formatting it wears. */
function hastText(node: HastElement): string {
	return node.children.map((child) => (child.type === "text" ? child.value : child.type === "element" ? hastText(child) : "")).join("");
}

/** Whether a markdown link wraps a picture, which marks itself. */
function linksImage(node: HastElement | undefined): boolean {
	return node?.children.some((child) => child.type === "element" && child.tagName === "img") ?? false;
}

function hasImage(node: HastElement | undefined): boolean {
	return node?.children.some((child) => child.type === "element" && (child.tagName === "img" || hasImage(child))) ?? false;
}

/** Shared inline link styling for chat prose and the composer. */
export const MARKDOWN_LINK_CLASS = "text-markdown-link underline decoration-markdown-link/45 underline-offset-2 transition-colors hover:text-markdown-link-hover hover:decoration-markdown-link-hover/75";

/**
 * A web link's site icon before its text, behind a shimmering globe until it
 * arrives and a still one when none does. Asked for as soon as the link
 * renders (its site root only, once per site). A fixed 14px slot, so the text
 * never moves when the icon arrives or fails.
 */
export function InlineLinkFavicon({ href }: { href: string }) {
	const cachedState = useCachedLinkFavicons(href);
	const favicons = cachedState === "failed" ? undefined : cachedState;
	const cached = Boolean(favicons);
	const loadable = useMemo(() => canLoadLinkFavicon(href), [href]);
	useEffect(() => {
		if (!cached && loadable) preloadLinkFavicon(href);
	}, [cached, href, loadable]);
	return (
		<span aria-hidden="true" data-link-favicon="" className="select-none whitespace-nowrap">
			<span className="me-1 inline-flex size-icon-sm align-[-0.15em] text-muted-foreground">
				<LinkFavicon
					faviconUrl={favicons?.faviconUrl}
					faviconDarkUrl={favicons?.faviconDarkUrl}
					pending={cachedState === undefined && loadable}
					className="size-icon-sm shrink-0"
				/>
			</span>
		</span>
	);
}

/** A session's chip in a reply: its mark and the link's words, or the session's name for a bare link. */
function SessionChipContent({ href, bare, children }: { href: string; bare: boolean; children: ReactNode }) {
	const workspaces = useChatLinkWorkspaces();
	const ready = useContext(ChatLinkWorkspacesReady);
	const words = (
		<InsideMarkdownLink.Provider value>
			<InsideChip.Provider value>{children}</InsideChip.Provider>
		</InsideMarkdownLink.Provider>
	);
	return (
		<LinkedSession href={href} workspaces={workspaces} ready={ready}>
			{({ title, mark }) => (
				<>
					{mark ?? <AOMascot className="size-icon-sm shrink-0 self-center" />}
					{bare && title ? <ChipLabel label={title}>{words}</ChipLabel> : <span data-session-chip="" data-link-words="" className="min-w-0 truncate">{words}</span>}
				</>
			)}
		</LinkedSession>
	);
}

function LinkedPlaceChipContent({ href, bare, children }: { href: string; bare: boolean; children: ReactNode }) {
	const workspaces = useChatLinkWorkspaces();
	return (
		<PlaceChipContent href={href} bare={bare} workspaces={workspaces}>
			<InsideMarkdownLink.Provider value>
				<InsideChip.Provider value>{children}</InsideChip.Provider>
			</InsideMarkdownLink.Provider>
		</PlaceChipContent>
	);
}

/** Outside a bot's chat, longer link words wrap as an underlined link; a chip's single line would cut them off. */
const LINK_CHIP_MAX_WORDS_LENGTH = 40;
/** Words up to this long fit a chip in any chat; longer ones may be cut off, so they are its tooltip too. */
const LINK_CHIP_UNCUT_WORDS_LENGTH = 24;

/** Whether a link's text is just its address (`https://a.com/x`, `a.com/x/`), not words of its own. */
function isBareLinkText(href: string, text: string): boolean {
	const bare = (value: string) => {
		const address = value.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
		try {
			return decodeURI(address).toLowerCase();
		} catch {
			return address.toLowerCase();
		}
	};
	return bare(text) !== "" && bare(text) === bare(href);
}

const SCHEMELESS_ADDRESS = /^(?:[a-z\d-]+\.)+(?:(?:com|net|org|io|dev|app|ai|co|gov|edu)(?::\d+)?|[a-z]{2,}(?::\d+)?[/?#]\S*)$/i;

/** Whether a web link's words are themselves an address, which without its scheme counts only for another site. */
function readsAsAddress(href: string, text: string): boolean {
	const words = text.trim();
	if (isWebLink(words)) return true;
	return SCHEMELESS_ADDRESS.test(words) && linkSiteLabel(`https://${words}`) !== linkSiteLabel(href);
}

const FILE_POSITION = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i;

function linkTargetPath(href: string): string {
	const path = href.split(/[?#]/, 1)[0]!;
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

/** The file or folder a link points at, by its last path segment: `.../artifacts/s-1/notes.md:12` is `notes.md`. */
function linkedArtifact(href: string): { name: string; kind: "file" | "dir" } | undefined {
	const path = linkTargetPath(href).replace(/\\/g, "/");
	const name = path.replace(/\/+$/, "").split("/").pop()?.replace(FILE_POSITION, "");
	if (!name) return undefined;
	return { name, kind: /\/$|\/artifacts\/[^/.]+$/.test(path) ? "dir" : "file" };
}

/**
 * Whether a link's text is only its path: the file's name, a path ending in it, or
 * the target's own path or tail. Words that end in the name (`Read plans/q3.md`) are not.
 */
function isBarePathText(text: string, targets: Array<string | undefined>, name: string): boolean {
	const written = text.trim().replace(FILE_POSITION, "").replace(/\\/g, "/").replace(/\/+$/, "");
	if (!written) return false;
	if (written === name || (!/\s/.test(written) && written.endsWith(`/${name}`))) return true;
	return targets.some((target) => {
		const path = target?.replace(FILE_POSITION, "").replace(/\\/g, "/").replace(/\/+$/, "");
		return path === written || path?.endsWith(`/${written.replace(/^\/+/, "")}`);
	});
}

/** An artifact's chip: its icon, then `label` standing for the path in `children`, or the link's own words. */
function ArtifactChipContent({ name, kind, label, children }: { name: string; kind: "file" | "dir"; label?: string; children: ReactNode }) {
	const words = (
		<InsideMarkdownLink.Provider value>
			<InsideArtifactLink.Provider value>{children}</InsideArtifactLink.Provider>
		</InsideMarkdownLink.Provider>
	);
	return (
		<>
			{kind === "dir"
				? <WorkspaceEntryIcon kind="dir" name={name} className="size-icon-sm shrink-0 self-center" />
				: <ChatFileIcon path={name} className="self-center" />}
			{label ? <ChipLabel label={label}>{words}</ChipLabel> : <span data-link-words="" className="min-w-0 truncate">{words}</span>}
		</>
	);
}

function MarkdownLinkTarget({ href, children, className, menuPath, node, labelText, words: writtenWords, preview, sessionRoute }: MarkdownLinkProps) {
	const safeOriginContent = useContext(SafeOriginContent);
	const linkPreviews = useContext(LinkPreviews);
	const userMessage = useContext(UserMessageChips);
	const bubbles = useContext(BubbleReplies);
	// The chip's logo and a bare link's title come from the session list, read with a query client.
	const canReadSessions = useContext(QueryClientContext) !== undefined;
	const { sessionId, open: onLinkOpen, openFile: onFileOpen, openFileDefault, openSession: onSessionLinkOpen, openPullRequest, remoteHost, hostLocalLinks, sessionLinkHostId, sessionLinkSourceKind, markdownFileSource, workspacePaths, findFile, otherWorkspace } = useContext(OpenChatLink);
	const hrefTarget = href ? href.split(/[?#]/, 1)[0]! : undefined;
	const workspaceFile = hrefTarget && onFileOpen ? workspaceFilePath(hrefTarget, workspacePaths) ?? findFile(hrefTarget) : undefined;
	const filePath = workspaceFile ?? (hrefTarget && onFileOpen ? explicitWorkspaceFilePath(hrefTarget) : undefined);
	const route = sessionRoute ?? href;
	const sessionLink = Boolean(route && isAoLink(route));
	// A place in the app (Settings, a project's board) has no hover card and is not an artifact.
	const placeLink = Boolean(href && isAppLink(href));
	const reportArtifact = useContext(ArtifactLinkReport);
	const artifactHref = href && sessionLink && !placeLink && parseArtifactLink(href) ? href : undefined;
	useEffect(() => {
		if (artifactHref) reportArtifact?.(artifactHref);
	}, [artifactHref, reportArtifact]);
	// A github.com pull request is the one web page safe-origin text can link to.
	if (safeOriginContent && !sessionLink && !(href && !hasImage(node) && readPullRequestLink(href))) return <>{children}</>;
	if (otherWorkspace && href && !sessionLink && !isWebLink(href) && isPotentialWorkspaceFileLink(href)) return <>{children}</>;
	// An HTML file opens as a page in the Browser, except one in this session's
	// artifact directory: the file opener shows it in Artifacts, listed or not.
	// That file is named by the link's own path, never by a workspace file that
	// shares its name, and the link's query or fragment is cut while the target
	// is still encoded, so a name's own "#" or "?" (%23, %3F) stays.
	const linkedFile = hrefTarget && sessionId && onFileOpen ? explicitWorkspaceFilePath(hrefTarget) : undefined;
	const ownArtifact = linkedFile && sessionId && sessionArtifactPath(linkedFile, sessionId) ? linkedFile : undefined;
	const line = filePath && hrefTarget ? workspaceFileReferenceLine(hrefTarget, href?.match(/#.*$/)?.[0] ?? "") : undefined;
	const openInFiles = ownArtifact ?? (filePath && hrefTarget && (!/\.html?$/i.test(filePath) || line != null) ? workspaceFileOpenTarget(hrefTarget, filePath) : undefined);
	if (remoteHost && href && ((isHostLocalWebLink(href) && !hostLocalLinks) || (isPotentialWorkspaceFileLink(href) && !openInFiles))) {
		const unavailable = <span className="text-muted-foreground" title={REMOTE_PREVIEW_UNAVAILABLE}>
			{children}<span className="sr-only"> (remote preview unavailable)</span>
		</span>;
		return isPotentialWorkspaceFileLink(href)
			? <ChatPathMenu path={normalizeWorkspaceFileReference(href)}>{unavailable}</ChatPathMenu>
			: unavailable;
	}
	const browserLink = href ? !sessionLink && (isWebLink(href) || (!remoteHost && (!!filePath || isPotentialWorkspaceFileLink(href)))) : false;
	const hostLocal = Boolean(remoteHost && href && isHostLocalWebLink(href));
	// A GitHub pull request link shows the PR's card on hover; one whose text
	// only names the PR is drawn as a chip with its state.
	const pullRequest = href && !sessionLink && !linksImage(node) ? readPullRequestLink(href) : undefined;
	// A page under it (its files, a commit) keeps the exact address: one hover away, and where a click goes.
	const pullRequestPage = Boolean(pullRequest && !pullRequest.plain);
	const text = labelText ?? hastLinkText(node);
	// Words that are themselves an address may name another site, so the chip shows where the link really goes.
	const addressText = Boolean(href && text !== undefined && readsAsAddress(href, text));
	const chip = pullRequest && href && text !== undefined
		? pullRequestChipLabel(href, text) ?? (addressText ? { repo: pullRequest.repo, number: pullRequest.number } : undefined)
		: undefined;
	// A session a person named in their own message keeps the chip it had in the composer.
	const sentSessionChip = userMessage && route && isSessionLink(route) && !className && !linksImage(node) && text?.trim() ? text.trim() : undefined;
	const words = writtenWords ?? text ?? (node ? hastText(node) : undefined);
	// A bot's chat cuts them off instead, so every link there is a chip.
	const fitsChip = bubbles || words === undefined || words.trim().length <= LINK_CHIP_MAX_WORDS_LENGTH;
	const chippable = Boolean(href && !className && !chip && !sentSessionChip && !hasImage(node));
	const githubLink = Boolean(href && githubLinkLabel(href));
	// Outside a bot's chat, a web link other than a GitHub pull request, issue or commit stays an underlined link.
	const webChip = chippable && !sessionLink && isWebLink(href!) && (Boolean(pullRequest) || (linkPreviews && (bubbles || githubLink)));
	const site = webChip && text !== undefined && (isBareLinkText(href!, text) || addressText);
	const worded = webChip && !site && fitsChip;
	const bareSession = text !== undefined && text.trim() === href;
	const sessionChip = chippable && route && isSessionLink(route) && (bareSession || fitsChip) ? route : undefined;
	const artifactTarget = chippable && (artifactHref || (!sessionLink && !isWebLink(href!) && (ownArtifact || !workspaceFile) && hasArtifactDirectorySegment(href!)))
		? linkedArtifact(href!)
		: undefined;
	const bareArtifact = Boolean(artifactTarget && words !== undefined && isBarePathText(words, [linkTargetPath(href!), menuPath], artifactTarget.name));
	const artifact = bareArtifact || fitsChip ? artifactTarget : undefined;
	const place = chippable && placeLink && (bareSession || fitsChip);
	const linkChip = Boolean(site || worded || sessionChip || artifact || place);
	const ownWords = linkChip && !site && !bareSession && !bareArtifact ? words?.trim() : undefined;
	// A name such as `socket.io` reads as an address, so the chip shows the site in its place.
	const replacedWords = site && addressText && !isWebLink(text!.trim()) ? text!.trim() : undefined;
	const chipTitle = [
		replacedWords ?? (ownWords && ownWords.length > LINK_CHIP_UNCUT_WORDS_LENGTH ? ownWords : undefined),
		// A web chip hides the address, so it is one hover away.
		pullRequestPage || ((site || worded) && !(pullRequest && linkPreviews)) ? href : undefined,
	].filter(Boolean).join("\n");
	// A link to a workspace file reads as that file's chip, as its name in inline code does:
	// the file's icon, then the link's words (its path, when it has none of its own).
	const fileChip = Boolean(openInFiles && href && !sessionLink && !isWebLink(href) && !className && !chip && !artifact && !linksImage(node));
	const markdownPreviewPath = !sessionLink && !ownArtifact && markdownFileSource && openInFiles && isMarkdownFilePath(openInFiles) ? openInFiles : undefined;
	return (
		<AppLink
			href={href}
			noHoverPreview={hostLocal || !linkPreviews}
			inAppOnly={hostLocal}
			webAddress={canReadSessions && route && isSessionLink(route)
				? (item) => <LinkedSessionUrl href={route} sourceHostId={sessionLinkHostId} sourceKind={sessionLinkSourceKind}>{item}</LinkedSessionUrl>
				: undefined}
			onBrowserOpen={onLinkOpen}
			inAppLink={href ? () => browserLink : undefined}
			filePath={ownArtifact ?? (filePath && href ? workspaceFileOpenTarget(href, filePath) : filePath)}
			menuPath={menuPath ?? (href && (filePath || isPotentialWorkspaceFileLink(href)) ? normalizeWorkspaceFileReference(href) : undefined)}
			onFileOpen={onFileOpen}
			onHoverIntent={sessionLink && route && !isSessionLink(route) ? () => warmArtifactLink(route, sessionLinkHostId) : undefined}
			hoverPreview={placeLink ? undefined : sessionLink
				? () => isSessionLink(route!)
					? <SessionLinkPreviewCard href={route!} sourceHostId={sessionLinkHostId} sourceKind={sessionLinkSourceKind} onOpen={onSessionLinkOpen && ((event) => (opensInMainView(event) ? onSessionLinkOpen(route!, { mainView: true }) : onSessionLinkOpen(route!)))} {...preview} />
					: <ArtifactLinkPreviewCard href={route!} sourceHostId={sessionLinkHostId} sourceKind={sessionLinkSourceKind} />
				: pullRequest
					? () => <PullRequestHoverCard url={pullRequest.url} onBrowserOpen={onLinkOpen} />
					: markdownPreviewPath
						? () => <MarkdownFrontmatterPreview path={markdownPreviewPath} source={markdownFileSource!} />
					: undefined}
			onClick={(event) => {
				if (openFileDefault && (event.metaKey || event.ctrlKey) && !event.altKey) {
					const defaultTarget = (sessionLink ? menuPath : undefined)
						?? openInFiles
						?? (filePath && hrefTarget && !sessionLink && !isWebLink(hrefTarget) ? workspaceFileOpenTarget(hrefTarget, filePath) : undefined);
					if (defaultTarget) {
						event.preventDefault();
						void openFileDefault(defaultTarget);
						return;
					}
				}
				if (route && sessionLink) {
					event.preventDefault();
					if (sessionRoute && (event.metaKey || event.ctrlKey || event.altKey)) void openLinkInSystemBrowser(href!);
					else if (opensInMainView(event)) onSessionLinkOpen?.(route, { mainView: true });
					else onSessionLinkOpen?.(route);
					return;
				}
				// A PR a local session owns opens in its PR view; a modified click,
				// or a PR no session owns, opens like any other link.
				if (pullRequest && !pullRequestPage && href && openPullRequest && !event.metaKey && !event.ctrlKey && !event.altKey && openPullRequest(href)) {
					event.preventDefault();
					return;
				}
				if (openInFiles && onFileOpen) {
					event.preventDefault();
					if (line == null) onFileOpen(openInFiles);
					else onFileOpen(openInFiles, line);
					return;
				}
				if (href && !browserLink) {
					event.preventDefault();
					void openLinkInSystemBrowser(href);
				}
			}}
			target="_blank"
			rel="noreferrer noopener"
			title={chipTitle || undefined}
			data-chat-chip={fileChip || linkChip ? "" : undefined}
			data-link-chip={linkChip ? "" : undefined}
			data-message-token={sentSessionChip ? "session" : undefined}
			data-pr-chip={chip && !sentSessionChip ? "" : undefined}
			className={sentSessionChip
				? cn(composerChipClass("session"), COMPOSER_CHIP_LINK_CLASS)
				: chip ? PULL_REQUEST_CHIP_CLASS
				: linkChip ? cn(LINK_CHIP_CLASS, (sessionChip || place) && bareSession && "max-w-64")
				: fileChip ? "group mx-0.5 inline rounded no-underline" : className ?? MARKDOWN_LINK_CLASS}
		>
			{sentSessionChip && route ? (
				canReadSessions
					? <LinkedSessionChipFace href={route} label={sentSessionChip} bare={bareSession} sourceHostId={sessionLinkHostId} sourceKind={sessionLinkSourceKind} />
					: <ComposerChipFace kind="session" value={route} label={sentSessionChip} />
			) : chip && pullRequest ? <PullRequestChipContent href={pullRequest.url} repo={chip.repo} number={chip.number} /> : site ? (
				<LinkSiteChipContent url={href!}>{children}</LinkSiteChipContent>
			) : sessionChip ? (
				<SessionChipContent href={sessionChip} bare={bareSession}>{children}</SessionChipContent>
			) : place ? (
				<LinkedPlaceChipContent href={href!} bare={bareSession}>{children}</LinkedPlaceChipContent>
			) : artifact ? (
				<ArtifactChipContent {...artifact} label={bareArtifact && words?.trim() !== artifact.name ? artifact.name : undefined}>{children}</ArtifactChipContent>
			) : worded && pullRequest ? (
				<PullRequestChipContent href={pullRequest.url} number={pullRequest.number}>
					<InsideMarkdownLink.Provider value>
						<InsideChip.Provider value>{children}</InsideChip.Provider>
					</InsideMarkdownLink.Provider>
				</PullRequestChipContent>
			) : worded ? (
				<>
					{githubLink ? <GitHubMark className="size-icon-sm shrink-0 self-center" /> : <LinkSiteIcon url={href!} />}
					<span data-link-words="" className="min-w-0 truncate">
						<InsideMarkdownLink.Provider value>
							<InsideChip.Provider value>{children}</InsideChip.Provider>
						</InsideMarkdownLink.Provider>
					</span>
				</>
			) : fileChip ? (
				<FileChip path={filePath ?? openInFiles!}>
					{/* The image scope keeps a linked image to one action: opening the file. */}
					<ChatImageLinkScope>
						<InsideMarkdownLink.Provider value>
							<InsideChip.Provider value>{children}</InsideChip.Provider>
						</InsideMarkdownLink.Provider>
					</ChatImageLinkScope>
				</FileChip>
			) : (
				<>
					{href && linkPreviews && !sessionLink && isWebLink(href) && !linksImage(node) ? <InlineLinkFavicon href={href} /> : null}
					<ChatImageLinkScope>
						<InsideMarkdownLink.Provider value>
							<InsideArtifactLink.Provider value={sessionLink && !placeLink && !isSessionLink(href!)}>{children}</InsideArtifactLink.Provider>
						</InsideMarkdownLink.Provider>
					</ChatImageLinkScope>
				</>
			)}
		</AppLink>
	);
}

/** Render one safe in-app session or artifact link using the surrounding ChatLinkProvider. */
export function SessionLabelLink({ href, children, className, preview, labelText }: { href: string; children: ReactNode; className?: string; preview?: SessionLinkPreview; labelText?: string }) {
	return <MarkdownLink href={href} className={className} preview={preview} labelText={labelText}>{children}</MarkdownLink>;
}

function MarkdownVideo({ src, alt }: { src: string; alt?: string }) {
	const resolved = useChatWorkspaceVideoSrc(src);
	const insideLink = useContext(InsideMarkdownLink);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	if (!resolved || resolved === failedSrc) {
		return <span className="text-muted-foreground">{alt || src}</span>;
	}
	return (
		<span
			className="my-2 block w-full max-w-2xl overflow-hidden rounded-lg border border-border bg-surface/60"
			onClick={insideLink ? (event) => {
				event.preventDefault();
				event.stopPropagation();
			} : undefined}
		>
			<VideoPlayer
				autoPlay={false}
				crossOrigin={mediaCrossOrigin(resolved)}
				label={alt || src}
				onError={() => setFailedSrc(resolved)}
				src={resolved}
				className="h-auto [&:fullscreen]:h-full [&:fullscreen_video]:max-h-none"
				// The picture runs to the frame's top and sides; only the controls under it are inset.
				videoClassName="max-h-[28rem] rounded-none bg-black focus-visible:-outline-offset-2 [:fullscreen_&]:rounded-md"
				controlsClassName="px-2 pb-2 [:fullscreen_&]:p-0 [:fullscreen_&]:pt-2"
			/>
		</span>
	);
}

function MarkdownImage({ src, alt }: { src?: string | Blob; alt?: string }) {
	const safeOrigin = useContext(SafeOriginContent);
	const inert = useContext(InertImages);
	const insideLink = useContext(InsideMarkdownLink);
	const { remoteHost } = useContext(OpenChatLink);
	if (safeOrigin || inert) return <span className="text-muted-foreground">{alt || (typeof src === "string" ? src : "")}</span>;
	const webAddress = typeof src === "string" ? webMarkdownAssetAddress(src) : undefined;
	if (remoteHost && typeof src === "string" && isHostLocalWebLink(webAddress ?? src)) {
		return <span className="text-muted-foreground" title={REMOTE_PREVIEW_UNAVAILABLE}>{alt || src}</span>;
	}
	if (typeof src === "string" && fileMediaKind(src.replace(/[?#].*$/, "")) === "video") {
		return <MarkdownVideo src={src} alt={alt} />;
	}
	if (webAddress) return <PRDescriptionImage alt={alt} src={webAddress} pullRequest={false} inert={insideLink} />;
	return <ChatImage src={src} alt={alt} />;
}

/**
 * A mermaid fence, with host-local links blocked on remote hosts.
 *
 * A separate component rather than a hook call in the `pre` override because
 * overrides are not components: hooks are illegal there, and `COMPONENTS`
 * must stay module-level so react-markdown's memoization survives polling.
 */
function MermaidFence({ code }: { code: string }) {
	const { open: onLinkOpen, remoteHost } = useContext(OpenChatLink);
	const blockHostLocalLink = (event: ReactMouseEvent<HTMLDivElement>) => {
		const href = (event.target as Element).closest?.("a[href]")?.getAttribute("href");
		if (!href || !isHostLocalWebLink(href)) return;
		event.preventDefault();
		event.stopPropagation();
	};
	const diagram = <MermaidBlock code={code} onLinkOpen={onLinkOpen} />;
	return remoteHost
		? <div onClickCapture={blockHostLocalLink} onAuxClickCapture={blockHostLocalLink} onContextMenuCapture={blockHostLocalLink}>{diagram}</div>
		: diagram;
}

/** A path this chat can open in Files, and how to open it (at a line when given); undefined when it cannot. */
export function useWorkspaceFile(path: string | undefined, inlineCode = false) {
	const { openFile, openFileDefault, findFile } = useContext(OpenChatLink);
	const filePath = path && openFile ? findFile(path, inlineCode) : undefined;
	if (!path || !filePath || !openFile) return undefined;
	const target = workspaceFileOpenTarget(path, filePath);
	return {
		filePath,
		target,
		open: (line?: number) => (line == null ? openFile(target) : openFile(target, line)),
		openDefault: openFileDefault ? () => { void openFileDefault(target); } : undefined,
	};
}

/**
 * A workspace file named outside markdown: opens in Files at the line when this
 * chat can find it, as an inline code path does; otherwise plain text.
 */
export function FileReference({ path, line, className, children }: { path: string; line?: number; className?: string; children: ReactNode }) {
	const file = useWorkspaceFile(path);
	if (!file) return <span className={className} title={path}>{children}</span>;
	return (
		<Pressable
			data-chat-find-include=""
			className={className}
			title={path}
			onClick={(event) => {
				if ((event.metaKey || event.ctrlKey) && !event.altKey && file.openDefault) {
					file.openDefault();
					return;
				}
				file.open(line);
			}}
		>
			{children}
		</Pressable>
	);
}

/** Opens a URL in this chat session's Browser panel; undefined when the chat cannot. */
export function useChatBrowserOpen() {
	return useContext(OpenChatLink).open;
}

/** Opens a file path in the OS default app on local desktop; undefined when unavailable. */
export function useChatFileDefaultOpen() {
	return useContext(OpenChatLink).openFileDefault;
}

/** The workspaces this chat's session links resolve against: the local daemon's, a remote host's, or Cloud's. */
export function useChatLinkWorkspaces(): WorkspaceSummary[] {
	const { workspaces, demand } = useContext(ChatLinkWorkspaces);
	// Before paint, so a link already known to name an artifact never shows as a file link first.
	useLayoutEffect(() => demand?.(), [demand]);
	return workspaces;
}

/**
 * Inline code naming a listed session artifact, linked to that artifact's
 * preview and showing `children`; a path the session does not list shows
 * `unlisted` (default `children`).
 */
export function ArtifactPathCode({ text, children, unlisted = children }: { text: string; children: ReactNode; unlisted?: ReactNode }) {
	const workspaces = useChatLinkWorkspaces();
	const href = artifactLinkForPath(text, workspaces);
	const path = explicitWorkspaceFilePath(text);
	// Every workspace refresh, for any session's status, reaches here; the same
	// element back lets the path menu below skip it unless the link changed.
	return useMemo(() => {
		if (href) return <MarkdownLink href={href} labelText={text} menuPath={path && isAbsoluteFileReference(path) ? path : undefined}>{children}</MarkdownLink>;
		return path ? <ChatPathMenu path={path}><span>{unlisted}</span></ChatPathMenu> : <>{unlisted}</>;
	}, [children, href, path, text, unlisted]);
}

/** Inline code naming, by file name alone, the one artifact of that name this chat's session lists; else `unlisted`. */
function ArtifactNameCode({ name, sessionId, children, unlisted }: { name: string; sessionId: string; children: ReactNode; unlisted: ReactNode }) {
	const workspaces = useChatLinkWorkspaces();
	const href = useMemo(() => {
		const fileName = name.replace(FILE_POSITION, "");
		const matches = workspaces.flatMap((workspace) => workspace.sessions
			.filter((session) => session.id === sessionId)
			.flatMap((session) => (session.artifactFiles ?? [])
				.filter((file) => file.path.split("/").at(-1) === fileName)
				.map((file) => artifactLink(workspace.id, sessionId, file.path))));
		return matches.length === 1 ? matches[0] : undefined;
	}, [name, sessionId, workspaces]);
	return useMemo(() => (href ? <MarkdownLink href={href} labelText={name}>{children}</MarkdownLink> : <>{unlisted}</>), [children, href, name, unlisted]);
}

function InlineSessionReference({ id, node, fallback }: { id: string; node?: HastElement; fallback: ReactNode }) {
	const workspaces = useChatLinkWorkspaces();
	const target = useMemo(() => {
		let match: { href: string; title: string } | undefined;
		for (const workspace of workspaces) {
			const session = workspace.sessions.find((entry) => entry.id === id);
			if (!session) continue;
			if (match) return undefined;
			match = { href: `ao://sessions/${encodeURIComponent(workspace.id)}/${encodeURIComponent(id)}`, title: session.title || id };
		}
		return match;
	}, [workspaces, id]);
	const href = target?.href;
	const title = target?.title;
	return useMemo(() => {
		if (!href) return fallback;
		// A displayed title represents the entire source token when quoted.
		const mapping = title === id ? { "data-excerpt-kind": "inline-code" } : { "data-excerpt-block": "" };
		return <SessionLabelLink href={href}><span {...excerptElementProps(node)} {...mapping}>{title}</span></SessionLabelLink>;
	}, [href, title, id, fallback, node]);
}

/**
 * A named file or folder this chat cannot open: its icon and name on the plain code
 * surface, in the primary text colour. Not a button, and never the file tint, which
 * marks a name that opens.
 */
function NamedPathChip({ named, children, className, ...props }: ComponentPropsWithRef<"span"> & { named: NonNullable<ReturnType<typeof namedPath>> }) {
	// The path menu's trigger hands its ref and right-click handler to this span.
	return (
		<span {...props} data-named-path={named.kind} className={cn("mx-0.5 rounded bg-surface py-[2px] pr-[5px] pl-1 font-mono text-xs text-card-foreground", className)}>
			{named.kind === "dir" ? (
				<WorkspaceEntryIcon kind="dir" name={named.name} className="mr-[5px] inline-block size-icon-sm align-[-2px]" />
			) : (
				<ChatFileIcon path={named.iconPath} className="mr-[5px] align-[-2px]" />
			)}
			{children}
		</span>
	);
}

function InlineCode({ children, className, node }: { children?: ReactNode; className?: string; node?: HastElement }) {
	const positions = excerptElementProps(node);
	const { openSession, sessionId, findDir } = useContext(OpenChatLink);
	const safeOrigin = useContext(SafeOriginContent);
	const insideLink = useContext(InsideMarkdownLink);
	const insideFileChip = useContext(InsideChip);
	const insideArtifactLink = useContext(InsideArtifactLink);
	const text = typeof children === "string" ? children : undefined;
	// An escaped amount (`~\$235/mo`) is text: its backslash is no path separator.
	const pathText = text && !escapesCurrency(text) ? text : undefined;
	const file = useWorkspaceFile(pathText, true);
	if (isInlineMath(className)) return <span {...positions} data-excerpt-block=""><MathFormula tex={text ?? ""} /></span>;
	// An artifact's name is not code: it reads in the UI font, like its rows and
	// headers. It is still inline code in the source, so excerpts map it as one.
	const name = <span {...positions} data-excerpt-kind="inline-code">{children}</span>;
	if (insideArtifactLink) return name;
	const code = (
		<code {...positions} data-excerpt-kind="inline-code" className="rounded bg-surface px-[5px] py-[2px] font-mono text-xs text-markdown-code [overflow-wrap:anywhere]">
			{children}
		</code>
	);
	// A file chip already draws the surface: its code is the name, in the chip's own colour.
	if (insideFileChip) return <code {...positions} data-excerpt-kind="inline-code" className="font-mono text-inherit [overflow-wrap:anywhere]">{children}</code>;
	if (insideLink) return code;
	if (!file) {
		if (!safeOrigin && openSession && text && /^[^\s/\\]+-\d+$/u.test(text)) return <InlineSessionReference id={text} node={node} fallback={code} />;
		// A file or folder name that opens nothing here (missing, shared by two
		// files, cut short, a folder) still wears its icon, on a plain chip.
		const named = text ? namedPath(text, findDir) : undefined;
		const plain = named ? <NamedPathChip named={named}><code {...positions} data-excerpt-kind="inline-code" className="[overflow-wrap:anywhere]">{children}</code></NamedPathChip> : code;
		if (pathText?.includes("/") && openSession && !safeOrigin) return <ArtifactPathCode text={pathText} unlisted={plain}>{name}</ArtifactPathCode>;
		if (text && named?.kind === "file" && openSession && sessionId && !safeOrigin) return <ArtifactNameCode name={text} sessionId={sessionId} unlisted={plain}>{name}</ArtifactNameCode>;
		const path = pathText ? explicitWorkspaceFilePath(pathText) : undefined;
		return path ? <ChatPathMenu path={path}>{plain}</ChatPathMenu> : plain;
	}
	const openFile = () => file.open(workspaceFileReferenceLine(text ?? ""));
	// A file this chat can open gets its Files-tree icon on a faint brand wash,
	// so it reads apart from code names, which keep the plain chip.
	return (
		<ChatPathMenu path={normalizeWorkspaceFileReference(text ?? "")} onFileOpen={openFile}>
			<Pressable
				data-chat-find-include=""
				data-excerpt-include=""
				onClick={(event) => {
					if ((event.metaKey || event.ctrlKey) && !event.altKey && file.openDefault) {
						file.openDefault();
						return;
					}
					openFile();
				}}
				aria-label={`Open ${file.filePath} in Files`}
				className="group mx-0.5 inline max-w-full rounded"
			>
				{/* The tint sits on the chip's inline span, sized like a plain code chip (a
				    button's box follows the line height and would grow it). Its icon stays
				    outside the code element, whose text alone carries the excerpt offsets. */}
				<FileChip path={file.filePath}>
					<code {...positions} data-excerpt-kind="inline-code" className="text-chat-file-foreground [overflow-wrap:anywhere]">
						{children}
					</code>
				</FileChip>
			</Pressable>
		</ChatPathMenu>
	);
}

const COMPONENTS: Components & { "pr-mention": typeof PullRequestMention } = {
	"pr-mention": PullRequestMention,
	span: ({ children, node: _node, ...props }) => <span {...props}>{compactEmoji(children)}</span>,
	// Headings step down in size but stay in the conversation's voice — an agent's
	// "## Findings" is a paragraph label, not a page title.
	h1: ({ children, node: _node, ...props }) => (
		<h3 {...props} className="mb-1.5 mt-4 text-subtitle font-semibold leading-snug text-foreground first:mt-0">
			{children}
		</h3>
	),
	h2: ({ children, node: _node, ...props }) => (
		<h4 {...props} className="mb-1.5 mt-3.5 text-sm font-semibold leading-snug text-foreground first:mt-0">
			{children}
		</h4>
	),
	h3: ({ children, node: _node, ...props }) => (
		<h5 {...props} className="mb-1 mt-3 text-sm font-semibold leading-snug text-foreground first:mt-0">
			{children}
		</h5>
	),
	h4: ({ children, node: _node, ...props }) => (
		<h6 {...props} className="mb-1 mt-3 text-xs font-semibold text-muted-foreground first:mt-0">
			{children}
		</h6>
	),

	// A paragraph of nothing but images is a set of pictures, not prose.
	p: ({ children, node, ...props }) =>
		isImageOnlyParagraph(node) ? (
			<ChatImageGallery>{children}</ChatImageGallery>
		) : (
			<p {...props} className="my-2 first:mt-0 last:mb-0">{compactEmoji(children)}</p>
		),

	ul: ({ children }) => <ul className="my-2 ml-4 list-disc space-y-1 first:mt-0">{children}</ul>,
	// Keep the source's first number: a reply of "6." is one item numbered 6, not 1.
	ol: ({ children, start }) => (
		<ol start={start} className="my-2 ml-4 list-decimal space-y-1 first:mt-0">{children}</ol>
	),
	li: ({ children, className, node: _node, ...props }) => (
		// A task-list item drops its bullet: the checkbox is the marker.
		<li {...props} className={cn("marker:text-muted-foreground", className?.includes("task-list-item") && "list-none")}>
			{compactEmoji(children)}
		</li>
	),
	// Read-only on purpose. The checkbox reflects what the agent wrote; clicking it
	// would imply AO could change the agent's plan, which it cannot.
	input: ({ checked, type }) =>
		type === "checkbox" ? (
			<input
				type="checkbox"
				checked={Boolean(checked)}
				readOnly
				aria-label={checked ? "done" : "not done"}
				className="mr-1.5 -ml-4 size-3 translate-y-[1px] accent-accent"
			/>
		) : null,

	// A fenced block arrives as `pre > code`, with the language — when the agent
	// gave one — as a class on the inner element. It is claimed here rather than in
	// `code` because a fence with no language carries no class at all, and matching
	// on the class alone rendered those as inline code.
	pre: ({ children, node }) => {
		const fence = fenceOf(children);
		if (!fence) return <CodeBlock code={textOf(children).replace(/\n$/, "")} sourceNode={node} />;
		// Mermaid is a diagram, not source: it renders through the sandboxed SVG
		// path rather than the highlighter. See `MermaidBlock.tsx`.
		if (fence.language?.toLowerCase() === "mermaid") return <div {...excerptElementProps(node)} data-excerpt-block="" data-excerpt-flowchart=""><MermaidFence code={fence.code} /></div>;
		// Display formulas (`$$…$$`, `\[…\]`) arrive as `language-math` fences too,
		// so one check covers them and explicit ```math fences.
		if (fence.language?.toLowerCase() === "math") return <div {...excerptElementProps(node)} data-excerpt-block=""><MathFormula tex={fence.code} display /></div>;
		return <CodeBlock code={fence.code} language={fence.language} sourceNode={node} />;
	},
	// Only inline code and inline formulas reach here; `pre` above takes every fence.
	code: InlineCode,

	// Wide tables scroll inside their own container so the conversation column
	// never scrolls sideways.
	table: ({ children }) => (
		<div data-markdown="table-scroller" data-no-swipe-nav="" className="my-2.5 overflow-x-auto rounded-panel border border-border">
			<table className="w-full border-collapse text-xs">{children}</table>
		</div>
	),
	thead: ({ children }) => <thead className="bg-raised/40">{children}</thead>,
	th: ({ children, node, ...props }) => (
		<th {...props} data-cell-wrap={cellWrap(textOf(children), hasImage(node))} className="border-b border-border px-2.5 py-1.5 text-left font-medium text-muted-foreground">
			{compactEmoji(children)}
		</th>
	),
	td: ({ children, node, ...props }) => (
		<td {...props} data-cell-wrap={cellWrap(textOf(children), hasImage(node))} className="border-b border-border/60 px-2.5 py-1.5 align-top">{compactEmoji(children)}</td>
	),

	blockquote: ({ children }) => (
		<blockquote className="my-2.5 border-l-2 border-border-strong pl-3 text-muted-foreground">
			{children}
		</blockquote>
	),
	hr: () => <hr className="my-3 border-border" />,
	strong: ({ children, node: _node, ...props }) => <strong {...props} className="font-semibold text-foreground">{children}</strong>,
	del: ({ children, node: _node, ...props }) => <del {...props} className="text-muted-foreground">{children}</del>,
	details: ({ children, node: _node, ...props }) => <details {...props} className="my-2 first:mt-0 last:mb-0">{children}</details>,
	summary: ({ children, node: _node, ...props }) => (
		<summary {...props} className="text-muted-foreground transition-colors hover:text-foreground">{children}</summary>
	),

	// Match terminal links: a plain HTTP(S) click uses the session's AO Browser;
	// Cmd/Ctrl- or Option/Alt-click and non-web schemes use the system browser,
	// and right-click offers the system browser and copying the address.
	a: MarkdownLink,

	img: MarkdownImage,
};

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


const USER_PLUGINS: Options["remarkPlugins"] = [remarkGfm, remarkSessionLinks, remarkPullRequestMentions, remarkUserSubset, remarkSoftBreaks];

const UserTextRenderer = createContext<((text: string) => ReactNode) | undefined>(undefined);

/** Hands the message's words to the bubble's own text renderer (inline images, chips), inside lists and emphasis too. */
function UserProse({ children }: { children?: ReactNode }) {
	const render = useContext(UserTextRenderer);
	if (!render) return <>{children}</>;
	if (typeof children === "string") return <>{render(children)}</>;
	if (!Array.isArray(children)) return <>{children}</>;
	return <>{children.map((child, index) => typeof child === "string" ? <Fragment key={index}>{render(child)}</Fragment> : child)}</>;
}

const USER_COMPONENTS: Components = {
	...COMPONENTS,
	// Paragraphs the person split with a blank line keep a blank line's gap.
	p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0 [p+&]:mt-[1lh]"><UserProse>{children}</UserProse></p>,
	li: ({ children, className }) => (
		<li className={cn("marker:text-muted-foreground", className?.includes("task-list-item") && "list-none")}>
			<UserProse>{children}</UserProse>
		</li>
	),
	em: ({ children }) => <em><UserProse>{children}</UserProse></em>,
	strong: ({ children }) => <strong className="font-semibold"><UserProse>{children}</UserProse></strong>,
	// Every fence is code here, a ```mermaid one included: nothing in a person's
	// own message runs or renders as something else.
	pre: ({ children }) => {
		const fence = fenceOf(children);
		return fence ? <CodeBlock code={fence.code} language={fence.language} /> : <>{children}</>;
	},
};

/**
 * A person's own message with the light markdown people type: lists, task
 * boxes, bold and italic, inline and fenced code, links and quotes. Display
 * only: the stored text, the text sent to the agent and the Copy action all
 * stay the raw source. Links open only when clicked.
 */
export const UserMarkdown = memo(function UserMarkdown({ text, renderText }: {
	text: string;
	/** Renders each run of plain text, for inline images and chips; keep it stable. */
	renderText?: (text: string) => ReactNode;
}) {
	const element = useMemo(
		() =>
			settledMarkdownCache.getOrRender(`u:${text}`, text.length, () =>
				Markdown({
					remarkPlugins: USER_PLUGINS,
					components: USER_COMPONENTS,
					urlTransform: chatUrlTransform,
					children: text,
				}),
			),
		[text],
	);
	return (
		<UserTextRenderer.Provider value={renderText}>
			<UserMessageChips.Provider value>
				{element}
			</UserMessageChips.Provider>
		</UserTextRenderer.Provider>
	);
});

/**
 * The artifacts a reply links to, as preview cards under its bubbles in a bubbles
 * chat: the artifact's picture, then its name. A card opens the artifact as its
 * link does, and hovering shows the link's own preview. A link whose artifact is
 * not listed yet gets no card and has the list read again, once, so the card of a
 * file a worker has just made does not wait for the list's next refresh.
 */
const artifactListsAsked = new Set<string>();

export function ReplyArtifactCards({ hrefs }: { hrefs: readonly string[] }) {
	const { openSession, sessionLinkHostId, sessionLinkSourceKind } = useContext(OpenChatLink);
	const source = useSessionLinkSource(sessionLinkHostId, sessionLinkSourceKind);
	const queryClient = useContext(QueryClientContext);
	const cards = hrefs.flatMap((href) => {
		const target = parseArtifactLink(href);
		const session = target && !target.hostId && source.workspaces.find((workspace) => workspace.id === target.projectId)?.sessions.find((candidate) => candidate.id === target.sessionId);
		const artifact = target && session ? artifactAtPath(session.artifactFiles, target.path) : undefined;
		return session && artifact ? [{ href, session, artifact }] : [];
	});
	const unlisted = hrefs.filter((href) => parseArtifactLink(href)?.hostId === undefined && !cards.some((card) => card.href === href)).join("\n");
	const remoteHostId = sessionLinkHostId && sessionLinkHostId !== LOCAL_HOST ? sessionLinkHostId : undefined;
	useEffect(() => {
		if (!unlisted || !source.ready || !queryClient) return;
		const fresh = unlisted.split("\n").filter((href) => !artifactListsAsked.has(`${remoteHostId ?? sessionLinkSourceKind ?? ""}:${href}`));
		if (fresh.length === 0) return;
		for (const href of fresh) artifactListsAsked.add(`${remoteHostId ?? sessionLinkSourceKind ?? ""}:${href}`);
		void queryClient.invalidateQueries({ queryKey: remoteHostId ? remoteWorkspaceQueryKey(remoteHostId) : sessionLinkSourceKind === "cloud" ? cloudSessionsQueryKey : workspaceQueryKey });
		// A Cloud session's file list is its own read: one that failed is asked again too.
		if (remoteHostId || sessionLinkSourceKind !== "cloud") return;
		const sessionIds = new Set(fresh.flatMap((href) => parseArtifactLink(href)?.sessionId ?? []));
		void queryClient.invalidateQueries({ predicate: (query) => isCloudArtifactFilesQueryKeyOf(query.queryKey, sessionIds) });
	}, [unlisted, source.ready, queryClient, remoteHostId, sessionLinkSourceKind]);
	const { t } = useTranslation();
	const rest = usePointerRest();
	const turn = useContext(TurnArtifactPaths);
	const previews = cards.filter(({ session, artifact }) => !turn || turn.sessionId !== session.id || !turn.paths.has(artifact.path));
	if (previews.length === 0) return null;
	return (
		// Small cards: a pointer to the artifact, not a preview to read. Hovering shows the larger one.
		<ul className="flex min-w-0 flex-wrap gap-2" data-reply-artifacts="">
			{previews.map(({ href, session, artifact }) => {
				const row = { ...artifact, sessionId: session.id, sessionTitle: "", cloud: session.cloud, hostId: session.hostId };
				const KindIcon = artifactFileIcon(artifact);
				return (
					<li key={href} className="w-40 min-w-0">
						<HoverCard>
							<HoverCardTrigger asChild>
								<Pressable
									onPointerEnter={() => queryClient && rest.start(() => warmArtifactHoverPreview(row, queryClient))}
									onPointerLeave={rest.stop}
									onClick={() => openSession?.(href)}
									className="group flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-surface transition-colors hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60"
								>
									<span className="relative block aspect-[5/4] w-full overflow-hidden border-b border-border bg-[var(--solid-muted,var(--muted))]">
										<ArtifactTileThumbnail chat key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`} row={row} />
									</span>
									<span className="flex min-w-0 items-center gap-1.5 px-2 py-1.5">
										<KindIcon aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate text-xs text-foreground">{artifactTitle(artifact.name)}</span>
										<span className="shrink-0 text-xs text-muted-foreground">{artifactTypeLabel(t, artifact)}</span>
										<ChevronRight aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
									</span>
								</Pressable>
							</HoverCardTrigger>
							<ArtifactLinkPreviewCard href={href} sourceHostId={sessionLinkHostId} sourceKind={sessionLinkSourceKind} />
						</HoverCard>
					</li>
				);
			})}
		</ul>
	);
}
