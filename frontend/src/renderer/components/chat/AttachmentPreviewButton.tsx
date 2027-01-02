import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MAX_CLOUD_CP_BINARY_BYTES } from "../../../shared/cloud-binary";
import { artifactMimeType } from "../../lib/artifact-attachment";
import { fetchCloudAttachment } from "../../lib/cloud-attachments";
import { cloudAttachmentIdOf } from "../../lib/cloud-side-chats";
import { useSentAttachmentPreview } from "../../lib/sent-attachment-previews";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { Pressable } from "../ui/pressable";
import { AttachmentReader } from "./AttachmentFilePreview";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { ATTACHMENT_TILE_CLASS, attachmentPreviewKind, attachmentURL, IMAGE_ATTACHMENT_PATH, STAGED_ATTACHMENT_PATH } from "./messageAttachments";

export type CloudAttachmentSource = { baseUrl: string; orgId: string; sessionId: string };
export const CloudAttachmentSourceContext = createContext<CloudAttachmentSource | undefined>(undefined);

export function AttachmentPreviewButton({ path, name, mimeType, bytes, source, children, variant = "name" }: {
	path: string;
	name: string;
	mimeType?: string;
	bytes?: number;
	source?: { sessionId: string; apiBaseUrl: string | null };
	children?: ReactNode;
	variant?: "name" | "tile" | "overlay";
}) {
	const { t } = useTranslation();
	const cloud = useContext(CloudAttachmentSourceContext);
	const cloudId = cloudAttachmentIdOf(path);
	const id = cloudId === "." || cloudId === ".." ? undefined : cloudId;
	const contentType = artifactMimeType(name, mimeType);
	const image = contentType ? contentType.startsWith("image/") && contentType !== "image/svg+xml" : IMAGE_ATTACHMENT_PATH.test(name);
	const local = useSentAttachmentPreview(path, source?.sessionId);
	const url = local.url ?? (source && source.apiBaseUrl !== null && STAGED_ATTACHMENT_PATH.test(path)
		? attachmentURL(source.apiBaseUrl, source.sessionId, path) : undefined);
	const [open, setOpen] = useState(false);
	const [loadedFile, setLoadedFile] = useState<{ source: CloudAttachmentSource; path: string; url: string }>();

	useEffect(() => {
		if (!open || url || !cloud || !id) return;
		const controller = new AbortController();
		let loaded: string | undefined;
		void fetchCloudAttachment(cloud.baseUrl, cloud.orgId, cloud.sessionId, { id, contentType }, { signal: controller.signal })
			.then((blob) => {
				if (controller.signal.aborted) return;
				loaded = URL.createObjectURL(blob);
				setLoadedFile({ source: cloud, path, url: loaded });
			})
			.catch(() => {
				if (controller.signal.aborted) return;
				setOpen(false);
				useUiStore.getState().showGlobalToast(t("chat.attachment.readFailed"), undefined, "error");
			});
		return () => {
			controller.abort();
			if (loaded) URL.revokeObjectURL(loaded);
		};
	}, [cloud, id, path, contentType, open, url, t]);

	const text = attachmentPreviewKind(name) === "text" || attachmentPreviewKind(path) === "text" || contentType.startsWith("text/");
	if ((!image && !text) || (id && bytes !== undefined && bytes > MAX_CLOUD_CP_BINARY_BYTES)) return <span className="truncate">{children ?? name}</span>;
	const src = url ?? (loadedFile && loadedFile.path === path && loadedFile.source === cloud ? loadedFile.url : undefined);
	const close = () => {
		setOpen(false);
		setLoadedFile(undefined);
	};
	return (
		<>
			<Pressable
				className={cn(
					"focus-visible:ring-2 focus-visible:ring-ring",
					variant === "tile" && [ATTACHMENT_TILE_CLASS, "cursor-zoom-in"],
					variant === "overlay" && "absolute inset-0 rounded-lg focus-visible:ring-inset",
					variant === "name" && "max-w-full truncate hover:text-foreground focus-visible:ring-inset",
				)}
				aria-label={t(image ? "chat.image.open" : "chat.artifact.open", { name })}
				aria-busy={open && !src}
				disabled={!url && !(cloud && id)}
				onClick={() => setOpen(true)}
			>
				{variant === "overlay" ? null : children ?? name}
			</Pressable>
			{open && src ? image
				? <AttachmentLightbox open kind="image" src={src} name={name} saveName={name} onError={local.onError} onOpenChange={close} />
				: <AttachmentReader kind="text" src={src} name={name} onError={local.onError} onOpenChange={close} />
			: null}
		</>
	);
}
