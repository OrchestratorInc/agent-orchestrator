import type { Page } from "@playwright/test";
import { installFakeAgent } from "../support/fake-bridge";

/**
 * A heavy local chat behind a fake daemon that pages like the real one: the live
 * page holds the newest 30 messages with their activities, older pages 200.
 * 500 turns of four messages each (2000 messages) with commands, patches,
 * tables and fenced code, plus a sidebar of filler sessions.
 */
export const heavySessionId = "heavy-bench";
const conversationId = "conversation-heavy-bench";
const at = "2026-11-01T10:00:00Z";

type Item = Record<string, unknown> & { sequence: number; kind: "message" | "activity"; turnId: string; id: string };
type Turn = Record<string, unknown> & { id: string; state: string };

const patch = (i: number) => [
	`--- a/src/feature${i}/worker.ts`,
	`+++ b/src/feature${i}/worker.ts`,
	"@@ -12,9 +12,14 @@ export async function claimNext(queue: Queue, now = Date.now()) {",
	" \tconst job = await queue.peek();",
	" \tif (!job) return undefined;",
	"-\treturn await queue.claim(job.id, { at: now });",
	"+\tif (job.lease && now - job.lease.at < POLL_MS) return undefined;",
	"+\ttry {",
	"+\t\treturn await queue.claim(job.id, { at: now });",
	"+\t} finally {",
	"+\t\tawait queue.release(job.id);",
	"+\t}",
	" }",
].join("\n");

export function heavyReply(i: number) {
	return [
		`## Round ${i}: double claim in \`src/feature${i}/worker.ts\``,
		"",
		`I traced the failure to the retry loop: it re-reads the queue before the previous lease is released, so two workers can claim the same job. See [the handler](src/feature${i}/worker.ts) and \`claimNext()\`.`,
		"",
		"What changed:",
		"",
		"- Released the lease in `finally` so a thrown handler no longer strands it.",
		"- Added a guard in `claimNext()` that skips jobs whose lease is younger than the poll interval.",
		`- Covered both paths in \`worker.test.ts\` (${i + 3} new cases).`,
		"",
		"```ts",
		"export async function claimNext(queue: Queue, now = Date.now()) {",
		"\tconst job = await queue.peek();",
		"\tif (!job) return undefined;",
		"\tif (job.lease && now - job.lease.at < POLL_MS) return undefined;",
		"\ttry {",
		"\t\treturn await queue.claim(job.id, { at: now });",
		"\t} finally {",
		"\t\tawait queue.release(job.id);",
		"\t}",
		"}",
		"```",
		"",
		...(i % 3 === 0 ? [
			"| Suite | Before | After |",
			"| --- | ---: | ---: |",
			`| worker | ${100 + i} | ${103 + i} |`,
			`| scheduler | ${40 + i} | ${40 + i} |`,
			"",
		] : []),
		...(i % 2 === 0 ? [
			"```diff",
			"-\treturn await queue.claim(job.id, { at: now });",
			"+\ttry {",
			"+\t\treturn await queue.claim(job.id, { at: now });",
			"+\t} finally {",
			"+\t\tawait queue.release(job.id);",
			"+\t}",
			"```",
			"",
		] : []),
		`The suite passes locally (**${120 + i} tests**). One flaky case in \`scheduler.test.ts\` is unrelated; it fails on main too. End of round ${i}.`,
	].join("\n");
}

function history(turnCount: number) {
	const turns: Turn[] = [];
	const items: Item[] = [];
	let sequence = 0;
	for (let i = 0; i < turnCount; i += 1) {
		const turnId = `turn-${i}`;
		const item = (kind: Item["kind"], id: string, rest: Record<string, unknown>) =>
			items.push({ kind, id: `${id}-${i}`, turnId, sequence: ++sequence, revision: 1, createdAt: at, ...rest });
		const command = (id: string, text: string, output: string) =>
			item("activity", id, { activityKind: "command", status: "completed", summary: text, detail: { command: text, output, exitCode: 0, durationMs: 40 + (i % 9) } });
		turns.push({ id: turnId, state: "completed", providerTurnId: `provider-${i}`, requestedAt: at, startedAt: at, completedAt: "2026-11-01T10:00:42Z" });
		item("message", "user", { role: "user", origin: "human", text: `Fix the double-claim bug in feature ${i} and add tests`, streaming: false });
		command("grep", `rg -n claimNext src/feature${i}`, `src/feature${i}/worker.ts:12:export async function claimNext\nsrc/feature${i}/worker.test.ts:4:import { claimNext }\n`);
		command("read", `sed -n '1,80p' src/feature${i}/worker.ts`, "export async function claimNext(queue: Queue) {\n\tconst job = await queue.peek();\n}\n".repeat(6));
		item("message", "note", { role: "assistant", origin: "provider", text: "Reading the worker and its tests first.", streaming: false });
		item("activity", "edit", { activityKind: "file_change", status: "completed", summary: `Edited src/feature${i}/worker.ts`, detail: { files: [{ path: `src/feature${i}/worker.ts`, additions: 5, deletions: 1, patch: patch(i) }] } });
		command("test", "npm test -- worker", ` ✓ worker.test.ts (${i + 3} tests) 41ms\n Test Files  1 passed (1)\n`);
		item("message", "plan", { role: "assistant", origin: "provider", text: `Tests pass. Checking \`scheduler.ts\` for the same pattern before I summarize.`, streaming: false });
		command("build", "npm run typecheck", "tsgo --noEmit\n");
		item("message", "reply", { role: "assistant", origin: "provider", text: heavyReply(i), streaming: false });
	}
	return { turns, items, sequence };
}

