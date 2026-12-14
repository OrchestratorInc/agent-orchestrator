/**
 * The voice models already downloaded. transformers.js keeps each file it
 * fetches in Cache Storage under this name, keyed by its Hugging Face URL;
 * Chromium stores that cache in the Electron profile under `~/.ao/electron`.
 */
const CACHE_NAME = "transformers-cache";

/** Whether a cached URL is one of `repo`'s files, e.g. `https://huggingface.co/<repo>/resolve/main/onnx/…`. */
export function isRepoFile(url: string, repo: string): boolean {
	try {
		const path = decodeURIComponent(new URL(url).pathname);
		return path.startsWith(`/${repo}/resolve/`);
	} catch {
		return false;
	}
}

/** True when a model's weights are cached, so loading it needs no download. */
export function hasModelWeights(urls: readonly string[], repo: string): boolean {
	return urls.some((url) => isRepoFile(url, repo) && url.endsWith(".onnx"));
}

async function cachedUrls(): Promise<string[]> {
	if (typeof caches === "undefined") return [];
	const cache = await caches.open(CACHE_NAME);
	return (await cache.keys()).map((request) => request.url);
}

/** The repos among `repos` whose weights are downloaded. */
export async function downloadedRepos(repos: readonly string[]): Promise<Set<string>> {
	const urls = await cachedUrls();
	return new Set(repos.filter((repo) => hasModelWeights(urls, repo)));
}

/** Deletes every cached file of a model; it downloads again the next time it is used. */
export async function deleteModel(repo: string): Promise<void> {
	if (typeof caches === "undefined") return;
	const cache = await caches.open(CACHE_NAME);
	for (const request of await cache.keys()) {
		if (isRepoFile(request.url, repo)) await cache.delete(request);
	}
}
