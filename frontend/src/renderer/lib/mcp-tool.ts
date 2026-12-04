import type { ConversationActivity } from "../types/conversation";

/**
 * Reading an MCP tool call the same way whichever harness made it.
 *
 * Each harness records the call in its own shape. Claude Code (ACP) titles the row
 * with its internal name, `mcp__<server>__<tool>`, and keeps the arguments under
 * `input`. Codex titles it `Called <server>/<tool>`, sends `server` and `toolName`
 * separately, and keeps the arguments under `arguments`. ACP also files built-in
 * tools such as Read or ToolSearch under `mcp_tool`; those carry no server and keep
 * their own name.
 */

export interface McpToolName {
	tool: string;
	server?: string;
}

const CLAUDE_MCP_NAME = /^mcp__(.+?)__(.+)$/;
const CODEX_MCP_SUMMARY = /^Called (\S+?)\/(\S+)$/;

export function mcpToolName(activity: ConversationActivity): McpToolName {
	const detail = activity.detail;
	const server = detail?.server ?? detail?.namespace;
	if (detail?.toolName && server) return { tool: detail.toolName, server };
	for (const name of [detail?.providerToolName, detail?.toolName, activity.summary]) {
		const match = name ? CLAUDE_MCP_NAME.exec(name.trim()) : null;
		if (match) return { server: match[1], tool: match[2] };
	}
	const called = CODEX_MCP_SUMMARY.exec(activity.summary.trim());
	if (called) return { server: called[1], tool: called[2] };
	return { tool: detail?.toolName ?? activity.summary, server };
}

/** The arguments the agent passed: Codex sends `arguments`, ACP `input`. */
export function mcpToolArguments(activity: ConversationActivity): unknown {
	return activity.detail?.arguments ?? activity.detail?.input;
}

/**
 * The text blocks a tool answered with. Codex keeps the MCP result under `result`,
 * ACP wraps each block in a `content` item. Images are skipped: AO strips their data
 * before storing, and a Codex screenshot's base64 is not text.
 */
export function mcpResultTexts(activity: ConversationActivity): string[] {
	const detail = activity.detail;
	const texts: string[] = [];
	const collect = (block: unknown) => {
		if (!block || typeof block !== "object") return;
		const record = block as Record<string, unknown>;
		if (record.type === "content") return collect(record.content);
		if (record.type === "text" && typeof record.text === "string") texts.push(record.text);
	};
	const resultContent = asRecord(detail?.result).content;
	if (Array.isArray(resultContent)) resultContent.forEach(collect);
	const content: unknown = detail?.content;
	if (Array.isArray(content)) content.forEach(collect);
	if (texts.length === 0 && detail?.output) texts.push(detail.output);
	return texts
		.map((text) => stripCodeFence(text).trim())
		// Claude Code adds a line naming the temp file it saved a returned image to.
		.filter((text) => text && !/^\[Image: source: [^\]]*\]$/.test(text));
}

/** Claude Code fences a tool error as a code block. */
function stripCodeFence(text: string): string {
	const match = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text.trim());
	return match ? match[1] : text;
}

/* -------------------------------------------------------------------------- */
/* AO's own tools                                                              */
/* -------------------------------------------------------------------------- */

export type AOToolState = "running" | "completed" | "failed" | "unknown";

export interface AOToolLine {
	tone: "error" | "muted";
	text: string;
}

/**
 * A call to AO's own MCP server, in the words the user would use for it.
 *
 * The tools answer the agent, not the user: a page check reports sizes for the
 * agent to pick a frame height, a render tells the agent not to describe the page.
 * None of that is shown. The row says what was done and, when something went wrong,
 * what.
 */
export interface AOToolView {
	label: string;
	/** A short addition after the label, such as "1 console error". */
	note?: string;
	state: AOToolState;
	/** The call needs no row: a shown page is already on screen as a render row. */
	hidden?: boolean;
	error?: string;
	/** What expanding the row shows. */
	lines?: AOToolLine[];
	text?: string;
}

interface Copy {
	running: string;
	done: string;
	failed: string;
}

