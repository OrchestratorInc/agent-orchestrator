// @vitest-environment node
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ScriptSessionOptions } from "./browser-host/script-engine-contract";
import { createScriptSessions } from "./browser-host/script-sessions";
import type { BrowserEntry, BrowserSessionEntry, BrowserViewHostOptions } from "./browser-host/types";
import { createBrowserScripts } from "./browser-scripts";

vi.mock("electron", () => ({ nativeImage: {} }));
vi.mock("./browser-host/network-capture", () => ({ ensureDebugger: async () => undefined }));
vi.mock("./browser-host/webcontents-wiring", () => ({ emulateAgentFocus: async () => undefined }));

const question = (site: string) => ({ sessionId: "s1", targetId: "t1", site, kind: "values" as const, signal: new AbortController().signal });

async function scriptsAnswering(...replies: Array<object | undefined>) {
	const engineDir = mkdtempSync(path.join(tmpdir(), "ao-engine-"));
	mkdirSync(path.join(engineDir, "dist", "host"), { recursive: true });
	writeFileSync(path.join(engineDir, "package.json"), '{"type":"module"}');
	writeFileSync(path.join(engineDir, "dist", "host", "index.js"), 'export const createScriptEngine = () => ({ guide: "guide" });');
	const fetch = vi.fn(async () => {
		const reply = replies.shift();
		return reply ? Response.json(reply) : Response.json({}, { status: 409 });
	});
	const guides: string[] = [];
	const scripts = createBrowserScripts({
		engineDir,
		onByDefault: true,
		daemonBaseUrl: () => "http://daemon",
		onGuideChange: (guide) => guides.push(guide),
		fetch,
		log: () => undefined,
	});
	await scripts.apply({ browserScripts: null, browserCookieValues: "ask" });
	return { scripts, fetch, guides };
}

describe("cookie access", () => {
	it("keeps a yes or no for the session, and never takes a missing answer for a yes", async () => {
		const yes = { status: "answered", answers: [{ answers: ["Allow for this chat"] }] };
		const no = { status: "answered", answers: [{ answers: ["Don't allow"] }] };
		const { scripts, fetch } = await scriptsAnswering(yes, { status: "pending" }, undefined, no, no);

		expect(await scripts.cookieAccess(question("a.com"))).toEqual({ allowed: true });
		expect(await scripts.cookieAccess(question("a.com"))).toEqual({ allowed: true });
		expect(fetch).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 4; i++) expect(await scripts.cookieAccess(question("b.com"))).toMatchObject({ allowed: false });
		expect(fetch).toHaveBeenCalledTimes(4);
		scripts.forgetSession("s1");
		expect(await scripts.cookieAccess(question("a.com"))).toMatchObject({ allowed: false });
	});

	it("refuses without asking once turned off, even for a site already allowed", async () => {
		const { scripts, fetch, guides } = await scriptsAnswering({ status: "answered", answers: [{ answers: ["Allow for this chat"] }] });
		await scripts.cookieAccess(question("a.com"));
		await scripts.apply({ browserScripts: false, browserCookieValues: "never" });

		expect(await scripts.cookieAccess(question("a.com"))).toMatchObject({ allowed: false });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(guides).toEqual(["guide", ""]);
		expect(() => scripts.engine()).toThrow(/off/);
	});

	it("asks once for reads at the same time, and drops a yes that comes after it was turned off", async () => {
		const yes = { status: "answered", answers: [{ answers: ["Allow for this chat"] }] };
		const { scripts, fetch } = await scriptsAnswering(yes, yes);
		const both = Promise.all([scripts.cookieAccess(question("a.com")), scripts.cookieAccess(question("a.com"))]);
		expect(await both).toEqual([{ allowed: true }, { allowed: true }]);
		expect(fetch).toHaveBeenCalledTimes(1);

		const late = scripts.cookieAccess(question("b.com"));
		await scripts.apply({ browserScripts: null, browserCookieValues: "never" });
		expect(await late).toMatchObject({ allowed: false });
		await scripts.apply({ browserScripts: null, browserCookieValues: "ask" });
		expect(await scripts.cookieAccess(question("a.com"))).toMatchObject({ allowed: false });
		expect(fetch).toHaveBeenCalledTimes(3);
	});
});

it("lets a script close only the tabs scripts opened", async () => {
	const tab = (tabId: string) =>
		({ tabId, ready: Promise.resolve(), state: { url: "https://a.com/", title: "" }, view: { webContents: { getURL: () => "", getTitle: () => "" } } }) as unknown as BrowserEntry;
	const tabs = new Map([["mine", tab("mine")]]);
	const session = { sessionId: "s1", activeTabId: "mine", agentTargetTabId: "mine", tabs } as unknown as BrowserSessionEntry;
	const closed: string[] = [];
	let opened: ScriptSessionOptions | undefined;
	let script = async () => {};
	const sessions = createScriptSessions({
		options: {
			browserScripts: {
				signal: () => new AbortController().signal,
				engine: () => ({
					openSession: (options: ScriptSessionOptions) => {
						opened = options;
						return { run: () => script().then(() => ({ ok: true })), pageEvent: () => undefined, dispose: async () => undefined };
					},
				}),
			},
		} as unknown as BrowserViewHostOptions,
		keepAgentTabPainted: async () => undefined,
		agentBrowserTargets: () => ({
			listTargets: () => [],
			createTarget: async (url: string) => {
				tabs.set("agent", tab("agent"));
				return { id: "agent", url, title: "" };
			},
			closeTarget: async (id: string) => void closed.push(id),
		}) as never,
	});
	const popup = (opener: string, id: string) => {
		tabs.set(id, tab(id));
		sessions.popupOpened(session, tabs.get(opener)!, tabs.get(id)!);
	};
	script = async () => {
		await opened?.tabs.createTarget("https://b.com/");
		popup("agent", "popup");
		popup("mine", "theirs");
	};
	await sessions.run(session, { code: "1" });
	popup("agent", "clicked");

	const close = (id: string) => opened?.tabs.closeTarget(id);
	expect([await close("mine"), await close("theirs"), await close("clicked"), await close("agent"), await close("popup")]).toEqual([
		"outside-agent-tabs",
		"outside-agent-tabs",
		"outside-agent-tabs",
		"closed",
		"closed",
	]);
	expect(closed).toEqual(["agent", "popup"]);
});
