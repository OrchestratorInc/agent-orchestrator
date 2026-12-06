import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { app, BrowserWindow, WebContentsView } from "electron";
import type { ChromeApi } from "../browser-extension/chrome-api";
import { TrustedInput } from "../browser-extension/trusted-input";
import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import type { BrowserAutomationRuntime } from "./browser-host/engine-contract";
import { isBrowserEngineAvailable } from "./browser-host/repl-sessions";
import { AgentBrowserRuntime } from "./agent-browser-runtime";
import { annotatePanelPng } from "./browser-panel-annotate";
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

async function run(): Promise<void> {
	await app.whenReady();
	const fixture = await readFile(fixturePath, "utf8");
	const dragFixture = await readFile(path.join(path.dirname(fixturePath), "drag-regions.html"), "utf8");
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
		if (request.url === "/wide-desktop-fit") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<!doctype html><html><head><title>Wide Desktop Fit</title><style>
				html, body { margin: 0; padding: 0; }
				#stage { position: relative; width: 1240px; height: 500px; }
				#far-right { position: absolute; left: 1080px; top: 120px; width: 120px; height: 48px; }
			</style></head><body>
				<div id="stage">
					<button id="far-right" onclick="this.textContent='Far Right Clicked'">Far Right</button>
				</div>
			</body></html>`);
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
		if (request.url === "/delayed-popup") {
			const delayedPopup = `<!doctype html><title>Popup test</title>
<button onclick="var w=window.open('');setTimeout(()=>w.document.write('<h1>Receipt 42</h1>'),2500)">Open</button>`;
			response.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-length": Buffer.byteLength(delayedPopup),
				connection: "close",
			});
			response.end(delayedPopup);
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
	let windowContentBounds = { x: 0, y: 0, width: 800, height: 600 };
	const hostOptions = {
		mainWindow: {
			contentView: window.contentView,
			getContentBounds: () => ({ ...windowContentBounds }),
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
	let nativeRuntime: BrowserAutomationRuntime | undefined;
	const useLegacyEngine =
		!isBrowserEngineAvailable() || process.env.AO_BROWSER_ENGINE === "legacy";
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
			const tabs = await host.execute("integration-session", "tabs") as BrowserTabsState;
			assert.equal(tabs.tabs.length, 2);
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
			const remaining = await host.execute("integration-session", "tabs") as BrowserTabsState;
			assert.equal(remaining.tabs.length, 1, "self-closed guest must leave AO's tab registry");
			assert.equal(remaining.activeTabId, remaining.tabs[0].id);
		}
		assert.equal(await opener.executeJavaScript("window.open('file:///etc/passwd') === null", true), true);
		assert.equal((await host.execute("integration-session", "tabs") as BrowserTabsState).tabs.length, 1);
		process.stdout.write("browser popup handle, cross-origin messaging, shared browser profile and self-close integration passed\n");

		host.destroyAll();
		const nativeRuntimeDataDir = path.join(userDataPath, "native-runtime");
		nativeRuntime = useLegacyEngine
			? new AgentBrowserRuntime({
					binaryPath: path.resolve("agent-browser", process.platform === "win32" ? "agent-browser.exe" : "agent-browser"),
					dataDir: nativeRuntimeDataDir,
				})
			: new PanelBrowserRuntime({ annotatePng: annotatePanelPng });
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
		for (const name of ["Open report link", "Open report window"]) {
			for (let attempt = 0; attempt < 3; attempt++) {
				const sessionId = `native-popup-${name.endsWith("link") ? "link" : "window"}-${attempt}`;
				await nativeCommand(sessionId, "open", { url: `http://127.0.0.1:${address.port}/native-popup-opener` });
				const openerSnapshot = await nativeSnapshot(sessionId, name, "t1");
				window.show();
				window.focus();
				await waitForFirstFrame(activeWebContents());
				await nativeCommand(sessionId, "click", { ref: refFor(openerSnapshot, name) });
				try {
					await deadline((async () => {
						for (;;) {
							const state = await nativeCommand(sessionId, "tabs") as BrowserTabsState;
							if (state.activeTabId === "t2" && state.tabs.length === 2) return;
							await new Promise(resolve => setTimeout(resolve, 10));
						}
					})());
				} catch (error) {
					throw new Error(`${name} attempt ${attempt + 1}: ${String(error)}; last created view URL=${activeWebContents().getURL()}; tabs=${JSON.stringify(await nativeCommand(sessionId, "tabs"))}`);
				}
				const childSnapshot = await nativeSnapshot(sessionId, "Change child", "t2");
				assert.equal((await nativeCommand(sessionId, "get", { property: "title" }) as { value: string }).value, "Native popup child");
				await nativeCommand(sessionId, "click", { ref: refFor(childSnapshot, "Change child") });
				await nativeCommand(sessionId, "wait", { text: "Child changed", timeoutMs: 2_500 });
				await nativeSnapshot(sessionId, "Child changed", "t2");
				await nativeCommand(sessionId, "tab-select", { tabId: "t1" });
				await nativeSnapshot(sessionId, "Open report link", "t1");
				assert.equal((await nativeCommand(sessionId, "get", { property: "title" }) as { value: string }).value, "Native popup opener");
				await nativeCommand(sessionId, "tab-select", { tabId: "t2" });
				await nativeSnapshot(sessionId, "Child changed", "t2");
				await nativeCommand(sessionId, "tab-close", { tabId: "t2" });
				await nativeSnapshot(sessionId, "Open report link", "t1");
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
		for (const restart of useLegacyEngine ? [false, true] : [false]) {
			const sessionId = `native-tab-gap-${restart ? "restart" : "selection"}`;
			process.stdout.write(`browser native tab gap ${restart ? "restart" : "queued selection"} scenario starting\n`);
			await nativeCommand(sessionId, "open", { url: `http://127.0.0.1:${address.port}/native-popup-opener` });
			const gapOpener = activeWebContents();
			async function openGapPopup(name: "Third" | "Fourth" | "Transient", ids: string[]) {
				await gapOpener.executeJavaScript(`window.open(${JSON.stringify(new URL(`/native-tab?name=${name}`, fixtureURL).href)}, '_blank'); undefined`, true);
				// The popup comes to the front of the panel. It becomes the agent's
				// tab only when its opener is the agent's tab (not for Fourth: the
				// agent is on t3 by then).
				await waitForTabs(sessionId, ids, undefined, ids[ids.length - 1]);
				const contents = activeWebContents();
				await deadline((async () => {
					while (await contents.executeJavaScript("document.title") !== `${name} tab`)
						await new Promise(resolve => setTimeout(resolve, 10));
				})());
				return contents;
			}
			// Popup activation also queues a native synchronization. Hold that
			// boundary until t2 is gone so the daemon cannot discover it early.
			const originalRunAction = nativeRuntime.runAction.bind(nativeRuntime);
			let backgroundEntered: (() => void) | undefined;
			let releaseBackground: (() => void) | undefined;
			const backgroundStarted = new Promise<void>(resolve => { backgroundEntered = resolve; });
			const backgroundHeld = new Promise<void>(resolve => { releaseBackground = resolve; });
			let targetProvider: Parameters<BrowserAutomationRuntime["runAction"]>[3] | undefined;
			nativeRuntime.runAction = async (...args: Parameters<BrowserAutomationRuntime["runAction"]>) => {
				if (args[0] === sessionId) {
					targetProvider = args[3];
					backgroundEntered?.();
					await backgroundHeld;
				}
				return originalRunAction(...args);
			};
			let third: WebContentsView["webContents"];
			let fourth: WebContentsView["webContents"];
			try {
				const transient = await openGapPopup("Transient", ["t1", "t2"]);
				await deadline(backgroundStarted);
				const transientClosed = new Promise<void>(resolve => transient.once("destroyed", () => resolve()));
				void transient.executeJavaScript("window.close()").catch(() => undefined);
				await deadline(transientClosed);
				await waitForTabs(sessionId, ["t1"], "t1");
				third = await openGapPopup("Third", ["t1", "t3"]);
				fourth = await openGapPopup("Fourth", ["t1", "t3", "t4"]);
			} finally {
				releaseBackground?.();
				nativeRuntime.runAction = originalRunAction;
			}
			await nativeCommand(sessionId, "tab-select", { tabId: "t3" });
			// The agent's selection moves only the agent; the person brings t3
			// into the panel themselves.
			{
				const ensure = ipcHandlers.get("browser:ensure");
				const select = ipcHandlers.get("browser:selectTab");
				assert.ok(ensure && select);
				const { viewId } = await ensure({ sender: shellWebContents }, sessionId) as { viewId: string };
				await select({ sender: shellWebContents }, { viewId, tabId: "t3" });
			}
			assert.equal(browserViews.get(third.id)?.getBounds().x, 0, "AO t3 must occupy the visible panel");
			assert.ok((browserViews.get(fourth.id)?.getBounds().x ?? 0) < 0, "inactive AO t4 must be parked outside the panel");
			assert.ok(targetProvider, "background synchronization must expose this session's real target provider");
			const nativeTabs = (await nativeRuntime.runAction(sessionId, "tabs", {}, targetProvider)).tabs as Array<{ tabId: string; targetId: string }>;
			if (useLegacyEngine) {
				assert.equal(nativeTabs.find(tab => tab.targetId === "t3")?.tabId, "t2", "fixture must prove AO t3 differs from native t2");
				assert.equal(nativeTabs.find(tab => tab.targetId === "t4")?.tabId, "t3", "fixture must prove native t3 means AO t4");
			} else {
				assert.equal(nativeTabs.find(tab => tab.targetId === "t3")?.tabId, "t3", "in-process runtime keeps direct t3 identity");
				assert.equal(nativeTabs.find(tab => tab.targetId === "t4")?.tabId, "t4", "in-process runtime keeps direct t4 identity");
			}
			let snapshot = await nativeSnapshot(sessionId, "Change Third", "t3");
			if (restart) {
				await stopNativeDaemon(sessionId);
				// Read before explicit selection: the host still caches t3 while
				// a freshly connected native daemon may default to opener t1.
				try {
					const result = await nativeCommand(sessionId, "get", { property: "title" }) as { value: string; target: { tabId: string } };
					assert.equal(result.target.tabId, "t3");
					assert.equal(result.value, "Third tab", "restart must not read the opener under the cached child identity");
				} catch (error) {
					assert.equal((error as { code?: string }).code, "BROWSER_TARGET_MISMATCH", "a restart may fail closed, but must not return another page");
				}
				await nativeCommand(sessionId, "tab-select", { tabId: "t3" });
				snapshot = await nativeSnapshot(sessionId, "Change Third", "t3");
			}
			assert.equal(browserViews.get(third.id)?.getVisible(), true, "selected AO t3 must be drawn");
			assert.equal(browserViews.get(fourth.id)?.getVisible(), false, "inactive AO t4 must not cover the selected page");
			await nativeCommand(sessionId, "click", { ref: refFor(snapshot, "Change Third") });
			try {
				await nativeCommand(sessionId, "wait", { text: "Third changed", timeoutMs: 2_500 });
				await nativeSnapshot(sessionId, "Third changed", "t3");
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
				nativeRuntime.runAction = async (...args: Parameters<BrowserAutomationRuntime["runAction"]>) => {
					if (args[0] === sessionId && args[1] === "tab-select" && args[2].tabId === "t4") {
						entered?.();
						await held;
					}
					return runAction(...args);
				};
				const first = nativeCommand(sessionId, "tab-select", { tabId: "t4" });
				try {
					await deadline(started);
					const second = nativeCommand(sessionId, "tab-select", { tabId: "t1" });
					// Let the admitted command enqueue behind the held native operation
					// before the independent renderer selects its final page.
					await new Promise<void>(resolve => setImmediate(resolve));
					const human = Promise.resolve(select({ sender: shellWebContents }, { viewId: state.viewId, tabId: "t3" }));
					release?.();
					await Promise.all([first, second, human]);
				} finally {
					release?.();
					nativeRuntime.runAction = runAction;
				}
				// The person's selection takes the panel at once; the agent's own
				// queued selections still run in order and leave it on t1.
				await waitForTabs(sessionId, ["t1", "t3", "t4"], "t1", "t3");
				await nativeSnapshot(sessionId, "Open report link", "t1");
			}
			const thirdClosed = new Promise<void>(resolve => third.once("destroyed", () => resolve()));
			await nativeCommand(sessionId, "tab-close", { tabId: "t3" });
			await deadline(thirdClosed);
			assert.equal(third.isDestroyed(), true, "close must remove exact AO t3 despite native numbering drift");
			assert.equal(fourth.isDestroyed(), false, "closing AO t3 must leave native t3 / AO t4 intact");
			await waitForTabs(sessionId, ["t1", "t4"]);
			await nativeCommand(sessionId, "tab-select", { tabId: "t4" });
			await nativeSnapshot(sessionId, "Change Fourth", "t4");
			await nativeCommand(sessionId, "tab-select", { tabId: "t1" });
			await nativeSnapshot(sessionId, "Open report link", "t1");
			await nativeCommand(sessionId, "__destroy-session");
			process.stdout.write(`browser native tab numbering gap, exact close and ${restart ? "daemon restart" : "queued renderer selection"} integration passed\n`);
		}

		if (!useLegacyEngine) {
			const panelSession = "panel-engine-features";
			await nativeCommand(panelSession, "open", { url: `http://127.0.0.1:${address.port}/native-popup-opener` });
			const deltaFull = (await nativeCommand(panelSession, "snapshot", { interactive: true, delta: true })) as {
				kind: string; text: string;
			};
			assert.equal(deltaFull.kind, "full");
			assert.ok(deltaFull.text.includes("Open report link"));
			const deltaSame = (await nativeCommand(panelSession, "snapshot", { interactive: true, delta: true })) as {
				kind: string;
			};
			assert.equal(deltaSame.kind, "unchanged");

			await activeWebContents().executeJavaScript(`console.log("panel-console-ok"); true`, true);
			const consoleRes = (await nativeCommand(panelSession, "console", {})) as {
				messages: Array<{ message?: string; text?: string }>;
			};
			assert.ok(
				consoleRes.messages.some((m) => (m.message ?? m.text ?? "").includes("panel-console-ok")),
				`Expected console log in ${JSON.stringify(consoleRes.messages)}`,
			);

			const annotated = (await nativeCommand(panelSession, "screenshot", { annotate: true })) as {
				data?: string; annotations?: unknown[]; annotationsUnavailable?: boolean;
			};
			assert.ok(typeof annotated.data === "string" && annotated.data.length > 0);
			assert.notEqual(annotated.annotationsUnavailable, true, "nativeImage annotation must succeed in Electron");
			assert.ok(Array.isArray(annotated.annotations) && annotated.annotations.length >= 2);
			await nativeCommand(panelSession, "__destroy-session");
			process.stdout.write("browser panel runtime delta, console and annotated screenshot integration passed\n");

			// End-to-end Electron PanelBrowserRuntime + BrowserReplSession smoke test
			// (real WebContentsView navigation, durable locator click + auto-settle,
			// persistent QuickJS scope across calls, snapshot(), and worker teardown).
			const replSession = "panel-repl-smoke";
			const replChildURL = `http://127.0.0.1:${address.port}/native-popup-child`;
			const replStep1 = (await liveHost.execute(replSession, "run", {
				code: `
					await page.goto(${JSON.stringify(replChildURL)});
					const s1 = await snapshot(page, { interactive: true });
					console.log(s1);
				`,
			})) as { ok: boolean; output: string; untrustedExternalContent: boolean; error?: unknown };
			assert.equal(replStep1.ok, true, `REPL step 1 failed: ${JSON.stringify(replStep1.error)}`);
			assert.equal(replStep1.untrustedExternalContent, true);
			assert.ok(replStep1.output.includes("Change child"), `Expected 'Change child' in REPL snapshot: ${replStep1.output}`);

			const replStep2 = (await liveHost.execute(replSession, "run", {
				code: `
					if (!s1 || !s1.tree) throw new Error("persistent s1 missing");
					await page.getByRole("button", { name: "Change child" }).click();
					const s2 = await snapshot(page, { interactive: true });
					console.log(s2);
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(replStep2.ok, true, `REPL step 2 failed: ${JSON.stringify(replStep2.error)}`);
			assert.ok(replStep2.output.includes("Child changed"), `Expected 'Child changed' after REPL click: ${replStep2.output}`);

			await nativeCommand(replSession, "__destroy-session");
			process.stdout.write("browser panel REPL end-to-end smoke integration passed\n");

			// Regression: offscreen/hidden tab navigating cross-process via page.goto()
			// (about:blank -> http://127.0.0.1) followed immediately by .click() in the
			// same browser_run call must re-prime the swapped RenderWidgetHostView so the
			// click fires instead of hitting Chromium's 5s input ACK timeout.
			const replSameRunSession = "panel-repl-goto-click";
			const replSameRunStart = Date.now();
			const replSameRun = (await liveHost.execute(replSameRunSession, "run", {
				code: `
					await page.goto(${JSON.stringify(replChildURL)});
					await page.getByRole("button", { name: "Change child" }).click();
					const s = await snapshot(page, { interactive: true });
					console.log(s);
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			const replSameRunMs = Date.now() - replSameRunStart;
			assert.equal(replSameRun.ok, true, `REPL same-run goto+click failed: ${JSON.stringify(replSameRun.error)}`);
			assert.ok(
				replSameRun.output.includes("Child changed"),
				`Expected 'Child changed' from immediate click after page.goto() on offscreen tab (${replSameRunMs}ms): ${replSameRun.output}`,
			);
			await nativeCommand(replSameRunSession, "__destroy-session");
			process.stdout.write(`browser panel REPL offscreen goto+click integration passed (${replSameRunMs}ms)\n`);

			// Regression: an open JS alert() must not freeze later browser_run calls.
			// Later page actions fail fast with BROWSER_DIALOG_OPEN, page.handleDialog(false)
			// recovers the tab, and an active page.on("dialog") listener still works cleanly.
			const replDialogSession = "panel-repl-dialog";
			const dialogOpenRun = (await liveHost.execute(replDialogSession, "run", {
				code: `
					await page.goto(${JSON.stringify(replChildURL)});
					await page.evaluate(() => { setTimeout(() => alert("boom"), 10); });
					await sleep(150);
					console.log("OPENED");
				`,
				timeoutMs: 5000,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(dialogOpenRun.ok, true, `REPL dialog setup failed: ${JSON.stringify(dialogOpenRun.error)}`);

			const blockedStart = Date.now();
			const blockedRun = (await liveHost.execute(replDialogSession, "run", {
				code: `console.log(await page.title());`,
				timeoutMs: 5000,
			})) as { ok: boolean; error?: { code?: string; message?: string } };
			const blockedMs = Date.now() - blockedStart;
			assert.equal(blockedRun.ok, false, "Expected BROWSER_DIALOG_OPEN failure while alert is open");
			assert.equal(blockedRun.error?.code, "BROWSER_DIALOG_OPEN", `Unexpected error: ${JSON.stringify(blockedRun.error)}`);
			assert.ok(blockedMs < 2000, `Expected fast BROWSER_DIALOG_OPEN failure, took ${blockedMs}ms`);

			const recoverRun = (await liveHost.execute(replDialogSession, "run", {
				code: `
					const handled = await page.handleDialog(false);
					const title = await page.title();
					let listenerSaw = "";
					page.on("dialog", async (d) => { listenerSaw = d.type + ":" + d.message; await d.dismiss(); });
					await page.evaluate(() => alert("handled-by-listener"));
					console.log(JSON.stringify({ handled: handled.handled, hasTitle: typeof title === "string", listenerSaw }));
				`,
				timeoutMs: 5000,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(recoverRun.ok, true, `REPL dialog recovery failed: ${JSON.stringify(recoverRun.error)}`);
			assert.ok(
				recoverRun.output.includes('"handled":true') && recoverRun.output.includes('"listenerSaw":"alert:handled-by-listener"'),
				`Unexpected dialog recovery output: ${recoverRun.output}`,
			);
			await nativeCommand(replDialogSession, "__destroy-session");
			process.stdout.write(`browser panel REPL dialog guard & recovery integration passed (blocked in ${blockedMs}ms)\n`);

			// End-to-end Electron auto desktop-fit verification on a narrow visible panel (500x600 < 960px):
			// verifies ~1280px desktop layout width across page.goto(), accurate CDP click hit-testing
			// on a far-right button (left: 1080px), snapshot title+url header, explicit page.setViewportSize
			// precedence, and clean zoom/override restore on reset.
			const fitSession = "panel-repl-autofit";
			const fitURL = `http://127.0.0.1:${address.port}/wide-desktop-fit`;
			const ensure = ipcHandlers.get("browser:ensure");
			const setBounds = ipcEvents.get("browser:setBounds");
			assert.ok(ensure && setBounds);
			const { viewId: fitViewId } = (await ensure({ sender: shellWebContents }, fitSession)) as {
				viewId: string;
			};
			forceInitialPresentation = false;
			setBounds(
				{ sender: shellWebContents },
				{
					viewId: fitViewId,
					revision: 1,
					rect: { x: 0, y: 0, width: 500, height: 600 },
					visible: true,
				},
			);
			await waitForFirstFrame(activeWebContents());

			const fitRun1 = (await liveHost.execute(fitSession, "run", {
				code: `
					await page.goto(${JSON.stringify(fitURL)});
					const innerWidth = await page.evaluate(() => window.innerWidth);
					const vp = page.viewportSize();
					const s1 = await snapshot(page);
					await page.getByRole("button", { name: "Far Right" }).click();
					const s2 = await snapshot(page);
					console.log(JSON.stringify({
						innerWidth,
						vpWidth: vp?.width ?? null,
						firstLine: s1.text.split("\\n")[0],
						clicked: s2.text.includes("Far Right Clicked"),
						diffKind: s2.kind,
					}));
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(fitRun1.ok, true, `Auto-fit step 1 failed: ${JSON.stringify(fitRun1.error)}`);
			const fitParsed1 = JSON.parse(fitRun1.output) as {
				innerWidth: number;
				vpWidth: number | null;
				firstLine: string;
				clicked: boolean;
				diffKind: string;
			};
			assert.ok(
				fitParsed1.innerWidth >= 1270 && fitParsed1.innerWidth <= 1290,
				`Expected ~1280px auto desktop-fit innerWidth, got ${fitParsed1.innerWidth} (parsed=${JSON.stringify(fitParsed1)}, zoom=${activeWebContents().getZoomFactor()}, bounds=${JSON.stringify(browserView?.getBounds())})`,
			);
			assert.ok(
				fitParsed1.vpWidth !== null && fitParsed1.vpWidth >= 1270 && fitParsed1.vpWidth <= 1290,
				`Expected ~1280px page.viewportSize().width, got ${fitParsed1.vpWidth}`,
			);
			assert.equal(
				fitParsed1.firstLine,
				`- title: "Wide Desktop Fit" [url=${fitURL}]`,
			);
			assert.equal(fitParsed1.clicked, true, "Far Right button at left:1080px must receive click under auto desktop-fit");
			assert.equal(fitParsed1.diffKind, "delta");

			// Explicit page.setViewportSize restores zoom to 1 and takes precedence over auto desktop-fit.
			const fitRun2 = (await liveHost.execute(fitSession, "run", {
				code: `
					await page.setViewportSize({ width: 1024, height: 768 });
					const innerWidth = await page.evaluate(() => window.innerWidth);
					console.log(JSON.stringify({ innerWidth, vp: page.viewportSize() }));
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(fitRun2.ok, true, `Auto-fit explicit override failed: ${JSON.stringify(fitRun2.error)}`);
			assert.deepEqual(JSON.parse(fitRun2.output), {
				innerWidth: 1024,
				vp: { width: 1024, height: 768 },
			});
			assert.equal(activeWebContents().getZoomFactor(), 1);

			// Reset clears the explicit Emulation override and hands the tab back at zoom 1; the next run on the
			// still-narrow (<960px) panel desktop-fits it again (~1280px innerWidth), and widening >= 960px restores 1.0 zoom.
			const fitReset = (await liveHost.execute(fitSession, "run", { reset: true })) as {
				ok: boolean;
				reset: boolean;
			};
			assert.equal(fitReset.ok, true);
			assert.equal(activeWebContents().getZoomFactor(), 1);
			const fitRedrive = (await liveHost.execute(fitSession, "run", { code: "console.log('redrive');" })) as {
				ok: boolean;
				error?: unknown;
			};
			assert.equal(fitRedrive.ok, true, `Auto-fit redrive failed: ${JSON.stringify(fitRedrive.error)}`);
			assert.ok(
				Math.abs(activeWebContents().getZoomFactor() - 500 / 1280) < 0.01,
				`Expected desktop-fit zoom (~${500 / 1280}) after the next run on narrow panel, got ${activeWebContents().getZoomFactor()}`,
			);
			let refitWidth = 0;
			const refitDeadline = Date.now() + 1_000;
			for (;;) {
				refitWidth = (await activeWebContents().executeJavaScript(
					"window.innerWidth",
				)) as number;
				if ((refitWidth >= 1270 && refitWidth <= 1290) || Date.now() >= refitDeadline) break;
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
			assert.ok(
				refitWidth >= 1270 && refitWidth <= 1290,
				`Expected ~1280px desktop-fit innerWidth after the next run on narrow panel, got ${refitWidth}`,
			);
			const fittedWc = activeWebContents();
			assert.equal(fittedWc.getZoomMode(), "isolated", "Desktop-fit must isolate zoom per WebContents");
			// Switching between a desktop-fitted browser_run tab and a normal user tab must keep the fitted tab's
			// isolated zoom while hidden so the very first frame on switch-back is already at the fitted zoom (zero flash),
			// while an offscreen agent command on the hidden fitted tab still parks at 1440x900 @ 1.0x.
			const getTabsHandler = ipcHandlers.get("browser:getTabs");
			const openTabHandler = ipcHandlers.get("browser:openTab");
			const selectTabHandler = ipcHandlers.get("browser:selectTab");
			const closeTabHandler = ipcHandlers.get("browser:closeTab");
			assert.ok(getTabsHandler && openTabHandler && selectTabHandler && closeTabHandler, "tab IPC handlers missing");
			const fitTabBeforeSwitch = ((await getTabsHandler({ sender: shellWebContents }, fitViewId)) as {
				activeTabId: string;
			}).activeTabId;
			const normalTabId = ((await openTabHandler(
				{ sender: shellWebContents },
				{ viewId: fitViewId, url: `http://127.0.0.1:${address.port}/destination` },
			)) as { activeTabId: string }).activeTabId;
			assert.equal(
				activeWebContents().getZoomFactor(),
				1,
				"Normal user tab must render at 1.0 zoom",
			);
			assert.ok(
				Math.abs(fittedWc.getZoomFactor() - 500 / 1280) < 0.01,
				`Hidden fitted tab must keep isolated zoom (~${500 / 1280}) on switch-away to prevent flash, got ${fittedWc.getZoomFactor()}`,
			);
			// Switch back to the fitted tab: the first synchronous frame is already at the fitted zoom & ~1280px innerWidth.
			await selectTabHandler({ sender: shellWebContents }, { viewId: fitViewId, tabId: fitTabBeforeSwitch });
			assert.ok(
				Math.abs(fittedWc.getZoomFactor() - 500 / 1280) < 0.01,
				`Fitted tab must already be at desktop-fit zoom on switch-back, got ${fittedWc.getZoomFactor()}`,
			);
			const immediateInnerWidth = (await fittedWc.executeJavaScript("window.innerWidth")) as number;
			assert.ok(
				immediateInnerWidth >= 1270 && immediateInnerWidth <= 1290,
				`Expected immediate ~1280px innerWidth on first painted frame after tab switch, got ${immediateInnerWidth}`,
			);
			const switchFrame = await fittedWc.capturePage();
			assert.ok(switchFrame.getSize().width > 0 && switchFrame.getSize().height > 0, "Switched fitted tab must paint immediately");

			// Switch back to the normal user tab and verify a parked offscreen command/screenshot of the hidden agent tab
			// restores 1.0x zoom and parks at the stable 1440x900 bounds (not zoomed out by desktop-fit).
			await selectTabHandler({ sender: shellWebContents }, { viewId: fitViewId, tabId: normalTabId });
			const parkedShot = (await liveHost.execute(fitSession, "run", {
				code: `
					const vp = page.viewportSize();
					const png = await page.screenshot({ type: "png" });
					console.log(JSON.stringify({ vp, bytes: png.length }));
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(parkedShot.ok, true, `Parked offscreen check failed: ${JSON.stringify(parkedShot.error)}`);
			assert.equal(fittedWc.getZoomFactor(), 1, "Parked 1440x900 agent tab must run at 1.0x zoom");
			const parkedMetrics = JSON.parse(parkedShot.output) as {
				vp: { width: number; height: number };
				bytes: number;
			};
			assert.equal(parkedMetrics.vp.width, 1440, `Parked agent tab width must remain 1440, got ${JSON.stringify(parkedMetrics)}`);
			assert.equal(parkedMetrics.vp.height, 900, `Parked agent tab height must remain 900, got ${JSON.stringify(parkedMetrics)}`);
			assert.ok(parkedMetrics.bytes > 0, "Parked 1440x900 screenshot must return non-empty PNG bytes");
			// Switch back to fitted tab and close the temporary normal tab before continuing.
			await selectTabHandler({ sender: shellWebContents }, { viewId: fitViewId, tabId: fitTabBeforeSwitch });
			await closeTabHandler({ sender: shellWebContents }, { viewId: fitViewId, tabId: normalTabId });
			browserView = browserViews.get(fittedWc.id);
			assert.ok(
				Math.abs(fittedWc.getZoomFactor() - 500 / 1280) < 0.01,
				`Fitted tab must re-apply desktop-fit after parked run, got ${fittedWc.getZoomFactor()}`,
			);

			// A sibling tab on the exact same origin + partition must keep zoom 1.0 (no same-site zoom leak).
			const sameOriginSibling = new WebContentsView({
				webPreferences: { session: fittedWc.session, contextIsolation: true, sandbox: true },
			});
			try {
				await sameOriginSibling.webContents.loadURL(`http://127.0.0.1:${address.port}/destination`);
				assert.equal(
					sameOriginSibling.webContents.getZoomFactor(),
					1,
					"Same-origin sibling tab in the same partition must not inherit desktop-fit zoom",
				);
				// Navigating the fitted tab A -> B (127.0.0.1 -> localhost) then widening must not leave A stuck at ~0.39.
				const fitNavB = (await liveHost.execute(fitSession, "run", {
					code: `await page.goto(${JSON.stringify(`http://localhost:${address.port}/destination`)});`,
				})) as { ok: boolean; error?: unknown };
				assert.equal(fitNavB.ok, true, `Auto-fit nav A->B failed: ${JSON.stringify(fitNavB.error)}`);
				assert.equal(
					sameOriginSibling.webContents.getZoomFactor(),
					1,
					"Same-origin sibling tab must remain at 1.0 after fitted tab navigates A->B",
				);

				windowContentBounds = { x: 0, y: 0, width: 1024, height: 700 };
				window.setContentSize(1024, 700);
				setBounds(
					{ sender: shellWebContents },
					{
						viewId: fitViewId,
						revision: 2,
						rect: { x: 0, y: 0, width: 1024, height: 700 },
						visible: true,
					},
				);
				assert.equal(fittedWc.getZoomMode(), "default", "Restoring desktop-fit must restore default zoom mode");
				assert.equal(fittedWc.getZoomFactor(), 1);
				await fittedWc.loadURL(fitURL);
				assert.equal(
					fittedWc.getZoomFactor(),
					1,
					"Origin A must not remain stuck at desktop-fit zoom after restoring on origin B",
				);
			} finally {
				sameOriginSibling.webContents.close();
			}
			let widenedWidth = 0;
			const widenDeadline = Date.now() + 1_000;
			for (;;) {
				widenedWidth = (await activeWebContents().executeJavaScript(
					"window.innerWidth",
				)) as number;
				if (widenedWidth === 1024 || Date.now() >= widenDeadline) break;
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
			assert.equal(widenedWidth, 1024, `Expected native 1024px innerWidth after widening >= 960px, got ${widenedWidth}`);

			await nativeCommand(fitSession, "__destroy-session");
			process.stdout.write("browser panel REPL auto desktop-fit integration passed\n");

			// Regression B1: A popup opened via window.open('') and written to after the 2s REPL_RUN_POPUP_GRACE_MS
			// timer (at 2.5s) must stay open and expose 'Receipt 42' in tabs().
			const delayedPopupURL = `http://127.0.0.1:${address.port}/delayed-popup`;
			const delayedSession = "panel-repl-delayed-popup";
			const delayedRun = (await liveHost.execute(delayedSession, "run", {
				code: `
					await page.goto(${JSON.stringify(delayedPopupURL)});
					await page.getByRole("button", { name: "Open" }).click();
					await sleep(3000);
					const allTabs = await tabs();
					const receiptText = allTabs.length >= 2
						? await allTabs[1].evaluate(() => (document.body?.innerText || "").trim())
						: "";
					console.log(JSON.stringify({ count: allTabs.length, receiptText }));
				`,
			})) as { ok: boolean; output: string; error?: unknown };
			assert.equal(delayedRun.ok, true, `Delayed document.write popup run failed: ${JSON.stringify(delayedRun.error)}`);
			const delayedParsed = JSON.parse(delayedRun.output) as { count: number; receiptText: string };
			assert.equal(delayedParsed.count, 2, `Expected delayed popup to stay open after 3s, got ${delayedRun.output}`);
			assert.ok(
				delayedParsed.receiptText.includes("Receipt 42"),
				`Expected delayed popup to contain 'Receipt 42', got ${delayedRun.output}`,
			);
			await nativeCommand(delayedSession, "__destroy-session");
			process.stdout.write("browser panel REPL delayed document.write popup integration passed\n");

			// Regression B2: Clicking Open by hand in the Browser panel opens an about:blank popup that receives
			// document.write('<h1>Receipt 42</h1>') at 2.5s; the panel must draw the popup's WebContentsView visibly
			// (not leave it hidden behind AO's empty-page UI).
			const manualPopupSession = "panel-manual-docwrite-popup";
			const manualPopupViewId = (
				(await ensure({ sender: shellWebContents }, manualPopupSession)) as {
					viewId: string;
				}
			).viewId;
			windowContentBounds = { x: 0, y: 0, width: 800, height: 600 };
			window.setContentSize(800, 600);
			setBounds(
				{ sender: shellWebContents },
				{
					viewId: manualPopupViewId,
					revision: 1,
					rect: { x: 0, y: 0, width: 800, height: 600 },
					visible: true,
				},
			);
			const navigateHandler = ipcHandlers.get("browser:navigate");
			assert.ok(navigateHandler, "browser:navigate handler missing");
			await navigateHandler({ sender: shellWebContents }, { viewId: manualPopupViewId, url: delayedPopupURL });
			const openerWc = activeWebContents();
			const viewCountBeforePopup = browserViews.size;
			await openerWc.executeJavaScript("document.querySelector('button').click()", true);
			const popupDeadline = Date.now() + 3_000;
			while (browserViews.size <= viewCountBeforePopup && Date.now() < popupDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			assert.ok(browserViews.size > viewCountBeforePopup, "Manual click on Open did not create a popup view");
			const popupView = browserView!;
			assert.notEqual(popupView.webContents.id, openerWc.id, "Popup view must be distinct from opener");
			// Wait for the 2.5s delayed document.write('<h1>Receipt 42</h1>') to populate the about:blank popup.
			let popupBodyText = "";
			const writeDeadline = Date.now() + 4_500;
			while (Date.now() < writeDeadline) {
				if (!popupView.webContents.isDestroyed()) {
					popupBodyText = (await popupView.webContents.executeJavaScript(
						"(document.body?.innerText || '').trim()",
					)) as string;
					if (popupBodyText.includes("Receipt 42")) break;
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			assert.ok(
				popupBodyText.includes("Receipt 42"),
				`Expected manual popup document to contain 'Receipt 42', got ${JSON.stringify(popupBodyText)}`,
			);
			const popupBounds = popupView.getBounds();
			assert.equal(popupView.getVisible(), true, "Populated about:blank popup view must be visible in the panel");
			assert.ok(
				popupBounds.x >= 0 && popupBounds.width === 800 && popupBounds.height === 600,
				`Expected popup view drawn at panel bounds (800x600), got ${JSON.stringify(popupBounds)}`,
			);
			const popupFrame = await popupView.webContents.capturePage();
			assert.ok(
				popupFrame.getSize().width > 0 && popupFrame.getSize().height > 0,
				"Populated about:blank popup must paint a non-empty frame in the panel",
			);
			await nativeCommand(manualPopupSession, "__destroy-session");
			process.stdout.write("browser panel manual document.write popup visibility integration passed\n");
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