export function aoToolView(activity: ConversationActivity): AOToolView | undefined {
	if (activity.activityKind !== "mcp_tool") return undefined;
	const { tool, server } = mcpToolName(activity);
	if (server !== "ao") return undefined;
	const args = asRecord(mcpToolArguments(activity));
	const texts = mcpResultTexts(activity);
	const detail = activity.detail;

	let state: AOToolState;
	if (activity.status === "failed" || detail?.success === false || detail?.error) state = "failed";
	else if (activity.status === "running" || activity.status === "pending") state = "running";
	else if (activity.status === "completed") state = "completed";
	else state = "unknown";
	const error = readableError(detail?.error || texts.join("\n"));

	if (tool === "html_preview") return pageCheckView(state, texts, error);
	if (tool === "html_render") return pageShowView(state, texts, error);
	if (tool === "browser_run") return browserRunView(state, args, detail, texts);

	const copy = computerUseCopy(tool, args);
	if (!copy) return undefined;
	// Computer-use answers are written for the agent (accessibility trees, snapshot
	// ids, JSON), so the row opens only onto what the user can read: why it failed,
	// the whole of a long typed text, and the steps of a batch.
	if (tool === "run_steps") return runStepsView(copy, state, args, texts, error);
	const view: AOToolView = { label: labelFor(copy, state), state };
	if (state === "failed") view.error = error;
	else if (tool === "type_text" && typeof args.text === "string" && shorten(args.text) !== args.text) view.text = args.text;
	return view;
}

/**
 * run_steps stops at the first step that fails and still answers as a completed
 * call, so where it stopped is read from the first line of its answer
 * ("run_steps: 1/3 steps ok").
 */
function runStepsView(
	copy: Copy,
	state: AOToolState,
	args: Record<string, unknown>,
	texts: string[],
	error: string | undefined,
): AOToolView {
	const steps = Array.isArray(args.steps) ? args.steps.map(stepLabel) : [];
	const counts = /^run_steps: (\d+)\/(\d+) steps ok/m.exec(texts.join("\n"));
	const ok = counts ? Number(counts[1]) : undefined;
	const stopped = ok !== undefined && ok < Number(counts?.[2]);
	const lines: AOToolLine[] = steps.map((text, index) => ({
		tone: stopped && index === ok ? "error" : "muted",
		text: `${index + 1}. ${text}`,
	}));
	if (stopped) {
		return { label: `${copy.failed} at step ${(ok ?? 0) + 1} of ${steps.length || Number(counts?.[2])}`, state: "failed", lines };
	}
	return {
		label: labelFor(copy, state),
		state,
		error: state === "failed" ? error : undefined,
		lines: lines.length > 0 ? lines : undefined,
	};
}

const STEP_VERBS: Record<string, string> = {
	click: "Clicked", double_click: "Double-clicked", right_click: "Right-clicked", set_value: "Set",
	type_text: "Typed", press_key: "Pressed", hotkey: "Pressed", scroll: "Scrolled", drag: "Dragged",
	move_cursor: "Moved the pointer",
};

/** One run_steps step, `{tool, args}` or `{<tool>: args}`, in plain words. */
function stepLabel(value: unknown): string {
	const step = asRecord(value);
	let tool = text(step.tool);
	let args = asRecord(step.args);
	if (!tool) {
		const key = Object.keys(step).find((name) => name in STEP_VERBS);
		if (key) {
			tool = key;
			args = asRecord(step[key]);
		}
	}
	if (!tool) return "Waited for the window";
	const verb = STEP_VERBS[tool] ?? tool;
	const name = text(args.name);
	switch (tool) {
		case "type_text":
			return text(args.text) ? `Typed "${shorten(String(args.text))}"` : "Typed";
		case "press_key":
			return `Pressed ${keyLabel(args.key, args.modifiers) ?? "a key"}`;
		case "hotkey": {
			const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
			return `Pressed ${keyLabel(keys.at(-1), keys.slice(0, -1)) ?? "a shortcut"}`;
		}
		case "set_value": {
			const value = text(args.value);
			return `Set ${name ? `"${name}"` : "a field"}${value ? ` to "${shorten(value)}"` : ""}`;
		}
		case "scroll": {
			const direction = text(args.direction);
			return direction ? `Scrolled ${direction}` : verb;
		}
		default:
			return name ? `${verb} "${name}"` : verb;
	}
}

