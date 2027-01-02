import { useWorkerLabels } from "./WorkerLabelContext";
import { type ReactElement, useCallback, useContext, useEffect, useId, useState, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { sessionArchiveDeletedFiles, sessionDeliverables, sessionsArchivedWith, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { isArchivedSession } from "../lib/standalone-archive";
import { archivePublishedCheck, type PublishedCheck } from "../lib/unpublish-artifacts";
import { usePublishedLinkCount } from "../hooks/usePublishedLinkCount";
import { useSettings } from "../hooks/useSettings";
import { useHostShareLinks } from "./ShareArtifactPopover";
import { ConfirmDialog } from "./ConfirmDialog";
import { Checkbox } from "./ui/checkbox";

export type SessionArchiveChoice = {
	deleteArtifacts: boolean;
	/** For the live sessions it started: move them up to its parent, or archive them too. */
	children?: "reparent" | "archive";
};

/**
 * How many live sessions descend from `session` in its own project (the only
 * ones the daemon settles), and its parent's title, from this computer's
 * cached sessions. A remote or cloud session offers no choice.
 */
function useLiveDescendants(session?: WorkspaceSession): { count: number; parentTitle?: string } {
	const queryClient = useContext(QueryClientContext);
	// Followed while the confirm is open, so a session that arrives meanwhile is
	// counted; this re-renders only when the sessions themselves change.
	const subscribe = useCallback((notify: () => void) => queryClient?.getQueryCache().subscribe(notify) ?? (() => {}), [queryClient]);
	const workspaces = useSyncExternalStore(subscribe, () => queryClient?.getQueryData<WorkspaceSummary[]>(workspaceQueryKey));
	if (!session || session.hostId || session.cloud || !queryClient) return { count: 0 };
	const all = (workspaces ?? []).flatMap((workspace) => workspace.sessions);
	const project = all.filter((candidate) => candidate.workspaceId === session.workspaceId);
	// Archived sessions are walked through but not counted, so a live session
	// under one is still offered the choice.
	const gone = sessionsArchivedWith(project, session.id, true);
	const count = project.filter((candidate) => candidate.id !== session.id && gone.has(candidate.id) && !isArchivedSession(candidate)).length;
	const parentTitle = session.parentSessionId ? all.find((candidate) => candidate.id === session.parentSessionId)?.title : undefined;
	return { count, parentTitle };
}

// Archiving is reversible — the session moves to the board's Archive section and
// can be restored from there — so this reuses the shared confirm modal without
// the destructive red fill rather than the old inline popover, which read like a
// delete prompt. Callers keep driving `open` themselves: the trigger is rendered
// as-is so repeated taps re-open the confirm instead of toggling it shut.
//
// Put a tooltip inside `trigger`, never around this component: a portal stays a
// React child, so the confirm's focus would open the tooltip above it, and the
// tooltip would take Escape.
//
// A session with artifact files also offers an unchecked "Delete N
// artifacts" box. Checking it turns Confirm destructive, since the delete
// cannot be undone and a restored session comes back without the files. It
// says how many are published: their links stop working with the files.
export function SessionArchiveDialog(props: {
	onConfirm: (choice: SessionArchiveChoice) => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	session?: WorkspaceSession;
	/** Omitted when a shortcut, not a visible control, opens the confirm. */
	trigger?: ReactElement;
}) {
	// Defer mounting the modal + artifact queries until the confirm is actually
	// opened; keep `trigger` at a stable tree position so its DOM node is never
	// remounted (which would break useRestoreFocusOnClose).
	const [mounted, setMounted] = useState(props.open);
	if (props.open && !mounted) setMounted(true);
	return (
		<>
			{props.trigger}
			{mounted ? <SessionArchiveDialogModal {...props} /> : null}
		</>
	);
}

function SessionArchiveDialogModal({
	onConfirm,
	onOpenChange,
	open,
	session,
}: {
	onConfirm: (choice: SessionArchiveChoice) => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	session?: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels();
	const checkboxId = useId();
	const childrenCheckboxId = useId();
	const [archiveChildren, setArchiveChildren] = useState(false);
	// Ticking the box agrees to the files listed then; when a refresh changes them, it clears.
	const [agreedFiles, setAgreedFiles] = useState<string>();
	const deletedFiles = session ? sessionArchiveDeletedFiles(session) : [];
	const listedFiles = JSON.stringify(deletedFiles.map(({ path, id, deleteToken }) => [path, id ?? "", deleteToken ?? ""].join("\0")).sort());
	if (agreedFiles !== undefined && agreedFiles !== listedFiles) setAgreedFiles(undefined);
	const deleteArtifacts = agreedFiles === listedFiles;
	// Every open starts from keeping the artifacts and moving the sessions it started up.
	useEffect(() => {
		if (open) {
			setAgreedFiles(undefined);
			setArchiveChildren(false);
		}
	}, [open]);
	const descendants = useLiveDescendants(session);
	// A cloud session's teardown is restorable too — the control plane keeps its
	// conversation and work so it can be re-provisioned later.
	const isCloud = session?.cloud !== undefined;
	const body = isCloud ? t("archive.bodyCloud") : t("archive.body");
	// Counted as every list shows them: registered files, a bundle as one. A
	// daemon that deletes the whole folder takes its other files too, so they
	// are mentioned.
	const deliverables = session ? sessionDeliverables(session) : [];
	const artifactCount = deliverables.length;
	const otherFiles = deletedFiles.length > deliverables.reduce((sum, artifact) => sum + (artifact.bundle?.fileCount ?? 1), 0);
	const published = archivePublishedCheck(session);
	const deleting = artifactCount > 0 && deleteArtifacts;
	return (
		<ConfirmDialog
				confirmAriaLabel={t(workerLabels ? "worker.archive" : "archive.confirmAria")}
				confirmLabel={t("confirm.confirm")}
				description={body}
				destructive={deleting}
				onConfirm={() => onConfirm({ deleteArtifacts: deleting, ...(descendants.count > 0 ? { children: archiveChildren ? "archive" : "reparent" } : {}) })}
				onOpenChange={onOpenChange}
				open={open}
				title={t(workerLabels ? "worker.archiveDialog" : "archive.dialog")}
			>
				{artifactCount > 0 ? (
					<div className="flex items-start gap-2">
						<Checkbox
							id={checkboxId}
							className="mt-0.5"
							checked={deleteArtifacts}
							onCheckedChange={(next) => setAgreedFiles(next === true ? listedFiles : undefined)}
						/>
						<div className="min-w-0 text-control leading-5">
							<label htmlFor={checkboxId} className="text-foreground">
								{t("archive.deleteArtifacts", { count: artifactCount })}
							</label>
							<p className="text-settings-muted">
								{t("archive.deleteArtifactsHint", { count: artifactCount })}
								{otherFiles ? ` ${t("archive.deleteArtifactsFiles")}` : null}
								{session?.hostId ? <HostPublishedNote session={session} /> : published.lookup.length > 0 ? <LookedUpPublishedNote check={published} /> : <PublishedNote count={published.known} />}
							</p>
						</div>
					</div>
				) : null}
				{descendants.count > 0 ? (
					<div className="flex items-start gap-2">
						<Checkbox
							id={childrenCheckboxId}
							className="mt-0.5"
							checked={archiveChildren}
							onCheckedChange={(next) => setArchiveChildren(next === true)}
						/>
						<div className="min-w-0 text-control leading-5">
							<label htmlFor={childrenCheckboxId} className="text-foreground">
								{t("archive.archiveChildren", { count: descendants.count })}
							</label>
							<p className="text-settings-muted">
								{descendants.parentTitle ? t("archive.childrenMoveUp", { parent: descendants.parentTitle }) : t("archive.childrenStay")}
							</p>
						</div>
					</div>
				) : null}
			</ConfirmDialog>
	);
}

function PublishedNote({ count }: { count: number }) {
	const { t } = useTranslation();
	return count > 0 ? <>{` ${t("archive.deleteArtifactsPublished", { count })}`}</> : null;
}

/**
 * The note for a cloud session, whose files' links are recorded on this
 * computer only and so are looked up; mounted only then, while the confirm is open.
 */
function LookedUpPublishedNote({ check }: { check: PublishedCheck }) {
	const baseUrl = useSettings().settings?.cloudControlPlaneUrl ?? "";
	return <PublishedNote count={usePublishedLinkCount(baseUrl, check, true)} />;
}

/** The note for a remote host's session, whose links only this computer's host links name. */
function HostPublishedNote({ session }: { session: WorkspaceSession }) {
	return <PublishedNote count={archivePublishedCheck(session, useHostShareLinks()).known} />;
}
