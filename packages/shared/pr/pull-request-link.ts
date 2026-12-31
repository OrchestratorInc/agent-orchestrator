/**
 * Links to GitHub pull requests, issues and commits, and the short labels a chat
 * draws them with. Desktop's rules (PullRequestLink.tsx, LinkSiteChip.tsx), written
 * without `new URL()`: React Native's cannot change a URL's parts.
 */

const GITHUB_PATH = /^https:\/\/github\.com(\/[^\s?#]*)/i;

function githubPath(href: string): string | undefined {
	return GITHUB_PATH.exec(href)?.[1];
}

/** The pull request a link points into, a page under it (`/files`) included. */
export function parsePullRequestLink(href: string): { url: string; repo: string; number: number } | undefined {
	const match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)(?=\/|$)/.exec(githubPath(href) ?? "");
	const number = Number(match?.[2]);
	if (!match || !Number.isSafeInteger(number) || number < 1) return undefined;
	return { url: `https://github.com/${match[1]}/pull/${number}`, repo: match[1], number };
}

/** What a pull request link's chip says when its text only names the PR; undefined for the writer's own words. */
export function pullRequestChipLabel(href: string, text: string): { repo?: string; number: number } | undefined {
	const link = parsePullRequestLink(href);
	if (!link) return undefined;
	const label = text.trim();
	if (label.replace(/\/$/, "") === href.replace(/\/$/, "")) return { number: link.number };
	const ref = /^(?:PR\s*)?#(\d+)$/i.exec(label);
	if (ref) return Number(ref[1]) === link.number ? { number: link.number } : { repo: link.repo, number: link.number };
	const repoRef = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(label);
	if (!repoRef) return undefined;
	const same = repoRef[1].toLowerCase() === link.repo.toLowerCase() && Number(repoRef[2]) === link.number;
	return { repo: same ? repoRef[1] : link.repo, number: link.number };
}

/** An issue's `repo#12` or a commit's short id. */
export function githubLinkLabel(href: string): string | undefined {
	const path = githubPath(href) ?? "";
	const issue = /^\/[\w.-]+\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(path);
	if (issue) return `${issue[1]}#${issue[2]}`;
	return /^\/[\w.-]+\/[\w.-]+\/commit\/([\da-f]{7})[\da-f]{0,33}\/?$/i.exec(path)?.[1];
}

/** Whether a link opens a pull request, an issue or a commit. */
export function isGitHubItemLink(href: string): boolean {
	return Boolean(parsePullRequestLink(href) ?? githubLinkLabel(href));
}
