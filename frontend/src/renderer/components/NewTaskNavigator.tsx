import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudProjectsQuery, useSharedCloudWorkspacesQuery, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { CODER_PROVIDER, projectSandboxProvider } from "../lib/cloud-offering";
import { refreshAfterCreate } from "../lib/created-session";
import { LOCAL_HOST } from "../lib/hosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { NewTaskDialog } from "./NewTaskDialog";

/** How long a request waits for the Cloud lists before it goes as it is. */
export const CLOUD_CLASSIFY_WAIT_MS = 4000;
/** How long a New Task from Home waits for Home to hand off a starting send. */
export const HOME_HANDOFF_WAIT_MS = 1500;

/**
 * Resolves once the new chat page has let a starting send go on in the
 * background (it remounts, bumping newChatPageKey), or after
 * HOME_HANDOFF_WAIT_MS: a send that has not begun its launch has nothing to hand off.
 */
function waitForHomeHandoff(pageKey: number, onDone: () => void): () => void {
	// ponytail: fixed wait for a send still loading its agents; an explicit "released" signal if that ever matters.
	const cancel = () => {
		clearTimeout(timer);
		unsubscribe();
	};
	const done = () => {
		cancel();
		onDone();
	};
	const timer = setTimeout(done, HOME_HANDOFF_WAIT_MS);
	const unsubscribe = useUiStore.subscribe((state) => {
		if (state.newChatPageKey !== pageKey) done();
	});
	return cancel;
}

