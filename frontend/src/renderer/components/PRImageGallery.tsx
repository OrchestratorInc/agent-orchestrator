import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Image } from "@/components/app-icons";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";

export type DescriptionImage = { alt: string; src: string };

/**
 * The description's images, one at a time over the app via the shared
 * `MediaViewer`: full size, stepped through with the arrows, the arrow keys
 * or the background minimap.
 */
export function PRImageGallery({ images, index, onIndexChange }: {
	images: DescriptionImage[];
	/** The image shown, or null when the gallery is closed. */
	index: number | null;
	onIndexChange: (index: number | null) => void;
}) {
	const { t } = useTranslation();
	const items = useMemo<MediaViewerItem[]>(() => images.map((image, i) => ({
		kind: "image",
		key: `${image.src}-${i}`,
		src: image.src,
		name: image.alt.trim() || t("pr.description.image"),
		openOriginalUrl: image.src,
		referrerPolicy: "no-referrer",
		errorFallback: (
			<>
				<Image aria-hidden="true" className="size-icon-md text-passive" />
				<p className="m-0 max-w-sm text-center text-xs text-muted-foreground">{t("pr.description.imageFailed")}</p>
			</>
		),
	})), [images, t]);

	return (
		<MediaViewer
			ariaDescription={t("pr.description.imageFromDescription")}
			index={index}
			items={items}
			onIndexChange={onIndexChange}
			testId="pr-image-gallery"
		/>
	);
}
