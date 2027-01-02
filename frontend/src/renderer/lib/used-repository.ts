const MAX_NAME_TRIES = 50;
const MAX_NAME_LENGTH = 64;

function errorCode(error: unknown) {
	return (error as { code?: unknown } | null)?.code;
}

/**
 * Makes a private Cloud orchestrator on repositories another project already
 * has: the organization shares one project per repository, and a person's own
 * orchestrators are outside that rule. A taken name gets a number. One that
 * cannot have its repositories is removed again.
 */
export async function createOrchestratorOnUsedRepository<P extends { id: string }>({ name, repositoryIds, create, addRepository, remove }: {
	name: string;
	repositoryIds: readonly string[];
	create(name: string): Promise<P>;
	addRepository(projectId: string, repositoryId: string): Promise<P>;
	remove(projectId: string): Promise<unknown>;
}): Promise<P> {
	let project: P | undefined;
	for (let number = 1; !project; number++) {
		const suffix = number === 1 ? "" : ` ${number}`;
		try {
			project = await create(name.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix);
		} catch (error) {
			if (errorCode(error) !== "orchestrator_name_taken" || number >= MAX_NAME_TRIES) throw error;
		}
	}
	const { id } = project;
	try {
		for (const repositoryId of repositoryIds) {
			try {
				project = await addRepository(id, repositoryId);
			} catch (error) {
				if (errorCode(error) !== "repository_already_added") throw error;
			}
		}
		return project;
	} catch (error) {
		await remove(id).catch(() => undefined);
		throw error;
	}
}
