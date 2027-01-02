import { canonicalPRUrl } from "./pr-display";
import { foldSearchText } from "./search-text";

/** The pull request a search names, with the other words typed beside it. */
export type PullRequestQuery = {
	number: string;
	/** Lowercase "owner/repo", or just "repo", from repo#42. */
	repository?: string;
	/** Canonical, from a pasted link. */
	url?: string;
	words: string[];
};

export type PullRequestIdentity = {
	number: number;
	/** Canonical where the host is known. */
	url: string;
	repository?: string;
};

const LINK_NUMBER = /\/(?:pull|merge_requests)\/(\d+)$/;

function parseToken(token: string): Omit<PullRequestQuery, "words"> | undefined {
	const bare = token.replace(/^[<(]+|[>),.;:]+$/g, "");
	const numbered = /^((?:[\w.-]+\/)*[\w.-]+)?[#!](\d+)$/.exec(bare);
	if (numbered) {
		return { number: numbered[2].replace(/^0+(?=\d)/, ""), ...(numbered[1] ? { repository: numbered[1].toLowerCase() } : {}) };
	}
	if (!/^(?:https?:\/\/)?[^/\s]+\.[^/\s]+\/\S/i.test(bare)) return undefined;
	const url = canonicalPRUrl(`https://${bare.replace(/^https?:\/\//i, "")}`);
	const number = url && LINK_NUMBER.exec(url)?.[1];
	return url && number ? { number, url } : undefined;
}

let lastParsed: { query: string; result: PullRequestQuery | undefined } | undefined;

/** Reads #42, 42, PR 42, repo#42 or a pull request link out of a search; undefined when it names none. */
export function parsePullRequestQuery(query: string): PullRequestQuery | undefined {
	// Every row of a list is scored against the same search.
	if (lastParsed?.query !== query) lastParsed = { query, result: parse(query) };
	return lastParsed.result;
}

function parse(query: string): PullRequestQuery | undefined {
	const tokens = query
		.normalize("NFKC")
		.trim()
		.replace(/^\d+$/, "#$&")
		.replace(/(?<!\S)(?:prs?|mrs?|pull requests?|merge requests?)\s*[#!]?(\d+)(?!\S)/gi, "#$1")
		.split(/\s+/);
	for (const [index, token] of tokens.entries()) {
		const named = parseToken(token);
		if (named) return { ...named, words: tokens.filter((_, at) => at !== index).map(foldSearchText) };
	}
	return undefined;
}

/** "named" is exactly that pull request; "partial" is a number still being typed. */
export function matchPullRequest(query: PullRequestQuery, pr: PullRequestIdentity): "named" | "partial" | undefined {
	if (query.url) return query.url === pr.url ? "named" : undefined;
	const repository = pr.repository?.toLowerCase();
	if (query.repository && repository !== query.repository && !repository?.endsWith(`/${query.repository}`)) return undefined;
	const number = String(pr.number);
	if (number === query.number) return "named";
	return number.startsWith(query.number) ? "partial" : undefined;
}

/** How surely text mentions the number as a pull request: 2 as #42 or a link, 1 as that number alone, 0 not at all. */
export function pullRequestMentionRank(query: PullRequestQuery, text: string): 0 | 1 | 2 {
	const { number } = query;
	if (new RegExp(`(?:[#!]|/(?:pull|issues|merge_requests)/|\\b(?:pr|mr|pull request|merge request)\\s*)${number}(?!\\d)`, "i").test(text)) return 2;
	return new RegExp(`(?<![\\d.,])${number}(?!\\d|[.,]\\d)`).test(text) ? 1 : 0;
}
