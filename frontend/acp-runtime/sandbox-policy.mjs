const REGISTRIES = ["registry.npmjs.org", "proxy.golang.org", "sum.golang.org"];
const GO_ARCHIVES = "storage.googleapis.com";

export const DOWNLOAD_HOSTS = [...REGISTRIES, GO_ARCHIVES];

export function allowsDownload(method, url) {
	if (!["GET", "HEAD"].includes(method)) return false;
	const { hostname, pathname } = new URL(url);
	return REGISTRIES.includes(hostname) || (method === "GET" && hostname === GO_ARCHIVES && pathname.startsWith("/proxy-golang-org-prod/"));
}

export function githubRepo(origin) {
	return /^(?:(?:https?|ssh|git):\/\/(?:[^/@]*@)?github\.com(?::\d+)?\/|(?:[^/@:]*@)?github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin ?? "")?.[1].toLowerCase();
}
