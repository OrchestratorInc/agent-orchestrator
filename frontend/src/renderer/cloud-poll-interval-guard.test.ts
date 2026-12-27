// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A cloud query's refetchInterval reads the control plane on a timer in every
 * running app, all day. Each one goes through cloudPoll() (lib/cloud-poll):
 * no read while nobody can see the app, at most one every 2 minutes while
 * idle, and at most one every 30 s otherwise, +-20%. Its interval is at least
 * 30 s, unless the person waits on what it reads (userDriven) or it renews
 * something that lapses (lease): those say why in ALLOWED, as does one that
 * goes on while nobody can see the app (whileAway). Prefer a stream, or
 * a slower timer with a refetch after the action.
 *
 * A cloud query is a query object with a refetchInterval whose queryKey names
 * cloud or a control plane base URL, or whose queryFn names cloud; without a
 * queryKey, one that spreads options that name them. Its
 * interval is followed through literals, constants (here or imported),
 * conditionals and the functions that return it. A path this test cannot
 * follow counts as not paced; an interval it cannot read is left to
 * cloudPoll's floor.
 *
 * A setInterval in a file that uses the control plane client skips its beat
 * while cloudReadsPaused(), or TIMERS says why it reads nothing there.
 */

const ROOT = path.resolve(process.cwd(), "src/renderer");

/**
 * `<file>#<queryKey head>` -> why it may poll faster than every 30 s
 * (userDriven) or on its own time (lease).
 */
const ALLOWED: Record<string, string> = {
	"components/CloudProjectSetup.tsx#cloud-github-installations": "Every 2.5 s only while a GitHub installation the person just connected syncs, and 15 s while the person is in the setup with its window focused; 30 s otherwise.",
	"components/chat/CloudSessionChatSurface.tsx#cloud-chat-events": "Every second only while the chat's stream is down: the poll stands in for the push in a chat someone has open.",
	"components/chat/useCloudChatControls.ts#cloud-chat-branches": "Retries every 5 s only after a failed read the chat waits on; otherwise it does not poll.",
	"hooks/useCloudArtifacts.ts#cloudArtifactAccessQueryKey": "Lease: renews artifact access shortly before it expires, about once per access lifetime.",
	"hooks/useCloudBilling.ts#cloudBillingQueryKey": "Every 5 s only until a Checkout or Portal visit the person started completes.",
	"hooks/useCloudReviewerConversation.ts#queryKey": "Every second only while a reviewer conversation is open: the poll stands in for a push it does not have yet.",
	"hooks/useCloudSubagents.ts#eventsKey": "Every second only while a subagent someone is reading works or waits for an answer: the poll stands in for a push it does not have yet; 30 s otherwise.",
	"hooks/useCloudSubagents.ts#cloudSubagentsQueryKey": "Every 2 s only while a subagent of the open chat works or waits for an answer: the poll stands in for a push it does not have yet; 30 s otherwise.",
	"hooks/useCompute.ts#computeConnectionsQueryKey": "Every 3 s only while a compute connection an admin started is being prepared.",
	"hooks/useProjectBot.ts#ensure-chat": "Every 2 s only while the person waits for a project chat to become ready.",
	"hooks/useSessionInterfaceTransition.ts#sessionInterfaceTransitionQueryKey": "Budgeted backoff only while a session switches interface at the person's request.",
	"hooks/useWorkspaceQuery.ts#cloud-session": "Every 5 s only while a session the list does not show yet starts or wakes; 30 s otherwise.",
};

/** `<file>#<queryKey head>` -> why a path of it reads the local daemon or a remote host, not the control plane. */
const DAEMON_PATHS: Record<string, string> = {
	"components/cloud-suggestions/CloudSuggestionsHost.tsx#agentRequestsQueryKey": "Reads the local daemon's agent requests; its key only names the Cloud suggestions feature.",
	"components/bots/bot-ops.tsx#routinesKey": "One query for local and Cloud projects: a local project's routines are read from its daemon; a Cloud one goes through cloudPoll.",
	"hooks/useOrchestratorFollowUps.ts#key": "One query for local and Cloud projects: a local project's reminders are read from its daemon; Cloud ones go through cloudPoll.",
	"hooks/useProjectBot.ts#ensure-chat": "One query for local and Cloud projects: a local project's chat is started by its daemon; a Cloud one goes through cloudPoll.",
	"hooks/useBotLastMessage.ts#queryKey": "One query for local and Cloud bots: a local bot's chat is read from its daemon; a Cloud one goes through cloudPoll.",
	"hooks/useSessionScmSummary.ts#read": "One query for local and Cloud sessions: a local session's pull requests are read from its daemon; a Cloud one goes through cloudPoll.",
	"hooks/useSessionInterfaceTransition.ts#sessionInterfaceTransitionQueryKey": "One query for local and Cloud sessions: a local switch is read from the daemon; a Cloud one goes through cloudPoll.",
};

