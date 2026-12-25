import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image } from "@/components/app-icons";
import { cn } from "../lib/utils";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";
import { Pressable } from "./ui/pressable";

/** Only web images open in place; anything else stays a plain label. */
export function isWebImageUrl(src: string | undefined): src is string {
	if (!src) return false;
	try {
		const url = new URL(src);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

/** The address a web image names, reading a `//host` form as https; undefined for anything else. */
function webImageAddress(src: string | undefined): string | undefined {
	const address = src?.trim().replace(/^[/\\]{2}/, "https://");
	return isWebImageUrl(address) ? address : undefined;
}

/** The hast node react-markdown hands a link renderer, as far as this check reads it. */
type LinkNode = { children?: Array<{ type: string; tagName?: string; value?: string }> } | undefined;

/**
 * Whether a link only wraps images ([![shot](src)](href)). Such a link renders
 * as just its image: the image is a button, which cannot sit inside a link,
 * and one click should not both open the image and follow the link.
 */
export function linksOnlyImages(node: LinkNode): boolean {
	const children = node?.children ?? [];
	const elements = children.filter((child) => child.type === "element");
	return elements.length > 0
		&& elements.every((child) => child.tagName === "img")
		&& children.every((child) => child.type === "element" || (child.type === "text" && !child.value?.trim()));
}

/**
 * A web image as a small placeholder in the text. It loads nothing until it is
 * opened; then the picture shows centred over the app via the shared
 * `MediaViewer`, with a link to the original. In a PR body that link is for
 * images the provider only serves to a signed-in browser (attachments on a
 * private repository). `inert` is for a placeholder inside a link.
 */
export function PRDescriptionImage({ alt, src, pullRequest = true, inert = false }: { alt?: string; src?: string; pullRequest?: boolean; inert?: boolean }) {
	const { t } = useTranslation();
	const address = webImageAddress(src);
	const [opened, setOpened] = useState<string>();
	const name = alt?.trim() || t("pr.description.image");
	const items = useMemo<MediaViewerItem[]>(() => (address ? [{
		kind: "image",
		src: address,
		name,
		openOriginalUrl: address,
		crossOrigin: undefined,
		referrerPolicy: "no-referrer",
		errorFallback: (
			<>
				<Image aria-hidden="true" className="size-icon-md text-passive" />
				<p className="m-0 max-w-sm text-center text-xs text-muted-foreground">{t(pullRequest ? "pr.description.imageFailed" : "files.imagePreviewFailed")}</p>
			</>
		),
	}] : []), [address, name, pullRequest, t]);

	if (inert || !address) {
		return (
			<span className="inline-flex max-w-full items-center gap-1 align-middle text-passive">
				<Image aria-hidden="true" className="size-icon-xs shrink-0" />
				<span className="truncate">{name}</span>
			</span>
		);
	}
	return (
		<>
			<Pressable
				aria-label={t("pr.description.openImage", { name })}
				className={cn(
					"text-center",
					"inline-flex max-w-full items-center gap-1 rounded-sm border border-border/60 bg-muted/40 px-1.5 py-px align-middle text-xs text-muted-foreground",
					"transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
				)}
				data-testid="pr-description-image"
				onClick={() => setOpened(address)}
				title={address}
				type="button"
			>
				<Image aria-hidden="true" className="size-icon-xs shrink-0" />
				<span className="truncate">{name}</span>
			</Pressable>
			{opened === address ? (
				<MediaViewer
					ariaDescription={pullRequest ? t("pr.description.imageFromDescription") : undefined}
					index={0}
					items={items}
					onOpenChange={(open) => setOpened(open ? address : undefined)}
				/>
			) : null}
		</>
	);
}
