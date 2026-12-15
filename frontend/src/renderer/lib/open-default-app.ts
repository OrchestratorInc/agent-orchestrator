import type { LocalFileRoot, OpenDefaultAppResult } from "../../shared/local-file";
import { appI18n } from "../i18n";
import { editorHandoffErrorMessage } from "../hooks/useEditorHandoff";
import { aoBridge } from "./bridge";
import { useUiStore } from "../stores/ui-store";
import { fileManagerName } from "../components/ArtifactActionsMenu";

export async function openLocalFileInDefaultApp(input: {
	sessionId: string;
	path: string;
	root?: LocalFileRoot;
}): Promise<OpenDefaultAppResult | undefined> {
	const showGlobalToast = useUiStore.getState().showGlobalToast;
	try {
		const result = await aoBridge.localFile.openInDefaultApp(input);
		if (result.outcome === "revealed") {
			showGlobalToast(
				appI18n.t("files.defaultApp.executableRevealed", { name: fileManagerName() }),
				input.path,
				{ tone: "info" },
			);
		}
		return result;
	} catch (error) {
		showGlobalToast(
			appI18n.t("files.defaultApp.openFailed"),
			editorHandoffErrorMessage(error) ?? (error instanceof Error ? error.message : undefined),
			"error",
		);
		return undefined;
	}
}