/** `<file>#<enclosing function>` -> why a setInterval in a file that uses the control plane client reads nothing from it. */
const TIMERS: Record<string, string> = {
	"components/SessionInspector.tsx#useNowWhile": "Ticks a clock on screen while a review runs; it reads nothing.",
	"components/TerminalPane.tsx#TerminalBootStatus": "Animates the boot spinner; it reads nothing.",
	"components/cloud-suggestions/CloudSuggestionsHost.tsx#CloudSuggestionsHost": "Evaluates suggestion rules on what this computer already holds.",
	"hooks/useRemoteHosts.ts#useRemoteHosts": "Reconnects saved hosts that are offline; the account's machines are read on a cloud ticker.",
};

type Values = number[] | undefined;

interface PaceCall {
	/** Every interval the call's base can take; undefined when it cannot be read. */
	base: Values;
	/** It passes userDriven or lease, or options this test cannot read. */
	relaxed: boolean;
}

interface Pacing {
	/** Some path polls without cloudPoll, or this test cannot follow it. */
	unpaced: boolean;
	calls: PaceCall[];
}

interface Poller extends Pacing {
	id: string;
	line: number;
}

interface Timer {
	id: string;
	line: number;
	/** Its callback skips while cloudReadsPaused(). */
	paused: boolean;
}

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "test" || entry.name === "__mocks__" ? [] : sourceFiles(full);
		return /\.tsx?$/.test(entry.name) && !/\.(?:test|spec|fakes)\.tsx?$|\.d\.ts$/.test(entry.name) ? [full] : [];
	});
}

const parsed = new Map<string, ts.SourceFile>();
function parse(file: string): ts.SourceFile {
	let source = parsed.get(file);
	if (!source) {
		source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
		parsed.set(file, source);
	}
	return source;
}

function resolveModule(from: ts.SourceFile, specifier: string): ts.SourceFile | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const base = path.resolve(path.dirname(from.fileName), specifier);
	const file = [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find(existsSync);
	return file ? parse(file) : undefined;
}

/** The expression or function a name stands for in a file, following relative imports and re-exports. */
function definition(source: ts.SourceFile, name: string, depth = 0): { node: ts.Node; source: ts.SourceFile } | undefined {
	let found: ts.Node | undefined;
	const elsewhere: string[] = [];
	const visit = (node: ts.Node): void => {
		if (found) return;
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) found = node.initializer;
		else if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
		else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
			if (node.importClause.namedBindings.elements.some((element) => element.name.text === name)) elsewhere.push(node.moduleSpecifier.text);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements.some((element) => element.name.text === name) : true;
			if (named) elsewhere.push(node.moduleSpecifier.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	if (found) return { node: found, source };
	if (depth > 4) return undefined;
	for (const specifier of elsewhere) {
		const module = resolveModule(source, specifier);
		const result = module && definition(module, name, depth + 1);
		if (result) return result;
	}
	return undefined;
}

function union(...parts: Values[]): Values {
	if (parts.some((part) => part === undefined)) return undefined;
	return parts.flat() as number[];
}

function isWrapper(node: ts.Node): node is ts.ParenthesizedExpression | ts.AsExpression | ts.SatisfiesExpression | ts.NonNullExpression {
	return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);
}

function isFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration {
	return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
}

/** What each `return` in a function body gives, skipping nested functions. */
function returnsOf<T>(body: ts.Block, read: (node: ts.Node) => T, nothing: T): T[] {
	const returns: T[] = [];
	const visit = (child: ts.Node): void => {
		if (ts.isFunctionLike(child)) return;
		if (ts.isReturnStatement(child)) returns.push(child.expression ? read(child.expression) : nothing);
		ts.forEachChild(child, visit);
	};
	ts.forEachChild(body, visit);
	return returns;
}

