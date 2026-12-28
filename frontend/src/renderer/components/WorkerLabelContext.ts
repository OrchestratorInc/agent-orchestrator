import { createContext, useContext } from "react";
import { isWorkerTarget, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";

export const WorkerLabelContext = createContext<boolean | readonly WorkspaceSummary[]>(false);

export function useWorkerLabels(session?: WorkspaceSession) {
	const labels = useContext(WorkerLabelContext);
	return typeof labels === "boolean" ? labels : isWorkerTarget(session, labels);
}
