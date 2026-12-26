import type { ChatFileReference } from "../src/shared/chat-file-reference";
import type { components } from "../src/api/schema";
import path from "node:path";
import { _electron as electron, expect, test as base, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { agentReadiness } from "../src/renderer/test/agent-readiness-fixtures";
import { installFakeAgent, installFakeBridge } from "./support/fake-bridge";
import { openInspector, openInspectorPanel } from "./support/open-inspector";

// AO_E2E_ELECTRON=1 runs these specs inside AO's own Electron (its Chromium can
// differ from Playwright's: Electron 33 reports a shadow-root selection as
// collapsed while it holds text, which only showed up there).
let activeElectron: ElectronApplication | undefined;
const test = process.env.AO_E2E_ELECTRON
	? base.extend({
		page: async ({}, use) => {
			const app = await electron.launch({
				executablePath: process.env.AO_E2E_ELECTRON_PATH ?? require("electron") as string,
				args: [path.join(__dirname, "support/electron-shell.cjs")],
			});
			activeElectron = app;
			try { const page = await app.firstWindow(); await page.bringToFront(); await use(page); }
			finally { activeElectron = undefined; await app.close(); }
		},
	})
	: base;
const origin = `http://127.0.0.1:${process.env.AO_E2E_PORT ?? 5173}`;

const projectId = "ask-in-chat";
const chatSession = "ask-in-chat-worker";
const filePath = "src/retry.ts";
const before = Array.from({ length: 150 }, (_, index) => (index % 3 === 0 ? `const value${index + 1} = ${index + 1};` : `  step(${index + 1});`)).join("\n") + "\n";
const after = before.replace("  step(5);", "  step(5, { retry: true });").replace("  step(6);", "  step(6);\n  logStep(6);");
const patch = [
	`diff --git a/${filePath} b/${filePath}`,
	"index 1111111..2222222 100644",
	`--- a/${filePath}`,
	`+++ b/${filePath}`,
	"@@ -2,7 +2,8 @@",
	"   step(2);",
	"   step(3);",
	" const value4 = 4;",
	"-  step(5);",
	"+  step(5, { retry: true });",
	"   step(6);",
	"+  logStep(6);",
	" const value7 = 7;",
	"   step(8);",
	"",
].join("\n");

// No daemon serves the live event streams here, so each would fail and
// reconnect every few seconds, refetching and redrawing the review mid-drag.
// Answer them once and ask the browser not to reconnect for a while.
function quietEventStream(route: Parameters<Parameters<Page["route"]>[1]>[0]) {
	return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: "retry: 600000\n: connected\n\n" });
}

/** Serves one changed file for `id`, and records what the session's chat sends. */
async function stubWorkspace(page: Page, id: string, fullText = after, selectedPath = filePath) {
	const sentToChat: Array<{ text: string; fileReferences: ChatFileReference[] }> = [];
	const file = { path: selectedPath, status: "modified", additions: 2, deletions: 1, size: after.length, binary: false, editable: true, fileFingerprint: "fp-1" };
	const detail = {
		sessionId: id, path: selectedPath, status: "modified", additions: 2, deletions: 1, size: after.length, binary: false, deleted: false,
		content: fullText, contentTruncated: false, diff: patch.replaceAll(filePath, selectedPath), diffTruncated: false, editable: true, fileFingerprint: "fp-1", workspaceVersion: "workspace-1",
	};
	await page.route(`http://127.0.0.1:8080/api/v1/sessions/${id}/**`, async (route) => {
		if (route.request().headers().accept?.includes("text/event-stream")) return quietEventStream(route);
		const url = new URL(route.request().url());
		const endpoint = url.pathname.replace(`/api/v1/sessions/${id}`, "");
		if (endpoint === "/workspace/paths") return route.fulfill({ json: { paths: [selectedPath] } });
		if (endpoint === "/workspace/files") return route.fulfill({ json: { files: [file] } });
		if (endpoint === "/workspace/manifest") {
			return route.fulfill({ json: { sessionId: id, workspaceVersion: "workspace-1", files: [file], sections: { committed: [], staged: [], unstaged: [file], untracked: [] }, commits: [], summary: { additions: 2, deletions: 1, files: 1 }, truncated: false } });
		}
		if (endpoint === "/workspace/diffs") {
			return route.fulfill({ json: { sessionId: id, workspaceVersion: "workspace-1", groups: [{ repository: "", patch: patch.replaceAll(filePath, selectedPath), truncated: false, includedPaths: [selectedPath], deferred: [] }] } });
		}
		if (endpoint === "/workspace/file") return route.fulfill({ json: detail });
		if (endpoint === "/workspace/history") return route.fulfill({ json: { sessionId: id, commits: [] } });
		if (endpoint === "/workspace/file/revision") {
			const side = url.searchParams.get("side") === "before" ? "before" : "after";
			const content = side === "before" ? before : fullText;
			return route.fulfill({ json: { sessionId: id, path: selectedPath, side, binary: false, content, exists: true, size: content.length, truncated: false, workspaceVersion: "workspace-1", revision: side } });
		}
		if (endpoint === "/conversation/messages" && route.request().method() === "POST") {
			sentToChat.push(route.request().postDataJSON());
			return route.fulfill({ json: { status: "ok" } });
		}
		return route.fallback();
	});
	return sentToChat;
}