/** Every interval an expression can give, in milliseconds; [] when it never polls. */
function intervals(node: ts.Node, source: ts.SourceFile, trail: Set<ts.Node> = new Set()): Values {
	// Only a definition that leads back to itself is unreadable; one used twice is not.
	if (trail.has(node)) return undefined;
	trail.add(node);
	try {
		return intervalsOf(node, source, (child, from = source) => intervals(child, from, trail));
	} finally {
		trail.delete(node);
	}
}

function intervalsOf(node: ts.Node, source: ts.SourceFile, next: (child: ts.Node, from?: ts.SourceFile) => Values): Values {
	if (ts.isNumericLiteral(node)) return [Number(node.text.replace(/_/g, ""))];
	if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return [];
	if (ts.isIdentifier(node) && node.text === "undefined") return [];
	if (isWrapper(node)) return next(node.expression);
	if (ts.isConditionalExpression(node)) return union(next(node.whenTrue), next(node.whenFalse));
	if (ts.isBinaryExpression(node)) {
		const operator = node.operatorToken.kind;
		if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken) return union(next(node.left), next(node.right));
		if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return union([], next(node.right));
		const left = next(node.left);
		const right = next(node.right);
		if (left?.length !== 1 || right?.length !== 1) return undefined;
		const [a, b] = [left[0]!, right[0]!];
		if (operator === ts.SyntaxKind.AsteriskToken) return [a * b];
		if (operator === ts.SyntaxKind.PlusToken) return [a + b];
		if (operator === ts.SyntaxKind.MinusToken) return [a - b];
		if (operator === ts.SyntaxKind.SlashToken) return [a / b];
		return undefined;
	}
	if (ts.isIdentifier(node)) {
		const found = definition(source, node.text);
		return found ? next(found.node, found.source) : undefined;
	}
	if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
		// A constant object: `POLL.fast`.
		const found = definition(source, node.expression.text);
		if (found && ts.isObjectLiteralExpression(found.node)) {
			const property = found.node.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText(found.source) === node.name.text);
			return property && ts.isPropertyAssignment(property) ? next(property.initializer, found.source) : undefined;
		}
		return undefined;
	}
	if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
		const found = definition(source, node.expression.text);
		return found ? next(found.node, found.source) : undefined;
	}
	if (isFunction(node)) {
		if (!node.body) return undefined;
		if (!ts.isBlock(node.body)) return next(node.body);
		const returns = returnsOf<Values>(node.body, next, []);
		return returns.length === 0 ? undefined : union(...returns);
	}
	return undefined;
}

const NEVER: Pacing = { unpaced: false, calls: [] };
const UNPACED: Pacing = { unpaced: true, calls: [] };

function merge(...parts: Pacing[]): Pacing {
	return { unpaced: parts.some((part) => part.unpaced), calls: parts.flatMap((part) => part.calls) };
}

/** Whether options passed to cloudPoll relax its pace (userDriven, lease, whileAway), or cannot be read. */
function relaxes(node: ts.Expression | undefined, source: ts.SourceFile): boolean {
	if (!node) return false;
	let options: ts.Node = node;
	while (isWrapper(options)) options = options.expression;
	if (ts.isIdentifier(options)) options = definition(source, options.text)?.node ?? options;
	if (!ts.isObjectLiteralExpression(options)) return true;
	return options.properties.some((item) => {
		if (ts.isSpreadAssignment(item)) return true;
		const name = item.name?.getText();
		if (name !== "userDriven" && name !== "lease" && name !== "whileAway") return false;
		return !(ts.isPropertyAssignment(item) && item.initializer.kind === ts.SyntaxKind.FalseKeyword);
	});
}

/** How an interval expression polls: whether some path skips cloudPoll, and the cloudPoll calls it makes. */
function pacing(node: ts.Node, source: ts.SourceFile, trail: Set<ts.Node> = new Set()): Pacing {
	if (trail.has(node)) return UNPACED;
	trail.add(node);
	try {
		return pacingOf(node, source, (child, from = source) => pacing(child, from, trail));
	} finally {
		trail.delete(node);
	}
}

