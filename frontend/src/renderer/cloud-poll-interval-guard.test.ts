// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A cloud query's refetchInterval reads the control plane on a timer in every
 * running app, all day, so the shortest one allowed is 15 s. Anything faster
 * needs an entry in ALLOWED that says why: it runs only while something brief
 * is under way, or it stands in for a push the control plane does not offer
 * yet. Prefer a stream, or a slower timer with a refetch after the action.
 *
 * A cloud query is a query object with a refetchInterval whose queryKey names
 * cloud or a control plane base URL, or whose queryFn names cloud. The
 * interval is read from literals, constants (here or imported), conditionals
 * and the functions that return it; one this test cannot read counts as
 * faster than 15 s.
 */

const ROOT = path.resolve(process.cwd(), "src/renderer");
const MIN_MS = 15_000;

/**
 * `<file>#<queryKey head>` -> why it may read faster than every 15 s. These
 * were here when the guard landed; each is a candidate for a stream.
 */
const ALLOWED: Record<string, string> = {
	"components/CloudProjectSetup.tsx#cloud-github-installations": "Only while the GitHub setup step is open: 2.5 s while an installation syncs, 15 s otherwise.",
	"components/SessionInspector.tsx#cloud-session-reviews": "Only while a review runs in the open inspector; there is no review stream yet.",
	"components/SessionQuickDetails.tsx#cloud-workspace-review": "Only while quick details are open on a connected session; there is no review stream yet.",
	"components/SessionView.tsx#cloud-session-reviews": "Only while a session is open and a review runs or it has pull requests; there is no review stream yet.",
	"components/chat/CloudSessionChatSurface.tsx#cloud-chat-events": "Safety net for an open chat: 10 s while the session stream is up, 1 s only while it is down.",
	"components/chat/useCloudChatControls.ts#cloud-chat-branches": "Retries every 5 s only after a failed read; otherwise it does not poll.",
	"components/cloud-suggestions/CloudSuggestionsHost.tsx#agentRequestsQueryKey": "Reads the local daemon, not the control plane: its key only names the feature.",
	"hooks/useBotLastMessage.ts#botLastMessageQueryKey": "Only while a Cloud orchestrator's page is open; there is no push for its last message yet.",
	"hooks/useCloudArtifacts.ts#cloudArtifactAccessQueryKey": "Renews artifact access shortly before it expires: about once per access lifetime.",
	"hooks/useCloudBilling.ts#cloudBillingQueryKey": "Every 5 s only until a checkout the person started completes.",
	"hooks/useCloudModelCatalog.ts#cloudModelCatalogQueryPrefix": "Doubling backoff only while a new model catalog is unverified.",
	"hooks/useCloudReviewerConversation.ts#queryKey": "Only while a reviewer conversation is open; there is no stream for it yet.",
	"hooks/useCloudWorkspaceReview.ts#repositoryKey": "Only while a review summary is visible; repeated failures back off, then stop until it is asked for again.",
	"hooks/useCompute.ts#computeConnectionsQueryKey": "Every 3 s only while a compute connection is being prepared.",
	"hooks/useOrchestratorChildren.ts#orchestratorChildrenQueryKey": "Only while an orchestrator session is open; there is no stream for its children yet.",
	"hooks/useProjectBot.ts#ensure-chat": "Every 2 s only while waiting for a project chat to become ready.",
	"hooks/useSessionInterfaceTransition.ts#sessionInterfaceTransitionQueryKey": "Budgeted backoff only while a session switches interface.",
	"hooks/useSessionParticipants.ts#cloud-session-participants": "Only on the sessions board and shared project panel; there is no presence stream yet.",
	"hooks/useWorkspaceQuery.ts#cloud-session": "Only for an open session the list does not show yet; stops on error or once it ends.",
};

interface Poller {
	id: string;
	line: number;
	/** The shortest interval it can take, or undefined when it cannot be read. */
	minMs: number | undefined;
}

type Values = number[] | undefined;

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
	if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return next(node.expression);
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
	if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
		if (!node.body) return undefined;
		if (!ts.isBlock(node.body)) return next(node.body);
		const returns: Values[] = [];
		const visit = (child: ts.Node): void => {
			if (ts.isFunctionLike(child)) return;
			if (ts.isReturnStatement(child)) returns.push(child.expression ? next(child.expression) : []);
			ts.forEachChild(child, visit);
		};
		ts.forEachChild(node.body, visit);
		return returns.length === 0 ? undefined : union(...returns);
	}
	return undefined;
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

function cloudPollers(): Poller[] {
	const pollers: Poller[] = [];
	for (const file of sourceFiles(ROOT)) {
		const text = readFileSync(file, "utf8");
		if (!text.includes("refetchInterval")) continue;
		const source = parse(file);
		const relative = path.relative(ROOT, file).split(path.sep).join("/");
		const visit = (node: ts.Node): void => {
			if (ts.isObjectLiteralExpression(node)) {
				const interval = property(node, "refetchInterval");
				if (interval) {
					const key = property(node, "queryKey");
					const queryFn = property(node, "queryFn");
					const named = key && ts.isIdentifier(key) ? definition(source, key.text) : undefined;
					const keyText = named ? named.node.getText(named.source) : (key?.getText(source) ?? "");
					const cloud = /cloud|baseUrl/i.test(keyText) || (queryFn !== undefined && /cloud/i.test(queryFn.getText(source)));
					if (cloud) {
						const values = intervals(interval, source);
						pollers.push({
							id: `${relative}#${keyHead(key, source)}`,
							line: source.getLineAndCharacterOfPosition(interval.getStart(source)).line + 1,
							minMs: values === undefined ? undefined : values.length === 0 ? Infinity : Math.min(...values),
						});
					}
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return pollers;
}

describe("cloud query poll intervals", () => {
	const pollers = cloudPollers();

	it("finds the cloud queries it guards", () => {
		// The scan reads real code; an empty result means it stopped seeing it.
		expect(pollers.length).toBeGreaterThan(20);
		expect(pollers.map((poller) => poller.id)).toContain("hooks/useWorkspaceQuery.ts#sharedCloudWorkspacesQueryKey");
	});

	it("reads the control plane no faster than every 15 s without a reason", () => {
		const fast = pollers
			.filter((poller) => poller.minMs === undefined || poller.minMs < MIN_MS)
			.filter((poller) => !Object.hasOwn(ALLOWED, poller.id))
			.map((poller) => `${poller.id} (line ${poller.line}): ${poller.minMs === undefined ? "interval not readable" : `${poller.minMs} ms`}`);
		expect(fast, "Use a stream or an interval of at least 15 s, or add an ALLOWED entry with the reason").toEqual([]);
	});

	it("lists only cloud queries that still poll fast", () => {
		const fast = new Set(pollers.filter((poller) => poller.minMs === undefined || poller.minMs < MIN_MS).map((poller) => poller.id));
		expect(Object.keys(ALLOWED).filter((id) => !fast.has(id)), "Remove ALLOWED entries that no longer apply").toEqual([]);
		for (const [id, reason] of Object.entries(ALLOWED)) expect(reason.length, id).toBeGreaterThan(20);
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
});
