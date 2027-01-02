import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { installFakeAgent } from "../support/fake-bridge";

export const ORCHESTRATORS = [
	{ projectId: "orch-a", name: "Atlas", color: "iris" },
	{ projectId: "orch-b", name: "Beacon", color: "foam" },
	{ projectId: "orch-c", name: "Comet", color: "rose" },
] as const;

const TURNS = 40;
const stamp = "2026-11-01T10:00:00Z";

export function orchestratorSessionId(projectId: string) {
	return `${projectId}-orchestrator`;
}

export function lastReplyText(projectId: string) {
	return `Done with ${projectId} step ${TURNS - 1}.`;
}

function conversation(sessionId: string, projectId: string) {
	const turns = Array.from({ length: TURNS }, (_, i) => ({
		id: `${sessionId}-turn-${i}`, state: "completed", requestedAt: stamp, startedAt: stamp, completedAt: stamp,
	}));
	const messages = turns.flatMap((turn, i) => [
		{ kind: "message", id: `${sessionId}-user-${i}`, turnId: turn.id, sequence: i * 2 + 1, revision: 0,
			role: "user", origin: "human", text: `Plan the next piece of ${projectId} work, part ${i}`, streaming: false, createdAt: stamp },
		{ kind: "message", id: `${sessionId}-reply-${i}`, turnId: turn.id, sequence: i * 2 + 2, revision: 0,
			role: "assistant", origin: "agent", streaming: false, createdAt: stamp,
			text: `I split part ${i} into three workers.\n\n- Update the parser\n- Add the migration\n- Wire the settings toggle\n\nEach one opens its own PR. ${i === TURNS - 1 ? lastReplyText(projectId) : `Done with ${projectId} step ${i}.`}` },
	]);
	return { conversationId: `conversation-${sessionId}`, sessionId, harness: "codex", mode: "chat", controller: "ready",
		latestSequence: TURNS * 2, oldestSequence: 1, hasMoreBefore: false, turns, messages, activities: [], settings: {} };
}

/** Local-only evidence: AO_PERF_REAL_CONVERSATIONS names a folder of a real daemon's conversation reads, one per orchestrator. */
function realConversation(sessionId: string, projectId: string) {
	const dir = process.env.AO_PERF_REAL_CONVERSATIONS;
	if (!dir) return undefined;
	const index = ORCHESTRATORS.findIndex((o) => o.projectId === projectId);
	const file = (process.env.AO_PERF_REAL_FILES ?? "a.json,b.json,c.json").split(",")[index];
	if (!file) return undefined;
	const read = JSON.parse(readFileSync(join(dir, file), "utf8"));
	const messages = read.messages as Array<{ role: string; text?: string }>;
	const last = messages.findLast((message) => message.role === "assistant");
	if (last) last.text = `${last.text ?? ""}\n\n${lastReplyText(projectId)}`;
	return { ...read, sessionId, hasMoreBefore: false };
}

export type OrchestratorOpenLatency = { conversationMs: number; ensureChatMs: number };

/**
 * Orchestrator V2 with three project orchestrators that have long chats and a
 * worker under the first; the daemon is a fake that answers with the latency
 * a warm local daemon has.
 */
export async function installOrchestratorOpenFixture(page: Page, latency: OrchestratorOpenLatency) {
	await installFakeAgent(page, { workers: [{ id: "worker-1", title: "Parser worker", mode: "chat", status: "idle", activity: "idle" }] });
	const extra = Array.from({ length: Number(process.env.AO_PERF_EXTRA_ORCHESTRATORS ?? 0) }, (_, i) => ({ projectId: `orch-x${i}`, name: `Extra ${i}`, color: "gold" }));
	const workersPerExtra = Number(process.env.AO_PERF_WORKERS_PER_EXTRA ?? 0);
	await page.addInitScript(({ orchestrators, stamp, workersPerExtra }) => {
		const controller = (window as unknown as { __aoFakeAgent: { snapshot: () => unknown[] } }).__aoFakeAgent;
		const original = controller.snapshot.bind(controller);
		controller.snapshot = () => {
			const [base] = original() as Array<Record<string, unknown> & { sessions: Array<Record<string, unknown>> }>;
			return orchestrators.map(({ projectId, name, color }, index) => ({
				...base,
				id: projectId,
				name,
				path: `/repos/${projectId}`,
				identity: { name, color, nameSet: true, setUp: true },
				sessions: [
					{
						id: `${projectId}-orchestrator`, workspaceId: projectId, workspaceName: name, title: `${name} orchestrator`,
						provider: "codex", kind: "orchestrator", mode: "chat", branch: "main", status: "idle", kanbanColumn: "building",
						createdAt: stamp, updatedAt: stamp, lastUserMessageAt: stamp,
						activity: { state: "idle", lastActivityAt: stamp }, prs: [],
					},
					...(index === 0 ? base.sessions.filter((session) => session.kind !== "orchestrator").map((session) => ({
						...session, workspaceId: projectId, workspaceName: name, parentSessionId: `${projectId}-orchestrator`,
					})) : []),
					...(index >= 3 ? Array.from({ length: workersPerExtra }, (_, w) => ({
						id: `${projectId}-w${w}`, workspaceId: projectId, workspaceName: name, title: `${name} worker ${w}`, provider: "codex",
						kind: "worker", mode: "chat", branch: `w/${w}`, status: "working", kanbanColumn: "building", createdAt: stamp, updatedAt: stamp,
						activity: { state: "active", lastActivityAt: stamp }, prs: [], parentSessionId: `${projectId}-orchestrator`,
					})) : []),
				],
			}));
		};
	}, { orchestrators: [...ORCHESTRATORS, ...extra].map((o) => ({ ...o })), stamp, workersPerExtra });
	const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const url = new URL(route.request().url());
		const pathname = url.pathname;
		if (pathname === "/api/v1/settings") {
			return route.fulfill({ json: { orchestratorMode: "v2", defaultSessionMode: "chat", localEnabled: true, chatHarnesses: ["codex"] } });
		}
		if (pathname.includes("/agents/readiness")) return route.fulfill({ json: { agents: [] } });
		const ensure = /^\/api\/v1\/projects\/([^/]+)\/orchestrator\/ensure-chat$/.exec(pathname);
		if (ensure) {
			await delay(latency.ensureChatMs);
			const id = orchestratorSessionId(ensure[1]);
			return route.fulfill({ json: { state: "ready", session: { id, projectId: ensure[1], kind: "orchestrator", mode: "chat" } } });
		}
		if (/^\/api\/v1\/projects\/[^/]+\/repos$/.test(pathname)) return route.fulfill({ json: { repos: [] } });
		const conv = /^\/api\/v1\/sessions\/([^/]+)\/conversation$/.exec(pathname);
		if (conv) {
			const sessionId = conv[1];
			const projectId = ORCHESTRATORS.find((o) => orchestratorSessionId(o.projectId) === sessionId)?.projectId;
			await delay(latency.conversationMs);
			return route.fulfill({ json: (projectId && realConversation(sessionId, projectId)) || conversation(sessionId, projectId ?? sessionId) });
		}
		if (pathname.endsWith("/conversation/models")) return route.fulfill({ json: { models: [], selected: {} } });
		if (pathname.endsWith("/conversation/skills")) return route.fulfill({ json: { skills: [] } });
		if (pathname.endsWith("/interface-transition")) return route.fulfill({ json: { supported: true, targetMode: "tui" } });
		if (pathname.endsWith("/shell-terminals")) return route.fulfill({ json: { terminals: [] } });
		if (pathname.endsWith("/workspace/files")) return route.fulfill({ json: { files: [], truncated: false } });
		return route.fulfill({ json: { status: "ok" } });
	});
}

