/**
 * A file of a sibling repository is addressed as `../<repository>/<path>`,
 * where it really sits relative to the main checkout, so open file tabs of
 * different repositories never collide.
 */
export function joinWorkspaceRepositoryPath(repository: string | undefined, path: string): string {
	return repository ? `../${repository}/${path}` : path;
}

/** Splits a `../<repository>/<path>` file path; any other path is the main repository's. */
export function splitWorkspaceRepositoryPath(path: string): { repository?: string; path: string } {
	const match = /^\.\.\/([^/]+)\/(.+)$/.exec(path);
	return match ? { repository: match[1], path: match[2] } : { path };
}
