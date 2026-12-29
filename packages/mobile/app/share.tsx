import { useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState, View } from "react-native";
import type { DashboardSession } from "../lib/api";
import { clientMessageId } from "../lib/chat/useConversation";
import { sessionAttachmentLimit } from "../lib/cloud/attachments";
import { cloudUploadDeps } from "../lib/cloud/attachmentFiles";
import { useCloud } from "../lib/cloud/CloudProvider";
import { isCloudHost } from "../lib/cloud/mapping";
import { hostedProjectKey, hostedProjectSections, hostedRowKey, sessionHostId } from "../lib/hostedRows";
import { carryShare, forgetSharedFiles, handOnShare, shareGeneration, takeCarriedShare, takeIncomingShare, type IncomingShare, type SharePreview } from "../lib/incomingShare";
import { useOrchestratorNames } from "../lib/orchestrator/useOrchestratorPresentation";
import { cloudLastReply, sendCloudShare } from "../lib/share/sendCloudShare";
import { sendShare, type ShareSendMemo } from "../lib/share/sendShare";
import { ShareSheet, shareContextLoader, targetProjectId, targetSessionId, type ShareTarget } from "../lib/share/ShareSheet";
import { shareableOrchestrator, shareableWorker, shareTail } from "../lib/share/shareTargets";
import { newTaskPageOpen, onShareWaiting, takeSharesHere } from "../lib/shareLink";
import type { PickedSpawnAttachment } from "../lib/spawn-attachments";
import { useApp } from "../lib/store";
import { AoError } from "../../shared/telemetry/ao-error";

// One reopened sheet at a time, however many late reads ask for it.
let reopening = false;
const emptyShare: IncomingShare = { text: "", files: [] };

/**
 * Where something shared into the app lands: the Share to sheet over whatever
 * was open. New task hands the share on to the New task page.
 */
