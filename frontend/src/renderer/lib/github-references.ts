import type { Element, ElementContent, Root } from "hast";

const LITERAL = new Set(["a", "code", "pre"]);
const DIRECTED = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol"]);

// owner/repo#1, #1 and GH-1; a commit hash, which needs a digit and a letter to not be a number or a word; @name.
const REFERENCE = /(?<![\w&/#.-])(?:([\w-]+\/[\w.-]+)?#(\d{1,7})|GH-(\d{1,7}))(?!\w)|(?<![\w/.#@-])(?=[a-f]*\d)(?=\d*[a-f])([\da-f]{7,40})(?![\w-]|[./]\w)|(?<![\w/`.@-])@([a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38})(?![\w/-]|\.\w)/gi;

/** The GitHub repository a PR's address is in, or undefined for another provider. */
function repositoryOf(prUrl: string | undefined) {
	const match = /^(https:\/\/[^/]+)\/([^/]+\/[^/]+)\/pull\/\d+/.exec(prUrl ?? "");
	return match ? { host: match[1]!, name: match[2]! } : undefined;
}

/** What GitHub writes for a bare link to a PR, issue or commit: `#12`, `owner/repo#12`, `1a2b3c4`. */
function shortName(url: string, { host, name }: { host: string; name: string }): string | undefined {
	if (!url.startsWith(`${host}/`)) return undefined;
	const [, repo, number, comment, commit] = /^([^/]+\/[^/]+)\/(?:(?:pull|issues)\/(\d+)(#(?:issuecomment|discussion_r|pullrequestreview)-?\d+)?|commit\/([\da-f]{40}))$/.exec(url.slice(host.length + 1)) ?? [];
	if (!repo) return undefined;
	const prefix = repo.toLowerCase() === name.toLowerCase() ? "" : repo;
	return number ? `${prefix}#${number}${comment ? " (comment)" : ""}` : `${prefix}${prefix && "@"}${commit!.slice(0, 7)}`;
}

/**
 * Links what GitHub links in its text, and lets each block take its direction
 * from its own words. Runs after sanitizing, and writes links to the PR's host only.
 */
export function rehypeGitHubText(prUrl?: string) {
	const repository = repositoryOf(prUrl);
	const link = (path: string, value: string): Element => ({ type: "element", tagName: "a", properties: { href: `${repository!.host}/${path}` }, children: [{ type: "text", value }] });
	const linked = (text: string): ElementContent[] => {
		const out: ElementContent[] = [];
		let at = 0;
		for (const match of text.matchAll(REFERENCE)) {
			const [raw, repo = repository!.name, number, gh, commit, person] = match;
			out.push({ type: "text", value: text.slice(at, match.index) }, person
				? link(person, raw)
				: commit
					? link(`${repo}/commit/${commit}`, commit.length === 40 ? commit.slice(0, 7) : commit)
					: link(`${repo}/issues/${number ?? gh}`, raw));
			at = match.index + raw.length;
		}
		return at ? [...out, { type: "text", value: text.slice(at) }] : [{ type: "text", value: text }];
	};
	const visit = (children: ElementContent[]): ElementContent[] => children.flatMap((child) => {
		if (child.type === "text") return repository ? linked(child.value) : [child];
		if (child.type !== "element") return [child];
		if (DIRECTED.has(child.tagName)) child.properties.dir ??= "auto";
		if (!LITERAL.has(child.tagName)) child.children = visit(child.children);
		const [only, ...rest] = child.children;
		if (child.tagName === "a" && repository && !rest.length && only?.type === "text" && only.value === child.properties.href) {
			only.value = shortName(only.value, repository) ?? only.value;
		}
		return [child];
	});
	return (tree: Root) => {
		tree.children = visit(tree.children as ElementContent[]);
	};
}
