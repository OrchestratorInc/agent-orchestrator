// Which windows a Cloud session's step acts in, and what it acts on there,
// read on the lending computer. The daemon accepts a window in several forms
// (backend/internal/service/computeruse/actions.go and observe.go): pid and
// window_id, a target, run_steps' batch window and its observe read, and an
// element token from an earlier read. A form the lender didn't look at would
// be a way out of the apps the person allowed, so every form is read here,
// and the forms the lender can't check against a grant are refused.

/** The tools a Cloud session may call on a lent screen. */
export const LEND_TOOLS = new Set([
	"list_windows", "launch_app", "bring_to_front", "get_window_state",
	"click", "double_click", "right_click", "set_value", "type_text",
	"press_key", "hotkey", "scroll", "drag", "run_steps",
]);

const CLICK_TOOLS = new Set(["click", "double_click", "right_click"]);
const TEXT_TOOLS = new Set(["type_text", "set_value"]);

// run_steps step names, as the daemon's batchTool reads them.
const STEP_KEYS = new Set(["tool", "args", "wait_for", "expect", "timeout_ms"]);
const STEP_ALIASES: Record<string, string> = { press: "press_key", key: "press_key", keypress: "press_key", type: "type_text", set: "set_value", triple_click: "click" };
const KEY_STEPS = new Set(["return", "enter", "tab", "escape", "esc", "space", "backspace", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]);
const PRESS_TARGETS = ["element_token", "element_index", "role", "name", "label", "x"];
/** Steps a batch may take: actions in its window and reads of it. */
const STEP_TOOLS = new Set(["click", "double_click", "right_click", "set_value", "type_text", "press_key", "hotkey", "scroll", "drag", "get_window_state", "verify_state"]);

/** Arguments that pick a window by app name or title: not checkable against a grant. */
const NAMED_WINDOW_KEYS = ["app", "window", "window_title", "bundle_id"];

export class ScopeRefusal extends Error {
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

export type WindowRef = { pid?: string; windowId?: string };

/** One action of a call: the call itself, or one run_steps step. */
export type LendAction = {
	tool: string;
	args: Record<string, unknown>;
	/** The window the action names, its own or its batch's. */
	window?: WindowRef;
	token?: string;
	index?: number;
};

export type CallPlan = {
	actions: LendAction[];
	/** Every window the call names anywhere, including run_steps' observe. */
	windows: WindowRef[];
	/** Snapshot IDs of the element tokens the call uses. */
	tokens: string[];
};

const record = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const id = (value: unknown): string | undefined =>
	typeof value === "number" || (typeof value === "string" && value.trim()) ? String(value).trim() : undefined;

const isSet = (args: Record<string, unknown>, key: string) => args[key] !== undefined && args[key] !== null;

/** The snapshot an element token belongs to ("s12:4" → "s12"). */
export function tokenSnapshot(token: string): string | undefined {
	const [snapshot, index] = token.split(":");
	return snapshot && index !== undefined ? snapshot : undefined;
}

/**
 * The window one set of arguments names. A target and a top-level pid that
 * disagree are refused: which one the driver picks isn't the lender's to guess.
 */
function windowOf(args: Record<string, unknown>, where: string): WindowRef | undefined {
	for (const key of NAMED_WINDOW_KEYS) {
		if (isSet(args, key)) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: name windows by pid and window_id, not ${key}.`);
	}
	const target = record(args.target);
	if (args.scope === "desktop" || target.kind === "desktop") {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: steps act in one window, never the whole screen.`);
	}
	for (const key of NAMED_WINDOW_KEYS) {
		if (isSet(target, key)) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: name windows by pid and window_id, not ${key}.`);
	}
	const pids = [id(args.pid), id(target.pid)].filter((value): value is string => !!value);
	const windowIds = [id(args.window_id), id(target.window_id)].filter((value): value is string => !!value);
	if (new Set(pids).size > 1 || new Set(windowIds).size > 1) {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: the pid or window_id in target differs from the one beside it.`);
	}
	if (!pids.length && !windowIds.length) return undefined;
	return { pid: pids[0], windowId: windowIds[0] };
}

