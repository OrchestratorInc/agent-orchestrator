import { ImageIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { cn } from "../lib/utils";
import { AppLink } from "./AppLink";
import { EmptyState } from "./EmptyState";
import { isWebImageUrl, linksOnlyImages, PRDescriptionImage } from "./PRDescriptionImage";
import { PRImageGallery } from "./PRImageGallery";
import { descriptionMarkdown, descriptionMedia } from "../lib/pr-description";
import { prDetailsStatus, prDetailsStatusMessage } from "../lib/pr-display";
import { Pressable } from "./ui/pressable";

// Reading type for the whole body, shared by the tab and the drawer.
const readingBaseClass = cn(
	"min-w-0 select-text break-words text-sm leading-relaxed",
	"[&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-2",
	"[&_code]:font-mono [&_code]:text-[0.9em] [&_code]:text-foreground",
	"[&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2.5 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5",
	"[&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/40 [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0",
	"[&_strong]:text-foreground [&_table]:my-3 [&_table]:w-full [&_table]:border-collapse",
	"[&_td]:border [&_td]:border-border [&_td]:p-2 [&_td]:align-top [&_th]:border [&_th]:border-border [&_th]:p-2 [&_th]:text-left [&_th]:font-medium [&_th]:text-foreground",
	"[&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
);

// The tab's full width carries a heading scale and a chip on each code word.
const readingClass = cn(
	readingBaseClass,
	"text-foreground [&_code]:rounded [&_code]:bg-muted/60 [&_code]:px-1 [&_code]:py-0.5",
	"[&_h1]:mt-6 [&_h1]:mb-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h1]:text-foreground",
	"[&_h2]:mt-6 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-foreground",
	"[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:font-semibold [&_h3]:text-foreground",
);

// A narrow column reads calmer with fewer weights: headings at body size and
// bright against a dimmer text, and code words in mono without a chip. The
// chips' fills stacked up line after line at this width. Code blocks keep their box.
const narrowReadingClass = cn(
	readingBaseClass,
	"text-foreground",
	"[&_:is(h1,h2,h3,h4)]:mt-5 [&_:is(h1,h2,h3,h4)]:mb-1 [&_:is(h1,h2,h3,h4)]:text-sm [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(h1,h2,h3,h4)]:text-foreground",
);

/**
 * An image in the body at its own size, opening the gallery. One that can't
 * load shrinks to its name; the gallery says why and links to the original.
 */
function InlineImage({ alt, onOpen, src }: { alt?: string; onOpen: () => void; src: string }) {
	const { t } = useTranslation();
	const [failed, setFailed] = useState(false);
	const name = alt?.trim() || t("pr.description.image");
	return (
		<Pressable aria-label={t("pr.description.openImage", { name })} className={cn("text-center", "my-1 max-w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60", failed ? "inline-flex items-center gap-1 border border-border bg-muted/40 px-1.5 py-0.5 align-middle text-xs text-muted-foreground hover:text-foreground" : "inline-block")} onClick={onOpen} type="button">
			{failed ? <><ImageIcon aria-hidden="true" className="size-icon-xs shrink-0" />{name}</> : <img alt={alt ?? ""} className="max-w-full rounded-md border border-border" onError={() => setFailed(true)} src={src} />}
		</Pressable>
	);
}

// GitHub writes a pasted video as its bare asset URL and plays it in place.
const githubAssetUrl = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+$/i;

/** A bare GitHub asset link as a player; an asset that is not a video stays a link. */
function InlineVideo({ href }: { href: string }) {
	const [failed, setFailed] = useState(false);
	if (failed) return <AppLink href={href} rel="noopener noreferrer" target="_blank">{href}</AppLink>;
	return <video className="my-1 block max-h-[32rem] max-w-full rounded-md border border-border" controls onError={() => setFailed(true)} preload="metadata" src={href} />;
}

/**
 * A PR's whole description, in its tab: the body at a readable width, images
 * full size (each opens the gallery). Says why when there is no body to show.
 */
export function PRDescriptionBody({ detailsFailed, detailsUnsupported, narrow = false, pr }: {
	/** The one read of a PR's missing details failed (see usePRDetailsLoad). */
	detailsFailed?: boolean;
	/** No details are read for this PR (an AO Cloud control plane without pull-request-actions). */
	detailsUnsupported?: boolean;
	/** Set in a narrow column, such as the drawer beside the inspector. */
	narrow?: boolean;
	pr: SessionPRSummary;
}) {
	const { t } = useTranslation();
	const [imageIndex, setImageIndex] = useState<number | null>(null);
	const markdown = descriptionMarkdown(pr);
	const { images } = useMemo(() => descriptionMedia(markdown), [markdown]);
	const components = useMemo<Components>(() => ({
		a: ({ node, href, children }) => {
			if (linksOnlyImages(node)) return <>{children}</>;
			if (href && githubAssetUrl.test(href) && children === href) return <InlineVideo href={href} />;
			return <AppLink href={href} rel="noopener noreferrer" target="_blank">{children}</AppLink>;
		},
		img: ({ alt, src }) => {
			const url = typeof src === "string" ? src : undefined;
			const index = images.findIndex((image) => image.src === url);
			// A non-web source, or one the gallery doesn't hold, stays a label.
			if (!isWebImageUrl(url) || index < 0) return <PRDescriptionImage alt={alt} src={url} />;
			return <InlineImage alt={alt} onOpen={() => setImageIndex(index)} src={url} />;
		},
	}), [images]);

	let empty: string | undefined;
	let none = false;
	const detailsStatus = prDetailsStatus(pr, { failed: detailsFailed, unsupported: detailsUnsupported });
	if (detailsStatus) {
		// Only GitHub details are read; elsewhere they never arrive.
		empty = t(prDetailsStatusMessage[detailsStatus]);
	} else if (!markdown) {
		empty = t("pr.description.none");
		none = true;
	}

	return (
		<div className={none ? "flex flex-1 flex-col" : undefined} data-testid="pr-description">
			{none ? <EmptyState className="flex-1 justify-center py-6" scene="prDescription" size="panel" title={empty} /> : empty ? <p className="m-0 text-sm text-passive">{empty}</p> : (
				<div className={narrow ? narrowReadingClass : readingClass}>
					{/* Provider content: react-markdown never renders raw HTML. */}
					<ReactMarkdown components={components} remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
				</div>
			)}
			{pr.descriptionTruncated ? <p className="mt-4 text-xs text-passive">{t("pr.description.truncated")}</p> : null}
			<PRImageGallery images={images} index={imageIndex} onIndexChange={setImageIndex} />
		</div>
	);
}
