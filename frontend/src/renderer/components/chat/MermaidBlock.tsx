/**
 * A ```mermaid fence rendered as a diagram instead of source text.
 *
 * Renders the same chrome as a code block (language label, copy control) so a
 * diagram never looks like a different kind of object in the timeline, plus an
 * always-visible Diagram/Code switch for when the layout engine misread the
 * author's intent or the reader wants the source. The switch stays visible
 * rather than hover-revealed like the copy control: a diagram whose source
 * is undiscoverable reads as a picture the reader cannot audit.
 *
 * A cached diagram is visible on the first render. On a cache miss, show
 * the source as plain text until the diagram is ready, without a spinner.
 *
 * On any failure (syntax error, oversized block, engine chunk that will not
 * load) the block stays source text with a quiet caption. A missing diagram
 * is a readable outcome; a blank box or an error box that reads as content
 * is not.
 */

import { memo, useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { cn } from "../../lib/utils";
import { Pressable } from "../ui/pressable";
import { isWebLink, openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { getCachedMermaidDiagram, isRenderableDiagram, renderMermaidDiagram, type DiagramTheme } from "../../lib/mermaid-diagram";
import { CopyButton } from "./CopyButton";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";

function readTheme(): DiagramTheme {
	if (typeof document !== "undefined") {
		const stored = document.documentElement.dataset.theme;
		if (stored === "light" || stored === "dark") return stored;
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
	}
	return "dark";
}

/** Re-renders the diagram when AO's theme flips, like the code theme does. */
function useDiagramTheme(): DiagramTheme {
	const [theme, setTheme] = useState<DiagramTheme>(readTheme);

	useEffect(() => {
		const refresh = () => setTheme(readTheme());
		const observer = new MutationObserver(refresh);
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		const media = window.matchMedia("(prefers-color-scheme: light)");
		media.addEventListener("change", refresh);
		return () => {
			observer.disconnect();
			media.removeEventListener("change", refresh);
		};
	}, []);

	return theme;
}

export const MermaidBlock = memo(function MermaidBlock({
	code,
	interactive = true,
	fill = false,
	onLinkOpen,
}: {
	code: string;
	/** Passive document thumbnails render the diagram without buttons or link actions. */
	interactive?: boolean;
	/** Draws the diagram alone, scaled to fit its box, as a hover card shows it. */
	fill?: boolean;
	/**
	 * Where a web link inside the diagram goes. Chat passes its AO Browser
	 * handler; surfaces without one (file preview) leave it undefined and
	 * links open in the system browser instead. Either way a click never
	 * navigates the renderer itself.
	 */
	onLinkOpen?: (url: string) => void;
}) {
	const theme = useDiagramTheme();
	const cachedSvg = useMemo(() => getCachedMermaidDiagram(code, theme), [code, theme]);
	const [result, setResult] = useState<{ code: string; theme: DiagramTheme; svg?: string }>();
	const [showSource, setShowSource] = useState(false);
	const currentResult = result?.code === code && result.theme === theme ? result : undefined;
	const svg = cachedSvg ?? currentResult?.svg;
	const renderable = isRenderableDiagram(code);
	const failed = svg === undefined && (currentResult !== undefined || (!renderable && code.trim().length > 0));

	useEffect(() => {
		if (!renderable || cachedSvg !== undefined) return;
		let live = true;
		setResult(undefined);
		void renderMermaidDiagram(code, theme).then(
			(diagram) => {
				if (live) setResult({ code, theme, svg: diagram });
			},
			() => {
				if (live) setResult({ code, theme });
			},
		);
		return () => {
			live = false;
		};
	}, [cachedSvg, code, renderable, theme]);

	// A `click A https://…` directive in the source becomes a live anchor in
	// the SVG. Letting it navigate would drive the whole renderer to that
	// URL, so it goes through the same policy as chat links instead.
	// Non-web schemes end at `openLinkInSystemBrowser` too, but that IPC is
	// allowlisted main-side (`main/external-open.ts`: http/https/mailto
	// only), so `file://` and custom schemes from a `click` directive are
	// rejected there and never reach `shell.openExternal`.
	const onDiagramClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const anchor = (event.target as Element).closest?.("a[href]");
			if (!anchor) return;
			const href = anchor.getAttribute("href");
			if (!href) return;
			event.preventDefault();
			const toSystemBrowser =
				event.metaKey || event.ctrlKey || event.altKey || !onLinkOpen || !isWebLink(href);
			if (toSystemBrowser) {
				void openLinkInSystemBrowser(href);
				return;
			}
			onLinkOpen(href);
		},
		[onLinkOpen],
	);

	// Middle-click fires `auxclick`, not `click`: without this a middle-click
	// on a diagram anchor would skip the policy above and fall through to the
	// app-level window-open guard. Right-click (button 2) is ignored — this
	// surface builds no native context menu, so there is no "open link" path
	// to intercept there.
	const onDiagramAuxClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			if (event.button !== 1) return;
			onDiagramClick(event);
		},
		[onDiagramClick],
	);

	const showingDiagram = svg !== undefined && !showSource;

	return (
		<div data-chat-find-exclude="" className={fill ? "h-full" : cn(CHAT_BOX_CLASS, "group/code my-2.5")}>
			{fill ? null : <ChatBoxHeader
				data-excerpt-exclude=""
				label="mermaid"
				extra={interactive ? <div className="flex items-center gap-1.5">
					{svg !== undefined ? (
						<div
							role="group"
							aria-label="Diagram view"
							className="flex items-center rounded-md border border-border bg-background p-0.5"
						>
							<Pressable
								onClick={() => setShowSource(false)}
								aria-pressed={!showSource}
								className={cn(
									"rounded px-2 py-0.5 text-xs transition-colors",
									showSource
										? "text-muted-foreground hover:text-foreground"
										: "bg-raised text-foreground",
								)}
							>
								Diagram
							</Pressable>
							<Pressable
								onClick={() => setShowSource(true)}
								aria-pressed={showSource}
								className={cn(
									"rounded px-2 py-0.5 text-xs transition-colors",
									showSource
										? "bg-raised text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								Code
							</Pressable>
						</div>
					) : null}
					{/* Always shown, like every box's copy. */}
					<CopyButton compact size="icon-xs" text={code} label="Copy diagram source" className="[&_svg]:size-icon-sm" />
				</div> : null}
			/>}
			{showingDiagram ? (
				<div className={fill ? "h-full p-3" : "overflow-x-auto px-3 pt-1 pb-3"}>
					{/* The SVG string is sanitized in `lib/mermaid-diagram.ts`
					    (mermaid strict mode plus DOMPurify; scripts and
					    active-content tags forbidden, `foreignObject` labels
					    scrubbed of handlers). This div is the one sanctioned
					    HTML sink in the chat surface, and link clicks inside
					    it are intercepted, never navigated. */}
					<div
						data-testid="mermaid-diagram"
						role="img"
						aria-label="Mermaid diagram"
						onClick={interactive ? onDiagramClick : undefined}
						onAuxClick={interactive ? onDiagramAuxClick : undefined}
						// The theme already matches AO's: the diagram re-renders with
						// mermaid's dark theme when AO is dark (see
						// useDiagramTheme), so no CSS inversion is applied here.
						className={fill ? "h-full [&>svg]:mx-auto [&>svg]:size-full" : "mx-auto max-w-full [&>svg]:mx-auto [&>svg]:h-auto [&>svg]:max-w-full"}
						dangerouslySetInnerHTML={{ __html: svg }}
					/>
				</div>
			) : (
				<pre data-no-swipe-nav="" className="scrollbar-none overflow-x-auto px-3 pt-1 pb-3">
					<code className="font-mono text-xs leading-[1.6] text-foreground">{code}</code>
				</pre>
			)}
			{failed && !showSource ? (
				<div data-excerpt-exclude="" className="border-t border-border px-3 py-1.5 text-caption text-muted-foreground">
					Couldn&apos;t render this diagram — showing its source.
				</div>
			) : null}
		</div>
	);
});
