import { createContext, useContext, useState, type ComponentProps, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Box, Folder } from "@/components/app-icons";
import { isMarkdownFilePath } from "../../lib/markdown-frontmatter";
import type { MarkdownFilePreviewSource } from "../../lib/markdown-file-preview";
import { parseSessionLink } from "../../lib/session-links";
import { useSessionLinkSource } from "../../lib/use-session-link-navigation";
import { cn } from "../../lib/utils";
import type { ChatSkill } from "../../types/conversation";
import { AgentAvatar } from "../AgentAvatar";
import { SessionLinkPreviewCard } from "../SessionLinkPreviewCard";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/hover-card";
import { MarkdownFrontmatterPreview } from "./MarkdownFrontmatterPreview";
import { composerFileIcon } from "./composerFileIcon";
import { ComposerFeatureIcon, featureChipId, featureDescription } from "./composerFeatures";

/**
 * A skill, file, folder or session named in a message. The composer draws its
 * chips this way and a sent message draws them again the same way, so a chip
 * reads the same before and after sending.
 */
export type ComposerChipKind = "skill" | "file" | "session";

/** The pill every composer chip sits on. */
export const COMPOSER_CHIP_CLASS = "relative inline-flex h-5 max-w-full items-baseline gap-1 rounded bg-interactive-active px-1.5 text-control font-medium leading-5 whitespace-nowrap";

/** A chip that is also a link (a sent session) brightens under the pointer like a pull request chip. */
export const COMPOSER_CHIP_LINK_CLASS = "no-underline transition-colors hover:bg-[color-mix(in_oklch,var(--color-text-primary)_11%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";

export const IMAGE_CHIP_CLASS = cn(COMPOSER_CHIP_CLASS, "gap-1.5 rounded-sm pl-0.5 text-foreground");

export const IMAGE_CHIP_THUMB_CLASS = "h-4 w-6 shrink-0 self-center rounded-xs object-cover";

export function composerChipClass(kind: ComposerChipKind): string {
	return cn(COMPOSER_CHIP_CLASS, kind === "skill" ? "text-logo-accent-text" : "text-foreground", kind === "session" && "max-w-64");
}

/**
 * What a chip's hover card reads: the session's skills, where its session
 * links resolve and open, and how its markdown files are read. Empty outside a
 * chat, where a chip still draws and shows only the cards it needs nothing for.
 */
export type ComposerChipSources = {
	skills?: readonly ChatSkill[];
	sessionHostId?: string;
	sessionSourceKind?: "cloud";
	openSession?: (href: string) => void;
	markdownFileSource?: MarkdownFilePreviewSource;
};

export const ComposerChipSourcesContext = createContext<ComposerChipSources>({});

/**
 * A chip's label over the message's own text (`children`), which find, excerpts,
 * copy and screen readers use. The chip around it must be `relative`.
 */
export function ChipLabel({ label, children, ...props }: { label: string; children: ReactNode } & ComponentProps<"span">) {
	return (
		<>
			<span {...props} aria-hidden="true" data-chip-label="" className="min-w-0 overflow-clip text-ellipsis select-none">{label}</span>
			{/* The text lies over the whole chip, invisible like the PDF text layer:
			    any selection that touches the chip takes all of it, whichever way it runs. */}
			<span data-chip-text="" className="absolute inset-0 overflow-hidden whitespace-nowrap text-transparent select-all selection:bg-(--color-term-selection-light) selection:text-transparent **:bg-transparent! **:text-transparent!">{children}</span>
		</>
	);
}

/**
 * The chip's mark and label, inside whatever element is the chip. A sent chip
 * passes `text`, what the message itself says there (`src/app.ts`, a feature's
 * instruction): it lies invisibly over the chip, so find, excerpts and copy
 * read the message as it was sent, while the label shows and is skipped.
 */
export function ComposerChipFace({ kind, value, label, text, provider }: { kind: ComposerChipKind; value: string; label: string; text?: string; provider?: string }) {
	const feature = kind === "skill" ? featureChipId(value) : undefined;
	const Icon = kind === "skill" ? Box : value.endsWith("/") ? Folder : composerFileIcon(value);
	return (
		<>
			{kind === "session"
				? provider ? <AgentAvatar className="size-icon-sm! shrink-0 self-center" decorative provider={provider} /> : null
				: feature
					? <ComposerFeatureIcon id={feature} className="size-icon-sm shrink-0 self-center" />
					: <Icon aria-hidden="true" className="size-icon-sm shrink-0 self-center" />}
			{text !== undefined && text !== label ? (
				<>
					<span aria-hidden="true" data-chip-label="" className="min-w-0 overflow-clip text-ellipsis select-none">{label}</span>
					{/* The sent text lies over the whole chip, invisible like the PDF text layer:
					    any selection that touches the chip takes all of it, whichever way it runs. */}
					<span data-chip-text="" className="absolute inset-0 overflow-hidden whitespace-nowrap text-transparent select-all selection:bg-(--color-term-selection-light) selection:text-transparent">{text}</span>
				</>
			) : <span className="min-w-0 overflow-clip text-ellipsis">{label}</span>}
		</>
	);
}

