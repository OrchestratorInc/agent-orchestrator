import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download } from "@/components/app-icons";
import { useUiStore } from "../stores/ui-store";
import { copyChatImage, saveArtifactVideo, saveChatImage } from "./chat/chat-image-actions";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./ui/context-menu";

/** Right-click on an artifact's image (copy, save) or video (save). */
export function MediaContextMenu({ canSave = true, children, disabled = false, kind, label, src }: {
	/** False hides Save, such as for a video someone shared with a link. */
	canSave?: boolean;
	children: ReactElement;
	/** True while the menu could not show, such as over a fullscreen video. */
	disabled?: boolean;
	kind: "image" | "video";
	label: string;
	src: string;
}) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	if (kind === "video" && !canSave) return children;
	const fail = (title: string) => (error: unknown) => showGlobalToast(title, error instanceof Error ? error.message : undefined, "error");
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild disabled={disabled}>{children}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				{kind === "image" ? (
					<>
						<ContextMenuItem onSelect={() => void copyChatImage(src).catch(fail(t("chat.image.copyFailed")))}>
							<Copy aria-hidden="true" />
							{t("chat.image.copy")}
						</ContextMenuItem>
						{canSave ? (
							<ContextMenuItem onSelect={() => void saveChatImage(src, label).catch(fail(t("chat.image.saveFailed")))}>
								<Download aria-hidden="true" />
								{t("chat.image.save")}
							</ContextMenuItem>
						) : null}
					</>
				) : (
					<ContextMenuItem onSelect={() => void saveArtifactVideo(src, label).catch(fail(t("artifacts.media.saveVideoFailed")))}>
						<Download aria-hidden="true" />
						{t("artifacts.media.saveVideo")}
					</ContextMenuItem>
				)}
			</ContextMenuContent>
		</ContextMenu>
	);
}