export type OpenTrigger =
	| { kind: "jump"; index: number }
	| { kind: "open-orchestrator" }
	| { kind: "row"; name: string };

/**
 * From the input to the first frame that paints the destination chat with its
 * last reply. Every frame in between is logged: the URL, whether the target
 * chat's page is mounted, and whether its transcript is on screen.
 */
export async function measureOrchestratorOpen(page: Page, projectId: string, trigger: OpenTrigger) {
	return page.evaluate(async ({ projectId, sessionId, trigger, lastReply, anyContent }) => {
		const frames: Array<{ t: number; url: string; page: boolean; chat: boolean }> = [];
		const started = performance.now();
		const fire = () => {
			if (trigger.kind === "row") {
				const row = Array.from(document.querySelectorAll<HTMLElement>("[data-orchestrator-open]"))
					.find((el) => el.getAttribute("aria-label")?.includes(trigger.name));
				if (!row) throw new Error(`Missing sidebar row ${trigger.name}`);
				row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true }));
				row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
				row.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true }));
				row.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
				row.click();
				return;
			}
			const order = Array.from(document.querySelectorAll("[data-orchestrator-row]")).map((row) => row.getAttribute("data-orchestrator-row"));
			const index = order.includes(projectId) ? order.indexOf(projectId) : trigger.kind === "jump" ? trigger.index : 0;
			if (trigger.kind === "jump" && index > 8) throw new Error(`${projectId} is row ${index + 1}, past ⌘9`);
			const init = trigger.kind === "jump"
				? { key: String(index + 1), code: `Digit${index + 1}`, metaKey: true }
				: { key: "O", code: "KeyO", metaKey: true, shiftKey: true };
			window.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
		};
		fire();
		const handled = performance.now();
		await new Promise<void>((resolve, reject) => {
			function frame(t: number) {
				const botPage = document.querySelector(`[data-bot-id="${projectId}"]`);
				const onTarget = Boolean(botPage) || location.hash.includes(`/sessions/${sessionId}`);
				const log = Array.from((botPage ?? document).querySelectorAll<HTMLElement>('[role="log"][aria-label="Conversation"]'))
					.find((candidate) => candidate.checkVisibility());
				const text = log?.textContent ?? "";
				const chat = anyContent
					? onTarget && Boolean(log?.querySelector("p")) && !text.includes("worker-1")
					: text.includes(lastReply);
				const pageOn = onTarget || chat;
				frames.push({ t: t - started, url: location.hash, page: pageOn, chat });
				if (chat) return resolve();
				if (performance.now() - started > 10_000) return reject(new Error(`Chat for ${projectId} never painted at ${location.hash}: ${(document.querySelector('[role="log"]')?.textContent ?? "no log").slice(0, 120)}`));
				requestAnimationFrame(frame);
			}
			requestAnimationFrame(frame);
		});
		// The frame that drew the chat is presented after this callback returns.
		await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
		const visibleMs = performance.now() - started;
		const firstPageFrame = frames.find((f) => f.page)?.t ?? -1;
		const gaps = frames.slice(1).map((f, i) => f.t - frames[i]!.t);
		const dropped = gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap / (1000 / 60)) - 1), 0);
		return { visibleMs, handlerMs: handled - started, firstPageFrame, frames: frames.length, dropped, longestFrameMs: Math.max(0, ...gaps) };
	}, { projectId, sessionId: orchestratorSessionId(projectId), trigger, lastReply: lastReplyText(projectId),
		anyContent: Boolean(process.env.AO_PERF_REAL_CONVERSATIONS) });
}