export default function ShareScreen() {
	const router = useRouter();
	const navigation = useNavigation();
	const { hostStates, allSessions, allProjects, configForHost, paired, cloud: appCloud } = useApp();
	const cloud = useCloud();
	// Signed in, Cloud's sessions are somewhere to share into even with no machine paired.
	const cloudOrg = cloud.status === "ready" ? cloud.org : null;
	const cloudKnown = cloud.status !== "loading" && cloud.status !== "connecting";
	const canShareInto = paired === true || Boolean(cloudOrg);
	const [owner] = useState(shareGeneration);
	const [share, setShare] = useState<IncomingShare | null>(null);
	const [previews, setPreviews] = useState<SharePreview[]>([]);
	const shareRef = useRef<IncomingShare | null>(null);
	const [tried, setTried] = useState(false);
	const left = useRef(false);
	const accountOwner = useRef<string | null | undefined>(undefined);
	const discarded = useRef(false);
	// New arrivals during the close animation belong to the next sheet.
	const closing = useRef<{ visible?: SharePreview[]; arrivals: IncomingShare[] } | null>(null);
	// Reads still copying a share's files, and what waits for them all to end.
	const reading = useRef(0);
	const readsSettled = useRef<(() => void)[]>([]);

	// Shared once this sheet had left: kept outside it, for a sheet opened anew.
	const reopenWith = useCallback((late: IncomingShare) => {
		if (owner !== shareGeneration()) { forgetSharedFiles(late.files); return; }
		carryShare(late);
		if (reopening) return;
		reopening = true;
		setTimeout(() => {
			reopening = false;
			if (owner === shareGeneration()) router.push("/share");
		}, 0);
	}, [owner, router]);

	useEffect(() => {
		const release = takeSharesHere();
		// A warm share opens this page and then makes the app active, so a second
		// read starts while the first is still copying files and returns nothing.
		// Only once every read is done does "nothing" mean nothing was shared.
		const take = () => {
			if (owner !== shareGeneration()) return;
			reading.current += 1;
			// A newer share may start reading before this promise settles.
			let previewed: SharePreview[] | undefined;
			void takeIncomingShare((images) => {
				if (shareRef.current || left.current || closing.current) return;
				previewed = images;
				setPreviews(images);
			}).then((incoming) => {
				if (!incoming) return;
				if (owner !== shareGeneration() || discarded.current || (previewed && closing.current?.visible === previewed)) {
					forgetSharedFiles(incoming.files);
					return;
				}
				if (left.current) {
					reopenWith(incoming);
					return;
				}
				if (closing.current) {
					closing.current.arrivals.push(incoming);
					return;
				}
				const held = shareRef.current;
				const next = held ? { text: [held.text, incoming.text].filter(Boolean).join("\n\n"), files: [...held.files, ...incoming.files] } : incoming;
				shareRef.current = next;
				setShare(next);
			}, () => undefined).finally(() => {
				reading.current -= 1;
				if (reading.current > 0 || closing.current) return;
				setPreviews([]);
				setTried(true);
				for (const settled of readsSettled.current.splice(0)) settled();
			});
		};
		// What a sheet that closed carried over comes first.
		const carriedOver = takeCarriedShare();
		if (carriedOver) {
			shareRef.current = carriedOver;
			setShare(carriedOver);
		}
		take();
		const subscription = AppState.addEventListener("change", (state) => { if (state === "active") take(); });
		// Another share while this one was being read, or while the app stayed active.
		const stopWaiting = onShareWaiting(take);
		return () => {
			release();
			subscription.remove();
			stopWaiting();
		};
		// Once, when the sheet opens.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const leave = useCallback((to?: () => void) => {
		if (left.current) return;
		left.current = true;
		if (to) to();
		else if (router.canGoBack()) router.back();
		else router.replace("/");
	}, [router]);

	const expired = owner !== shareGeneration();
	// Never carry an open sheet or an unfinished copy into a new account.
	const accountId = cloud.account?.id ?? null;
	useLayoutEffect(() => {
		if (!expired && !cloudKnown) return;
		if (accountOwner.current === undefined) accountOwner.current = accountId;
		if ((!expired && accountOwner.current === accountId) || left.current) return;
		discarded.current = true;
		for (const late of closing.current?.arrivals ?? []) forgetSharedFiles(late.files);
		closing.current = null;
		readsSettled.current = [];
		forgetSharedFiles(shareRef.current?.files ?? []);
		setShare(null);
		setPreviews([]);
		leave();
	}, [expired, cloudKnown, accountId, leave]);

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
	const nameOf = useOrchestratorNames();
	const projectNames = useMemo(() => new Map(allProjects.map((project) => [hostedProjectKey(project), nameOf(project)])), [allProjects, nameOf]);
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

	const openNewTask = useCallback(() => {
		// A New task page already open takes it, and the sheet returns to it, past
		// any page opened over it, rather than opening a second.
		if (!newTaskPageOpen()) {
			leave(() => router.replace("/spawn"));
			return;
		}
		const stack = navigation.getState();
		const at = stack ? stack.routes.findLastIndex((route) => route.name === "spawn") : -1;
		const above = stack && at >= 0 ? stack.index - at : 0;
		if (above > 0) leave(() => router.dismiss(above));
		else leave();
	}, [leave, navigation, router]);
	const handedOff = useRef(false);
	const toNewTask = useCallback((held: IncomingShare, seen: IncomingShare = held) => {
		if (handedOff.current || discarded.current) return;
		handedOff.current = true;
		const go = () => {
			const now = shareRef.current;
			const late = now && now !== seen ? shareTail(seen, now) : null;
			handOnShare(late && (late.text || late.files.length)
				? { text: [held.text, late.text].filter(Boolean).join("\n\n"), files: [...held.files, ...late.files] }
				: held, owner);
			if (owner === shareGeneration()) openNewTask();
		};
		// A share still being read goes with it.
		if (reading.current === 0) go();
		else readsSettled.current.push(go);
	}, [openNewTask, owner]);

	// With no machine paired and no Cloud to share into there is only New task.
	// On a cold start both are still being read, so this waits until they are known.
	useEffect(() => {
		if (share && paired === false && cloudKnown && !cloudOrg) toNewTask(share);
	}, [share, paired, cloudKnown, cloudOrg, toNewTask]);
	// Opened with nothing to share (the share was already taken): nothing to show.
	useEffect(() => {
		if (tried && !share) leave();
	}, [tried, share, leave]);

	// The daemon dedupes a retry only by its id, so a retry repeats the first attempt exactly.
	const pending = useRef<{ draft: string; id: string; memo: ShareSendMemo; takesImages: boolean } | null>(null);
	const onSend = useCallback(async (target: ShareTarget, text: string, files: readonly PickedSpawnAttachment[], takesImagesNow: boolean) => {
		const sessionId = targetSessionId(target);
		const draft = JSON.stringify([target.hostId, sessionId, text, files.map((file) => [file.name, file.bytes, file.previewUri ?? ""])]);
		if (pending.current?.draft !== draft) pending.current = { draft, id: clientMessageId(), memo: {}, takesImages: takesImagesNow };
		const { id, memo, takesImages } = pending.current;
		if (isCloudHost(target.hostId)) {
			if (!cloudOrg) throw new AoError("SHARE_CLOUD_SIGNED_OUT", "Sign in to Orchestrator Cloud again to share into this session.");
			const maxBytes = sessionAttachmentLimit({ shared: false, orgId: cloudOrg.id, activeOrg: cloudOrg, organizations: cloud.me?.organizations });
			await sendCloudShare(cloudClient, { orgId: cloudOrg.id, sessionId, text, files, maxBytes, clientMessageId: id }, cloudUploadDeps, memo);
		} else {
			const cfg = configForHost(target.hostId);
			if (!cfg) throw new AoError("SHARE_HOST_UNREACHABLE", `Couldn't reach ${target.kind === "worker" ? "this worker's" : "this orchestrator's"} machine.`);
			await sendShare(cfg, { sessionId, text, files, takesImages, clientMessageId: id }, memo);
		}
		pending.current = null;
		forgetSharedFiles(files);
	}, [cloud.me?.organizations, cloudClient, cloudOrg, configForHost]);
	const onSent = useCallback((target: ShareTarget, seen: IncomingShare) => {
		const go = () => {
			// Shared after the sheet's last look: not in this message, so a new sheet shows it.
			const now = shareRef.current;
			const late = now && now !== seen ? shareTail(seen, now) : null;
			forgetSharedFiles(seen.files);
			leave(() => router.replace({ pathname: "/session/[id]", params: { id: targetSessionId(target), projectId: targetProjectId(target), hostId: target.hostId } }));
			if (late && (late.text || late.files.length)) reopenWith({ text: late.text, files: [...late.files] });
		};
		// A share still being read goes with the next sheet, so wait for it.
		if (reading.current === 0) go();
		else readsSettled.current.push(go);
	}, [leave, reopenWith, router]);

	if (expired || (!share && !previews.length) || !canShareInto) return <View style={{ flex: 1 }} />;
	return (
		<ShareSheet
			share={share ?? emptyShare}
			previews={share ? undefined : previews}
			workers={workers}
			orchestrators={orchestrators}
			projectNameFor={projectNameFor}
			showMachines={hostStates.length + (cloudOrg ? 1 : 0) > 1}
			reachable={reachable}
			loadContext={loadContext}
			onSend={onSend}
			onSent={onSent}
			onNewTask={toNewTask}
			onDismissStart={() => { closing.current = { visible: share ? undefined : previews, arrivals: [] }; }}
			onClosed={() => {
				forgetSharedFiles(shareRef.current?.files ?? []);
				leave();
				for (const late of closing.current?.arrivals ?? []) reopenWith(late);
			}}
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";
