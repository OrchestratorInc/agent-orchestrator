import { useCallback, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Archive, ArrowRightLeft, Cloud, Code2, Coffee, Copy, ExternalLink, GitBranch, GitFork, Laptop, Link, LogOut, Pencil, Pin, PinOff, Play } from "@/components/app-icons";
import type { OpenTarget } from "../../shared/editor-handoff";
import { resumeAgentOnOpen, useCanResumeAgent } from "../hooks/useCanResumeAgent";
import { useCanMoveSessionHere } from "../hooks/useCanMoveSessionHere";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { conversationQueryKey } from "../hooks/useConversation";
import { editorHandoffErrorMessage, useEditorHandoffState, useOpenSessionTarget } from "../hooks/useEditorHandoff";
import { useMoveSession, useMoveTargets } from "../hooks/useMoveSession";
import { KEEP_AWAKE_MINUTES, keptAwake, useKeepSessionAwake } from "../hooks/useKeepSessionAwake";
import { usePinSession, useUnpinSession } from "../hooks/usePinSession";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { moveKey, useMoveStore } from "../lib/move-runner";
import { isBotSession } from "../lib/bots";
import { canMoveToCloud } from "../lib/cloud-suggestions/hooks";
import { KEEP_AWAKE_FEATURE } from "../lib/cloud-offering";
import { useLeaveShareSupported } from "../lib/leave-share";
import { sessionBranchPresentation } from "../lib/session-branch";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, primaryPR, sessionIsActive, STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../types/workspace";
import { MenuEntries, type MenuEntry } from "./menu-model";
import { OpenTargetIcon } from "./OpenTargetIcon";
import { useForkSessionFromMenu, useSessionForkOptions, useSessionForkSupported } from "./SessionForkControls";

/** Copy from a menu, which has no inline place to confirm the copy. */
export function useCopyToClipboard() {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	return useCallback(
		(text: string) => {
			void aoBridge.clipboard.writeText(text).then(
				() => showGlobalToast(t("shell.copied")),
				() => showGlobalToast(t("shell.copyFailed"), undefined, "error"),
			);
		},
		[showGlobalToast, t],
	);
}

export type SessionMenuOptions = {
	/** Absent where the session cannot be archived from here. */
	onArchive?: () => void;
	/** Absent where the title is not editable here; the row shows disabled. */
	onRename?: () => void;
	/** Key hint for the rename row, where a focused trigger takes one. */
	renameShortcut?: string;
	/** Surface-specific rows placed just above Archive (the sidebar's folder rows). */
	beforeArchive?: MenuEntry[];
};

/**
 * A session's actions as menu entries: open in and copy path, rename and pin,
 * resume, PR and branch links, then archive. Call it from menu content, which
 * Radix mounts only while open, so the lookups run on demand rather than once
 * per sidebar row. An absent session yields no entries.
 */
