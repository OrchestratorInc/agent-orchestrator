import { nativeImage, type NativeImage } from "electron";
import type { AgentBrowserTargetProvider } from "../agent-browser-cdp-bridge";
import { ensureDebugger } from "./network-capture";
import type {
	CookieAccessDecision,
	CookieAccessRequest,
	DecodedImage,
	ScriptEngine,
	ScriptResult,
	ScriptSession,
	ScriptTabs,
	SecretGuard,
} from "./script-engine-contract";
import type { BrowserEntry, BrowserSessionEntry, BrowserViewHostOptions } from "./types";
import { agentEntry, browserError, isBlankBrowserEntry, isTabOnScreen } from "./utils";
import { emulateAgentFocus, vaultCdp, vaultDocumentKey } from "./webcontents-wiring";

const MAX_TIMEOUT_MS = 120_000;
const FOCUS_LIMIT_MS = 1_000;
const MAX_TOTAL_IMAGE_BYTES = 660 * 1024;

export type BrowserScriptsHost = {
	engine(): ScriptEngine;
	signal(): AbortSignal;
	cookieAccess(request: CookieAccessRequest): Promise<CookieAccessDecision>;
	forgetSession(sessionId: string): void;
};

type ScriptSessionsDeps = {
	options: BrowserViewHostOptions;
	keepAgentTabPainted: (session: BrowserSessionEntry, entry: BrowserEntry) => Promise<void>;
	agentBrowserTargets: (session: BrowserSessionEntry) => AgentBrowserTargetProvider;
};

export type ScriptSessions = {
	run(session: BrowserSessionEntry, args: Record<string, unknown>, signal?: AbortSignal): Promise<ScriptResult>;
	popupOpened(session: BrowserSessionEntry, opener: BrowserEntry, popup: BrowserEntry): void;
	tabClosed(session: BrowserSessionEntry, tabId: string): void;
	dispose(session: BrowserSessionEntry): Promise<void>;
};

type Managed = { script: ScriptSession; ownedTabs: Set<string>; running: number };

const decodedImage = (image: NativeImage): DecodedImage => ({
	...image.getSize(),
	resize: (width, height) => decodedImage(image.resize({ width, height, quality: "good" })),
	toPng: () => image.toPNG(),
	toJpeg: (quality) => image.toJPEG(quality),
});

function decodeImage(bytes: Uint8Array): DecodedImage | null {
	const image = nativeImage.createFromBuffer(Buffer.from(bytes));
	return image.isEmpty() ? null : decodedImage(image);
}

/** A page stopped by an alert or confirm answers nothing until the script closes it. */
const unlessPaused = (work: Promise<unknown>): Promise<unknown> =>
	Promise.race([work.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, FOCUS_LIMIT_MS))]);

function vaultSecretGuard(
	filler: NonNullable<BrowserViewHostOptions["credentialFiller"]>,
	session: BrowserSessionEntry,
): SecretGuard {
	const probe = (sessionId: string, targetId: string, selector: string) => {
		const entry = session.tabs.get(targetId);
		return entry && filler.selectorProbeBlocked(sessionId, vaultDocumentKey(entry), { selector });
	};
	return {
		hasFilledSecret: ({ sessionId, targetId }) => Boolean(probe(sessionId, targetId, "[value]")),
		selectorProbeBlocked: ({ sessionId, targetId }, selector) => probe(sessionId, targetId, selector),
		screenshotBlocked: ({ sessionId, targetId }) => {
			const entry = session.tabs.get(targetId);
			return entry && filler.screenshotBlocked(sessionId, vaultDocumentKey(entry), vaultCdp(entry));
		},
		keyPressBlocked: ({ sessionId, targetId }) => {
			const entry = session.tabs.get(targetId);
			return entry && filler.keyPressBlocked(sessionId, vaultDocumentKey(entry), vaultCdp(entry));
		},
		scrub: ({ sessionId, targetId }, value) => {
			const entry = session.tabs.get(targetId);
			return entry
				? filler.scrubLive(sessionId, vaultDocumentKey(entry), vaultCdp(entry), value)
				: filler.scrub(sessionId, value);
		},
	};
}

