import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import { Check, CircleAlert, Loader2 } from "@/components/app-icons";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useAgentReadinessQuery } from "../hooks/useAgentReadinessQuery";
import { MOVE_STEPS, planRefused, useSessionMove } from "../hooks/useSessionMove";

export { moveNeedsPlan } from "../hooks/useSessionMove";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { cloudSessionsQueryKey, useCloudProjectsQuery, workspaceQueryKeyForHost, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { apiErrorException } from "../lib/api-error-exception";
import { unsettledMoveHereKey, useMovedHereStore, useUnfinishedMoveStore, useUnsettledMoveHereStore } from "../lib/move-finish";
import { MoveWarnings } from "./MoveWarnings";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { CloudCpError } from "../lib/cloud-cp";
import { artifactDownloader } from "../lib/move-artifacts";
import { CLOUD_BRANCH_FEATURE, CLOUD_REPOSITORIES_FEATURE, localHarness, MoveError, moveLeftSessionAsItWas, moveSessionHere, stepsReaching, TRANSCRIPT_NOT_CAPTURED, type MoveArtifacts, type MoveHereResult, type MoveStep } from "../lib/move-session";
import { localFileCopyable, localFileFits, localFileSelectionTotals, type MoveLocalFile, type MoveLocalFileLimits } from "../lib/move-local-files";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { gitHubFullName, gitHubRepositoryNameFromFolder } from "../lib/cloud-project-repos";
import { repoKey } from "../lib/repo-key";
import { moveErrorText, withMoveStateText } from "../lib/cloud-move-state";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { formatBytes } from "./ReadOnlyFileView";
import { LAST_CLONE_DESTINATION_KEY } from "./CloneRepositoryDialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { MoveCloudAccess, useMoveSignIn } from "./MoveCloudAccess";
import { MoveIllustration } from "./MoveIllustration";

/** The session the Move to AO Cloud dialog is open for, mounted once in the shell. */
export function MoveSessionDialog() {
	const session = useUiStore((state) => state.moveSessionTarget);
	const close = useUiStore((state) => state.closeMoveSession);
	if (!session) return null;
	return session.cloud ? (
		<MoveHereDialogBody key={session.id} session={session} orgId={session.cloud.orgId} onClose={close} />
	) : (
		<MoveSessionDialogBody key={session.id} session={session} onClose={close} />
	);
}

const STEPS = MOVE_STEPS;

/** git status --short letters, so a deleted file does not read as one that moves; ?? is an untracked file. */
const STATUS_LETTER = { added: "A", modified: "M", deleted: "D" } as const;


function MoveSessionDialogBody({ session, onClose }: { session: WorkspaceSession; onClose: () => void }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const move = useSessionMove(session);
	const { hostLabel, step, steps, result, error, moving, saved, loading, unavailable, access, accessRepos, needsPlan, repoName, repoNames, renamedFolders, project, newProject, branch, target, changes, withheld, transcript, artifacts, copiesArtifacts, artifactsProgress, carriesTranscript, localFiles, localSelected, toggleLocalFile } = move;
	const offering = useCloudOffering();
	const openSettings = useUiStore((state) => state.openGlobalSettings);
	const choosePlan = () => {
		onClose();
		openSettings("billing");
	};

	const start = async () => {
		const moved = await move.start();
		// What did not move as the dialog said stays on screen until the user opens the session.
		if (!moved || moved.completeError || (moved.warnings?.length ?? 0) > 0) return;
		onClose();
		navigateToSession(moved.projectId, moved.sessionId);
		// Say so when the conversation was to move but only the note did.
		showGlobalToast(t("move.done"), carriesTranscript && moved.conversation === "note" ? t("move.doneNote") : undefined, { tone: "success" });
	};

	const openMoved = () => {
		if (!result) return;
		onClose();
		navigateToSession(result.projectId, result.sessionId);
	};

	const signIn = useMoveSignIn();
	const signedOut = access === "sign_in";
	// The move can run: nothing in the way, so the footer offers it.
	const ready = step !== undefined || (!loading && !access && !unavailable);
	const projectName = project?.displayName ?? newProject?.request.displayName ?? "";
	const summaryKey = project
		? carriesTranscript ? "move.summaryExisting" : "move.summaryExistingNote"
		: carriesTranscript ? "move.summaryNew" : "move.summaryNewNote";
	const summary = (
		<span data-testid="move-summary">
			<Trans t={t} i18nKey={summaryKey} values={{ project: projectName }} components={{ project: <span className="font-medium text-settings-label" /> }} />
		</span>
	);
	const untracked = changes.filter((change) => change.untracked);
	// The picture shows the move only while it can happen (or has): not over a reason it can't.
	const pictured = step !== undefined || loading || signedOut || ready;
	const agentWorking = session.activity?.state === "active" || session.activity?.state === "blocked";
	// The picture draws the session's project as the sidebar does: its avatar, or its letter tile.
	const localProjects = useQuery(workspaceQueryOptions);
	const workspace = localProjects.data?.find((candidate) => candidate.id === session.workspaceId);
	const avatarProjects = useMemo(() => (workspace ? [workspace] : []), [workspace]);
	const avatars = useProjectAvatars(avatarProjects);

	return (
		<Dialog open onOpenChange={(open) => !open && !moving && onClose()}>
			<DialogContent
				className={cn(settingsDialogContentClass, "w-[min(420px,calc(100vw-24px))]")}
				data-dialog-layout="confirm"
				data-testid="move-session-dialog"
				showCloseButton={Boolean(result)}
				onEscapeKeyDown={(event) => moving && event.preventDefault()}
				onInteractOutside={(event) => moving && event.preventDefault()}
			>
				{pictured ? (
					<MoveIllustration
						avatarUrl={workspace ? avatars.get(projectAvatarKey(workspace)) : undefined}
						project={projectName || session.workspaceName}
						seed={workspace?.path || session.workspaceId}
						state={result ? "done" : "idle"}
						title={session.title}
						working={agentWorking}
					/>
				) : null}
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-base">{t("move.title")}</DialogTitle>
					<DialogDescription asChild>
						<div className="text-control leading-5 text-settings-muted">
							{step !== undefined ? (
								summary
							) : loading ? (
								<span role="status" className="flex items-center gap-2">
									<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
									{t("move.loading")}
								</span>
							) : signedOut ? (
								signIn.waiting ? t("move.signingIn") : t("move.signedOut")
							) : access ? null : unavailable ? (
								unavailable
							) : saved ? (
								t("move.finishEarlier")
							) : (
								summary
							)}
						</div>
					</DialogDescription>
				</div>
				<div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "gap-2 px-5 pt-0 pb-3 text-control leading-5 empty:hidden")}>
					{step === undefined ? (
						access && !signedOut && !loading ? (
							<MoveCloudAccess access={access} repos={accessRepos} />
						) : ready && !saved ? (
							<MoveNotes
								host={hostLabel}
								agentWorking={agentWorking}
								repositories={repoNames.length > 1 ? repoName : undefined}
								renamedFolders={renamedFolders}
								changes={changes.length}
								untracked={untracked.map((change) => change.path)}
								withheld={withheld}
								artifacts={artifacts}
								copiesArtifacts={copiesArtifacts}
								tooLarge={transcript?.unavailable === "too_large"}
								sidecarTooLarge={carriesTranscript && transcript?.sidecarUnavailable === "too_large"}
							/>
						) : null
					) : null}
					{step === undefined && ready && !saved && !access && localFiles && localFiles.files.length > 0 ? (
						<LocalFilesPicker files={localFiles.files} omitted={localFiles.omitted} limits={localFiles.limits} selected={localSelected} onToggle={toggleLocalFile} />
					) : null}
					{step !== undefined ? (
						<MoveStepList
							steps={steps}
							step={step}
							error={error}
							finished={Boolean(result)}
							lastFailed={Boolean(result?.completeError)}
							artifactsProgress={artifactsProgress}
							label={(candidate) =>
								candidate === "project"
									? t("move.step.project", { repo: repoName })
									: t(`move.step.${candidate as Exclude<MoveStep, "clone" | "project">}`, { branch })}
						/>
					) : null}
					{error ? (
						<div role="alert" className="space-y-1 text-destructive">
							<p>{(error instanceof MoveError && moveErrorText(error.code)) || error.message}</p>
							{error instanceof MoveError && error.pushed ? (
								<p className="text-settings-muted">
									{error.pushed.wip
										? error.pushed.several
											? t("move.failedPushedWipSeveral", { branch: error.pushed.branch })
											: t("move.failedPushedWip", { commit: error.pushed.tip.slice(0, 7), branch: error.pushed.branch })
										: t("move.failedPushed", { branch: error.pushed.branch })}
								</p>
							) : null}
							{moveFailureNote(error, {
								unknown: t("move.failedUnknown"),
								notRolledBack: t("move.failedNotRolledBack"),
								resumed: t("move.failedResumed"),
								rolledBack: t("move.failedRolledBack"),
							})}
						</div>
					) : null}
					{result?.completeError ? (
						<p role="alert" className="text-settings-label">{t("move.completeFailed")}</p>
					) : null}
					<MoveWarnings sessionId={session.id} host={hostLabel} warnings={result?.warnings} />
				</div>
				{/* The buttons sit at the text's 20px inset on the right and bottom too
				    (Interface v2 sets confirm footers to 12px), so the dialog reads even. */}
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1 px-5! pb-5!")}>
					{result ? (
						<Button type="button" variant="primary" onClick={openMoved}>
							{t("move.open")}
						</Button>
					) : (
						<>
							<Button type="button" variant="secondary" onClick={onClose} disabled={moving}>
								{t("confirm.cancel")}
							</Button>
							{signedOut && step === undefined && !loading ? (
								<Button loading={signIn.waiting} loadingLabel={t("cloudSuggest.signingInShort")} type="button" variant="primary" onClick={signIn.start} disabled={signIn.disabled}>
									{t("move.signInShort")}
								</Button>
							) : needsPlan && step === undefined ? (
								<Button type="button" variant="primary" onClick={choosePlan}>
									{t("move.choosePlan")}
								</Button>
							) : ready ? (
								<>
									{/* Cloud refused the session for its plan mid-move: a bigger plan is
									    one way out, and Try again stays, since a slot can free up. */}
									{planRefused(error) && offering.selfServeBilling && !moving ? (
										<Button type="button" variant="secondary" onClick={choosePlan}>
											{t("move.choosePlan")}
										</Button>
									) : null}
									<Button loading={moving} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={!target}>
										{error ? t("move.retry") : t("move.submit")}
									</Button>
								</>
							) : null}
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * What the person should know before a move, each line only when it applies:
 * a working agent stops, uncommitted files are pushed (untracked ones named,
 * to check for secrets), secret env files stay here, artifacts are
 * copied or stay here, what of
 * the conversation can't upload, and that the worktree is removed with its
 * ignored files (unless secret env files keep it here).
 */
function MoveNotes({ host, agentWorking, repositories, renamedFolders, changes, untracked, withheld, artifacts, copiesArtifacts, tooLarge, sidecarTooLarge }: {
	host?: string;
	agentWorking: boolean;
	repositories?: string;
	renamedFolders: { from: string; to: string }[];
	changes: number;
	untracked: string[];
	withheld: string[];
	artifacts?: MoveArtifacts;
	copiesArtifacts: boolean;
	tooLarge: boolean;
	sidecarTooLarge: boolean;
}) {
	const { t } = useTranslation();
	const notes: { key: string; text: string; warning?: boolean; files?: string[] }[] = [];
	if (agentWorking) notes.push({ key: "agent", text: t("move.noteAgentWorking") });
	if (repositories) notes.push({ key: "repositories", text: t("move.noteRepositories", { repos: repositories }) });
	for (const folder of renamedFolders) notes.push({ key: `folder-${folder.from}`, text: t("move.noteRenamedFolder", folder), warning: true });
	if (changes > 0) notes.push({ key: "changes", text: t("move.noteUncommitted", { count: changes }) });
	if (untracked.length > 0) notes.push({ key: "untracked", text: t("move.noteUntracked", { count: untracked.length }), warning: true, files: untracked });
	if (withheld.length > 0) notes.push({ key: "withheld", text: t("move.noteWithheld", { count: withheld.length, file: withheld[0] }) });
	if (artifacts?.files) notes.push({ key: "artifacts", text: t(copiesArtifacts ? "move.noteArtifactsCopied" : host ? "move.noteArtifactsOnHost" : "move.noteArtifacts", { count: artifacts.files, size: formatBytes(artifacts.bytes), host }), warning: !copiesArtifacts });
	if (tooLarge) notes.push({ key: "too-large", text: t("move.noteTooLarge"), warning: true });
	if (sidecarTooLarge) notes.push({ key: "sidecar", text: t("move.sidecarTooLarge"), warning: true });
	// The archive keeps a worktree that still holds files (the withheld ones), so it is removed only when none stay.
	if (withheld.length === 0) notes.push({ key: "worktree", text: t("move.noteWorktreeRemoved") });
	if (notes.length === 0) return null;
	return (
		<ul className="flex flex-col gap-1.5" data-testid="move-notes">
			{notes.map((note) => (
				<li key={note.key} className={note.warning ? "text-warning" : "text-settings-muted"}>
					{note.text}
					{note.files ? (
						<ul className="settings-thin-scrollbar mt-0.5 flex max-h-16 flex-wrap gap-x-2 overflow-y-auto text-caption text-settings-muted" aria-label={t("move.untracked")}>
							{note.files.map((file) => (
								<li key={file} className="break-all">{file}</li>
							))}
						</ul>
					) : null}
				</li>
			))}
		</ul>
	);
}

/**
 * The files outside the repository the session read, changed or named, each
 * with why it was found: the ticked ones are copied once to the Cloud
 * session's artifacts. Secrets and files over the size limit are listed,
 * unticked, with why they stay, and a file that would go past the total limit
 * cannot be ticked until another is unticked.
 */
function LocalFilesPicker({ files, omitted, limits, selected, onToggle }: {
	files: MoveLocalFile[];
	omitted: number;
	limits: MoveLocalFileLimits;
	selected: ReadonlySet<string>;
	onToggle: (path: string, on: boolean) => void;
}) {
	const { t } = useTranslation();
	const totals = localFileSelectionTotals(files, selected);
	const copyable = files.filter(localFileCopyable);
	return (
		<section className="flex flex-col gap-1.5" aria-labelledby="move-local-files-title" data-testid="move-local-files">
			<h3 id="move-local-files-title" className="text-control font-medium text-foreground">{t("move.localFiles")}</h3>
			<p className="text-xs text-muted-foreground">{t("move.localFilesHint")}</p>
			<ul className="settings-thin-scrollbar flex max-h-48 flex-col gap-1 overflow-y-auto">
				{files.map((file) => {
					const checked = selected.has(file.path) && localFileCopyable(file);
					const blocked = !localFileCopyable(file) || (!checked && !localFileFits(file, totals, limits));
					const id = `move-local-file-${file.path}`;
					const why = file.excluded
						? t(`move.localStays.${file.excluded as "secret" | "too_large" | "unreadable" | "invalid_path"}`, { size: formatBytes(limits.fileBytes) })
						: !file.artifactPath
							? t("move.localStays.invalid_path")
							: blocked
								? t("move.localStays.overTotal")
								: undefined;
					return (
						<li key={file.path} className="flex items-start gap-2">
							<Checkbox id={id} className="mt-0.5" checked={checked} disabled={blocked} onCheckedChange={(next) => onToggle(file.path, next === true)} />
							<div className="min-w-0 flex-1">
								<label htmlFor={id} className="block break-all font-mono text-xs text-foreground">{file.displayPath}</label>
								<p className={cn("text-caption", file.excluded ? "text-warning" : "text-muted-foreground")}>
									{t(`move.localUse.${file.use}`)} · {formatBytes(file.size)}
									{why ? ` · ${why}` : null}
								</p>
							</div>
						</li>
					);
				})}
			</ul>
			{omitted > 0 ? <p className="text-caption text-muted-foreground">{t("move.localFilesMore", { number: omitted })}</p> : null}
			{copyable.length > 0 ? (
				<p className="text-caption text-muted-foreground" data-testid="move-local-files-summary">
					{t("move.localFilesSummary", { selected: totals.count, size: formatBytes(totals.bytes), files: limits.files, fileSize: formatBytes(limits.fileBytes), totalSize: formatBytes(limits.totalBytes) })}
				</p>
			) : null}
		</section>
	);
}

/** Says a working agent is stopped by the move; absent while it is idle. */
function AgentRow({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const state = session.activity?.state;
	if (state !== "active" && state !== "blocked") return null;
	return (
		<>
			<dt className="text-settings-muted">{t("move.agent")}</dt>
			<dd className="text-settings-label">{t("move.agentWorking")}</dd>
		</>
	);
}

/** Every uncommitted path, scrolling past a few lines; untracked files, the ones a user may not expect to push, are marked ??. */
function UncommittedList({ changes }: { changes: { path: string; status: keyof typeof STATUS_LETTER; untracked?: boolean }[] }) {
	const { t } = useTranslation();
	if (changes.length === 0) return null;
	const anyUntracked = changes.some((change) => change.untracked);
	return (
		<>
			<ul
				className="settings-thin-scrollbar flex max-h-40 flex-col gap-0.5 overflow-y-auto font-mono text-xs text-settings-muted"
				aria-label={t("move.uncommitted")}
			>
				{changes.map((change) => (
					<li key={change.path} className={cn("break-all", change.untracked && "text-warning")}>
						{change.untracked ? (
							<abbr title={t("move.untracked")} className="no-underline">
								??
							</abbr>
						) : (
							STATUS_LETTER[change.status]
						)}{" "}
						{change.path}
					</li>
				))}
			</ul>
			{anyUntracked ? <p className="text-sm text-warning">{t("move.untrackedNote")}</p> : null}
		</>
	);
}


/** The move's four steps; finished is set once the session runs at its destination. */
/** A few file names for a notice, and that there are more. */
function nameFiles(paths: readonly string[]): string {
	return paths.slice(0, 5).join(", ") + (paths.length > 5 ? ", …" : "");
}

function MoveStepList({ steps = STEPS, step, error, finished, lastFailed, artifactsProgress, label }: {
	steps?: MoveStep[];
	step: MoveStep;
	error?: Error;
	finished: boolean;
	lastFailed: boolean;
	artifactsProgress?: { doneBytes: number; totalBytes: number };
	label: (step: MoveStep) => string;
}) {
	const { t } = useTranslation();
	const current = steps.indexOf(step);
	const stepState = (candidate: MoveStep): "done" | "running" | "failed" | "pending" => {
		const index = steps.indexOf(candidate);
		if (error instanceof MoveError && error.step === candidate) return "failed";
		if (finished && candidate === "complete" && lastFailed) return "failed";
		if (index < current || (finished && index <= current)) return "done";
		return index === current && !error ? "running" : "pending";
	};
	return (
		<ol className="flex flex-col gap-2" aria-live="polite">
			{steps.map((candidate) => {
				const state = stepState(candidate);
				return (
					<li key={candidate} className="flex items-center gap-2.5 text-sm">
						{state === "done" ? (
							<Check className="size-icon-sm text-success" aria-hidden="true" />
						) : state === "running" ? (
							<Loader2 className="size-icon-sm animate-spin text-muted-foreground" aria-hidden="true" />
						) : state === "failed" ? (
							<CircleAlert className="size-icon-sm text-destructive" aria-hidden="true" />
						) : (
							<span className="size-icon-sm" aria-hidden="true" />
						)}
						<span className={state === "pending" ? "text-settings-muted" : "text-settings-label"}>{label(candidate)}</span>
						{candidate === "artifacts" && state === "running" && artifactsProgress?.totalBytes ? (
							// Read out once per step, not at every chunk.
							<span aria-live="off" className="text-settings-muted tabular-nums">
								{t("move.artifactsProgress", { done: formatBytes(artifactsProgress.doneBytes), total: formatBytes(artifactsProgress.totalBytes) })}
							</span>
						) : null}
					</li>
				);
			})}
		</ol>
	);
}

/** Moves an AO Cloud session to a project on this computer. */
function MoveHereDialogBody({ session, orgId, onClose }: { session: WorkspaceSession; orgId: string; onClose: () => void }) {
	const { t, i18n } = useTranslation();
	const queryClient = useQueryClient();
	const navigateToSession = useNavigateToSession();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const { client: cloudClient, baseUrl: cloudBaseUrl, userId } = useCloudCp();
	const offering = useCloudOffering(true, orgId);
	const cloudProjects = useCloudProjectsQuery();
	const localProjects = useQuery(workspaceQueryOptions);
	const readiness = useAgentReadinessQuery();
	const [step, setStep] = useState<MoveStep>();
	const [result, setResult] = useState<MoveHereResult>();
	const [error, setError] = useState<Error>();
	const [chosen, setChosen] = useState<string>();
	const [steps, setSteps] = useState<MoveStep[]>(STEPS);
	const moving = step !== undefined && !result && !error;
	// A move whose import here may have started a session is kept past this
	// dialog, and past a quit, so reopening it finishes that move.
	const hereKey = unsettledMoveHereKey(orgId, session.id);
	const storedHere = useRef(useUnsettledMoveHereStore.getState().moves[hereKey]).current;
	// An import that may have started a session here; an export alone only lends its id.
	const savedHere = storedHere?.projectId ? storedHere : undefined;
	// An export Orchestrator Cloud is still running for this move: Try again waits on it.
	const exportMove = useRef<string | undefined>(storedHere?.exportMoveId);
	// An import of this move got no clear answer: a session may run here, so
	// every later attempt keeps Cloud's agent stopped until it is reconciled.
	// A saved project means an import was sent (onImport saves it just before
	// the request), and nothing settled it: it was saved with the flag, or by
	// a build that saved the flag only after a failed answer. Either way a
	// session may run here, so Cloud's agent stays stopped until Try again
	// reconciles it.
	const importUnsettled = useRef(storedHere?.importUnsettled === true || Boolean(storedHere?.projectId));
	const [exportRunning, setExportRunning] = useState(false);
	const [artifactsProgress, setArtifactsProgress] = useState<{ doneBytes: number; totalBytes: number }>();
	// One move per dialog: Try again reuses its id, so this computer returns
	// the session it already started instead of starting a second one.
	const moveId = useRef(storedHere?.moveId ?? crypto.randomUUID()).current;
	// A project the move cloned, or the one an earlier attempt imported into;
	// Try again moves into it instead of cloning or choosing again.
	const cloned = useRef<string | undefined>(savedHere?.projectId);
	// The folder the New project flow last cloned into, as it defaults to.
	const cloneParent = useRef(window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY) || "~/ao/projects").current;

	const cloudProject = cloudProjects.data?.find((project) => project.id === session.workspaceId);
	const repositoryUrl = cloudProject?.repositoryUrl ?? "";
	const carriesRepositories = offering.features.includes(CLOUD_REPOSITORIES_FEATURE);
	const preview = useQuery({
		queryKey: ["move-here-preview", orgId, session.id, carriesRepositories],
		queryFn: () => cloudClient!.previewSessionMove(orgId, session.id, carriesRepositories ? { repositories: true } : undefined).catch((error: unknown) => {
			throw withMoveStateText(error);
		}),
		enabled: Boolean(cloudClient),
		retry: false,
		gcTime: 0,
	});
	const branch = preview.data?.branch ?? "";
	const repositories = preview.data?.repositories ?? [];
	const several = repositories.length > 1;
	const repoKeys = several ? repositories.map((candidate) => candidate.repoKey) : [repoKey(repositoryUrl)].filter(Boolean);
	const repo = repoKeys.join(" ");
	const repoName = new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(
		several ? repositories.map((candidate) => gitHubFullName(candidate.url) ?? candidate.repoKey) : repoKeys.map((key) => key.split("/").slice(1).join("/")),
	);
	const cloneName = several ? gitHubRepositoryNameFromFolder(cloudProject?.displayName ?? session.workspaceName) : repoName.split("/").at(-1) ?? repoName;
	// Refetched when a project is added here.
	const localProjectIds = (localProjects.data ?? []).map((project) => project.id).sort().join(",");
	const targets = useQuery({
		queryKey: ["move-here-targets", repo, branch, localProjectIds],
		queryFn: async () => {
			const { data, error: failure } = await clientForSessionHost(LOCAL_HOST).GET("/api/v1/sessions/move/targets", {
				params: { query: { repoKey: repoKeys, branch } },
			});
			if (failure || !data) throw apiErrorException(failure, "Could not look for a project here");
			if (several && !data.repositories) throw new AoError("SESSION_MOVE_DAEMON_OUTDATED", t("moveHere.repositoriesNeedUpdate"));
			return data.targets;
		},
		enabled: Boolean(repo && branch) && step === undefined,
		retry: false,
		gcTime: 0,
	});
	const agent = readiness.data?.agents.find((candidate) => candidate.id === localHarness(session.provider));
	// The targets query stops once a move starts; a clone then changes its key, leaving it pending.
	const loading = Boolean(cloudClient) && (preview.isPending || cloudProjects.isPending || (step === undefined && Boolean(repo && branch) && targets.isPending));
	const candidates = targets.data ?? [];
	const target = candidates.find((candidate) => candidate.projectId === chosen) ?? candidates.find((candidate) => !candidate.refusal) ?? candidates[0];
	// No project here has the repository: the move clones it first.
	const cloneInto = !loading && targets.isSuccess && candidates.length === 0 ? cloneParent : undefined;
	const unavailable = !cloudClient
		? t("move.signedOut")
		: loading
			? undefined
			: !offering.features.includes(CLOUD_BRANCH_FEATURE)
				? t("move.cloudNeedsUpdate")
				: preview.error
					? preview.error instanceof CloudCpError && (preview.error.status === 0 || preview.error.status >= 500)
						? t("moveHere.sandboxUnreachable")
						: preview.error.message
					: !repo
						? t("moveHere.noRepository")
						: agent?.effectiveReadiness === "not_ready"
							? t("moveHere.agentNotSetUp", { agent: agent.label })
							: targets.error
								? targets.error.message
								: // Finishing an earlier move replays it here; its own session may hold the branch.
									savedHere
									? undefined
									: target?.refusal?.message;
	// Try again moves into the project the first attempt chose or cloned, so it needs neither.
	const ready = !loading && !unavailable && (step !== undefined || savedHere !== undefined || target !== undefined || cloneInto !== undefined);
	const changes = (preview.data?.changes ?? []).map((change) => (change.repository ? { ...change, path: `${change.repository}/${change.path}` } : change));
	const transcript = ["claude-code", "codex", "opencode", "cursor"].includes(session.provider) ? preview.data?.transcript : undefined;

	const start = async () => {
		if (!ready || !cloudClient) return;
		const projectId = cloned.current ?? target?.projectId;
		if (step === undefined) {
			setSteps([...(projectId ? [] : ["clone" as const]), ...STEPS.flatMap((item) => (item === "import" && preview.data?.artifacts?.files ? ["artifacts" as const, item] : [item]))]);
		}
		setArtifactsProgress(undefined);
		setError(undefined);
		setResult(undefined);
		setExportRunning(false);
		// Keeps what a relaunch needs to finish this move: its id, a running
		// export and the project an import ran in.
		const keep = (change: { projectId?: string; exportMoveId?: string; importUnsettled?: boolean }) => {
			const next = { ...useUnsettledMoveHereStore.getState().moves[hereKey], moveId, ...change };
			useUnsettledMoveHereStore.getState().set(hereKey, next.projectId || next.exportMoveId ? next : undefined);
		};
		try {
			const moved = await moveSessionHere(
				{
					orgId,
					cloudSessionId: session.id,
					...(projectId ? { projectId } : { clone: {
						remoteUrl: several ? repositories[0].url : repositoryUrl, destinationParent: cloneParent, repoKey: repo,
						...(several ? { workspace: { name: cloneName, remoteUrls: repositories.slice(1).map((candidate) => candidate.url) } } : {}),
					} }),
					...(several ? { repositories: true } : {}),
					moveId,
					expectTranscript: Boolean(preview.data?.transcript),
					cloudKeepsArtifacts: offering.artifacts || Boolean(preview.data?.artifacts),
					...(exportMove.current ? { exportMoveId: exportMove.current } : {}),
					...(branch ? { branch } : {}),
					...(importUnsettled.current ? { importUnsettled: true } : {}),
					settings: {
						autoReview: session.autoReviewEnabled ?? false,
						terminateOnPrMerge: session.terminateOnPrMerge ?? (session.kind !== "orchestrator"),
						autoInjectReview: session.autoInjectReview ?? false,
						autoInjectCI: session.autoInjectCI ?? false,
					},
				},
				{
					daemon: clientForSessionHost(LOCAL_HOST),
					cloud: cloudClient,
					onStep: (next) => {
						setSteps((current) => stepsReaching(current, next));
						setStep(next);
					},
					downloadArtifacts: artifactDownloader({ baseUrl: cloudBaseUrl, orgId, account: userId, sessionId: session.id, moveId, onProgress: setArtifactsProgress }),
					onCloned: (id) => {
						cloned.current = id;
					},
					// Saved before the request goes out, so a crash or reload while it
					// runs still reopens as unsettled. A definitive answer clears it.
					onImport: (projectId) => keep({ projectId, importUnsettled: true }),
					onImportUnsettled: () => {
						importUnsettled.current = true;
						keep({ importUnsettled: true });
					},
					onExportMove: (id) => {
						exportMove.current = id;
						keep({ exportMoveId: id });
						if (!id) setExportRunning(false);
					},
					onExportRunning: () => setExportRunning(true),
				},
			);
			useUnsettledMoveHereStore.getState().set(hereKey, undefined);
			// The Cloud copy's card links here once it reads as moved away.
			useMovedHereStore.getState().record(orgId, session.id, { projectId: moved.projectId, sessionId: moved.sessionId });
			if (moved.deleteError) {
				// The session runs here; deleting the Cloud copy is retried until it lands.
				useUnfinishedMoveStore.getState().add({
					kind: "delete-cloud", orgId, cloudSessionId: session.id, accountId: userId, ...(moved.exportMoveId ? { exportMoveId: moved.exportMoveId } : {}),
				});
				setResult(moved);
				return;
			}
			onClose();
			navigateToSession(moved.projectId, moved.sessionId);
			const body = [t("moveHere.doneBody", { title: session.title, project: target?.name ?? cloneName }), ...(moved.copyInUse ? [t("moveHere.keptInUse")] : moved.keptInCloud ? [t("moveHere.doneKeptInCloud")] : []),
				...(moved.artifactsLeft ? [t("moveHere.artifactsLeft", { count: moved.artifactsLeft.files, size: formatBytes(moved.artifactsLeft.bytes) }), nameFiles(moved.artifactsLeft.paths ?? [])] : []),
				...(moved.artifactsUnconfirmed ? [t("moveHere.artifactsUnconfirmed")] : []),
				...(moved.artifactsUnlisted ? [t("moveHere.artifactsUnlisted")] : []),
				...moved.warnings];
			// Files that are only in Cloud are said until the person has read it.
			showGlobalToast(t("moveHere.done"), body.join(" "), { tone: "success", ...(moved.artifactsLeft || moved.artifactsUnconfirmed || moved.artifactsUnlisted ? { durationMs: 0, dismissible: true } : {}) });
		} catch (failure) {
			// Kept only while the import here may have started a session, or
			// Orchestrator Cloud may still be running the export.
			const unsettled = failure instanceof MoveError && (failure.step === "import" || failure.step === "export") && failure.followUp !== undefined;
			if (!unsettled) useUnsettledMoveHereStore.getState().set(hereKey, undefined);
			setExportRunning(false);
			setError(failure instanceof Error ? failure : new AoError("SESSION_MOVE_FAILED", String(failure)));
		} finally {
			void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(LOCAL_HOST) });
			void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
		}
	};

	const openMoved = () => {
		if (!result) return;
		onClose();
		navigateToSession(result.projectId, result.sessionId);
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !moving && onClose()}>
			<DialogContent
				className={settingsDialogContentClass}
				data-testid="move-here-dialog"
				showCloseButton={Boolean(result)}
				onEscapeKeyDown={(event) => moving && event.preventDefault()}
				onInteractOutside={(event) => moving && event.preventDefault()}
			>
				<div className={cn(settingsDialogHeaderClass, "py-4")}>
					<DialogTitle>{t("moveHere.title", { title: session.title })}</DialogTitle>
				</div>
				<div className={cn(settingsDialogBodyClass, "gap-3 pt-4")}>
					{step === undefined ? (
						loading ? (
							<p role="status" className="flex items-center gap-2 text-sm text-settings-muted">
								<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
								{t("move.loading")}
							</p>
						) : (
							<>
								{preview.data ? (
									<dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
										<dt className="text-settings-muted">{t("move.branch")}</dt>
										<dd className="min-w-0 truncate font-mono text-settings-label">{branch}</dd>
										{savedHere ? null : target ? (
											<>
												<dt className="self-center text-settings-muted">{t("moveHere.project")}</dt>
												<dd className="min-w-0">
													{candidates.length > 1 ? (
														<Select value={target.projectId} onValueChange={setChosen}>
															<SelectTrigger size="sm" className="w-full text-control" aria-label={t("moveHere.project")}>
																<SelectValue />
															</SelectTrigger>
															<SelectContent position="popper" side="bottom" align="start" sideOffset={4} className="max-h-64">
																{candidates.map((candidate) => (
																	<SelectItem key={candidate.projectId} value={candidate.projectId}>
																		{candidate.name} <span className="text-settings-muted">{homePath(candidate.path)}</span>
																	</SelectItem>
																))}
															</SelectContent>
														</Select>
													) : (
														<span className="flex min-w-0 gap-2">
															<span className="truncate text-settings-label">{target.name}</span>
															<span className="truncate text-settings-muted">{homePath(target.path)}</span>
														</span>
													)}
												</dd>
											</>
										) : cloneInto ? (
											<>
												<dt className="text-settings-muted">{t("moveHere.project")}</dt>
												<dd className="flex min-w-0 gap-2">
													<span className="truncate text-settings-label">{cloneName}</span>
													<span className="truncate text-settings-muted">{t("moveHere.cloneInto", { path: homePath(cloneParent) })}</span>
												</dd>
											</>
										) : null}
										{several ? (
											<>
												<dt className="text-settings-muted">{t("moveHere.repositories")}</dt>
												<dd className="min-w-0 break-words text-settings-label">{repoName}</dd>
											</>
										) : null}
										<dt className="text-settings-muted">{t("move.conversation")}</dt>
										<dd className="text-settings-label">
											{transcript && transcript.bytes > 0
												? transcript.subagents
													? t("move.conversationTranscriptSubagents", { count: transcript.subagents, size: formatBytes(transcript.bytes) })
													: t("move.conversationTranscript", { size: formatBytes(transcript.bytes) })
												: t("move.conversationNote")}
										</dd>
										{preview.data.artifacts?.files ? (
											<>
												<dt className="text-settings-muted">{t("move.artifacts")}</dt>
												<dd className="text-settings-label">{t("move.artifactFiles", { count: preview.data.artifacts.files, size: formatBytes(preview.data.artifacts.bytes) })}</dd>
											</>
										) : null}
										{ready ? (
											<>
												<AgentRow session={session} />
												<dt className="text-settings-muted">{t("move.uncommitted")}</dt>
												<dd className="text-settings-label">{changes.length || t("move.uncommittedNone")}</dd>
											</>
										) : null}
									</dl>
								) : null}
								{unavailable ? (
									<p className="text-sm text-settings-muted">{unavailable}</p>
								) : savedHere ? (
									<p className="text-sm text-settings-muted">{t("moveHere.finishEarlier")}</p>
								) : (
									<>
										<UncommittedList changes={changes} />
										<p className="text-sm text-settings-muted">
											{changes.length > 0 ? t(several ? "moveHere.consequenceSeveral" : "moveHere.consequence", { branch }) : t("moveHere.consequenceClean", { branch })}
										</p>
									</>
								)}
							</>
						)
					) : (
						<MoveStepList
							steps={steps}
							step={step}
							error={error}
							finished={Boolean(result)}
							lastFailed={Boolean(result?.deleteError)}
							artifactsProgress={artifactsProgress}
							label={(candidate) =>
								candidate === "export"
									? t("move.step.export", { branch })
									: candidate === "clone"
										? t("moveHere.step.clone", { repo: repoName, path: homePath(cloneParent) })
										: candidate === "artifacts"
											? t("move.step.artifacts")
											: t(`moveHere.step.${candidate as Exclude<MoveStep, "artifacts" | "clone" | "export" | "project">}`)}
						/>
					)}
					{exportRunning && moving ? (
						<p role="status" className="text-sm text-settings-muted">{t("moveHere.exportRunning", { branch })}</p>
					) : null}
					{error ? (
						<div role="alert" className="space-y-1 text-sm text-destructive">
							<p>{(error instanceof MoveError && moveErrorText(error.code)) || error.message}</p>
							{error instanceof MoveError && error.code === TRANSCRIPT_NOT_CAPTURED ? (
								<p className="text-settings-label">{t("moveHere.transcriptNotCaptured")}</p>
							) : null}
							{error instanceof MoveError && error.mayBePushed ? (
								<p className="text-settings-label">{t("moveHere.exportMayBePushed", { branch: error.mayBePushed })}</p>
							) : null}
							{error instanceof MoveError && error.pushed ? (
								<p className="text-settings-muted">
									{error.pushed.wip
										? error.pushed.several
											? t("move.failedPushedWipSeveral", { branch: error.pushed.branch })
											: t("moveHere.failedPushedWip", { commit: error.pushed.tip.slice(0, 7), branch: error.pushed.branch })
										: t("move.failedPushed", { branch: error.pushed.branch })}
								</p>
							) : null}
							{error instanceof MoveError && (error.step === "clone" || moveLeftSessionAsItWas(error)) ? (
								<p className="text-settings-muted">{t("moveHere.failedClone")}</p>
							) : (
								moveFailureNote(error, {
									unknown: t("moveHere.failedUnknown"),
									notRolledBack: t("moveHere.failedNotRestarted"),
									// A session in Chat starts its agent with its next message: the move
									// let go of, it takes messages again.
									resumed: session.mode === "chat" ? t("moveHere.failedChatContinues") : t("moveHere.failedRestarted"),
									rolledBack: session.mode === "chat" ? t("moveHere.failedChatContinues") : t("moveHere.failedRestarted"),
								})
							)}
						</div>
					) : null}
					{result?.deleteError ? (
						<p role="alert" className="text-sm text-settings-label">{t("moveHere.deleteFailed", { title: session.title })}</p>
					) : null}
				</div>
				<div className={cn(settingsDialogFooterClass, "py-4")}>
					{result ? (
						<Button type="button" variant="primary" onClick={openMoved}>
							{t("move.open")}
						</Button>
					) : (
						<>
							<Button type="button" variant="secondary" onClick={onClose} disabled={moving}>
								{t("confirm.cancel")}
							</Button>
							<Button loading={moving} loadingLabel={t("move.moving")} type="button" variant="primary" onClick={() => void start()} disabled={!ready}>
								{error ? t("move.retry") : t("moveHere.submit")}
							</Button>
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * The line under a failed move's error that says where the session stands.
 * Nothing is claimed for a failure that is not a MoveError, and a MoveError
 * whose message already says what to do (Try again finishes the move, or
 * check the session) gets no line that could contradict it.
 */
function moveFailureNote(error: Error, notes: { unknown: string; notRolledBack: string; resumed: string; rolledBack: string }) {
	const note = !(error instanceof MoveError)
		? notes.unknown
		: error.followUp
			? undefined
			: !error.rolledBack
				? notes.notRolledBack
				: error.pushed
					? notes.resumed
					: notes.rolledBack;
	return note ? <p className="text-settings-muted">{note}</p> : null;
}

function homePath(path: string): string {
	return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}