// Every New Task entry point (⌘N / Ctrl+Shift+N, sidebar, topbar, board, home,
// command palette) raises the ui-store `newTaskRequest` signal. The shell is
// mounted on every route, so this opens the new chat page from anywhere; the
// nonce lets a repeat request for the same project fire again. Cloud projects
// open the same page, except Coder ones, which keep the New Task dialog and
// their own start-up.
export function NewTaskNavigator() {
	const navigate = useNavigate();
	const router = useRouter();
	const queryClient = useQueryClient();
	const newTaskRequest = useUiStore((state) => state.newTaskRequest);
	const lastNonce = useRef(newTaskRequest?.nonce ?? 0);
	const [dialog, setDialog] = useState<{ open: boolean; projectId?: string; hostId?: string; entry?: string }>({ open: false });
	// The dialog belongs to the history entry it opened on: a navigation (Top up to Usage) puts it away.
	const entry = useRouterState({ select: (state) => state.location.state.__TSR_key });
	const dialogShown = dialog.open && dialog.entry === entry;
	const cloudProjectsQuery = useCloudProjectsQuery();
	const sharedWorkspacesQuery = useSharedCloudWorkspacesQuery();
	const cloudProjects = cloudProjectsQuery.data;
	const sharedWorkspaces = sharedWorkspacesQuery.data;
	// Whether the Cloud lists that tell a project from a standalone agent may
	// still come: the person is signed in to Cloud (or that is not known yet,
	// as right after start-up, before the lists have even started) and either
	// list has not answered yet. Signed out, or with Cloud off, they never will;
	// answered or failed (an organization that failed to load keeps the
	// projects list from ever running), they have said what they will say.
	const { status: cloudStatus } = useCloudSession();
	const cloudGate = useCloudGate();
	const { error: cloudOrgError } = useCloudOrg();
	const cloudInPlay = cloudGate.loading || cloudStatus === "loading" || (cloudStatus === "authenticated" && cloudGate.cloudEnabled);
	const listsAnswered = (cloudProjectsQuery.status !== "pending" || cloudOrgError !== undefined) &&
		sharedWorkspacesQuery.status !== "pending";
	const classifying = cloudInPlay && !listsAnswered;
	// The request waiting on the lists, and whether its wait ran out.
	const waiting = useRef<{ nonce: number; expired: boolean; timer?: ReturnType<typeof setTimeout> } | null>(null);
	const [waitExpired, setWaitExpired] = useState(0);
	useEffect(() => () => clearTimeout(waiting.current?.timer), []);
	const cloudOffering = useCloudOffering();
	// A New Task from Home waiting for Home to hand off its send; cancelling it drops that navigation.
	const handoff = useRef<(() => void) | null>(null);
	useEffect(() => () => {
		handoff.current?.();
		handoff.current = null;
	}, [entry]);

	useEffect(() => {
		if (!newTaskRequest) {
			clearTimeout(waiting.current?.timer);
			waiting.current = null;
			return;
		}
		if (newTaskRequest.nonce === lastNonce.current) return;
		const { projectId, hostId: namedHost, report } = newTaskRequest;
		const hostId = namedHost === LOCAL_HOST ? undefined : namedHost;
		const cloudProject = hostId || newTaskRequest.cloudProject === false ? undefined : cloudProjects?.find((project) => project.id === projectId);
		// A request for a project the lists can't place yet waits for them, so it
		// never opens a new task in an agent (the shortcut on an agent's session
		// right after start-up); the effect runs again once they answer. A wait
		// that runs out lets the request go as it is: the new chat page still
		// moves off an agent once it knows one.
		const localProject = !hostId && newTaskRequest.cloudProject !== true && Boolean(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.some((workspace) => workspace.id === projectId));
		if (!hostId && projectId !== STANDALONE_WORKSPACE_ID && !cloudProject && !localProject && classifying) {
			const nonce = newTaskRequest.nonce;
			if (waiting.current?.nonce !== nonce) {
				clearTimeout(waiting.current?.timer);
				const wait: { nonce: number; expired: boolean; timer?: ReturnType<typeof setTimeout> } = { nonce, expired: false };
				wait.timer = setTimeout(() => {
					wait.expired = true;
					setWaitExpired(nonce);
				}, CLOUD_CLASSIFY_WAIT_MS);
				waiting.current = wait;
			}
			if (!waiting.current.expired) return;
		}
		clearTimeout(waiting.current?.timer);
		waiting.current = null;
		lastNonce.current = newTaskRequest.nonce;
		// A Cloud standalone agent runs one session: a new task beside the person's
		// own is another agent, and one beside an agent shared with them starts
		// outside it (neither takes a new session).
		const sharedAgent = !hostId && newTaskRequest.cloudProject !== false && !cloudProject &&
			Boolean(sharedWorkspaces?.some((workspace) => workspace.id === projectId && workspace.standaloneAgent));
		const target = cloudProject?.standaloneAgent ? CLOUD_STANDALONE_WORKSPACE_ID : sharedAgent ? STANDALONE_WORKSPACE_ID : projectId;
		if (cloudProject && !cloudProject.standaloneAgent && projectSandboxProvider(cloudProject.config, cloudOffering) === CODER_PROVIDER) {
			// An open dialog keeps its form rather than retargeting to another project.
			setDialog((current) => current.open && current.entry === entry ? current : { open: true, projectId, hostId, entry });
			return;
		}
		handoff.current?.();
		handoff.current = null;
		const onNewChat = Boolean(router.matchRoute({ to: "/new" }));
		const onHome = Boolean(router.matchRoute({ to: "/" }));
		const go = () => void navigate({
			to: "/new",
			search: {
				project: target === STANDALONE_WORKSPACE_ID ? undefined : target,
				host: namedHost,
				report,
			},
			replace: onNewChat,
		});
		const { newChatSending, newChatPageKey } = useUiStore.getState();
		if (onNewChat || onHome) useUiStore.setState((state) => ({ newChatResetNonce: state.newChatResetNonce + 1 }));
		// Home is a new chat page that this move unmounts: a send it is starting must be
		// let go (detach) before it goes, or /new would open on its unresolved launch.
		if (onHome && newChatSending) {
			// A newer request or a move to another page makes this one obsolete (see below).
			handoff.current = waitForHomeHandoff(newChatPageKey, () => {
				handoff.current = null;
				go();
			});
			return;
		}
		go();
	}, [classifying, cloudOffering, cloudProjects, entry, router, navigate, newTaskRequest, queryClient, sharedWorkspaces, waitExpired]);

	const handleCreated = async (sessionId: string) => {
		if (!dialog.projectId) return;
		await refreshAfterCreate(queryClient, sessionId, dialog.hostId);
		void navigate(sessionNavigateTarget(dialog.projectId, sessionId, dialog.hostId));
	};

	return (
		<NewTaskDialog
			open={dialogShown}
			projectId={dialog.projectId}
			hostId={dialog.hostId}
			onProjectChange={(projectId) => setDialog((current) => ({ ...current, projectId }))}
			onCreated={(sessionId) => void handleCreated(sessionId)}
			onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
		/>
	);
}
