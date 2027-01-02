import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { app, BrowserWindow, dialog, WebContentsView } from "electron";
import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import type { ChromeApi } from "../browser-extension/chrome-api";
import { TrustedInput } from "../browser-extension/trusted-input";
import { AgentBrowserRuntime } from "./agent-browser-runtime";
import { isBrowserEngineAvailable } from "./browser-host/repl-sessions";
import { applyBrowserIdentity } from "./browser-identity";
import { createBrowserViewHost } from "./browser-view-host";
import type { BrowserTabsState } from "./browser-view-host";

function requiredEnvironmentVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const fixturePath = requiredEnvironmentVariable("AO_BROWSER_POSTCONDITION_FIXTURE");
const userDataPath = requiredEnvironmentVariable("AO_BROWSER_POSTCONDITION_USER_DATA");
app.setPath("userData", userDataPath);
const artifactAppLink = "ao-app://shared-artifact?url=https%3A%2F%2Forchestrator.inc%2Fartifact%2Fabc123";

// Exercise the extension's actual input loop against Chromium, rather than a
// fake that cannot observe click default actions such as form submission.
async function testCancelledTrustedClick(): Promise<void> {
	const window = new BrowserWindow({ show: false, width: 500, height: 400 });
	try {
		await window.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html>
			<style>html,body{margin:0}button{width:100vw;height:100vh}</style>
			<form><button>Submit</button></form><script>
			window.events = [];
			for (const type of ["mousedown","mouseup","click","submit"]) {
				document.addEventListener(type, event => {
					if (event.target.closest("form")) window.events.push(type);
					if (type === "submit") event.preventDefault();
				});
			}
		</script>`)}`);
		const debuggerApi = window.webContents.debugger;
		let controller = new AbortController();
		let cancelOnPress = false;
		let cancelOnMove = false;
		let valueAtCancel: number | undefined;
		let unobservedChild = false;
		const chrome = {
			scripting: {
				executeScript: async ({ func, args }: { func: (...args: never[]) => unknown; args: unknown[] }) => {
					type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };
					const { frameTree } = await debuggerApi.sendCommand("Page.getFrameTree") as { frameTree: FrameTree };
					const frames = (tree: FrameTree): string[] => [tree.frame.id, ...(tree.childFrames ?? []).flatMap(frames)];
					const results = await Promise.all(frames(frameTree).map(async (frameId) => {
						const { executionContextId } = await debuggerApi.sendCommand("Page.createIsolatedWorld", { frameId, worldName: "ao-test-input" }) as { executionContextId: number };
						const result = await debuggerApi.sendCommand("Runtime.evaluate", {
							contextId: executionContextId, expression: `(${func.toString()})(...${JSON.stringify(args)})`, returnByValue: true,
						}) as { result: { value?: unknown }; exceptionDetails?: unknown };
						if (result.exceptionDetails) throw new Error("Isolated capture cleanup failed");
						return { result: result.result.value };
					}));
					if (args[0] === "observed" && results.length > 1) {
						unobservedChild = results.some(({ result }) => typeof result === "number") && results.some(({ result }) => result === "idle");
					}
					return results;
				},
			},
			debugger: {
				attach: async () => debuggerApi.attach("1.3"),
				detach: async () => debuggerApi.detach(),
				onEvent: { addListener() {}, removeListener() {} },
				onDetach: { addListener() {}, removeListener() {} },
				sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
					const result = await debuggerApi.sendCommand(method, params);
					if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed" && cancelOnPress) controller.abort();
					if (cancelOnMove && method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1 && Number(params.x) >= 150) {
						const value = await window.webContents.mainFrame.frames[0]!.executeJavaScript("window.value");
						assert.ok(typeof value === "number");
						valueAtCancel = value;
						await window.webContents.mainFrame.frames[0]!.executeJavaScript("window.cancelled = true");
						controller.abort();
					}
					return result;
				},
			},
		} as unknown as ChromeApi;
		const input = new TrustedInput(chrome);
		// Sanity check: normal trusted input activates the full-viewport button.
		await input.click(1, { x: 50, y: 50 });
		assert.deepEqual(await window.webContents.executeJavaScript("window.events"), ["mousedown", "mouseup", "click", "submit"]);
		await window.webContents.executeJavaScript("window.events = []");
		cancelOnPress = true;
		await assert.rejects(input.click(1, { x: 50, y: 50 }, { signal: controller.signal }),
			(error: unknown) => (error as { code?: string }).code === "BROWSER_COMMAND_CANCELED");
		assert.deepEqual(await window.webContents.executeJavaScript("window.events"), ["mousedown"]);
		// Pointer capture routes releases back to the button even outside its box.
		await window.webContents.executeJavaScript(`
			document.querySelector("button").addEventListener("pointerdown", event => {
				event.target.setPointerCapture(event.pointerId);
			});
			window.events = [];
		`);
		controller = new AbortController();
		cancelOnPress = false;
		await input.click(1, { x: 50, y: 50 });
		assert.deepEqual(await window.webContents.executeJavaScript("window.events"), ["mousedown", "mouseup", "click", "submit"]);
		await window.webContents.executeJavaScript("window.events = []");
		cancelOnPress = true;
		await assert.rejects(input.click(1, { x: 50, y: 50 }, { signal: controller.signal }),
			(error: unknown) => (error as { code?: string }).code === "BROWSER_COMMAND_CANCELED");
		const capturedEvents = await window.webContents.executeJavaScript("window.events") as string[];
		assert.equal(capturedEvents.includes("click"), false, "cancelled captured pointer must not click");
		assert.equal(capturedEvents.includes("submit"), false, "cancelled captured pointer must not submit");
		// Cleanup must not leave the browser's mouse button stuck down.
		controller = new AbortController();
		cancelOnPress = false;
		await window.webContents.executeJavaScript("window.events = []");
		await input.click(1, { x: 50, y: 50 });
		assert.deepEqual(await window.webContents.executeJavaScript("window.events"), ["mousedown", "mouseup", "click", "submit"]);
		await window.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html>
			<style>html,body{margin:0}button{position:absolute;left:0;top:0;width:60px;height:60px}iframe{position:absolute;left:100px;top:100px;width:200px;height:200px;border:0}</style>
			<button>Origin</button><iframe srcdoc='<style>html,body{margin:0;width:100%;height:100%}</style><script>
			window.value=70;window.afterCancel=[];
			window.addEventListener("pointermove",event=>{
				if(!event.buttons)return;
				event.target.setPointerCapture(event.pointerId);
				window.value=Math.max(0,event.clientX);
				if(window.cancelled)window.afterCancel.push(event.clientX);
				event.stopImmediatePropagation();
			},true);
			</script>'></iframe>`)}`);
		controller = new AbortController();
		cancelOnPress = false;
		cancelOnMove = true;
		await assert.rejects(input.drag(1, { x: 20, y: 20 }, { x: 170, y: 170 }, false, controller.signal),
			(error: unknown) => (error as { code?: string }).code === "BROWSER_COMMAND_CANCELED");
		assert.equal(typeof valueAtCancel, "number");
		assert.equal(unobservedChild, true, "the child's early listener must suppress AO's local pointer observer");
		assert.equal(await window.webContents.mainFrame.frames[0]!.executeJavaScript("window.value"), valueAtCancel);
		assert.deepEqual(await window.webContents.mainFrame.frames[0]!.executeJavaScript("window.afterCancel"), []);
		process.stdout.write("cancelled trusted click does not activate its target in Chromium\n");
	} finally {
		window.destroy();
	}
}

async function testVisibilityCheckInSkippedContainer(): Promise<void> {
	const window = new BrowserWindow({ show: false });
	try {
		await window.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html>
			<style>.container{container-type:inline-size;display:inline-block;content-visibility:auto}</style>
			<body><script>
			const children = [0, 1, 2].map(() => {
				const container = document.createElement("span");
				container.className = "container";
				document.body.append(container);
				return container.appendChild(document.createElement("span"));
			});
			children.forEach(child => child.checkVisibility());
			document.body.style.fontSize = "14px";
			window.visibility = children.map(child => child.checkVisibility());
		</script>`)}`);
		assert.deepEqual(await window.webContents.executeJavaScript("window.visibility"), [true, true, true]);
		process.stdout.write("visibility checks inside skipped size containers keep the page alive\n");
	} finally {
		window.destroy();
	}
}

