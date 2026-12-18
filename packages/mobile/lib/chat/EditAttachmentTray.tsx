import { authHeaders, httpBase } from "../config";
import { previewFilePath } from "../api";
import { useAppSelector } from "../store";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray";
import { attachmentName, isImageAttachment } from "./messageAttachments";

/** The staged files of the prompt being edited, in the composer's own tray, read from the daemon. */
export function EditAttachmentTray({ sessionId, paths, onRemove }: {
	sessionId: string;
	paths: readonly string[];
	/** Absent while the edit is being sent or its delivery is unresolved, when its files are settled. */
	onRemove?(path: string): void;
}) {
	const config = useAppSelector((state) => state.config);
	return <ComposerAttachmentTray
		items={paths.map((path) => ({
			key: path,
			name: attachmentName(path),
			...(config && isImageAttachment(path)
				? { previewUri: `${httpBase(config)}${previewFilePath(sessionId, path)}`, previewHeaders: authHeaders(config) }
				: {}),
		}))}
		onRemove={onRemove}
	/>;
}
