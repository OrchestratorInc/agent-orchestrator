#!/usr/bin/env node
// Step 4 of the harness workflow: drive the REAL AO desktop app the way a
// user does and save a screenshot at every checkpoint, pass or fail.
//
// Start the dev app with a debugging port (see SKILL.md step 4), then:
//   node scripts/ui_audit.mjs --harness codex --out ~/Desktop/agents/ao-audit-reports/run-ui
//
// Checkpoints: harness listed → install → account/models → auth → update (v0:
// skipped) → New Task agent → New Task models → spawn and run (TUI and/or
// Chat). Writes <out>/NN-<checkpoint>-<STATUS>.png, ui-report.json, ui-report.md.
//
// Selectors are in SELECTORS below; update them there when the UI changes.

import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Agents settings page layout (current main): a list of harnesses; each opens a
// detail view with Account, Models and Health tabs.
export const SELECTORS = Object.freeze({
  settingsButton: { role: "button", name: "Settings" },
  settingsDialog: '[data-testid="settings-page"]',
  settingsClose: { role: "button", name: /^(Back|Close settings)$/ },
  navSection: (name) => ({ role: "button", name }),
  harnessSection: '[data-testid="settings-section"][data-section="harness"]',
  harnessSearch: { label: "Search agents" },
  harnessListItem: (id) => `button[data-agent="${id}"]`,
  harnessDetail: (id) => `[data-harness-detail] div[data-agent="${id}"]`,
  harnessName: (id) => `#harness-agent-${id}`,
  tab: (name) => ({ role: "tab", name }),
  primaryAction: "[data-harness-primary-action]",
  progress: '[role="status"] button[aria-busy="true"]',
  loginButton: { role: "button", name: /^(Login|Log in|Log in again|Sign in|Sign in again|Set up|Refresh login|Retry login)$/ },
  updateButton: { role: "button", name: /^Update$/ },
  authTerminal: '[data-testid="harness-auth-terminal"]',
  modelList: '[aria-label="Available models"]',
  modelRow: '[aria-label="Available models"] li',
  modelsMessage: /reported no models|to see its models|to load its models|Could not load models/,
  modelsSummary: /\d+ of \d+ shown in model pickers/,
  checkAgain: { role: "button", name: "Check again" },
  agentModelPicker: { role: "button", name: /^Agent, model and reasoning effort/ },
  pickerAgent: (id) => `[role="menu"] button[role="radio"][data-agent="${id}"]`,
  pickerModel: '[role="menu"] [role="menuitemradio"]:not([aria-disabled="true"])',
  taskField: '[contenteditable="true"][aria-label="Message the agent"]',
  submit: { role: "button", name: "Send message" },
  sessionDetail: '[data-testid="session-detail"]',
  terminal: '[data-testid="session-terminal"]',
  chat: 'section[data-session-mode="chat"]',
  chatMessages: "[data-chat-message-role=assistant]",
  interfaceSetting: { label: /Default session interface/ },
});

// Status words the Account and Health tabs show (frontend i18n en.json).
const STATUS_TEXT = {
  connected: /\bConnected\b/,
  unverified: /Credentials not verified|\bConfigured\b/,
  signedOut: /Signed out|Not set up|Login required|Not connected/,
  notInstalled: /Not installed|Installation status unknown/,
  installed: /Installed version|Last observed version/,
  installFailed: /Installation failed|Retry install/,
};

function loadPlaywright(repo) {
  const require = createRequire(join(resolve(repo), "frontend", "package.json"));
  for (const name of ["playwright-core", "playwright", "@playwright/test"]) {
    try { return require(name); } catch { /* try the next package */ }
  }
  throw new Error(`Playwright is not installed in ${resolve(repo)}/frontend. Run \`npm ci\` in that frontend once.`);
}

const locate = (scope, spec) => (typeof spec === "string" ? scope.locator(spec)
  : spec.role ? scope.getByRole(spec.role, { name: spec.name })
  : scope.getByLabel(spec.label));

async function visible(locator, timeout = 5_000) {
  try { await locator.first().waitFor({ state: "visible", timeout }); return true; } catch { return false; }
}

