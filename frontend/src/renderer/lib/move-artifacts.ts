import type { MoveArtifactsProgress } from "../../shared/cloud-move-artifacts";
import { apiErrorException } from "./api-error-exception";
import { aoBridge } from "./bridge";
import type { clientForSessionHost } from "./host-clients";
import type { MoveDeps, MoveHereDeps } from "./move-session";

interface Target {
	baseUrl: string;
	orgId: string;
	account: string;
	onProgress?: (progress: Omit<MoveArtifactsProgress, "requestId">) => void;
	/** Ends the copy. */
	signal?: AbortSignal;
}

async function copy<T>({ onProgress, signal }: Pick<Target, "onProgress" | "signal">, run: (requestId: string) => Promise<T>): Promise<T> {
	signal?.throwIfAborted();
	const requestId = crypto.randomUUID();
	const cancel = () => aoBridge.cloudMove.cancelArtifacts(requestId);
	signal?.addEventListener("abort", cancel, { once: true });
	const off = aoBridge.cloudMove.onArtifactsProgress(({ requestId: id, doneBytes, totalBytes }) => {
		if (id === requestId) onProgress?.({ doneBytes, totalBytes });
	});
	try {
		return await run(requestId);
	} finally {
		off();
		signal?.removeEventListener("abort", cancel);
	}
}

/** Copies a session's artifact files from this computer to Orchestrator Cloud (MoveDeps.uploadArtifacts). */
export function artifactUploader({ daemon, sessionId, onProgress, signal, ...target }: Target & { daemon: ReturnType<typeof clientForSessionHost>; sessionId: string }): NonNullable<MoveDeps["uploadArtifacts"]> {
	return async (importId) => {
		const { data, error } = await daemon.GET("/api/v1/sessions/{sessionId}/move/artifacts", { params: { path: { sessionId } } });
		if (!data) throw apiErrorException(error, "Could not list the session's artifact files");
		return copy({ onProgress, signal }, (requestId) => aoBridge.cloudMove.uploadArtifacts({ ...target, requestId, sessionId, importId, files: data.files }));
	};
}

/** Copies a Cloud session's artifact files to this computer, for the import under moveId (MoveHereDeps.downloadArtifacts). */
export function artifactDownloader({ sessionId, moveId, onProgress, signal, ...target }: Target & { sessionId: string; moveId: string }): NonNullable<MoveHereDeps["downloadArtifacts"]> {
	return (files) => copy({ onProgress, signal }, (requestId) => aoBridge.cloudMove.downloadArtifacts({ ...target, requestId, sessionId, moveId, files }));
}
