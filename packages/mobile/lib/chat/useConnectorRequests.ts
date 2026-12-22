import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { resumeSessionAgent } from "../api";
import type { ServerConfig } from "../config";
import {
	approveConnectorProposal,
	declineConnectorProposal,
	exitSessionAgent,
	finishConnectorSignIn,
	getConnector,
	listConnectorProposals,
	startConnectorSignIn,
	type ConnectorProposal,
	type ConnectorSummary,
} from "./api";
import type { ConnectorCardActions, ConnectorCardModel } from "./ConnectorRequestCard";
import {
	CONNECTOR_REQUEST_POLL_MS,
	connectorAskIn,
	connectorLoaded,
	connectorNeedsSignIn,
	connectorReadyMessage,
	connectorRequestPollMs,
	connectorRequestView,
} from "./connectorRequestModel";
import type { ConversationSnapshot } from "./types";

const SIGN_IN_POLL_MS = 2000;

type Step =
	| { kind: "signIn"; connector: ConnectorSummary }
	| { kind: "ready"; key: string; name: string }
	| { kind: "continue"; key: string; name: string; id: string };

const steps = new Map<string, Step>();
const restarting = new Set<string>();
const listeners = new Set<() => void>();
function setStep(scope: string, step: Step | undefined) {
	if (step) steps.set(scope, step);
	else steps.delete(scope);
	listeners.forEach((listener) => listener());
}
function setRestarting(scope: string, on: boolean) {
	if (on) restarting.add(scope);
	else restarting.delete(scope);
	listeners.forEach((listener) => listener());
}
function modelKey(model: ConnectorCardModel) {
	return model.kind === "request" ? `request:${model.view.id}` : `${model.kind}:${model.name}`;
}
function signedInFor(scope: string, connectorId: string, connector: ConnectorSummary) {
	const current = steps.get(scope);
	if (connector.signedIn && current?.kind === "signIn" && current.connector.id === connectorId) setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
}
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function resetConnectorStepsForTest() {
	steps.clear();
	restarting.clear();
}

export type ConnectorRequests = {
	model: ConnectorCardModel | null;
	actions: ConnectorCardActions;
	dismissed: boolean;
	dismiss(): void;
	restore(): void;
};