// First-run dialogs that cover the app (e.g. "Import projects from your
// earlier AO?"). Only a defer-style answer is clicked, never one that decides
// for the user (Proceed, Don't Migrate); anything else is left for a human.
const DEFER_BUTTON = /^(Skip|Not now|Later|Maybe later|Dismiss)$/;

export async function dismissBlockingDialogs(page, context) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Any open dialog that offers a defer answer, wherever it sits in the stack.
    const dialog = page.locator('[role="dialog"], [role="alertdialog"]')
      .filter({ has: page.getByRole("button", { name: DEFER_BUTTON }) }).last();
    if (!(await visible(dialog, 300))) return;
    const title = ((await dialog.getByRole("heading").first().textContent().catch(() => "")) ?? "").trim();
    const defer = dialog.getByRole("button", { name: DEFER_BUTTON }).first();
    const label = ((await defer.textContent()) ?? "").trim();
    await defer.click();
    context.dismissed.push(`${title || "dialog"} → ${label}`);
    console.error(`dismissed first-run dialog "${title}" with ${label}`);
    await page.waitForTimeout(500);
  }
}

// A run that was stopped can leave New Task or Settings open; close them so
// every audit starts from the same screen.
async function resetToHome(page, context) {
  await dismissBlockingDialogs(page, context);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await visible(page.locator('[role="dialog"]'), 300))) break;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => { window.location.hash = "#/"; });
  await page.waitForTimeout(800);
  await dismissBlockingDialogs(page, context);
}

// The app's own daemon, for what the audit must undo: the default interface it
// changes and the sessions it starts.
async function daemonApi(page) {
  const port = await page.evaluate(async () => (await window.ao?.daemon?.getStatus?.())?.port);
  if (!port) throw new Error("the app did not report its daemon's port, so the audit could not undo its changes; nothing was changed");
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method, headers: body && { "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return response.json().catch(() => null);
  };
  return { port: String(port), call };
}

// A change in the app that the audit must undo. Undo waits for it to finish,
// and none starts once the run is stopping.
async function change(context, action) {
  if (context.stopping) await new Promise(() => {});
  context.pending = action();
  return context.pending;
}

// Submits the task and returns the ID of the session the app's daemon created
// for it, "" when it confirmed none. The page can show another session if the
// user opens one meanwhile, so its URL does not say which session is ours.
async function submitTask(page, context, port, prompt) {
  let requestId;
  let retrying = false;
  const created = page.waitForResponse(async (response) => {
    const request = response.request();
    const url = new URL(request.url());
    if (request.method() !== "POST" || url.port !== port || !/^\/api\/v1\/(sessions|orchestrators\/delegate)$/.test(url.pathname)) return false;
    try {
      const body = request.postDataJSON();
      if ((body.brief ?? body.prompt)?.trim() !== prompt.trim() || body.clientRequestId !== (requestId ??= body.clientRequestId)) return false;
    } catch { return false; }
    // The app refreshes its model list and sends the same request once more.
    if (response.ok() || retrying) return true;
    retrying = (await response.json().catch(() => null))?.code === "MODEL_CAPABILITIES_UNAVAILABLE";
    return !retrying;
  }, { timeout: 60_000 }).catch(() => null);
  context.submitted += 1;
  await locate(page, SELECTORS.submit).first().click();
  const response = await created;
  if (!response) return "";
  const data = await response.json().catch(() => null);
  if (!response.ok()) {
    context.submitted -= 1;
    throw new Error(`AO did not start the task: ${data?.message ?? `HTTP ${response.status()}`}`);
  }
  const id = data?.workerId ?? data?.session?.id ?? "";
  if (id) context.started.push(id);
  return id;
}

// The local session the page shows, "" for none or one on another host.
export function sessionInUrl(url) {
  const hash = url.split("#")[1] ?? "";
  return hash.startsWith("/host/") ? "" : decodeURIComponent(hash.match(/^\/(?:projects\/[^/]+\/)?sessions\/([^/?]+)/)?.[1] ?? "");
}