function smallConversation(id: string) {
	const turns = Array.from({ length: 18 }, (_, i) => ({ id: `${id}-turn-${i}`, state: "completed", requestedAt: at, startedAt: at, completedAt: at }));
	const messages = turns.flatMap((turn, i) => [
		{ kind: "message", id: `${id}-user-${i}`, turnId: turn.id, sequence: i * 2 + 1, revision: 0, role: "user", origin: "human", text: `Inspect ${id} change ${i}`, streaming: false, createdAt: at },
		{ kind: "message", id: `${id}-reply-${i}`, turnId: turn.id, sequence: i * 2 + 2, revision: 0, role: "assistant", origin: "agent", streaming: false, createdAt: at, text: `${heavyReply(i)} Complete ${id} ${i}.` },
	]);
	return { conversationId: `conversation-${id}`, sessionId: id, harness: "codex", mode: "chat", controller: "ready", latestSequence: 36, oldestSequence: 1, hasMoreBefore: false, turns, messages, activities: [], settings: {} };
}

export type HeavyFixture = Awaited<ReturnType<typeof installChatHeavyFixture>>;

export async function installChatHeavyFixture(page: Page, { turnCount = 500, fillers = 10 } = {}) {
	// Before any page script: count React commits and the components each one rendered.
	await page.addInitScript(() => {
		const bench = { on: false, names: false, commits: 0, rendered: 0, mounted: 0, perCommit: [] as number[], byName: {} as Record<string, number>, byRoot: {} as Record<string, number>, why: "", whyCounts: {} as Record<string, number> };
		type Fiber = { tag: number; flags: number; alternate: Fiber | null; child: Fiber | null; sibling: Fiber | null; type: unknown };
		const nameOf = (type: unknown): string => {
			const t = type as { name?: string; displayName?: string; type?: unknown; render?: unknown } | null;
			if (!t) return "?";
			return t.displayName || t.name || (t.type ? nameOf(t.type) : t.render ? nameOf(t.render) : "?");
		};
		// `under` is whether the nearest component above rendered too: a component that renders alone is where a re-render starts.
		const walk = (fiber: Fiber, out: { rendered: number; mounted: number }, under: boolean) => {
			const prev = fiber.alternate;
			let below = under;
			if (fiber.tag === 0 || fiber.tag === 1 || fiber.tag === 11 || fiber.tag === 14 || fiber.tag === 15) {
				below = false;
				if (!prev) out.mounted += 1;
				else if (fiber.flags & 1) {
					below = true;
					out.rendered += 1;
					if (bench.names) {
						const n = nameOf(fiber.type);
						bench.byName[n] = (bench.byName[n] ?? 0) + 1;
						if (!under) bench.byRoot[n] = (bench.byRoot[n] ?? 0) + 1;
						if (bench.why && bench.why.split(",").includes(n)) {
							const f = fiber as unknown as { memoizedProps: Record<string, unknown>; dependencies?: { firstContext?: Dep | null } | null };
							const p0 = prev as unknown as typeof f;
							type Dep = { context: { displayName?: string }; memoizedValue: unknown; next: Dep | null };
							const reasons: string[] = [];
							for (const k of Object.keys(f.memoizedProps ?? {})) if (!Object.is(f.memoizedProps[k], p0.memoizedProps?.[k])) reasons.push(`prop:${k}`);
							let a = f.dependencies?.firstContext ?? null, b = p0.dependencies?.firstContext ?? null, i = 0;
							for (; a; a = a.next, b = b?.next ?? null, i += 1) if (!b || !Object.is(a.memoizedValue, b.memoizedValue)) {
								const av = a.memoizedValue as Record<string, unknown> | null, bv = b?.memoizedValue as Record<string, unknown> | null;
								const keys = av && bv && typeof av === "object" && typeof bv === "object" ? Object.keys(av).filter((k) => !Object.is(av[k], bv[k])).join("|") : "";
								reasons.push(`ctx${i}:${a.context.displayName ?? "?"}[${keys}]`);
							}
							const key = `${n}: ${reasons.join(",") || "state/other"}`;
							bench.whyCounts[key] = (bench.whyCounts[key] ?? 0) + 1;
						}
					}
				}
			}
			if (!prev || fiber.child !== prev.child) for (let c = fiber.child; c; c = c.sibling) walk(c, out, below);
		};
		Object.defineProperty(window, "__REACT_DEVTOOLS_GLOBAL_HOOK__", { value: {
			renderers: new Map(), supportsFiber: true, isDisabled: false,
			inject(renderer: unknown) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
			onCommitFiberRoot(_id: number, root: { current: Fiber }) {
				if (!bench.on) return;
				const out = { rendered: 0, mounted: 0 };
				walk(root.current, out, false);
				bench.commits += 1; bench.rendered += out.rendered; bench.mounted += out.mounted; bench.perCommit.push(out.rendered + out.mounted);
			},
			onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, setStrictMode() {}, checkDCE() {},
		} });
		(window as unknown as { __reactBench: typeof bench }).__reactBench = bench;
	});
	const workers = [
		{ id: heavySessionId, title: "Heavy chat", mode: "chat" as const, provider: "claude-code", status: "idle", activity: "idle" as const },
		...Array.from({ length: fillers }, (_, i) => ({ id: `bench-${i}`, title: `Bench ${i}`, mode: "chat" as const, provider: "codex", status: "idle", activity: "idle" as const })),
	];
	await installFakeAgent(page, { workers, expandProject: true });
	// After the fake bridge: keep every fake EventSource so the bench can push chat_delta frames.
	await page.addInitScript(() => {
		const Base = window.EventSource as unknown as new (url: string) => { url: string; readyState: number; _dispatch: (type: string, data: string) => void };
		const sources: InstanceType<typeof Base>[] = [];
		class Tracked extends Base { constructor(url: string) { super(url); sources.push(this); } }
		(window as unknown as { EventSource: unknown }).EventSource = Tracked;
		(window as unknown as { __benchEmit: (type: string, data: string) => void }).__benchEmit = (type, data) => {
			for (const source of sources) if (source.url.includes("/api/v1/events") && source.readyState === 1) source._dispatch(type, data);
		};
	});
	const state = history(turnCount);
	let controller = "ready";
	const reads: string[] = [];

	const pageOf = (query: URLSearchParams) => {
		const limit = Number(query.get("limit") ?? 30);
		const before = query.get("beforeSequence");
		const after = query.get("afterSequence");
		let selected: Item[];
		let hasMoreBefore = false;
		if (after) {
			selected = state.items.filter((item) => item.sequence > Number(after));
		} else {
			const pool = before ? state.items.filter((item) => item.sequence < Number(before)) : state.items;
			let messages = 0;
			let start = pool.length;
			while (start > 0 && messages < limit) {
				start -= 1;
				if (pool[start]!.kind === "message") messages += 1;
			}
			selected = pool.slice(start);
			hasMoreBefore = start > 0;
		}
		const turnIds = new Set(selected.map((item) => item.turnId));
		return {
			conversationId, sessionId: heavySessionId, harness: "claude-code", mode: "chat", controller, settings: {},
			latestSequence: state.sequence, oldestSequence: selected[0]?.sequence ?? state.sequence + 1, hasMoreBefore,
			...(after ? { afterSequence: Number(after) } : {}),
			turns: state.turns.filter((turn) => turnIds.has(turn.id) || turn.state === "running"),
			messages: selected.filter((item) => item.kind === "message"),
			activities: selected.filter((item) => item.kind === "activity"),
		};
	};

	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const pathname = url.pathname;
		const id = pathname.match(/sessions\/([^/]+)/)?.[1];
		if (pathname.includes("/agents/readiness")) return route.fulfill({ json: { agents: [] } });
		if (pathname.endsWith("/conversation") && request.method() === "GET") {
			if (id === heavySessionId) { reads.push(url.search); return route.fulfill({ json: pageOf(url.searchParams) }); }
			return route.fulfill({ json: smallConversation(id ?? "unknown") });
		}
		if (pathname.endsWith("/workspace/files")) return route.fulfill({ json: { files: [], truncated: false } });
		if (pathname.endsWith("/conversation/models")) return route.fulfill({ json: { models: [], selected: {} } });
		if (pathname.endsWith("/conversation/skills")) return route.fulfill({ json: { skills: [] } });
		if (pathname.endsWith("/interface-transition")) return route.fulfill({ json: { supported: true, targetMode: "tui" } });
		if (pathname.endsWith("/shell-terminals")) return route.fulfill({ json: { terminals: [] } });
		return route.fulfill({ json: { status: "ok" } });
	});

	const announce = () => page.evaluate(([session, conversation]) => window.__aoFakeAgent?.emitConversationEvent(session, conversation), [heavySessionId, conversationId] as const).catch(() => {});

	/** A running turn, as the daemon reports it once a prompt is accepted. */
	const beginTurn = async () => {
		const n = state.turns.length;
		const turnId = `turn-${n}`;
		state.turns.push({ id: turnId, state: "running", providerTurnId: `provider-${n}`, requestedAt: new Date().toISOString(), startedAt: new Date().toISOString() });
		state.items.push({ kind: "message", id: `user-${n}`, turnId, sequence: ++state.sequence, revision: 0, role: "user", origin: "human", text: "Now check the scheduler for the same race and fix it there too", streaming: false, createdAt: new Date().toISOString() });
		controller = "busy";
		await announce();
		return { turnId, n };
	};

	/**
	 * Pushes `count` chat_delta frames at `perSecond`, one task each, as the SSE
	 * stream delivers them. The daemon flushes a streamed run every 50 ms, so 20/s is its ceiling. Returns when the last one has been dispatched.
	 */
	const streamDeltas = async (turnId: string, n: number, { count = 600, perSecond = 20, size = 24 } = {}) => {
		const source = heavyReply(9000 + n).repeat(40);
		const sequence = ++state.sequence;
		const text = source.slice(0, count * size);
		state.items.push({ kind: "message", id: `reply-${n}`, turnId, sequence, revision: count - 1, role: "assistant", origin: "provider", text, streaming: true, createdAt: at });
		return page.evaluate(async ({ text, size, count, perSecond, base }) => {
			const emit = (window as unknown as { __benchEmit: (type: string, data: string) => void }).__benchEmit;
			const started = performance.now();
			await new Promise<void>((resolve) => {
				let i = 0;
				const step = () => {
					emit("chat_delta", JSON.stringify({ ...base, revision: i, delta: text.slice(i * size, (i + 1) * size), streaming: true }));
					i += 1;
					if (i >= count) return resolve();
					setTimeout(step, Math.max(0, started + (i * 1000) / perSecond - performance.now()));
				};
				step();
			});
			return { started, finished: performance.now(), text };
		}, { text, size, count, perSecond, base: { sessionId: heavySessionId, conversationId, messageId: `reply-${n}`, turnId, sequence, createdAt: at } });
	};

	/** A tool-heavy turn through durable rows: each step adds a running tool and settles the one before. */
	const streamTools = async (turnId: string, n: number, { count = 120, everyMs = 100 } = {}) => {
		for (let i = 0; i < count; i += 1) {
			const previous = state.items.at(-1);
			if (previous?.kind === "activity" && previous.status === "running") { previous.status = "completed"; previous.revision = 2; (previous.detail as Record<string, unknown>).exitCode = 0; (previous.detail as Record<string, unknown>).output = `ok ${i}\n`.repeat(8); }
			if (i % 6 === 5) state.items.push({ kind: "message", id: `note-${n}-${i}`, turnId, sequence: ++state.sequence, revision: 0, role: "assistant", origin: "provider", text: `Step ${i}: the guard holds; moving to \`src/feature${i}/scheduler.ts\`.`, streaming: false, createdAt: at });
			state.items.push(i % 4 === 3
				? { kind: "activity", id: `tool-${n}-${i}`, turnId, sequence: ++state.sequence, revision: 1, activityKind: "file_change", status: "running", summary: `Edited src/feature${i}/scheduler.ts`, detail: { files: [{ path: `src/feature${i}/scheduler.ts`, additions: 5, deletions: 1, patch: patch(i) }] }, createdAt: at }
				: { kind: "activity", id: `tool-${n}-${i}`, turnId, sequence: ++state.sequence, revision: 1, activityKind: "command", status: "running", summary: `rg -n tick src/feature${i}`, detail: { command: `rg -n tick src/feature${i}` }, createdAt: at });
			await announce();
			await page.waitForTimeout(everyMs);
		}
	};

	return { beginTurn, streamDeltas, streamTools, reads, latestSequence: () => state.sequence, lastReplyMarker: `End of round ${turnCount - 1}.` };
}