export function useSessionMenuEntries(session: WorkspaceSession | undefined, { onArchive, onRename, renameShortcut, beforeArchive }: SessionMenuOptions = {}): MenuEntry[] {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const copyToClipboard = useCopyToClipboard();
	const { mutate: pinSession } = usePinSession();
	const { mutate: unpinSession } = useUnpinSession();
	const developerMode = useUiStore((state) => state.developerMode);
	const canMoveToHost = developerMode && session && sessionIsActive(session) && !session.cloud && !session.movedTo && !session.moveStarted &&
		!isOrchestratorSession(session) && !isBotSession(session) && session.workspaceId && session.workspaceId !== STANDALONE_WORKSPACE_ID;
	const { targets: moveTargets } = useMoveTargets(canMoveToHost ? session : undefined, { cachedOnly: true });
	const move = useMoveSession(canMoveToHost ? session : undefined);
	const movePhase = useMoveStore((state) => (session ? state.moves[moveKey(session.hostId, session.id)]?.phase : undefined));
	// A local worker whose agent exited and that is not switching interfaces;
	// orchestrators and remote sessions resume elsewhere, so they skip the check.
	const canResume = useCanResumeAgent(!session || session.hostId || isOrchestratorSession(session) ? undefined : session);
	// Remote and Cloud sessions have no local workspace for Electron to hand off.
	const hasLocalWorkspace = Boolean(session && !session.hostId && !session.cloud);
	const workspaceEntries = useSessionWorkspaceEntries(hasLocalWorkspace ? session : undefined);
	const forkSession = useForkSessionFromMenu();
	// A daemon, or a Cloud control plane that offers forks, says whether this
	// session can be forked, and why not.
	const forkable = useSessionForkSupported(session);
	const forkOptions = useSessionForkOptions(session, forkable);
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	// Sessions move between this computer and Orchestrator Cloud, so only they read this daemon's settings.
	const { cloudEnabled } = useCloudGate(Boolean(session && !session.hostId));
	// Only the person who started a Cloud session may move it, and only once
	// its organization's Cloud can push a session's branch.
	const canMoveHere = useCanMoveSessionHere(session);
	const leaveSupported = useLeaveShareSupported();
	const keepAwakeOffering = useCloudOffering(Boolean(session?.cloud), session?.cloud?.orgId);
	const { mutate: keepAwake } = useKeepSessionAwake();
	if (!session) return [];

	const branch = sessionBranchPresentation(session).branch;
	const showBranch = Boolean(branch) && !isOrchestratorSession(session) && branch !== `session/${session.id}`;
	const pr = primaryPR(session);
	// Rename and pin go to whoever owns the session: its daemon, or the control
	// plane for a Cloud session. A session shared from another organization is
	// the sharer's to name and lists outside this sidebar's pins.
	const canRenameAndPin = !session.cloud?.shared;
	const resume = () => {
		void resumeAgentOnOpen(session.id)
			.catch((error: unknown) => {
				showGlobalToast(t("inspector.resumeAgent"), error instanceof Error ? error.message : undefined, "error");
			})
			.finally(() => {
				void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) });
				void queryClient.invalidateQueries({ queryKey: conversationQueryKey(session.id) });
			});
	};
	const openPullRequest = (url: string, title: string) => {
		aoBridge.app.openExternal(url).catch((error: unknown) => {
			showGlobalToast(title, error instanceof Error ? error.message : undefined, "error");
		});
	};

	const entries: MenuEntry[] = [...workspaceEntries, { kind: "separator", id: "session-workspace-sep" }];
	if (canRenameAndPin) {
		entries.push(
			{
				kind: "item",
				id: "session-rename",
				ariaLabel: t("shell.renameSession", { title: session.title }),
				disabled: !onRename,
				icon: <Pencil aria-hidden="true" />,
				label: t("shell.rename"),
				onSelect: onRename,
				shortcut: renameShortcut,
				accelerator: "r",
			},
			{
				kind: "item",
				id: "session-pin",
				icon: session.isPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />,
				label: session.isPinned ? t("shell.unpinSession") : t("shell.pinSession"),
				onSelect: () => (session.isPinned ? unpinSession(session) : pinSession(session)),
				accelerator: "p",
			},
		);
	}
	// Keep awake holds an active Cloud session's sandbox from its idle pause
	// for a while, where its control plane offers it.
	if (session.cloud && sessionIsActive(session) && keepAwakeOffering.features.includes(KEEP_AWAKE_FEATURE)) {
		const awake = keptAwake(session);
		entries.push({
			kind: "item",
			id: "session-keep-awake",
			icon: <Coffee aria-hidden="true" />,
			label: awake ? t("shell.stopKeepingAwake") : t("shell.keepAwake"),
			onSelect: () => keepAwake({ session, minutes: awake ? null : KEEP_AWAKE_MINUTES }),
		});
	}
	if (canResume) {
		entries.push({ kind: "item", id: "session-resume", icon: <Play aria-hidden="true" />, label: t("command.resumeAgent"), onSelect: resume });
	}
	// Forks at the latest finished turn; terminal sessions have no turn rows,
	// so this is their way to fork. A session that can't be forked shows the
	// item disabled, with the reason as its tooltip: a line under it would
	// widen the fixed-width menu.
	if (forkable) {
		const refused = forkOptions.data && !forkOptions.data.allowed ? forkOptions.data : undefined;
		entries.push({
			kind: "item",
			id: "session-fork",
			icon: <GitFork aria-hidden="true" />,
			label: t("sessionFork.forkSession"),
			disabled: Boolean(refused),
			title: refused?.refusal?.message,
			onSelect: () => forkSession(session),
			accelerator: "f",
		});
	}
	const destinations: MenuEntry[] = [];
	const running = movePhase === "waiting" || movePhase === "moving";
	if (cloudEnabled && canMoveToCloud(session)) {
		destinations.push({
			kind: "item", id: "session-move-to-cloud", icon: <Cloud aria-hidden="true" />,
			label: developerMode ? t("remote.aoCloud") : t("move.menuItem"), disabled: running, onSelect: () => openMoveSession(session),
		});
	}
	if (canMoveHere) {
		destinations.push({
			kind: "item", id: "session-move-here", icon: <Laptop aria-hidden="true" />,
			label: developerMode ? t("remote.thisComputer") : t("moveHere.menuItem"), onSelect: () => openMoveSession(session),
		});
	}
	if (move && moveTargets.length) {
		if (destinations.length) destinations.push({ kind: "separator", id: "session-move-hosts-sep" });
		for (const target of moveTargets) {
			destinations.push({
				kind: "item",
				id: `session-move-${target.hostId}-${target.projectId}`,
				icon: <Laptop aria-hidden="true" />,
				label: target.label,
				description: target.projectName,
				disabled: running,
				onSelect: () => move.choose(target),
			});
		}
	}
	if (!developerMode) {
		entries.push(...destinations);
	} else if (destinations.length) {
		entries.push({
			kind: "submenu",
			id: "session-move",
			icon: <ArrowRightLeft aria-hidden="true" />,
			label: t("moveSession.menu"),
			items: destinations,
		});
	}
	entries.push({ kind: "separator", id: "session-links-sep" });
	if (pr) {
		entries.push(
			{
				kind: "item",
				id: "session-open-pr",
				icon: <ExternalLink aria-hidden="true" />,
				label: t("command.openPr", { number: pr.number }),
				onSelect: () => openPullRequest(pr.url, t("command.openPr", { number: pr.number })),
				accelerator: "o",
			},
			{
				kind: "item",
				id: "session-copy-pr",
				icon: <Copy aria-hidden="true" />,
				label: t("command.copyPrUrl", { number: pr.number }),
				onSelect: () => copyToClipboard(pr.url),
			},
		);
	}
	if (showBranch && branch) {
		entries.push({ kind: "item", id: "session-copy-branch", icon: <GitBranch aria-hidden="true" />, label: t("command.copyBranch"), onSelect: () => copyToClipboard(branch), accelerator: "b" });
	}
	const webLink = session?.url;
	if (webLink) {
		entries.push({ kind: "item", id: "session-copy-link", icon: <Link aria-hidden="true" />, label: t("command.copySessionLink"), onSelect: () => copyToClipboard(webLink) });
	}
	if (beforeArchive) entries.push(...beforeArchive);
	if (onArchive) {
		entries.push(
			{ kind: "separator", id: "session-archive-sep" },
			{ kind: "item", id: "session-archive", icon: <Archive aria-hidden="true" />, label: t("shell.archiveSession"), onSelect: onArchive, accelerator: "a" },
		);
	}
	// A session another organization shared with this person on its own can be
	// left; one reached through its whole project's share is left with the
	// project. Like removing a project, leaving takes no menu letter.
	const leaveOrg = session.cloud?.shared && session.cloud.sharedOnItsOwn ? session.cloud.orgId : undefined;
	if (leaveOrg && leaveSupported) {
		entries.push(
			{ kind: "separator", id: "session-leave-sep" },
			{
				kind: "item",
				id: "session-leave",
				icon: <LogOut aria-hidden="true" />,
				label: t("share.leaveSession"),
				destructive: true,
				onSelect: () => useUiStore.getState().openLeaveShare({
					kind: "session",
					orgId: leaveOrg,
					projectId: session.workspaceId,
					sessionId: session.id,
					name: session.title,
				}),
			},
		);
	}
	return entries;
}