/** An element argument, in args or its target; refused when the two disagree. */
function elementArg(args: Record<string, unknown>, key: string, where: string): unknown {
	const values = [args[key], record(args.target)[key]].filter((value) => value !== undefined && value !== null);
	if (new Set(values.map((value) => String(value).trim())).size > 1) {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: the ${key} in target differs from the one beside it.`);
	}
	return values[0];
}

function tokenOf(args: Record<string, unknown>, where: string): string | undefined {
	const token = elementArg(args, "element_token", where);
	return typeof token === "string" && token.trim() ? token.trim() : undefined;
}

function indexOf(args: Record<string, unknown>, where: string): number | undefined {
	const value = elementArg(args, "element_index", where);
	const index = typeof value === "string" ? Number(value) : value;
	return typeof index === "number" && Number.isInteger(index) ? index : undefined;
}

/** What a click says about its element when it finds it by role or name; one with no role counts as a button. */
export function namedElement(args: Record<string, unknown>): ElementInfo {
	const given = [args, record(args.target)];
	const text = (keys: string[]) => given.flatMap((item) => keys.map((key) => item[key])).filter((value) => typeof value === "string" && value).join(" ");
	return { role: text(["role"]) || "button", label: text(["name", "label", "title", "text"]) };
}

/** A second way of pointing at an element beside its token or index, which the driver might follow instead. */
export function otherSelector(action: LendAction): string | undefined {
	if (action.token && action.index !== undefined && Number(action.token.split(":")[1]) !== action.index) return "element_index";
	const clicksElement = CLICK_TOOLS.has(action.tool) && (action.token || action.index !== undefined);
	if (!TEXT_TOOLS.has(action.tool) && !clicksElement) return undefined;
	const given = [action.args, record(action.args.target)];
	return ["role", "name", "label", "title", "x", "y"].find((key) => given.some((item) => isSet(item, key)));
}

/** A run_steps step's tool and arguments, written {tool, args} or {<tool>: args}. */
function stepAction(step: Record<string, unknown>): { name: string; args: Record<string, unknown> } {
	if (typeof step.tool === "string") return { name: step.tool, args: record(step.args) };
	for (const [key, value] of Object.entries(step)) {
		if (STEP_KEYS.has(key)) continue;
		if (value && typeof value === "object" && !Array.isArray(value)) return { name: key, args: value as Record<string, unknown> };
	}
	return { name: "", args: {} };
}

/** The tool a step runs as, after the driver's rewrites, with its key named. */
function stepTool(name: string, args: Record<string, unknown>): { tool: string; args: Record<string, unknown> } {
	const lower = name.toLowerCase();
	if (name === "press" && !isSet(args, "key") && PRESS_TARGETS.some((key) => isSet(args, key))) return { tool: "click", args };
	if (STEP_ALIASES[lower]) return { tool: STEP_ALIASES[lower], args };
	if (KEY_STEPS.has(lower)) return { tool: "press_key", args: { ...args, key: lower } };
	return { tool: name, args };
}

/** A run_steps batch's steps, each as the tool it runs as. */
export function batchSteps(args: Record<string, unknown>): { tool: string; args: Record<string, unknown> }[] {
	const steps = Array.isArray(args.steps) ? args.steps : [];
	return steps.flatMap((raw) => {
		const { name, args: given } = stepAction(record(raw));
		return name ? [stepTool(name, given)] : [];
	});
}

/** Reads every window and element a call names, refusing forms the lender can't check. */
export function planCall(tool: string, args: Record<string, unknown>): CallPlan {
	if (!LEND_TOOLS.has(tool)) {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${tool} isn't offered on a lent screen. Use one of: ${[...LEND_TOOLS].join(", ")}.`);
	}
	if (tool === "list_windows" || tool === "launch_app") return { actions: [], windows: [], tokens: [] };
	const windows: WindowRef[] = [];
	const tokens: string[] = [];
	const addToken = (token: string, where: string) => {
		const snapshot = tokenSnapshot(token);
		if (!snapshot) throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: ${token} isn't an element_token from a window read.`);
		tokens.push(snapshot);
	};
	/** Adds every window and element named inside a value: a condition can be a list, or nested. */
	const addNamedIn = (value: unknown, where: string) => {
		if (!value || typeof value !== "object") return;
		if (!Array.isArray(value)) {
			const own = windowOf(record(value), where);
			if (own) windows.push(own);
			const token = tokenOf(record(value), where);
			if (token) addToken(token, where);
		}
		for (const item of Object.values(value)) addNamedIn(item, where);
	};
	const action = (stepName: string, stepArgs: Record<string, unknown>, batch: WindowRef | undefined, where: string): LendAction => {
		const own = windowOf(stepArgs, where);
		if (own) windows.push(own);
		const token = tokenOf(stepArgs, where);
		if (token) addToken(token, where);
		for (const value of Object.values(stepArgs)) addNamedIn(value, where);
		const window = own ?? batch;
		if (!window && !token) {
			throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: name the window's pid and window_id (from list_windows), or an element_token from get_window_state.`);
		}
		return { tool: stepName, args: stepArgs, window, token, index: indexOf(stepArgs, where) };
	};
	if (tool !== "run_steps") return { actions: [action(tool, args, undefined, tool)], windows, tokens };

	if (args.foreground_fallback !== undefined && args.foreground_fallback !== false) {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "run_steps: foreground input isn't sent on a lent screen.");
	}
	const batch = windowOf(args, "run_steps");
	if (batch) windows.push(batch);
	for (const [key, value] of Object.entries(args)) if (key !== "steps") addNamedIn(value, `run_steps ${key}`);
	const steps = Array.isArray(args.steps) ? args.steps : [];
	const actions = steps.flatMap((raw, index) => {
		const step = record(raw);
		for (const key of ["wait_for", "expect"]) addNamedIn(step[key], `run_steps step ${index + 1} ${key}`);
		const others = Object.keys(step).filter((key) => !STEP_KEYS.has(key));
		if (others.length > (typeof step.tool === "string" ? 0 : 1) || others.some((key) => record(step[key]) !== step[key])) {
			throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `run_steps step ${index + 1}: write one action per step, as {"tool": "click", "args": {…}}.`);
		}
		const { name, args: given } = stepAction(step);
		if (!name) return [];
		const { tool: runsAs, args: stepArgs } = stepTool(name, given);
		const where = `run_steps step ${index + 1} (${name})`;
		if (KEY_STEPS.has(name.toLowerCase()) && ["key", "keys"].some((key) => isSet(given, key))) {
			throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: the step's name is the key it presses; don't also give one in key or keys.`);
		}
		if (!STEP_TOOLS.has(runsAs)) {
			throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", `${where}: a step on a lent screen is one of ${[...STEP_TOOLS].join(", ")}.`);
		}
		return [action(runsAs, stepArgs, batch, where)];
	});
	if (!windows.length && !tokens.length) {
		throw new ScopeRefusal("LOCAL_OUT_OF_SCOPE", "run_steps: name the window's pid and window_id (from list_windows).");
	}
	return { actions, windows, tokens };
}

// ── What a window's elements are, from the reads the session took ─────────

export type ElementInfo = { role: string; label: string };

export type Snapshot = { pid: string; windowId: string; elements?: Map<number, ElementInfo> };

const TREE_LINE = /^\s*[-+~*]?\s*\[(\d+)\]\s+(\S+)(.*)$/;

/** Elements of a get_window_state read: its `elements` list or its tree_markdown lines. */
export function parseElements(state: Record<string, unknown>): Map<number, ElementInfo> | undefined {
	if (Array.isArray(state.elements)) {
		const elements = new Map<number, ElementInfo>();
		for (const raw of state.elements) {
			const element = record(raw);
			const index = Number(element.element_index);
			if (!Number.isInteger(index)) continue;
			const label = ["label", "title", "name", "identifier", "description", "placeholder"]
				.map((key) => element[key]).filter((value): value is string => typeof value === "string" && !!value).join(" ");
			elements.set(index, { role: [element.role, element.subrole].filter((value) => typeof value === "string" && value).join(" "), label });
		}
		return elements;
	}
	const text = typeof state.tree_markdown === "string" ? state.tree_markdown : typeof state.tree_diff === "string" ? state.tree_diff : undefined;
	if (text === undefined) return undefined;
	const elements = new Map<number, ElementInfo>();
	for (const line of text.split("\n")) {
		const match = TREE_LINE.exec(line);
		if (!match) continue;
		const rest = match[3];
		// The label is the quoted title, the parenthesised value and the id;
		// the actions list and other attributes aren't.
		const parts = [...rest.matchAll(/"((?:[^"\\]|\\.)*)"|\(([^)]*)\)|\bid=(\S+)/g)].map((part) => part[1] ?? part[2] ?? part[3] ?? "");
		elements.set(Number(match[1]), { role: match[2], label: parts.join(" ") });
	}
	return elements;
}

/** Window reads anywhere in a step's result: a get_window_state result or an observation. */
export function readsIn(result: unknown, depth = 0): Record<string, unknown>[] {
	if (depth > 4 || !result || typeof result !== "object") return [];
	if (Array.isArray(result)) return result.flatMap((item) => readsIn(item, depth + 1));
	const value = result as Record<string, unknown>;
	const own = typeof value.snapshot_id === "string" && id(value.pid) && id(value.window_id) ? [value] : [];
	return [...own, ...Object.entries(value)
		.filter(([key]) => key !== "elements" && key !== "windows")
		.flatMap(([, item]) => readsIn(item, depth + 1))];
}

const SECRET_LABEL = /\b(pass(word|code|phrase)?|pin|one[- ]?time|otp|2fa|verification code|security code|auth(entication)? code|cvv|cvc|card number)\b/i;

/** A field the agent must never type into: a password, PIN or one-time code. */
export function isSecretField(element: ElementInfo): boolean {
	return /securetextfield/i.test(element.role) || (/text(field|area)|combobox|searchfield/i.test(element.role) && SECRET_LABEL.test(element.label));
}

const CONSEQUENTIAL_LABEL = /\b(send|pay|buy|purchase|order|check ?out|delete|remove|erase|trash|submit|post|publish|transfer|confirm|approve|accept|sign|merge|deploy|share|invite|unsubscribe|reply all)\b/i;

/** A button whose click sends, pays for, deletes or publishes something. */
export function consequentialLabel(element: ElementInfo): string | undefined {
	if (!/button|link|menuitem/i.test(element.role)) return undefined;
	return CONSEQUENTIAL_LABEL.test(element.label) ? element.label.trim().slice(0, 80) : undefined;
}

export { CLICK_TOOLS, TEXT_TOOLS, id as windowIdOf };