// One checkpoint: run it, then always screenshot, whatever happened.
async function checkpoint(context, id, title, run) {
  if (context.stopping) await new Promise(() => {});
  await dismissBlockingDialogs(context.page, context);
  const index = String(context.results.length + 1).padStart(2, "0");
  let outcome;
  try { outcome = await run(); } catch (error) { outcome = { status: "FAIL", reason: `error: ${error.message.split("\n")[0]}` }; }
  const screenshot = join(context.out, `${index}-${id}-${outcome.status}.png`);
  try { await context.page.screenshot({ path: screenshot, fullPage: false, mask: [context.page.locator(SELECTORS.authTerminal)] }); } catch (error) {
    outcome.screenshotError = error.message;
    if (outcome.status === "PASS") outcome = { ...outcome, status: "BLOCKED", reason: `${outcome.reason}; but the screenshot could not be saved, so there is no evidence` };
  }
  const result = { id, title, ...outcome, screenshot: outcome.screenshotError ? null : screenshot };
  context.results.push(result);
  console.error(`${result.status.padEnd(7)} ${id}: ${result.reason}`);
  return result;
}

// The search box filters by display name ("Claude Code"), not by harness ID
// ("claude-code"), so the row is found by its data-agent ID with an empty search.
// The visible terminal's text: from xterm's buffer (a development-build hook),
// else from the DOM renderer's rows. null when neither can be read.
async function terminalText(page) {
  const host = page.locator('[aria-label="Session terminal"]:visible').last();
  const text = await host.evaluate((element) => {
    const buffer = element.querySelector(".terminal-xterm-host")?.__aoXtermForTest?.buffer.active;
    if (buffer) return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n");
    return element.querySelector(".xterm-rows")?.innerText ?? null;
  }, undefined, { timeout: 5_000 }).catch(() => null);
  return text;
}

// true once the terminal shows `pattern`, false on timeout, null when its text
// could never be read.
async function waitForTerminalText(page, pattern, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let readable = false;
  while (Date.now() < deadline) {
    const text = await terminalText(page);
    readable ||= text !== null;
    if (text !== null && pattern.test(text)) return true;
    await page.waitForTimeout(2_000);
  }
  return readable ? false : null;
}

async function openHarnessSettings(page, harness, label = "") {
  if (!(await visible(page.locator(SELECTORS.settingsDialog), 500))) await locate(page, SELECTORS.settingsButton).first().click();
  await page.locator(SELECTORS.settingsDialog).waitFor({ timeout: 10_000 });
  await locate(page, SELECTORS.navSection(/^Agents$/)).first().click();
  const section = page.locator(SELECTORS.harnessSection);
  await section.waitFor({ timeout: 10_000 });
  const search = locate(section, SELECTORS.harnessSearch);
  if (await visible(search, 1_000)) await search.fill(label);
  return section;
}

async function closeSettings(page) {
  if (await visible(page.locator(SELECTORS.settingsDialog), 500)) {
    await locate(page, SELECTORS.settingsClose).first().click().catch(() => page.keyboard.press("Escape"));
  }
}