/** A chip as a pill of its own (the composer's, and a sent skill or file). */
export function ComposerChip({ kind, value, label, text, provider, className, ...props }: {
	kind: ComposerChipKind;
	/** The skill name (or `feature:<id>`), the workspace path, or the session link. */
	value: string;
	label: string;
	/** What the message says where a sent chip stands, when it differs from the label. */
	text?: string;
	provider?: string;
} & ComponentProps<"span">) {
	return (
		<span
			className={cn(composerChipClass(kind), className)}
			// A file reads as its name; the path it stands for is one hover away.
			title={kind === "file" && value !== label ? value : undefined}
			{...props}
		>
			<ComposerChipFace kind={kind} value={value} label={label} text={text} provider={provider} />
		</span>
	);
}

/**
 * A sent session link's chip face: its agent's logo once the session list has
 * it, and its words, or the session's title for a bare link.
 */
export function LinkedSessionChipFace({ href, label, sourceHostId, sourceKind }: { href: string; label: string; sourceHostId?: string; sourceKind?: "cloud" }) {
	const source = useSessionLinkSource(sourceHostId, sourceKind);
	const target = parseSessionLink(href);
	const session = target
		? source.workspaces.find((workspace) => workspace.id === target.projectId)?.sessions.find((candidate) => candidate.id === target.sessionId)
		: undefined;
	const name = label === href ? session?.title.trim() || label : label;
	return <ComposerChipFace kind="session" value={href} label={name} text={label} provider={session?.provider} />;
}

/** A skill's or feature's name over what it does, as the `/` menu describes it. */
function SkillPreviewCard({ name, description }: { name: string; description: string }) {
	return (
		<HoverCardContent collisionPadding={8} sideOffset={6} className="max-h-48 w-auto max-w-72 overflow-y-auto p-3">
			<div className="space-y-1" role="status" aria-label={`${name}. ${description}`}>
				<p className="truncate text-sm font-semibold text-foreground">{name}</p>
				<p className="line-clamp-4 break-words text-xs leading-4 text-muted-foreground">{description}</p>
			</div>
		</HoverCardContent>
	);
}

/** The card a chip shows on hover, or undefined when it has none. */
function useChipPreview(kind: ComposerChipKind, value: string, label: string, href?: string): (() => ReactElement | null) | undefined {
	const { t } = useTranslation();
	const sources = useContext(ComposerChipSourcesContext);
	if (kind === "session") {
		if (!href) return undefined;
		const open = sources.openSession;
		return () => (
			<SessionLinkPreviewCard
				href={href}
				sourceHostId={sources.sessionHostId}
				sourceKind={sources.sessionSourceKind}
				onOpen={open && (() => open(href))}
			/>
		);
	}
	if (kind === "skill") {
		const feature = featureChipId(value);
		const description = feature
			? featureDescription(feature, t)
			: sources.skills?.find((skill) => skill.name === value)?.description?.trim();
		if (!description) return undefined;
		return () => <SkillPreviewCard name={label} description={description} />;
	}
	const source = sources.markdownFileSource;
	if (!source || value.endsWith("/") || !isMarkdownFilePath(value)) return undefined;
	return () => <MarkdownFrontmatterPreview path={value} source={source} />;
}

/**
 * Wraps a chip in its hover card: a session's status card, a skill's or
 * feature's description, or a markdown file's frontmatter. A chip with nothing
 * to show is returned as it is.
 */
export function ComposerChipPreview({ kind, value, label, href, children }: {
	kind: ComposerChipKind;
	value: string;
	label: string;
	/** A session chip's link. */
	href?: string;
	children: ReactElement;
}) {
	const preview = useChipPreview(kind, value, label, href);
	const [open, setOpen] = useState(false);
	if (!preview) return children;
	return (
		<HoverCard onOpenChange={setOpen}>
			<HoverCardTrigger asChild>{children}</HoverCardTrigger>
			{open ? preview() : null}
		</HoverCard>
	);
}
