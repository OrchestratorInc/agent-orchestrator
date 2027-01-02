const PULL_REQUEST_PAGE = /^\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?=\/|$)/;

type PullRequestLink = { url: string; repo: string; number: number; /** The link is the pull request itself, not a page in it, and holds no query. */ plain: boolean };

/**
 * The github.com pull request a link names: itself, a page under it (`/files`, `/commits/...`), or either with a query
 * or fragment. The one place that decides what a pull request link is. `url` is its plain address, safe to read
 * without a click, since an agent's link can carry data in a query string.
 */
export function readPullRequestLink(href: string): PullRequestLink | undefined {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return undefined;
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.port || url.username || url.password) return undefined;
	if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return undefined;
	const match = PULL_REQUEST_PAGE.exec(url.pathname);
	const number = Number(match?.[1]);
	if (!match || !Number.isSafeInteger(number) || number <= 0) return undefined;
	const [, owner, name] = match[0].split("/");
	return {
		url: `https://github.com/${owner}/${name}/pull/${number}`,
		repo: `${owner}/${name}`,
		number,
		plain: url.protocol === "https:" && url.hostname === "github.com" && !url.search && /^\/?$/.test(url.pathname.slice(match[0].length)),
	};
}

const PULL_REQUEST_MENTION = /(?<![\w/#&.@-])(?:([\w.-]+\/[\w.-]+))?#([1-9]\d{0,8})(?![\w-])/g;

type MentionNode = { type: string; value?: string; children?: MentionNode[]; data?: unknown };

/** remark plugin that marks `#12` and `owner/repo#12` in prose. Whether one is a pull request is decided where it is drawn. */
export function remarkPullRequestMentions() {
	return (tree: MentionNode) => markMentions(tree);
}

function markMentions(node: MentionNode): void {
	if (!node.children || node.type === "link" || node.type === "linkReference") return;
	for (let index = 0; index < node.children.length; index += 1) {
		const child = node.children[index]!;
		if (child.type !== "text" || !child.value?.includes("#")) {
			markMentions(child);
			continue;
		}
		const { value } = child;
		const parts: MentionNode[] = [];
		let cursor = 0;
		for (const match of value.matchAll(PULL_REQUEST_MENTION)) {
			if (match.index > cursor) parts.push({ type: "text", value: value.slice(cursor, match.index) });
			parts.push({ type: "pullRequestMention", data: { hName: "pr-mention", hProperties: { repo: match[1], number: match[2] } }, children: [{ type: "text", value: match[0] }] });
			cursor = match.index + match[0].length;
		}
		if (parts.length === 0) continue;
		if (cursor < value.length) parts.push({ type: "text", value: value.slice(cursor) });
		node.children.splice(index, 1, ...parts);
		index += parts.length - 1;
	}
}

/**
 * Whether a link is a plain GitHub pull request URL. Preloading contacts the target without a hover, so it must not
 * reach arbitrary URLs an agent wrote: those can carry data in a query string, or act on a GET.
 */
export const isPullRequestLink = (href: string): boolean => readPullRequestLink(href)?.plain === true;
