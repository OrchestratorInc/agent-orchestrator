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
	connectorAskIn,
	connectorLoaded,
	connectorNeedsSignIn,
	connectorReadyMessage,
	connectorRequestPollMs,
	connectorRequestView,
} from "./connectorRequestModel";
import type { ConversationSnapshot } from "./types";

const SIGN_IN_POLL_MS = 2000;

type Step = { kind: "signIn"; connector: ConnectorSummary } | { kind: "ready"; key: string; name: string };

const steps = new Map<string, Step>();
const listeners = new Set<() => void>();
function setStep(scope: string, step: Step | undefined) {
	if (step) steps.set(scope, step);
	else steps.delete(scope);
	listeners.forEach((listener) => listener());
}
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function resetConnectorStepsForTest() {
	steps.clear();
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
}: {
	config: ServerConfig | null | undefined;
	hostId: string | undefined;
	sessionId: string;
	snapshot: ConversationSnapshot | undefined;
	active: boolean;
	agentBusy: boolean;
	send(text: string): Promise<unknown>;
}): ConnectorRequests {
	const scope = `${hostId ?? ""}|${sessionId}`;
	const step = useSyncExternalStore(subscribe, () => steps.get(scope));
	const [proposals, setProposals] = useState<ConnectorProposal[]>([]);
	const [dismissedId, setDismissedId] = useState<string>();
	const [tick, setTick] = useState(0);
	const configRef = useRef(config);
	configRef.current = config;
	const sendRef = useRef(send);
	sendRef.current = send;
	const configKey = config ? JSON.stringify(config) : "";
	const items = snapshot?.items;
	const { asked, waiting } = useMemo(() => connectorAskIn(items ?? []), [items]);

	useEffect(() => {
		const cfg = configRef.current;
		if (!active || !asked || !cfg) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const controller = new AbortController();
		const read = async () => {
			let open = 0;
			try {
				const list = await listConnectorProposals(cfg, sessionId, { signal: controller.signal });
				if (stopped) return;
				open = list.length;
				setProposals((old) => (JSON.stringify(old) === JSON.stringify(list) ? old : list));
			} catch {
				if (stopped) return;
			}
			const next = connectorRequestPollMs({ asked, waiting }, open);
			if (next) timer = setTimeout(() => void read(), next);
		};
		void read();
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			controller.abort();
		};
	}, [active, asked, waiting, configKey, sessionId, tick]);

	const signingIn = step?.kind === "signIn" ? step.connector.id : undefined;
	useEffect(() => {
		const cfg = configRef.current;
		if (!active || !signingIn || !cfg) return;
		const timer = setInterval(() => {
			void getConnector(cfg, signingIn).then((connector) => {
				if (connector.signedIn && steps.get(scope)?.kind === "signIn") setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
			}).catch(() => {});
		}, SIGN_IN_POLL_MS);
		return () => clearInterval(timer);
	}, [active, configKey, scope, signingIn]);

	const proposal = proposals[0];
	const view = useMemo(() => (proposal ? connectorRequestView(proposal) : undefined), [proposal]);
	const loaded = step?.kind === "ready" && connectorLoaded(snapshot?.mcpServers, step.key);

	useEffect(() => {
		if (loaded) setStep(scope, undefined);
	}, [loaded, scope]);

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
		if (after?.signedIn) setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
	}, [need, scope]);

	const actions = useMemo<ConnectorCardActions>(() => ({
		approve: async (values, projectId) => {
			if (!proposal) return;
			const connector = await approveConnectorProposal(need(), proposal.id, { projectId, values });
			setProposals((old) => old.filter((one) => one.id !== proposal.id));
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
			setProposals((old) => old.filter((one) => one.id !== proposal.id));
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
			if (connector.signedIn) setStep(scope, { kind: "ready", key: connector.key, name: connector.name });
		},
		restart: async () => {
			const current = steps.get(scope);
			if (current?.kind !== "ready") return;
			const cfg = need();
			await exitSessionAgent(cfg, sessionId);
			await resumeSessionAgent(cfg, sessionId);
			setStep(scope, undefined);
			await sendRef.current(connectorReadyMessage(current.key));
		},
		later: () => setStep(scope, undefined),
	}), [need, openSignIn, proposal, scope, sessionId]);

	const model = useMemo<ConnectorCardModel | null>(() => {
		if (step?.kind === "signIn") return { kind: "signIn", name: step.connector.name };
		if (view) return { kind: "request", view };
		if (step?.kind === "ready" && !loaded) return { kind: "ready", name: step.name, agentBusy };
		return null;
	}, [agentBusy, loaded, step, view]);

	const dismissed = model?.kind === "request" && dismissedId === model.view.id;
	return {
		model,
		actions,
		dismissed,
		dismiss: useCallback(() => setDismissedId(view?.id), [view?.id]),
		restore: useCallback(() => setDismissedId(undefined), []),
	};
}
