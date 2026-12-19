import { Cloud, FolderOpen, Laptop, LoaderCircle, Plus, XIcon } from "@/components/app-icons";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { type CloneProgress, usePreparedClone } from "../../hooks/usePreparedClone";
import { checkRepo, isRepoFolderRefusal } from "../../hooks/useRepoSetup";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorCode, apiErrorMessage } from "../../lib/api-client";
import { botRepoCandidates } from "../../lib/bot-setup";
import { aoBridge } from "../../lib/bridge";
import { gitHubFullNameFromRemote, repositoryOwner } from "../../lib/cloud-folder-upload";
import { ORCHESTRATORS_FEATURE } from "../../lib/cloud-offering";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { cn } from "../../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { BotRepoSetupQueue, type BotRepoToSetUp } from "../bots/BotRepoSetup";
import { cloudRepoAccount, useCloudRepoSources } from "../bots/CloudRepoSources";
import { LAST_CLONE_DESTINATION_KEY, clonePhaseKeys, joinCloneDestination, repositoryNameFromGitUrl } from "../CloneRepositoryDialog";
import { GitHubIcon } from "../GitHubIcon";
import { projectTileColor } from "../ProjectIcon";
import { SearchablePicker } from "../SearchablePicker";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { Spinner } from "../ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { OnboardingDialog } from "./OnboardingDialog";

/** A repo the orchestrator will coordinate: a folder (or, in Cloud, a GitHub URL) and its name. */
export type PickedRepo = { path: string; name: string };
/** A repo added in the pop-up: a folder on this computer, or a link cloned when Continue is pressed (`path` once cloned). */
type AddedRepo = { key: string; name: string; path?: string; clone?: { url: string; parent: string } };
/** The repos step's picks, kept while Back visits the earlier steps. `localPicked` is unset until a row is ticked. */
export type RepoDraft = { cloud: boolean; localPicked?: string[]; added?: AddedRepo[]; cloudPicked: string[] };

const DEFAULT_CLONE_PARENT = "~/ao/projects";

function lastCloneParent(): string {
	try {
		return window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY) || DEFAULT_CLONE_PARENT;
	} catch {
		return DEFAULT_CLONE_PARENT;
	}
}

