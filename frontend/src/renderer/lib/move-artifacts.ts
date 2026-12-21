import type { MoveArtifactsProgress } from "../../shared/cloud-move-artifacts";
import { apiErrorException } from "./api-error-exception";
import { aoBridge } from "./bridge";
import type { clientForSessionHost } from "./host-clients";
import type { MoveLocalFileChoice } from "./move-local-files";
import type { MoveDeps, MoveHereDeps } from "./move-session";

interface Target {
	baseUrl: string;
	orgId: string;
	account: string;
	onProgress?: (progress: Omit<MoveArtifactsProgress, "requestId">) => void;
}

async function withProgress<T>(onProgress: Target["onProgress"], run: (requestId: string) => Promise<T>): Promise<T> {
	const requestId = crypto.randomUUID();
	const off = aoBridge.cloudMove.onArtifactsProgress(({ requestId: id, doneBytes, totalBytes }) => {
		if (id === requestId) onProgress?.({ doneBytes, totalBytes });
	});
	try {
		return await run(requestId);
	} finally {
		off();
	}
}

/**
 * Copies a session's artifact files from this computer to Orchestrator Cloud
 * (MoveDeps.uploadArtifacts), with the files from outside its worktree the
 * person chose, as registered artifacts under local-files/.
 */
export function artifactUploader({ daemon, sessionId, onProgress, localFiles = [], ...target }: Target & { daemon: ReturnType<typeof clientForSessionHost>; sessionId: string; localFiles?: readonly MoveLocalFileChoice[] }): NonNullable<MoveDeps["uploadArtifacts"]> {
	return async (importId) => {
		const { data, error } = await daemon.GET("/api/v1/sessions/{sessionId}/move/artifacts", { params: { path: { sessionId } } });
		if (!data) throw apiErrorException(error, "Could not list the session's artifact files");
		const local = localFiles.map((file) => ({ path: file.artifactPath, size: file.size, registered: true, localPath: file.path }));
		return withProgress(onProgress, (requestId) => aoBridge.cloudMove.uploadArtifacts({ ...target, requestId, sessionId, importId, files: [...data.files, ...local] }));
	};
}

/** Copies a Cloud session's artifact files to this computer, for the import under moveId (MoveHereDeps.downloadArtifacts). */
export function artifactDownloader({ sessionId, moveId, onProgress, ...target }: Target & { sessionId: string; moveId: string }): NonNullable<MoveHereDeps["downloadArtifacts"]> {
	return (files) => withProgress(onProgress, (requestId) => aoBridge.cloudMove.downloadArtifacts({ ...target, requestId, sessionId, moveId, files }));
}
