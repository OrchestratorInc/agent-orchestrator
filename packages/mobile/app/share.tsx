import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, View } from "react-native";
import type { DashboardSession } from "../lib/api";
import { clientMessageId } from "../lib/chat/useConversation";
import { sessionAttachmentLimit } from "../lib/cloud/attachments";
import { cloudUploadDeps } from "../lib/cloud/attachmentFiles";
import { useCloud } from "../lib/cloud/CloudProvider";
import { isCloudHost } from "../lib/cloud/mapping";
import { hostedProjectKey, hostedProjectSections, hostedRowKey, sessionHostId } from "../lib/hostedRows";
import { handOnShare, takeIncomingShare, type IncomingShare } from "../lib/incomingShare";
import { cloudLastReply, sendCloudShare } from "../lib/share/sendCloudShare";
import { sendShare } from "../lib/share/sendShare";
import { ShareSheet, shareContextLoader, targetProjectId, targetSessionId, type ShareTarget } from "../lib/share/ShareSheet";
import { shareableOrchestrator, shareableWorker } from "../lib/share/shareTargets";
import { newTaskPageOpen, takeSharesHere } from "../lib/shareLink";
import type { PickedSpawnAttachment } from "../lib/spawn-attachments";
import { useApp } from "../lib/store";

/**
 * Where something shared into the app lands: the Share to sheet over whatever
 * was open. New task hands the share on to the New task page.
 */
export default function ShareScreen() {
	const router = useRouter();
	const { hostStates, allSessions, allProjects, configForHost, paired, cloud: appCloud } = useApp();
	const cloud = useCloud();
	// Signed in, Cloud's sessions are somewhere to share into even with no machine paired.
	const cloudOrg = cloud.status === "ready" ? cloud.org : null;
	const cloudKnown = cloud.status !== "loading" && cloud.status !== "connecting";
	const canShareInto = paired === true || Boolean(cloudOrg);
	const [share, setShare] = useState<IncomingShare | null>(null);
	const [tried, setTried] = useState(false);
	const left = useRef(false);

	useEffect(() => {
		const release = takeSharesHere();
		// A warm share opens this page and then makes the app active, so a second
		// read starts while the first is still copying files and returns nothing.
		// Only once every read is done does "nothing" mean nothing was shared.
		let reading = 0;
		const take = () => {
			reading += 1;
			void takeIncomingShare().then((incoming) => {
				if (incoming) setShare((held) => held ? { text: [held.text, incoming.text].filter(Boolean).join("\n\n"), files: [...held.files, ...incoming.files] } : incoming);
			}, () => undefined).finally(() => {
				reading -= 1;
				if (reading === 0) setTried(true);
			});
		};
		take();
		const subscription = AppState.addEventListener("change", (state) => { if (state === "active") take(); });
		return () => {
			release();
			subscription.remove();
		};
	}, []);

	const leave = useCallback((to?: () => void) => {
		if (left.current) return;
		left.current = true;
		if (to) to();
		else if (router.canGoBack()) router.back();
		else router.replace("/");
	}, [router]);

	const workers = useMemo(
		() => allSessions.filter((session): session is typeof session & { hostId: string } => shareableWorker(session)),
		[allSessions],
	);
	// Cloud's orchestrators sit in the strip beside each machine's, once signed in.
	const cloudEnvironment = cloudOrg ? appCloud : null;
	const orchestrators = useMemo(() => {
		const hosts = cloudEnvironment ? [...hostStates, cloudEnvironment] : hostStates;
		return hosts.length ? hostedProjectSections(hosts).flatMap((section) => section.data).filter(shareableOrchestrator) : [];
	}, [cloudEnvironment, hostStates]);
	const projectNames = useMemo(() => new Map(allProjects.map((project) => [hostedProjectKey(project), project.name])), [allProjects]);
	const projectNameFor = useCallback((session: DashboardSession) => {
		const hostId = sessionHostId(session);
		return session.projectId ? projectNames.get(hostId ? hostedRowKey(hostId, session.projectId) : session.projectId) ?? session.projectId : "Standalone";
	}, [projectNames]);
	const reachable = useCallback((hostId: string) => isCloudHost(hostId) ? Boolean(cloudOrg) : Boolean(configForHost(hostId)), [cloudOrg, configForHost]);
	const cloudClient = cloud.client;
	const cloudSessions = cloud.sessions;
	const readCloudReply = useCallback(async (sessionId: string) => {
		const session = cloudSessions.find((item) => item.id === sessionId);
		return cloudOrg && session ? cloudLastReply(cloudClient, cloudOrg.id, session) : "";
	}, [cloudClient, cloudOrg, cloudSessions]);
	const loadContext = useMemo(() => shareContextLoader(configForHost, readCloudReply), [configForHost, readCloudReply]);

	const toNewTask = useCallback((held: IncomingShare) => {
		handOnShare(held);
		// A New task page already open takes it; going back shows it rather than opening a second.
		if (newTaskPageOpen()) leave();
		else leave(() => router.replace("/spawn"));
	}, [leave, router]);

	// With no machine paired and no Cloud to share into there is only New task.
	// On a cold start both are still being read, so this waits until they are known.
	useEffect(() => {
		if (share && paired === false && cloudKnown && !cloudOrg) toNewTask(share);
	}, [share, paired, cloudKnown, cloudOrg, toNewTask]);
	// Opened with nothing to share (the share was already taken): nothing to show.
	useEffect(() => {
		if (tried && !share) leave();
	}, [tried, share, leave]);

	const onSend = useCallback(async (target: ShareTarget, text: string, files: readonly PickedSpawnAttachment[], takesImages: boolean) => {
		const sessionId = targetSessionId(target);
		if (isCloudHost(target.hostId)) {
			if (!cloudOrg) throw new Error("Sign in to Orchestrator Cloud again to share into this session.");
			const maxBytes = sessionAttachmentLimit({ shared: false, orgId: cloudOrg.id, activeOrg: cloudOrg, organizations: cloud.me?.organizations });
			await sendCloudShare(cloudClient, { orgId: cloudOrg.id, sessionId, text, files, maxBytes, clientMessageId: clientMessageId() }, cloudUploadDeps);
		} else {
			const cfg = configForHost(target.hostId);
			if (!cfg) throw new Error(`Couldn't reach ${target.kind === "worker" ? "this worker's" : "this orchestrator's"} machine.`);
			await sendShare(cfg, { sessionId, text, files, takesImages, clientMessageId: clientMessageId() });
		}
		leave(() => router.replace({ pathname: "/session/[id]", params: { id: sessionId, projectId: targetProjectId(target), hostId: target.hostId } }));
	}, [cloud.me?.organizations, cloudClient, cloudOrg, configForHost, leave, router]);

	if (!share || !canShareInto) return <View style={{ flex: 1 }} />;
	return (
		<ShareSheet
			share={share}
			workers={workers}
			orchestrators={orchestrators}
			projectNameFor={projectNameFor}
			showMachines={hostStates.length + (cloudOrg ? 1 : 0) > 1}
			reachable={reachable}
			loadContext={loadContext}
			onSend={onSend}
			onNewTask={toNewTask}
			onClosed={() => leave()}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";
