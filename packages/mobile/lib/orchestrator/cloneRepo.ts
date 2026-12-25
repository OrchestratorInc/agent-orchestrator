import { AoError } from "../../../shared/telemetry/ao-error";
import type { ServerConfig } from "../config";
import { checkCloneDestination, keepClone, prepareClone } from "../localProject/api";
import { DEFAULT_CLONE_PARENT, repositoryNameFromUrl } from "../localProject/newLocalProject";

/** Clones a repository onto a machine, or takes the clone already there, and answers its folder. */
export async function cloneOntoMachine(config: ServerConfig, remoteUrl: string, destinationParent = DEFAULT_CLONE_PARENT): Promise<string> {
	const input = { remoteUrl, destinationParent };
	const there = await checkCloneDestination(config, input);
	if (there?.exists) {
		if (there.canUseExisting) return there.path;
		throw new AoError("CLONE_DESTINATION_TAKEN", `This machine already has another folder called ${repositoryNameFromUrl(remoteUrl)}.`);
	}
	const clone = await prepareClone(config, input);
	// The clone is good either way: one not released is only still marked as Orchestrator's.
	if (there) await keepClone(config, { path: clone.path, preparationId: clone.preparationId }).catch(() => {});
	return clone.path;
}
