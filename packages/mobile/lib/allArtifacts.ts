import { deliverableArtifacts } from "../../shared/artifacts/deliverables";
import type { DashboardSession } from "./api";
import type { SessionArtifact } from "./artifacts";
import { sessionHostId } from "./hostedRows";

export type ArtifactEntry = { key: string; session: DashboardSession; artifact: SessionArtifact };

/** Every worker's deliverables in one list, newest first, as desktop's Artifacts page gathers them. */
export function allArtifacts(sessions: readonly DashboardSession[]): ArtifactEntry[] {
	return sessions
		.flatMap((session) => deliverableArtifacts(session.artifacts ?? []).map((artifact) => ({ key: `${sessionHostId(session) ?? ""}\n${session.id}\n${artifact.path}`, session, artifact })))
		.sort((a, b) => b.artifact.updatedAt.localeCompare(a.artifact.updatedAt));
}

