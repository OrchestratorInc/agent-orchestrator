import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { checkRepo, type RepoCheck } from "../hooks/useRepoSetup";
import { apiErrorCode, apiErrorDetails, apiErrorMessage } from "./api-client";
import { clientForSessionHost } from "./host-clients";

export type RepoAddFailure = { repo: string; error: unknown };

const MAX_NAME_ATTEMPTS = 50;
/** The daemon's limit on a repo's name. */
const MAX_REPO_NAME_LENGTH = 64;

/** `name-2` and so on, shortened to stay within a name limit. */
export function suffixedName(name: string, n: number, limit: number): string {
	const suffix = `-${n}`;
	return `${name.slice(0, limit - suffix.length)}${suffix}`;
}

function repoLabel(repo: string) {
	return repo.replace(/^https:\/\/github\.com\//i, "").replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/** One line per repo that could not be added, by folder or repository since names can repeat, and why. */
export function repoFailuresText(failures: readonly RepoAddFailure[], fallback?: string): string {
	return failures.map(({ repo, error }) => `${repoLabel(repo)}: ${apiErrorMessage(error, fallback)}`).join("\n");
}

/** Reports every repo that failed once the others were tried; the only one tried keeps its own error. */
export function throwRepoFailures(failures: readonly RepoAddFailure[], tried: number, fallback?: string): void {
	const [first] = failures;
	if (!first) return;
	if (tried === 1) throw first.error;
	throw new AoError(apiErrorCode(first.error) ?? "PROJECT_REPOS_NOT_ADDED", repoFailuresText(failures, fallback));
}

/** Checks folders together, in order: one that fails is reported and leaves the others' answers. */
export async function checkRepos(paths: readonly string[], hostId?: string): Promise<{ checks: { path: string; check: RepoCheck }[]; failures: RepoAddFailure[] }> {
	const settled = await Promise.allSettled(paths.map((path) => checkRepo(path, hostId)));
	return {
		checks: settled.flatMap((result, index) => (result.status === "fulfilled" ? [{ path: paths[index]!, check: result.value }] : [])),
		failures: settled.flatMap((result, index) => (result.status === "rejected" ? [{ repo: paths[index]!, error: result.reason as unknown }] : [])),
	};
}

/**
 * Adds a folder to a project. One named like another of its repos joins as name-2. One the daemon finds already in it
 * is left as it is: `added` is false, and `name` is what it is there under.
 */
export async function addProjectFolder(projectId: string, path: string, hostId?: string): Promise<{ added: boolean; name?: string }> {
	const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
	for (let attempt = 1; ; attempt += 1) {
		const name = attempt === 1 ? base : suffixedName(base, attempt, MAX_REPO_NAME_LENGTH);
		const { error } = await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/repos", {
			params: { path: { id: projectId } },
			body: attempt === 1 ? { path } : { path, name },
		});
		const code = error ? apiErrorCode(error) : undefined;
		if (!error) return { added: true, name };
		if (code === "PROJECT_REPO_ALREADY_ADDED") {
			const matched = apiErrorDetails(error)?.name;
			return { added: false, ...(typeof matched === "string" ? { name: matched } : {}) };
		}
		if (code !== "PROJECT_REPO_NAME_TAKEN" || attempt >= MAX_NAME_ATTEMPTS) throw error;
	}
}

/** The repos inside a folder the daemon refused for holding them (REPO_FOLDER_NESTED_REPOS), by path on that machine. */
export function nestedReposOf(error: unknown): string[] | undefined {
	if (apiErrorCode(error) !== "REPO_FOLDER_NESTED_REPOS") return undefined;
	const repos = apiErrorDetails(error)?.repos;
	return Array.isArray(repos) && repos.length > 0 && repos.every((repo) => typeof repo === "string") ? repos : undefined;
}
