// A project's repository owner picture, the one desktop's sidebar draws (see
// frontend/src/renderer/lib/repository-avatar.ts): the same rules, with the
// size the phone draws at.

/**
 * What the daemon learned from GitHub about a github.com remote: the current
 * owner/name, which differs after a rename or transfer, and the owner's
 * id-based avatar URL.
 */
export type CanonicalGitHubRepo = { repo?: string; ownerAvatarUrl?: string };

const AVATARS_HOST = "https://avatars.githubusercontent.com/";

/** A remote's host and path: https, ssh:// and scp-style (`git@host:path`). */
function parseRemote(repo: string): { host: string; pathname: string } | null {
	const value = repo.trim();
	if (!value) return null;
	const scp = value.match(/^[^/@:\s]+@([^/:\s]+):(.+)$/);
	if (scp?.[1] && scp[2]) return { host: scp[1].toLowerCase(), pathname: scp[2] };
	const url = value.match(/^(?:[a-z][a-z\d+.-]*:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?(\/[^?#\s]*)?/i);
	if (!url?.[1]) return null;
	return { host: url[1].toLowerCase(), pathname: url[2] ?? "" };
}

/**
 * The owner and picture URL for a repository, or null when it has none. A
 * github.com remote takes GitHub's current owner and its id-based picture when
 * the daemon has them, as a login-based URL can answer a renamed login or a
 * live org with GitHub's placeholder. The picture comes straight from GitHub's
 * avatars host: github.com/<owner>.png is an uncached redirect to it. Any other
 * host (self-hosted, an SSH alias, a local path) gets no picture, so internal
 * host and org names never go to a third-party lookup.
 */
export function repositoryOwnerAvatar(repo: string, size: number, canonical?: CanonicalGitHubRepo): { owner: string; url: string } | null {
	const remote = parseRemote(repo);
	if (!remote) return null;
	const { host, pathname } = remote;
	const canonicalOwner = host === "github.com" ? canonical?.repo?.match(/^([^/\s]+)\/[^/\s]+$/)?.[1] : undefined;
	const owner = canonicalOwner ?? pathname.replace(/^\/+|\/+$/g, "").split("/")[0]?.replace(/\.git$/, "");
	if (!owner) return null;
	const px = Math.round(size);
	const encodedOwner = encodeURIComponent(owner);
	if (host === "github.com") {
		const idUrl = canonicalOwner ? githubAvatarUrl(canonical?.ownerAvatarUrl, px) : null;
		return { owner, url: idUrl ?? `${AVATARS_HOST}${encodedOwner}?s=${px}` };
	}
	if (host === "gitlab.com") return { owner, url: `https://gitlab.com/-/avatar?username=${encodedOwner}` };
	if (host === "bitbucket.org") return { owner, url: `https://bitbucket.org/account/${encodedOwner}/avatar/${px}/` };
	return null;
}

/** The daemon's id-based picture at `size` px, if it is one of GitHub's avatars. */
function githubAvatarUrl(raw: string | undefined, size: number): string | null {
	if (!raw?.startsWith(AVATARS_HOST)) return null;
	const [base, query = ""] = raw.split("?", 2);
	const params = query.split("&").filter((param) => param && !/^s=/.test(param));
	return `${base}?${[...params, `s=${size}`].join("&")}`;
}