function baseName(path: string) {
	return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

function homeShort(path: string) {
	return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function RepoTile({ children, className }: { children: ReactNode; className?: string }) {
	return <span aria-hidden="true" className={cn("flex size-8.5 shrink-0 items-center justify-center rounded-md text-sm font-semibold", className)}>{children}</span>;
}

function LetterTile({ seed, name }: { seed: string; name: string }) {
	return <RepoTile className={cn("text-foreground", projectTileColor(seed))}>{name.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?"}</RepoTile>;
}

function GitHubTile() {
	return <RepoTile className="bg-muted text-muted-foreground"><GitHubIcon className="size-icon-sm" /></RepoTile>;
}

/** One repo: its tile, name and where it is, ticked to coordinate it; while it clones or uploads, a spinner and what is happening. */
function RepoRow({ tile, name, detail, mono, busy, warning, checked, onToggle }: {
	tile: ReactNode;
	name: string;
	detail: string;
	mono?: boolean;
	busy?: boolean;
	warning?: string;
	checked?: boolean;
	onToggle?: (checked: boolean) => void;
}) {
	return (
		<div className="flex min-h-13.5 items-center gap-3.5 rounded-md px-3" data-repo-row={name}>
			{busy ? <RepoTile className="bg-success/15 text-success"><LoaderCircle className="size-icon-sm animate-spin motion-reduce:animate-none" /></RepoTile> : tile}
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-control font-medium text-foreground">{name}</span>
				<span className={cn("truncate text-xs", warning ? "text-error" : "text-muted-foreground", mono && !busy && !warning && "font-mono", busy && "chat-working-shimmer")} role={busy ? "status" : undefined}>
					{warning ?? detail}
				</span>
			</span>
			{busy || !onToggle ? null : <Checkbox checked={checked} aria-label={name} onCheckedChange={(value) => onToggle(value === true)} />}
		</div>
	);
}

function AddAnotherRow({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
	const { t } = useTranslation();
	return (
		<Pressable disabled={disabled} onClick={onClick} className="flex min-h-12.5 items-center gap-3.5 rounded-md px-3 text-left hover:bg-interactive-hover disabled:opacity-50">
			<RepoTile className="border border-dashed border-border-strong text-muted-foreground"><Plus className="size-icon-sm" /></RepoTile>
			<span className="text-control font-medium text-foreground">{t("projectBots.create.addAnother")}</span>
		</Pressable>
	);
}

function OrDivider() {
	const { t } = useTranslation();
	return (
		<div className="flex items-center gap-2.5 text-xs text-muted-foreground" aria-hidden="true">
			<span className="h-px flex-1 bg-border" />
			{t("common.or")}
			<span className="h-px flex-1 bg-border" />
		</div>
	);
}

/** Add another, open: a link to clone (on this computer) or a repository to search (in Cloud), or a local folder. */
function AddPanel({ children, onCancel, onFolder, folderDisabled }: { children: ReactNode; onCancel: () => void; onFolder: () => void; folderDisabled?: boolean }) {
	const { t } = useTranslation();
	return (
		<div className="my-1 flex animate-in fade-in-0 duration-moderate flex-col gap-2.5 rounded-md border border-border bg-popover p-3 motion-reduce:animate-none" data-repo-add-panel="">
			<div className="flex items-center gap-2">
				<div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
				<Button variant="quiet" size="icon" aria-label={t("createProject.cancel")} onClick={onCancel}>
					<XIcon aria-hidden="true" className="size-icon-md" />
				</Button>
			</div>
			<OrDivider />
			<Button variant="secondary" disabled={folderDisabled} onClick={onFolder}>
				<FolderOpen aria-hidden="true" />
				{t("bots.repos.openFolder")}
			</Button>
		</div>
	);
}

/**
 * The New orchestrator pop-up's last step: which repos it coordinates, with
 * where its agents work as a toggle on top. On this computer it offers the
 * local projects, a link to clone and a local folder; in Cloud, after signing
 * in, the repositories its GitHub App grants and a folder to upload. Links
 * clone, in their rows, when Continue is pressed; then `onCreate` makes it.
 */
export function NewOrchestratorRepos({ draft, onDraft, look, creating, error, onBack, onClose, onCreate }: {
	draft: RepoDraft;
	onDraft: (draft: RepoDraft) => void;
	look: string;
	creating: boolean;
	error?: string;
	onBack: () => void;
	onClose: () => void;
	onCreate: (cloud: boolean, repos: readonly PickedRepo[]) => Promise<void>;
}) {
	const { t } = useTranslation();
	const { cloudEnabled, loading: cloudLoading } = useCloudGate();
	const offering = useCloudOffering();
	const session = useCloudSession();
	const cloudOrgId = offering.org?.id;
	const cloudOrchestrators = cloudEnabled && offering.ready && Boolean(cloudOrgId) && offering.features.includes(ORCHESTRATORS_FEATURE);
	const cloud = draft.cloud;
	const latest = useRef(draft);
	latest.current = draft;
	const update = (patch: Partial<RepoDraft>) => onDraft({ ...latest.current, ...patch });

	const [adding, setAdding] = useState(false);
	const [url, setUrl] = useState("");
	const [urlError, setUrlError] = useState<string>();
	const [cloneParent, setCloneParent] = useState(lastCloneParent);
	// What each row is doing while Continue clones it, or why it can't join.
	const [rowStatus, setRowStatus] = useState<Record<string, string>>({});
	const [blocked, setBlocked] = useState<Record<string, string>>({});
	const [working, setWorking] = useState(false);
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const [stepError, setStepError] = useState<string>();
	const [signInStarted, setSignInStarted] = useState(false);
	const clone = usePreparedClone();
	useEffect(() => setAdding(false), [cloud]);
	useEffect(() => {
		if (session.status === "authenticated") setSignInStarted(false);
	}, [session.status]);

	// This computer's projects as folders to suggest; never a folder Orchestrator owns.
	const { data: workspaces = [] } = useWorkspaceQuery();
	const candidates = useMemo(
		() => botRepoCandidates(
			[],
			workspaces
				.filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path && !workspace.rootManaged)
				.map((workspace) => ({ path: workspace.path, name: workspace.name })),
		),
		[workspaces],
	);
	const added = draft.added ?? [];
	// The first suggestion starts ticked, until a row is ticked or unticked.
	const localPicked = draft.localPicked ?? candidates.slice(0, 1).map((repo) => repo.path);
	const localRows = [
		...candidates.map((repo) => ({ key: repo.path, name: repo.name, path: repo.path as string | undefined, clone: undefined as AddedRepo["clone"] })),
		...added.filter((repo) => !candidates.some((candidate) => candidate.path === repo.key)).map((repo) => ({ key: repo.key, name: repo.name, path: repo.path, clone: repo.clone })),
	];

	const checkFolder = (path: string) => {
		void checkRepo(path).then(
			() => setBlocked(({ [path]: _cleared, ...rest }) => rest),
			(err: unknown) => {
				if (isRepoFolderRefusal(apiErrorCode(err))) setBlocked((now) => ({ ...now, [path]: apiErrorMessage(err, t("bots.repos.addFailed")) }));
			},
		);
	};
	const toggleLocal = (key: string, on: boolean) => {
		update({ localPicked: on ? [...localPicked.filter((item) => item !== key), key] : localPicked.filter((item) => item !== key) });
		if (on && !key.startsWith("clone:")) checkFolder(key);
	};
	const addLocal = (repo: AddedRepo) => {
		update({
			added: added.some((item) => item.key === repo.key) || candidates.some((item) => item.path === repo.key) ? added : [...added, repo],
			localPicked: localPicked.includes(repo.key) ? localPicked : [...localPicked, repo.key],
		});
		setAdding(false);
	};
	const repoName = repositoryNameFromGitUrl(url.trim());
	const addClone = () => {
		const link = url.trim();
		if (!repoName) {
			setUrlError(t("createProject.cloneInvalidUrl"));
			return;
		}
		addLocal({ key: `clone:${link}`, name: repoName, clone: { url: link, parent: cloneParent } });
		setUrl("");
		setUrlError(undefined);
	};
	const openLocalFolder = async () => {
		const path = await aoBridge.app.chooseDirectory({ title: t("orchestratorView.chooseRepoFolder") });
		if (!path) return;
		addLocal({ key: path, name: baseName(path), path });
		checkFolder(path);
	};

	const sources = useCloudRepoSources({
		cloudOrgId,
		enabled: cloud && cloudOrchestrators,
		existing: draft.cloudPicked,
		progressInRow: true,
		onRepo: (repoUrl) => {
			if (!latest.current.cloudPicked.includes(repoUrl)) update({ cloudPicked: [...latest.current.cloudPicked, repoUrl] });
		},
	});
	// Every repo of a cloud orchestrator comes through one GitHub account: the first picked one's.
	const cloudAccount = cloudRepoAccount(draft.cloudPicked);
	const otherAccount = (repoUrl: string) => {
		const fullName = gitHubFullNameFromRemote(repoUrl);
		return Boolean(cloudAccount && fullName && repositoryOwner(fullName).toLowerCase() !== cloudAccount) ? t("projectBots.cloudRepos.otherAccountWarning", { account: cloudAccount }) : undefined;
	};

	const busy = working || creating;
	const cloudState = !cloud ? "local" : session.status !== "authenticated" ? "signIn" : !offering.ready ? "loading" : cloudOrchestrators ? "ready" : "upgrade";
	const canMake = cloudState === "local" || cloudState === "ready";
	const pickedLocalRows = localRows.filter((row) => localPicked.includes(row.key));
	const pickedBlocked = cloud ? draft.cloudPicked.some((repoUrl) => otherAccount(repoUrl)) : pickedLocalRows.some((row) => row.path && blocked[row.path]);
	const nothingPicked = cloud ? draft.cloudPicked.length === 0 : pickedLocalRows.length === 0;

	const cloneRow = async (row: (typeof localRows)[number]): Promise<string | undefined> => {
		if (row.path || !row.clone) return row.path;
		const { url: link, parent } = row.clone;
		const label = (progress: CloneProgress | null) => (progress?.phase ? t(clonePhaseKeys[progress.phase]) : t("bots.setup.clone.cloning", { name: row.name }));
		setRowStatus((now) => ({ ...now, [row.key]: label(null) }));
		try {
			const controller = new AbortController();
			const check = await clone.checkDestination({ remoteUrl: link, destinationParent: parent }, controller.signal);
			let path = check.path;
			if (check.exists && !check.canUseExisting) throw new Error(t("createProject.cloneDestinationConflict", { path: check.path }));
			if (!check.exists) {
				const prepared = await clone.prepare(link, parent, (progress) => setRowStatus((now) => ({ ...now, [row.key]: label(progress) })));
				// Keep the checkout and drop Orchestrator's claim to clean it up: it now belongs to the orchestrator.
				await clone.cleanup();
				path = prepared.path;
				try {
					window.localStorage.setItem(LAST_CLONE_DESTINATION_KEY, parent);
				} catch {
					// Only the next default folder is lost.
				}
			}
			const now = latest.current;
			update({ added: (now.added ?? []).map((item) => (item.key === row.key ? { ...item, path } : item)) });
			return path;
		} finally {
			setRowStatus(({ [row.key]: _done, ...rest }) => rest);
		}
	};

	const continueRepos = async () => {
		setStepError(undefined);
		if (cloud) {
			const granted = sources.granted;
			await onCreate(true, draft.cloudPicked.map((repoUrl) => ({ path: repoUrl, name: granted.find((repo) => repo.url === repoUrl)?.fullName ?? baseName(repoUrl) })));
			return;
		}
		setWorking(true);
		const picked: PickedRepo[] = [];
		let pending: BotRepoToSetUp[] = [];
		try {
			for (const row of pickedLocalRows) {
				const path = await cloneRow(row);
				if (path) picked.push({ path, name: row.name });
			}
			// A folder joins only once it's a Git repo on a remote: those that aren't are set up first.
			const checks = await Promise.all(picked.map(async (repo) => ({ path: repo.path, check: await checkRepo(repo.path) })));
			pending = checks.filter((item) => !item.check.ready);
		} catch (err) {
			setStepError(apiErrorMessage(err, t("bots.repos.cloneFailed")));
			return;
		} finally {
			setWorking(false);
		}
		if (pending.length) {
			setToSetUp(pending);
			return;
		}
		await onCreate(false, picked);
	};

	const signInCard = (
		<div className="mt-3.5 flex flex-col gap-3 rounded-lg bg-muted p-4" data-cloud-sign-in="">
			<p className="text-sm text-muted-foreground">{t("createProject.cloudSignInPrompt")}</p>
			<Button
				variant="primary"
				size="lg"
				loading={signInStarted}
				loadingLabel={t("cloudSuggest.signingInShort")}
				disabled={session.status === "loading"}
				onClick={() => {
					noteSignInSource("onboarding");
					setSignInStarted(true);
					session.signIn();
				}}
			>
				{t("shell.signInToAOCloud")}
			</Button>
			{signInStarted ? <p className="text-center text-xs text-muted-foreground" aria-live="polite">{t("cloudSuggest.signingIn")}</p> : null}
		</div>
	);

	const upgradeCard = (
		<div className="mt-3.5 flex flex-col gap-3 rounded-lg bg-muted p-4" data-cloud-upgrade="">
			<p className="text-sm text-muted-foreground">{t("projectBots.create.cloudUpgrade")}</p>
			<Button
				variant="primary"
				size="lg"
				onClick={() => {
					onClose();
					openCloudUpgrade("plan_refusal");
				}}
			>
				{t("cloud.planLimit.upgrade")}
			</Button>
		</div>
	);

	let list: ReactNode;
	if (cloud) {
		const progress = sources.progress;
		list = (
			<>
				{draft.cloudPicked.map((repoUrl) => {
					const fullName = sources.granted.find((repo) => repo.url === repoUrl)?.fullName ?? gitHubFullNameFromRemote(repoUrl) ?? repoUrl;
					return (
						<RepoRow
							key={repoUrl}
							tile={<GitHubTile />}
							name={fullName.split("/").pop() ?? fullName}
							detail={fullName}
							mono
							warning={otherAccount(repoUrl)}
							checked
							onToggle={(on) => {
								if (!on) update({ cloudPicked: draft.cloudPicked.filter((item) => item !== repoUrl) });
							}}
						/>
					);
				})}
				{progress ? <RepoRow tile={null} name={progress.folder} detail={progress.text} busy /> : null}
				{sources.connected ? null : (
					<div className="flex min-h-14.5 items-center gap-3.5 px-3">
						<GitHubTile />
						<span className="flex-1 text-control font-medium text-foreground">{t("report.github")}</span>
						<Button variant="primary" size="sm" disabled={sources.connecting} onClick={sources.connect}>
							{t("projectBots.cloudRepos.connectGitHub")}
						</Button>
					</div>
				)}
				{adding ? (
					<AddPanel
						onCancel={() => setAdding(false)}
						folderDisabled={sources.busy}
						onFolder={() => {
							setAdding(false);
							sources.openFolder();
						}}
					>
						{sources.connected ? (
							<SearchablePicker
								ariaLabel={t("cloudRepos.selectAdditional")}
								placeholder={t("createProject.searchRepositories")}
								searchPlaceholder={t("createProject.searchRepositories")}
								value=""
								defaultOpen
								className="w-full"
								options={sources.granted.filter((repo) => !draft.cloudPicked.includes(repo.url)).map((repo) => ({ value: repo.url, label: repo.fullName, private: repo.isPrivate }))}
								onChange={(repoUrl) => {
									if (!repoUrl) return;
									update({ cloudPicked: [...draft.cloudPicked, repoUrl] });
									setAdding(false);
								}}
							/>
						) : null}
					</AddPanel>
				) : (
					<AddAnotherRow disabled={busy || sources.busy} onClick={() => setAdding(true)} />
				)}
			</>
		);
	} else {
		list = (
			<>
				{localRows.map((row) => {
					const status = rowStatus[row.key];
					return (
						<RepoRow
							key={row.key}
							tile={row.clone && !row.path ? <GitHubTile /> : <LetterTile seed={row.path ?? row.key} name={row.name} />}
							name={row.name}
							detail={status ?? (row.path ? homeShort(row.path) : row.clone?.url ?? "")}
							mono={!status}
							busy={Boolean(status)}
							warning={row.path && localPicked.includes(row.key) ? blocked[row.path] : undefined}
							checked={localPicked.includes(row.key)}
							onToggle={busy ? undefined : (on) => toggleLocal(row.key, on)}
						/>
					);
				})}
				{adding ? (
					<AddPanel onCancel={() => setAdding(false)} onFolder={() => void openLocalFolder()}>
						<Input
							aria-label={t("createProject.cloneRepositoryUrl")}
							placeholder={t("createProject.cloneRepositoryUrlPlaceholder")}
							value={url}
							autoFocus
							maxLength={4096}
							aria-invalid={urlError ? true : undefined}
							onChange={(event) => {
								setUrl(event.target.value);
								setUrlError(undefined);
							}}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									addClone();
								}
							}}
						/>
						<Button variant="primary" disabled={!url.trim()} onClick={addClone}>
							{t("createProject.clone")}
						</Button>
					</AddPanel>
				) : (
					<AddAnotherRow disabled={busy} onClick={() => setAdding(true)} />
				)}
			</>
		);
	}

	const clonePath = adding && !cloud && repoName ? (
		<div className="-mt-1 mb-1 flex items-center gap-2.5 px-1">
			<p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("bots.setup.clone.folderHint", { path: joinCloneDestination(cloneParent, repoName) })}</p>
			<Button
				variant="secondary"
				size="xs"
				onClick={() => {
					void aoBridge.app.chooseDirectory({ title: t("bots.repos.chooseFolder") }).then((chosen) => {
						if (chosen) setCloneParent(chosen);
					});
				}}
			>
				{t("bots.setup.clone.otherFolder")}
			</Button>
		</div>
	) : null;

	const shownError = stepError ?? error ?? urlError;
	return (
		<OnboardingDialog step="repos" onBack={busy ? undefined : onBack} onClose={onClose}>
			<h2 className="text-heading-sm font-semibold text-foreground">{t("bots.setup.reposQuestion")}</h2>
			<p className="mt-0.5 text-sm text-muted-foreground">{t("bots.setup.pickMore")}</p>
			{cloudEnabled || cloudLoading ? (
				<Tabs value={cloud ? "cloud" : "local"} onValueChange={(value) => !busy && update({ cloud: value === "cloud" })}>
					<TabsList variant="segmented" aria-label={t("projectBots.create.placementQuestion")} className="mt-4 grid w-full grid-cols-2">
						<TabsTrigger value="local" disabled={busy}>
							<Laptop aria-hidden="true" className="size-icon-sm" />
							{t("createProject.placementLocal")}
						</TabsTrigger>
						<TabsTrigger value="cloud" disabled={busy}>
							<Cloud aria-hidden="true" className="size-icon-sm" />
							{t("createProject.placementCloud")}
						</TabsTrigger>
					</TabsList>
				</Tabs>
			) : null}
			{toSetUp ? (
				<div className="mt-3.5">
					<BotRepoSetupQueue
						items={toSetUp}
						look={look}
						onReady={() => {
							setToSetUp(undefined);
							void onCreate(false, pickedLocalRows.flatMap((row) => (row.path ? [{ path: row.path, name: row.name }] : [])));
						}}
						onPickOther={(path) => {
							setToSetUp(undefined);
							update({ localPicked: localPicked.filter((key) => localRows.find((row) => row.key === key)?.path !== path) });
						}}
					/>
				</div>
			) : cloudState === "signIn" ? (
				signInCard
			) : cloudState === "upgrade" ? (
				upgradeCard
			) : cloudState === "loading" ? (
				<div className="mt-3.5 flex justify-center py-6"><Spinner /></div>
			) : cloud && sources.asking ? (
				<div className="mt-3.5">{sources.element}</div>
			) : (
				<>
					<div role="group" aria-label={t("bots.setup.reposQuestion")} className="mt-3.5 flex flex-col rounded-lg border border-border bg-input/50 p-1.5">
						{list}
					</div>
					{clonePath}
					{cloud && sources.element ? <div className="mt-2">{sources.element}</div> : null}
				</>
			)}
			{shownError ? <p role="alert" className="mt-3 text-sm text-error">{shownError}</p> : null}
			{toSetUp ? null : (
				<div className="mt-auto flex gap-2.5 pt-4.5">
					<Button variant="quiet" size="lg" className="mr-auto" disabled={busy || !canMake} onClick={() => void onCreate(cloud, [])}>
						{t("bots.setup.later")}
					</Button>
					{canMake ? (
						<Button variant="primary" size="lg" className="min-w-35" loading={busy} disabled={busy || nothingPicked || pickedBlocked || (cloud && sources.busy)} onClick={() => void continueRepos()}>
							{t("bots.setup.continue")}
						</Button>
					) : null}
				</div>
			)}
		</OnboardingDialog>
	);
}
