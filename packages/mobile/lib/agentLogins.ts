import { useCallback, useMemo, useRef, useState } from "react";
import { agentAccountHarness, agentAccountsUnderWay, listAgentAccounts, recentAgentAccounts, type AgentAccount } from "./agentAccounts";
import { ApiError, apiRequest } from "./api";
import type { ServerConfig } from "./config";
import { createReadMemo } from "./reuseOnReturn";

const API = "/api/v1/agents/readiness";

type LoginIdentity = {
	email?: string;
	name?: string;
	organization?: string;
	plan?: string;
	usage?: string;
	provider?: string;
	method?: string;
};

type AgentReadiness = { id: string; authentication?: { state?: string; account?: LoginIdentity } };

/** The one login of an agent without a managed account signed in. Its account only draws the avatar: no route takes its id. */
export type AgentLogin = { account: AgentAccount; title: string; detail?: string };

const METHOD_TITLES: Readonly<Record<string, string>> = { account: "Signed in", api_key: "API key", token: "Token" };

/** Undefined for an agent that is signed out or does not say how it is signed in. */
export function agentLogin({ id, authentication }: AgentReadiness): AgentLogin | undefined {
	const identity = authentication?.account;
	if (!identity || (authentication.state !== "authorized" && authentication.state !== "configured")) return undefined;
	const { email, name, organization, plan, usage } = identity;
	const provider = identity.provider?.toLowerCase() === id.toLowerCase() ? undefined : identity.provider;
	const title = email || name || METHOD_TITLES[identity.method ?? ""] || provider;
	if (!title) return undefined;
	const details = [name, plan && plan.charAt(0).toUpperCase() + plan.slice(1), organization, provider, usage];
	return {
		account: { id: `login:${id}`, provider: id, harness: id, email, name, signedIn: true, default: true },
		title,
		detail: [...new Set(details)].filter((part) => part && part !== title).join(" · ") || undefined,
	};
}

type Logins = ReadonlyMap<string, AgentLogin>;

const NO_LOGINS: Logins = new Map();
const loginReads = createReadMemo<Logins>();
const loginsUnderWay = new Map<string, Promise<Logins>>();

async function readLogins(cfg: ServerConfig): Promise<Logins> {
	const res = await apiRequest(cfg, API);
	const agents = ((await res.json())?.agents ?? []) as AgentReadiness[];
	return new Map(agents.flatMap((agent) => {
		const login = agentLogin(agent);
		return login ? [[agent.id, login] as const] : [];
	}));
}

const orOnOlderMachine = <T,>(empty: T) => (error: unknown): T => {
	if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return empty;
	throw error;
};

export type AgentLogins = {
	accountsOf: (agent: string) => readonly AgentAccount[];
	/** Undefined until the machine has said the agent has no managed account signed in. */
	loginOf: (agent: string) => AgentLogin | undefined;
	/** Reads what is not known or out of date; `again` reads it all. */
	read: (again?: boolean) => void;
};

/** Who every agent on the machine is signed in as. Nothing is read before `read` is called. */
export function useAgentLogins(cfg: ServerConfig | null | undefined): AgentLogins {
	const key = cfg ? JSON.stringify(cfg) : "";
	const [seen, setSeen] = useState<{ key: string; accounts?: readonly AgentAccount[]; logins?: Logins }>({ key });
	const latest = useRef({ cfg, key });
	latest.current = { cfg, key };
	const read = useCallback((again = false) => {
		const { cfg } = latest.current;
		if (!cfg) return;
		const land = (part: { accounts?: readonly AgentAccount[]; logins?: Logins }) => {
			if (latest.current.key !== key) return;
			setSeen((last) => {
				if (last.key !== key) return { key, ...part };
				const next = { ...last, ...part };
				return next.accounts === last.accounts && next.logins === last.logins ? last : next;
			});
		};
		const accounts = recentAgentAccounts(cfg);
		const logins = loginReads.recall(key)?.value;
		if (accounts || logins) land({ ...(accounts && { accounts }), ...(logins && { logins }) });
		const readAccounts = async (known: boolean): Promise<void> => {
			const accounts = await (agentAccountsUnderWay(cfg, known) ?? listAgentAccounts(cfg, known)).catch(orOnOlderMachine<AgentAccount[]>([]));
			land({ accounts });
			if (known && accounts.some((account) => account.refreshing)) await readAccounts(false);
		};
		const outdated = again || accounts?.some((account) => account.refreshing);
		if (outdated || !accounts) readAccounts(!outdated).catch(() => undefined);
		if (again || !logins) {
			const reading = loginsUnderWay.get(key) ?? readLogins(cfg).catch(orOnOlderMachine(NO_LOGINS)).finally(() => loginsUnderWay.delete(key));
			loginsUnderWay.set(key, reading);
			reading.then((logins) => {
				loginReads.mark(key, logins);
				land({ logins });
			}).catch(() => undefined);
		}
	}, [key]);
	const mine = seen.key === key ? seen : undefined;
	const accounts = mine?.accounts;
	const logins = mine?.logins;
	return useMemo(() => {
		const accountsOf = (agent: string) => accounts?.filter((account) => agentAccountHarness(account) === agent) ?? [];
		return {
			accountsOf,
			loginOf: (agent) => accounts && !accountsOf(agent).some((account) => account.signedIn) ? logins?.get(agent) : undefined,
			read,
		};
	}, [accounts, logins, read]);
}
