import { ChevronLeft, ChevronRight, Package } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import type { ArtifactRow } from "../../lib/artifacts";
import { OptionMenuItem } from "../ui/option-menu";

/*
 * The composer's light half of the artifact picker: its + menu row and the
 * types it shares. The list and Browse all (ComposerArtifactPicker) load only
 * when the + menu opens, so a chat that never picks an artifact never loads
 * them, nor the artifact data they read.
 */

/** Reads one picked artifact's bytes as a File; made by the picker, which holds the Cloud client. */
export type ArtifactFileReader = (row: ArtifactRow) => Promise<File>;

/** Picked artifacts, with the reader that turns each into the file the composer attaches. */
export type AddArtifacts = (rows: ArtifactRow[], read: ArtifactFileReader) => void;

/**
 * The composer's + menu row for artifacts. Choosing it keeps the menu open and
 * turns it into the artifact list (ArtifactMenuPanel), in place: the menu is
 * as wide as the composer, so a side submenu would have no room.
 */
export function ArtifactMenuEntry({ disabled, onOpen }: { disabled?: boolean; onOpen: () => void }) {
	const { t } = useTranslation();
	return (
		<OptionMenuItem
			disabled={disabled}
			className="gap-2"
			data-telemetry-id="composer.artifacts"
			onSelect={(event) => {
				event.preventDefault();
				onOpen();
			}}
		>
			<Package aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
			<span className="shrink-0 text-foreground">{t("artifactPicker.title")}</span>
			<span className="min-w-0 flex-1 truncate text-muted-foreground">{t("artifactPicker.description")}</span>
			<ChevronRight aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground" />
		</OptionMenuItem>
	);
}

/**
 * What the + menu shows while the artifact list loads (the first time only):
 * the list's own Back row and a loading row, never an empty menu.
 */
export function ArtifactMenuLoading({ onBack }: { onBack: () => void }) {
	const { t } = useTranslation();
	return (
		<>
			<OptionMenuItem
				className="gap-2"
				onSelect={(event) => {
					event.preventDefault();
					onBack();
				}}
			>
				<ChevronLeft aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="text-foreground">{t("artifactPicker.title")}</span>
			</OptionMenuItem>
			<OptionMenuItem disabled>{t("common.loading")}</OptionMenuItem>
		</>
	);
}