/**
 * An AO tool error without what is only there for the agent or for a bug report:
 * the error code and the daemon's request id, as in
 * "invalid render: the page is empty (RENDER_INVALID) [request host/abc-0001]".
 */
function readableError(value: string | undefined): string | undefined {
	const text = value
		?.trim()
		.replace(/\s*\[request [^\]]*\]\s*$/, "")
		.replace(/\s*\([A-Z][A-Z0-9_]*\)\s*$/, "")
		.trim();
	if (!text) return undefined;
	// "invalid render: …" reads as a sentence; "type_text needs …" names a tool.
	return /^[a-z]+[\s:,]/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function labelFor(copy: Copy, state: AOToolState): string {
	if (state === "running") return copy.running;
	if (state === "failed") return copy.failed;
	return copy.done;
}

/**
 * html_preview. Codex records a tool error as a completed call, so a check that
 * came back without its report failed whatever the status says.
 */
function pageCheckView(state: AOToolState, texts: string[], error: string | undefined): AOToolView {
	const copy = { running: "Previewing the page", done: "Previewed the page", failed: "Couldn't preview the page" };
	if (state !== "completed") {
		return { label: labelFor(copy, state), state, error: state === "failed" ? error : undefined };
	}
	const report = texts.map(parsePageCheckReport).find(Boolean);
	if (!report) {
		return texts.length > 0
			? { label: copy.failed, state: "failed", error }
			: { label: copy.done, state };
	}
	const errors = report.consoleMessages.filter((message) => message.level === "error");
	const notes = [
		errors.length > 0 ? plural(errors.length, "console error") : "",
		report.missingImages.length > 0 ? plural(report.missingImages.length, "missing image") : "",
	].filter(Boolean);
	const lines: AOToolLine[] = [
		...errors.map((message) => ({ tone: "error" as const, text: message.text })),
		...report.missingImages.map((path) => ({ tone: "error" as const, text: `Missing image: ${path}` })),
	];
	return {
		label: copy.done,
		note: notes.join(" · ") || undefined,
		state,
		lines: lines.length > 0 ? lines : undefined,
	};
}

/**
 * html_render. A shown page needs no row: AO records the page itself right after,
 * and the tool's answer is a note to the agent. A render that did not say where it
 * was shown failed, whatever the status says.
 */
function pageShowView(state: AOToolState, texts: string[], error: string | undefined): AOToolView {
	const copy = { running: "Showing the page", done: "Showed the page", failed: "Couldn't show the page" };
	if (state === "completed" && texts.length > 0 && !texts.some((text) => /\(render [^)\s]+\)/.test(text))) {
		return { label: copy.failed, state: "failed", error };
	}
	return {
		label: labelFor(copy, state),
		state,
		hidden: state === "completed",
		error: state === "failed" ? error : undefined,
	};
}

/** Whether a call is a page AO already shows as its own row. */
export function isShownAORender(activity: ConversationActivity): boolean {
	return aoToolView(activity)?.hidden === true;
}

/**
 * One step of the Computer Use timeline, in the words the chat uses for the
 * same call. A tool the chat has no words for reads as its name.
 */
export function computerUseStep(tool: string, args: unknown, failed: boolean, error?: string): { label: string; error?: string } {
	const copy = computerUseCopy(tool, asRecord(args));
	const name = tool.replace(/_/g, " ");
	const label = copy ? (failed ? copy.failed : copy.done) : name.charAt(0).toUpperCase() + name.slice(1);
	return { label, error: failed ? readableError(error) : undefined };
}

/* -------------------------------------------------------------------------- */
/* Browser REPL narration (`ao/browser_run`)                                   */
/* -------------------------------------------------------------------------- */