/** A Chat-mode worker with one changed file, opened on its Files tab. */
async function openChatSession(page: Page, fullText = after, selectedPath = filePath, text = "", files = true, artifact?: components["schemas"]["SessionArtifact"]) {
	await installFakeAgent(page, { projectId, projectName: projectId, workers: [{ id: chatSession, provider: "codex", title: "Add to chat", mode: "chat", artifactFiles: artifact ? [artifact] : undefined }] });
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		if (route.request().headers().accept?.includes("text/event-stream")) return quietEventStream(route);
		const pathname = new URL(route.request().url()).pathname;
		if (pathname === "/api/v1/agents/installers") return route.fulfill({json:{agents:[]}});
  if (pathname === "/api/v1/agents/auth-plans") return route.fulfill({json:{plans:[]}});
  if (pathname === "/api/v1/agents/install-jobs") return route.fulfill({json:{jobs:[]}});
  if (pathname === "/api/v1/agents/readiness" || pathname === "/api/v1/agents/readiness/ensure") return route.fulfill({ json: { agents: [agentReadiness("codex", "Codex")] } });
		if (pathname === `/api/v1/projects/${projectId}`) return route.fulfill({ json: { status: "ok", project: { id: projectId, agent: "codex", config: { worker: { agent: "codex" } } } } });
		if (pathname === `/api/v1/sessions/${chatSession}/conversation`) {
			const artifacts = artifact ? { files: [{ path: artifact.path, status: "added" }] } : undefined;
			return route.fulfill({ json: { conversationId: "conversation-ask-in-chat", sessionId: chatSession, harness: "codex", mode: "chat", controller: "ready", supportsFileReferences: true, latestSequence: 0, oldestSequence: 0, hasMoreBefore: false, turns: text ? [{ id: "parent-turn", state: "completed", requestedAt: "2026-10-27T00:00:00Z", completedAt: "2026-10-27T00:00:01Z", artifacts }] : [], messages: text ? [{ id: "parent-message", turnId: "parent-turn", sequence: 1, revision: 0, role: "assistant", text, streaming: false, createdAt: "2026-10-27T00:00:01Z" }] : [], activities: [], settings: {} } });
		}
		if (pathname === `/api/v1/sessions/${chatSession}/conversation/models`) return route.fulfill({ json: { models: [], selected: {} } });
		if (pathname === `/api/v1/sessions/${chatSession}/conversation/skills`) return route.fulfill({ json: { skills: [] } });
		if (pathname === `/api/v1/sessions/${chatSession}/interface-transition`) return route.fulfill({ json: { supported: true, targetMode: "tui" } });
		return route.fulfill({ json: { status: "ok" } });
	});
	const sentToChat = await stubWorkspace(page, chatSession, fullText, selectedPath);
	const inspector = files ? await openFilesTab(page, chatSession, projectId, selectedPath) : page.locator("#inspector");
	if (!files) await page.goto(`${origin}/#/projects/${projectId}/sessions/${chatSession}`, { waitUntil: "domcontentloaded" });
	const composer = page.getByRole("combobox", { name: "Message the agent" });
	// The shard's first spec compiles the chat surface cold in the dev server,
	// which can take longer than the default 5 s on a loaded CI runner.
	await expect(composer).toBeVisible({ timeout: 20_000 });
	return { inspector, composer, sentToChat };
}

test("a Markdown artifact thumbnail hides behind a file tab @T0", async ({ page }) => {
	const name = "report.md";
	const rawUrl = `http://127.0.0.1:8080/artifact-fixture/${name}`;
	const markdown = "# Draft artifact preview\n\nA Markdown report from this turn.";
	await page.route(rawUrl, (route) => route.fulfill({ contentType: "text/plain", body: markdown }));
	await openChatSession(page, after, filePath, `See \`${filePath}\`.`, false, {
		kind: "markdown", name, path: name, rawUrl, size: markdown.length, updatedAt: "2026-10-27T00:00:01Z",
	});
	const preview = page.getByRole("button", { name: /^Open report\.md, created in/, includeHidden: true }).getByText("Draft artifact preview", { exact: true });
	await expect(preview).toBeVisible();
	await page.getByRole("button", { name: `Open ${filePath} in Files` }).click();
	const file = page.getByTestId("session-file-workspace");
	await expect(file.getByText("value1", { exact: true })).toBeVisible();
	await expect(preview).toBeAttached();
	await expect(preview).toBeHidden();
	await page.getByRole("tab", { name: /^Add to chat/ }).click();
	await expect(preview).toBeVisible();
});

test("a CSV artifact lines up its columns, and text selected in it keeps columns and rows @T0", async ({ page }) => {
	const name = "rows.csv";
	const rawUrl = `http://127.0.0.1:8080/artifact-fixture/${name}`;
	const lines = Array.from({ length: 60 }, (_, index) => `${index},item ${index},,${index * 2}`);
	const csv = ["id,name,note,total", ...lines].join("\n");
	await page.route(rawUrl, (route) => route.fulfill({ contentType: "text/csv", body: csv }));
	await openChatSession(page, after, filePath, "See the table.", false, {
		kind: "file", name, path: name, rawUrl, size: csv.length, updatedAt: "2026-10-27T00:00:01Z",
	});
	await page.getByRole("button", { name: /^Open rows\.csv/ }).click();
	const table = page.getByRole("table").filter({ has: page.getByRole("button", { name: "total" }) });
	await expect(table.locator("tbody tr")).toHaveCount(60);
	const cell = table.getByRole("cell", { name: "item 0", exact: true });
	await expect(cell).toBeInViewport();
	const left = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().left);
	expect(Math.abs(await left(cell) - await left(table.getByRole("columnheader", { name: "name" })))).toBeLessThanOrEqual(1);
	const selected = await table.evaluate((element: HTMLTableElement) => {
		const rows = element.querySelectorAll<HTMLTableRowElement>("tbody tr");
		const range = document.createRange();
		range.setStart(rows[38]!.cells[0]!.firstChild!, 0);
		range.setEndAfter(rows[41]!.cells[3]!.firstChild!);
		getSelection()!.removeAllRanges();
		getSelection()!.addRange(range);
		return getSelection()!.toString();
	});
	expect(selected).toBe(lines.slice(38, 42).join("\n").replaceAll(",", "\t"));
});

async function openFilesTab(page: Page, id: string, project: string, selectedPath = filePath) {
	await page.goto(`${origin}/#/projects/${project}/sessions/${id}`, { waitUntil: "domcontentloaded" });
	const inspector = await openInspector(page);
	await openInspectorPanel(page, "files");
	await expect(page.getByRole("button", { name: `Collapse ${selectedPath}` })).toBeVisible();
	await expect(row(page, REVIEW, 4)).toBeVisible();
	return inspector;
}

async function openReviewFile(inspector: Locator, mode: "file" | "diff") {
	await inspector.getByRole("button", { name: "More actions", exact: true }).click();
	await inspector.page().getByRole("menuitem", { name: mode === "file" ? "Open full file" : "Open diff in center" }).click();
}

const REVIEW = "#inspector";
const CENTER = '[data-testid="session-file-workspace"]';

// Rows live in Pierre's open shadow root; Playwright's CSS engine pierces it.
function row(page: Page, scope: string, line: number, type = "context") {
	const kind = type === "context" ? '[data-line-type^="context"]' : `[data-line-type="${type}"]`;
	return page.locator(`${scope} diffs-container [data-line="${line}"]${kind}`).first();
}

const askButton = (page: Page) => page.locator("[data-selection-ask]");

/** Highlights code with the mouse, from the start of one row to the end of another. */
async function selectText(page: Page, from: Locator, to: Locator, { release = true } = {}) {
	await expect(from).toBeVisible();
	await expect(to).toBeVisible();
	// Pierre redraws rows once syntax highlighting loads (dropping a selection in
	// progress) and can load context above them (moving them); start once both
	// rows have stayed the same nodes in the same place for a second, which a
	// loaded machine running several workers needs.
	await expect.poll(async () => {
		const now = JSON.stringify([await from.boundingBox(), await to.boundingBox()]);
		return from.evaluate((element, position) => {
			const seen = window as unknown as { __aoRow?: Element; __aoPosition?: string };
			const same = seen.__aoRow === element && seen.__aoPosition === position;
			seen.__aoRow = element;
			seen.__aoPosition = position;
			return same;
		}, now);
	}, { intervals: [1000, 1000, 1000, 1000, 1000], timeout: 15_000 }).toBe(true);
	const a = (await from.boundingBox())!;
	const b = (await to.boundingBox())!;
	await page.mouse.move(a.x + 2, a.y + a.height / 2);
	await page.mouse.down();
	await page.mouse.move(b.x + Math.min(b.width - 2, 160), b.y + b.height / 2, { steps: 12 });
	if (release) await page.mouse.up();
}

