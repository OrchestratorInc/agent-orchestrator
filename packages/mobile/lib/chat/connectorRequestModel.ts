import type { ConnectorProposal, ConnectorSummary } from "./api";
import type { ConversationItem, McpServer } from "./types";

export const CONNECTOR_REQUEST_POLL_MS = 2500;

export function connectorAskIn(items: readonly ConversationItem[]): { asked: boolean; waiting: boolean } {
	let asked = false;
	let waiting = false;
	for (const item of items) {
		if (item.kind !== "activity") continue;
		if (item.detail?.toolName !== "connector_propose" && !item.summary.includes("connector_propose")) continue;
		asked = true;
		waiting ||= item.status === "running" || item.status === "pending";
	}
	return { asked, waiting };
}

export function connectorRequestPollMs(ask: { asked: boolean; waiting: boolean }, open: number): number | undefined {
	if (!ask.asked) return undefined;
	return ask.waiting || open > 0 ? CONNECTOR_REQUEST_POLL_MS : undefined;
}

export type ConnectorElsewhere = "command" | "local";

export type ConnectorRequestView = {
	id: string;
	question: string;
	reason?: string;
	key: string;
	target: string;
	command: boolean;
	signIn?: "OAuth sign-in" | "Header sign-in";
	needed: string[];
	elsewhere?: ConnectorElsewhere;
	projectId?: string;
	approveLabel: string;
};

// Mirrors the daemon's LoopbackURL, which refuses these approvals over LAN.
export function loopbackUrl(raw: string | undefined): boolean {
	if (!raw) return false;
	let host: string;
	try {
		host = new URL(raw.trim()).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return false;
	}
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "0.0.0.0") return true;
	return host === "::1" || host === "::" || /^(0{1,4}:){7}0{0,3}1$/.test(host) || /^::ffff:127\./.test(host);
}

export function connectorRequestView(proposal: ConnectorProposal): ConnectorRequestView {
	const command = proposal.transport === "stdio";
	const target = command
		? [proposal.command, ...proposal.args].filter(Boolean).join(" ")
		: (proposal.url ?? "").replace(/^https?:\/\//, "");
	const elsewhere: ConnectorElsewhere | undefined = command ? "command" : loopbackUrl(proposal.url) ? "local" : undefined;
	const signIn = command ? undefined : proposal.auth === "oauth" ? "OAuth sign-in" : proposal.auth === "header" ? "Header sign-in" : undefined;
	return {
		id: proposal.id,
		question: `Add the ${proposal.key} connector?`,
		reason: proposal.reason?.trim() || undefined,
		key: proposal.key,
		target,
		command,
		signIn,
		needed: elsewhere ? [] : [...proposal.envKeys, ...proposal.headerKeys],
		elsewhere,
		projectId: proposal.projectId || undefined,
		approveLabel: !command && proposal.auth === "oauth" ? "Add and sign in" : "Add connector",
	};
}

export function connectorValuesReady(view: ConnectorRequestView, values: Readonly<Record<string, string>>): boolean {
	return view.needed.every((name) => Boolean(values[name]));
}

export function connectorNeedsSignIn(connector: Pick<ConnectorSummary, "auth" | "signedIn" | "status" | "transport">): boolean {
	return connector.transport === "http" && connector.auth === "oauth" && (connector.status === "needs_signin" || (!connector.signedIn && connector.status === "unchecked"));
}

export function connectorLoaded(servers: readonly McpServer[] | undefined, key: string): boolean {
	return Boolean(servers?.some((server) => server.name === key && server.status === "ready"));
}

export function connectorReadyMessage(key: string): string {
	return `The ${key} connector is ready. Continue.`;
}