export type ReplToolIconKind =
	| "computer"
	| "user"
	| "message"
	| "email"
	| "google"
	| "slack"
	| "linkedin"
	| "x"
	| "notion"
	| "type"
	| "tab"
	| "click"
	| "scroll"
	| "screenshot"
	| "browser"
	| "code";

export type ReplToolAction =
	| "search"
	| "read"
	| "create"
	| "update"
	| "send"
	| "browse"
	| "reset"
	| "other";

export interface ReplToolActivity {
	target: string;
	action: ReplToolAction;
}

const REPL_SERVICES: ReadonlyArray<{
	readonly icon: ReplToolIconKind;
	readonly target: string;
	readonly pattern: RegExp;
}> = [
	{ icon: "computer", target: "desktop apps", pattern: /\bcomputer\s*\./ },
	{ icon: "user", target: "iMessage", pattern: /\bimessage\.contacts\b/ },
	{ icon: "message", target: "iMessage", pattern: /\bimessage\./ },
	{ icon: "email", target: "Gmail", pattern: /\bgmail\./ },
	{ icon: "google", target: "Google", pattern: /\bgoogleAccounts\./ },
	{
		icon: "slack",
		target: "Slack",
		pattern:
			/\b(?:slack|slackClient)\.|\b\w+\.(?:conversations\.(?:history|replies|list|info)|chat\.postMessage|search\.(?:messages|all))\s*\(/,
	},
	{ icon: "linkedin", target: "LinkedIn", pattern: /\blinkedin\./ },
	{ icon: "x", target: "X", pattern: /\btwitter\./ },
	{ icon: "notion", target: "Notion", pattern: /\b(?:_?notion|notionClient)\./ },
];

const REPL_TITLE_VERBS: Record<ReplToolAction, string> = {
	search: "Search",
	read: "Read from",
	create: "Create in",
	update: "Update",
	send: "Send via",
	browse: "Browse",
	reset: "Reset",
	other: "Use",
};

const MAX_REPL_TITLE_CHARS = 120;
const UNTRUSTED_FENCE_LINE_RE = /^[ \t]*<<<(?:BEGIN|END) UNTRUSTED EXTERNAL CONTENT>>>[ \t]*(?:\r?\n|$)/gm;

/** Strip quoted strings and block/line comments before inspecting REPL identifiers. */
export function replExecutableText(code: string): string {
	return code.replace(
		/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		" ",
	);
}

export function getReplToolIconKind(input: { title?: string; code?: string }): ReplToolIconKind {
	const lowerTitle = input.title?.toLowerCase() ?? "";
	const exec = replExecutableText(input.code ?? "");
	const service = REPL_SERVICES.find(({ pattern }) => pattern.test(exec));
	if (service) return service.icon;
	const isBrowser =
		exec.includes("page") ||
		exec.includes("tabs") ||
		exec.includes("openTab") ||
		exec.includes("closeTab") ||
		exec.includes("selectTab") ||
		exec.includes("listBrowserTabs") ||
		exec.includes("attachBrowserTab") ||
		exec.includes("attachActiveBrowserTab") ||
		exec.includes("snapshot") ||
		exec.includes("annotatedScreenshot");
	if (!isBrowser) return "code";
	if (lowerTitle.includes("type")) return "type";
	if (
		exec.includes("openTab") ||
		exec.includes("listBrowserTabs") ||
		exec.includes("attachBrowserTab") ||
		exec.includes("attachActiveBrowserTab")
	) {
		return "tab";
	}
	if (
		exec.includes("click") ||
		exec.includes("check") ||
		exec.includes("selectOption") ||
		exec.includes("tap")
	) {
		return "click";
	}
	if (lowerTitle.includes("scroll")) return "scroll";
	if (
		lowerTitle.includes("screenshot") ||
		lowerTitle.includes("snapshot") ||
		exec.includes("snapshot") ||
		exec.includes("screenshot") ||
		exec.includes("annotatedScreenshot")
	) {
		return "screenshot";
	}
	return "browser";
}

export function getReplToolActivity(input: {
	code?: string;
	title?: string;
	reset?: boolean;
}): ReplToolActivity {
	const code = input.code ?? "";
	if (input.reset && !code.trim()) {
		return { target: "browser session", action: "reset" };
	}
	const icon = getReplToolIconKind(input);
	const exec = replExecutableText(code);
	const services = [
		...new Set(REPL_SERVICES.filter(({ pattern }) => pattern.test(exec)).map(({ target }) => target)),
	];
	if (services.length === 0) {
		return {
			target: icon === "code" ? "code" : "the web",
			action: icon === "code" ? "other" : "browse",
		};
	}
	const target = services.length > 2 ? "apps" : services.join(" and ");
	if (services.length > 1) {
		return { target, action: "other" };
	}
	const actions = new Set<ReplToolAction>();
	for (const match of exec.matchAll(/\b([\w$]+(?:\s*\.\s*[\w$]+)+)\s*\(/g)) {
		const chain = match[1]!.replace(/\s/g, "");
		if (/^(?:console|JSON|Object|Array|Math)\./.test(chain)) continue;
		const method = chain.split(".").at(-1) ?? "";
		if (/^(?:getClient|listAccounts|listWorkspaces)$/.test(method)) continue;
		if (REPL_SERVICES.some((svc) => svc.target === target && svc.pattern.test(`${chain}(`))) {
			if (/\.search(?:\.|$)/i.test(chain)) actions.add("search");
			else if (/^(?:sendDm|sendMessage|postMessage|tweet|reply)$/.test(method)) actions.add("send");
			else if (/^(?:createPage|createDatabase|addNew|create)$/.test(method)) actions.add("create");
			else if (/^(?:updatePage|update|addFromMarkdown|append|set)$/.test(method)) actions.add("update");
			else if (/^(?:get[A-Z]\w*|list|history|replies|info|retrieve|read\w*)$/.test(method)) {
				actions.add("read");
			} else {
				actions.add("other");
			}
		} else {
			actions.add("other");
		}
	}
	return {
		target,
		action: actions.size === 1 ? [...actions][0]! : "other",
	};
}

export function replTitle(code: string, options?: { reset?: boolean }): string {
	const { target, action } = getReplToolActivity({ code, reset: options?.reset });
	if (action === "reset") return "Reset browser session";
	return target === "code" ? "Run code" : `${REPL_TITLE_VERBS[action]} ${target}`;
}

function sanitizeReplTitle(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const collapsed = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
	if (!collapsed) return undefined;
	return collapsed.length > MAX_REPL_TITLE_CHARS
		? `${collapsed.slice(0, MAX_REPL_TITLE_CHARS - 1)}…`
		: collapsed;
}

function stripUntrustedFences(value: string): string {
	return value
		.replace(UNTRUSTED_FENCE_LINE_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function browserRunView(
	baseState: AOToolState,
	args: Record<string, unknown>,
	detail: ConversationActivity["detail"],
	texts: string[],
): AOToolView {
	const resultIsError = asRecord(detail?.result).isError === true;
	const state: AOToolState = resultIsError ? "failed" : baseState;
	const code = typeof args.code === "string" ? args.code : "";
	const reset = args.reset === true;
	const label = sanitizeReplTitle(args.title) ?? replTitle(code, { reset });
	const trimmedCode = code.trim();
	const view: AOToolView = { label, state };
	if (state === "failed") {
		const rawError = detail?.error || texts.join("\n");
		const cleaned = rawError ? readableError(stripUntrustedFences(rawError)) : undefined;
		if (cleaned) view.error = cleaned;
	}
	if (trimmedCode) {
		view.text = trimmedCode;
	}
	return view;
}

function computerUseCopy(tool: string, args: Record<string, unknown>): Copy | undefined {
	switch (tool) {
		case "list_windows": {
			const app = text(args.app);
			return app
				? { running: `Looking at ${app} windows`, done: `Looked at ${app} windows`, failed: `Couldn't list ${app} windows` }
				: { running: "Looking at open windows", done: "Looked at open windows", failed: "Couldn't list windows" };
		}
		case "get_window_state":
			return { running: "Looking at a window", done: "Looked at a window", failed: "Couldn't read the window" };
		case "launch_app": {
			const app = appName(args) ?? "an app";
			return { running: `Opening ${app}`, done: `Opened ${app}`, failed: `Couldn't open ${app}` };
		}
		case "bring_to_front":
			return {
				running: "Bringing an app to the front",
				done: "Brought an app to the front",
				failed: "Couldn't bring the app to the front",
			};
		case "click": {
			const verb = args.button === "right" ? "Right-click" : Number(args.count) === 2 ? "Double-click" : "Click";
			const keys = modifierSymbols(args.modifier);
			const done = keys ? `${keys}-${verb.toLowerCase()}ed` : `${verb}ed`;
			return { running: `${done.replace(/ed$/, "ing")}`, done, failed: "Couldn't click" };
		}
		case "type_text": {
			const typed = text(args.text);
			const quoted = typed ? ` "${shorten(typed)}"` : "";
			return { running: `Typing${quoted}`, done: `Typed${quoted}`, failed: "Couldn't type" };
		}
		case "press_key": {
			const key = keyLabel(args.key, args.modifiers);
			return key
				? { running: `Pressing ${key}`, done: `Pressed ${key}`, failed: `Couldn't press ${key}` }
				: { running: "Pressing a key", done: "Pressed a key", failed: "Couldn't press the key" };
		}
		case "run_steps": {
			const count = Array.isArray(args.steps) ? args.steps.length : 0;
			const app = text(args.app);
			const actions = count > 0 ? plural(count, "action") : "actions";
			const where = app ? ` in ${app}` : "";
			return { running: `Taking ${actions}${where}`, done: `Took ${actions}${where}`, failed: `Stopped${where}` };
		}
		default:
			return undefined;
	}
}

function appName(args: Record<string, unknown>): string | undefined {
	const name = text(args.name);
	if (name) return name.replace(/\/+$/, "").split("/").pop()?.replace(/\.app$/i, "") || name;
	return text(args.bundle_id);
}

const MODIFIER_SYMBOLS: Record<string, string> = {
	cmd: "⌘", command: "⌘", shift: "⇧", option: "⌥", alt: "⌥", ctrl: "⌃", control: "⌃", fn: "fn ",
};

function modifierSymbols(value: unknown): string {
	if (!Array.isArray(value)) return "";
	return value.map((key) => MODIFIER_SYMBOLS[String(key).toLowerCase()] ?? "").join("").trim();
}

const KEY_NAMES: Record<string, string> = {
	return: "Return", enter: "Return", tab: "Tab", escape: "Esc", esc: "Esc", space: "Space",
	delete: "Delete", backspace: "Delete", home: "Home", end: "End", pageup: "Page Up", pagedown: "Page Down",
	up: "↑", down: "↓", left: "←", right: "→",
};

function keyLabel(key: unknown, modifiers: unknown): string | undefined {
	const name = text(key);
	if (!name) return undefined;
	const lower = name.toLowerCase();
	const shown = KEY_NAMES[lower] ?? (name.length === 1 ? name.toUpperCase() : /^f\d{1,2}$/.test(lower) ? name.toUpperCase() : name);
	return `${modifierSymbols(modifiers)}${shown}`;
}

function shorten(value: string): string {
	const line = value.replace(/\s+/g, " ").trim();
	return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface PageCheckReport {
	consoleMessages: { level: string; text: string }[];
	missingImages: string[];
}

function parsePageCheckReport(value: string): PageCheckReport | undefined {
	if (!value.startsWith("{")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return undefined;
	}
	const record = asRecord(parsed);
	if (typeof record.width !== "number" || typeof record.contentHeight !== "number") return undefined;
	const consoleMessages = Array.isArray(record.consoleMessages)
		? record.consoleMessages.flatMap((message) => {
				const entry = asRecord(message);
				return typeof entry.text === "string"
					? [{ level: typeof entry.level === "string" ? entry.level : "log", text: entry.text }]
					: [];
			})
		: [];
	const missingImages = Array.isArray(record.missingImages)
		? record.missingImages.filter((path): path is string => typeof path === "string")
		: [];
	return { consoleMessages, missingImages };
}
