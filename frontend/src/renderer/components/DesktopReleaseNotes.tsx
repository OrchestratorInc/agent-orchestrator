import { useMemo } from "react";
import Markdown, { type Components } from "react-markdown";
import { useEdgeFadeRef } from "../hooks/useEdgeFade";
import { prepareDesktopReleaseNotes } from "../lib/desktop-release-notes";
import { cn } from "../lib/utils";
import { AppLink } from "./AppLink";

// Published release bodies retain the old owner after a repository rename.
const AO_RELEASE_LINK_PATTERN =
	/^https:\/\/github\.com\/(?:OrchestratorInc|Untrivial-ai)\/agent-orchestrator\/(?:pull\/\d+|commit\/[0-9a-f]{7,40}|compare\/v\d+\.\d+\.\d+(?:-nightly\.\d{12})?\.\.\.v\d+\.\d+\.\d+(?:-nightly\.\d{12})?)$/i;

const releaseNoteComponents: Components = {
	h3: ({ children }) => (
		<h3 className="mt-4 text-sm font-medium text-foreground first:mt-0">{children}</h3>
	),
	// Generated notes use bold paragraphs as section headings; keep them below
	// the dialog title's weight so the notes never outrank it.
	strong: ({ children }) => <strong className="font-medium text-foreground">{children}</strong>,
	p: ({ children }) => <p className="mt-2 first:mt-0">{children}</p>,
	ul: ({ children }) => <ul className="mt-2 list-disc space-y-1 pl-5">{children}</ul>,
	ol: ({ children, start }) => <ol start={start} className="mt-2 list-decimal space-y-1 pl-5">{children}</ol>,
	blockquote: ({ children }) => (
		<blockquote className="mt-3 border-l-2 border-settings-muted pl-3 text-settings-muted">
			{children}
		</blockquote>
	),
	code: ({ children }) => <code className="font-mono text-[0.92em]">{children}</code>,
	// Release notes open in the user's own browser, never the Orchestrator
	// Browser, whichever way the link is activated.
	a: ({ href, children }) => href ? (
		<AppLink
			href={href}
			systemBrowser
			rel="noopener noreferrer"
			target="_blank"
			className="underline decoration-settings-muted underline-offset-2 transition-colors hover:text-foreground"
		>
			{children}
		</AppLink>
	) : <>{children}</>,
};

function releaseNoteUrl(url: string): string {
	return AO_RELEASE_LINK_PATTERN.test(url) ? url : "";
}

export function DesktopReleaseNotes({ notes, textClassName }: {
	notes: string;
	textClassName: string;
}) {
	const prepared = useMemo(() => prepareDesktopReleaseNotes(notes), [notes]);
	const fadeRef = useEdgeFadeRef<HTMLDivElement>();

	if (!prepared) return null;

	return (
		<div ref={fadeRef} className={cn("edge-fade", textClassName)}>
			<Markdown components={releaseNoteComponents} urlTransform={releaseNoteUrl}>
				{prepared}
			</Markdown>
		</div>
	);
}