export function useConnectorRequests({
	config,
	hostId,
	sessionId,
	snapshot,
	active,
	agentBusy,
	send,
	deliveredId,
	messageId,
}: {
	config: ServerConfig | null | undefined;
	hostId: string | undefined;
	sessionId: string;
	snapshot: ConversationSnapshot | undefined;
	active: boolean;
	agentBusy: boolean;
	send(text: string, id: string): Promise<unknown>;
	deliveredId: string | undefined;
	messageId(): string;
}): ConnectorRequests {
	const scope = `${hostId ?? ""}|${sessionId}`;
	const step = useSyncExternalStore(subscribe, () => steps.get(scope));
	const restartRunning = useSyncExternalStore(subscribe, () => restarting.has(scope));
	const [read, setRead] = useState<{ scope: string; list: ConnectorProposal[] }>({ scope, list: [] });
	const proposals = read.scope === scope ? read.list : [];
	const [dismissed, setDismissed] = useState<{ scope: string; keys: string[] }>();
	const [tick, setTick] = useState(0);
	const configRef = useRef(config);
	configRef.current = config;
	const sendRef = useRef(send);
	sendRef.current = send;
	const messageIdRef = useRef(messageId);
	messageIdRef.current = messageId;
	const configKey = config ? JSON.stringify(config) : "";
	const items = snapshot?.items;
	const { asked, waiting } = useMemo(() => connectorAskIn(items ?? []), [items]);

	useEffect(() => {
		const cfg = configRef.current;
		if (!active || !asked || !cfg) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const controller = new AbortController();
		const poll = async () => {
			let next: number | undefined;
			try {
				const list = await listConnectorProposals(cfg, sessionId, { signal: controller.signal });
				if (stopped) return;
				setRead((old) => (old.scope === scope && JSON.stringify(old.list) === JSON.stringify(list) ? old : { scope, list }));
				next = connectorRequestPollMs({ asked, waiting }, list.length);
			} catch {
				if (stopped) return;
				next = CONNECTOR_REQUEST_POLL_MS;
			}
			if (next) timer = setTimeout(() => void poll(), next);
		};
		void poll();
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			controller.abort();
		};
	}, [active, asked, waiting, configKey, scope, sessionId, tick]);

	const signingIn = step?.kind === "signIn" ? step.connector.id : undefined;
	useEffect(() => {
		const cfg = configRef.current;
		if (!active || !signingIn || !cfg) return;
		let stopped = false;
		const timer = setInterval(() => {
			void getConnector(cfg, signingIn).then((connector) => {
				if (!stopped) signedInFor(scope, signingIn, connector);
			}).catch(() => {});
		}, SIGN_IN_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, [active, configKey, scope, signingIn]);

	const proposal = proposals[0];
	const view = useMemo(() => (proposal ? connectorRequestView(proposal) : undefined), [proposal]);
	const loaded = step?.kind === "ready" && connectorLoaded(snapshot?.mcpServers, step.key);

	useEffect(() => {
		if (loaded) setStep(scope, undefined);
	}, [loaded, scope]);

	useEffect(() => {
		if (step?.kind === "continue" && step.id === deliveredId) setStep(scope, undefined);
	}, [deliveredId, scope, step]);

	const need = useCallback(() => {
		const cfg = configRef.current;
		if (!cfg) throw new Error("This phone is not connected to the machine.");
		return cfg;
	}, []);

	const openSignIn = useCallback(async (connector: ConnectorSummary) => {
		const started = await startConnectorSignIn(need(), connector.id);
		if (!started.authorizationUrl || started.connector.signedIn) {
			setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
			return;
		}
		await WebBrowser.openBrowserAsync(started.authorizationUrl);
		const after = await getConnector(need(), connector.id).catch(() => undefined);
		if (after) signedInFor(scope, connector.id, after);
	}, [need, scope]);

	const actions = useMemo<ConnectorCardActions>(() => ({
		approve: async (values, projectId) => {
			if (!proposal) return;
			const connector = await approveConnectorProposal(need(), proposal.id, { projectId, values });
			setRead((old) => ({ ...old, list: old.list.filter((one) => one.id !== proposal.id) }));
			setTick((n) => n + 1);
			if (connectorNeedsSignIn(connector)) {
				setStep(scope, { kind: "signIn", connector });
				await openSignIn(connector);
			} else {
				setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
			}
		},
		decline: async () => {
			if (!proposal) return;
			await declineConnectorProposal(need(), proposal.id);
			setRead((old) => ({ ...old, list: old.list.filter((one) => one.id !== proposal.id) }));
			setTick((n) => n + 1);
		},
		openSignIn: async () => {
			const current = steps.get(scope);
			if (current?.kind === "signIn") await openSignIn(current.connector);
		},
		finishSignIn: async (address) => {
			const current = steps.get(scope);
			if (current?.kind !== "signIn") return;
			const connector = await finishConnectorSignIn(need(), current.connector.id, address);
			signedInFor(scope, current.connector.id, connector);
		},
		restart: async () => {
			const current = steps.get(scope);
			if (current?.kind !== "ready" && current?.kind !== "continue") return;
			if (restarting.has(scope)) return;
			setRestarting(scope, true);
			try {
				const sendHere = sendRef.current;
				let owned: Extract<Step, { kind: "continue" }>;
				if (current.kind === "continue") owned = current;
				else {
					const cfg = need();
					await exitSessionAgent(cfg, sessionId);
					await resumeSessionAgent(cfg, sessionId);
					owned = { kind: "continue", key: current.key, name: current.name, id: messageIdRef.current() };
					setStep(scope, owned);
				}
				await sendHere(connectorReadyMessage(owned.key), owned.id);
				if (steps.get(scope) === owned) setStep(scope, undefined);
			} finally {
				setRestarting(scope, false);
			}
		},
	}), [need, openSignIn, proposal, scope, sessionId]);

	const candidates = useMemo(() => {
		const list: ConnectorCardModel[] = [];
		if (step?.kind === "signIn") list.push({ kind: "signIn", name: step.connector.name });
		if (view) list.push({ kind: "request", view });
		if (step?.kind === "ready" && !loaded) list.push({ kind: "ready", name: step.name, agentBusy, restarting: restartRunning });
		if (step?.kind === "continue") list.push({ kind: "ready", name: step.name, agentBusy, restarted: true, restarting: restartRunning });
		return list;
	}, [agentBusy, loaded, restartRunning, step, view]);
	const hidden = dismissed?.scope === scope ? dismissed.keys : [];
	const open = candidates.find((one) => !hidden.includes(modelKey(one)));
	const model = open ?? candidates[0] ?? null;
	const shownKey = open ? modelKey(open) : undefined;
	return {
		model,
		actions,
		dismissed: !open && candidates.length > 0,
		dismiss: useCallback(() => {
			if (shownKey) setDismissed((old) => ({ scope, keys: [...(old?.scope === scope ? old.keys : []), shownKey] }));
		}, [scope, shownKey]),
		restore: useCallback(() => setDismissed(undefined), []),
	};
}
