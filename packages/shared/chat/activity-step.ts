import type { StepActivity } from "./step-activity";
import { mcpToolName, selectedToolNames } from "./mcp-tool";
import { urlHost } from "./url-host";

/**
 * How a shell command or an agent's built-in tool reads in the chat: what it did,
 * in the words a person would use, instead of one "Ran command" for everything.
 *
 * This only names the step. Which rows group together is decided by
 * `commandCategory` in activity-command.ts, from the same segment a row is named
 * by (`commandIntent`), so a row and the header above it agree.
 */

/** The mark beside a step. The renderer maps each one to a Lucide icon. */
export type StepIcon =
	| "list"
	| "read"
	| "search"
	| "find"
	| "git"
	| "commit"
	| "pr"
	| "issue"
	| "release"
	| "web"
	| "folder-new"
	| "file-new"
	| "write"
	| "move"
	| "copy"
	| "delete"
	| "test"
	| "install"
	| "build"
	| "check"
	| "format"
	| "wait"
	| "container"
	| "database"
	| "cloud"
	| "tool"
	| "run";

export interface CommandStep {
	/** Past tense, for a finished row: "Read", "Searched for". */
	done: string;
	/** Present tense, for a running row and the live line: "Reading", "Searching for". */
	live: string;
	/** Optional domain chip shown before `target` (e.g. from a `site:docs.github.com` search). */
	site?: string;
	/** What the step acted on, shown after the verb: a file, a pattern, a PR number. */
	target?: string;
	/** The whole target for the tooltip when `target` is shortened or cleaned. */
	targetTitle?: string;
	/** Remaining count when a multi-item target or long alternation is trimmed (rendered as `+N`). */
	extraCount?: number;
	icon: StepIcon;
}

const GENERIC_STEP: CommandStep = { done: "Ran command", live: "Running command", icon: "run" };

/**
 * Parsed once per activity: the timeline re-renders about once a second during a
 * turn, and a run's rows, its header mark and its folding all ask for the same step.
 * A new revision of an activity is a new object, so a cached step never goes stale.
 */
const commandSteps = new WeakMap<StepActivity, CommandStep>();

export function activityCommandStep(activity: StepActivity): CommandStep {
	let step = commandSteps.get(activity);
	if (!step) {
		step = describeActivityCommandStep(activity);
		commandSteps.set(activity, step);
	}
	return step;
}

/**
 * The step a command activity shows. Codex reports a web search as a command with
 * no command line, only a summary, so that case is read from the summary.
 */
const CHAINED_OR_WRAPPED_SHELL = /(?:&&|\|\||\n)|^(?:\S*\/)?(?:ba|z|da|k|fi)?sh\s+-[A-Za-z]*c\s+/;
const WEB_SEARCH_SUMMARY = /^Searched the web(?:\s+for\s+([\s\S]+))?$/i;

function describeActivityCommandStep(activity: StepActivity): CommandStep {
	const command = ranCommand(activity.detail);
	if (command) {
		const step = namedCommandStep(command);
		// `for s in 1 2; do ao session get app-$s; done` names "app-$s", which no
		// step acted on. Claude Code sends its own description of the call; that
		// says what happened, so it names the row instead.
		// What expands is read from the command as written: unwrapping `bash -lc "…"` also
		// drops the outer quotes that expand `$s` before the script's own quotes apply.
		const written = activity.detail?.rawCommand?.trim() || activity.detail?.command?.trim() || command;
		if (!isUnexpanded(step.target, written)) return step;
		const input = activity.detail?.input;
		const description = isRecord(input) && typeof input.description === "string" ? input.description.trim() : "";
		return description ? { done: description, live: description, icon: step.icon } : withoutUnexpandedTarget(step, written);
	}

	const title = activity.summary.trim();
	const summary = title.replace(/^`+|`+$/g, "");
	const web = WEB_SEARCH_SUMMARY.exec(summary);
	if (web) return webSearchStep(activity.detail?.query?.trim() || web[1]);
	// Without a command line the summary is the provider's title for the call. Claude
	// Code titles a command with the command itself in backticks. Any other title may
	// be prose that starts like one ("make the build pass", "touch up README"), so it
	// is shown as written unless it clearly contains shell chaining or a shell wrapper.
	const backticked = title.length > 2 && title.startsWith("`") && title.endsWith("`");
	if (backticked && summary) return describeCommandStep(summary);
	if (title && CHAINED_OR_WRAPPED_SHELL.test(title)) {
		return describeCommandStep(unwrapShellCommand(title));
	}
	return title && !NAMELESS_TITLE.test(title) ? { done: title, live: title, icon: "run" } : GENERIC_STEP;
}

/**
 * The shell command recovered from `activity.summary` when a provider sent no
 * `detail.command` (a backticked command title, or a raw chained/wrapped shell line).
 * Expanded rows use this so the full `$` command stays reachable.
 */
export function summaryShellCommand(activity: StepActivity): string | undefined {
	if (activity.activityKind !== "command" || ranCommand(activity.detail)) return undefined;
	const title = activity.summary.trim();
	const stripped = title.replace(/^`+|`+$/g, "").trim();
	if (WEB_SEARCH_SUMMARY.test(stripped)) return undefined;
	if (title.length > 2 && title.startsWith("`") && title.endsWith("`")) {
		return stripped ? unwrapShellCommand(stripped) : undefined;
	}
	if (title && CHAINED_OR_WRAPPED_SHELL.test(title)) {
		return unwrapShellCommand(title);
	}
	return undefined;
}

/**
 * The command as it ran. A harness that wraps it (`/bin/zsh -lc '…'`) keeps the
 * original in `rawCommand`; its `command` drops the wrapper but keeps the quoting
 * inside, so `echo 'hi'` would read `echo '\''hi'\''`. The original, unwrapped here
 * with the shell's own quoting, is what ran and what copy should give.
 */
export function ranCommand(detail: { command?: string; rawCommand?: string } | undefined): string | undefined {
	const raw = detail?.rawCommand?.trim();
	if (raw) {
		const script = unwrapShellCommand(raw);
		if (script !== raw) return script;
	}
	const command = detail?.command?.trim();
	return command ? unwrapShellCommand(command) : undefined;
}

/**
 * The script a login-shell wrapper runs, `/bin/zsh -lc 'npm test'` as `npm test`, up to
 * two levels deep. A wrapper whose script is not its last, whole, quoted word is kept.
 */