// innerText keeps the line breaks between elements; textContent would glue
// "Account" + "Connected" into one word and hide every status.
async function textOf(locator) {
  return ((await locator.first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ").trim();
}

async function openTab(detail, name) {
  await locate(detail, SELECTORS.tab(name)).first().click();
  await detail.page().waitForTimeout(500);
}

async function setInterface(page, daemon, mode) {
  const label = mode === "chat" ? "Chat" : "Terminal";
  await locate(page, SELECTORS.settingsButton).first().click();
  await page.locator(SELECTORS.settingsDialog).waitFor({ timeout: 10_000 });
  await locate(page, SELECTORS.navSection("General")).first().click();
  const control = locate(page, SELECTORS.interfaceSetting).first();
  await control.click();
  const option = page.getByRole("menuitem", { name: label }).or(page.getByRole("option", { name: label })).or(page.getByRole("radio", { name: label }));
  await option.first().click();
  const deadline = Date.now() + 10_000;
  while ((await daemon.call("GET", "settings")).defaultSessionMode !== mode) {
    if (Date.now() > deadline) throw new Error("AO did not save it within 10 s");
    await page.waitForTimeout(200);
  }
  await closeSettings(page);
}

async function runAudit({ cdp, repo, harness, label = "", model = "", out, interfaces = ["tui", "chat"], install = false, login = false, spawn = true, reply = "READY", prompt = `AO UI audit: reply with the single word ${reply}, then stop.` }, context) {
  const { chromium } = loadPlaywright(repo);
  await mkdir(out, { recursive: true });
  let browser;
  try { browser = await chromium.connectOverCDP(cdp); } catch (error) {
    throw new Error(`cannot reach the AO app at ${cdp} (${error.message.split("\n")[0]}). Start it with a debugging port; see SKILL.md step 4.`);
  }
  const page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => !candidate.url().startsWith("devtools://"));
  if (!page) throw new Error("connected, but the AO window has no page");
  await page.setViewportSize?.({ width: 1440, height: 900 }).catch(() => {});
  Object.assign(context, { page, out, results: [], dismissed: [], started: [], undone: [], undoFailed: false, submitted: 0, modesSet: [] });
  const daemon = await daemonApi(page);
  const previousMode = (await daemon.call("GET", "settings")).defaultSessionMode;
  let undoing;
  context.undo = () => (undoing ??= (async () => {
    const attempt = async (what, action) => {
      try { context.undone.push(`${what}: ${(await action()) ?? "done"}`); } catch (error) {
        context.undoFailed = true;
        context.undone.push(`${what}: FAILED (${error.message}); do it in the app`);
      }
      console.error(context.undone.at(-1));
    };
    await Promise.resolve(context.pending).catch(() => {});
    if (context.modesSet.length) await attempt(`set the default session interface back to ${previousMode}`, async () => {
      const current = (await daemon.call("GET", "settings")).defaultSessionMode;
      if (current === previousMode) return "done";
      if (!context.modesSet.includes(current)) return `left at ${current}, which was chosen during the run`;
      await daemon.call("PATCH", "settings/session-interface", { defaultSessionMode: previousMode });
    });
    if (context.submitted > context.started.length) {
      context.undoFailed = true;
      context.undone.push("a task was submitted but AO did not confirm its session on this computer: check the app for one");
      console.error(context.undone.at(-1));
    }
    for (const id of context.started) await attempt(`end audit session ${id}`, async () => {
      const ended = await daemon.call("POST", `sessions/${encodeURIComponent(id)}/kill`);
      if (ended?.ok !== true) throw new Error("AO did not confirm it");
      return ended.cleanupPending ? "ended, but AO is still cleaning up its files" : "done";
    });
  })());
  let detail;
  let displayName = label;
  let finishing;
  context.finish = () => (finishing ??= finish(browser, context, { harness, displayName }));
  await resetToHome(page, context);

  await checkpoint(context, "harness-listed", "Agents settings page lists the harness", async () => {
    const section = await openHarnessSettings(page, harness, label);
    const item = section.locator(SELECTORS.harnessListItem(harness));
    await item.first().scrollIntoViewIfNeeded().catch(() => {});
    if (!(await visible(item))) return { status: "FAIL", reason: `no harness "${harness}" on the Agents settings page: not registered, or hidden on this host` };
    await item.first().click();
    detail = page.locator(SELECTORS.harnessDetail(harness));
    if (!(await visible(detail))) return { status: "FAIL", reason: "listed, but its detail view did not open" };
    displayName ||= (await textOf(page.locator(SELECTORS.harnessName(harness)))) || harness;
    return { status: "PASS", reason: `listed as "${displayName}"; detail view opened` };
  });
  if (!detail || !(await visible(detail, 500))) return context.finish();

  await checkpoint(context, "install", "Install from the Account tab", async () => {
    await openTab(detail, "Account");
    const text = await textOf(detail);
    const installButton = detail.locator(SELECTORS.primaryAction).filter({ hasText: /^(Install|Retry install)$/ });
    if (!(await visible(installButton, 1_000))) {
      return STATUS_TEXT.notInstalled.test(text)
        ? { status: "FAIL", reason: "not installed and no Install button (manual-only installer?)" }
        : { status: "PASS", reason: "already installed; the Install action was not exercised" };
    }
    if (!install) return { status: "NOT_RUN", reason: "Install is offered; pass --install to click it (installs the CLI on this machine)" };
    await installButton.first().click();
    const progress = detail.locator(SELECTORS.progress);
    await visible(progress, 10_000);
    const deadline = Date.now() + 600_000;
    while (Date.now() < deadline) {
      if (!(await progress.first().isVisible())) {
        const after = await textOf(detail);
        if (STATUS_TEXT.installFailed.test(after)) return { status: "FAIL", reason: "install failed (see diagnostics in the screenshot)" };
        if (STATUS_TEXT.installed.test(after)) return { status: "PASS", reason: "installed from the Account tab" };
      }
      await page.waitForTimeout(2_000);
    }
    return { status: "BLOCKED", reason: "the app did not confirm the install within 10 minutes; check it in the app, then rerun" };
  });

  await checkpoint(context, "health", "Health tab shows status, authentication and executable", async () => {
    await openTab(detail, "Health");
    const text = await textOf(detail);
    const parts = ["Authentication", "Executable", "Last checked"].filter((label) => text.includes(label));
    return parts.length >= 2 ? { status: "PASS", reason: `health shows ${parts.join(", ")}` } : { status: "FAIL", reason: `health tab is missing ${["Authentication", "Executable", "Last checked"].filter((label) => !parts.includes(label)).join(", ")}` };
  });

  await checkpoint(context, "models", "Models tab lists the harness models", async () => {
    await openTab(detail, "Models");
    const rows = detail.locator(SELECTORS.modelRow);
    if (await visible(rows, 15_000)) {
      const summary = (await textOf(detail)).match(SELECTORS.modelsSummary)?.[0];
      return { status: "PASS", reason: `${await rows.count()} model(s) on this page${summary ? `; ${summary}` : ""}` };
    }
    const message = (await textOf(detail)).match(SELECTORS.modelsMessage)?.[0];
    return { status: /to load its models/.test(message ?? "") ? "NEEDS_USER" : "FAIL", reason: message ? `Models tab says: "${message}"` : "Models tab shows no models" };
  });

  await checkpoint(context, "login", "Login or configure is offered (or already connected)", async () => {
    await openTab(detail, "Account");
    const text = await textOf(detail);
    const loginButton = locate(detail, SELECTORS.loginButton);
    const offered = await visible(loginButton, 1_000);
    if (STATUS_TEXT.connected.test(text) && !STATUS_TEXT.signedOut.test(text)) return { status: "PASS", reason: `connected${offered ? "; Refresh login is offered" : ""}` };
    if (!offered) return { status: "FAIL", reason: "not connected and no Login/Set up button" };
    if (!login) return { status: "NEEDS_USER", reason: "Login/Set up is offered; log in (or pass --login to open it), then rerun" };
    await loginButton.first().click();
    const opened = await visible(page.locator(SELECTORS.authTerminal), 15_000);
    return { status: "NEEDS_USER", reason: opened ? "login panel opened; finish the login, then rerun" : "clicked Login but no login panel appeared" };
  });

  await checkpoint(context, "auth-check", "Auth check: Health says Connected", async () => {
    await openTab(detail, "Health");
    const again = locate(detail, SELECTORS.checkAgain);
    if (await visible(again, 1_000)) { await again.first().click(); await page.waitForTimeout(5_000); }
    const text = await textOf(detail);
    if (STATUS_TEXT.connected.test(text) && !STATUS_TEXT.unverified.test(text)) return { status: "PASS", reason: "authentication verified: Connected" };
    if (STATUS_TEXT.unverified.test(text)) return { status: "BLOCKED", reason: "credentials found but not verified" };
    return { status: "NEEDS_USER", reason: "not authenticated: log in or provide the API key, then rerun" };
  });

  await checkpoint(context, "update", "Update the harness", async () => {
    await openTab(detail, "Account");
    const offered = await visible(locate(detail, SELECTORS.updateButton), 1_000);
    return { status: "NOT_RUN", reason: `skipped in v0${offered ? " (an update is offered)" : ""}` };
  });
  await closeSettings(page);

  for (const mode of interfaces) {
    // Always set it: the default interface persists between runs.
    {
      await change(context, async () => {
        // Until this save is confirmed, the default can still be the previous one.
        context.modesSet.push(mode);
        await setInterface(page, daemon, mode);
        context.modesSet = [mode];
      }).catch((error) => console.error(`could not set the default interface to ${mode}: ${error.message.split("\n")[0]}`));
    }
    let picked = false;
    await checkpoint(context, `new-task-agent-${mode}`, `New Task lists the agent (${mode})`, async () => {
      // Route by hash, not page.goto: a reload re-opens first-run dialogs
      // that were already deferred for this page.
      await page.evaluate(() => { window.location.hash = "#/new"; });
      await page.waitForTimeout(800);
      await dismissBlockingDialogs(page, context);
      await locate(page, SELECTORS.agentModelPicker).first().click();
      const option = page.locator(SELECTORS.pickerAgent(harness));
      if (!(await visible(option))) return { status: "FAIL", reason: `"${displayName}" is not in the New Task agent list (it lists only agents that are ready to run)` };
      await option.first().click();
      picked = true;
      return { status: "PASS", reason: `"${displayName}" selectable in New Task` };
    });
    await checkpoint(context, `new-task-models-${mode}`, `New Task lists the harness models (${mode})`, async () => {
      if (!picked) return { status: "NOT_RUN", reason: "the agent could not be picked in New Task" };
      const items = page.locator(SELECTORS.pickerModel);
      await visible(items, 15_000);
      const names = (await items.allTextContents()).map((item) => item.trim()).filter(Boolean);
      if (!names.length) return { status: "FAIL", reason: "the agent and model menu lists no models" };
      const choice = model ? items.filter({ hasText: model }) : items;
      await choice.first().click();
      return { status: "PASS", reason: `${names.length} model option(s), e.g. ${names.slice(0, 3).join(", ")}` };
    });
    if (!spawn) continue;
    await checkpoint(context, `running-${mode}`, `Spawned agent runs in ${mode === "chat" ? "Chat" : "the terminal (TUI)"}`, async () => {
      if (!picked) return { status: "NOT_RUN", reason: "the agent could not be picked in New Task" };
      await page.keyboard.press("Escape");
      await locate(page, SELECTORS.taskField).first().fill(prompt);
      const sessionId = await change(context, () => submitTask(page, context, daemon.port, prompt));
      if (!sessionId) return { status: "BLOCKED", reason: "AO did not confirm a new session on this computer within 60 s, so nothing was checked" };
      const opened = await page.waitForURL((url) => sessionInUrl(url.href) === sessionId, { timeout: 60_000 }).then(() => true, () => false);
      if (!opened) return { status: "FAIL", reason: `the app did not open the new session ${sessionId} within 60 s` };
      await page.locator(SELECTORS.sessionDetail).first().waitFor({ timeout: 60_000 });
      // Some CLIs (Claude Code) take well over 30 s to paint their first frame.
      // AO keeps earlier sessions' terminals mounted but hidden; only a visible
      // surface belongs to the session that just opened.
      const surface = page.locator(mode === "chat" ? `${SELECTORS.chat}:visible` : `${SELECTORS.terminal}:visible, .xterm:visible`);
      if (!(await visible(surface, 90_000))) return { status: "FAIL", reason: `session opened without a ${mode} surface within 90 s` };
      if (mode === "chat") {
        const answered = await visible(page.locator(`${SELECTORS.chat}:visible ${SELECTORS.chatMessages}`), 120_000);
        return answered ? { status: "PASS", reason: "Chat session answered" } : { status: "FAIL", reason: "Chat session opened but no assistant reply within 2 minutes" };
      }
      // The reply alone on a line: the prompt itself also contains the word.
      const alone = new RegExp(`^[^\\p{L}\\p{N}\\n]*${reply.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}[^\\p{L}\\p{N}\\n]*$`, "mu");
      const replied = await waitForTerminalText(page, alone, 90_000);
      return replied === true ? { status: "PASS", reason: `terminal session answered ${reply}` }
        : replied === null ? { status: "BLOCKED", reason: "terminal session is running, but its text cannot be read, so the reply was not checked; see the screenshot" }
        : { status: "FAIL", reason: "terminal session opened but the agent did not answer within 90 s" };
    });
  }
  context.completed = true;
  return context.finish();
}

async function finish(browser, context, meta) {
  await context.undo();
  const report = { schemaVersion: 1, ...meta, completed: context.completed === true, undoFailed: context.undoFailed, sessions: context.started, undone: context.undone, finishedAt: new Date().toISOString(), dismissedDialogs: context.dismissed, checkpoints: context.results };
  const lines = [`# AO UI audit: ${meta.displayName || meta.harness}`, "", ...(context.completed ? [] : ["The run stopped before its last checkpoint.", ""]), "| # | Checkpoint | Result | Reason | Screenshot |", "|---|---|---|---|---|"];
  context.results.forEach((item, index) => lines.push(`| ${index + 1} | ${item.title} | ${item.status} | ${String(item.reason).replaceAll("|", "\\|")} | ${item.screenshot ? `![](${item.screenshot.split("/").pop()})` : "none"} |`));
  await writeFile(join(context.out, "ui-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (context.dismissed.length) lines.push("", `Dismissed first-run dialogs (deferred, nothing chosen): ${context.dismissed.join("; ")}`);
  if (context.undone.length) lines.push("", "After the run:", "", ...context.undone.map((item) => `- ${item}`));
  await writeFile(join(context.out, "ui-report.md"), `${lines.join("\n")}\n`);
  await browser.close().catch(() => {});
  return report;
}

// Ctrl-C and errors also undo what the audit changed in the app.
export async function uiAudit(options) {
  const context = {};
  const onSignal = (signal) => {
    if (context.stopping) return;
    context.stopping = true;
    console.error(`stopped by ${signal}; undoing the audit's changes`);
    Promise.resolve(context.finish?.()).catch((error) => console.error(`error: ${error.message}`)).finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try { return await runAudit(options, context); } finally {
    if (context.stopping) await new Promise(() => {});
    await context.finish?.();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function main(argv = process.argv.slice(2)) {
  const options = {
    cdp: "http://127.0.0.1:9222", repo: process.env.AO_REPO || join(homedir(), "Desktop", "agent-orchestrator"), harness: "", label: "", model: "",
    out: "", interfaces: ["tui", "chat"], install: false, login: false, spawn: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => { if (argv[index + 1] === undefined) throw new Error(`missing value for ${argument}`); return argv[++index]; };
    if (argument === "--install") options.install = true;
    else if (argument === "--login") options.login = true;
    else if (argument === "--no-spawn") options.spawn = false;
    else if (argument === "--interfaces") options.interfaces = next().split(",").filter((item) => ["tui", "chat"].includes(item));
    else if (["--cdp", "--repo", "--harness", "--label", "--model", "--out", "--prompt", "--reply"].includes(argument)) options[argument.slice(2)] = next();
    else if (argument === "-h" || argument === "--help") { console.log("Usage: node scripts/ui_audit.mjs --harness ID [--out DIR] [--cdp URL] [--repo AO_CHECKOUT] [--label NAME] [--model ID] [--interfaces tui,chat] [--install] [--login] [--no-spawn] [--prompt TEXT --reply WORD]"); return 0; }
    else throw new Error(`unknown option ${argument}`);
  }
  if (!options.harness) throw new Error("--harness is required");
  if (options.prompt && !options.reply) throw new Error("--prompt needs --reply WORD, the answer the terminal check waits for");
  options.out = resolve(options.out || join(homedir(), "Desktop", "agents", "ao-audit-reports", `${new Date().toISOString().replace(/[:.]/g, "-")}-ui-${options.harness}`));
  const report = await uiAudit(options);
  console.log(`UI report: ${join(options.out, "ui-report.md")}`);
  return !report.undoFailed && report.checkpoints.every((item) => ["PASS", "NOT_RUN"].includes(item.status)) ? 0 : 1;
}

const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedAsScript) {
  try { process.exitCode = await main(); } catch (error) { console.error(`error: ${error.message}`); process.exitCode = 2; }
}
