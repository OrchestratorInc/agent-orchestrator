import { useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import { ApiError } from "./api";
import { chatErrorCopy, isChatPreflightError } from "./chatError";
import { classifyConnectionFailure, describeConnectionFailure, userFacingError } from "./connectionError";
import { haptics } from "./haptics";
import { orchestratorLaunchRefusal, type OrchestratorProjectRow } from "./orchestratorView";
import { hostedRowKey } from "./hostedRows";
import { orchestratorSetupSheetRoute } from "./sheetResult";
import { useApp } from "./store";
import { useCloud } from "./cloud/CloudProvider";
import { isCloudHost } from "./cloud/mapping";
import { machineOrchestrators, useCloudOrchestrators } from "./orchestrator/backend";
import { ENSURE_CHAT_GIVE_UP_MS, ENSURE_CHAT_POLL_MS, ENSURE_CHAT_SLOW_TEXT, ensureChatStep } from "./orchestrator/ensureChat";
import { needsFirstOpenSetup } from "./orchestrator/firstOpenSetup";
import { alertHeldInTerminal, alertOpenFailure } from "./orchestrator/openFailure";
import { useShownOrchestratorModes } from "./orchestrator/useOrchestratorPresentation";

function rowHostId(row: OrchestratorProjectRow, fallback?: string): string {
	return "hostId" in row.project && typeof row.project.hostId === "string" ? row.project.hostId : fallback ?? "";
}

/**
 * Opening, starting and resuming a project's orchestrator.
 *
 * Lifted out of the Projects screen so the project card and the project page
 * run exactly the same launch: the chat-preflight fallback to Terminal UI, the
 * connection error copy, and the guard against a second tap starting a second
 * orchestrator. Two copies of that would drift the first time either changed.
 */
export function useOrchestratorLauncher() {
	const router = useRouter();
	const { currentHostId, configForHost, refreshHost, launchConductor } = useApp();
	const [busyProjects, setBusyProjects] = useState<ReadonlySet<string>>(() => new Set());
	// A ref as well as state: state is a render behind, and a fast double tap must
	// not slip a second launch in before the first one has re-rendered.
	const launching = useRef(new Set<string>());
	const modeOf = useShownOrchestratorModes();
	const cloudBackend = useCloudOrchestrators();
	const { me, org, projects: cloudProjects } = useCloud();

	const setBusy = useCallback((projectId: string, busy: boolean) => {
		setBusyProjects((current) => {
			const next = new Set(current);
			if (busy) next.add(projectId);
			else next.delete(projectId);
			return next;
		});
	}, []);

	const openSession = useCallback((row: OrchestratorProjectRow, id: string) => {
		router.push({ pathname: "/session/[id]", params: { id, projectId: row.project.id, hostId: rowHostId(row, currentHostId) } });
	}, [currentHostId, router]);

	// No mode lets the machine start Chat and fall back to Terminal UI on its own;
	// "tui" is only the explicit retry offered when a Chat start is still refused.
	const runLaunch = useCallback(async (row: OrchestratorProjectRow, mode?: "tui") => {
		const hostId = rowHostId(row, currentHostId);
		const key = hostedRowKey(hostId, row.project.id);
		if (launching.current.has(key)) return;
		launching.current.add(key);
		setBusy(key, true);
		try {
			const next = await launchConductor(row.project.id, false, mode, hostId);
			if (next?.id) openSession(row, next.id);
			else await refreshHost(hostId);
		} catch (cause) {
			haptics.error();
			if (mode !== "tui" && isChatPreflightError(cause)) {
				Alert.alert("Chat is unavailable", chatErrorCopy(cause), [
					{ text: "Cancel", style: "cancel" },
					{ text: "Start Terminal UI", onPress: () => void runLaunch(row, "tui") },
				]);
				return;
			}
			// The machine answered and said why (no orchestrator agent set, say):
			// that, not advice about the connection.
			const refusal = orchestratorLaunchRefusal(cause);
			if (refusal) {
				Alert.alert(refusal.title, refusal.message);
				return;
			}
			// Orchestrator Cloud's failures already arrive in words; there is no machine address to name.
			if (isCloudHost(hostId)) {
				Alert.alert("Couldn't start the orchestrator", cause instanceof Error && cause.message ? cause.message : "Try again.");
				return;
			}
			const httpStatus = cause instanceof ApiError ? cause.status : undefined;
			const target = configForHost(hostId);
			const copy = describeConnectionFailure(classifyConnectionFailure(httpStatus), {
				host: target?.host ?? "",
				port: target?.httpPort ?? "",
				platform: Platform.OS,
			});
			Alert.alert(copy.title, copy.message);
		} finally {
			launching.current.delete(key);
			setBusy(key, false);
		}
	}, [currentHostId, configForHost, launchConductor, openSession, refreshHost, setBusy]);

	// A V2 machine's orchestrator lives in Chat: the machine starts it, or
	// switches a Terminal UI one over, and the phone asks again each second
	// until it is ready (as the desktop does).
	const runEnsureChat = useCallback(async (row: OrchestratorProjectRow, hostId: string) => {
		const key = hostedRowKey(hostId, row.project.id);
		if (launching.current.has(key)) return;
		const target = configForHost(hostId);
		const backend = isCloudHost(hostId) ? cloudBackend : target ? machineOrchestrators(target) : undefined;
		if (!backend) {
			void runLaunch(row);
			return;
		}
		launching.current.add(key);
		setBusy(key, true);
		let fallBack = false;
		try {
			const giveUpAt = Date.now() + ENSURE_CHAT_GIVE_UP_MS;
			for (;;) {
				const step = ensureChatStep(await backend.ensureChat(row.project.id));
				if (step.kind === "open") {
					openSession(row, step.sessionId);
					void refreshHost(hostId);
					return;
				}
				if (step.kind === "project") {
					fallBack = true;
					return;
				}
				if (step.kind === "fail") {
					haptics.error();
					alertOpenFailure(step.message, step.code, () => router.push("/settings/cloud"));
					return;
				}
				if (step.kind === "held") {
					const { sessionId } = step;
					alertHeldInTerminal(step.reason, sessionId ? () => openSession(row, sessionId) : undefined);
					return;
				}
				if (Date.now() > giveUpAt) {
					Alert.alert("Still getting ready", step.reason ?? ENSURE_CHAT_SLOW_TEXT);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, ENSURE_CHAT_POLL_MS));
			}
		} catch (cause) {
			haptics.error();
			if (!target) {
				Alert.alert("Couldn't open the orchestrator", userFacingError(cause));
				return;
			}
			const httpStatus = cause instanceof ApiError ? cause.status : undefined;
			const copy = describeConnectionFailure(classifyConnectionFailure(httpStatus), { host: target.host, port: target.httpPort, platform: Platform.OS });
			Alert.alert(copy.title, copy.message);
		} finally {
			launching.current.delete(key);
			setBusy(key, false);
			// Its agent cannot chat: it opens as the project's orchestrator always has.
			if (fallBack) void runLaunch(row);
		}
	}, [cloudBackend, configForHost, openSession, refreshHost, router, runLaunch, setBusy]);

	const openNow = useCallback((row: OrchestratorProjectRow) => {
		const hostId = rowHostId(row, currentHostId);
		const shownV2 = modeOf(hostId) === "v2";
		if (shownV2 && row.project.opensInV2) {
			haptics.tap();
			void runEnsureChat(row, hostId);
			return;
		}
		const v2 = shownV2 && Boolean(row.project.identity) && !row.project.identity?.chatUnsupported;
		// A Cloud one whose sandbox sleeps opens too: its screen wakes it.
		const opens = row.action === "open" || (v2 && isCloudHost(hostId));
		if (opens && row.link?.id && (!v2 || row.link.mode === "chat")) {
			haptics.select();
			openSession(row, row.link.id);
			return;
		}
		haptics.tap();
		void (v2 ? runEnsureChat(row, hostId) : runLaunch(row));
	}, [currentHostId, modeOf, openSession, runEnsureChat, runLaunch]);

	/** Opens a running orchestrator, or starts or resumes one that is not. */
	const openOrchestrator = useCallback((row: OrchestratorProjectRow) => {
		const hostId = rowHostId(row, currentHostId);
		const { identity, id: projectId } = row.project;
		const inCloud = isCloudHost(hostId);
		if (!identity || modeOf(hostId) !== "v2" || !needsFirstOpenSetup(identity, inCloud ? { project: cloudProjects.find((project) => project.id === projectId), userId: me?.user.id, role: org?.role } : undefined)) {
			openNow(row);
			return;
		}
		const key = hostedRowKey(hostId, projectId);
		if (launching.current.has(key)) return;
		launching.current.add(key);
		haptics.tap();
		const target = configForHost(hostId);
		const backend = inCloud ? cloudBackend : target ? machineOrchestrators(target) : undefined;
		router.push(orchestratorSetupSheetRoute({
			projectId, hostId, name: identity.name, color: identity.color,
			onDone: async (saved) => {
				setBusy(key, true);
				if (!saved) await backend?.saveIdentity(projectId, { setUp: true }).catch(() => {});
				void refreshHost(hostId);
				launching.current.delete(key);
				setBusy(key, false);
				openNow(row);
			},
		}));
	}, [cloudBackend, cloudProjects, configForHost, currentHostId, me, modeOf, openNow, org, refreshHost, router, setBusy]);

	return { busyProjects, openOrchestrator, openSession };
}