/** The sidebar and board rows' menu: a session's entries in the surrounding menu. */
export function SessionContextMenuItems({ session, ...options }: SessionMenuOptions & { session: WorkspaceSession }) {
	return <MenuEntries entries={useSessionMenuEntries(session, options)} />;
}

/** Open in the default editor, or any other detected target from its submenu,
 *  and copy the worktree path via Electron's editor handoff. The editor row
 *  holds its place while the lookup runs so the menu does not jump when it
 *  resolves. No session, no lookup and no entries. */
function useSessionWorkspaceEntries(session: WorkspaceSession | undefined): MenuEntry[] {
	const { t } = useTranslation();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// An empty id leaves the query disabled.
	const handoff = useEditorHandoffState(session?.id ?? "", {
		sessionCreatedAt: session?.createdAt,
		sessionTerminated: session?.isTerminated,
	});
	const { data: state, isPending } = handoff;
	const refreshedTargets = useRef(false);
	const open = useOpenSessionTarget();
	if (!session) return [];
	const targets = state?.workspaceAvailable ? state.targets : [];
	const preferred = targets.find((target) => target.kind === "editor" && target.id === state?.preferredEditorId);
	// The default editor leads the submenu; the file manager and terminals follow.
	const editors = targets.filter((target) => target.kind === "editor" && target !== preferred);
	const editorTargets = preferred ? [preferred, ...editors] : editors;
	const otherTargets = targets.filter((target) => target.kind !== "editor");
	// The menu unmounts as soon as an item is picked, so report failure from the
	// promise rather than from mutate callbacks that only run while mounted.
	const launch = (target: OpenTarget) => {
		open.mutateAsync({ sessionId: session.id, projectId: session.workspaceId, targetId: target.id }).catch((error: unknown) => {
			showGlobalToast(t("editor.openInTarget", { name: target.name }), error instanceof Error ? error.message : undefined, "error");
		});
	};
	const copyPath = () => {
		aoBridge.editorHandoff.copyWorkspacePath(session.id).then(
			() => showGlobalToast(t("shortcut.sessionPathCopied")),
			(error: unknown) =>
				showGlobalToast(t("shortcut.sessionPathCopyFailed"), editorHandoffErrorMessage(error) ?? undefined, "error"),
		);
	};
	const targetEntry = (target: OpenTarget): MenuEntry => ({
		kind: "item",
		id: `open-in-${target.id}`,
		icon: <OpenTargetIcon target={target} />,
		label: target.name,
		onSelect: () => launch(target),
	});
	const entries: MenuEntry[] = [];
	if (isPending) {
		entries.push({ kind: "item", id: "open-in-pending", disabled: true, icon: <Code2 aria-hidden="true" />, label: t("editor.preparingWorkspace") });
	} else if (targets.length > 0) {
		// Opening the submenu is all this row does, so it names no single target;
		// the default editor leads the list.
		entries.push({
			kind: "submenu",
			id: "open-in",
			icon: <OpenTargetIcon target={preferred} />,
			label: t("editor.openIn"),
			items: [...editorTargets.map(targetEntry), { kind: "separator", id: "open-in-sep" }, ...otherTargets.map(targetEntry)],
			onOpenChange: (isOpen) => {
				// Like the topbar menu, look for newly installed terminals, once per menu.
				if (!isOpen || refreshedTargets.current) return;
				refreshedTargets.current = true;
				void handoff.refreshTargets().catch(() => undefined);
			},
		});
	}
	if (state?.workspaceAvailable !== false) {
		entries.push({ kind: "item", id: "copy-workspace-path", icon: <Copy aria-hidden="true" />, label: t("editor.copyPath"), onSelect: copyPath, accelerator: "c" });
	}
	return entries;
}