function pacingOf(node: ts.Node, source: ts.SourceFile, next: (child: ts.Node, from?: ts.SourceFile) => Pacing): Pacing {
	if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, "")) > 0 ? UNPACED : NEVER;
	if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return NEVER;
	if (ts.isIdentifier(node) && node.text === "undefined") return NEVER;
	if (isWrapper(node)) return next(node.expression);
	if (ts.isConditionalExpression(node)) return merge(next(node.whenTrue), next(node.whenFalse));
	if (ts.isBinaryExpression(node)) {
		const operator = node.operatorToken.kind;
		if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken) return merge(next(node.left), next(node.right));
		if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return next(node.right);
		return UNPACED;
	}
	if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "cloudPoll") {
		const [, base, options] = node.arguments;
		return { unpaced: false, calls: [{ base: base ? intervals(base, source) : [], relaxed: relaxes(options, source) }] };
	}
	if (ts.isIdentifier(node) || (ts.isCallExpression(node) && ts.isIdentifier(node.expression))) {
		const name = ts.isIdentifier(node) ? node.text : (node.expression as ts.Identifier).text;
		const found = definition(source, name);
		return found ? next(found.node, found.source) : UNPACED;
	}
	if (isFunction(node)) {
		if (!node.body) return UNPACED;
		if (!ts.isBlock(node.body)) return next(node.body);
		const returns = returnsOf<Pacing>(node.body, next, NEVER);
		return returns.length === 0 ? UNPACED : merge(...returns);
	}
	return UNPACED;
}

/** The first element of a query key, as written: `"cloud-chat-events"`, `cloudBillingQueryKey`, `queryKey`. */
function keyHead(key: ts.Expression | undefined, source: ts.SourceFile): string {
	if (!key) return "?";
	let head: ts.Node = key;
	while (ts.isAsExpression(head) || ts.isParenthesizedExpression(head) || ts.isSatisfiesExpression(head)) head = head.expression;
	if (ts.isArrayLiteralExpression(head)) head = head.elements[0] ?? head;
	if (ts.isSpreadElement(head)) head = head.expression;
	if (ts.isCallExpression(head)) head = head.expression;
	if (ts.isStringLiteralLike(head)) return head.text;
	return head.getText(source);
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
	for (const item of object.properties) {
		if (ts.isPropertyAssignment(item) && item.name.getText() === name) return item.initializer;
		if (ts.isShorthandPropertyAssignment(item) && item.name.text === name) return item.name;
		if (ts.isMethodDeclaration(item) && item.name.getText() === name) return item as unknown as ts.Expression;
	}
	return undefined;
}

function relativePath(file: string): string {
	return path.relative(ROOT, file).split(path.sep).join("/");
}

