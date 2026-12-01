/**
 * The repository owner's avatar for a project's icon, as the desktop sidebar
 * draws it (frontend/src/renderer/lib/repository-avatar.ts): GitHub, GitLab
 * and Bitbucket owners only. Any other host (self-hosted, an SSH alias, a
 * local path) gets none: asking a third party about it would leak internal
 * host and organization names.
 */

/** What the daemon learned from GitHub about a github.com remote: its current owner/name and the owner's id-based avatar. */
export type CanonicalGitHubRepo = { repo?: string; ownerAvatarUrl?: string };

export function repositoryOwnerAvatar(repo: string, canonical?: CanonicalGitHubRepo): string | null {
	const value = repo.trim();
	if (!value) return null;
	const scp = value.match(/^[^/@:\s]+@([^/:\s]+):(.+)$/);
	let host: string;
	let pathname: string;
	if (scp?.[1] && scp[2]) {
		host = scp[1].toLowerCase();
		pathname = scp[2];
	} else {
		const url = value.includes("://") ? value : `https://${value}`;
		const match = url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)(?::\d+)?(\/[^?#]*)?/i);
		if (!match?.[1]) return null;
		host = match[1].toLowerCase();
		pathname = match[2] ?? "";
	}
	const canonicalOwner = host === "github.com" ? canonical?.repo?.match(/^([^/\s]+)\/[^/\s]+$/)?.[1] : undefined;
	const owner = canonicalOwner ?? pathname.replace(/^\/+|\/+$/g, "").split("/")[0]?.replace(/\.git$/, "");
	if (!owner) return null;
	const encoded = encodeURIComponent(owner);
	if (host === "github.com") {
		// The login-based URL can answer a renamed owner with GitHub's placeholder, so the id-based one wins.
		const idUrl = canonicalOwner && canonical?.ownerAvatarUrl?.startsWith("https://avatars.githubusercontent.com/") ? canonical.ownerAvatarUrl : null;
		return idUrl ?? `https://avatars.githubusercontent.com/${encoded}?s=64`;
	}
	if (host === "gitlab.com") return `https://gitlab.com/-/avatar?username=${encoded}`;
	if (host === "bitbucket.org") return `https://bitbucket.org/account/${encoded}/avatar/64/`;
	return null;
}

/** The first letter or digit of a name, for the tile shown without an avatar. */
export function projectLetter(name: string): string {
	return name.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?";
}

// The desktop's tile hues (Tailwind's 400s), at its 20% strength.
const TILE_HUES = ["#f87171", "#fb923c", "#fbbf24", "#a3e635", "#34d399", "#2dd4bf", "#38bdf8", "#60a5fa", "#818cf8", "#a78bfa", "#e879f9", "#f472b6"] as const;

/** A project's tile colour, picked by a hash of `seed` so it keeps its colour across launches. */
export function projectTileColor(seed: string): string {
	let hash = 0;
	for (let index = 0; index < seed.length; index++) hash = (hash * 31 + seed.charCodeAt(index)) | 0;
	return `${TILE_HUES[Math.abs(hash) % TILE_HUES.length]}33`;
}