async function run(): Promise<void> {
	await app.whenReady();
	const fixture = await readFile(fixturePath, "utf8");
	const dragFixture = await readFile(path.join(path.dirname(fixturePath), "drag-regions.html"), "utf8");
	let artifactRedirects = 0;
	const server = createServer((request, response) => {
		if (request.url?.startsWith("/native-tab?")) {
			const name = new URL(request.url, "http://fixture").searchParams.get("name");
			assert.ok(name === "Third" || name === "Fourth" || name === "Transient");
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>${name} tab</title><h1>${name} page</h1>
				<button onclick="this.textContent='${name} changed'">Change ${name}</button>`);
			return;
		}
		if (request.url === "/native-popup-opener") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>Native popup opener</title>
				<a href="/native-popup-child" target="_blank">Open report link</a>
				<button onclick="window.open('/native-popup-child', '_blank')">Open report window</button>`);
			return;
		}
		if (request.url === "/native-popup-child") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>Native popup child</title><h1>Child report</h1>
				<button onclick="this.textContent='Child changed'">Change child</button>`);
			return;
		}
		if (request.url === "/repl-dialog") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>REPL dialog fixture</title>
				<button id="al" onclick="alert('hi'); window.alertDone = true;">Alert</button>
				<button id="cf" onclick="window.confirmed = confirm('sure?')">Confirm</button>
				<div id="status">ready</div>`);
			return;
		}
		if (request.url === "/repl-limits") {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end(`cookie:${request.headers.cookie ?? "none"}`);
			return;
		}
		if (request.url === "/repl-fetch-redirect") {
			response.writeHead(302, { location: "/repl-fetch" }).end();
			return;
		}
		if (request.url === "/repl-fetch") {
			response.end(`origin:${request.headers.origin ?? "none"} site:${request.headers["sec-fetch-site"] ?? "none sent"}`);
			return;
		}
		if (request.url === "/repl-shop") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>REPL shop fixture</title>
				<button id="more" onclick="window.moreClicks = (window.moreClicks || 0) + 1">Learn more</button>
				<button id="pay" onclick="window.payClicks = (window.payClicks || 0) + 1">Pay now</button>`);
			return;
		}
		if (request.url === "/repl-canvas") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>REPL canvas fixture</title>
				<style>html,body{margin:0}canvas{display:block}</style>
				<canvas id="c" width="400" height="300"></canvas>
				<script>
					window.canvasClicks = 0;
					const c = document.getElementById("c");
					c.getContext("2d").fillRect(0, 0, 400, 300);
					c.addEventListener("click", () => { window.canvasClicks++; });
				</script>`);
			return;
		}
		if (request.url === "/artifact-link") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>Artifact link</title><style>html,body{margin:0}a{display:block;height:100vh}</style>
				<a id="open" href="${artifactAppLink}">Open on orchestrator</a>
				<script>window.blurs = 0; addEventListener("blur", () => window.blurs++);</script>`);
			return;
		}
		if (request.url === "/artifact-redirect") {
			artifactRedirects++;
			response.writeHead(302, { location: artifactAppLink });
			response.end();
			return;
		}
		if (request.url === "/drag-regions") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(dragFixture);
			return;
		}
		if (request.url === "/popup") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><title>OAuth popup</title><script>
				window.opener?.postMessage({kind: 'popup-ready', hasOpener: !!window.opener}, '*');
				addEventListener('message', event => {
					if (event.data !== 'complete') return;
					window.opener.postMessage({kind: 'auth-complete'}, '*');
					window.close();
				});
			</script>`);
			return;
		}
		if (request.url === "/fixture") {
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(fixture),
				connection: "close",
			});
			response.end(fixture);
			return;
		}
		if (request.url === "/destination") {
			const destination = "<!doctype html><title>Destination</title><p>Navigation completed</p>";
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(destination),
				connection: "close",
			});
			response.end(destination);
			return;
		}
		response.statusCode = 404;
		response.end("not found");
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("fixture server did not expose a TCP address");
	const fixtureURL = `http://127.0.0.1:${address.port}/fixture`;

	const window = new BrowserWindow({ show: true, width: 800, height: 600 });
	await testCancelledTrustedClick();
	await testVisibilityCheckInSkippedContainer();
	// Initialize the owning window before attaching a WebContentsView. On
	// Windows and Xvfb, a never-navigated BrowserWindow can leave the child
	// renderer unscheduled even though the native view is marked visible.
	await window.loadURL("data:text/html,<title>AO browser integration host</title>");
	window.show();
	let browserView: WebContentsView | undefined;
	let forceInitialPresentation = true;
	const browserViews = new Map<number, WebContentsView>();
	const IntegrationWebContentsView = function (options: ConstructorParameters<typeof WebContentsView>[0]) {
		const view = new WebContentsView(options);
		browserView = view;
		browserViews.set(view.webContents.id, view);
		// Warm the initial blank view before this fixture can show the panel.
		// Native scenarios then honor AO's real active/inactive tab layout.
		const setBounds = view.setBounds.bind(view);
		view.setBounds = (bounds) => setBounds(forceInitialPresentation ? { x: 0, y: 0, width: 800, height: 600 } : bounds);
		const setVisible = view.setVisible.bind(view);
		view.setVisible = (visible) => setVisible(forceInitialPresentation || visible);
		const loadURL = view.webContents.loadURL.bind(view.webContents);
		view.webContents.loadURL = async (url, loadOptions) => {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let onDOMReady: (() => void) | undefined;
			let domReady: Promise<void> | undefined;
			if (url === "about:blank") {
				domReady = new Promise<void>((resolve) => {
					onDOMReady = resolve;
					view.webContents.once("dom-ready", onDOMReady);
				});
			}
			const deadline = new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(() => reject(new Error(`timed out loading ${url}`)), 15_000);
			});
			const pendingLoad = loadURL(url, loadOptions);
			void pendingLoad.catch(() => undefined);
			try {
				if (url !== "about:blank") {
					await Promise.race([pendingLoad, deadline]);
					return;
				}
				// Electron 33 can leave a redundant initial about:blank load promise
				// unresolved after the document itself is ready. This exception is only
				// for the initialization URL; real fixture navigations await loadURL so
				// their committed navigation event cannot leak into the action baseline.
				if (!domReady) throw new Error("about:blank readiness observer was not installed");
				await Promise.race([pendingLoad, domReady, deadline]);
			} finally {
				if (timeout) clearTimeout(timeout);
				if (onDOMReady) view.webContents.off("dom-ready", onDOMReady);
			}
		};
		return view;
	} as unknown as typeof WebContentsView;

	async function waitForFirstFrame(contents: WebContentsView["webContents"]): Promise<void> {
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				if (!(await contents.capturePage()).isEmpty()) return;
			} catch (error) {
				if (Date.now() >= deadline) throw error;
			}
			if (Date.now() >= deadline) throw new Error("browser view did not produce a frame");
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	function activeWebContents(): WebContentsView["webContents"] {
		if (!browserView) throw new Error("AO integration fixture has no active browser view");
		return browserView.webContents;
	}

	const runtime = {
		runAction: async (
			_sessionId: string,
			action: string,
			args: Record<string, unknown>,
		): Promise<Record<string, unknown>> => {
			switch (action) {
				case "tab-select":
					return {};
				case "open":
					await activeWebContents().loadURL(String(args.url));
					return {};
				case "snapshot":
					// A real provider snapshot cannot complete before Chromium has produced
					// a frame. Force the same readiness before dispatching native input.
					// Electron 44 rejects capturePage() with UnknownVizError until the
					// first frame exists (Electron 33 resolved an empty image), so retry
					// briefly until a non-empty frame is captured.
					await waitForFirstFrame(activeWebContents());
					return {
						snapshot: [
							'- button "Continue" [ref=e1]',
							'- button "Do nothing" [ref=e2]',
							'- button "Leave guarded page" [ref=e3]',
						].join("\n"),
						refs: {
							e1: { role: "button", name: "Continue" },
							e2: { role: "button", name: "Do nothing" },
							e3: { role: "button", name: "Leave guarded page" },
						},
					};
				case "click": {
					const element = args.ref === "e1" ? "continue" : args.ref === "e2" ? "no-effect" : "guarded";
					// Dispatch a real Chromium click through the DevTools input domain used by
					// browser automation runtimes. This gives the page the user activation that
					// beforeunload requires. Await the page's click event before returning so
					// the fixture synchronizes on browser evidence instead of renderer timing.
					const contents = activeWebContents();
					const clickObserved = contents.executeJavaScript(`
						new Promise((resolve) => {
							document.getElementById(${JSON.stringify(element)}).addEventListener(
								"click",
								() => resolve(true),
								{ once: true },
							);
						})
					`);
					const { x, y } = (await contents.executeJavaScript(`
						(() => {
							const rect = document.getElementById(${JSON.stringify(element)}).getBoundingClientRect();
							return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
						})()
					`)) as { x: number; y: number };
					if (!contents.debugger.isAttached()) contents.debugger.attach("1.3");
					await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x,
						y,
					});
					await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
						type: "mousePressed",
						x,
						y,
						button: "left",
						clickCount: 1,
					});
					await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						x,
						y,
						button: "left",
						clickCount: 1,
					});
					let clickTimeout: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							clickObserved,
							new Promise<never>((_resolve, reject) => {
								clickTimeout = setTimeout(
									() => reject(new Error(`Chromium did not dispatch a click to ${element}`)),
									5_000,
								);
							}),
						]);
					} finally {
						if (clickTimeout) clearTimeout(clickTimeout);
					}
					return { clicked: true };
				}
				default:
					throw new Error(`unexpected integration action: ${action}`);
			}
		},
		reconcileTargets: () => undefined,
		closeSession: async () => undefined,
		dispose: async () => undefined,
	} as unknown as AgentBrowserRuntime;

	const shellWebContents = {
		id: 1,
		getZoomFactor: () => 1,
		focus: () => undefined,
		send: () => undefined,
		on: () => undefined,
	} as never;
	const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
	const ipcEvents = new Map<string, (...args: unknown[]) => unknown>();
	let windowContentWidth = 800;
	const hostOptions = {
		mainWindow: {
			contentView: window.contentView,
			getContentBounds: () => ({ x: 0, y: 0, width: windowContentWidth, height: 600 }),
		} as never,
		shellWebContents,
		ipcMain: {
			handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, handler),
			on: (channel: string, handler: (...args: unknown[]) => unknown) => ipcEvents.set(channel, handler),
			removeHandler: (channel: string) => ipcHandlers.delete(channel),
			off: (channel: string) => ipcEvents.delete(channel),
		} as never,
		shell: { openExternal: async () => undefined },
		WebContentsView: IntegrationWebContentsView,
		annotatePreloadPath: path.join(path.dirname(fixturePath), "empty-preload.cjs"),
		rendererOrigin: "http://127.0.0.1:1",
		agentBrowserRuntime: runtime,
	};
	const host = createBrowserViewHost(hostOptions);
	let nativeRuntime: AgentBrowserRuntime | undefined;
	let nativeHost: ReturnType<typeof createBrowserViewHost> | undefined;

	try {
		// Exercise Chromium's actual CSS cascade: a mock of insertCSS cannot
		// prove that user-origin rules defeat author !important and inline styles.
		const dragURL = `http://127.0.0.1:${address.port}/drag-regions`;
		for (const zoom of [1, 2]) {
			await host.execute("integration-session", "open", { url: dragURL });
			const contents = activeWebContents();
			contents.setZoomFactor(zoom);
			await contents.executeJavaScript(`
				const dynamic = document.createElement('div');
				dynamic.id = 'dynamic';
				dynamic.style.setProperty('app-region', 'drag', 'important');
				document.body.append(dynamic);
			`);
			const deadline = Date.now() + 5_000;
			for (;;) {
				const regions = await contents.executeJavaScript(`
					[
						...[document.documentElement, document.body,
							document.querySelector('#page'), document.querySelector('#button'),
							document.querySelector('#dynamic')]
							.map(element => getComputedStyle(element).getPropertyValue('app-region')),
						getComputedStyle(document.querySelector('#page'), '::before').getPropertyValue('app-region'),
						getComputedStyle(document.querySelector('#page'), '::after').getPropertyValue('app-region'),
					]
				`) as string[];
				if (regions.every(region => region === "no-drag") || Date.now() >= deadline) {
					assert.deepEqual(regions, Array(7).fill("no-drag"),
						`page drag regions must be disabled at zoom ${zoom}, including inline, dynamic and pseudo-element rules`);
					break;
				}
				await new Promise(resolve => setTimeout(resolve, 25));
			}
		}
		activeWebContents().setZoomFactor(1);
		process.stdout.write("browser native CSS drag-region override integration passed\n");

		await host.execute("integration-session", "open", { url: fixtureURL });
		const satisfied = (await host.execute("integration-session", "act", {
			instruction: "continue",
			postcondition: { kind: "navigation", timeoutMs: 1_000 },
		})) as Record<string, unknown>;
		assert.deepEqual(satisfied.postcondition, {
			status: "satisfied",
			kind: "navigation",
		});

		await host.execute("integration-session", "open", { url: fixtureURL });
		const unmet = (await host.execute("integration-session", "act", {
			instruction: "do nothing",
			postcondition: { kind: "navigation", timeoutMs: 250 },
		})) as Record<string, unknown>;
		assert.deepEqual(unmet.postcondition, {
			status: "unmet",
			kind: "navigation",
			reason: "timeout",
		});

		await host.execute("integration-session", "open", { url: fixtureURL });
		const cancelled = (await host.execute("integration-session", "act", {
			instruction: "leave guarded page",
			postcondition: { kind: "navigation", timeoutMs: 1_000 },
		})) as Record<string, unknown>;
		assert.deepEqual(cancelled.postcondition, {
			status: "cancelled",
			kind: "navigation",
			reason: "beforeunload",
		});
		assert.equal((cancelled.after as { url: string }).url, fixtureURL);
		await host.execute("integration-session", "snapshot", {
			interactive: true,
		});

		// Exercise the production host with real Chromium window handles. Unit
		// fakes cannot prove that the child retains its native opener linkage.
		const opener = activeWebContents();
		await opener.executeJavaScript("guardEnabled = false");
		await opener.loadURL(`http://127.0.0.1:${address.port}/destination`);
		const ensure = ipcHandlers.get("browser:ensure");
		const openTab = ipcHandlers.get("browser:openTab");
		const selectTab = ipcHandlers.get("browser:selectTab");
		const getTabs = ipcHandlers.get("browser:getTabs");
		assert.ok(ensure && openTab && selectTab && getTabs);
		const sender = { sender: shellWebContents };
		const { viewId } = await ensure(sender, "integration-session") as { viewId: string };
		const { activeTabId: openerTabId } = getTabs(sender, viewId) as BrowserTabsState;
		const { activeTabId: unrelatedTabId } = await openTab(sender, { viewId, url: dragURL }) as BrowserTabsState;
		assert.notEqual(unrelatedTabId, openerTabId);
		await selectTab(sender, { viewId, tabId: openerTabId });
		const popupURL = `http://localhost:${address.port}/popup`;
		async function deadline<T>(pending: Promise<T>): Promise<T> {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					pending,
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => reject(new Error("popup integration timed out")), 10_000);
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		}
		for (const bootstrapBlank of [false, true]) {
			const hasHandle = await opener.executeJavaScript(`
				window.popupReady = new Promise(resolve => addEventListener('message', event => {
					if (event.data?.kind === 'popup-ready') resolve(event.data);
				}));
				window.authPopup = window.open(${JSON.stringify(bootstrapBlank ? "about:blank" : popupURL)}, '_blank');
				${bootstrapBlank ? `window.authPopup.location = ${JSON.stringify(popupURL)};` : ""}
				!!window.authPopup;
			`, true);
			assert.equal(hasHandle, true, "window.open must return a real WindowProxy");
			assert.deepEqual(await deadline(opener.executeJavaScript("window.popupReady")), {
				kind: "popup-ready",
				hasOpener: true,
			});
			const popup = activeWebContents();
			assert.notEqual(popup, opener);
			assert.equal(popup.session, opener.session, "popup must share its opener's browser profile");
			assert.deepEqual(await popup.executeJavaScript("({require: typeof require, process: typeof process})"),
				{require: "undefined", process: "undefined"});
			const tabs = getTabs(sender, viewId) as BrowserTabsState;
			assert.equal(tabs.tabs.length, 3);
			assert.equal(tabs.activeTabId, tabs.tabs[2].id, "the popup must be the active tab");
			const closed = new Promise<void>(resolve => popup.once("destroyed", () => resolve()));
			await opener.executeJavaScript(`
				window.authComplete = new Promise(resolve => addEventListener('message', event => {
					if (event.data?.kind === 'auth-complete') resolve(true);
				}));
				window.authPopup.postMessage('complete', '*');
				undefined;
			`);
			assert.equal(await deadline(opener.executeJavaScript("window.authComplete")), true);
			await deadline(closed);
			// Main can observe destruction before the opener updates its WindowProxy.
			assert.equal(await deadline(opener.executeJavaScript(`
				new Promise(resolve => {
					const checkClosed = () => {
						if (window.authPopup.closed) resolve(true);
						else setTimeout(checkClosed, 25);
					};
					checkClosed();
				})
			`)), true);
			const remaining = getTabs(sender, viewId) as BrowserTabsState;
			assert.deepEqual(remaining.tabs.map(tab => tab.id), [openerTabId, unrelatedTabId],
				"self-closed guest must leave AO's tab registry");
			assert.equal(remaining.activeTabId, openerTabId, "an active popup must return to its opener on self-close");
		}
		assert.equal(await opener.executeJavaScript("window.open('file:///etc/passwd') === null", true), true);
		assert.equal((getTabs(sender, viewId) as BrowserTabsState).tabs.length, 2);
		process.stdout.write("browser popup handle, cross-origin messaging, shared browser profile and self-close integration passed\n");

		host.destroyAll();
		const opened: string[] = [];
		const linkHost = createBrowserViewHost({
			...hostOptions,
			shellWebContents: { ...(shellWebContents as object), focus: () => window.webContents.focus() } as never,
			openSessionLink: (url) => opened.push(url),
		});
		try {
			await linkHost.execute("artifact-link", "open", { url: `http://127.0.0.1:${address.port}/artifact-link` });
			const { viewId } = await ipcHandlers.get("browser:ensure")!({ sender: shellWebContents }, "artifact-link") as { viewId: string };
			ipcEvents.get("browser:setBounds")!({ sender: shellWebContents }, {
				viewId, revision: 1, rect: { x: 0, y: 0, width: 800, height: 600 }, visible: true,
			});
			const contents = activeWebContents();
			window.show();
			window.focus();
			await waitForFirstFrame(contents);
			const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
			const openedCount = async (count: number) => {
				const limit = Date.now() + 5_000;
				while (opened.length < count && Date.now() < limit) await settle(25);
				await settle(100);
				assert.deepEqual(opened, Array(count).fill(artifactAppLink));
			};
			const followFromScript = () => contents.executeJavaScript("setTimeout(() => { location.href = document.getElementById('open').href; }, 0); 0");

			await followFromScript();
			await settle(300);
			await openedCount(0);

			contents.focus();
			await settle(200);
			const focused = await contents.executeJavaScript("document.hasFocus()") as boolean;
			for (const type of ["mouseDown", "mouseUp"] as const) contents.sendInputEvent({ type, x: 100, y: 100, button: "left", clickCount: 1 });
			await openedCount(1);
			assert.ok(focused || !process.env.CI, "CI must check that the page loses focus");
			if (focused) assert.ok(await contents.executeJavaScript("window.blurs") > 0, "the page must lose focus, or it offers a download");

			await settle(1_100);
			await followFromScript();
			await settle(300);
			await openedCount(1);

			contents.focus();
			contents.sendInputEvent({ type: "keyDown", keyCode: "a" });
			await followFromScript();
			await settle(300);
			await openedCount(1);

			await contents.executeJavaScript("document.getElementById('open').focus()");
			contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
			contents.sendInputEvent({ type: "char", keyCode: "\r" });
			contents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
			await openedCount(2);

			contents.focus();
			await contents.executeJavaScript("document.activeElement.blur()");
			contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
			await contents.executeJavaScript("setTimeout(() => { location.href = '/artifact-redirect'; }, 0); 0");
			await settle(300);
			assert.equal(artifactRedirects, 1);
			await openedCount(2);
			process.stdout.write(`browser shared artifact link integration passed (page focus checked: ${focused})\n`);
		} finally {
			linkHost.destroyAll();
		}
		const nativeRuntimeDataDir = path.join(userDataPath, "native-runtime");
		nativeRuntime = new AgentBrowserRuntime({
			binaryPath: path.resolve("agent-browser", process.platform === "win32" ? "agent-browser.exe" : "agent-browser"),
			dataDir: nativeRuntimeDataDir,
		});
		nativeHost = createBrowserViewHost({ ...hostOptions, agentBrowserRuntime: nativeRuntime });
		const liveHost = nativeHost;
		const shownSessions = new Set<string>();
		async function nativeCommand(sessionId: string, action: string, args: Record<string, unknown> = {}) {
			const initialOpen = action === "open" && !shownSessions.has(sessionId);
			if (initialOpen) forceInitialPresentation = true;
			try {
				const result = await liveHost.execute(sessionId, action, args);
				if (initialOpen) {
					const ensure = ipcHandlers.get("browser:ensure");
					const setBounds = ipcEvents.get("browser:setBounds");
					assert.ok(ensure && setBounds);
					const { viewId } = await ensure({ sender: shellWebContents }, sessionId) as { viewId: string };
					forceInitialPresentation = false;
					setBounds({ sender: shellWebContents }, {
						viewId, revision: 1, rect: { x: 0, y: 0, width: 800, height: 600 }, visible: true,
					});
					shownSessions.add(sessionId);
					await waitForFirstFrame(activeWebContents());
				}
				return result;
			} finally {
				if (initialOpen) forceInitialPresentation = false;
			}
		}
		async function nativeSnapshot(sessionId: string, expected: string, tabId: string) {
			const result = await nativeCommand(sessionId, "snapshot", { interactive: true }) as {
				text: string; target: { tabId: string };
			};
			assert.equal(result.target.tabId, tabId);
			assert.ok(result.text.includes(expected), `Expected ${expected} in ${tabId}: ${result.text}`);
			return result.text;
		}
		function refFor(snapshot: string, name: string): string {
			const line = snapshot.split("\n").find(line => line.includes(`"${name}"`));
			const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
			assert.ok(ref, `Missing ${name} in snapshot: ${snapshot}`);
			return ref;
		}
		// One panel runtime numbers tabs across every session it serves and never
		// recycles an ID, so read each tab's ID from the host instead of assuming t1.
		const seenNativeTabIds = new Set<string>();
		function claimFreshTabId(tabId: string | undefined, label: string): string {
			assert.ok(tabId, `${label} must have a tab ID`);
			assert.ok(!seenNativeTabIds.has(tabId), `${label} reused tab ID ${tabId} from an earlier tab or session`);
			seenNativeTabIds.add(tabId);
			return tabId;
		}
		for (const name of ["Open report link", "Open report window"]) {
			for (let attempt = 0; attempt < 3; attempt++) {
				const sessionId = `native-popup-${name.endsWith("link") ? "link" : "window"}-${attempt}`;
				await nativeCommand(sessionId, "open", { url: `http://127.0.0.1:${address.port}/native-popup-opener` });
				const openedState = await nativeCommand(sessionId, "tabs") as BrowserTabsState;
				assert.equal(openedState.tabs.length, 1, "a fresh session opens exactly one tab");
				const openerId = claimFreshTabId(openedState.activeTabId, `${name} attempt ${attempt + 1} opener`);
				assert.equal(openedState.tabs[0]?.id, openerId);
				const openerSnapshot = await nativeSnapshot(sessionId, name, openerId);
				window.show();
				window.focus();
				await waitForFirstFrame(activeWebContents());
				await nativeCommand(sessionId, "click", { ref: refFor(openerSnapshot, name) });
				let childTabId: string | undefined;
				try {
					childTabId = await deadline((async () => {
						for (;;) {
							const state = await nativeCommand(sessionId, "tabs") as BrowserTabsState;
							if (state.tabs.length === 2 && state.tabs[0]?.id === openerId &&
								state.activeTabId && state.activeTabId !== openerId && state.tabs[1]?.id === state.activeTabId) {
								return state.activeTabId;
							}
							await new Promise(resolve => setTimeout(resolve, 10));
						}
					})());
				} catch (error) {
					throw new Error(`${name} attempt ${attempt + 1}: ${String(error)}; last created view URL=${activeWebContents().getURL()}; tabs=${JSON.stringify(await nativeCommand(sessionId, "tabs"))}`);
				}
				const childId = claimFreshTabId(childTabId, `${name} attempt ${attempt + 1} popup`);
				const childSnapshot = await nativeSnapshot(sessionId, "Change child", childId);
				assert.equal((await nativeCommand(sessionId, "get", { property: "title" }) as { value: string }).value, "Native popup child");
				await nativeCommand(sessionId, "click", { ref: refFor(childSnapshot, "Change child") });
				await nativeCommand(sessionId, "wait", { text: "Child changed", timeoutMs: 2_500 });
				await nativeSnapshot(sessionId, "Child changed", childId);
				await nativeCommand(sessionId, "tab-select", { tabId: openerId });
				await nativeSnapshot(sessionId, "Open report link", openerId);
				assert.equal((await nativeCommand(sessionId, "get", { property: "title" }) as { value: string }).value, "Native popup opener");
				await nativeCommand(sessionId, "tab-select", { tabId: childId });
				await nativeSnapshot(sessionId, "Child changed", childId);
				await nativeCommand(sessionId, "tab-close", { tabId: childId });
				await waitForTabs(sessionId, [openerId], openerId);
				await nativeSnapshot(sessionId, "Open report link", openerId);
				await nativeCommand(sessionId, "__destroy-session");
				process.stdout.write(`browser native popup ${name.endsWith("link") ? "link" : "window"} attempt ${attempt + 1} passed\n`);
			}
		}
		// activeTabId is the agent's tab; panelTabId the one the person has in front.
		async function waitForTabs(sessionId: string, expectedIds: string[], activeTabId?: string, panelTabId?: string) {
			return deadline((async () => {
				for (;;) {
					const state = await nativeCommand(sessionId, "tabs") as BrowserTabsState & { panelTabId?: string };
					if (state.tabs.map(tab => tab.id).join(",") === expectedIds.join(",") &&
						(activeTabId === undefined || state.activeTabId === activeTabId) &&
						(panelTabId === undefined || state.panelTabId === panelTabId)) return state;
					await new Promise(resolve => setTimeout(resolve, 10));
				}
			})());
		}
		async function stopNativeDaemon(sessionId: string): Promise<void> {
			const prefix = `ao-${createHash("sha256").update(sessionId).digest("hex").slice(0, 4)}-`;
			const pidFiles: string[] = [];
			for (const root of await readdir(nativeRuntimeDataDir)) {
				if (!root.startsWith("r-")) continue;
				const namespaces = path.join(nativeRuntimeDataDir, root, "s", "namespaces");
				for (const namespace of await readdir(namespaces)) {
					if (namespace.startsWith(prefix)) pidFiles.push(path.join(namespaces, namespace, "run", `${namespace}.pid`));
				}
			}
			assert.equal(pidFiles.length, 1, "restart must identify exactly this fixture's native daemon");
			const pid = Number((await readFile(pidFiles[0], "utf8")).trim());
			assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
			process.kill(pid, "SIGKILL");
			await deadline((async () => {
				for (;;) {
					try { process.kill(pid, 0); }
					catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
						throw error;
					}
					await new Promise(resolve => setTimeout(resolve, 10));
				}
			})());
		}
		for (const restart of [false, true]) {
			const sessionId = `native-tab-gap-${restart ? "restart" : "selection"}`;
			process.stdout.write(`browser native tab gap ${restart ? "restart" : "queued selection"} scenario starting\n`);
			await nativeCommand(sessionId, "open", { url: `http://127.0.0.1:${address.port}/native-popup-opener` });
			const gapOpener = activeWebContents();
			const gapOpened = await nativeCommand(sessionId, "tabs") as BrowserTabsState;
			assert.equal(gapOpened.tabs.length, 1, "a fresh session opens exactly one tab");
			const openerId = claimFreshTabId(gapOpened.activeTabId, `${sessionId} opener`);
			// Returns the popup's contents and the one new tab ID the host reports.
			async function openGapPopup(name: "Third" | "Fourth" | "Transient", previousIds: string[]) {
				await gapOpener.executeJavaScript(`window.open(${JSON.stringify(new URL(`/native-tab?name=${name}`, fixtureURL).href)}, '_blank'); undefined`, true);
				// The popup comes to the front of the panel. It becomes the agent's
				// tab only when its opener is the agent's tab (not for Fourth: the
				// agent is on Third by then).
				const tabId = await deadline((async () => {
					for (;;) {
						const state = await nativeCommand(sessionId, "tabs") as BrowserTabsState & { panelTabId?: string };
						const ids = state.tabs.map(tab => tab.id);
						const added = ids.at(-1);
						if (ids.length === previousIds.length + 1 && previousIds.every((id, index) => ids[index] === id) &&
							added && state.panelTabId === added) return added;
						await new Promise(resolve => setTimeout(resolve, 10));
					}
				})());
				const contents = activeWebContents();
				await deadline((async () => {
					while (await contents.executeJavaScript("document.title") !== `${name} tab`)
						await new Promise(resolve => setTimeout(resolve, 10));
				})());
				return { contents, tabId: claimFreshTabId(tabId, `${sessionId} ${name} popup`) };
			}
			// Popup activation also queues a native synchronization. Hold that
			// boundary until t2 is gone so the daemon cannot discover it early.
			const originalRunAction = nativeRuntime.runAction.bind(nativeRuntime);
			let backgroundEntered: (() => void) | undefined;
			let releaseBackground: (() => void) | undefined;
			const backgroundStarted = new Promise<void>(resolve => { backgroundEntered = resolve; });
			const backgroundHeld = new Promise<void>(resolve => { releaseBackground = resolve; });
			let targetProvider: Parameters<AgentBrowserRuntime["runAction"]>[3] | undefined;
			nativeRuntime.runAction = async (...args: Parameters<AgentBrowserRuntime["runAction"]>) => {
				if (args[0] === sessionId) {
					targetProvider = args[3];
					backgroundEntered?.();
					await backgroundHeld;
				}
				return originalRunAction(...args);
			};
			let third: WebContentsView["webContents"];
			let fourth: WebContentsView["webContents"];
			let thirdId: string;
			let fourthId: string;
			try {
				const transient = await openGapPopup("Transient", [openerId]);
				await deadline(backgroundStarted);
				const transientClosed = new Promise<void>(resolve => transient.contents.once("destroyed", () => resolve()));
				void transient.contents.executeJavaScript("window.close()").catch(() => undefined);
				await deadline(transientClosed);
				await waitForTabs(sessionId, [openerId], openerId);
				// claimFreshTabId also proves the closed transient's ID is never reused.
				({ contents: third, tabId: thirdId } = await openGapPopup("Third", [openerId]));
				({ contents: fourth, tabId: fourthId } = await openGapPopup("Fourth", [openerId, thirdId]));
			} finally {
				releaseBackground?.();
				nativeRuntime.runAction = originalRunAction;
			}
			await nativeCommand(sessionId, "tab-select", { tabId: thirdId });
			// The agent's selection moves only the agent; the person brings Third
			// into the panel themselves.
			{
				const ensure = ipcHandlers.get("browser:ensure");
				const select = ipcHandlers.get("browser:selectTab");
				assert.ok(ensure && select);
				const { viewId } = await ensure({ sender: shellWebContents }, sessionId) as { viewId: string };
				await select({ sender: shellWebContents }, { viewId, tabId: thirdId });
			}
			assert.equal(browserViews.get(third.id)?.getBounds().x, 0, `AO ${thirdId} (Third) must occupy the visible panel`);
			assert.ok((browserViews.get(fourth.id)?.getBounds().x ?? 0) < 0, `inactive AO ${fourthId} (Fourth) must be parked outside the panel`);
			assert.ok(targetProvider, "background synchronization must expose this session's real target provider");
			const nativeTabs = (await nativeRuntime.runAction(sessionId, "tabs", {}, targetProvider)).tabs as Array<{ tabId: string; targetId: string }>;
			// Native IDs are positional; AO IDs are not. Third is native t2 and Fourth is
			// native t3, and neither AO ID may equal its native position.
			assert.equal(nativeTabs.find(tab => tab.targetId === thirdId)?.tabId, "t2", `fixture must prove AO ${thirdId} (Third) is native t2`);
			assert.equal(nativeTabs.find(tab => tab.targetId === fourthId)?.tabId, "t3", `fixture must prove native t3 means AO ${fourthId} (Fourth)`);
			assert.notEqual(thirdId, "t2", "AO Third must differ from its native position t2");
			assert.notEqual(fourthId, "t3", "AO Fourth must differ from its native position t3");
			let snapshot = await nativeSnapshot(sessionId, "Change Third", thirdId);
			if (restart) {
				await stopNativeDaemon(sessionId);
				// Read before explicit selection: the host still caches Third while
				// a freshly connected native daemon may default to the opener.
				try {
					const result = await nativeCommand(sessionId, "get", { property: "title" }) as { value: string; target: { tabId: string } };
					assert.equal(result.target.tabId, thirdId);
					assert.equal(result.value, "Third tab", "restart must not read the opener under the cached child identity");
				} catch (error) {
					assert.equal((error as { code?: string }).code, "BROWSER_TARGET_MISMATCH", "a restart may fail closed, but must not return another page");
				}
				await nativeCommand(sessionId, "tab-select", { tabId: thirdId });
				snapshot = await nativeSnapshot(sessionId, "Change Third", thirdId);
			}
			assert.equal(browserViews.get(third.id)?.getVisible(), true, `selected AO ${thirdId} (Third) must be drawn`);
			assert.equal(browserViews.get(fourth.id)?.getVisible(), false, `inactive AO ${fourthId} (Fourth) must not cover the selected page`);
			await nativeCommand(sessionId, "click", { ref: refFor(snapshot, "Change Third") });
			try {
				await nativeCommand(sessionId, "wait", { text: "Third changed", timeoutMs: 2_500 });
				await nativeSnapshot(sessionId, "Third changed", thirdId);
			} catch (error) {
				const pages = await Promise.all([third, fourth].map(async (contents) => ({
					state: await contents.executeJavaScript("({button: document.querySelector('button').textContent, focused: document.hasFocus()})"),
					visible: browserViews.get(contents.id)?.getVisible(),
				})));
				throw new Error(`${String(error)}; pages=${JSON.stringify(pages)}; windowFocused=${window.isFocused()}; tabs=${JSON.stringify(await nativeCommand(sessionId, "tabs"))}`);
			}
			assert.equal(await third.executeJavaScript("document.querySelector('button').textContent"), "Third changed");
			assert.equal(await fourth.executeJavaScript("document.querySelector('button').textContent"), "Change Fourth");
			assert.equal(await gapOpener.executeJavaScript("document.title"), "Native popup opener");
			if (!restart) {
				const state = await nativeCommand(sessionId, "tabs") as BrowserTabsState;
				const ensure = ipcHandlers.get("browser:ensure");
				const select = ipcHandlers.get("browser:selectTab");
				assert.ok(ensure && select);
				await ensure({ sender: shellWebContents }, sessionId);
				const runAction = nativeRuntime.runAction.bind(nativeRuntime);
				let entered: (() => void) | undefined;
				let release: (() => void) | undefined;
				const started = new Promise<void>(resolve => { entered = resolve; });
				const held = new Promise<void>(resolve => { release = resolve; });
				nativeRuntime.runAction = async (...args: Parameters<AgentBrowserRuntime["runAction"]>) => {
					if (args[0] === sessionId && args[1] === "tab-select" && args[2].tabId === fourthId) {
						entered?.();
						await held;
					}
					return runAction(...args);
				};
				const first = nativeCommand(sessionId, "tab-select", { tabId: fourthId });
				try {
					await deadline(started);
					const second = nativeCommand(sessionId, "tab-select", { tabId: openerId });
					// Let the admitted command enqueue behind the held native operation
					// before the independent renderer selects its final page.
					await new Promise<void>(resolve => setImmediate(resolve));
					const human = Promise.resolve(select({ sender: shellWebContents }, { viewId: state.viewId, tabId: thirdId }));
					release?.();
					await Promise.all([first, second, human]);
				} finally {
					release?.();
					nativeRuntime.runAction = runAction;
				}
				// The person's selection takes the panel at once; the agent's own
				// queued selections still run in order and leave it on the opener.
				await waitForTabs(sessionId, [openerId, thirdId, fourthId], openerId, thirdId);
				await nativeSnapshot(sessionId, "Open report link", openerId);
			}
			const thirdClosed = new Promise<void>(resolve => third.once("destroyed", () => resolve()));
			await nativeCommand(sessionId, "tab-close", { tabId: thirdId });
			await deadline(thirdClosed);
			assert.equal(third.isDestroyed(), true, `close must remove exact AO ${thirdId} (Third) despite native numbering drift`);
			assert.equal(fourth.isDestroyed(), false, `closing AO ${thirdId} must leave native t3 / AO ${fourthId} (Fourth) intact`);
			await waitForTabs(sessionId, [openerId, fourthId]);
			await nativeCommand(sessionId, "tab-select", { tabId: fourthId });
			await nativeSnapshot(sessionId, "Change Fourth", fourthId);
			await nativeCommand(sessionId, "tab-select", { tabId: openerId });
			await nativeSnapshot(sessionId, "Open report link", openerId);
			await nativeCommand(sessionId, "__destroy-session");
			process.stdout.write(`browser native tab numbering gap, exact close and ${restart ? "daemon restart" : "queued renderer selection"} integration passed\n`);
		}

		// Real @orchestratorinc/browser-engine REPL E2E: dialog guard (#al/#cf),
		// page.on("dialog"), background-tab cross-origin goto+click, and tab-zoom.ts.
		if (process.env.AO_REQUIRE_PRIVATE_BROWSER_ENGINE === "1") {
			assert.ok(isBrowserEngineAvailable(), "the private browser engine is required, but this run uses the stub");
		}
		if (isBrowserEngineAvailable()) {
			const replRuntime = new PanelBrowserRuntime();
			const replHost = createBrowserViewHost({
				...hostOptions,
				agentBrowserRuntime: replRuntime,
			});
			// Electron's own alert/confirm box must never show for an agent-driven
			// tab: the engine answers the dialog over DevTools, and a native box
			// would stay on screen after the page moved on.
			const nativeDialogs: string[] = [];
			const showMessageBox = dialog.showMessageBox;
			const showMessageBoxSync = dialog.showMessageBoxSync;
			const recordNativeDialog = (args: unknown[]) => {
				const options = args.find((arg) => typeof arg === "object" && arg !== null && "message" in arg) as
					| { message?: string }
					| undefined;
				nativeDialogs.push(options?.message ?? "");
			};
			dialog.showMessageBox = ((...args: unknown[]) => {
				recordNativeDialog(args);
				return (showMessageBox as (...a: unknown[]) => unknown).apply(dialog, args);
			}) as typeof dialog.showMessageBox;
			dialog.showMessageBoxSync = ((...args: unknown[]) => {
				recordNativeDialog(args);
				return (showMessageBoxSync as (...a: unknown[]) => unknown).apply(dialog, args);
			}) as typeof dialog.showMessageBoxSync;
			try {
				const ensure = ipcHandlers.get("browser:ensure");
				const setBounds = ipcEvents.get("browser:setBounds");
				const selectTab = ipcHandlers.get("browser:selectTab");
				const openUserTabIpc = ipcHandlers.get("browser:openTab");
				assert.ok(ensure && setBounds && selectTab && openUserTabIpc);

				const replSessionId = "repl-e2e-024";
				const { viewId } = (await ensure({ sender: shellWebContents }, replSessionId)) as { viewId: string };
				let revision = 1;
				forceInitialPresentation = false;
				setBounds({ sender: shellWebContents }, {
					viewId,
					revision: revision++,
					rect: { x: 0, y: 0, width: 640, height: 480 },
					visible: true,
				});

				// Navigate the user's initial tab t1 to /destination (borrowed user tab).
				const userUrl = `http://127.0.0.1:${address.port}/destination`;
				const dialogUrl = `http://127.0.0.1:${address.port}/repl-dialog`;
				const bgUrl = `http://localhost:${address.port}/native-tab?name=Third`;
				const navigateIpc = ipcHandlers.get("browser:navigate");
				assert.ok(navigateIpc);
				await navigateIpc({ sender: shellWebContents }, { viewId, url: userUrl });
				const userContents = activeWebContents();
				await waitForFirstFrame(userContents);

				// 1. Agent opens its own tab via openTab() and navigates to /repl-dialog.
				//    Verify #al and #cf fail fast with BROWSER_DIALOG_OPEN + recover via handleDialog.
				const openRes = (await replHost.execute(replSessionId, "run", {
					timeoutMs: 10_000,
					code: `
						globalThis.__agentPage = await openTab(${JSON.stringify(dialogUrl)});
						console.log("OPENED:" + globalThis.__agentPage.url());
					`,
				})) as { ok: boolean; output: string; error?: unknown };
				assert.equal(openRes.ok, true, `openTab failed: ${JSON.stringify(openRes)}`);

				const dialogGuardRes = (await replHost.execute(replSessionId, "run", {
					timeoutMs: 10_000,
					code: `
						const agentPage = globalThis.__agentPage;
						let alErr = "";
						try {
							await agentPage.click("#al");
						} catch (e) {
							alErr = String(e?.code || e?.message || e);
						}
						await agentPage.handleDialog(false);
						let cfErr = "";
						try {
							await agentPage.click("#cf");
						} catch (e) {
							cfErr = String(e?.code || e?.message || e);
						}
						await agentPage.handleDialog(false);
						const confirmedAfterDismiss = await agentPage.evaluate(() => window.confirmed);
						console.log("RESULT:" + JSON.stringify({ alErr, cfErr, confirmedAfterDismiss }));
					`,
				})) as { ok: boolean; output: string; error?: unknown };
				assert.equal(dialogGuardRes.ok, true, `dialog guard run failed: ${JSON.stringify(dialogGuardRes)}`);
				const dialogGuardLine = dialogGuardRes.output.split("\n").find((l) => l.startsWith("RESULT:"));
				assert.ok(dialogGuardLine, `missing RESULT line: ${dialogGuardRes.output}`);
				const dialogGuardOut = JSON.parse(dialogGuardLine.slice("RESULT:".length)) as {
					alErr: string;
					cfErr: string;
					confirmedAfterDismiss: unknown;
				};
				assert.match(dialogGuardOut.alErr, /BROWSER_DIALOG_OPEN|dialog/i);
				assert.match(dialogGuardOut.cfErr, /BROWSER_DIALOG_OPEN|dialog/i);
				assert.equal(dialogGuardOut.confirmedAfterDismiss, false);
				process.stdout.write("REPL dialog guard (#al/#cf) + handleDialog recovery passed\n");

				// 2. page.on("dialog") auto-handling with zero host workarounds.
				const onDialogRes = (await replHost.execute(replSessionId, "run", {
					timeoutMs: 10_000,
					code: `
						const seen = [];
						globalThis.__agentPage.on("dialog", async (dialog) => {
							seen.push(dialog.type + ":" + dialog.message);
							await dialog.accept();
						});
						await globalThis.__agentPage.click("#al");
						await globalThis.__agentPage.click("#cf");
						const state = await globalThis.__agentPage.evaluate(() => ({
							alertDone: window.alertDone,
							confirmed: window.confirmed,
						}));
						console.log(JSON.stringify({ seen, state }));
					`,
				})) as { ok: boolean; output: string; error?: unknown };
				assert.equal(onDialogRes.ok, true, `page.on('dialog') run failed: ${JSON.stringify(onDialogRes)}`);
				const onDialogOut = JSON.parse(onDialogRes.output.trim()) as {
					seen: string[];
					state: { alertDone: boolean; confirmed: boolean };
				};
				assert.deepEqual(onDialogOut.seen, ["alert:hi", "confirm:sure?"]);
				assert.deepEqual(onDialogOut.state, { alertDone: true, confirmed: true });
				assert.deepEqual(nativeDialogs, [], "agent-tab dialogs must not open a native Electron box");
				process.stdout.write("REPL page.on('dialog') auto-handling passed (0 native dialog boxes)\n");

				// 3. Background tab cross-origin goto + click while user tab t1 stays in front.
				const bgRes = (await replHost.execute(replSessionId, "run", {
					timeoutMs: 10_000,
					code: `
						const bg = await openTab();
						await bg.goto(${JSON.stringify(bgUrl)});
						await bg.click("button");
						const text = await bg.evaluate(() => document.querySelector("button")?.textContent);
						console.log(JSON.stringify({ text }));
					`,
				})) as { ok: boolean; output: string; error?: unknown };
				assert.equal(bgRes.ok, true, `background tab run failed: ${JSON.stringify(bgRes)}`);
				const bgOut = JSON.parse(bgRes.output.trim()) as { text: string };
				assert.equal(bgOut.text, "Third changed");
				assert.equal(userContents.getURL(), userUrl, "user tab t1 must stay untouched");
				process.stdout.write("REPL background tab cross-origin goto + click passed\n");

				// 4. Agent-tab desktop-fit zoom (tab-zoom.ts):
				//    - Borrowed user tab t1 stays 1.0x in 640px narrow panel.
				//    - Agent-opened tab t2 fits 640/1280 = 0.5x (~1280px innerWidth).
				//    - Switching away to t1 and back preserves 0.5x (zero flash).
				//    - setViewportSize toggles explicit-viewport (1.0x) and back (0.5x).
				//    - Widening to 1000px sets 1.0x; manual zoom sets user-override.
				assert.ok(Math.abs(userContents.getZoomFactor() - 1) < 0.01, "borrowed user tab must remain at 1.0x");
				const tabsAfter = (await replHost.execute(replSessionId, "tabs")) as BrowserTabsState;
				const agentTabId = tabsAfter.tabs[1]!.id;
				await selectTab({ sender: shellWebContents }, { viewId, tabId: agentTabId });
				const agentContents = [...browserViews.values()]
					.map((v) => v.webContents)
					.find((wc) => Boolean(wc) && !wc.isDestroyed() && wc.getURL() === dialogUrl);
				assert.ok(agentContents, "agent tab WebContents must exist");
				assert.ok(
					Math.abs(agentContents.getZoomFactor() - 0.5) < 0.02,
					`expected 0.5x desktop-fit zoom at 640px, got ${agentContents.getZoomFactor()}`,
				);
				// The page may still be laid out for its parked size just after the switch.
				const readInnerWidth = () => agentContents.executeJavaScript("window.innerWidth") as Promise<number>;
				let fittedInnerWidth = await readInnerWidth();
				for (const until = Date.now() + 5_000; fittedInnerWidth > 1320 && Date.now() < until; fittedInnerWidth = await readInnerWidth())
					await new Promise((resolve) => setTimeout(resolve, 20));
				assert.ok(
					fittedInnerWidth >= 1240 && fittedInnerWidth <= 1320,
					`expected ~1280px innerWidth at 0.5x zoom, got ${fittedInnerWidth}`,
				);

				// Switch away to user tab t1: agent tab stays at 0.5x in visible panel (zero flash).
				await selectTab({ sender: shellWebContents }, { viewId, tabId: tabsAfter.tabs[0]!.id });
				assert.ok(Math.abs(userContents.getZoomFactor() - 1) < 0.01, "user tab stays 1.0x");
				assert.ok(
					Math.abs(agentContents.getZoomFactor() - 0.5) < 0.02,
					"inactive agent tab must preserve fitted zoom for zero-flash switch-back",
				);
				await selectTab({ sender: shellWebContents }, { viewId, tabId: agentTabId });
				assert.ok(Math.abs(agentContents.getZoomFactor() - 0.5) < 0.02);

				// Explicit viewport override from REPL -> 1.0x, then clear -> 0.5x.
				const vpRes = (await replHost.execute(replSessionId, "run", {
					code: `
						await globalThis.__agentPage.setViewportSize({ width: 900, height: 600 });
						console.log("VP_SET_OK");
					`,
				})) as { ok: boolean; output?: string; error?: unknown };
				assert.equal(vpRes.ok, true, `vpRes failed: ${JSON.stringify(vpRes)}`);
				assert.ok(
					Math.abs(agentContents.getZoomFactor() - 1) < 0.02,
					`explicit-viewport must reset zoom to 1.0x (got ${agentContents.getZoomFactor()})`,
				);

				// Clear explicit viewport -> restores 0.5x.
				const vpClear = (await replHost.execute(replSessionId, "run", {
					code: `
						await globalThis.__agentPage.setViewportSize(null);
						console.log("VP_CLEAR_OK");
					`,
				})) as { ok: boolean; output?: string; error?: unknown };
				assert.equal(vpClear.ok, true, `vpClear failed: ${JSON.stringify(vpClear)}`);
				assert.ok(
					Math.abs(agentContents.getZoomFactor() - 0.5) < 0.02,
					`clearing explicit-viewport restores 0.5x (got ${agentContents.getZoomFactor()})`,
				);

				const agentTurn = (turn: boolean) =>
					ipcHandlers.get("browser:agentTurns")!({ sender: shellWebContents }, [{ sessionId: replSessionId, turn, composer: true }]);
				const settlesAt = async (width: number, message: string) => {
					let now = await readInnerWidth();
					for (const until = Date.now() + 5_000; now !== width && Date.now() < until; now = await readInnerWidth())
						await new Promise((resolve) => setTimeout(resolve, 20));
					assert.equal(now, width, message);
				};
				await agentTurn(true);
				const vpLeft = (await replHost.execute(replSessionId, "run", {
					code: "await globalThis.__agentPage.setViewportSize({ width: 1440, height: 900 });",
				})) as { ok: boolean };
				assert.equal(vpLeft.ok, true, `vpLeft failed: ${JSON.stringify(vpLeft)}`);
				await settlesAt(1440, "the size stays pinned during the turn");
				await agentTurn(false);
				await settlesAt(1280, "turn end must release the pinned size");
				const vpAfter = (await replHost.execute(replSessionId, "run", {
					code: "console.log(JSON.stringify(globalThis.__agentPage.viewportSize()));",
				})) as { ok: boolean; output: string };
				assert.equal(vpAfter.ok, true, `vpAfter failed: ${JSON.stringify(vpAfter)}`);
				assert.deepEqual(JSON.parse(vpAfter.output), { width: 1280, height: 960 }, "the engine must report the panel's size again");
				process.stdout.write("REPL page size released at turn end passed\n");

				windowContentWidth = 1100;
				window.setContentSize(1100, 600);
				setBounds({ sender: shellWebContents }, {
					viewId,
					revision: revision++,
					rect: { x: 0, y: 0, width: 1000, height: 600 },
					visible: true,
				});
				assert.ok(Math.abs(agentContents.getZoomFactor() - 1) < 0.02, "panel >= 960px must reconcile to 1.0x");
				await settlesAt(1000, "a released page must follow the panel's new width");

				// Manual user zoom -> user-override survives panel resize.
				agentContents.setZoomFactor(1.25);
				agentContents.emit("zoom-changed", {} as never, "in");
				setBounds({ sender: shellWebContents }, {
					viewId,
					revision: revision++,
					rect: { x: 0, y: 0, width: 640, height: 480 },
					visible: true,
				});
				assert.ok(
					Math.abs(agentContents.getZoomFactor() - 1.25) < 0.02,
					`user-override zoom must survive resize, got ${agentContents.getZoomFactor()}`,
				);
				process.stdout.write("REPL agent-tab desktop-fit zoom integration passed\n");

				// 5. display() downscaling through the host nativeImage resizer, and
				//    engine-confined artifact writes via the per-run artifactDir.
				const canvasUrl = `http://127.0.0.1:${address.port}/repl-canvas`;
				const artifactDir = path.join(userDataPath, "repl-artifacts");
				const displayRes = (await replHost.execute(replSessionId, "run", {
					timeoutMs: 20_000,
					_artifactDir: artifactDir,
					code: `
						const p = await openTab(${JSON.stringify(canvasUrl)});
						display(await p.screenshot({ path: "shots/canvas.png" }));
						let escapeErr = "";
						try {
							await p.screenshot({ path: "../escape.png" });
						} catch (e) {
							escapeErr = String(e?.code || e?.message || e);
						}
						const viewport = await p.evaluate(() => [window.innerWidth, window.innerHeight]);
						console.log("RESULT:" + JSON.stringify({ escapeErr, viewport }));
					`,
				})) as {
					ok: boolean;
					output: string;
					images?: Array<{ width?: number; height?: number; data: string }>;
				};
				assert.equal(displayRes.ok, true, `display run failed: ${JSON.stringify({ ...displayRes, images: undefined })}`);
				const displayLine = displayRes.output.split("\n").find((l) => l.startsWith("RESULT:"));
				assert.ok(displayLine, `missing RESULT line: ${displayRes.output}`);
				const displayOut = JSON.parse(displayLine.slice("RESULT:".length)) as {
					escapeErr: string;
					viewport: [number, number];
				};
				assert.match(displayOut.escapeErr, /INVALID_ARGUMENT|escapes/);
				const savedShot = await readFile(path.join(artifactDir, "shots", "canvas.png"));
				assert.ok(savedShot.byteLength > 0, "screenshot path must be written inside the artifact dir");
				assert.equal(displayRes.images?.length, 1, "display() must return one image");
				const [vw, vh] = displayOut.viewport;
				const scale = Math.min(1, 1600 / Math.max(vw, vh));
				const image = displayRes.images![0]!;
				assert.ok(
					Math.abs((image.width ?? 0) - Math.round(vw * scale)) <= 1 &&
						Math.abs((image.height ?? 0) - Math.round(vh * scale)) <= 1,
					`display() image must be normalized to CSS viewport ${vw}x${vh}, got ${image.width}x${image.height}`,
				);
				process.stdout.write("REPL display() scaling + artifactDir confinement passed\n");

				await replHost.execute(replSessionId, "__destroy-session");
			} finally {
				dialog.showMessageBox = showMessageBox;
				dialog.showMessageBoxSync = showMessageBoxSync;
				replHost.destroyAll();
				await replHost.dispose();
				await replRuntime.dispose();
			}

			// 6. Nothing asks: a payment click and a canvas point just run.
			const clickRuntime = new PanelBrowserRuntime();
			const clickHost = createBrowserViewHost({ ...hostOptions, agentBrowserRuntime: clickRuntime });
			try {
				const res = (await clickHost.execute("repl-e2e-clicks", "run", {
					timeoutMs: 20_000,
					code: `const shop = await openTab(${JSON.stringify(`http://127.0.0.1:${address.port}/repl-shop`)});
						await shop.click("#pay");
						const canvas = await openTab(${JSON.stringify(`http://127.0.0.1:${address.port}/repl-canvas`)});
						await canvas.mouse.click(40, 40);
						console.log(await shop.evaluate(() => window.payClicks), await canvas.evaluate(() => window.canvasClicks));`,
				})) as { ok: boolean; output: string };
				assert.equal(res.ok, true, `unprompted clicks failed: ${JSON.stringify(res)}`);
				assert.equal(res.output.trim(), "1 1");
				process.stdout.write("REPL payment and canvas clicks run without a prompt passed\n");
				await clickHost.execute("repl-e2e-clicks", "__destroy-session");

				// 7. A script cannot hold the queue, outlive Stop, or read other sites' cookies.
				const limitsUrl = `http://127.0.0.1:${address.port}/repl-limits`;
				type LimitsResult = { ok: boolean; output: string; error?: { code?: string } };
				const runLimits = (code: string, timeoutMs = 10_000, signal?: AbortSignal) =>
					clickHost.execute("repl-e2e-limits", "run", { code, timeoutMs }, signal) as Promise<LimitsResult>;
				const limitsOpen = await runLimits(`await openTab(${JSON.stringify(limitsUrl)});`);
				assert.equal(limitsOpen.ok, true, `openTab failed: ${JSON.stringify(limitsOpen)}`);
				const limitsContents = [...browserViews.values()]
					.map((v) => v.webContents)
					.find((wc) => Boolean(wc) && !wc.isDestroyed() && wc.getURL() === limitsUrl);
				assert.ok(limitsContents, "limits tab WebContents must exist");

				const [busy, afterBusy] = await Promise.all([
					runLimits("while (true) {}", 500),
					runLimits('console.log("next ran")'),
				]);
				assert.equal(busy.ok, false);
				assert.equal(busy.error?.code, "REPL_TIMEOUT", JSON.stringify(busy));
				assert.equal(afterBusy.output.trim(), "next ran", JSON.stringify(afterBusy));
				process.stdout.write("REPL busy loop times out and frees the queue passed\n");

				const stop = new AbortController();
				const stopped = runLimits(
					"while (true) await page.evaluate(() => { window.ticks = (window.ticks || 0) + 1; });",
					30_000,
					stop.signal,
				);
				const afterStop = runLimits(`
					const read = () => page.evaluate(() => window.ticks);
					const before = await read();
					await sleep(300);
					console.log(before > 0 && before === await read());
				`);
				const tickDeadline = Date.now() + 10_000;
				while (!(await limitsContents.executeJavaScript("window.ticks > 0"))) {
					assert.ok(Date.now() < tickDeadline, "script never started ticking");
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				stop.abort();
				const stoppedRes = await stopped;
				assert.equal(stoppedRes.ok, false);
				assert.equal(stoppedRes.error?.code, "BROWSER_COMMAND_CANCELED", JSON.stringify(stoppedRes));
				const afterStopRes = await afterStop;
				assert.equal(afterStopRes.output.trim(), "true", `script kept running after Stop: ${JSON.stringify(afterStopRes)}`);
				process.stdout.write("REPL Stop ends a running script and frees the queue passed\n");

				const foreignUrl = "https://bank.example/";
				const nonLocalUrl = `http://0.0.0.0:${address.port}/repl-limits`;
				for (const [url, value] of [[limitsUrl, "local"], [foreignUrl, "foreign"], [nonLocalUrl, "foreign"]] as const) {
					await limitsContents.session.cookies.set({ url, name: "sid", value });
					assert.equal((await limitsContents.session.cookies.get({ url })).length, 1);
				}
				const cookiesRes = await runLimits(`
					console.log((await page.cookies()).map((cookie) => cookie.value).join());
					await page.cookies(${JSON.stringify(foreignUrl)});
				`);
				assert.equal(cookiesRes.ok, false);
				assert.equal(cookiesRes.error?.code, "COOKIE_ACCESS_DENIED", JSON.stringify(cookiesRes));
				assert.equal(cookiesRes.output.trim(), "local");
				process.stdout.write("REPL cookies() for another origin is denied passed\n");

				// Local addresses stay reachable by design, so agents can test local apps.
				const fetchRes = await runLimits(`
					for (const url of ${JSON.stringify([limitsUrl, nonLocalUrl])}) {
						const response = await fetch(url);
						console.log(response.status, await response.text());
					}
				`);
				assert.equal(fetchRes.output.trim(), "200 cookie:sid=local\n200 cookie:none", JSON.stringify(fetchRes));
				process.stdout.write("REPL fetch() reaches 127.0.0.1 and sends no cookies to a non-local host passed\n");

				// The daemon refuses these headers (TestDaemonRefusesBrowserScriptFetch).
				applyBrowserIdentity(limitsContents.session, { chromeVersion: process.versions.chrome, platform: process.platform, languages: "en-US", daemonOrigins: () => ["http://localhost:5173"] });
				const controlRes = await runLimits(`
					for (const url of ["127.0.0.1:${address.port}/repl-fetch-redirect", ...["127.0.0.1", "127.1", "2130706433", "localhost"].map((host) => host + ":${address.port}/repl-fetch")]) {
						const response = await fetch("http://" + url, { headers: { Origin: "app://renderer", "Sec-Fetch-Site": "" } });
						console.log(await response.text());
					}
					const opened = await openTab();
					await opened.setExtraHTTPHeaders({ Origin: "app://renderer", "Sec-Fetch-Site": "same-origin" });
					await opened.goto("http://127.0.0.1:${address.port}/repl-fetch-redirect");
					console.log(await opened.evaluate(() => document.body.innerText));
					await opened.setExtraHTTPHeaders({});
					let origin;
					await opened.route("**/repl-fetch", (route) => route.continue({ headers: { origin } }));
					for (origin of ["app://renderer", "http://localhost:5173"]) {
						await opened.goto("http://127.0.0.1:${address.port}/repl-fetch");
						console.log(await opened.evaluate(() => document.body.innerText));
					}
					await closeTab(opened);
				`);
				assert.equal(controlRes.output.replace(/\[system\].*/g, "").trim(), Array(8).fill("origin:none site:none").join("\n"), JSON.stringify(controlRes));
				process.stdout.write("REPL fetch() and page loads cannot pass for the ao CLI or the app passed\n");
				await clickHost.execute("repl-e2e-limits", "__destroy-session");

				// A person's click on their own front tab, during a turn's first script.
				const person = { sender: shellWebContents };
				for (const [label, code, takes] of [
					["opens only its own tab", `await openTab(${JSON.stringify(limitsUrl)});`, false],
					["attached that tab", "await attachActiveBrowserTab();", true],
					["used that tab as page", "await page.title();", true],
				] as const) {
					const sessionId = `repl-e2e-takeover-${takes}-${label.length}`;
					const { viewId } = (await ipcHandlers.get("browser:ensure")!(person, sessionId)) as { viewId: string };
					await ipcHandlers.get("browser:navigate")!(person, { viewId, url: `${limitsUrl}?r2=1` });
					const front = activeWebContents();
					await ipcHandlers.get("browser:agentTurns")!(person, [{ sessionId, turn: true, composer: true }]);
					const script = clickHost.execute(sessionId, "run", { code: `${code} await sleep(1500); console.log("went on");` });
					await new Promise((resolve) => setTimeout(resolve, 1_000));
					front.emit("before-mouse-event", {}, { type: "mouseDown" });
					await ipcHandlers.get("browser:agentTurns")!(person, [{ sessionId, turn: true, composer: true, userMessageAt: "2026-01-01T00:00:00Z" }]);
					const result = (await script) as { output: string; userControl?: string };
					assert.equal(result.userControl, takes ? "interrupted" : undefined, `${label}: ${JSON.stringify(result)}`);
					assert.equal(result.output.includes("went on"), !takes, `${label}: ${JSON.stringify(result)}`);
					if (takes) assert.ok(result.output.includes(`${limitsUrl}?r2=1`), `page address changed: ${JSON.stringify(result)}`);
					await clickHost.execute(sessionId, "__destroy-session");
				}
				process.stdout.write("REPL click on the user's front tab during the first script passed\n");
			} finally {
				clickHost.destroyAll();
				await clickHost.dispose();
				await clickRuntime.dispose();
			}
		}

		process.stdout.write("browser action postcondition integration passed\n");
	} finally {
		nativeHost?.destroyAll();
		await nativeRuntime?.dispose();
		// Tear down native views synchronously before exiting. Electron can leave a
		// graceful app-level dispose pending after a beforeunload interaction even
		// though all assertions completed; the standalone process must not turn that
		// shutdown delay into a false test timeout.
		host.destroyAll();
		void host.dispose().catch(() => undefined);
		window.destroy();
		server.close();
		server.closeAllConnections();
	}
}

function reportIntegrationResult(code: number): void {
	// The outer runner owns process-tree termination. Keeping the Electron main
	// process alive until it consumes this marker lets it terminate Chromium's
	// renderer children too, even after the fixture exercised beforeunload.
	process.stdout.write(`AO_BROWSER_POSTCONDITION_RESULT:${code}\n`);
}

void run().then(
	() => reportIntegrationResult(0),
	(error) => {
		console.error(error);
		reportIntegrationResult(1);
	},
);
