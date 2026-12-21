import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download } from "@/components/app-icons";
import { useUiStore } from "../stores/ui-store";
import { copyArtifactImage, isLinkRefused, saveArtifactMedia } from "./chat/chat-image-actions";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./ui/context-menu";

/** Right-click on an artifact's image (copy, save) or video (save). */
export function MediaContextMenu({ canSave = true, children, cors, disabled = false, kind, label, onStale, src }: {
	/** False hides Save, such as for a video someone shared with a link. */
	canSave?: boolean;
	children: ReactElement;
	/** Whether the element loaded src with CORS, so the renderer can read it. */
	cors: boolean;
	/** True while the menu could not show, such as over a fullscreen video. */
	disabled?: boolean;
	kind: "image" | "video";
	label: string;
	/** A link that can expire: an action the host refused asks for a fresh one, so trying again can work; false when it declined. */
	onStale?: () => boolean | void;
	src: string;
}) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	if (kind === "video" && !canSave) return children;
	const run = (action: (url: string) => Promise<unknown>, failedTitle: string) => {
		void action(src).catch((error: unknown) => {
			const renewed = onStale && isLinkRefused(error) ? onStale() !== false : false;
			showGlobalToast(failedTitle, renewed ? t("artifacts.media.tryAgain") : error instanceof Error ? error.message : undefined, "error");
		});
	};
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild disabled={disabled}>{children}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				{kind === "image" ? (
					<>
						<ContextMenuItem onSelect={() => run((url) => copyArtifactImage(url, cors), t("chat.image.copyFailed"))}>
							<Copy aria-hidden="true" />
							{t("chat.image.copy")}
						</ContextMenuItem>
						{canSave ? (
							<ContextMenuItem onSelect={() => run((url) => saveArtifactMedia(url, label, cors, "image"), t("chat.image.saveFailed"))}>
								<Download aria-hidden="true" />
								{t("chat.image.save")}
							</ContextMenuItem>
						) : null}
					</>
				) : (
					<ContextMenuItem onSelect={() => run((url) => saveArtifactMedia(url, label, cors, "video"), t("artifacts.media.saveVideoFailed"))}>
						<Download aria-hidden="true" />
						{t("artifacts.media.saveVideo")}
					</ContextMenuItem>
				)}
			</ContextMenuContent>
		</ContextMenu>
	);
}
