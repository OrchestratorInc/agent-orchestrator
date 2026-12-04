import type { Page } from "@playwright/test";
import { installFakeAgent } from "../support/fake-bridge";

/**
 * A long local chat served by a fake daemon that pages like the real one: the
 * live page holds the newest 30 messages with their activities, older pages 200.
 * A send is accepted as a running turn, then a reply streams in with a CDC event
 * per chunk, as a provider would write it. The send itself, the glide that moves
 * the prompt up, and the first streamed chunks are what the benchmark measures.
 */
export const sendSessionId = "send-bench";
const conversationId = "conversation-send-bench";
const at = "2026-11-01T10:00:00Z";

type Item = Record<string, unknown> & { sequence: number; kind: "message" | "activity"; turnId: string };
type Turn = Record<string, unknown> & { id: string; state: string };

function reply(i: number) {
	return [
		`I traced the failure in \`src/feature${i}/worker.ts\` to the retry loop: it re-reads the queue before the previous lease is released, so two workers can claim the same job.`,
		"",
		"What changed:",
		"",
		`- Released the lease in \`finally\` so a thrown handler no longer strands it.`,
		`- Added a guard in \`claimNext()\` that skips jobs whose lease is younger than the poll interval.`,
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
		`The suite passes locally (**${120 + i} tests**). One flaky case in \`scheduler.test.ts\` is unrelated; it fails on main too.`,
	].join("\n");
}

function history(turnCount: number) {
	const turns: Turn[] = [];
	const items: Item[] = [];
	let sequence = 0;
	for (let i = 0; i < turnCount; i += 1) {
		const turnId = `turn-${i}`;
		turns.push({ id: turnId, state: "completed", providerTurnId: `provider-${i}`, requestedAt: at, startedAt: at, completedAt: "2026-11-01T10:00:42Z" });
		items.push({ kind: "message", id: `user-${i}`, turnId, sequence: ++sequence, revision: 0, role: "user", origin: "human", text: `Fix the double-claim bug in feature ${i} and add tests`, streaming: false, createdAt: at });
		items.push({ kind: "activity", id: `read-${i}`, turnId, sequence: ++sequence, revision: 1, activityKind: "command", status: "completed", summary: `rg -n claimNext src/feature${i}`, detail: { command: `rg -n claimNext src/feature${i}`, exitCode: 0 }, createdAt: at });
		items.push({ kind: "message", id: `note-${i}`, turnId, sequence: ++sequence, revision: 0, role: "assistant", origin: "provider", text: "Reading the worker and its tests first.", streaming: false, createdAt: at });
		items.push({ kind: "activity", id: `edit-${i}`, turnId, sequence: ++sequence, revision: 1, activityKind: "file_change", status: "completed", summary: `Edited src/feature${i}/worker.ts`, detail: {}, createdAt: at });
		items.push({ kind: "activity", id: `test-${i}`, turnId, sequence: ++sequence, revision: 1, activityKind: "command", status: "completed", summary: "npm test -- worker", detail: { command: "npm test -- worker", exitCode: 0 }, createdAt: at });
		items.push({ kind: "message", id: `reply-${i}`, turnId, sequence: ++sequence, revision: 0, role: "assistant", origin: "provider", text: reply(i), streaming: false, createdAt: at });
	}
	return { turns, items, sequence };
}

const STREAM_CHUNK = "Looking at the scheduler next. The lease guard covers the worker, but the scheduler has its own claim path that skips it, so the same race can happen there when two ticks overlap. ";