/** The entire toolbar remains inside the visible window. */
async function expectButtonInView(page: Page) {
	const button = (await askButton(page).boundingBox())!;
	const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
	expect(button.x).toBeGreaterThanOrEqual(0);
	expect(button.x + button.width).toBeLessThanOrEqual(view.width);
	expect(button.y).toBeGreaterThanOrEqual(0);
	expect(button.y + button.height).toBeLessThanOrEqual(view.height);
}

test.beforeEach(async ({ page }) => {
	page.setDefaultNavigationTimeout(120_000);
	await page.emulateMedia({ reducedMotion: "reduce" });
	page.on("pageerror", (error) => { throw error; });
});

test.describe("Add to chat from highlighted code", () => {
	for (const mode of ["file", "diff", "chat"] as const) test(mode + ": remapped selection shortcut replaces Ctrl+L @P0", async ({ page }) => {
		const { inspector } = await openChatSession(page, after, filePath, "Highlight this chat sentence to add its text to the draft.");
		if (mode === "chat") {
			const body = page.getByRole("log", { name: "Conversation" }).locator("[data-chat-message-body]");
			const box = (await body.boundingBox())!;
			await page.mouse.move(box.x + 4, box.y + 10);
			await page.mouse.down();
			await page.mouse.move(box.x + 180, box.y + 10, { steps: 12 });
			await page.mouse.up();
		} else {
			await openReviewFile(inspector, mode);
			await selectText(page, row(page, CENTER, 3), row(page, CENTER, 6));
			await page.getByTestId("session-file-scroll").focus();
		}
		const toolbar = page.locator(mode === "chat" ? "[data-chat-selection-actions]" : "[data-selection-ask]");
		await expect(toolbar).toBeVisible();
		await page.evaluate(async () => {
			const modulePath = "/src/renderer/stores/keybindings-store.ts";
			const { useKeybindingsStore } = await import(/* @vite-ignore */ modulePath);
			await useKeybindingsStore.getState().setBindings("add-selection-to-chat", [{ key: "j", ctrl: true, meta: false, shift: true, alt: true }]);
		});
		const mac = await page.evaluate(() => /Mac/i.test(navigator.platform));
		const hint = mac ? "Add to chat (⌃⌥⇧J)" : "Add to chat (Ctrl+Alt+Shift+J)";
		const add = toolbar.getByRole("button", { name: "Add to chat", exact: true });
		if (mode === "chat") {
			await add.hover();
			// The button says Add to chat; its tooltip is the keys alone, drawn as
			// glyphs and spelled out in hidden text for screen readers.
			const tooltip = mac ? "Control + Option + Shift + J⌃⌥⇧J" : "Ctrl + Alt + Shift + JCtrlAltShiftJ";
			await expect(page.getByRole("tooltip")).toHaveText(tooltip);
		} else await expect(add).toHaveAttribute("title", hint);
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toHaveCount(0);
		await expect(toolbar).toBeVisible();
		await page.keyboard.press("Control+Alt+Shift+J");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await expect(toolbar).toBeHidden();
	});

	test("unsupported filename is refused before changing the draft or selection", async ({ page }) => {
		const {composer,sentToChat}=await openChatSession(page,after,"src/notes:v2.ts");
		await composer.fill("keep my question");
		await selectText(page,row(page,REVIEW,2),row(page,REVIEW,4));
		await askButton(page).getByRole("button",{name:"Add to chat"}).click();
		await expect(page.getByRole("alert")).toContainText("unsupported filename");
		await expect(page.getByRole("button",{name:"1 annotation"})).toHaveCount(0);
		await expect(composer).toHaveText("keep my question");
		await expect(askButton(page)).toBeVisible();
		expect(sentToChat).toHaveLength(0);
	});

	test("review list: the button follows a drag, asks about lines 2–4, and the chip sends their code", async ({ page }) => {
		const { composer, sentToChat } = await openChatSession(page);
		// The review header is slotted from the selected surface's light DOM,
		// so the file lookup must succeed on that same host (review regression).
		await expect.poll(() => row(page, REVIEW, 2).evaluate((element) => {
			const root = element.getRootNode();
			return root instanceof ShadowRoot ? root.host.querySelector("[data-review-item-id]")?.getAttribute("data-review-item-id") : undefined;
		})).toContain(filePath);
		await selectText(page, row(page, REVIEW, 2), row(page, REVIEW, 4), { release: false });
		// Shown while the selection is still being dragged, letting the drag through.
		await expect(askButton(page)).toBeVisible();
		await expect(askButton(page)).toHaveCSS("pointer-events", "none");
		await page.mouse.up();
		await expect(askButton(page)).not.toHaveCSS("pointer-events", "none");
		await expectButtonInView(page);

		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await expect(composer).toBeFocused();
		await expect(askButton(page)).toBeHidden();
		await page.keyboard.type("why three steps?");
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].text).toBe("why three steps?");
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 2, endLine: 4 });
		expect(sentToChat[0].fileReferences[0].lines.map(row => `${sentToChat[0].fileReferences[0].side === "file" ? "" : row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}${row.text}`).join("\n")).toBe("   step(2);\n   step(3);\n const value4 = 4;");
	});

	test("Escape dismisses a native mouse transcript selection without focusing the log", async ({ page }) => {
		await openChatSession(page, after, filePath, "Select this sentence with the mouse to dismiss its toolbar.", false);
		const body = page.getByRole("log", { name: "Conversation" }).locator("[data-chat-message-body]");
		await expect(body).toBeVisible();
		const box = (await body.boundingBox())!;
		await page.mouse.move(box.x + 4, box.y + 10);
		await page.mouse.down();
		await page.mouse.move(box.x + 180, box.y + 10, { steps: 12 });
		await page.mouse.up();
		const toolbar = page.locator("[data-chat-selection-actions]");
		await expect(toolbar).toBeVisible();
		expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
		await page.keyboard.press("Escape");
		await expect(toolbar).toBeHidden();
		await page.keyboard.press("Shift");
		await expect(toolbar).toBeHidden();
	});

	test("a tall chat selection flips below its first line, pins after scrolling, and keeps the disabled side-chat label", async ({ page }) => {
		const text = Array.from({ length: 80 }, (_, i) => `Selected parent context line ${i + 1}.`).join("\n\n");
		await openChatSession(page, after, filePath, text, false);
		const log = page.getByRole("log", { name: "Conversation" });
		await expect(log.locator("[data-chat-message-body]")).toBeVisible();
		await log.hover();
		await page.mouse.wheel(0, -100000);
		await expect.poll(() => log.evaluate(pane => pane.scrollTop)).toBe(0);
		const firstParagraph = log.locator("[data-chat-message-body] p").first();
		const firstBox = (await firstParagraph.boundingBox())!;
		await page.mouse.move(firstBox.x + 4, firstBox.y + 10);
		await page.mouse.down();
		await page.mouse.move(firstBox.x + 100, firstBox.y + 10, { steps: 8 });
		await page.mouse.up();
		expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
		const timing = await log.evaluate(async (pane) => {
			const body = pane.querySelector("[data-chat-message-body]")!;
			pane.scrollTop = 0;
			const paragraphs = body.querySelectorAll("p");
			const range = document.createRange();
			range.setStart(paragraphs[0].firstChild!, 0);
			const last = paragraphs[paragraphs.length - 1].lastChild!;
			range.setEnd(last, last.textContent!.length);
			const first = Array.from(range.getClientRects()).find(rect => rect.width > 0 && rect.height > 0)!;
			pane.scrollTop += first.top - pane.getBoundingClientRect().top - 20;
			const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range);
			const start = performance.now();
			document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
			await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			return { elapsed: performance.now() - start, visible: !!document.querySelector("[data-chat-selection-actions]") };
		});
		expect(timing.visible).toBe(true);
		console.log("selection release to two-frame visibility", timing.elapsed, "ms");
		const toolbar = page.locator("[data-chat-selection-actions]");
		await expect(toolbar).toBeVisible();
		await expect(toolbar.getByRole("button", { name: "Add to side chat" })).toBeDisabled();
		await expect(toolbar.locator("svg")).toHaveCount(0);
		const check = async () => {
			const pane = (await log.boundingBox())!;
			const box = (await toolbar.boundingBox())!;
			expect(Math.abs(box.y - pane.y - 8)).toBeLessThan(2);
			expect(box.x).toBeGreaterThanOrEqual(pane.x);
			expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width);
		};
		const firstBottom = await page.evaluate(() => Array.from(getSelection()!.getRangeAt(0).getClientRects()).find(rect => rect.width > 0 && rect.height > 0)!.bottom);
		expect(Math.abs((await toolbar.boundingBox())!.y - firstBottom - 6)).toBeLessThan(2);
		await log.evaluate((pane) => { pane.scrollTop += 300; });
		await check();
		const highlighted = await page.evaluate(() => getSelection()?.toString());
		if (activeElectron) {
			await activeElectron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].blur());
			await activeElectron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
		}
		await expect(toolbar).toBeVisible();
		expect(await page.evaluate(() => getSelection()?.toString())).toBe(highlighted);

		await page.keyboard.down("Escape");
		await page.keyboard.down("Escape");
		await page.keyboard.up("Escape");
		await expect(toolbar).toBeHidden();
		await page.keyboard.press("Shift");
		await expect(toolbar).toBeHidden();
		expect(await page.evaluate(() => getSelection()?.toString())).toBe(highlighted);
		await log.evaluate((pane) => {
			const selection = getSelection()!; selection.removeAllRanges();
			document.dispatchEvent(new Event("selectionchange"));
			const range = document.createRange(); range.selectNodeContents(pane.querySelector("[data-chat-message-body]")!);
			selection.addRange(range); document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
		});
		await expect(toolbar.getByRole("button", { name: "Add to side chat" })).toBeDisabled();
		const beforeGrowth = await log.evaluate((pane) => pane.scrollTop);
		await log.evaluate((pane) => {
			const line = document.createElement("p"); line.textContent = "Later streamed text outside the frozen selection.";
			pane.querySelector("[data-chat-message-body]")!.append(line);
		});
		await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
		expect(await log.evaluate((pane) => pane.scrollTop)).toBe(beforeGrowth);
		await check();
		if (activeElectron) {
			await activeElectron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25));
			await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
			await check();
			await activeElectron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
			await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
		}
		await page.screenshot({ path: test.info().outputPath("chat-selection.png") });
		await toolbar.getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
	});

	test("a tall file selection stays actionable while scrolling without recapturing rows", async ({ page }) => {
		const { inspector, composer, sentToChat } = await openChatSession(page);
		await openReviewFile(inspector, "file");
		await expect(row(page, CENTER, 80)).toBeAttached();
		await row(page, CENTER, 80).evaluate((element) => {
			const root = element.getRootNode() as ShadowRoot & { getSelection(): Selection };
			const first = root.querySelector('[data-line="1"][data-line-type="context"]')!;
			const range = document.createRange(); range.setStart(first, 0); range.setEndAfter(element);
			const selection = root.getSelection(); selection.removeAllRanges(); selection.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
		});
		await expect(askButton(page)).toBeVisible();
		const viewportTop = await row(page, CENTER, 80).evaluate((element) => {
			let node: Element | null = (element.getRootNode() as ShadowRoot).host;
			while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
			node!.scrollTop = 300;
			return Math.max(0, node!.getBoundingClientRect().top, node!.querySelector("[data-selection-toolbar-header]")?.getBoundingClientRect().bottom ?? 0);
		});
		await expect.poll(async () => (await askButton(page).boundingBox())?.y).toBeCloseTo(viewportTop + 8, 0);
		await expect(askButton(page).locator("svg")).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath("file-selection.png") });
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await composer.fill("Ask about this large selection"); await composer.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].fileReferences[0]).toMatchObject({line:1,endLine:80});
		expect(sentToChat[0].fileReferences[0].lines).toHaveLength(80);
	});

	test("Cmd/Ctrl+L asks about the highlighted lines", async ({ page }) => {
		await openChatSession(page);
		await selectText(page, row(page, REVIEW, 8), row(page, REVIEW, 9));
		await expect(askButton(page)).toBeVisible();
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
	});

	test("a highlight across removed and added lines quotes both, with markers", async ({ page }) => {
		const { sentToChat } = await openChatSession(page);
		await selectText(page, row(page, REVIEW, 5, "change-deletion"), row(page, REVIEW, 7, "change-addition"));
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].fileReferences[0].lines.map(row => `${sentToChat[0].fileReferences[0].side === "file" ? "" : row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}${row.text}`).join("\n")).toBe("-  step(5);\n+  step(5, { retry: true });\n   step(6);\n+  logStep(6);");
	});

	test("in a split diff, old-side lines keep their old numbers", async ({ page }) => {
		const { inspector } = await openChatSession(page);
		await inspector.getByRole("button", { name: "View options" }).click();
		await page.getByRole("menuitemradio", { name: "Split" }).click();
		const oldRow = (line: number) => page.locator(`${REVIEW} diffs-container [data-deletions] [data-line="${line}"]`).first();
		await selectText(page, oldRow(6), oldRow(7));
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
	});

	test("the full file in the centre: asking brings Chat forward with the file's lines", async ({ page }) => {
		const { inspector, composer, sentToChat } = await openChatSession(page);
		await openReviewFile(inspector, "file");
		await selectText(page, row(page, CENTER, 3), row(page, CENTER, 6));
		await expectButtonInView(page);
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(composer).toBeVisible();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].fileReferences[0].lines.map(row => `${sentToChat[0].fileReferences[0].side === "file" ? "" : row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}${row.text}`).join("\n")).toBe("  step(3);\nconst value4 = 4;\n  step(5, { retry: true });\n  step(6);");
	});

	test("the diff in the centre: asking about a range across a change", async ({ page }) => {
		const { inspector } = await openChatSession(page);
		await openReviewFile(inspector, "diff");
		await selectText(page, row(page, CENTER, 4), row(page, CENTER, 7, "change-addition"));
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
	});

	for (const mode of ["file", "diff"] as const) test(mode + ": Ctrl+L adds the highlighted code from the focused center viewport", async ({ page }) => {
		const { inspector, composer, sentToChat } = await openChatSession(page);
		await openReviewFile(inspector, mode);
		const viewport = page.getByTestId("session-file-scroll");
		await expect(viewport).toBeFocused();
		await selectText(page, row(page, CENTER, 3), row(page, CENTER, 6));
		await expect(askButton(page)).toBeVisible();
		await viewport.focus();
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await expect(composer).toBeFocused();
		await expect(askButton(page)).toBeHidden();
		await composer.fill("Explain the selected code");
		await composer.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].fileReferences).toHaveLength(1);
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 3, endLine: 6, side: mode === "file" ? "file" : "new" });
		expect(sentToChat[0].fileReferences[0].lines.map(row => row.text)).toEqual([
			"  step(3);", "const value4 = 4;", ...(mode === "diff" ? ["  step(5);"] : []), "  step(5, { retry: true });", "  step(6);",
		]);
	});

	test("Ctrl+L adds a live file preview while workspace metadata is pending", async ({ page }) => {
		const { inspector, composer } = await openChatSession(page);
		let releaseMetadata!: () => void;
		const metadata = new Promise<void>(resolve => { releaseMetadata = resolve; });
		await page.route(/\/workspace\/file(?:\?|$)/, async route => {
			await metadata;
			await route.fallback();
		});
		try {
			await openReviewFile(inspector, "file");
			const viewport = page.getByTestId("session-file-scroll");
			await expect(viewport.locator("[data-selection-toolbar-scope]")).toHaveCSS("overflow-y", "auto");
			await selectText(page, row(page, CENTER, 3), row(page, CENTER, 6));
			await expect(askButton(page)).toBeVisible();
			await viewport.focus();
			await page.keyboard.press("ControlOrMeta+L");
			await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
			await expect(composer).toBeFocused();
			await expect(askButton(page)).toBeHidden();
		} finally {
			releaseMetadata();
		}
	});

	for (const mode of ["file", "diff"] as const) test(mode + ": selection survives idle, focus and background cache completion", async ({ page }) => {
		const { inspector } = await openChatSession(page);
		await openReviewFile(inspector, mode);
		const first = row(page, CENTER, 3);
		await selectText(page, first, row(page, CENTER, 6));
		await expect(askButton(page)).toBeVisible();
		await first.evaluate(element => { (window as unknown as { selectionProbe: Element }).selectionProbe = element; });
		await page.evaluate(async () => {
			const modulePath = "/src/renderer/lib/query-client.ts";
			const { queryClient } = await import(/* @vite-ignore */ modulePath);
			// A cache write represents a request already in flight when selection began.
			queryClient.setQueriesData({ predicate: (query: { state: { data?: unknown } }) => {
				const data = query.state.data as { path?: string; content?: string } | undefined;
				return data?.path === "src/retry.ts" && typeof data.content === "string";
			} }, (data: { content: string; fileFingerprint?: string } | undefined) => data ? { ...data, content: data.content + "\n// refreshed", fileFingerprint: "new-background-revision" } : data);
			window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus"));
		});
		await page.waitForTimeout(6000); // Exceed the viewer's five-second freshness interval.
		await expect(askButton(page)).toBeVisible();
		expect(await first.evaluate(element => element === (window as unknown as { selectionProbe: Element }).selectionProbe)).toBe(true);
		await askButton(page).getByRole("button", { name: "Add to chat" }).click();
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
	});

	test("the button hides on Escape and when scrolled away (returning when back), and survives the rows redrawing", async ({ page }) => {
		const { inspector, sentToChat } = await openChatSession(page);
		await selectText(page, row(page, REVIEW, 2), row(page, REVIEW, 4));
		await expect(askButton(page)).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(askButton(page)).toBeHidden();

		await openReviewFile(inspector, "file");
		await selectText(page, row(page, CENTER, 3), row(page, CENTER, 6));
		await expect(askButton(page)).toBeVisible();
		const scroll = (where: "past" | "top") => row(page, CENTER, 6).evaluate((element, to) => {
			let node: Element | null = (element.getRootNode() as ShadowRoot).host;
			while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
			if (!node) return;
			if (to === "top") node.scrollTo(0, 0);
			else node.scrollBy(0, element.getBoundingClientRect().bottom - node.getBoundingClientRect().top + 4);
		}, where);
		await scroll("past");
		await expect(askButton(page)).toBeHidden();
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toHaveCount(0);
		await expect(askButton(page)).toBeHidden();
		await scroll("top");
		await expect(askButton(page)).toBeVisible();

		// Replace every row with a fresh copy, as the viewer does when it redraws.
		// The selection survives the rebuild (so a drag or shift+click anchor
		// outlives it), and the button with it.
		await page.locator(`${CENTER} diffs-container`).first().evaluate((host) => {
			for (const column of host.shadowRoot!.querySelectorAll("[data-content]")) {
				column.replaceChildren(...[...column.children].map((child) => child.cloneNode(true)));
			}
		});
		await expect(askButton(page)).toBeVisible();
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.type("why these lines?");
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].text).toBe("why these lines?");
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 3, endLine: 6 });
	});

	test("whole-line boundaries survive repeated redraws without attaching the following line", { tag: "@P0" }, async ({ page }) => {
		const { sentToChat } = await openChatSession(page);
		await row(page, REVIEW, 2).evaluate(element => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			const root = element.getRootNode() as ShadowRoot & { getSelection: () => Selection };
			const end = root.querySelector('[data-line="4"][data-line-type]')!;
			root.getSelection().setBaseAndExtent(element, 0, end, 0);
			document.dispatchEvent(new Event("selectionchange"));
		});
		await expect(askButton(page)).toBeVisible();
		for (let redraw = 0; redraw < 2; redraw++) {
			await page.locator(`${REVIEW} diffs-container`).first().evaluate(async host => {
				for (const column of host.shadowRoot!.querySelectorAll("[data-content]")) {
					column.replaceChildren(...[...column.children].map(child => child.cloneNode(true)));
				}
				await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			});
			await expect.poll(() => row(page, REVIEW, 2).evaluate(element =>
				(element.getRootNode() as ShadowRoot & { getSelection: () => Selection }).getSelection().toString(),
			)).toBe("  step(2);\n  step(3);\n");
			await expect(askButton(page)).toBeVisible();
		}
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.type("explain these two lines");
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 2, endLine: 3 });
		expect(sentToChat[0].fileReferences[0].lines.map(line => line.text)).toEqual(["  step(2);", "  step(3);"]);
	});

	test("a plain click in the code shows no button", async ({ page }) => {
		await openChatSession(page);
		await row(page, REVIEW, 3).click({ position: { x: 40, y: 8 } });
		await page.waitForTimeout(400);
		await expect(askButton(page)).toBeHidden();
	});

	for (const action of ["Escape", "click-away"] as const) test(`${action} stays dismissed when rows redraw in the same frame`, { tag: "@P0" }, async ({ page }) => {
		await openChatSession(page);
		await row(page, REVIEW, 2).evaluate(element => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			const root = element.getRootNode() as ShadowRoot & { getSelection: () => Selection };
			const end = root.querySelector('[data-line="4"][data-line-type]')!;
			root.getSelection().setBaseAndExtent(element, 0, end, end.childNodes.length);
			document.dispatchEvent(new Event("selectionchange"));
		});
		await expect(askButton(page)).toBeVisible();
		const dismissed = await page.locator(`${REVIEW} diffs-container`).first().evaluate(async (host, action) => {
			const root = host.shadowRoot as ShadowRoot & { getSelection: () => Selection };
			const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
			if (action === "Escape") document.dispatchEvent(escape);
			else {
				document.body.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
				root.getSelection().removeAllRanges();
				document.dispatchEvent(new Event("selectionchange"));
			}
			const cleared = root.getSelection().anchorNode === null;
			for (const column of root.querySelectorAll("[data-content]")) {
				column.replaceChildren(...[...column.children].map(child => child.cloneNode(true)));
			}
			await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			return { handled: escape.defaultPrevented, cleared, restored: root.getSelection().toString() };
		}, action);
		expect(dismissed).toEqual({ handled: action === "Escape", cleared: true, restored: "" });
		await expect(askButton(page)).toBeHidden();
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toHaveCount(0);
	});

	test("shift+click extends the highlight across lines", { tag: "@P0" }, async ({ page }) => {
		const { sentToChat } = await openChatSession(page);
		await selectText(page, row(page, REVIEW, 2), row(page, REVIEW, 4));
		await expect(askButton(page)).toBeVisible();
		const box = (await row(page, REVIEW, 6).boundingBox())!;
		await page.keyboard.down("Shift");
		await page.mouse.click(box.x + 60, box.y + box.height / 2);
		await page.keyboard.up("Shift");
		// Extending the selection keeps the toolbar by its first selected line.
		await expect.poll(async () => {
			const button = await askButton(page).boundingBox();
			const line = await row(page, REVIEW, 2).boundingBox();
			return button && line && button.y > line.y - button.height - 24 && button.y < line.y + line.height + 24;
		}, { timeout: 5_000 }).toBe(true);
		await expectButtonInView(page);
		await expect(askButton(page).getByRole("button", { name: "Add to chat" })).toBeEnabled();
		await expect(askButton(page)).not.toHaveCSS("pointer-events", "none");
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.type("why these lines?");
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].text).toBe("why these lines?");
		expect(sentToChat[0].fileReferences).toHaveLength(1);
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 2, endLine: 6 });
		expect(sentToChat[0].fileReferences[0].lines.map(line => line.text)).toEqual([
			"  step(2);", "  step(3);", "const value4 = 4;", "  step(5);", "  step(5, { retry: true });", "  step(6);",
		]);
	});

	test("a redraw mid-drag keeps the selection when dragging continues", { tag: "@P0" }, async ({ page }) => {
		const { sentToChat } = await openChatSession(page);
		await selectText(page, row(page, REVIEW, 2), row(page, REVIEW, 4), { release: false });
		// Replace every row with a fresh copy WHILE the button is still held, as
		// the viewer does when a loaded highlighter re-tokenizes or a snapshot lands.
		await page.locator(`${REVIEW} diffs-container`).first().evaluate(async (host) => {
			for (const column of host.shadowRoot!.querySelectorAll("[data-content]")) {
				column.replaceChildren(...[...column.children].map((child) => child.cloneNode(true)));
			}
			await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		});
		const extended = (await row(page, REVIEW, 6).boundingBox())!;
		await page.mouse.move(extended.x + 60, extended.y + extended.height / 2, { steps: 8 });
		await page.mouse.up();
		await expect(askButton(page)).toBeVisible();
		// Visibility also holds during dragging; wait for the release capture.
		await expect(askButton(page).getByRole("button", { name: "Add to chat" })).toBeEnabled();
		await expect(askButton(page)).not.toHaveCSS("pointer-events", "none");
		await page.keyboard.press("ControlOrMeta+L");
		await expect(page.getByRole("button", { name: "1 annotation" })).toBeVisible();
		await page.keyboard.type("why these lines?");
		await page.keyboard.press("Enter");
		await expect.poll(() => sentToChat.length).toBe(1);
		expect(sentToChat[0].text).toBe("why these lines?");
		expect(sentToChat[0].fileReferences).toHaveLength(1);
		expect(sentToChat[0].fileReferences[0]).toMatchObject({ path: filePath, line: 2, endLine: 6 });
		expect(sentToChat[0].fileReferences[0].lines.map(line => line.text)).toEqual([
			"  step(2);", "  step(3);", "const value4 = 4;", "  step(5);", "  step(5, { retry: true });", "  step(6);",
		]);
	});

	test("the gutter + still opens the single-line feedback composer, and sits clear of the code and the line number", async ({ page }) => {
		await openChatSession(page);
		await row(page, REVIEW, 4).hover();
		const plus = page.locator(REVIEW).getByRole("button", { name: "Add feedback" }).last();
		await expect(plus).toBeVisible();
		const box = (await plus.boundingBox())!;
		const code = (await row(page, REVIEW, 4).boundingBox())!;
		const digits = await page.locator(`${REVIEW} diffs-container`).first().evaluate((host) => [...host.shadowRoot!.querySelectorAll("[data-line-number-content]")]
			.map((element) => element.getBoundingClientRect()).filter((rect) => rect.width > 0).map(({ left, right, top, bottom }) => ({ left, right, top, bottom })));
		// A drag from the start of a line selects its text instead of pressing the +.
		expect(box.x + box.width).toBeLessThanOrEqual(code.x);
		expect(digits.some((digit) => digit.top < box.y + box.height && box.y < digit.bottom && box.x + box.width > digit.left && digit.right > box.x)).toBe(false);
		await plus.click();
		await expect(page.getByPlaceholder("Describe what the agent should change")).toBeVisible();
	});
});

