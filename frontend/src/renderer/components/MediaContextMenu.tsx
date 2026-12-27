import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download } from "@/components/app-icons";
import { ARTIFACT_SAVE_ERRORS } from "../../shared/artifact-save-errors";
import { ipcErrorMessage } from "../lib/ipc-error-message";
import { useUiStore } from "../stores/ui-store";
import { copyArtifactImage, copyChatImage, isLinkRefused, saveArtifactMedia, saveChatImage } from "./chat/chat-image-actions";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "./ui/context-menu";

const SAVE_ERROR_KEYS = {
	[ARTIFACT_SAVE_ERRORS.interrupted]: "artifacts.media.saveInterrupted",
	[ARTIFACT_SAVE_ERRORS.changed]: "artifacts.media.saveChanged",
	[ARTIFACT_SAVE_ERRORS.busy]: "artifacts.media.saveBusy",
	[ARTIFACT_SAVE_ERRORS.noSpace]: "artifacts.media.saveNoSpace",
} as const;

export function CopySaveMenu({ children, disabled, kind, onCopy, onSave }: {
	children: ReactElement;
	disabled?: boolean;
	kind: "image" | "video" | "text";
	onCopy?: () => void;
	onSave?: () => void;
}) {
	const { t } = useTranslation();
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild disabled={disabled}>{children}</ContextMenuTrigger>
			<ContextMenuContent className="min-w-40">
				{onCopy ? (
					<ContextMenuItem onSelect={onCopy}>
						<Copy aria-hidden="true" />
						{kind === "image" ? t("chat.image.copy") : t("chat.bubbleMenu.copy")}
					</ContextMenuItem>
				) : null}
				{onSave ? (
					<ContextMenuItem onSelect={onSave}>
						<Download aria-hidden="true" />
						{kind === "image" ? t("chat.image.save") : kind === "video" ? t("artifacts.media.saveVideo") : t("chat.attachment.saveWhole")}
					</ContextMenuItem>
				) : null}
			</ContextMenuContent>
		</ContextMenu>
	);
}

export function ChatImageMenu({ url, label, children }: { url: string; label: string | { fileName: string }; children: ReactElement }) {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const failed = (title: string) => (error: unknown) =>
		showGlobalToast(title, error instanceof Error ? error.message : undefined, "error");
	return (
		<CopySaveMenu
			kind="image"
			onCopy={() => void copyChatImage(url).then(() => showGlobalToast(t("shell.copied")), failed(t("chat.image.copyFailed")))}
			onSave={() => void saveChatImage(url, label).catch(failed(t("chat.image.saveFailed")))}
		>
			{children}
		</CopySaveMenu>
	);
}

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
	const reason = (error: unknown) => {
		const message = ipcErrorMessage(error, "");
		if (message in SAVE_ERROR_KEYS) return t(SAVE_ERROR_KEYS[message as keyof typeof SAVE_ERROR_KEYS]);
		return /request failed \(\d+\)/.test(message) ? t("files.error.loadFile") : message || undefined;
	};
	const run = (action: (url: string) => Promise<unknown>, failedTitle: string) => {
		void action(src).catch((error: unknown) => {
			const renewed = onStale && isLinkRefused(error) ? onStale() !== false : false;
			showGlobalToast(failedTitle, renewed ? t("artifacts.media.tryAgain") : reason(error), "error");
		});
	};
	return (
		<CopySaveMenu
			disabled={disabled}
			kind={kind}
			onCopy={kind === "image" ? () => run((url) => copyArtifactImage(url, cors), t("chat.image.copyFailed")) : undefined}
			onSave={canSave ? () => run((url) => saveArtifactMedia(url, label, cors, kind), t(kind === "image" ? "chat.image.saveFailed" : "artifacts.media.saveVideoFailed")) : undefined}
		>
			{children}
		</CopySaveMenu>
	);
}