export async function installChatSendFixture(page: Page, { turnCount = 40 } = {}) {
	await installFakeAgent(page, { workers: [{ id: sendSessionId, title: "Send bench", mode: "chat", provider: "claude-code", status: "idle", activity: "idle" }] });
	const state = history(turnCount);
	let controller = "ready";
	let streamTimer: ReturnType<typeof setInterval> | undefined;

	const page_ = (query: URLSearchParams) => {
		const limit = Number(query.get("limit") ?? 30);
		const before = query.get("beforeSequence");
		const after = query.get("afterSequence");
		let selected: Item[];
		let hasMoreBefore = false;
		if (after) {
			selected = state.items.filter((item) => item.sequence > Number(after));
		} else {
			const pool = before ? state.items.filter((item) => item.sequence < Number(before)) : state.items;
			// The daemon counts messages toward the limit and keeps their activities.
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
			conversationId,
			sessionId: sendSessionId,
			harness: "claude-code",
			mode: "chat",
			controller,
			settings: {},
			latestSequence: state.sequence,
			oldestSequence: selected[0]?.sequence ?? state.sequence + 1,
			hasMoreBefore,
			...(after ? { afterSequence: Number(after) } : {}),
			turns: state.turns.filter((turn) => turnIds.has(turn.id) || turn.state === "running"),
			messages: selected.filter((item) => item.kind === "message"),
			activities: selected.filter((item) => item.kind === "activity"),
		};
	};

	const announce = () => page.evaluate(([id, conversation]) => window.__aoFakeAgent?.emitConversationEvent(id, conversation), [sendSessionId, conversationId] as const).catch(() => {});

	const startTurn = (text: string, clientMessageId: string) => {
		const n = state.turns.length;
		const turnId = `turn-${n}`;
		state.turns.push({ id: turnId, state: "running", providerTurnId: `provider-${n}`, requestedAt: new Date().toISOString(), startedAt: new Date().toISOString() });
		state.items.push({ kind: "message", id: `user-${n}`, turnId, sequence: ++state.sequence, revision: 0, role: "user", origin: "human", text, clientMessageId, streaming: false, createdAt: new Date().toISOString() });
		controller = "busy";
		const streamed: Item = { kind: "message", id: `reply-${n}`, turnId, sequence: 0, revision: 0, role: "assistant", origin: "provider", text: "", streaming: true, createdAt: new Date().toISOString() };
		let chunks = 0;
		// A first event for the turn, then provider chunks every 50 ms, as a busy agent writes.
		setTimeout(() => {
			void announce();
			streamTimer = setInterval(() => {
				chunks += 1;
				if (chunks === 1) {
					streamed.sequence = ++state.sequence;
					state.items.push(streamed);
				}
				streamed.text = STREAM_CHUNK.repeat(chunks);
				streamed.revision = chunks;
				void announce();
				if (chunks >= 60) clearInterval(streamTimer);
			}, 50);
		}, 120);
		return turnId;
	};

	await page.route(`**/api/v1/sessions/${sendSessionId}/**`, async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const path = url.pathname;
		if (path.endsWith("/conversation") && request.method() === "GET") {
			if (process.env.AO_PERF_LOG_READS === "1") console.log(`GET conversation ${url.search}`);
			return route.fulfill({ json: page_(url.searchParams) });
		}
		if (process.env.AO_PERF_LOG_READS === "1") console.log(`${request.method()} ${path}`);
		if (path.endsWith("/conversation/messages") && request.method() === "POST") {
			const body = request.postDataJSON() as { text?: string; clientMessageId?: string };
			const turnId = startTurn(body.text ?? "", body.clientMessageId ?? "");
			return route.fulfill({ json: { duplicate: false, state: "running", turnId, providerTurnId: `provider-${turnId}` } });
		}
		if (path.endsWith("/conversation/models")) return route.fulfill({ json: { models: [], selected: {} } });
		if (path.endsWith("/conversation/skills")) return route.fulfill({ json: { skills: [] } });
		if (path.endsWith("/workspace/files")) return route.fulfill({ json: { files: [], truncated: false } });
		if (path.endsWith("/interface-transition")) return route.fulfill({ json: { supported: true, targetMode: "tui" } });
		if (path.endsWith("/shell-terminals")) return route.fulfill({ json: { terminals: [] } });
		return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } });
	});
	return { stop: () => clearInterval(streamTimer) };
}

