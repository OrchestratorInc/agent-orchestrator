import type { ComponentProps } from "react";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { CloudWorkspaceDiff } from "./CloudWorkspaceDiff";
import { SessionFileExplorer } from "./SessionFileExplorer";
import type { FileAnnotationModel } from "./WorkspaceDiffView";

export function SessionFiles({ annotation, session, visible, ...props }: Omit<ComponentProps<typeof SessionFileExplorer>, "checkedOutBranch" | "session" | "sessionId" | "workspacePending"> & {
	annotation?: FileAnnotationModel;
	session: WorkspaceSession;
	visible?: boolean;
}) {
	if (session.cloud) {
		const { isMaximized, onOpenFile, onSplitChange, onToggleMaximized, split } = props;
		return <CloudWorkspaceDiff annotation={annotation} isMaximized={isMaximized} onOpenFile={onOpenFile} onSplitChange={onSplitChange} onToggleMaximized={onToggleMaximized} session={session} split={split} visible={visible} />;
	}
	return <SessionFileExplorer {...props} checkedOutBranch={session.branch} session={session} sessionId={session.id} workspacePending={!sessionWorkspaceReady(session) && session.provisionState !== "failed"} />;
}
