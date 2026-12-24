import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BrowserScriptsState, UiSettings } from "../shared/ui-locale";
import type {
	CookieAccessDecision,
	CookieAccessRequest,
	ScriptEngine,
	ScriptEngineModule,
} from "./browser-host/script-engine-contract";
import { browserError } from "./browser-host/utils";

type ScriptSettings = Pick<UiSettings, "browserScripts" | "browserCookieValues">;

export type BrowserScriptsOptions = {
	engineDir: string;
	/** Whether scripts are on when the person never chose. */
	onByDefault: boolean;
	daemonBaseUrl: () => string | null;
	/** The guide agents get for `browser_run`, or "" when they cannot run scripts. */
	onGuideChange: (guide: string) => void;
	fetch?: typeof fetch;
	log?: (message: string) => void;
};

export type BrowserScripts = {
	apply(settings: ScriptSettings): Promise<void>;
	state(): Promise<BrowserScriptsState>;
	guide(): string;
	engine(): ScriptEngine;
	/** Aborts when the person turns scripts off. */
	signal(): AbortSignal;
	cookieAccess(request: CookieAccessRequest): Promise<CookieAccessDecision>;
	forgetSession(sessionId: string): void;
};

const ALLOW = "Allow for this chat";
const DENY = "Don't allow";
const SAID_NO: CookieAccessDecision = { allowed: false, reason: "the user said no" };
const TURNED_OFF: CookieAccessDecision = { allowed: false, reason: "the user turned this off in Settings > Browser" };

/** Loads the script engine Orchestrator ships beside itself, and holds what the person lets scripts do. */
export function createBrowserScripts(options: BrowserScriptsOptions): BrowserScripts {
	const log = options.log ?? ((message: string) => console.warn(message));
	const fetchImpl = options.fetch ?? fetch;
	const entry = path.join(options.engineDir, "dist", "host", "index.js");
	const answers = new Map<string, Map<string, Promise<CookieAccessDecision>>>();
	let available = existsSync(entry);
	let applying: Promise<void> | undefined;
	let on = new AbortController();
	let enabled = false;
	let cookieValues: ScriptSettings["browserCookieValues"] = "ask";
	let loading: Promise<ScriptEngine | undefined> | undefined;
	let engine: ScriptEngine | undefined;
	let published = "";

	const load = () =>
		(loading ??= import(/* @vite-ignore */ pathToFileURL(entry).href)
			.then((module: ScriptEngineModule) => (engine = module.createScriptEngine({ log })))
			.catch((error: unknown) => {
				available = enabled = false;
				log(`AO: browser script engine did not load: ${error instanceof Error ? error.message : String(error)}`);
				return undefined;
			}));

	const guide = () => (enabled && engine ? engine.guide : "");
	const publish = () => {
		if (guide() === published) return;
		published = guide();
		options.onGuideChange(published);
	};

	const ask = async ({ sessionId, site, kind, signal }: CookieAccessRequest): Promise<CookieAccessDecision> => {
		const what = kind === "login" ? "save your signed-in state on" : "read the cookie values of";
		const daemon = options.daemonBaseUrl();
		if (!daemon) return { allowed: false, reason: "the user could not be asked" };
		const response = await fetchImpl(
			`${daemon}/api/v1/sessions/${encodeURIComponent(sessionId)}/conversation/questions`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					questions: [{
						header: "Cookies",
						question: `Let this agent ${what} ${site}? Whoever holds them can act as you there.`,
						options: [{ label: ALLOW }, { label: DENY }],
					}],
				}),
				redirect: "error",
				signal,
			},
		);
		if (!response.ok) return { allowed: false, reason: "this session has no chat to ask the user in" };
		const answer = (await response.json()) as { status?: string; answers?: Array<{ answers?: string[] }> };
		if (answer.status === "pending") {
			return { allowed: false, reason: "the user has not answered yet; end your turn, and run the script again once they do" };
		}
		return answer.answers?.[0]?.answers?.[0] === ALLOW ? { allowed: true } : SAID_NO;
	};

	return {
		apply(settings) {
			enabled = available && (settings.browserScripts ?? options.onByDefault);
			cookieValues = settings.browserCookieValues;
			if (!enabled || cookieValues === "never") answers.clear();
			if (!enabled) on.abort(new Error("The user turned browser scripts off"));
			else if (on.signal.aborted) on = new AbortController();
			applying = (enabled ? load() : Promise.resolve()).then(publish);
			return applying;
		},
		async state() {
			await applying;
			return { available, enabled, cookieValues };
		},
		signal: () => on.signal,
		guide,
		engine() {
			if (!enabled || !engine) {
				throw browserError(
					"BROWSER_SCRIPTS_UNAVAILABLE",
					"Browser scripts are off in Settings > Browser, or not part of this build. Use the browser tool.",
				);
			}
			return engine;
		},
		async cookieAccess(request) {
			if (cookieValues === "never") return TURNED_OFF;
			const key = `${request.kind} ${request.site}`;
			const known = answers.get(request.sessionId) ?? new Map<string, Promise<CookieAccessDecision>>();
			answers.set(request.sessionId, known);
			const answer = known.get(key) ?? ask(request);
			known.set(key, answer);
			try {
				const decision = await answer;
				if (!decision.allowed && decision !== SAID_NO) known.delete(key);
				return answers.get(request.sessionId) === known ? decision : TURNED_OFF;
			} catch (error) {
				known.delete(key);
				request.signal.throwIfAborted();
				log(`AO: could not ask about cookies: ${error instanceof Error ? error.message : String(error)}`);
				return { allowed: false, reason: "the user could not be asked" };
			}
		},
		forgetSession: (sessionId) => void answers.delete(sessionId),
	};
}