/** Starts sampling every frame and every long animation frame on the page. */
export async function startFrameRecording(page: Page) {
	await page.evaluate(() => {
		const w = window as unknown as { __sendBench: { frames: number[]; loafs: { start: number; duration: number; blocking: number; scripts: { source: string; duration: number }[] }[]; stop: boolean; scroll: number[] } };
		const bench = { frames: [] as number[], loafs: [] as typeof w.__sendBench.loafs, stop: false, scroll: [] as number[], added: 0, removed: 0, inserts: [] as string[] };
		w.__sendBench = bench;
		const describe = (node: Element) => `${node.tagName.toLowerCase()}${node.getAttribute("data-chat-turn") ? `[turn=${node.getAttribute("data-chat-turn")}]` : ""}.${(node.getAttribute("class") ?? "").split(" ").slice(0, 3).join(".")} <${(node.parentElement?.getAttribute("class") ?? node.parentElement?.tagName ?? "").split(" ").slice(0, 3).join(".")}>`;
		new MutationObserver((records) => {
			for (const record of records) {
				for (const node of Array.from(record.addedNodes)) {
					if (!(node instanceof Element)) continue;
					const size = node.getElementsByTagName("*").length + 1;
					bench.added += size;
					if (size >= 50) bench.inserts.push(`${Math.round(performance.now())} +${size} ${describe(node)}`);
				}
				for (const node of Array.from(record.removedNodes)) {
					if (!(node instanceof Element)) continue;
					const size = node.getElementsByTagName("*").length + 1;
					bench.removed += size;
					if (size >= 50) bench.inserts.push(`${Math.round(performance.now())} -${size} ${describe(node)}`);
				}
			}
		}).observe(document.body, { childList: true, subtree: true });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries() as unknown as { startTime: number; duration: number; blockingDuration: number; scripts: { sourceFunctionName: string; sourceURL: string; invoker: string; duration: number }[] }[]) {
				bench.loafs.push({
					start: entry.startTime,
					duration: entry.duration,
					blocking: entry.blockingDuration,
					scripts: entry.scripts.map((script) => ({ source: `${script.invoker} ${script.sourceFunctionName}`, duration: script.duration })),
				});
			}
		}).observe({ type: "long-animation-frame", buffered: false });
		const log = document.querySelector<HTMLElement>('[role="log"][aria-label="Conversation"]');
		const tick = (now: number) => {
			bench.frames.push(now);
			bench.scroll.push(log?.scrollTop ?? -1);
			if (!bench.stop) requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	});
}

/** Summarises the samples recorded in [from, to], so every run measures the same window. */
export async function stopFrameRecording(page: Page, from: number, to: number) {
	return page.evaluate(({ from, to }) => {
		const w = window as unknown as { __sendBench: { frames: number[]; loafs: { start: number; duration: number; blocking: number; scripts: { source: string; duration: number }[] }[]; stop: boolean; scroll: number[] } };
		const bench = w.__sendBench;
		bench.stop = true;
		const frames = bench.frames.filter((t) => t >= from && t <= to);
		// From Enter to the deadline, so a stall before the first frame or after the last counts.
		const edges = [from, ...frames, to];
		const gaps = edges.slice(1).map((t, i) => t - edges[i]!);
		const sorted = [...gaps].sort((a, b) => a - b);
		const loafs = bench.loafs.filter((l) => l.start >= from - 50 && l.start <= to);
		const scripts = new Map<string, number>();
		for (const loaf of loafs) for (const s of loaf.scripts) scripts.set(s.source, (scripts.get(s.source) ?? 0) + s.duration);
		return {
			windowMs: Math.round(to - from),
			addedElements: (bench as unknown as { added: number }).added,
			removedElements: (bench as unknown as { removed: number }).removed,
			bigMutations: (bench as unknown as { inserts: string[] }).inserts.slice(0, 30),
			frames: frames.length,
			// A frame longer than 1.5 refresh intervals dropped at least one frame.
			droppedFrames: gaps.reduce((n, gap) => n + Math.max(0, Math.round(gap / 16.7) - 1), 0),
			worstGapMs: Math.round(sorted.at(-1) ?? 0),
			p95GapMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
			longFrames: loafs.length,
			longFrameMs: Math.round(loafs.reduce((sum, l) => sum + l.duration, 0)),
			blockingMs: Math.round(loafs.reduce((sum, l) => sum + l.blocking, 0)),
			topScripts: [...scripts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([source, ms]) => `${Math.round(ms)}ms ${source}`),
		};
	}, { from, to });
}
