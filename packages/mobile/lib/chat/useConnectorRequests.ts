import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { AoError } from "../../../shared/telemetry/ao-error";
import { resumeSessionAgent } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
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

type SignInLaunch = { opening?: boolean; error?: string };
type Step =
	| ({ kind: "signIn"; key: string; connector: ConnectorSummary } & SignInLaunch)
	| { kind: "ready"; key: string; name: string }
	| { kind: "continue"; key: string; name: string; id: string };
type Steps = ReadonlyMap<string, Step>;

const NO_STEPS: Steps = new Map();
const steps = new Map<string, Steps>();
const restarting = new Set<string>();
const listeners = new Set<() => void>();
function setStep(scope: string, key: string, step: Step | undefined) {
	const next = new Map(steps.get(scope) ?? NO_STEPS);
	if (step) next.set(key, step);
	else next.delete(key);
	if (next.size) steps.set(scope, next);
	else steps.delete(scope);
	listeners.forEach((listener) => listener());
}
function stepOf(scope: string, key: string) {
	return steps.get(scope)?.get(key);
}
function setRestarting(scope: string, on: boolean) {
	if (on) restarting.add(scope);
	else restarting.delete(scope);
	listeners.forEach((listener) => listener());
}
function modelKey(model: ConnectorCardModel) {
	return model.kind === "request" ? `request:${model.view.id}` : `${model.kind}:${model.key}`;
}
function signedInFor(scope: string, connectorId: string, connector: ConnectorSummary) {
	const current = stepOf(scope, connector.key);
	if (connector.signedIn && current?.kind === "signIn" && current.connector.id === connectorId) setStep(scope, connector.key, { kind: "ready", key: connector.key, name: connector.name });
}
function setSignInLaunch(scope: string, connector: ConnectorSummary, launch: SignInLaunch) {
	const current = stepOf(scope, connector.key);
	if (current?.kind === "signIn" && current.connector.id === connector.id) setStep(scope, connector.key, { kind: "signIn", key: current.key, connector: current.connector, ...launch });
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
	const stepMap = useSyncExternalStore(subscribe, () => steps.get(scope) ?? NO_STEPS);
	const stepList = useMemo(() => [...stepMap.values()], [stepMap]);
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

	const signingIn = stepList.flatMap((one) => (one.kind === "signIn" ? [one.connector.id] : [])).join("\n");
	useEffect(() => {
		const cfg = configRef.current;
		if (!active || !signingIn || !cfg) return;
		let stopped = false;
		const timer = setInterval(() => {
			for (const id of signingIn.split("\n")) {
				void getConnector(cfg, id).then((connector) => {
					if (!stopped) signedInFor(scope, id, connector);
				}).catch(() => {});
			}
		}, SIGN_IN_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, [active, configKey, scope, signingIn]);

	const proposal = proposals[0];
	const view = useMemo(() => (proposal ? connectorRequestView(proposal) : undefined), [proposal]);
	const mcpServers = snapshot?.mcpServers;
	const loaded = useMemo(() => stepList.filter((one) => one.kind === "ready" && connectorLoaded(mcpServers, one.key)), [mcpServers, stepList]);

	useEffect(() => {
		for (const one of loaded) if (stepOf(scope, one.key) === one) setStep(scope, one.key, undefined);
	}, [loaded, scope]);

	useEffect(() => {
		for (const one of stepList) if (one.kind === "continue" && one.id === deliveredId) setStep(scope, one.key, undefined);
	}, [deliveredId, scope, stepList]);

	const need = useCallback(() => {
		const cfg = configRef.current;
		if (!cfg) throw new AoError("CONNECTOR_REQUEST_HOST_UNCONNECTED", "This phone is not connected to the machine.");
		return cfg;
	}, []);

	const openSignIn = useCallback(async (connector: ConnectorSummary) => {
		setSignInLaunch(scope, connector, { opening: true });
		try {
			const started = await startConnectorSignIn(need(), connector.id);
			if (!started.authorizationUrl || started.connector.signedIn) {
				const current = stepOf(scope, connector.key);
				if (current?.kind === "signIn" && current.connector.id === connector.id) setStep(scope, connector.key, { kind: "ready", key: connector.key, name: connector.name });
				return;
			}
			setSignInLaunch(scope, connector, {});
			await WebBrowser.openBrowserAsync(started.authorizationUrl);
		} catch (cause) {
			setSignInLaunch(scope, connector, { error: userFacingError(cause) });
			throw cause;
		}
		const after = await getConnector(need(), connector.id).catch(() => undefined);
		if (after) signedInFor(scope, connector.id, after);
	}, [need, scope]);

	const candidates = useMemo(() => {
		const list: { model: ConnectorCardModel; step?: Step }[] = [];
		for (const one of stepList) if (one.kind === "signIn") list.push({ model: { kind: "signIn", key: one.key, name: one.connector.name, opening: one.opening, error: one.error }, step: one });
		if (view) list.push({ model: { kind: "request", view } });
		for (const one of stepList) {
			if (one.kind === "ready" && !loaded.includes(one)) list.push({ model: { kind: "ready", key: one.key, name: one.name, agentBusy, restarting: restartRunning }, step: one });
			if (one.kind === "continue") list.push({ model: { kind: "ready", key: one.key, name: one.name, agentBusy, restarted: true, restarting: restartRunning }, step: one });
		}
		return list;
	}, [agentBusy, loaded, restartRunning, stepList, view]);
	const hidden = dismissed?.scope === scope ? dismissed.keys : [];
	const open = candidates.find((one) => !hidden.includes(modelKey(one.model)));
	const shown = open ?? candidates[0];
	const shownStep = shown?.step;

	const actions = useMemo<ConnectorCardActions>(() => ({
		approve: async (values, projectId) => {
			if (!proposal) return;
			const connector = await approveConnectorProposal(need(), proposal.id, { projectId, values });
			setRead((old) => ({ ...old, list: old.list.filter((one) => one.id !== proposal.id) }));
			setTick((n) => n + 1);
			if (connectorNeedsSignIn(connector)) {
				setStep(scope, connector.key, { kind: "signIn", key: connector.key, connector });
				await openSignIn(connector);
			} else {
				setStep(scope, connector.key, { kind: "ready", key: connector.key, name: connector.name });
			}
		},
		decline: async () => {
			if (!proposal) return;
			await declineConnectorProposal(need(), proposal.id);
			setRead((old) => ({ ...old, list: old.list.filter((one) => one.id !== proposal.id) }));
			setTick((n) => n + 1);
		},
		openSignIn: async () => {
			const current = shownStep && stepOf(scope, shownStep.key);
			if (current?.kind === "signIn") await openSignIn(current.connector);
		},
		clearSignInError: () => {
			const current = shownStep && stepOf(scope, shownStep.key);
			if (current?.kind === "signIn" && current.error) setSignInLaunch(scope, current.connector, {});
		},
		finishSignIn: async (address) => {
			const current = shownStep && stepOf(scope, shownStep.key);
			if (current?.kind !== "signIn") return;
			setSignInLaunch(scope, current.connector, {});
			const connector = await finishConnectorSignIn(need(), current.connector.id, address);
			signedInFor(scope, current.connector.id, connector);
		},
		restart: async () => {
			const current = shownStep && stepOf(scope, shownStep.key);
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
					setStep(scope, owned.key, owned);
				}
				await sendHere(connectorReadyMessage(owned.key), owned.id);
				if (stepOf(scope, owned.key) === owned) setStep(scope, owned.key, undefined);
			} finally {
				setRestarting(scope, false);
			}
		},
	}), [need, openSignIn, proposal, scope, sessionId, shownStep]);

	const model = shown?.model ?? null;
	const shownKey = open ? modelKey(open.model) : undefined;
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