export function unwrapShellCommand(command: string): string {
	let text = command.trim();
	for (let depth = 0; depth < 2; depth += 1) {
		const wrapped = /^(?:\S*\/)?(?:ba|z|da|k|fi)?sh\s+-[A-Za-z]*c\s+(['"])([\s\S]*)\1$/.exec(text);
		if (!wrapped) break;
		const [, quote, script] = wrapped as unknown as [string, string, string];
		if (quote === "'") {
			// A single-quoted script can only hold a quote as '\''.
			if (script.replace(/'\\''/g, "").includes("'")) break;
			text = script.replace(/'\\''/g, "'").trim();
		} else {
			if (/(?<!\\)"/.test(script)) break;
			text = script.replace(/\\(["\\$`])/g, "$1").trim();
		}
	}
	return text;
}

/** Programs that only steer or narrate a file step: they neither make one nor stop one. */
const FILE_STEP_NOISE = new Set(["cd", "pushd", "popd", "export", "set", "unset", "true", ":", "echo", "printf", "pwd", "wc", "sort", "uniq", "cut", "tr", "sleep"]);
const FILE_STEP_READERS = new Set(["cat", "bat", "batcat", "nl", "less", "more", "tac", "head", "tail"]);
const FILE_STEP_SEARCHERS = new Set(["grep", "egrep", "fgrep", "rgrep", "rg", "ag", "ack", "fd", "fdfind"]);
/** Flags whose next word is a value, not the file or folder a reader or lister names. */
const FILE_STEP_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
	head: new Set(["-n", "-c", "--lines", "--bytes"]),
	tail: new Set(["-n", "-c", "--lines", "--bytes"]),
	ls: new Set(["--ignore", "-I", "--hide"]),
	tree: new Set(["-L", "-I", "-P", "--ignore"]),
};
const FILE_STEP_LISTERS = new Set(["ls", "tree"]);

/**
 * Whether a shell command only reads, searches, lists or writes files: every stage of
 * every chained command, pipes included, is `cat`/`head`/`sed -n 'A,Bp'`, `grep`/`rg`/
 * `find -name`, `ls`/`tree`, or a `>` redirect, `tee` or `sed -i`, with `cd`, `echo`,
 * `wc` and the like around them. Anything else, or anything built at run time with
 * `$(…)`, `${…}` or backticks, is shown as the command.
 */
export function isFileStepCommand(command: string): boolean {
	const text = unwrapShellCommand(command);
	if (!text || text.length > 2000 || /\$\(|\$\{|`/.test(text)) return false;
	let fileStep = false;
	for (const line of logicalLines(text)) {
		const stages: Word[][] = [[]];
		for (const word of tokenize(line)) {
			if (word.operator) stages.push([]);
			else stages.at(-1)!.push(word);
		}
		for (const words of stages) {
			if (words.length === 0) continue;
			const segment = toSegment(words);
			if (!segment) continue;
			const { binary, args } = segment;
			if (FILE_STEP_NOISE.has(binary)) {
				if (segment.writeTarget) fileStep = true;
				continue;
			}
			// A read or list that names no file or folder (a bare `ls -la`) has nothing to
			// name the row by: it is filler, like `echo`, and on its own stays a command.
			if (FILE_STEP_READERS.has(binary) || FILE_STEP_LISTERS.has(binary)) {
				if (segment.writeTarget || positionals(args, FILE_STEP_VALUE_FLAGS[binary] ?? EMPTY).length > 0) fileStep = true;
				continue;
			}
			if (FILE_STEP_SEARCHERS.has(binary) || binary === "tee") {
				// `fd -x rm` runs a command on each match: that is the step, not the search.
				if ((binary === "fd" || binary === "fdfind") && args.some((arg) => /^(?:-x|-X|--exec|--exec-batch)(?:=|$)/.test(arg))) return false;
				fileStep = true;
				continue;
			}
			if (binary === "sed") {
				const script = positionals(args, SED_VALUE_FLAGS)[0];
				if (!sedInPlace(args) && !(args.includes("-n") && script !== undefined && /^\d+(?:,\d+)?p$/.test(script))) return false;
				fileStep = true;
				continue;
			}
			if (binary === "find") {
				const named = args.some((arg) => /^-i?(?:name|path)$/.test(arg));
				const acts = args.some((arg) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(arg));
				if (!named || acts) return false;
				fileStep = true;
				continue;
			}
			return false;
		}
	}
	return fileStep;
}

/** A provider's title that names no particular command, so it says nothing a row can use. */
const NAMELESS_TITLE = /^(?:(?:ran|run|running)(?: a)? command|terminal|bash|shell|sh|exec|execute|command)$/i;

/**
 * The step for one of an agent's built-in tools. Claude Code's Read, Grep,
 * WebSearch and the rest reach AO over ACP as tool calls with the provider's own
 * title, and a web search is titled with nothing but its query. Each is named
 * here like the command that does the same job.
 *
 * A call to an MCP server returns undefined and keeps its own row, and so does a
 * tool this does not know. For those, only the ACP category picks an icon.
 */
export function activityToolStep(activity: StepActivity): CommandStep | undefined {
	const detail = activity.detail;
	if (!detail || mcpToolName(activity).server) return undefined;
	const input = (key: string): string | undefined => {
		const value = isRecord(detail.input) ? detail.input[key] : undefined;
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	};
	switch (detail.providerToolName) {
		case "Read": {
			const file = input("file_path") ?? input("path");
			return readStep(file ? [file] : []);
		}
		case "Grep":
			return searchStep(input("pattern"));
		case "Glob":
			return findStep(input("pattern"));
		case "LS": {
			const folder = input("path");
			const step = listStep(folder);
			return step.target && folder ? { ...step, ...fileTarget(folder) } : step;
		}
		case "WebSearch":
		case "web_search":
			return webSearchStep(webSearchDetailQuery(detail, input));
		case "WebFetch":
			return urlStep(input("url") ?? webSearchPageURL(detail));
		case "ToolSearch":
			return toolSearchStep(input("query"));
		case "Write": {
			const file = input("file_path") ?? input("path");
			return file ? writeStep(file) : { done: "Wrote file", live: "Writing file", icon: "write" };
		}
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit": {
			const file = input("file_path") ?? input("notebook_path") ?? input("path");
			return file
				? { done: "Edited", live: "Editing", ...fileTarget(file), icon: "write" }
				: { done: "Edited file", live: "Editing file", icon: "write" };
		}
		case "Bash": {
			const command = input("command");
			return command ? describeCommandStep(unwrapShellCommand(command)) : GENERIC_STEP;
		}
	}
	const label = activity.summary.trim();
	// A call with a tool name this does not know keeps its own title.
	const untitled = detail.providerToolName ? undefined : untitledToolStep(label, detail.toolKind, detail.input, input, detail);
	if (untitled) return untitled;
	if (/^https?:\/\/\S+$/i.test(label)) return urlStep(label);
	const icon = detail.toolKind ? TOOL_KIND_ICONS[detail.toolKind] : undefined;
	return label && icon ? { done: label, live: label, icon } : undefined;
}

/**
 * A harness that sends no tool name titles a call with its raw argument.
 * Antigravity: a web search `"<query>" on Web` (quotes escaped), a read
 * `File <path>`, anything else `Run <tool_name>`; others a search as the grep it
 * ran. Shown as written those read as leaked syntax, so the step is named in
 * words from the call's kind and input instead.
 */
function untitledToolStep(
	title: string,
	toolKind: string | undefined,
	rawInput: unknown,
	input: (key: string) => string | undefined,
	detail?: StepActivity["detail"],
): CommandStep | undefined {
	const web = /^"([\s\S]*)" on Web$/i.exec(title);
	if (web) return webSearchStep(input("query") ?? web[1]!.replace(/\\(["\\])/g, "$1"));
	if (toolKind === "read") {
		const file = input("file_path") ?? input("path") ?? input("Path") ?? /^File (.+)$/.exec(title)?.[1]?.trim();
		if (file) return readStep([file]);
	}
	if (toolKind === "fetch") {
		const url =
			input("url") ??
			input("Url") ??
			webSearchPageURL(detail) ??
			(/^https?:\/\/\S+$/i.test(title) ? title : undefined);
		if (url) return urlStep(url);
		const query = webSearchDetailQuery(detail);
		if (query) return webSearchStep(query);
	}
	if (input("variant") === "WebSearch" || /^Web search:?$/i.test(title)) {
		return webSearchStep(webSearchDetailQuery(detail, input));
	}
	if (toolKind === "execute") {
		const summary = input("toolSummary");
		if (summary) return { done: summary, live: summary, icon: "run" };
		const command = input("command") ?? input("CommandLine");
		if (command) return describeCommandStep(unwrapShellCommand(command));
	}
	// Another ACP harness titles a file search ``Find `*.ts` `` or a grep command line.
	const pattern = input("pattern");
	if (toolKind === "search" && pattern) return /^Find\b/.test(title) ? findStep(pattern) : searchStep(pattern);
	const run = /^Run ([A-Za-z][\w-]*)$/.exec(title);
	if (!run) return undefined;
	if (isRecord(rawInput) && Array.isArray(rawInput.questions)) return { done: "Asked a question", live: "Asking a question", icon: "tool" };
	// Antigravity describes each call in `toolSummary` ("Check available agy models").
	const summary = input("toolSummary");
	if (summary) return { done: summary, live: summary, icon: "tool" };
	return { done: "Used", live: "Using", target: run[1]!.replace(/[_-]+/g, " ").trim(), icon: "tool" };
}

/**
 * A tool call that only looks at things: a read, a search, a fetch. A run made
 * only of these says "Explored", the way a run of `cat` and `rg` does.
 */
export function isExploratoryTool(activity: StepActivity): boolean {
	const detail = activity.detail;
	if (activity.activityKind !== "mcp_tool" || !detail || mcpToolName(activity).server) return false;
	return detail.toolKind === "read" || detail.toolKind === "search" || detail.toolKind === "fetch";
}

const TOOL_KIND_ICONS: Partial<Record<string, StepIcon>> = { read: "read", search: "search", fetch: "web" };

function webSearchDetailQuery(
	detail: StepActivity["detail"] | undefined,
	input?: (key: string) => string | undefined,
): string | undefined {
	return (
		input?.("query") ??
		(typeof detail?.query === "string" && detail.query.trim() ? detail.query.trim() : undefined) ??
		(detail?.outputTruncated ? undefined : webSearchActionFromOutput(detail?.output)?.query)
	);
}

const MAX_WEB_SEARCH_URLS = 20;
const MAX_WEB_SEARCH_QUERY_LENGTH = 1024;
const MAX_WEB_SEARCH_URL_LENGTH = 2048;
const MAX_WEB_SEARCH_OUTPUT_LENGTH = 64 * 1024;
const WEB_SEARCH_OUTPUT_CACHE_SIZE = 32;
const WEB_SEARCH_ACTION_TYPES = new Set([
	"search",
	"web_search",
	"websearch",
	"open_page",
	"openpage",
	"find_in_page",
	"findinpage",
]);
const WEB_SEARCH_QUERY_ACTION_TYPES = new Set(["search", "web_search", "websearch"]);
const WEB_SEARCH_PAGE_ACTION_TYPES = new Set(["open_page", "openpage", "find_in_page", "findinpage"]);
type WebSearchActionOutput = { type: string; query?: string; url?: string; urls: string[] };
const webSearchOutputCache = new Map<string, WebSearchActionOutput | null>();

export function webSearchActionFromOutput(output: unknown): WebSearchActionOutput | undefined {
	if (typeof output !== "string" || output.length > MAX_WEB_SEARCH_OUTPUT_LENGTH) return undefined;
	if (webSearchOutputCache.has(output)) {
		const cached = webSearchOutputCache.get(output) ?? undefined;
		webSearchOutputCache.delete(output);
		webSearchOutputCache.set(output, cached ?? null);
		return cached;
	}
	const remember = (action: WebSearchActionOutput | undefined) => {
		if (webSearchOutputCache.size >= WEB_SEARCH_OUTPUT_CACHE_SIZE) {
			const oldest = webSearchOutputCache.keys().next().value;
			if (oldest !== undefined) webSearchOutputCache.delete(oldest);
		}
		webSearchOutputCache.set(output, action ?? null);
		return action;
	};
	const trimmed = output.trimStart();
	if (!trimmed.startsWith("{")) return remember(undefined);
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return remember(undefined);
	}
	if (!isRecord(parsed) || !isRecord(parsed.action)) return remember(undefined);
	const action = parsed.action;
	const type = typeof action.type === "string" ? action.type.trim().toLowerCase() : "";
	if (!WEB_SEARCH_ACTION_TYPES.has(type)) return remember(undefined);
	const url =
		typeof action.url === "string" && action.url.trim().length <= MAX_WEB_SEARCH_URL_LENGTH
			? action.url.trim()
			: undefined;
	let query: string | undefined;
	if (WEB_SEARCH_QUERY_ACTION_TYPES.has(type)) {
		query = typeof action.query === "string" && action.query.trim() ? action.query.trim() : undefined;
		if (!query && Array.isArray(action.queries)) {
			for (const item of action.queries) {
				if (typeof item === "string" && item.trim()) {
					query = item.trim();
					break;
				}
			}
		}
	}
	if (query && query.length > MAX_WEB_SEARCH_QUERY_LENGTH) {
		query = `${Array.from(query).slice(0, MAX_WEB_SEARCH_QUERY_LENGTH - 3).join("")}...`;
	}
	const seen = new Set<string>();
	const urls: string[] = [];
	const addUrl = (raw: unknown) => {
		if (
			!WEB_SEARCH_QUERY_ACTION_TYPES.has(type) ||
			typeof raw !== "string" ||
			urls.length >= MAX_WEB_SEARCH_URLS
		) {
			return;
		}
		const url = raw.trim();
		if (url.length > MAX_WEB_SEARCH_URL_LENGTH) return;
		const scheme = /^(https?:\/\/)/i.exec(url)?.[1];
		if (!scheme) return;
		const dedupeKey = scheme.toLowerCase() + url.slice(scheme.length);
		if (seen.has(dedupeKey)) return;
		seen.add(dedupeKey);
		urls.push(url);
	};
	for (const key of ["sources", "results", "urls"] as const) {
		const list = action[key];
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (typeof item === "string") addUrl(item);
			else if (isRecord(item)) addUrl(item.url);
		}
	}
	addUrl(action.url);
	if (!query && !url && urls.length === 0) return remember(undefined);
	return remember({ type, query, url, urls });
}

function webSearchPageURL(detail: StepActivity["detail"] | undefined): string | undefined {
	if (detail?.outputTruncated) return undefined;
	const action = webSearchActionFromOutput(detail?.output);
	return action && WEB_SEARCH_PAGE_ACTION_TYPES.has(action.type) ? action.url : undefined;
}

/**
 * Parse a web search query into a clean domain chip (when `site:` is used) and
 * human-scannable query terms with raw search operators (`site:`, `OR`, `AND`,
 * `filetype:`, quotes, negative filters) stripped. The raw query stays in `targetTitle`.
 */
function parseWebSearchQuery(raw: string): { site?: string; query?: string } {
	const siteMatch = /(?:^|\s)site:([^\s"')]+)/i.exec(raw);
	let site: string | undefined;
	if (siteMatch?.[1]) {
		const normalized = siteMatch[1]
			.replace(/^https?:\/\//i, "")
			.replace(/^www\./i, "")
			.split("/")[0]
			?.replace(/[),;:'"]+$/, "");
		if (normalized) site = normalized;
	}

	let cleaned = raw
		.replace(/(?:^|\s)-?(?:site|inurl|allinurl|intitle|allintitle|filetype|ext|inanchor|cache|related):(?:"[^"]*"|\S+)/gi, " ")
		.replace(/(?:^|\s)-(?:"[^"]*"|[A-Za-z0-9._-]+)/g, " ")
		.replace(/\s+OR\s+/g, ", ")
		.replace(/\s+AND\s+/g, " ")
		.replace(/(?:^|\s)NOT\s+/g, " ")
		.replace(/"([^"]*)"/g, "$1")
		.replace(/(^|\s)\(([^()]+)\)(?=\s|$)/g, "$1$2")
		.replace(/\s*,\s*/g, ", ")
		.replace(/(?:,\s*){2,}/g, ", ")
		.replace(/\s+/g, " ")
		.replace(/^[,;\s]+|[,;\s]+$/g, "");

	// If stripping negative terms left nothing, fall back to keeping them without operators.
	if (!cleaned && !site) {
		cleaned = raw.replace(/"([^"]*)"/g, "$1").replace(/\s+/g, " ").trim();
	}
	return { site, query: cleaned || undefined };
}

function webSearchStep(query: string | undefined): CommandStep {
	const raw = query?.trim();
	if (!raw) return { done: "Searched the web", live: "Searching the web", icon: "web" };
	const parsed = parseWebSearchQuery(raw);
	if (parsed.site) {
		return {
			done: "Searched",
			live: "Searching",
			site: parsed.site,
			target: parsed.query,
			targetTitle: raw,
			icon: "web",
		};
	}
	const target = parsed.query ?? raw;
	return {
		done: "Searched the web for",
		live: "Searching the web for",
		target,
		...(target !== raw ? { targetTitle: raw } : {}),
		icon: "web",
	};
}

function toolSearchStep(query: string | undefined): CommandStep {
	const names = selectedToolNames(query);
	// AO's own tools read as what they are for, not as their internal names.
	if (names.length > 0 && names.every((name) => name.startsWith("mcp__ao__canvas_"))) {
		return { done: "Loaded the canvas tools", live: "Loading the canvas tools", icon: "tool" };
	}
	if (names.length > 0 && names.every((name) => name.startsWith("mcp__ao__"))) {
		return { done: "Loaded Orchestrator tools", live: "Loading Orchestrator tools", icon: "tool" };
	}
	if (names.length > 0) {
		const shown = names.map((name) => /^mcp__.+?__(.+)$/.exec(name)?.[1] ?? name);
		return { done: "Loaded tools", live: "Loading tools", target: shown.join(", "), icon: "tool" };
	}
	return { done: "Searched tools", live: "Searching tools", target: query || undefined, icon: "tool" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a step's past tense only says it was tried ("Ran tests", "Read a.ts"),
 * which stays true when it fails. "Deleted build" does not: beside "failed" it
 * claims something that did not happen.
 */
export function pastTenseHoldsOnFailure(step: Pick<CommandStep, "done">): boolean {
	return /^(?:Ran|Read|Viewed|Checked(?! out)|Listed|Searched|Found|Fetched|Waited|Type-checked|Called|Used|Asked|Queried|Inspected)\b/.test(step.done);
}

/** Name one shell command line. Anything unrecognized becomes "Ran <program>". */
export function describeCommandStep(command: string): CommandStep {
	return withoutUnexpandedTarget(namedCommandStep(command), command);
}

/**
 * `ao session get app-$s` in a loop checks app-13, app-14 and so on, never a
 * session called "app-$s", so the row does not name one. The command is named
 * again with every word the shell would expand left empty, which gives each
 * step its own label for no target: "Checked session", "Read file", "Previewed
 * the page".
 */
function withoutUnexpandedTarget(step: CommandStep, command: string): CommandStep {
	if (!isUnexpanded(step.target, command)) return step;
	// `bash -lc 'grep "$PATTERN" src'`: the variable is in the script, so that is what is named again.
	const inline = inlineScript(command);
	if (inline !== undefined && !expandsInShell(command)) return withoutUnexpandedTarget(step, inline);
	// `FOO=$BAR grep …` keeps `FOO=` so the assignment is still skipped, not read as the program.
	const blankWord = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.exec(word)?.[0].concat('""') ?? '""';
	const blank = namedCommandStep(command.replace(SHELL_TOKENS, (word) => (OPERATORS.has(word) || !expandsInShell(word) ? word : blankWord(word))));
	// The same step, now naming nothing the shell had yet to expand. Every git step
	// shares an icon, so the verb is compared: `git checkout -b ""` reads as a switch.
	const verb = (each: CommandStep) => each.done.split(" ")[0];
	if (verb(blank) === verb(step) && blank.icon === step.icon && !isUnexpanded(blank.target, command)) {
		// `cp "$a" "$b"` leaves " → " and `rm "$a" b.txt` ", b.txt": a target with an empty side names nothing whole.
		const whole = (text: string | undefined) => !text || text.split(/ → |, /).every((part) => part.trim() !== "");
		return blank.target && whole(blank.target) && whole(blank.targetTitle) ? blank : untargeted(blank);
	}
	return untargeted(step);
}

/** A step with its target dropped, worded so it does not end waiting for one. */
function untargeted(step: CommandStep): CommandStep {
	const { target: _target, targetTitle: _title, extraCount: _extra, ...rest } = step;
	const label = NO_TARGET_LABELS[rest.done];
	return label ? { ...rest, done: label[0], live: label[1] } : rest;
}

/** Labels that name a target ("Appended to", "Read") and their wording without one. */
const NO_TARGET_LABELS: Partial<Record<string, [done: string, live: string]>> = {
	"Appended to": ["Appended to file", "Appending to file"],
	Wrote: ["Wrote file", "Writing file"],
	Edited: ["Edited file", "Editing file"],
	Read: ["Read file", "Reading file"],
	Listed: ["Listed files", "Listing files"],
	"Searched for": ["Searched files", "Searching files"],
	"Searched the web for": ["Searched the web", "Searching the web"],
	"Looked for": ["Looked for a file", "Looking for a file"],
	"Checked for": ["Checked for a command", "Checking for a command"],
	"Changed permissions on": ["Changed permissions", "Changing permissions"],
	"Switched to": ["Switched branch", "Switching branch"],
	Previewed: ["Previewed the page", "Previewing the page"],
	Opened: ["Opened a page", "Opening a page"],
	Started: ["Started a session", "Starting a session"],
	Ran: ["Ran command", "Running command"],
};

/** Whether the shell expands something in this text: not inside single quotes, not escaped. */
function expandsInShell(text: string): boolean {
	const unquoted = text.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (quoted) => (quoted.startsWith("'") ? "" : quoted));
	return hasShellExpansion(unquoted.replace(/\\./g, ""));
}

/**
 * Whether a step's target is text the shell expands when the command runs. Inside
 * single quotes `$s` is literal, so `ao session get 'app-$s'` names its session.
 */
function isUnexpanded(target: string | undefined, command: string): boolean {
	if (!target || !hasShellExpansion(target)) return false;
	// The outer shell expands first: `bash -lc "ao session get 'app-$s'"` expands `$s`
	// before the inner quotes are read, while `\$s` and single-quoted text stay literal.
	if (expandsInShell(command)) return true;
	// `bash -c 'ao session get app-$s'` runs its quoted script as shell code, where `$s` expands.
	const inline = inlineScript(command);
	return inline !== undefined && isUnexpanded(target, inline);
}

/** The script of a `bash -c` / `-lc` / `-ic` command, when it is not the command itself. */
function inlineScript(command: string): string | undefined {
	const segment = mainSegment(command);
	const inline = segment && SHELLS.has(segment.binary) ? flagValue(segment.args, ["-c", "-lc", "-ic"]) : undefined;
	return inline !== command ? inline : undefined;
}

/** A word the shell would still expand: `$s`, `${name}`, `$(cmd)`, `$1`, `$$`, a backtick. */
function hasShellExpansion(value: string): boolean {
	return /\$[A-Za-z_{(0-9@*#?!$-]|`/.test(value);
}

function namedCommandStep(command: string): CommandStep {
	const lookup = conditionalFileLookup(command);
	if (lookup) return { done: "Looked for", live: "Looking for", target: lookup, icon: "search" };
	const waitLoop = sessionWaitLoop(command);
	if (waitLoop) return waitLoop;
	const segments = commandSegments(command);
	const segment = workSegment(segments);
	const step = segment && describeKnownCommand(command, segments, segment);
	if (step) return step;
	if (segment?.binary) return fallbackStep(segment.binary);
	return shellSetupStep(command) ?? GENERIC_STEP;
}

/**
 * Whether the command runs `ao spawn`: `ao` (by any path, quoted or not) in a
 * command's place with `spawn` as its subcommand, here or in a `bash -lc` script.
 * `grep "ao spawn" docs.md` only mentions it.
 */
export function runsAOSpawn(command: string): boolean {
	return commandSegments(command, true).some((segment) => isAOSpawn(segment, 0));
}

function isAOSpawn(segment: Segment, depth: number): boolean {
	if (segment.binary === "ao") return positionals(segment.args, AO_VALUE_FLAGS)[0] === "spawn";
	if (depth > 1 || !SHELLS.has(segment.binary)) return false;
	const inline = flagValue(segment.args, ["-c", "-lc", "-ic"]);
	return inline !== undefined && commandSegments(inline, true).some((inner) => isAOSpawn(inner, depth + 1));
}

/** The sessions the command ends with `ao session kill <id>`, here or in a `bash -lc` script. */
export function aoKilledSessions(command: string): string[] {
	return everyStage(command).flatMap((segment) => killedBy(segment, 0));
}

/**
 * The session a kill call's row names ("Terminated s-1"), when the call ran that kill.
 * A call whose row names another program (`Ran cleanup`) shows no kill.
 */
export function aoKillShownBy(activity: StepActivity): string | undefined {
	const step = activityCommandStep(activity);
	if (step.done !== "Terminated" || !step.target) return undefined;
	return aoKilledSessions(ranCommand(activity.detail) ?? activity.summary).includes(step.target) ? step.target : undefined;
}

const CLAIMED_PR = "Claimed PR";

/** `session` is the session the call claims for, when it names one outright rather than by a variable. */
export type ClaimedPullRequest = { number: string; repo?: string; session?: string };

/**
 * The pull request a claim call's row names ("Claimed PR #12"), when that claim is the only
 * one the call makes. With several, the call's outcome does not say how each one ended.
 */
export function aoClaimShownBy(activity: StepActivity): ClaimedPullRequest | undefined {
	const step = activityCommandStep(activity);
	if (step.done !== CLAIMED_PR || !step.target) return undefined;
	const claims = everyStage(ranCommand(activity.detail) ?? activity.summary).flatMap((segment) => claimedBy(segment, 0));
	return claims.length === 1 && `#${claims[0]!.number}` === step.target ? claims[0] : undefined;
}

/** The host and repository of a pull request URL, to tell `o/app#12` from `o/lib#12`. */
export function pullRequestRepo(url: string | undefined): string | undefined {
	return /^[a-z]+:\/\/([^?#\s]+?)(?:\/-)?\/(?:pull|merge_requests)\/\d+/i.exec(url ?? "")?.[1]?.toLowerCase();
}

function claimedBy(segment: Segment, depth: number): ClaimedPullRequest[] {
	if (segment.binary === "ao") {
		// `--help` only asks how the command works, and `--dry-run` only asks whether it may run.
		const dryRun = segment.args.find((arg) => arg === "--dry-run" || arg.startsWith("--dry-run="));
		if (segment.args.includes("--help") || segment.args.includes("-h") || (dryRun && dryRun !== "--dry-run=false")) return [];
		const values = positionals(segment.args, AO_VALUE_FLAGS);
		const number = values[0] === "session" && values[1] === "claim-pr" ? issueNumber(values.at(-1)) : undefined;
		const session = values.length > 3 && /^[\w.-]+$/.test(values[2]!) ? values[2] : undefined;
		return number ? [{ number, repo: pullRequestRepo(values.at(-1)), session }] : [];
	}
	if (depth > 1 || !SHELLS.has(segment.binary)) return [];
	const inline = flagValue(segment.args, ["-c", "-lc", "-ic"]);
	return inline === undefined ? [] : everyStage(inline).flatMap((inner) => claimedBy(inner, depth + 1));
}

function killedBy(segment: Segment, depth: number): string[] {
	if (segment.binary === "ao") {
		// `ao session kill s-1 --help` only asks how the command works.
		if (segment.args.includes("--help") || segment.args.includes("-h")) return [];
		const [area, action, id] = positionals(segment.args, AO_VALUE_FLAGS);
		return area === "session" && action === "kill" && id ? [id] : [];
	}
	if (depth > 1 || !SHELLS.has(segment.binary)) return [];
	const inline = flagValue(segment.args, ["-c", "-lc", "-ic"]);
	return inline === undefined ? [] : everyStage(inline).flatMap((inner) => killedBy(inner, depth + 1));
}

/**
 * Every program a command runs, each pipeline stage included: `printf '' | ao session
 * kill x` runs the kill, though a summary of the command names only its first stage.
 * A function's body runs where the function is called, not where it is defined.
 */
function everyStage(command: string): Segment[] {
	const words = logicalLines(command, true).flatMap((line): Word[] => [...tokenize(line), { text: ";", operator: true }]);
	return stagesOf(words, new Map(), 0);
}

/** The stages `words` run, with each call to a function in `functions` read as its body. */
function stagesOf(words: Word[], functions: Map<string, Word[]>, depth: number): Segment[] {
	const segments: Segment[] = [];
	let stage: Word[] = [];
	const endStage = () => {
		const segment = stage.length > 0 ? toSegment(stage) : undefined;
		// Only a bare name calls a function: `/bin/echo` runs the program, not `echo() {…}`.
		const body = segment && segment.binaryPath === segment.binary ? functions.get(segment.binary) : undefined;
		// A function that calls itself, or one nested deeper than this, is not followed.
		if (body) segments.push(...(depth < 3 ? stagesOf(body, functions, depth + 1) : []));
		else if (segment) segments.push(segment);
		stage = [];
	};
	for (let index = 0; index < words.length; index += 1) {
		const word = words[index]!;
		const body = stage.length === 0 && !word.operator ? functionBody(words, index) : undefined;
		if (body !== undefined) {
			const end = blockEnd(words, body);
			const name = word.text === "function" ? words[index + 1]?.text : word.text;
			if (name) functions.set(name, words.slice(body + 1, end));
			index = end;
		} else if (word.operator) endStage();
		else stage.push(word);
	}
	endStage();
	return segments;
}

/** `name() {` or `function name {` at `index`: where the function's body opens. */
function functionBody(words: Word[], index: number): number | undefined {
	const isOperator = (at: number, text: string) => words[at]?.operator === true && words[at]!.text === text;
	let at: number;
	if (words[index]!.text === "function" && !words[index]!.quoted) {
		at = index + 2;
		if (isOperator(at, "(") && isOperator(at + 1, ")")) at += 2;
	} else if (isOperator(index + 1, "(") && isOperator(index + 2, ")")) {
		at = index + 3;
	} else {
		return undefined;
	}
	while (isOperator(at, ";")) at += 1;
	const open = words[at];
	return open && !open.quoted && (open.text === "{" || open.text === "(") ? at : undefined;
}

/** Where the `{ … }` or `( … )` block opening at `start` closes, or the end if it never does. */
function blockEnd(words: Word[], start: number): number {
	const [open, close] = words[start]!.text === "{" ? ["{", "}"] : ["(", ")"];
	let depth = 0;
	for (let index = start; index < words.length; index += 1) {
		const word = words[index]!;
		if (word.quoted) continue;
		if (word.text === open) depth += 1;
		else if (word.text === close && --depth === 0) return index;
	}
	return words.length;
}

/**
 * A line with no program to name, only shell setup, names that instead: `cd src`,
 * `export CI=1`, `source .env`, `test -f a`.
 */
function shellSetupStep(command: string): CommandStep | undefined {
	for (const line of logicalLines(command)) {
		for (const words of splitSegments(tokenize(line))) {
			const segment = toSegment(words);
			const values = segment ? positionals(segment.args) : [];
			switch (segment?.binary) {
				case "cd":
				case "pushd":
					return { done: "Changed folder", live: "Changing folder", ...(values[0] ? fileTarget(values[0]) : {}), icon: "list" };
				case "popd":
					return { done: "Changed folder", live: "Changing folder", icon: "list" };
				case "export": {
					const names = values.map((value) => value.split("=")[0]!).filter(Boolean);
					return { done: "Set", live: "Setting", target: names.join(", ") || "variables", icon: "tool" };
				}
				case "set":
					return { done: "Set shell options", live: "Setting shell options", icon: "tool" };
				case "source":
				case ".":
					return { done: "Loaded", live: "Loading", ...(values[0] ? fileTarget(values[0]) : { target: "script" }), icon: "read" };
				case "test":
				case "[":
				case "[[":
					return { done: "Checked condition", live: "Checking condition", icon: "check" };
			}
		}
	}
	return undefined;
}

type Segment = { binary: string; binaryPath: string; args: string[]; writeTarget?: string; append?: boolean };

function describeKnownCommand(command: string, segments: Segment[], segment: Segment): CommandStep | undefined {
	// `sed -n 1,80p a.ts && sed -n 1,80p b.ts` reads two files, not one.
	if (segments.length > 1 && segments.every(isPlainRead)) {
		return readStep(segments.flatMap((each) => (each.binary === "sed" ? sedFiles(each.args) : readerFiles(each.binary, each.args))));
	}
	const step = describeSegment(segment, 0);
	if (step && segment.binary === "ao" && /^Checked the (?:browser console|page for errors)$/.test(step.done)) {
		const pattern = pipedSearchPattern(command);
		if (pattern) return { ...step, done: `${step.done} for`, live: `${step.live} for`, target: pattern };
	}
	return step;
}

/**
 * The pattern of a `| grep` or `| rg` stage fed straight by an `ao` call. Later
 * pipeline stages drop out of the parsed segments, so this reads the words again.
 */
function pipedSearchPattern(command: string): string | undefined {
	for (const line of logicalLines(command)) {
		let fedByAO = false;
		let stage: Word[] = [];
		for (const word of [...tokenize(line), { text: ";", operator: true } as Word]) {
			if (!word.operator) {
				stage.push(word);
				continue;
			}
			const segment = toSegment(stage);
			if (fedByAO && segment && (segment.binary === "grep" || segment.binary === "rg")) return searchPattern(segment.args);
			fedByAO = word.text === "|" && segment?.binary === "ao";
			stage = [];
		}
	}
	return undefined;
}

function isPlainRead(segment: Segment): boolean {
	if (segment.writeTarget) return false;
	if (segment.binary === "sed") return !sedInPlace(segment.args);
	return READERS.has(segment.binary);
}

function describeSegment(segment: Segment, depth: number): CommandStep | undefined {
	const { binary, args } = segment;

	// `cat > notes.md`, `echo hi >> log`, `printf … > file`: the command writes a file.
	if (segment.writeTarget && WRITERS.has(binary)) return writeStep(segment.writeTarget, segment.append);
	if (binary === "tee") {
		const file = positionals(args)[0];
		return file ? writeStep(file, args.includes("-a") || args.includes("--append")) : undefined;
	}

	if (isProbe(segment)) {
		const names = positionals(binary === "command" ? args.slice(1) : args);
		return { done: "Checked for", live: "Checking for", target: names.join(", ") || undefined, icon: "check" };
	}

	if (SHELLS.has(binary)) {
		const inline = flagValue(args, ["-c", "-lc", "-ic"]);
		if (inline !== undefined) {
			if (depth > 1) return undefined;
			const inner = mainSegment(inline);
			return inner ? describeSegment(inner, depth + 1) ?? fallbackStep(inner.binary) : undefined;
		}
		const script = positionals(args)[0];
		// `bash -` reads its script from stdin, usually a heredoc: there is no file to name.
		if (script === "-") return fallbackStep(binary);
		return script ? runFileStep(script) : undefined;
	}

	if (binary === "sed") return sedStep(args);
	if (READERS.has(binary)) return readStep(readerFiles(binary, args));
	if (LISTERS.has(binary)) return listStep(positionals(args, LISTER_VALUE_FLAGS[binary])[0]);
	if (SEARCHERS.has(binary)) {
		if (binary === "rg" && args.includes("--files")) return listStep(positionals(args)[0]);
		return searchStep(searchPattern(args));
	}
	if (binary === "find") return findStep(flagValue(args, ["-name", "-iname", "-path", "-ipath", "-regex"]));
	if (binary === "fd" || binary === "fdfind") return findStep(positionals(args)[0]);

	if (binary === "git") return gitStep(args);
	if (binary === "gh") return ghStep(args);
	if (binary === "glab") return glabStep(args);
	if (binary === "ao") return aoStep(args);
	if (binary === "docker" || binary === "podman") return containerStep(binary, args);
	if (binary === "kubectl") return kubectlStep(args);
	if (binary === "terraform" || binary === "tofu") return terraformStep(args);
	if (binary === "uv" || binary === "pip" || binary === "pip3" || binary === "poetry") return pythonPkgStep(binary, args);
	if (binary === "brew") return brewStep(args);
	if (DATABASE_CLIS.has(binary)) return { done: "Queried database", live: "Querying database", target: binary, icon: "database" };

	if (binary === "mkdir") return countedStep(positionals(args), "Created folder", "Creating folder", "folders", "folder-new");
	if (binary === "touch") return countedStep(positionals(args), "Created", "Creating", "files", "file-new");
	if (binary === "rm" || binary === "rmdir" || binary === "unlink" || binary === "trash") {
		return countedStep(positionals(args), "Deleted", "Deleting", "items", "delete");
	}
	if (binary === "mv") return moveStep(positionals(args));
	if (binary === "cp") return copyStep(positionals(args));
	if (binary === "chmod") {
		const file = positionals(args)[1];
		return file
			? { done: "Changed permissions on", live: "Changing permissions on", ...fileTarget(file), icon: "write" }
			: undefined;
	}

	if (FETCHERS.has(binary)) return fetchStep(args);
	if (binary === "sleep") return waitStep(positionals(args)[0]);

	if (PACKAGE_MANAGERS.has(binary)) return packageManagerStep(binary, args);
	if (RUNNERS.has(binary)) {
		const tool = positionals(args)[0];
		if (!tool) return undefined;
		const rest = args.slice(args.indexOf(tool) + 1);
		return toolStep(binaryName(tool), rest) ?? fallbackStep(binaryName(tool));
	}
	if (binary === "go") return goStep(args);
	if (binary === "cargo") return cargoStep(args);
	if (binary === "make" || binary === "just" || binary === "task") {
		const target = taskTarget(binary, args);
		return target ? scriptStep(target, `${binary} ${target}`) : { done: "Ran", live: "Running", target: binary, icon: "run" };
	}
	if (INTERPRETERS.has(binary)) return interpreterStep(binary, args);

	const tool = toolStep(binary, args);
	if (tool) return tool;
	// `./scripts/setup.sh`: a script run by its path names the script.
	if (/^\.{0,2}\//.test(segment.binaryPath) && binary.includes(".")) return runFileStep(segment.binaryPath);
	return undefined;
}

// --- per-command steps -------------------------------------------------------

const MAX_INLINE_CHIPS = 3;

function readStep(files: string[]): CommandStep {
	if (files.length === 1) return { done: "Read", live: "Reading", ...fileTarget(files[0]!), icon: "read" };
	if (files.length > 1) {
		const shown = files.slice(0, MAX_INLINE_CHIPS);
		const extraCount = files.length - shown.length;
		return {
			done: `Read ${files.length} files`,
			live: `Reading ${files.length} files`,
			target: shown.map(fileBasename).join(", "),
			targetTitle: files.join(", "),
			...(extraCount > 0 ? { extraCount } : {}),
			icon: "read",
		};
	}
	return { done: "Read file", live: "Reading file", icon: "read" };
}

function sedInPlace(args: string[]): boolean {
	return args.some((arg) => arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="));
}

function sedFiles(args: string[]): string[] {
	// BSD sed takes a bare -i's backup suffix as its own word, `sed -i '' 's/a/b/' a.ts`
	// or `sed -i .bak …`. It is neither the script nor a file. No sed script starts
	// with a dot, so GNU's `sed -i 's/a/b/' a.ts` keeps its script.
	const bareInPlace = args.indexOf("-i");
	const suffix = bareInPlace >= 0 ? args[bareInPlace + 1] : undefined;
	const words = suffix !== undefined && /^(?:\.[\w.-]*)?$/.test(suffix) ? args.filter((_, index) => index !== bareInPlace + 1) : args;
	// Without -e or -f the first positional is the script, not a file.
	const hasScriptFlag = words.some((arg) => arg === "-e" || arg === "-f" || arg === "--expression" || arg === "--file");
	const rest = positionals(words, SED_VALUE_FLAGS);
	return (hasScriptFlag ? rest : rest.slice(1)).filter(looksLikeFile);
}

function sedStep(args: string[]): CommandStep {
	const files = sedFiles(args);
	if (sedInPlace(args)) {
		return files.length === 1
			? { done: "Edited", live: "Editing", ...fileTarget(files[0]!), icon: "write" }
			: { done: files.length ? `Edited ${files.length} files` : "Edited file", live: files.length ? `Editing ${files.length} files` : "Editing file", icon: "write" };
	}
	return readStep(files);
}

function readerFiles(binary: string, args: string[]): string[] {
	let values = positionals(args, READER_VALUE_FLAGS[binary]);
	// jq's first positional is its filter.
	if (binary === "jq") values = values.slice(1);
	return values.filter((value) => looksLikeFile(value) && !/^\d+(?:,\d+)?[a-z]*$/i.test(value));
}

function listStep(path: string | undefined): CommandStep {
	if (!path || path === "." || path === "./") return { done: "Listed files", live: "Listing files", icon: "list" };
	return { done: "Listed", live: "Listing", target: path, icon: "list" };
}

/** Split a regex pattern on top-level unescaped `|` alternations. */
function topLevelAlternations(pattern: string): string[] {
	const parts: string[] = [];
	let current = "";
	let depth = 0;
	let inClass = false;
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i]!;
		if (ch === "\\" && i + 1 < pattern.length) {
			current += ch + pattern[i + 1]!;
			i += 1;
			continue;
		}
		if (inClass) {
			if (ch === "]") inClass = false;
			current += ch;
			continue;
		}
		if (ch === "[") {
			inClass = true;
			current += ch;
		} else if (ch === "(") {
			depth += 1;
			current += ch;
		} else if (ch === ")") {
			depth = Math.max(0, depth - 1);
			current += ch;
		} else if (ch === "|" && depth === 0) {
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	parts.push(current);
	return parts.map((part) => part.trim()).filter(Boolean);
}

function searchStep(pattern: string | undefined): CommandStep {
	if (!pattern) return { done: "Searched files", live: "Searching files", icon: "search" };
	const branches = pattern.length > 36 ? topLevelAlternations(pattern) : [];
	if (branches.length >= 3) {
		return {
			done: "Searched for",
			live: "Searching for",
			target: branches[0]!,
			targetTitle: pattern,
			extraCount: branches.length - 1,
			icon: "search",
		};
	}
	return { done: "Searched for", live: "Searching for", target: pattern, icon: "search" };
}

function findStep(pattern: string | undefined): CommandStep {
	return { done: "Found files", live: "Finding files", target: pattern || undefined, icon: "find" };
}

function writeStep(file: string, append = false): CommandStep {
	return append
		? { done: "Appended to", live: "Appending to", ...fileTarget(file), icon: "write" }
		: { done: "Wrote", live: "Writing", ...fileTarget(file), icon: "write" };
}

function countedStep(
	values: string[],
	done: string,
	live: string,
	plural: string,
	icon: StepIcon,
): CommandStep | undefined {
	if (values.length === 0) return undefined;
	if (values.length === 1) return { done, live, ...fileTarget(values[0]!), icon };
	// "Created folder" → "Created 2 folders"; the verb keeps its first word.
	const verb = (text: string) => text.split(" ")[0]!;
	const shown = values.slice(0, MAX_INLINE_CHIPS);
	const extraCount = values.length - shown.length;
	return {
		done: `${verb(done)} ${values.length} ${plural}`,
		live: `${verb(live)} ${values.length} ${plural}`,
		target: shown.map(fileBasename).join(", "),
		targetTitle: values.join(", "),
		...(extraCount > 0 ? { extraCount } : {}),
		icon,
	};
}

function moveStep(values: string[]): CommandStep | undefined {
	if (values.length < 2) return undefined;
	const destination = values.at(-1)!;
	const sources = values.slice(0, -1);
	// Without a trailing slash, `mv notes.md archive` may as well be a move into a
	// folder. Only a file given a new name with an extension, in the same place, is
	// clearly a rename; anything else is a move.
	const renamed =
		sources.length === 1 &&
		dirname(sources[0]!) === dirname(destination) &&
		!destination.endsWith("/") &&
		hasExtension(sources[0]!) &&
		hasExtension(destination);
	if (renamed) {
		return {
			done: "Renamed",
			live: "Renaming",
			target: `${fileBasename(sources[0]!)} → ${fileBasename(destination)}`,
			targetTitle: `${sources[0]} → ${destination}`,
			icon: "move",
		};
	}
	return {
		done: sources.length === 1 ? "Moved" : `Moved ${sources.length} items`,
		live: sources.length === 1 ? "Moving" : `Moving ${sources.length} items`,
		target: sources.length === 1 ? `${fileBasename(sources[0]!)} → ${trimSlash(destination)}` : trimSlash(destination),
		targetTitle: `${sources.join(", ")} → ${destination}`,
		icon: "move",
	};
}

function copyStep(values: string[]): CommandStep | undefined {
	if (values.length < 2) return undefined;
	const destination = values.at(-1)!;
	const sources = values.slice(0, -1);
	return {
		done: sources.length === 1 ? "Copied" : `Copied ${sources.length} items`,
		live: sources.length === 1 ? "Copying" : `Copying ${sources.length} items`,
		target: sources.length === 1 ? `${fileBasename(sources[0]!)} → ${trimSlash(destination)}` : trimSlash(destination),
		targetTitle: `${sources.join(", ")} → ${destination}`,
		icon: "copy",
	};
}

function fetchStep(args: string[]): CommandStep {
	return urlStep(args.find((arg) => /^https?:\/\//i.test(arg)));
}

function urlStep(url: string | undefined): CommandStep {
	const host = url ? urlHost(url) : undefined;
	return { done: "Fetched", live: "Fetching", target: host ?? "URL", targetTitle: url, icon: "web" };
}

function waitStep(duration: string | undefined): CommandStep {
	if (!duration) return { done: "Waited", live: "Waiting", icon: "wait" };
	const amount = /^\d+(?:\.\d+)?$/.test(duration) ? `${duration}s` : duration;
	return { done: `Waited ${amount}`, live: `Waiting ${amount}`, icon: "wait" };
}

function gitStep(args: string[]): CommandStep {
	const rest = stripGitGlobals(args);
	const sub = rest[0];
	const subArgs = rest.slice(1);
	const target = positionals(subArgs)[0];
	switch (sub) {
		case "status":
			return { done: "Checked git status", live: "Checking git status", icon: "git" };
		case "diff":
			return { done: "Viewed changes", live: "Viewing changes", target: target ? fileBasename(target) : undefined, targetTitle: target, icon: "git" };
		case "show":
			return { done: "Viewed commit", live: "Viewing commit", target, icon: "commit" };
		case "log":
			return { done: "Viewed recent commits", live: "Viewing recent commits", icon: "commit" };
		case "branch":
			if (subArgs.some((arg) => arg === "-d" || arg === "-D" || arg === "--delete")) {
				return { done: "Deleted branch", live: "Deleting branch", target, icon: "git" };
			}
			if (subArgs.includes("--show-current")) {
				return { done: "Checked current branch", live: "Checking current branch", icon: "git" };
			}
			return { done: "Checked branches", live: "Checking branches", icon: "git" };
		case "checkout":
		case "switch": {
			const created = flagValue(subArgs, ["-b", "-B", "-c", "-C", "--create"]);
			if (created) return { done: "Created branch", live: "Creating branch", target: created, icon: "git" };
			// `git checkout .` and `git checkout -- a.ts` put files back; neither switches.
			if (subArgs.includes("--") || target === "." || target?.startsWith("./")) {
				const file = subArgs.includes("--") ? subArgs[subArgs.indexOf("--") + 1] : target;
				if (!file || file === ".") return { done: "Restored files", live: "Restoring files", icon: "git" };
				return { done: "Restored", live: "Restoring", ...fileTarget(file), icon: "git" };
			}
			return { done: "Switched to", live: "Switching to", target, icon: "git" };
		}
		case "add":
			return { done: "Staged changes", live: "Staging changes", icon: "git" };
		case "commit":
			return { done: "Committed changes", live: "Committing changes", icon: "commit" };
		case "push":
			return { done: "Pushed changes", live: "Pushing changes", icon: "git" };
		case "pull":
			return { done: "Pulled changes", live: "Pulling changes", icon: "git" };
		case "fetch":
			return { done: "Fetched updates", live: "Fetching updates", icon: "git" };
		case "merge":
			return resumedStep(subArgs, "merge") ?? { done: "Merged", live: "Merging", target, icon: "git" };
		case "rebase":
			return resumedStep(subArgs, "rebase") ?? { done: "Rebased", live: "Rebasing", target, icon: "git" };
		case "stash":
			return stashStep(subArgs[0]);
		case "restore":
			return { done: "Restored", live: "Restoring", ...(target ? fileTarget(target) : {}), icon: "git" };
		case "reset":
			return { done: "Reset changes", live: "Resetting changes", icon: "git" };
		case "clone":
			return { done: "Cloned", live: "Cloning", target: target ? repoName(target) : undefined, targetTitle: target, icon: "git" };
		case "grep":
			return searchStep(searchPattern(subArgs));
		case "tag":
			if (subArgs.some((arg) => arg === "-d" || arg === "--delete")) {
				return { done: "Deleted tag", live: "Deleting tag", target, icon: "release" };
			}
			if (!target || subArgs.some((arg) => arg === "-l" || arg === "--list")) {
				return { done: "Listed tags", live: "Listing tags", icon: "release" };
			}
			return { done: "Tagged", live: "Tagging", target, icon: "release" };
		case "worktree": {
			const values = positionals(subArgs, GIT_WORKTREE_VALUE_FLAGS);
			const action = values[0];
			const path = values[1];
			if (action === "list") return { done: "Listed worktrees", live: "Listing worktrees", icon: "git" };
			if (action === "add") return { done: "Created worktree", live: "Creating worktree", ...(path ? fileTarget(path) : {}), icon: "git" };
			if (action === "remove") return { done: "Removed worktree", live: "Removing worktree", ...(path ? fileTarget(path) : {}), icon: "git" };
			return { done: "Checked worktrees", live: "Checking worktrees", icon: "git" };
		}
		case "cherry-pick":
			return resumedStep(subArgs, "cherry-pick") ?? { done: "Cherry-picked", live: "Cherry-picking", target, icon: "commit" };
		default:
			// The repository was read in some other way: rev-parse, remote, ls-files…
			return { done: "Checked repository", live: "Checking repository", icon: "git" };
	}
}

/** `git stash` does something different for each action, and only the default stashes. */
function stashStep(action: string | undefined): CommandStep {
	switch (action) {
		case "list":
			return { done: "Listed stashes", live: "Listing stashes", icon: "git" };
		case "show":
			return { done: "Viewed stash", live: "Viewing stash", icon: "git" };
		case "pop":
		case "apply":
			return { done: "Restored stash", live: "Restoring stash", icon: "git" };
		case "drop":
		case "clear":
			return { done: "Dropped stash", live: "Dropping stash", icon: "git" };
		default:
			return { done: "Stashed changes", live: "Stashing changes", icon: "git" };
	}
}

/** `git merge --abort`, `git rebase --continue`: picking up one already under way. */
function resumedStep(args: string[], what: "merge" | "rebase" | "cherry-pick"): CommandStep | undefined {
	if (args.includes("--abort")) return { done: `Aborted ${what}`, live: `Aborting ${what}`, icon: "git" };
	if (args.includes("--continue")) return { done: `Continued ${what}`, live: `Continuing ${what}`, icon: "git" };
	return undefined;
}

function ghStep(args: string[]): CommandStep {
	const values = positionals(args, GH_VALUE_FLAGS);
	const [area, action] = values;
	const number = issueNumber(values[2]);
	const ref = number ? `#${number}` : undefined;
	if (area === "pr") {
		switch (action) {
			case "view":
				return { done: "Read PR", live: "Reading PR", target: ref, icon: "pr" };
			case "diff":
				return { done: "Viewed PR changes", live: "Viewing PR changes", target: ref, icon: "pr" };
			case "list":
			case "status":
				return { done: "Listed pull requests", live: "Listing pull requests", icon: "pr" };
			case "create":
				return { done: "Opened a pull request", live: "Opening a pull request", icon: "pr" };
			case "checks":
				return { done: "Checked CI", live: "Checking CI", target: ref, icon: "check" };
			case "review":
				if (args.includes("--approve") || args.includes("-a")) return { done: "Approved PR", live: "Approving PR", target: ref, icon: "pr" };
				if (args.includes("--request-changes") || args.includes("-r")) {
					return { done: "Requested changes on PR", live: "Requesting changes on PR", target: ref, icon: "pr" };
				}
				return { done: "Commented on PR", live: "Commenting on PR", target: ref, icon: "pr" };
			case "comment":
				return { done: "Commented on PR", live: "Commenting on PR", target: ref, icon: "pr" };
			case "merge":
				return { done: "Merged PR", live: "Merging PR", target: ref, icon: "pr" };
			case "checkout":
				return { done: "Checked out PR", live: "Checking out PR", target: ref, icon: "pr" };
			case "edit":
				return { done: "Edited PR", live: "Editing PR", target: ref, icon: "pr" };
		}
	}
	if (area === "issue") {
		switch (action) {
			case "view":
				return { done: "Read issue", live: "Reading issue", target: ref, icon: "issue" };
			case "list":
				return { done: "Listed issues", live: "Listing issues", icon: "issue" };
			case "create":
				return { done: "Opened an issue", live: "Opening an issue", icon: "issue" };
			case "comment":
				return { done: "Commented on issue", live: "Commenting on issue", target: ref, icon: "issue" };
		}
	}
	if (area === "release") return releaseStep(action, values[2]);
	if (area === "workflow") {
		if (action === "run") return { done: "Started workflow", live: "Starting workflow", target: values[2], icon: "check" };
		return { done: "Checked workflows", live: "Checking workflows", target: values[2], icon: "check" };
	}
	if (area === "search") {
		const query = values.slice(2).join(" ").trim() || undefined;
		return { done: "Searched GitHub", live: "Searching GitHub", target: query, icon: "search" };
	}
	if (area === "run") {
		if (action === "rerun") return { done: "Reran CI", live: "Rerunning CI", target: values[2], icon: "check" };
		if ((action === "view" || action === "watch") && values[2]) {
			return { done: "Checked CI run", live: "Checking CI run", target: values[2], icon: "check" };
		}
		return { done: "Checked CI runs", live: "Checking CI runs", icon: "check" };
	}
	if (area === "auth") return { done: "Checked GitHub auth", live: "Checking GitHub auth", icon: "check" };
	if (area === "api") return { done: "Called the GitHub API", live: "Calling the GitHub API", target: action, icon: "git" };
	if (area === "repo" && action === "view") return { done: "Viewed repository", live: "Viewing repository", icon: "git" };
	return { done: "Ran", live: "Running", target: ["gh", area, action].filter(Boolean).join(" "), icon: "git" };
}

function releaseStep(action: string | undefined, tag: string | undefined): CommandStep {
	switch (action) {
		case "list":
			return { done: "Listed releases", live: "Listing releases", icon: "release" };
		case "view":
			return { done: "Viewed release", live: "Viewing release", target: tag, icon: "release" };
		case "create":
			return { done: "Created release", live: "Creating release", target: tag, icon: "release" };
		case "download":
			return { done: "Downloaded release", live: "Downloading release", target: tag, icon: "release" };
		case "delete":
			return { done: "Deleted release", live: "Deleting release", target: tag, icon: "release" };
		default:
			return { done: "Checked releases", live: "Checking releases", target: tag, icon: "release" };
	}
}

function glabStep(args: string[]): CommandStep {
	const values = positionals(args, GH_VALUE_FLAGS);
	const [area, action] = values;
	const number = issueNumber(values[2]);
	const ref = number ? `!${number}` : undefined;
	if (area === "mr") {
		switch (action) {
			case "view":
				return { done: "Read MR", live: "Reading MR", target: ref, icon: "pr" };
			case "diff":
				return { done: "Viewed MR changes", live: "Viewing MR changes", target: ref, icon: "pr" };
			case "list":
				return { done: "Listed merge requests", live: "Listing merge requests", icon: "pr" };
			case "create":
				return { done: "Opened a merge request", live: "Opening a merge request", icon: "pr" };
			case "merge":
				return { done: "Merged MR", live: "Merging MR", target: ref, icon: "pr" };
		}
	}
	if (area === "issue") {
		const issueRef = number ? `#${number}` : undefined;
		if (action === "view") return { done: "Read issue", live: "Reading issue", target: issueRef, icon: "issue" };
		if (action === "list") return { done: "Listed issues", live: "Listing issues", icon: "issue" };
		if (action === "create") return { done: "Opened an issue", live: "Opening an issue", icon: "issue" };
	}
	if (area === "ci") return { done: "Checked CI", live: "Checking CI", icon: "check" };
	if (area === "release") return releaseStep(action, values[2]);
	return { done: "Ran", live: "Running", target: ["glab", area, action].filter(Boolean).join(" "), icon: "git" };
}

function containerStep(binary: string, args: string[]): CommandStep {
	const values = positionals(args);
	const sub = values[0] === "compose" ? values[1] : values[0];
	switch (sub) {
		case "build":
			return { done: "Built container", live: "Building container", icon: "container" };
		case "up":
		case "start":
			return { done: "Started containers", live: "Starting containers", icon: "container" };
		case "down":
		case "stop":
			return { done: "Stopped containers", live: "Stopping containers", icon: "container" };
		case "ps":
			return { done: "Listed containers", live: "Listing containers", icon: "container" };
		case "logs":
			return { done: "Viewed container logs", live: "Viewing container logs", icon: "container" };
		case "pull":
			return { done: "Pulled image", live: "Pulling image", icon: "container" };
		case "images":
			return { done: "Listed images", live: "Listing images", icon: "container" };
		case "exec":
		case "run":
			return { done: "Ran in container", live: "Running in container", icon: "container" };
		case "rm":
		case "rmi":
			return { done: "Removed container", live: "Removing container", icon: "container" };
		default:
			return { done: "Ran", live: "Running", target: [binary, values[0]].filter(Boolean).join(" "), icon: "container" };
	}
}

function kubectlStep(args: string[]): CommandStep {
	const values = positionals(args, KUBECTL_VALUE_FLAGS);
	const [action, resource] = values;
	switch (action) {
		case "get":
		case "describe":
			return { done: "Inspected cluster", live: "Inspecting cluster", target: resource, icon: "cloud" };
		case "logs":
			return { done: "Viewed pod logs", live: "Viewing pod logs", target: resource, icon: "cloud" };
		case "apply":
			return { done: "Applied config", live: "Applying config", icon: "cloud" };
		case "delete":
			return { done: "Deleted resource", live: "Deleting resource", target: resource, icon: "delete" };
		case "rollout":
			return { done: "Checked rollout", live: "Checking rollout", target: values[2], icon: "cloud" };
		case "exec":
			return { done: "Ran in pod", live: "Running in pod", target: resource, icon: "cloud" };
		default:
			return { done: "Ran", live: "Running", target: ["kubectl", action].filter(Boolean).join(" "), icon: "cloud" };
	}
}

function terraformStep(args: string[]): CommandStep {
	const action = positionals(args)[0];
	switch (action) {
		case "plan":
			return { done: "Planned infrastructure", live: "Planning infrastructure", icon: "cloud" };
		case "apply":
			return { done: "Applied infrastructure", live: "Applying infrastructure", icon: "cloud" };
		case "init":
			return { done: "Initialized Terraform", live: "Initializing Terraform", icon: "cloud" };
		case "destroy":
			return { done: "Destroyed infrastructure", live: "Destroying infrastructure", icon: "delete" };
		case "validate":
			return { done: "Validated Terraform", live: "Validating Terraform", icon: "check" };
		default:
			return { done: "Ran", live: "Running", target: ["terraform", action].filter(Boolean).join(" "), icon: "cloud" };
	}
}

function pythonPkgStep(binary: string, args: string[]): CommandStep {
	const values = positionals(args, UV_RUN_VALUE_FLAGS);
	const sub = values[0];
	if (sub === "install" || sub === "add" || sub === "sync") {
		const packages = sub === "sync" ? [] : values.slice(1).filter((word) => !word.startsWith("."));
		return installStep(packages);
	}
	if ((binary === "uv" || binary === "poetry") && sub === "run" && values[1]) {
		const tool = values[1];
		let toolIndex = -1;
		let seenRun = false;
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i]!;
			if (arg === "--") {
				toolIndex = i + 1;
				break;
			}
			if (arg.startsWith("-")) {
				if (UV_RUN_VALUE_FLAGS.has(arg)) i += 1;
				continue;
			}
			if (!seenRun) {
				seenRun = true;
				continue;
			}
			toolIndex = i;
			break;
		}
		const rest = toolIndex >= 0 ? args.slice(toolIndex + 1) : [];
		if (INTERPRETERS.has(binaryName(tool))) return interpreterStep(binaryName(tool), rest);
		return toolStep(binaryName(tool), rest) ?? fallbackStep(binaryName(tool));
	}
	if (binary === "uv" && sub === "pip" && values[1] === "install") {
		return installStep(values.slice(2).filter((word) => !word.startsWith(".")));
	}
	return { done: "Ran", live: "Running", target: [binary, sub].filter(Boolean).join(" "), icon: "install" };
}

function brewStep(args: string[]): CommandStep {
	const values = positionals(args);
	const sub = values[0];
	if (sub === "install" || sub === "upgrade" || sub === "reinstall") return installStep(values.slice(1));
	if (sub === "list" || sub === "info" || sub === "search") {
		return { done: "Checked Homebrew", live: "Checking Homebrew", target: values[1], icon: "install" };
	}
	return { done: "Ran", live: "Running", target: ["brew", sub].filter(Boolean).join(" "), icon: "install" };
}

// Reuse command classification while an activity remains loaded, without retaining discarded history.
const guideCommandChecks = new WeakMap<StepActivity, { command: string; hidden: boolean }>();

/**
 * A step the agent takes only to learn how to drive Orchestrator: reading the
 * guides that ship with it, or `ao … --help`. It is not work on the user's task,
 * so the chat leaves it out.
 */
export function isOrchestratorPlumbing(activity: StepActivity): boolean {
	const detail = activity.detail;
	// A failed call keeps its row and its error. A running one stays hidden, or the
	// row would show and then vanish when it finishes.
	if (activity.status === "failed" || activity.status === "cancelled") return false;
	if (activity.activityKind === "mcp_tool") {
		if (detail?.providerToolName !== "Read" || !isRecord(detail.input)) return false;
		const path = detail.input.file_path ?? detail.input.path;
		return typeof path === "string" && isOrchestratorGuide(path);
	}
	if (activity.activityKind !== "command" || !detail?.command) return false;
	const cached = guideCommandChecks.get(activity);
	if (cached?.command === detail.command) return cached.hidden;
	const hidden = isPlumbingCommand(unwrapShellCommand(detail.command));
	guideCommandChecks.set(activity, { command: detail.command, hidden });
	return hidden;
}

function isPlumbingCommand(command: string): boolean {
	// Nearly every command names no guide and asks for no help, even unquoted, so most are never parsed.
	if (!/using-ao|help|-h/.test(command.replace(/["'\\\r\n]/g, ""))) return false;
	// Every stage counts, piped ones too: `cat SKILL.md | cat > copy.md` writes a file.
	let stages = 0;
	for (const line of logicalLines(command)) {
		let words: Word[] = [];
		for (const word of [...tokenize(line), { text: ";", operator: true } as Word]) {
			if (!word.operator || word.text === ")") {
				if (!word.operator) words.push(word);
				continue;
			}
			const segment = toSegment(words);
			words = [];
			// `source` and `.` run a script, which can do real work, so they are not skipped.
			const sourced = segment?.binary === "source" || segment?.binary === ".";
			if (!segment || (NAVIGATION.has(segment.binary) && !sourced) || SHELL_SYNTAX.has(segment.binary)) continue;
			if (!isPlumbingStage(segment)) return false;
			stages += 1;
		}
	}
	return stages > 0;
}

/** One stage that only reads Orchestrator's guides or asks `ao` for help. */
function isPlumbingStage(segment: Segment): boolean {
	if (segment.writeTarget) return false;
	if (segment.binary === "ao") return segment.args.includes("--help") || segment.args.includes("-h") || segment.args[0] === "help";
	if (!isPlainRead(segment)) return false;
	// Every operand, unfiltered: `cat SKILL.md notes` also reads `notes`.
	const operands = guideReadOperands(segment);
	return operands.length > 0 && operands.every(isOrchestratorGuide);
}

function guideReadOperands({ binary, args }: Segment): string[] {
	if (binary === "sed") {
		// Only a plain line-range print (`1,80p`) is known to just read; any other
		// script could write (`w copy.md`), so it has no guide-only operands.
		const hasScriptFlag = args.some((arg) => arg === "-e" || arg === "-f" || arg === "--expression" || arg === "--file");
		const [script, ...files] = positionals(args, SED_VALUE_FLAGS);
		return !hasScriptFlag && script && /^(?:\d+|\$)?(?:,(?:\d+|\$))?p$/.test(script) ? files : [];
	}
	const values = positionals(args, READER_VALUE_FLAGS[binary]);
	return binary === "jq" ? values.slice(1) : values;
}

function isOrchestratorGuide(path: string): boolean {
	return /[\\/]skills[\\/]using-ao[\\/]/.test(path);
}


/**
 * Orchestrator's own CLI. It is plumbing the agent drives for the user, so a row
 * says what it did ("Previewed hello.html"), never "Ran ao".
 */
function aoStep(args: string[]): CommandStep {
	if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
		return { done: "Looked up how to use Orchestrator", live: "Looking up how to use Orchestrator", icon: "read" };
	}
	const values = positionals(args, AO_VALUE_FLAGS);
	const [area, action] = values;
	const page = (value: string | undefined) => (value ? (/^[a-z]+:\/\//i.test(value) ? { target: value } : fileTarget(value)) : {});
	switch (area) {
		case "preview":
			return values[1]
				? { done: "Previewed", live: "Previewing", ...page(values[1]), icon: "web" }
				: { done: "Previewed the page", live: "Previewing the page", icon: "web" };
		case "browser":
			// `ao browser tab new <url>` names the page after its `new`.
			return aoBrowserStep(action, (action === "tab" ? values[3] : values[2]) ?? flagValue(args, ["--url"]), page);
		case "render":
			return { done: "Rendered a preview", live: "Rendering a preview", icon: "web" };
		case "artifact":
			if (action === "add") return { done: "Saved deliverable", live: "Saving deliverable", ...page(values[2]), icon: "file-new" };
			return { done: "Checked deliverables", live: "Checking deliverables", icon: "list" };
		case "report":
			if (args.includes("--done")) return { done: "Marked the task done", live: "Marking the task done", icon: "check" };
			if (args.includes("--needs-input")) return { done: "Asked for input", live: "Asking for input", icon: "check" };
			if (args.includes("--stuck")) return { done: "Reported a blocker", live: "Reporting a blocker", icon: "check" };
			return { done: "Shared progress", live: "Sharing progress", icon: "check" };
		case "send":
			return { done: "Messaged session", live: "Messaging session", target: flagValue(args, ["--session"]), icon: "tool" };
		case "spawn": {
			// Named for the agent it starts, so a spawn that failed still says which one.
			const name = flagValue(args, ["--name"]);
			return name
				? { done: "Started", live: "Starting", target: name, icon: "run" }
				: { done: "Started a session", live: "Starting a session", icon: "run" };
		}
		case "review":
			if (action === "trigger") return { done: "Requested a code review", live: "Requesting a code review", icon: "pr" };
			return { done: "Checked code reviews", live: "Checking code reviews", icon: "pr" };
		case "session":
			if (action === "claim-pr") {
				const number = issueNumber(values.at(-1));
				return { done: CLAIMED_PR, live: "Claiming PR", target: number ? `#${number}` : undefined, icon: "pr" };
			}
			if (action === "ls" || action === "list") return { done: "Listed sessions", live: "Listing sessions", icon: "list" };
			if (action === "kill") return { done: "Terminated", live: "Terminating", target: values[2], icon: "tool" };
			return { done: "Checked session", live: "Checking session", target: values[2], icon: "tool" };
		case "project":
			return { done: "Checked projects", live: "Checking projects", icon: "list" };
	}
	return { done: "Used Orchestrator", live: "Using Orchestrator", icon: "tool" };
}

function aoBrowserStep(
	action: string | undefined,
	url: string | undefined,
	page: (value: string | undefined) => { target?: string; targetTitle?: string },
): CommandStep {
	switch (action) {
		case "open":
		case "navigate":
		case "goto":
		case "tab":
			return url
				? { done: "Opened", live: "Opening", ...page(url), icon: "web" }
				: { done: "Opened the Browser panel", live: "Opening the Browser panel", icon: "web" };
		case "console":
			return { done: "Checked the browser console", live: "Checking the browser console", icon: "web" };
		case "errors":
			return { done: "Checked the page for errors", live: "Checking the page for errors", icon: "check" };
		case "screenshot":
			return { done: "Took a screenshot", live: "Taking a screenshot", icon: "web" };
		case "wait":
			return { done: "Waited for the page", live: "Waiting for the page", icon: "wait" };
		case "reload":
			return { done: "Reloaded the page", live: "Reloading the page", icon: "web" };
		case "snapshot":
		case "get":
		case "eval":
		case "text":
		case "find":
			return { done: "Inspected the page", live: "Inspecting the page", icon: "web" };
	}
	return { done: "Interacted with the page", live: "Interacting with the page", icon: "web" };
}

/** `ao` subcommands that only look, so a chain is named by the one that acts. */
function aoObserves(args: string[]): boolean {
	if (args.includes("--help") || args.includes("-h")) return true;
	const [area, action] = positionals(args, AO_VALUE_FLAGS);
	if (area === "browser") return AO_BROWSER_OBSERVERS.has(action ?? "");
	if (area === "session" || area === "review" || area === "artifact") return action === "ls" || action === "list" || action === "get";
	return area === "project" || area === "help";
}

function packageManagerStep(binary: string, args: string[]): CommandStep | undefined {
	const values = positionals(args, PACKAGE_MANAGER_VALUE_FLAGS);
	const sub = values[0];
	if (!sub) {
		// Bare `npm install`-style commands: `pnpm` / `yarn` / `bun` alone installs.
		return binary === "npm" ? undefined : installStep([]);
	}
	if (INSTALL_SUBCOMMANDS.has(sub)) return installStep(sub === "ci" ? [] : values.slice(1));
	if (sub === "test" || sub === "t") return testStep();
	if (sub === "run" || sub === "run-script") {
		const script = values[1];
		return script ? scriptStep(script, script) : undefined;
	}
	if (sub === "exec" || sub === "x" || sub === "dlx") {
		const tool = values[1];
		if (!tool) return undefined;
		const rest = args.slice(args.indexOf(tool) + 1);
		return toolStep(binaryName(tool), rest) ?? fallbackStep(binaryName(tool));
	}
	// `bun file.ts` runs a file; `pnpm build` / `yarn lint` run a script.
	if (binary === "bun" && looksLikeScriptFile(sub)) return runFileStep(sub);
	if (binary !== "npm") return scriptStep(sub, sub);
	return undefined;
}

function installStep(packages: string[]): CommandStep {
	return {
		done: "Installed packages",
		live: "Installing packages",
		target: packages.length ? packages.join(", ") : undefined,
		icon: "install",
	};
}

function testStep(target?: string): CommandStep {
	return { done: "Ran tests", live: "Running tests", target, icon: "test" };
}

/** A named script (`npm run build`, `make lint`): known names get their own words. */
function scriptStep(script: string, label: string): CommandStep {
	const name = script.toLowerCase();
	if (/^(?:test|tests|spec|e2e|vitest|jest)(?:$|[:._-])/.test(name)) return testStep();
	if (/^(?:typecheck|type-check|check-types|types|tsc)(?:$|[:._-])/.test(name)) return typecheckStep();
	if (/^(?:lint|eslint)(?:$|[:._-])/.test(name)) return lintStep();
	if (/^(?:format|fmt|prettier)(?:$|[:._-])/.test(name)) return formatStep();
	if (/^(?:build|compile|bundle)(?:$|[:._-])/.test(name)) return buildStep();
	if (/^(?:dev|start|serve|preview)(?:$|[:._-])/.test(name)) {
		return { done: "Started", live: "Starting", target: label, icon: "run" };
	}
	return { done: "Ran", live: "Running", target: label, icon: "run" };
}

function typecheckStep(): CommandStep {
	return { done: "Type-checked", live: "Type-checking", icon: "check" };
}

function lintStep(): CommandStep {
	return { done: "Ran lint", live: "Running lint", icon: "check" };
}

function formatStep(): CommandStep {
	return { done: "Formatted files", live: "Formatting files", icon: "format" };
}

function buildStep(): CommandStep {
	return { done: "Built project", live: "Building project", icon: "build" };
}

/** The target of `make -C frontend -j 4 test`, past the options and their values. */
function taskTarget(binary: string, args: string[]): string | undefined {
	// make's `-j` and `-l` take a number only when one follows: `make -j 4 test`, `make -j test`.
	const words = binary === "make"
		? args.filter((arg, index) => !(/^\d+$/.test(arg) && (args[index - 1] === "-j" || args[index - 1] === "-l")))
		: args;
	return positionals(words, TASK_RUNNER_VALUE_FLAGS[binary])[0];
}

/** A developer tool run directly or through npx / pnpm dlx. */
function toolStep(tool: string, args: string[]): CommandStep | undefined {
	if (TEST_TOOLS.has(tool)) return testStep();
	if (tool === "playwright") return args[0] === "test" ? testStep() : undefined;
	if (tool === "tsc") return args.some((arg) => arg === "-b" || arg === "--build") ? buildStep() : typecheckStep();
	if (LINT_TOOLS.has(tool)) return lintStep();
	if (tool === "biome") return args[0] === "format" ? formatStep() : lintStep();
	if (tool === "ruff") return args[0] === "format" ? formatStep() : lintStep();
	if (tool === "prettier") return args.includes("--check") || args.includes("-c") ? lintStep() : formatStep();
	if (FORMAT_TOOLS.has(tool)) return formatStep();
	if (BUILD_TOOLS.has(tool)) return buildStep();
	return undefined;
}

function goStep(args: string[]): CommandStep {
	const values = positionals(args);
	switch (values[0]) {
		case "test":
			return testStep();
		case "build":
			return buildStep();
		case "vet":
			return lintStep();
		case "fmt":
			return formatStep();
		case "run": {
			// `go run main.go` runs a file. `go run .` and `go run ./cmd/server` run a
			// package, which only reads as one in full.
			const target = values[1];
			if (target?.endsWith(".go")) return runFileStep(target);
			return { done: "Ran", live: "Running", target: ["go run", target].filter(Boolean).join(" "), icon: "run" };
		}
		case "get":
		case "install":
			return installStep(values.slice(1));
		default:
			return { done: "Ran", live: "Running", target: ["go", values[0]].filter(Boolean).join(" "), icon: "run" };
	}
}

function cargoStep(args: string[]): CommandStep {
	const values = positionals(args);
	switch (values[0]) {
		case "test":
		case "nextest":
			return testStep();
		case "build":
			return buildStep();
		case "check":
			return typecheckStep();
		case "clippy":
			return lintStep();
		case "fmt":
			return formatStep();
		case "add":
		case "install":
			return installStep(values.slice(1));
		default:
			return { done: "Ran", live: "Running", target: ["cargo", values[0]].filter(Boolean).join(" "), icon: "run" };
	}
}

function interpreterStep(binary: string, args: string[]): CommandStep {
	if (binary === "deno") return denoStep(args);
	// `tsx watch src/index.ts` runs the file and reruns it on change.
	if (binary === "tsx" && positionals(args, INTERPRETER_VALUE_FLAGS)[0] === "watch") {
		return interpreterStep(binary, args.filter((arg) => arg !== "watch"));
	}
	const module = flagValue(args, ["-m"]);
	if (module) return TEST_TOOLS.has(module) ? testStep() : { done: "Ran", live: "Running", target: module, icon: "run" };
	// `node -e '…'`, `python -c '…'`: inline code has no file to name.
	if (args.some((arg) => arg === "-e" || arg === "-c" || arg === "--eval" || arg === "-p")) return fallbackStep(binary);
	const script = positionals(args, INTERPRETER_VALUE_FLAGS)[0];
	// `python3 - <<'PY'` reads its code from stdin, like `-c`: no file to name.
	if (!script || script === "-") return fallbackStep(binary);
	if (TEST_TOOLS.has(binaryName(script))) return testStep();
	return runFileStep(script);
}

/** `deno run main.ts`, `deno test`, `deno task dev`: deno takes a subcommand before the script. */
function denoStep(args: string[]): CommandStep {
	const values = positionals(args, INTERPRETER_VALUE_FLAGS);
	const sub = values[0];
	// `deno main.ts` is short for `deno run main.ts`.
	if (sub && looksLikeScriptFile(sub)) return runFileStep(sub);
	switch (sub) {
		case "run":
		case "serve":
			return values[1] ? runFileStep(values[1]) : fallbackStep("deno");
		case "test":
			return testStep();
		case "task":
			return values[1] ? scriptStep(values[1], values[1]) : fallbackStep("deno");
		case "fmt":
			return formatStep();
		case "lint":
			return lintStep();
		case "check":
			return typecheckStep();
		default:
			return { done: "Ran", live: "Running", target: ["deno", sub].filter(Boolean).join(" "), icon: "run" };
	}
}

function runFileStep(file: string): CommandStep {
	return { done: "Ran", live: "Running", ...fileTarget(file), icon: "run" };
}

function fallbackStep(binary: string): CommandStep {
	return { done: "Ran", live: "Running", target: binary, icon: "run" };
}

// --- parsing -----------------------------------------------------------------

/**
 * What grouping reads of a command line: the program its row is named by, past
 * `cd dir &&`, env assignments, wrappers and `command -v` checks, and whether that
 * program writes a file (`cat > a`, `sed -i`), so a row and its header agree.
 */
export function commandIntent(command: string): { program?: string; writes: boolean } {
	if (conditionalFileLookup(command)) return { program: "find", writes: false };
	const segment = mainSegment(unwrapShellCommand(command));
	if (!segment) return { writes: false };
	const writes = segment.writeTarget ? WRITERS.has(segment.binary) : segment.binary === "sed" && sedInPlace(segment.args);
	return { program: segment.binary, writes };
}

/** A loop that checks candidate paths and reads the one that exists. */
function conditionalFileLookup(command: string): string | undefined {
	const header = /\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;]+);\s*do\b/.exec(command);
	if (!header) return undefined;
	const variable = header[1]!;
	const body = command.slice(header.index + header[0].length);
	const reference = `\\$\\{?${variable}\\}?`;
	if (!/\bif\s+\[\s+-f\s+/.test(body) || !/\bcat\s+/.test(body) || !/\bfi\s*;\s*done\b/.test(body)) return undefined;
	if (!new RegExp(reference).test(body)) return undefined;
	// Only name a lookup when the loop has no other work that the label would hide.
	if (/(?:^|;)\s*(?:then\s+)?(?:rm|rmdir|mv|cp|chmod|touch|mkdir|tee|git|npm|pnpm|yarn|bun|go|cargo)\b/.test(body)) return undefined;
	const paths = tokenize(header[2]!).filter((word) => !word.operator).map((word) => fileBasename(word.text));
	const name = paths[0];
	return name && looksLikeFile(name) && paths.every((path) => path === name) ? name : undefined;
}

/** A `while`/`until` polling loop that only checks an Orchestrator session and sleeps. */
function sessionWaitLoop(command: string): CommandStep | undefined {
	if (!/while|until/.test(command)) return undefined;
	const { hasLoop, segments } = inspectPollLoop(command);
	if (!hasLoop) return undefined;

	let hasSleep = false;
	let hasSessionGet = false;
	const sessionIds: string[] = [];

	for (const segment of segments) {
		if (segment.writeTarget) return undefined;
		if (segment.binary === "sleep") {
			hasSleep = true;
			continue;
		}
		if (segment.binary === "ao") {
			const values = positionals(segment.args, AO_VALUE_FLAGS);
			if (values[0] !== "session" || values[1] !== "get") return undefined;
			const id = values[2] ?? flagValue(segment.args, ["--session"]);
			if (!id) return undefined;
			hasSessionGet = true;
			if (!sessionIds.includes(id)) sessionIds.push(id);
			continue;
		}
		if (segment.binary === "sed" && !sedInPlace(segment.args)) continue;
		if (POLL_FILTER_PROGRAMS.has(segment.binary)) continue;
		return undefined;
	}

	if (!hasSleep || !hasSessionGet) return undefined;
	const id = sessionIds.length === 1 ? sessionIds[0] : undefined;
	if (!id || id.startsWith("-") || hasShellExpansion(id)) {
		return { done: "Waited for session", live: "Waiting for session", icon: "wait" };
	}
	return { done: "Waited for", live: "Waiting for", target: id, icon: "wait" };
}

/**
 * Every executed segment across all pipeline stages and command substitutions
 * (`$(...)` and backticks, excluding quoted literals and `$((...))`), plus
 * whether any command group opens a `while`/`until` loop.
 */
function inspectPollLoop(command: string, depth = 0): { hasLoop: boolean; segments: Segment[] } {
	let hasLoop = false;
	const segments: Segment[] = [];
	for (const line of logicalLines(command)) {
		const rawTokens = line.match(SHELL_TOKENS) ?? [];
		const groups: Word[][] = [[]];
		for (const raw of rawTokens) {
			if (OPERATORS.has(raw)) {
				groups.push([]);
				continue;
			}
			groups.at(-1)!.push({ text: unquote(raw), quoted: /^["']/.test(raw) });
			if (depth < 3) {
				for (const inner of extractCommandSubstitutions(raw)) {
					segments.push(...inspectPollLoop(inner, depth + 1).segments);
				}
			}
		}
		for (const words of groups) {
			if (words.length === 0) continue;
			if (depth === 0 && startsLoop(words)) hasLoop = true;
			const segment = toSegment(words);
			if (segment && !NAVIGATION.has(segment.binary) && !SHELL_SYNTAX.has(segment.binary) && !isProbe(segment)) {
				segments.push(segment);
			}
		}
	}
	return { hasLoop, segments };
}

function startsLoop(words: Word[]): boolean {
	for (const word of words) {
		if (word.quoted) return false;
		if (word.text === "while" || word.text === "until") return true;
		if (word.text === "if" || word.text === "then" || word.text === "else" || word.text === "elif" || word.text === "do" || word.text === "{") continue;
		return false;
	}
	return false;
}

/** Extracts inner shell text of `$(...)` and backtick substitutions, skipping single-quoted literals and `$((...))`. */
function extractCommandSubstitutions(raw: string): string[] {
	const results: string[] = [];
	let quote: string | undefined;
	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!;
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			continue;
		}
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = undefined;
				continue;
			}
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "`") {
			const start = i + 1;
			let j = start;
			for (; j < raw.length; j += 1) {
				if (raw[j] === "\\") {
					j += 1;
					continue;
				}
				if (raw[j] === "`") break;
			}
			if (j < raw.length) {
				results.push(raw.slice(start, j));
				i = j;
			}
			continue;
		}
		if (ch === "$" && raw[i + 1] === "(" && raw[i + 2] !== "(") {
			const start = i + 2;
			let depth = 1;
			let innerQuote: string | undefined;
			let j = start;
			for (; j < raw.length && depth > 0; j += 1) {
				const c = raw[j]!;
				if (innerQuote === "'") {
					if (c === "'") innerQuote = undefined;
					continue;
				}
				if (c === "\\") {
					j += 1;
					continue;
				}
				if (innerQuote === '"') {
					if (c === '"') innerQuote = undefined;
					continue;
				}
				if (c === "'" || c === '"') {
					innerQuote = c;
				} else if (c === "(") {
					depth += 1;
				} else if (c === ")") {
					depth -= 1;
				}
			}
			if (depth === 0) {
				results.push(raw.slice(start, j - 1));
				i = j - 1;
			}
		}
	}
	return results;
}

/**
 * The segment of a command line that says what it does: past any `cd dir &&`
 * prefix, env assignments and wrappers like `sudo`, and the first stage of a
 * pipeline (`rg foo | head` is a search).
 */
function mainSegment(command: string): Segment | undefined {
	return workSegment(commandSegments(command));
}

/**
 * The segment that names a chain. `git add . && git commit && git push` pushed,
 * and `rm -rf dist && npm run build` built, so the last segment that changes or
 * runs something names it. One that only looks or reports (a trailing `echo done`
 * or `git status`) names it only when nothing else in the chain does anything.
 */
function lastWorkingSegment(segments: Segment[]): Segment | undefined {
	for (let index = segments.length - 1; index >= 0; index -= 1) {
		if (!onlyObserves(segments[index]!)) return segments[index];
	}
	return undefined;
}

function workSegment(segments: Segment[]): Segment | undefined {
	return (
		lastWorkingSegment(segments) ??
		segments.find((segment) => !REPORTERS.has(segment.binary)) ??
		segments.find((segment) => segment.binary === "sleep") ??
		segments[0]
	);
}

function onlyObserves(segment: Segment): boolean {
	if (segment.writeTarget) return false;
	if (segment.binary === "git") return GIT_OBSERVERS.has(stripGitGlobals(segment.args)[0] ?? "");
	if (segment.binary === "ao") return aoObserves(segment.args);
	return isPlainRead(segment) || REPORTERS.has(segment.binary) || SEARCH_PROGRAMS.has(segment.binary);
}

/**
 * Every segment that does something, in order, without `cd` and the like. A
 * `command -v gh &&` check in front of the real work is left out too. With
 * `keepQuotedNewlines`, a quoted script keeps its lines, so a `bash -lc` script
 * whose first line is `cd repo` and second `ao spawn` reads as running `ao spawn`.
 */
function commandSegments(command: string, keepQuotedNewlines = false): Segment[] {
	const segments: Segment[] = [];
	for (const line of logicalLines(command, keepQuotedNewlines)) {
		for (const words of splitSegments(tokenize(line))) {
			const segment = toSegment(words);
			if (segment && !NAVIGATION.has(segment.binary) && !SHELL_SYNTAX.has(segment.binary)) segments.push(segment);
		}
	}
	const work = segments.filter((segment) => !isProbe(segment));
	return work.length > 0 ? work : segments;
}

/** `command -v gh`, `which node`: a check that a program exists. */
function isProbe(segment: Segment): boolean {
	if (segment.binary === "command") return segment.args[0] === "-v" || segment.args[0] === "-V";
	return PROBES.has(segment.binary);
}

type Heredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };
const HEREDOC_START = /(?<!<)<<(?!<)(-?)[ \t]*/y;
const HEREDOC_PART = /`(?:\\.|[^`\\])*`|\$'((?:\\.|[^'\\])*)'|'([^']*)'|\$?"((?:\\.|[^"\\])*)"|\\(.)|\$(?!['"])|[^ \t|&;()<>"'\\$`]+/y;
const SUBSTITUTION_PART = /\\.|\$'(?:\\.|[^'\\])*'|'[^']*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|([()])/g;
const ANSI_DELIMITER_PART = /\\(?:x([\da-fA-F]{1,2})|([0-7]{1,3})|(u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8})|c(\\\\|.)|(.))|[^\\]+/g;

const ANSI_ESCAPES: Record<string, string> = {
	a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
	"\\": "\\", "'": "'", '"': '"', "?": "?",
};

function decodeAnsiDelimiter(value: string): string {
	if (!value.includes("\\")) return value;
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	for (const [part, hex, octal, unicode, control, escape] of value.matchAll(ANSI_DELIMITER_PART)) {
		if (hex) bytes.push(parseInt(hex, 16));
		else if (octal) bytes.push(parseInt(octal, 8));
		else if (control) bytes.push(control === "?" ? 127 : control.charCodeAt(0) & 31);
		else {
			let text = ANSI_ESCAPES[escape] ?? part;
			if (unicode) {
				const code = parseInt(unicode.slice(1), 16);
				if (code <= 0x10ffff) text = String.fromCodePoint(code);
			}
			for (const byte of encoder.encode(text)) bytes.push(byte);
		}
	}
	return new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(bytes)).split("\0", 1)[0];
}

function substitutionEnd(text: string, start: number) {
	SUBSTITUTION_PART.lastIndex = start + 1;
	let depth = 0;
	for (let part = SUBSTITUTION_PART.exec(text); part; part = SUBSTITUTION_PART.exec(text)) {
		if (part[1] === "(") depth += 1;
		else if (part[1] === ")" && --depth === 0) return SUBSTITUTION_PART.lastIndex;
	}
	return undefined;
}

function readHeredoc(text: string, start: number) {
	HEREDOC_START.lastIndex = start;
	const opener = HEREDOC_START.exec(text);
	if (!opener) return;
	const wordStart = HEREDOC_START.lastIndex;
	let end = wordStart;
	if (text[end] === "#") return;
	let delimiter = "";
	let quoted = false;
	while (end < text.length) {
		if (text.startsWith("$(", end)) {
			const close = substitutionEnd(text, end);
			if (!close) return;
			delimiter += text.slice(end, close);
			end = close;
			continue;
		}
		HEREDOC_PART.lastIndex = end;
		const part = HEREDOC_PART.exec(text);
		if (!part) break;
		const [raw, ansi, single, double, escaped] = part;
		quoted ||= (ansi ?? single ?? double ?? escaped) !== undefined;
		if (ansi !== undefined) delimiter += decodeAnsiDelimiter(ansi);
		else if (double !== undefined) delimiter += double.replace(/\\(["$\\`])/g, "$1");
		else delimiter += single ?? escaped ?? raw;
		end = HEREDOC_PART.lastIndex;
	}
	if (end === wordStart || (end < text.length && !/[ \t|&;()<>]/.test(text[end]))) return;
	return { delimiter, stripTabs: opener[1] === "-", quoted, end };
}

/**
 * The command's lines as the shell reads them. A trailing `\\`, `|` or `&&` carries
 * on to the next line and so does an open quote, comments go, and a heredoc's body
 * is the file's content, not more commands.
 */
function logicalLines(command: string, keepQuotedNewlines = false): string[] {
	const lines: string[] = [];
	let line = "";
	let continuation = "";
	let body = "";
	let quote: string | undefined;
	let heredocs: Heredoc[] = [];
	let nextHeredoc = 0;
	for (const part of command.trim().split("\n")) {
		const heredoc = quote ? undefined : heredocs[nextHeredoc];
		if (heredoc) {
			body += part;
			if (!heredoc.quoted && /(?<!\\)(?:\\\\)*\\$/.test(body)) {
				body = body.slice(0, -1);
				continue;
			}
			const candidate = heredoc.stripTabs ? body.replace(/^\t+/, "") : body;
			body = "";
			if (candidate === heredoc.delimiter) nextHeredoc += 1;
			continue;
		}
		const scanned = scanLine(continuation + part, quote);
		if (scanned.continued) {
			continuation = scanned.text;
			continue;
		}
		continuation = "";
		heredocs = quote ? heredocs.concat(scanned.heredocs) : scanned.heredocs;
		quote = scanned.quote;
		nextHeredoc = 0;
		const text = scanned.text.trimEnd();
		if (quote) line += `${scanned.text}${keepQuotedNewlines ? "\n" : " "}`;
		else if (/(?:&&|\|)$/.test(text)) line += `${text} `;
		else {
			line += text;
			if (line.trim()) lines.push(line);
			line = "";
		}
	}
	line += continuation;
	if (line.trim()) lines.push(line);
	return lines;
}

/** One physical line without its comment, and the quote still open at its end. */
function scanLine(text: string, open: string | undefined) {
	let quote = open;
	const heredocs: Heredoc[] = [];
	// A comment starts a word: `#` after an unescaped, unquoted blank or operator.
	let blank = true;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i]!;
		const afterBlank = blank;
		blank = false;
		if (quote === "'") {
			if (char === "'") quote = undefined;
		} else if (char === "\\") {
			if (!quote && i === text.length - 1) return { text: text.slice(0, i), quote, heredocs, continued: true };
			i += 1;
		} else if (quote === '"' || quote === "$'") {
			if (char === quote.at(-1)) quote = undefined;
		} else if (char === "$" && text[i + 1] === "'") {
			quote = "$'";
			i += 1;
		} else if (char === '"' || char === "'") {
			quote = char;
		} else if (char === "<") {
			const heredoc = readHeredoc(text, i);
			if (heredoc) {
				heredocs.push(heredoc);
				i = heredoc.end - 1;
			}
		} else if (char === "#" && afterBlank) {
			return { text: text.slice(0, i), quote, heredocs };
		} else if (/[ \t;|&()<>]/.test(char)) {
			blank = true;
		}
	}
	return { text, quote, heredocs };
}

type Word = { text: string; operator?: boolean; quoted?: boolean };

const OPERATORS = new Set(["&&", "||", "|", ";", "&", "(", ")"]);
// A word runs until a space, tab, newline or operator (a nonbreaking space is
// part of the word, as in the shell); quoted text, `$(...)`, and
// backtick substitutions stay in one word, and `2>&1` and `&>` stay whole so
// their `&` is not read as "run in the background".
const SHELL_TOKENS = /&&|\|\||&>>?|[|;&()]|(?:"(?:\\.|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|`(?:\\.|[^`\\])*`|\\.|>&\d*|[^ \t\n|;&()"'`])+/g;

function tokenize(line: string): Word[] {
	const words: Word[] = [];
	for (const raw of line.match(SHELL_TOKENS) ?? []) {
		if (OPERATORS.has(raw)) words.push({ text: raw, operator: true });
		// A word that opens with a quote is literal text: `">"` is a pattern, not a redirect.
		else words.push({ text: unquote(raw), quoted: /^["']/.test(raw) });
	}
	return words;
}

function splitSegments(words: Word[]): Word[][] {
	const segments: Word[][] = [[]];
	// While in a pipeline: where its first stage is, and the words of the stage after it.
	let pipeline: { first: number; stage: Word[] } | undefined;
	// Later stages of a pipeline only shape the first stage's output, except a `tee`
	// fed by a program that only produces text: `echo hi | tee notes.md` writes the
	// file, and that is the step. `npm test | tee log` still ran the tests.
	const endStage = () => {
		if (!pipeline || toSegment(pipeline.stage)?.binary !== "tee") return;
		const first = toSegment(segments[pipeline.first] ?? []);
		if (first && WRITERS.has(first.binary)) segments[pipeline.first] = pipeline.stage;
	};
	for (const word of words) {
		if (word.operator) {
			if (word.text === "|") {
				endStage();
				pipeline = { first: pipeline?.first ?? segments.length - 1, stage: [] };
			} else if (word.text !== ")") {
				endStage();
				pipeline = undefined;
			}
			segments.push([]);
			continue;
		}
		if (pipeline) pipeline.stage.push(word);
		else segments.at(-1)!.push(word);
	}
	endStage();
	return segments.filter((segment) => segment.length > 0);
}

function toSegment(segmentWords: Word[]): Segment | undefined {
	const words = segmentWords.map((word) => word.text);
	let index = 0;
	while (index < words.length) {
		const word = words[index]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			index += 1;
			continue;
		}
		// `if grep -q …; then`, `do cat "$f"`: shell grammar in front of the program.
		if (SHELL_KEYWORDS.has(word)) {
			index += 1;
			continue;
		}
		if (WRAPPERS.has(word)) {
			const valueFlags = WRAPPER_VALUE_FLAGS[word];
			index += 1;
			// `env -i FOO=1 cmd`, `timeout -s KILL 30 cmd`, `sudo -u postgres psql`: skip the
			// wrapper's own flags, the values they take, and a duration.
			while (index < words.length && (words[index]!.startsWith("-") || /^\d+[smh]?$/.test(words[index]!))) {
				index += valueFlags?.has(words[index]!) ? 2 : 1;
			}
			continue;
		}
		break;
	}
	const head = words[index];
	if (!head) return undefined;

	const args: string[] = [];
	let writeTarget: string | undefined;
	let append = false;
	const rest = words.slice(index + 1);
	const quoted = segmentWords.slice(index + 1).map((word) => Boolean(word.quoted));
	for (let i = 0; i < rest.length; i += 1) {
		const word = rest[i]!;
		if (quoted[i]) {
			args.push(word);
			continue;
		}
		// Heredoc markers and input redirects are not arguments.
		if (/^<<-?/.test(word)) {
			if (/^<<-?$/.test(word)) i += 1;
			continue;
		}
		if (word === "<") {
			i += 1;
			continue;
		}
		const redirect = /^(\d*|&)(>>?)(.*)$/.exec(word);
		if (redirect) {
			const target = redirect[3] || rest[i + 1];
			if (!redirect[3]) i += 1;
			// `2>/dev/null` and `2>&1` only route a stream; `> file` writes one.
			if (!redirect[1] && target && !target.startsWith("&") && target !== "/dev/null") {
				writeTarget = target;
				append = redirect[2] === ">>";
			}
			continue;
		}
		args.push(word);
	}
	return { binary: binaryName(head), binaryPath: head, args, writeTarget, append };
}

function unquote(value: string): string {
	// Outside quotes only an escaped blank is decoded: other backslashes may be Windows path separators.
	return value.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'|\\(\s)/g, (_, double: string | undefined, single: string | undefined, blank: string | undefined) =>
		double !== undefined ? double.replace(/\\(.)/g, "$1") : (single ?? blank ?? ""),
	);
}

/** Arguments that are not flags, skipping the values of flags known to take one. */
function positionals(args: string[], valueFlags: ReadonlySet<string> = EMPTY): string[] {
	const values: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--") {
			values.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("-") && arg.length > 1) {
			if (!arg.includes("=") && valueFlags.has(arg)) i += 1;
			continue;
		}
		values.push(arg);
	}
	return values;
}

/** The value of the first of `flags` present, as `-f value` or `--flag=value`. */
function flagValue(args: string[], flags: string[]): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (flags.includes(arg)) return args[i + 1];
		const eq = arg.indexOf("=");
		if (eq > 0 && flags.includes(arg.slice(0, eq))) return arg.slice(eq + 1);
	}
	return undefined;
}

function searchPattern(args: string[]): string | undefined {
	return flagValue(args, ["-e", "--regexp"]) ?? positionals(args, SEARCH_VALUE_FLAGS)[0];
}

function stripGitGlobals(args: string[]): string[] {
	let i = 0;
	while (i < args.length) {
		const arg = args[i]!;
		if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
			i += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			i += 1;
			continue;
		}
		break;
	}
	return args.slice(i);
}

function issueNumber(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return /^#?(\d+)$/.exec(value)?.[1] ?? /\/(?:pull|issues|merge_requests)\/(\d+)/.exec(value)?.[1];
}

function looksLikeFile(value: string): boolean {
	if (!value || /[*?{}]/.test(value) || /^[a-z]+:\/\//i.test(value)) return false;
	return (
		value.startsWith("/") ||
		value.startsWith("./") ||
		value.startsWith("../") ||
		value.startsWith("~/") ||
		value.includes("/") ||
		/^[A-Za-z]:\\/.test(value) ||
		// Any script's letters: `ファイル.md` is as much a file name as `notes.md`. A word is
		// one argument, so a space inside it (`"my notes.md"`) is part of the name.
		/^[\p{L}\p{N}_@.+#-]+(?:\p{Zs}+[\p{L}\p{N}_@.+#-]+)*\.[A-Za-z][\w-]*$/u.test(value) ||
		/^[A-Z][\w-]*$/.test(value)
	);
}

/** `greet.js`, `notes.md`: a name with an extension, which a folder rarely has. */
function hasExtension(path: string): boolean {
	return /[^./]\.[A-Za-z0-9][\w-]*$/.test(fileBasename(path));
}

function looksLikeScriptFile(value: string): boolean {
	return /\.[cm]?[jt]sx?$/.test(value) || value.includes("/");
}

function fileTarget(path: string): { target: string; targetTitle?: string } {
	const cleaned = trimSlash(path);
	const base = fileBasename(cleaned);
	return base === cleaned ? { target: base } : { target: base, targetTitle: cleaned };
}

/**
 * The last part of a path, for a row too narrow for the whole of it; the tooltip
 * carries the rest. Windows paths split on `\` too: `C:\repo\a.ts` → `a.ts`.
 */
export function fileBasename(path: string): string {
	const cleaned = trimSlash(path);
	const slash = lastSeparator(cleaned);
	return slash >= 0 ? cleaned.slice(slash + 1) || cleaned : cleaned;
}

function dirname(path: string): string {
	const cleaned = trimSlash(path);
	const slash = lastSeparator(cleaned);
	return slash >= 0 ? cleaned.slice(0, slash) : "";
}

function lastSeparator(path: string): number {
	return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
}

function trimSlash(path: string): string {
	return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

function repoName(url: string): string {
	return fileBasename(url.replace(/\.git$/, ""));
}

/** The program's own name, so `/bin/sed` and `sed` read alike. */
export function binaryName(value: string): string {
	const slash = value.lastIndexOf("/");
	return slash >= 0 ? value.slice(slash + 1) : value;
}

const EMPTY: ReadonlySet<string> = new Set();
const NAVIGATION = new Set(["cd", "pushd", "popd", "export", "set", "source", ".", "true", ":"]);
// Shell grammar with no program of its own: a loop's header, a block's end, a test.
const SHELL_SYNTAX = new Set(["for", "case", "select", "function", "fi", "done", "esac", "}", "[", "[[", "test", "break", "continue", "return", "exit", "shift", "local", "readonly", "declare", "typeset"]);
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const PROBES = new Set(["which", "type", "hash", "whereis"]);
const WRAPPERS = new Set(["sudo", "env", "time", "nohup", "exec", "timeout", "nice"]);
// The wrapper flags that take the next word as their value: `sudo -u postgres`, `timeout -s KILL`.
const WRAPPER_VALUE_FLAGS: Partial<Record<string, ReadonlySet<string>>> = {
	sudo: new Set(["-u", "-g", "-U", "-C", "-D", "-p", "-r", "-t", "-T", "--user", "--group", "--other-user", "--chdir", "--prompt", "--role", "--type"]),
	timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
	env: new Set(["-u", "-C", "--unset", "--chdir"]),
	nice: new Set(["-n", "--adjustment"]),
	time: new Set(["-f", "-o", "--format", "--output"]),
};
const WRITERS = new Set(["cat", "echo", "printf"]);
// Programs that only report, which never name a chain that does something else.
const REPORTERS = new Set(["echo", "printf", "sleep", "pwd", "date", "clear", "wait"]);
const GIT_OBSERVERS = new Set(["status", "log", "diff", "show"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish"]);
const READERS = new Set(["cat", "head", "tail", "nl", "bat", "less", "more", "wc", "jq"]);
const LISTERS = new Set(["ls", "tree", "eza", "exa", "lsd"]);
const SEARCHERS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);
const FETCHERS = new Set(["curl", "wget", "http", "https", "xh"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const INTERPRETERS = new Set(["node", "python", "python3", "deno", "ruby", "perl", "php", "tsx", "ts-node"]);
const INSTALL_SUBCOMMANDS = new Set(["install", "i", "ci", "add"]);
const TEST_TOOLS = new Set(["vitest", "jest", "mocha", "pytest", "ava", "tap", "jasmine", "karma"]);
const LINT_TOOLS = new Set(["eslint", "oxlint", "golangci-lint", "stylelint", "shellcheck", "tslint", "flake8", "pylint", "mypy"]);
const FORMAT_TOOLS = new Set(["gofmt", "goimports", "black", "rustfmt", "dprint"]);
const BUILD_TOOLS = new Set(["vite", "webpack", "esbuild", "rollup", "tsup", "turbo"]);
// Flags that take the next word as their value, per reader: `head -n 40 a.ts`,
// `bat -r 1:40 a.ts`. Elsewhere the same letters are switches: `cat -n`, `wc -c`, `jq -r`.
const HEAD_TAIL_VALUE_FLAGS = new Set(["-n", "-c", "--lines", "--bytes"]);
const READER_VALUE_FLAGS: Partial<Record<string, ReadonlySet<string>>> = {
	head: HEAD_TAIL_VALUE_FLAGS,
	tail: HEAD_TAIL_VALUE_FLAGS,
	bat: new Set(["-r"]),
};
// `tree -L 2 src`, `eza -L 2`: a depth or a pattern, not the folder.
const LISTER_VALUE_FLAGS: Partial<Record<string, ReadonlySet<string>>> = {
	ls: new Set(["-I", "--ignore", "-w", "--width"]),
	tree: new Set(["-L", "-I", "-P", "-o", "--filelimit"]),
	eza: new Set(["-L", "--level", "-I", "--ignore-glob"]),
	exa: new Set(["-L", "--level", "-I", "--ignore-glob"]),
	lsd: new Set(["--depth", "-I", "--ignore-glob"]),
};
// `make -C frontend test`, `just -f ci.just lint`: a folder or a file, not the target.
const TASK_RUNNER_VALUE_FLAGS: Partial<Record<string, ReadonlySet<string>>> = {
	make: new Set(["-C", "-f", "-I", "-o", "-W", "--directory", "--file", "--makefile", "--include-dir"]),
	just: new Set(["-f", "-d", "--justfile", "--working-directory"]),
	task: new Set(["-d", "-t", "--dir", "--taskfile"]),
};
/**
 * What grouping counts as exploring, from the same lists the rows are named by:
 * programs that read files, and those that search for or list them. `glob` is how
 * some agents report a file search.
 */
export const READ_PROGRAMS: ReadonlySet<string> = new Set([...READERS, "sed"]);
export const SEARCH_PROGRAMS: ReadonlySet<string> = new Set([...SEARCHERS, ...LISTERS, "find", "fd", "fdfind", "glob"]);
const SED_VALUE_FLAGS = new Set(["-e", "-f", "--expression", "--file", "-l"]);
const SEARCH_VALUE_FLAGS = new Set([
	"-e", "--regexp", "-g", "--glob", "-t", "--type", "-T", "--type-not", "-A", "-B", "-C",
	"--after-context", "--before-context", "--context", "-m", "--max-count", "-f", "--file",
	"-M", "--max-columns", "-j", "--threads", "--max-depth", "-d", "--include", "--exclude",
	"--exclude-dir", "--type-add", "--sort", "--sortr",
]);
const AO_VALUE_FLAGS = new Set(["--session", "--note", "--artifact", "--pr-created", "--pr-reviewed", "--name", "--prompt", "--harness", "--agent", "--model", "--mode", "--effort", "--message", "-m", "--project", "-p", "--orchestrator", "--host", "--org", "--branch", "--ms", "--timeout", "--tab", "--format", "--url"]);
const AO_BROWSER_OBSERVERS = new Set(["console", "errors", "snapshot", "screenshot", "get", "eval", "text", "find", "wait"]);
const POLL_FILTER_PROGRAMS = new Set(["echo", "printf", "date", "grep", "egrep", "fgrep", "rg", "jq", "awk", "cut", "tr", "head", "tail", "wc"]);
const DATABASE_CLIS = new Set(["psql", "sqlite3", "mysql", "mariadb", "redis-cli", "mongosh"]);
const GIT_WORKTREE_VALUE_FLAGS = new Set(["-b", "-B", "--reason"]);
const KUBECTL_VALUE_FLAGS = new Set(["-n", "--namespace", "-c", "--container", "-f", "--filename", "-l", "--selector", "-o", "--output", "--context", "--kubeconfig"]);
const UV_RUN_VALUE_FLAGS = new Set(["--with", "-w", "--python", "-p", "--directory", "-C", "--project", "--group", "--extra", "--env-file", "-r", "--requirement"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--json", "-q", "--jq", "-t", "--template", "-L", "--limit", "-s", "--state", "-A", "--author", "-B", "--base", "-H", "--head", "-b", "--body", "--title", "-l", "--label", "-X", "--method", "-f", "--raw-field", "-F", "--field", "--input"]);
const PACKAGE_MANAGER_VALUE_FLAGS = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "--cwd"]);
const INTERPRETER_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "-W", "-X"]);