function lineOf(node: ts.Node, source: ts.SourceFile): number {
	return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function cloudPollers(): Poller[] {
	const pollers: Poller[] = [];
	for (const file of sourceFiles(ROOT)) {
		if (!readFileSync(file, "utf8").includes("refetchInterval")) continue;
		const source = parse(file);
		const relative = relativePath(file);
		const visit = (node: ts.Node): void => {
			if (ts.isObjectLiteralExpression(node)) {
				const interval = property(node, "refetchInterval");
				if (interval) {
					const key = property(node, "queryKey");
					const queryFn = property(node, "queryFn");
					// Without a key of its own it takes one from the options it spreads.
					const spread = key ? undefined : node.properties.find(ts.isSpreadAssignment)?.expression;
					const from = key ?? spread;
					const named = from && ts.isIdentifier(from) ? definition(source, from.text) : undefined;
					const keyText = named ? named.node.getText(named.source) : (from?.getText(source) ?? "");
					const cloud = /cloud|baseUrl/i.test(keyText) || (queryFn !== undefined && /cloud/i.test(queryFn.getText(source)));
					if (cloud) pollers.push({ id: `${relative}#${spread && ts.isIdentifier(spread) ? spread.text : keyHead(key, source)}`, line: lineOf(interval, source), ...pacing(interval, source) });
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return pollers;
}

/** A file that calls the control plane: it takes the client, or syncs the account's machines. */
const USES_CLOUD = /\buseCloudCp\b|\bsyncAccountHosts\b|from "[./]*(?:lib\/)?cloud-cp(?:\/[a-z-]+)?"/;

/** The name of the component or hook a node sits in. */
function enclosingName(node: ts.Node): string {
	for (let current = node.parent; current; current = current.parent) {
		if ((ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current)) && current.name) return current.name.text;
		if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
			const name = current.parent.name.text;
			// A hook's inner callbacks (`const beat = () => ...`) name the hook, not themselves.
			if (/^(?:use[A-Z]|[A-Z])/.test(name)) return name;
		}
	}
	return "?";
}

/** The text a callback runs: its own, and the functions it names in the same file. */
function callbackText(node: ts.Node, source: ts.SourceFile, seen: Set<string> = new Set()): string {
	let text = node.getText(source);
	const names = new Set<string>();
	const collect = (child: ts.Node): void => {
		if (ts.isIdentifier(child)) names.add(child.text);
		ts.forEachChild(child, collect);
	};
	if (ts.isIdentifier(node)) names.add(node.text);
	collect(node);
	for (const name of names) {
		if (seen.has(name)) continue;
		seen.add(name);
		const found = definition(source, name);
		if (found && found.source === source && isFunction(found.node)) text += `\n${callbackText(found.node, source, seen)}`;
	}
	return text;
}

function cloudTimers(): Timer[] {
	const timers: Timer[] = [];
	for (const file of sourceFiles(ROOT)) {
		const text = readFileSync(file, "utf8");
		if (!text.includes("setInterval(") || !USES_CLOUD.test(text)) continue;
		const source = parse(file);
		const relative = relativePath(file);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node)) {
				const callee = node.expression;
				const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
				const callback = node.arguments[0];
				if (name === "setInterval" && callback) {
					timers.push({
						id: `${relative}#${enclosingName(node)}`,
						line: lineOf(node, source),
						paused: /\bcloudReadsPaused\(/.test(callbackText(callback, source)),
					});
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return timers;
}

function cloudPollMin(): number {
	const source = parse(path.join(ROOT, "lib/cloud-poll.ts"));
	const found = definition(source, "CLOUD_POLL_MIN_MS");
	const values = found && intervals(found.node, found.source);
	if (values?.length !== 1) throw new Error("CLOUD_POLL_MIN_MS is not a constant");
	return values[0]!;
}

describe("cloud query poll intervals", () => {
	const pollers = cloudPollers();
	const MIN_MS = cloudPollMin();

	it("finds the cloud queries it guards", () => {
		// The scan reads real code; an empty result means it stopped seeing it.
		expect(pollers.length).toBeGreaterThan(20);
		expect(pollers.map((poller) => poller.id)).toContain("hooks/useWorkspaceQuery.ts#sharedCloudWorkspacesQueryKey");
		expect(MIN_MS).toBe(30_000);
	});

	it("paces every cloud query, so none reads while nobody can see the app", () => {
		const unpaced = pollers
			.filter((poller) => poller.unpaced && !Object.hasOwn(DAEMON_PATHS, poller.id))
			.map((poller) => `${poller.id} (line ${poller.line})`);
		expect(unpaced, "Return cloudPoll(query, ...) from refetchInterval on every path that polls (lib/cloud-poll)").toEqual([]);
	});

	it("reads the control plane no faster than every 30 s without a reason", () => {
		const fast = pollers.flatMap((poller) => poller.calls
			.filter((call) => !call.relaxed && call.base?.some((ms) => ms > 0 && ms < MIN_MS))
			.map((call) => `${poller.id} (line ${poller.line}): ${Math.min(...call.base!.filter((ms) => ms > 0))} ms`));
		expect(fast, "Use a stream or an interval of at least 30 s").toEqual([]);
		const relaxed = pollers
			.filter((poller) => poller.calls.some((call) => call.relaxed) && !Object.hasOwn(ALLOWED, poller.id))
			.map((poller) => `${poller.id} (line ${poller.line})`);
		expect(relaxed, "userDriven, lease or whileAway needs an ALLOWED entry that says why").toEqual([]);
	});

	it("lists only cloud queries that still need their reason", () => {
		const relaxed = new Set(pollers.filter((poller) => poller.calls.some((call) => call.relaxed)).map((poller) => poller.id));
		expect(Object.keys(ALLOWED).filter((id) => !relaxed.has(id)), "Remove ALLOWED entries that no longer apply").toEqual([]);
		const local = new Set(pollers.filter((poller) => poller.unpaced).map((poller) => poller.id));
		expect(Object.keys(DAEMON_PATHS).filter((id) => !local.has(id)), "Remove DAEMON_PATHS entries that no longer apply").toEqual([]);
		for (const [id, reason] of [...Object.entries(ALLOWED), ...Object.entries(DAEMON_PATHS), ...Object.entries(TIMERS)]) expect(reason.length, id).toBeGreaterThan(20);
	});

	it("pauses every timer in a file that uses the control plane while nobody can see the app", () => {
		const timers = cloudTimers();
		expect(timers.length).toBeGreaterThan(5);
		const running = timers.filter((timer) => !timer.paused && !Object.hasOwn(TIMERS, timer.id)).map((timer) => `${timer.id} (line ${timer.line})`);
		expect(running, "Skip the beat while cloudReadsPaused() or use useCloudTicker (lib/cloud-poll), or add a TIMERS entry saying why it reads nothing from the control plane").toEqual([]);
		const listed = new Set(timers.filter((timer) => !timer.paused).map((timer) => timer.id));
		expect(Object.keys(TIMERS).filter((id) => !listed.has(id)), "Remove TIMERS entries that no longer apply").toEqual([]);
	});

	it("reads a literal, a constant, a conditional and a function", () => {
		const source = ts.createSourceFile("sample.ts", [
			"const FAST_MS = 2 * 1_000;",
			"function pace(busy: boolean) { if (busy) return FAST_MS; return 60_000; }",
			"const a = 5_000;",
			"const b = busy ? FAST_MS : false;",
			"const c = (query: unknown) => pace(true);",
			"const d = (query: unknown) => compute(query);",
		].join("\n"), ts.ScriptTarget.Latest, true);
		const value = (name: string) => intervals(definition(source, name)!.node, source);
		expect(value("a")).toEqual([5000]);
		expect(value("b")).toEqual([2000]);
		expect(value("c")).toEqual([2000, 60000]);
		expect(value("d")).toBeUndefined();
	});

	it("tells a paced interval from one that polls on its own", () => {
		const source = ts.createSourceFile("sample.ts", [
			"const SLOW_MS = 60_000;",
			"function schedule(busy: boolean) { return busy ? 2_000 : SLOW_MS; }",
			"const options = { userDriven: true };",
			"const a = (query: Q) => cloudPoll(query, SLOW_MS);",
			"const b = (query: Q) => busy ? cloudPoll(query, 2_000, { userDriven: true }) : false;",
			"const c = (query: Q) => cloudPoll(query, schedule(busy), options);",
			"const d = 15_000;",
			"const e = (query: Q) => local ? 10_000 : cloudPoll(query, SLOW_MS);",
			"const f = (query: Q) => compute(query);",
			"const g = (query: Q) => cloudPoll(query, 5_000, { userDriven: false });",
			"const h = (query: Q) => { if (stopped) return false; return cloudPoll(query, SLOW_MS, { lease: true }); };",
			"const i = (query: Q) => cloudPoll(query, SLOW_MS, { whileAway: true });",
		].join("\n"), ts.ScriptTarget.Latest, true);
		const of = (name: string) => pacing(definition(source, name)!.node, source);
		expect(of("a")).toEqual({ unpaced: false, calls: [{ base: [60000], relaxed: false }] });
		expect(of("b")).toEqual({ unpaced: false, calls: [{ base: [2000], relaxed: true }] });
		expect(of("c")).toEqual({ unpaced: false, calls: [{ base: [2000, 60000], relaxed: true }] });
		expect(of("d").unpaced).toBe(true);
		expect(of("e")).toEqual({ unpaced: true, calls: [{ base: [60000], relaxed: false }] });
		expect(of("f").unpaced).toBe(true);
		expect(of("g")).toEqual({ unpaced: false, calls: [{ base: [5000], relaxed: false }] });
		expect(of("h")).toEqual({ unpaced: false, calls: [{ base: [60000], relaxed: true }] });
		expect(of("i")).toEqual({ unpaced: false, calls: [{ base: [60000], relaxed: true }] });
	});

	it("finds a timer's pause in the function it names", () => {
		const source = ts.createSourceFile("sample.tsx", [
			"export function useBeat() {",
			"  useEffect(() => {",
			"    const beat = () => { if (cloudReadsPaused()) return; void send(); };",
			"    const timer = setInterval(beat, 30_000);",
			"    const other = setInterval(() => setNow(Date.now()), 1_000);",
			"  }, []);",
			"}",
		].join("\n"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
		const calls: ts.CallExpression[] = [];
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "setInterval") calls.push(node);
			ts.forEachChild(node, visit);
		};
		visit(source);
		expect(calls.map((call) => enclosingName(call))).toEqual(["useBeat", "useBeat"]);
		expect(calls.map((call) => /\bcloudReadsPaused\(/.test(callbackText(call.arguments[0]!, source)))).toEqual([true, false]);
	});
});