/** Runs agents' scripts on a session's Browser tabs. */
export function createScriptSessions(deps: ScriptSessionsDeps): ScriptSessions {
	const { options, keepAgentTabPainted, agentBrowserTargets } = deps;
	const sessions = new WeakMap<BrowserSessionEntry, Managed>();

	const makeUsable = async (session: BrowserSessionEntry, tabId: string): Promise<void> => {
		const entry = session.tabs.get(tabId);
		if (!entry || entry.agentTab !== undefined)
			throw browserError("TAB_NOT_FOUND", `Browser tab ${tabId} does not exist`);
		await entry.ready;
		// Keeping a tab drawn out of sight needs the debugger attached first.
		await unlessPaused(ensureDebugger(entry));
		await keepAgentTabPainted(session, entry);
		if (!isTabOnScreen(session, entry)) await unlessPaused(emulateAgentFocus(entry));
	};

	const turnTo = async (session: BrowserSessionEntry, tabId: string): Promise<void> => {
		await makeUsable(session, tabId);
		session.agentTargetTabId = tabId;
	};

	const open = (session: BrowserSessionEntry): Managed => {
		const scripts = options.browserScripts;
		if (!scripts) throw browserError("BROWSER_SCRIPTS_UNAVAILABLE", "Browser scripts are unavailable");
		const engine = scripts.engine();
		const existing = sessions.get(session);
		if (existing) return existing;
		const ownedTabs = new Set<string>();
		const targets = agentBrowserTargets(session);
		const tabs: ScriptTabs = {
			listTargets: () => (sessions.has(session) ? targets.listTargets() : []),
			listOpenTabs: () =>
				targets.listTargets().map(({ id, url, title }) => ({
					targetId: id,
					url,
					title,
					active: id === session.activeTabId,
					attached: true,
					ownership: ownedTabs.has(id) ? "owned" : "borrowed",
				})),
			createTarget: async (url) => {
				const front = session.tabs.get(session.activeTabId);
				session.agentOpeningTab = !front || isBlankBrowserEntry(front) ? "show" : "background";
				try {
					const created = await targets.createTarget(url);
					ownedTabs.add(created.id);
					await turnTo(session, created.id);
					return created;
				} finally {
					session.agentOpeningTab = undefined;
				}
			},
			activateTarget: (targetId) => turnTo(session, targetId),
			closeTarget: async (targetId) => {
				if (!ownedTabs.has(targetId)) return "outside-agent-tabs";
				await targets.closeTarget(targetId);
				return "closed";
			},
			getTabOwnership: (targetId) =>
				session.tabs.has(targetId) ? (ownedTabs.has(targetId) ? "owned" : "borrowed") : undefined,
		};
		const managed: Managed = {
			ownedTabs,
			running: 0,
			script: engine.openSession({
				sessionId: session.sessionId,
				tabs,
				...(options.credentialFiller ? { secretGuard: vaultSecretGuard(options.credentialFiller, session) } : {}),
				cookieAccess: (request) => scripts.cookieAccess(request),
				imageCodec: { decode: decodeImage },
				onAfterNavigate: async (targetId) => {
					if (session.tabs.has(targetId)) await makeUsable(session, targetId);
				},
				maxTimeoutMs: MAX_TIMEOUT_MS,
				maxTotalImageBytes: MAX_TOTAL_IMAGE_BYTES,
			}),
		};
		sessions.set(session, managed);
		return managed;
	};

	return {
		async run(session, args, signal) {
			const managed = open(session);
			const tabId = agentEntry(session).tabId;
			await turnTo(session, tabId);
			const on = options.browserScripts?.signal();
			managed.running += 1;
			try {
				const result = await managed.script.run(typeof args.code === "string" ? args.code : "", {
					tabId,
					signal: AbortSignal.any([signal, on].filter((one) => one !== undefined)),
					...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
					...(typeof args._artifactDir === "string" ? { artifactDir: args._artifactDir } : {}),
				});
				on?.throwIfAborted();
				if (result.tabId && session.tabs.has(result.tabId)) session.agentTargetTabId = result.tabId;
				return result;
			} finally {
				managed.running -= 1;
			}
		},
		popupOpened(session, opener, popup) {
			const managed = sessions.get(session);
			if (!managed) return;
			if (managed.running && managed.ownedTabs.has(opener.tabId)) managed.ownedTabs.add(popup.tabId);
			managed.script.pageEvent(opener.tabId, "popup", {
				targetId: popup.tabId,
				url: popup.view.webContents.getURL() || popup.state.url,
				title: popup.view.webContents.getTitle() || popup.state.title,
			});
		},
		tabClosed(session, tabId) {
			const managed = sessions.get(session);
			managed?.ownedTabs.delete(tabId);
			managed?.script.pageEvent(tabId, "close");
		},
		async dispose(session) {
			options.browserScripts?.forgetSession(session.sessionId);
			const managed = sessions.get(session);
			sessions.delete(session);
			await managed?.script.dispose();
		},
	};
}
