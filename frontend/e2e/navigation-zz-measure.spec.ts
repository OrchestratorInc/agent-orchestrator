import { expect, test, type Page } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent } from "./support/fake-bridge";

// Focus hand-off between a closing Radix menu and the surface its item opened.
// A menu traps focus for the commit in which it closes and restores focus to
// its trigger a tick after it unmounts. Both of those used to land on top of
// the surface a menu item opened, leaving the New task composer with no caret
// until the user clicked it (#focus regression, reported 2026-09-03).

const projectId = "task-focus";
const sessionA = "focus-session-a";
const sessionB = "focus-session-b";

function conversation(sessionId: string) {
	const completedAt = "2026-08-26T06:00:00Z";
	return {
		conversationId: `conversation-${sessionId}`,
		sessionId,
		harness: "codex",
		mode: "chat",
		controller: "ready",
		latestSequence: 1,
		oldestSequence: 1,
		hasMoreBefore: false,
		turns: [
			{ id: `${sessionId}-turn-1`, state: "completed", requestedAt: completedAt, startedAt: completedAt, completedAt },
		],
		messages: [
			{
				kind: "message",
				id: `${sessionId}-message-1`,
				turnId: `${sessionId}-turn-1`,
				sequence: 1,
				revision: 0,
				role: "user",
				origin: "human",
				text: `Existing conversation in ${sessionId}`,
				streaming: false,
				createdAt: completedAt,
			},
		],
		activities: [],
		settings: {},
	};
}

async function setup(page: Page, { animated = false } = {}) {
	// The menu's exit animation decides whether Radix's deferred focus restore
	// lands before or after the dialog mounts, so both paths are worth covering.
	await page.emulateMedia({ reducedMotion: animated ? "no-preference" : "reduce" });
	await installFakeAgent(page, {
		projectId,
		projectName: projectId,
		workers: [
			{ id: sessionA, provider: "codex", title: "Session A", mode: "chat" },
			{ id: sessionB, provider: "codex", title: "Session B", mode: "chat" },
		],
	});
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname === "/api/v1/agents/readiness" || pathname === "/api/v1/agents/readiness/ensure") {
			await route.fulfill({ json: { agents: [agentReadiness("codex", "Codex")] } });
			return;
		}
		if (pathname === `/api/v1/projects/${projectId}`) {
			await route.fulfill({
				json: {
					status: "ok",
					project: { id: projectId, agent: "codex", config: { worker: { agent: "codex" } } },
				},
			});
			return;
		}
		for (const id of [sessionA, sessionB]) {
			if (pathname === `/api/v1/sessions/${id}/conversation`) {
				await route.fulfill({ json: conversation(id) });
				return;
			}
			if (pathname === `/api/v1/sessions/${id}/conversation/models`) {
				await route.fulfill({ json: { models: [], selected: {} } });
				return;
			}
			if (pathname === `/api/v1/sessions/${id}/conversation/skills`) {
				await route.fulfill({ json: { skills: [] } });
				return;
			}
			if (pathname === `/api/v1/sessions/${id}/workspace/files`) {
				await route.fulfill({ json: { files: [], truncated: false } });
				return;
			}
			if (pathname === `/api/v1/sessions/${id}/interface-transition`) {
				await route.fulfill({ json: { supported: true, targetMode: "tui" } });
				return;
			}
		}
		await route.fulfill({ json: { status: "ok" } });
	});
}



test("measure page load variants @T0", async ({ browser, request }) => {
	test.setTimeout(420_000);
	const variants = { base: Number(process.env.AO_E2E_PORT ?? 5173), plain: 5191, min: 5192, minplain: 5193 };
	for (const port of Object.values(variants)) await expect.poll(() => request.get(`http://127.0.0.1:${port}/`).then((r) => r.status(), () => 0), { timeout: 120_000 }).toBe(200);
	const out: Record<string, { wait: number; total: number }[]> = {};
	for (let round = 0; round < Number(process.env.ROUNDS ?? 12); round++) for (const [name, port] of Object.entries(variants)) {
		const context = await browser.newContext();
		const page = await context.newPage();
		await setup(page);
		const start = Date.now();
		await page.goto(`http://127.0.0.1:${port}/#/projects/${projectId}/sessions/${sessionA}`);
		const loaded = Date.now();
		await page.getByRole("combobox", { name: "Message the agent" }).waitFor({ timeout: 30_000 });
		(out[name] ??= []).push({ wait: Date.now() - loaded, total: Date.now() - start });
		await context.close();
	}
	for (const [name, runs] of Object.entries(out)) {
		const stat = (key: "wait" | "total") => { const v = runs.map((r) => r[key]).sort((a, b) => a - b); return `${key} median ${v[Math.floor(v.length / 2)]} max ${v[v.length - 1]}`; };
		console.log(`MEASURE ${name}: ${stat("wait")} | ${stat("total")} | waits ${runs.map((r) => r.wait).join(" ")}`);
	}
});