test("a TUI session has no Chat composer, so highlighting offers no Add to chat", async ({ page }) => {
	page.on("pageerror", (error) => { throw error; });
	await installFakeBridge(page);
	await page.route("http://127.0.0.1:8080/api/v1/**", (route) => (route.request().headers().accept?.includes("text/event-stream") ? quietEventStream(route) : route.fallback()));
	await stubWorkspace(page, "demo-working");
	await openFilesTab(page, "demo-working", "ao-demo");
	await selectText(page, row(page, REVIEW, 2), row(page, REVIEW, 4));
	await page.waitForTimeout(400);
	await expect(askButton(page)).toHaveCount(0);
});

test("file annotations show captured code and open a verified selected range", async ({page})=>{
 const {inspector,composer}=await openChatSession(page);
 await page.route("**/conversation/file-references/resolve",route=>{
  const ref=route.request().postDataJSON() as ChatFileReference;
  return route.fulfill({json:{state:"unchanged",path:ref.path,line:ref.line,endLine:ref.endLine,side:ref.side}});
 });
 await openReviewFile(inspector, "file");
 await selectText(page,row(page,CENTER,3),row(page,CENTER,4));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await expect(composer).toBeVisible();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await expect(page.getByRole("button",{name:/^Open file:/})).toBeVisible();
 await expect(page.locator("pre").filter({hasText:"const value4 = 4;"}).last()).toBeVisible();
 const preview=page.getByRole("dialog").locator("pre");
 await preview.evaluate(element=>{
  const range=document.createRange();range.selectNodeContents(element);
  window.getSelection()!.removeAllRanges();window.getSelection()!.addRange(range);
 });
 // Dispatch without pointer-down so the selection remains intact.
 await preview.dispatchEvent("click");
 await expect(page.getByRole("dialog")).toBeVisible();
 await preview.evaluate(()=>window.getSelection()!.removeAllRanges());
 await preview.click();
 await expect(page.locator(CENTER)).toBeVisible();
 await expect(row(page,CENTER,3)).toHaveAttribute("data-selected-line");
 await expect(row(page,CENTER,4)).toHaveAttribute("data-selected-line");
 await row(page,CENTER,3).click();
 await expect(row(page,CENTER,3)).toHaveAttribute("data-selected-line");
 await page.keyboard.press("Escape");
 await expect(row(page,CENTER,3)).not.toHaveAttribute("data-selected-line");
 await page.getByRole("tab",{name:/Add to chat/}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await page.getByRole("button",{name:/^Open file:/}).focus();
 await page.keyboard.press("Enter");
 await expect(row(page,CENTER,3)).toHaveAttribute("data-selected-line");
 await row(page,CENTER,8).click();
 await expect(row(page,CENTER,3)).not.toHaveAttribute("data-selected-line");
 await page.getByRole("tab",{name:/Add to chat/}).click();
 await expect(page.getByRole("button",{name:"1 annotation"})).toBeVisible();
});

test("sent file annotations retain their captured preview after restoring conversation history",async({page})=>{
 const {composer,sentToChat}=await openChatSession(page);
 await page.route(url=>url.pathname===`/api/v1/sessions/${chatSession}/conversation`,route=>{
  const sent=sentToChat[0];
  return route.fulfill({json:{conversationId:"conversation-ask-in-chat",sessionId:chatSession,harness:"codex",mode:"chat",controller:"ready",supportsFileReferences:true,latestSequence:sent?1:0,oldestSequence:0,hasMoreBefore:false,turns:[],activities:[],settings:{},messages:sent?[{id:"durable-file-message",sequence:1,revision:0,role:"user",origin:"human",text:sent.text,clientMessageId:"sent-file",createdAt:"2026-10-17T00:00:00Z",content:sent.fileReferences.map(fileReference=>({type:"file_reference",fileReference,annotationId:fileReference.id,annotationOrder:fileReference.order}))}]:[]}});
 });
 await selectText(page,row(page,REVIEW,3),row(page,REVIEW,4));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await page.keyboard.type("explain captured code");await page.keyboard.press("Enter");
 await expect.poll(()=>sentToChat.length).toBe(1);
 await expect(composer).toHaveText("");
 await page.reload();
 await expect(page.locator("[data-sent-annotation] pre").filter({hasText:"const value4 = 4;"})).toBeVisible();
 expect(sentToChat[0].text).toBe("explain captured code");
 expect(sentToChat[0].fileReferences[0].lines.some(row=>row.text==="const value4 = 4;")).toBe(true);
});

test("shortens only the displayed file preview and sends every captured row", async ({ page }) => {
	const { inspector, composer, sentToChat } = await openChatSession(page);
	await openReviewFile(inspector, "file");
	await selectText(page, row(page, CENTER, 3), row(page, CENTER, 11));
	await askButton(page).getByRole("button", { name: "Add to chat" }).click();
	await page.getByRole("button", { name: "1 annotation" }).click();
	const preview = page.getByRole("dialog").locator("pre");
	await expect(preview).toHaveClass(/line-clamp-6/);
	await expect(preview).not.toContainText("const value10 = 10;");
	await page.getByRole("button", { name: "Show more", exact: true }).click();
	await expect(preview).toContainText("const value10 = 10;");
	await page.getByRole("button", { name: "Show less", exact: true }).click();
	await expect(preview).not.toContainText("const value10 = 10;");
	await page.keyboard.press("Escape");
	await composer.click();
	await page.keyboard.type("explain the complete selection");
	await page.keyboard.press("Enter");
	await expect.poll(() => sentToChat.length).toBe(1);
	expect(sentToChat[0].fileReferences[0].lines).toHaveLength(9);
	expect(sentToChat[0].fileReferences[0].lines.at(-1)?.text).toBe("const value10 = 10;");
	expect(sentToChat[0].fileReferences[0].truncated).toBe(false);
});

test("sends CRLF selections with blank and whitespace-only rows intact", async ({ page }) => {
 const lines = after.split("\n");
 lines.splice(0,5,"services:","","  web:"," \t","    image: example");
 const fullText = lines.join("\r\n");
 const {inspector,composer,sentToChat}=await openChatSession(page,fullText);
 await openReviewFile(inspector, "file");
 await selectText(page,row(page,CENTER,1),row(page,CENTER,5));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await composer.focus();await page.keyboard.press("Enter");
 await expect.poll(()=>sentToChat.length).toBe(1);
 expect(sentToChat[0].fileReferences).toHaveLength(1);
 const ref=sentToChat[0].fileReferences[0];
 expect(ref.lines.map(row=>row.text)).toEqual(["services:","","  web:"," \t","    image: example"]);
 expect(ref).toMatchObject({line:1,endLine:5,truncated:false});
});

test("mixed diff annotations preserve the new side of trailing context",async({page})=>{
 test.setTimeout(60_000);
 await openChatSession(page);
 let selected:ChatFileReference|undefined;
 await page.route("**/conversation/file-references/resolve",route=>{
  selected=route.request().postDataJSON() as ChatFileReference;
  return route.fulfill({json:{state:"unchanged",path:selected.path,line:selected.line,endLine:selected.endLine,side:selected.side}});
 });
 await selectText(page,row(page,REVIEW,5,"change-deletion"),row(page,REVIEW,8));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await page.getByRole("button",{name:/^Open file:/}).click();
 expect(selected?.endSide).toBe("new");
 expect(selected?.lines.at(-1)).toMatchObject({kind:"context",side:"new",oldNo:7,newNo:8});
 await expect(row(page,CENTER,5,"change-deletion")).toHaveAttribute("data-selected-line");
 await expect(row(page,CENTER,8)).toHaveAttribute("data-selected-line");
});

test("opens and highlights a CRLF selection containing blank rows", async ({page}) => {
 const lines=after.split("\n");lines.splice(12,5,"services:","","  web:"," \t","    image: example");
 const {inspector}=await openChatSession(page,lines.join("\r\n"));
 let captured:ChatFileReference|undefined;
 await page.route("**/conversation/file-references/resolve",route=>{
  captured=route.request().postDataJSON() as ChatFileReference;
  if(captured.lines.some(row=>/[\r\n\0]/.test(row.text)))return route.fulfill({status:400,json:{code:"CHAT_FILE_REFERENCE_INVALID"}});
  return route.fulfill({json:{state:"unchanged",path:captured.path,line:captured.line,endLine:captured.endLine,side:captured.side}});
 });
 await openReviewFile(inspector, "file");
 await selectText(page,row(page,CENTER,13),row(page,CENTER,17));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await page.getByRole("button",{name:/^Open file:/}).click();
 for(const n of [13,14,15,16,17])await expect(row(page,CENTER,n)).toHaveAttribute("data-selected-line");
 expect(captured?.lines.map(row=>row.text)).toEqual(["services:","","  web:"," \t","    image: example"]);
});


test("changed annotations open the file without a highlight and missing files stay closed",async({page})=>{
 await openChatSession(page);
 let state="unchanged";
 await page.route("**/conversation/file-references/resolve",route=>{
  const ref=route.request().postDataJSON() as ChatFileReference;
  return route.fulfill({json:{state,path:ref.path,line:ref.line,endLine:ref.endLine,side:ref.side}});
 });
 await selectText(page,row(page,REVIEW,3),row(page,REVIEW,4));
 await askButton(page).getByRole("button",{name:"Add to chat"}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await page.getByRole("button",{name:/^Open file:/}).click();
 await expect(row(page,CENTER,3)).toHaveAttribute("data-selected-line");
 state="changed";
 await page.getByRole("tab",{name:/Add to chat/}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await expect(page.getByRole("dialog").getByRole("status")).toContainText("Source changed");
 await page.getByRole("button",{name:/^Open file:/}).click();
 await expect(page.locator(CENTER)).toBeVisible();
 await expect(row(page,CENTER,3)).not.toHaveAttribute("data-selected-line");
 await expect(row(page,CENTER,4)).not.toHaveAttribute("data-selected-line");
 state="unavailable";
 await page.getByRole("tab",{name:/Add to chat/}).click();
 await page.getByRole("button",{name:"1 annotation"}).click();
 await expect(page.getByRole("dialog").getByRole("status")).toContainText("Source unavailable");
 await expect(page.getByRole("button",{name:/^Open file:/})).toHaveCount(0);
 await page.getByRole("dialog").locator("pre").click();
 await expect(page.getByRole("dialog")).toBeVisible();
 await expect(page.locator(CENTER)).not.toBeVisible();
});


test("chat selection toolbar follows its start, pins while scrolled, and supports the primary shortcut", { tag: "@P0" }, async ({ page }) => {
 await openChatSession(page, after, filePath, Array.from({length:80},(_,i)=>`Selected context paragraph ${i+1}.`).join("\n\n"), false);
 const pane=page.getByRole("log",{name:"Conversation"});
 await expect(pane.locator("[data-chat-message-body] p").first()).toBeVisible();
 await pane.focus();
 await pane.hover();
 await page.mouse.wheel(0, -100000);
 await expect.poll(() => pane.evaluate(element => element.scrollTop)).toBe(0);
 await pane.evaluate(element=>{
  element.scrollTop=0;
  const paragraphs=element.querySelectorAll("[data-chat-message-body] p");
  const range=document.createRange();range.setStart(paragraphs[3].firstChild!,0);
  const last = paragraphs[paragraphs.length-1].lastChild!; range.setEnd(last,last.textContent!.length);
  getSelection()!.removeAllRanges();getSelection()!.addRange(range);
  element.dispatchEvent(new PointerEvent("pointerup",{bubbles:true}));
 });
 const toolbar=page.locator("[data-chat-selection-actions]");
 await expect(toolbar).toBeVisible();
 const follows=async()=>{
  const first=await page.evaluate(()=>getSelection()!.getRangeAt(0).getClientRects()[0].top);
  const box=(await toolbar.boundingBox())!;
  expect(Math.abs(box.y+box.height+6-first)).toBeLessThan(2);
 };
 await expect(async()=>await follows()).toPass();
 await page.screenshot({path:test.info().outputPath("chat-following.png")});
 await pane.evaluate(element => {
  const first = getSelection()!.getRangeAt(0).getClientRects()[0];
  element.scrollTop += first.top - element.getBoundingClientRect().top - 20;
 });
 await expect(async () => {
  const first = await page.evaluate(() => getSelection()!.getRangeAt(0).getClientRects()[0].bottom);
  const box = (await toolbar.boundingBox())!;
  expect(Math.abs(box.y - first - 6)).toBeLessThan(2);
 }).toPass();
 await page.screenshot({path:test.info().outputPath("chat-flipped-below.png")});
 await pane.evaluate(element=>{element.scrollTop=500;});
 await expect(async()=>{
  const bounds=(await pane.boundingBox())!,box=(await toolbar.boundingBox())!;
  expect(Math.abs(box.y-bounds.y-8)).toBeLessThan(2);
 }).toPass();
 await page.screenshot({path:test.info().outputPath("chat-pinned.png")});
 await pane.evaluate(element=>{element.scrollTop=0;});
 await expect(async()=>await follows()).toPass();
 const mac=await page.evaluate(()=>/Mac/i.test(navigator.platform));
 await page.keyboard.press(mac?"Meta+l":"Control+l");
 await expect(page.getByRole("button",{name:"1 annotation"})).toBeVisible();
 await expect(toolbar).toHaveCount(0);
});
