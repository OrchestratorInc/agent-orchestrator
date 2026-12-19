import { Cloud, FolderOpen, GitFork, Laptop, LoaderCircle, Search, XIcon } from "@/components/app-icons";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { projectAvatarKey, useProjectAvatars } from "../../hooks/useProjectAvatars";
import { type CloneProgress, usePreparedClone } from "../../hooks/usePreparedClone";
import { checkRepo, isRepoFolderRefusal } from "../../hooks/useRepoSetup";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorCode, apiErrorMessage } from "../../lib/api-client";
import { botRepoCandidates } from "../../lib/bot-setup";
import { aoBridge } from "../../lib/bridge";
import { gitHubFullNameFromRemote, repositoryOwner } from "../../lib/cloud-folder-upload";
import { ORCHESTRATORS_FEATURE, cloudMeQueryKey } from "../../lib/cloud-offering";
import { queryClient } from "../../lib/query-client";
import { repositoryOwnerAvatar } from "../../lib/repository-avatar";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { cn } from "../../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { BotRepoSetupQueue, type BotRepoToSetUp } from "../bots/BotRepoSetup";
import { cloudRepoAccount, useCloudRepoSources } from "../bots/CloudRepoSources";
import { LAST_CLONE_DESTINATION_KEY, clonePhaseKeys, joinCloneDestination, repositoryNameFromGitUrl } from "../CloneRepositoryDialog";
import { GitHubIcon } from "../GitHubIcon";
import { ProjectIcon } from "../ProjectIcon";
import { SearchablePicker } from "../SearchablePicker";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Pressable } from "../ui/pressable";
import { Spinner } from "../ui/spinner";
import { OnboardingBack, OnboardingDialog, PreviewMascot } from "./OnboardingDialog";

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

/** The 20px slot a row's avatar or icon sits in, as the sidebar's project rows draw it. */
function RepoSlot({ children }: { children: ReactNode }) {
	return <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">{children}</span>;
}

/** A repo's owner avatar, or its letter tile while it loads and when there is none. */
function RepoAvatar({ seed, name, avatarUrl }: { seed: string; name: string; avatarUrl?: string }) {
	return <RepoSlot><ProjectIcon avatarUrl={avatarUrl} className="size-5" expanded={false} name={name} seed={seed} /></RepoSlot>;
}

function remoteAvatar(url: string) {
	return repositoryOwnerAvatar(url)?.url;
}

const REPO_ROW_CLASS = "flex min-h-9 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-control";

/** One repo: its avatar, name and where it is. The whole row ticks it; while it clones or uploads, a spinner and what is happening. */
function RepoRow({ tile, name, detail, busy, warning, checked, onToggle }: {
	tile: ReactNode;
	name: string;
	detail: string;
	busy?: boolean;
	warning?: string;
	checked?: boolean;
	onToggle?: (checked: boolean) => void;
}) {
	const toggleable = !busy && Boolean(onToggle);
	const body = (
		<>
			{busy ? <RepoSlot><LoaderCircle className="size-icon-sm animate-spin text-success motion-reduce:animate-none" /></RepoSlot> : tile}
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className="shrink-0 font-medium text-foreground">{name}</span>
				<span className={cn("min-w-0 truncate", warning ? "text-error" : "text-muted-foreground", busy && "chat-working-shimmer")} role={busy ? "status" : undefined}>
					{warning ?? detail}
				</span>
			</span>
			{toggleable ? <Checkbox checked={checked} aria-label={name} onCheckedChange={(value) => onToggle?.(value === true)} /> : null}
		</>
	);
	return toggleable ? (
		<label className={cn(REPO_ROW_CLASS, "hover:bg-interactive-hover")} data-repo-row={name}>{body}</label>
	) : (
		<div className={REPO_ROW_CLASS} data-repo-row={name}>{body}</div>
	);
}

/** An action at the end of the list, drawn as a row: a bare muted icon and what it does. */
function AddRow({ icon, label, disabled, onClick }: { icon: ReactNode; label: string; disabled?: boolean; onClick: () => void }) {
	return (
		<Pressable disabled={disabled} onClick={onClick} className={cn(REPO_ROW_CLASS, "text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:opacity-50")}>
			<RepoSlot>{icon}</RepoSlot>
			<span>{label}</span>
		</Pressable>
	);
}

/** Where its agents work: this computer or Cloud, as a segmented switch. */
function PlaceCards({ cloud, disabled, onCloud }: { cloud: boolean; disabled?: boolean; onCloud: (cloud: boolean) => void }) {
	const { t } = useTranslation();
	const segment = (value: boolean, Icon: typeof Laptop, label: string) => (
		<RadioGroupPrimitive.Item
			value={value ? "cloud" : "local"}
			className="inline-flex h-7 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[calc(var(--radius-control)-2px)] px-2.5 text-control font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=checked]:bg-secondary data-[state=checked]:text-foreground"
		>
			<Icon aria-hidden="true" className="size-icon-sm" />
			{label}
		</RadioGroupPrimitive.Item>
	);
	return (
		<RadioGroupPrimitive.Root
			value={cloud ? "cloud" : "local"}
			onValueChange={(next) => onCloud(next === "cloud")}
			disabled={disabled}
			aria-label={t("projectBots.create.placementQuestion")}
			className="flex w-full items-center gap-0.5 rounded-(--radius-control) bg-interactive-active p-0.5"
		>
			{segment(false, Laptop, t("createProject.placementLocal"))}
			{segment(true, Cloud, t("createProject.placementCloud"))}
		</RadioGroupPrimitive.Root>
	);
}

/** A Cloud step that comes before the repos (sign in, or a plan with orchestrators): one centred block on a quiet fill. */
function CloudGate({ text, children }: { text: string; children: ReactNode }) {
	return (
		<div className="mt-3 flex flex-col items-center rounded-lg bg-interactive-hover px-6 py-6 text-center">
			<Cloud aria-hidden="true" className="size-icon-lg text-muted-foreground" />
			<p className="mt-3 mb-4 max-w-85 text-sm text-muted-foreground">{text}</p>
			{children}
		</div>
	);
}

const SHOWN_CHIPS = 4;

/** The preview on the repos step: the orchestrator, its name and the repos it will coordinate. */
function ReposPreview({ name, look, picked }: { name: string; look: string; picked: readonly string[] }) {
	const { t } = useTranslation();
	return (
		<>
			<PreviewMascot look={look} />
			<h3 className="mt-5 mb-3.5 w-full truncate px-2 py-1 text-subtitle font-semibold text-foreground">{name.trim() || "…"}</h3>
			<div className="flex flex-wrap justify-center gap-1.5">
				{picked.slice(0, SHOWN_CHIPS).map((repo) => <span key={repo} className="rounded-sm bg-interactive-hover px-2 py-0.5 text-xs text-foreground">{repo}</span>)}
				{picked.length > SHOWN_CHIPS ? <span className="px-2 py-0.5 text-xs text-muted-foreground">{t("projectBots.create.moreRepos", { n: picked.length - SHOWN_CHIPS })}</span> : null}
			</div>
		</>
	);
}

/** Past this many repos the list gets a filter and scrolls inside its card. */
const LONG_LIST = 6;

/**
 * The New orchestrator pop-up's last step: which repos it coordinates, with
 * where its agents work as a toggle on top. On this computer it offers the
 * local projects, a link to clone and a local folder; in Cloud, after signing
 * in, the repositories its GitHub App grants and a folder to upload. Links
 * clone, in their rows, when Continue is pressed; then `onCreate` makes it.
 */
export function NewOrchestratorRepos({ draft, onDraft, name, look, creating, made, error, onBack, onClose, onCreate }: {
	draft: RepoDraft;
	onDraft: (draft: RepoDraft) => void;
	name: string;
	look: string;
	creating: boolean;
	/** Where an earlier Continue already made it, before its repos failed to join: it stays there, as named. */
	made?: { cloud: boolean };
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
	const cloudOrg = useCloudOrg(draft.cloud);
	const cloudOrchestrators = cloudEnabled && offering.ready && Boolean(cloudOrgId) && offering.features.includes(ORCHESTRATORS_FEATURE);
	const cloud = draft.cloud;
	const latest = useRef(draft);
	latest.current = draft;
	const update = (patch: Partial<RepoDraft>) => onDraft({ ...latest.current, ...patch });

	const [adding, setAdding] = useState(false);
	const [url, setUrl] = useState("");
	const [query, setQuery] = useState("");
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

	// Every one of this computer's projects, as folders to pick; never a folder Orchestrator owns.
	const { data: workspaces = [] } = useWorkspaceQuery();
	const localProjects = useMemo(
		() => workspaces.filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path && !workspace.rootManaged),
		[workspaces],
	);
	const candidates = useMemo(
		() => botRepoCandidates([], localProjects.map((workspace) => ({ path: workspace.path, name: workspace.name })), Number.POSITIVE_INFINITY),
		[localProjects],
	);
	// Each project's owner avatar, as the sidebar draws it.
	const avatars = useProjectAvatars(localProjects);
	const avatarByPath = new Map(localProjects.map((workspace) => [workspace.path, avatars.get(projectAvatarKey(workspace))]));
	const added = draft.added ?? [];
	// The first suggestion starts ticked, until a row is ticked or unticked.
	const localPicked = draft.localPicked ?? candidates.slice(0, 1).map((repo) => repo.path);
	const localRows = [
		...candidates.map((repo) => ({ key: repo.path, name: repo.name, path: repo.path as string | undefined, clone: undefined as AddedRepo["clone"] })),
		...added.filter((repo) => !candidates.some((candidate) => candidate.path === repo.key)).map((repo) => ({ key: repo.key, name: repo.name, path: repo.path, clone: repo.clone })),
	];

	// Only the latest check of a folder may mark it blocked or clear it: an older answer arriving late is dropped.
	const checkSeq = useRef<Record<string, number>>({});
	const checkFolder = (path: string) => {
		const seq = (checkSeq.current[path] ?? 0) + 1;
		checkSeq.current[path] = seq;
		const latest = () => checkSeq.current[path] === seq;
		void checkRepo(path).then(
			() => {
				if (latest()) setBlocked(({ [path]: _cleared, ...rest }) => rest);
			},
			(err: unknown) => {
				if (latest() && isRepoFolderRefusal(apiErrorCode(err))) setBlocked((now) => ({ ...now, [path]: apiErrorMessage(err, t("bots.repos.addFailed")) }));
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
	// Signed in, the organization and its offering load after: until they do, a plan with orchestrators is not known to be missing.
	// A failed lookup is not a missing plan: it asks to retry, never to upgrade.
	const offeringFailed = offering.ready && (offering.isError || (!cloudOrgId && Boolean(cloudOrg.error)));
	const offeringLoading = !offering.ready || offering.isLoading || !cloudOrgId;
	const cloudState = !cloud ? "local" : session.status !== "authenticated" ? "signIn" : offeringFailed ? "error" : offeringLoading ? "loading" : cloudOrchestrators ? "ready" : "upgrade";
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
			// An earlier Continue cloned it but could not keep the checkout: keep that one now instead of cloning again.
			const owned = clone.matches({ remoteUrl: link, destinationParent: parent }) ? clone.current() : null;
			let path: string;
			if (owned) {
				path = owned.path;
				await clone.cleanup();
			} else {
				const controller = new AbortController();
				const check = await clone.checkDestination({ remoteUrl: link, destinationParent: parent }, controller.signal);
				path = check.path;
				if (check.exists && !check.canUseExisting) throw new Error(t("createProject.cloneDestinationConflict", { path: check.path }));
				if (!check.exists) {
					const prepared = await clone.prepare(link, parent, (progress) => setRowStatus((now) => ({ ...now, [row.key]: label(progress) })));
					path = prepared.path;
					// Keep the checkout and drop Orchestrator's claim to clean it up: it now belongs to the orchestrator.
					await clone.cleanup();
					try {
						window.localStorage.setItem(LAST_CLONE_DESTINATION_KEY, parent);
					} catch {
						// Only the next default folder is lost.
					}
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
				// A clone can land in a folder that is already ticked: it joins once.
				if (path && !picked.some((repo) => repo.path === path)) picked.push({ path, name: row.name });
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
		<CloudGate text={t("createProject.cloudSignInPrompt")}>
			<Button
				variant="primary"
				disabled={session.status === "loading"}
				onClick={() => {
					noteSignInSource("onboarding");
					setSignInStarted(true);
					session.signIn();
				}}
			>
				{t("shell.signInToAOCloud")}
			</Button>
			{signInStarted ? <p className="mt-2.5 text-xs text-muted-foreground" aria-live="polite">{t("cloudSuggest.signingIn")}</p> : null}
		</CloudGate>
	);

	const upgradeCard = (
		<CloudGate text={t("projectBots.create.cloudUpgrade")}>
			<Button
				variant="primary"
				onClick={() => {
					// One already made is finished first, with no repos, so leaving for billing can't strand it.
					if (made) {
						void onCreate(cloud, []).then(() => openCloudUpgrade("plan_refusal"));
						return;
					}
					onClose();
					openCloudUpgrade("plan_refusal");
				}}
			>
				{t("cloud.planLimit.upgrade")}
			</Button>
		</CloudGate>
	);

	const errorCard = (
		<CloudGate text={t("projectBots.create.cloudLoadFailed")}>
			<Button
				variant="secondary"
				onClick={() => {
					void queryClient.refetchQueries({ queryKey: cloudMeQueryKey });
					void cloudOrg.refetch();
				}}
			>
				{t("createProject.retry")}
			</Button>
		</CloudGate>
	);

	const folderRow = (onClick: () => void, disabled?: boolean) => (
		<AddRow icon={<FolderOpen className="size-icon-sm" />} label={t("bots.repos.openFolder")} disabled={disabled} onClick={onClick} />
	);

	let rows: ReactNode;
	let adds: ReactNode = null;
	let long = false;
	if (cloud) {
		const progress = sources.progress;
		rows = (
			<>
				{draft.cloudPicked.map((repoUrl) => {
					const fullName = sources.granted.find((repo) => repo.url === repoUrl)?.fullName ?? gitHubFullNameFromRemote(repoUrl) ?? repoUrl;
					return (
						<RepoRow
							key={repoUrl}
							tile={<RepoAvatar seed={repoUrl} name={fullName.split("/").pop() ?? fullName} avatarUrl={remoteAvatar(repoUrl)} />}
							name={fullName.split("/").pop() ?? fullName}
							detail={fullName}
							warning={otherAccount(repoUrl)}
							checked
							onToggle={busy ? undefined : (on) => {
								if (!on) update({ cloudPicked: draft.cloudPicked.filter((item) => item !== repoUrl) });
							}}
						/>
					);
				})}
				{progress ? <RepoRow tile={null} name={progress.folder} detail={progress.text} busy /> : null}
				{sources.connected ? null : (
					<div className={REPO_ROW_CLASS}>
						<RepoSlot><GitHubIcon className="size-icon-sm" /></RepoSlot>
						<span className="flex-1 font-medium text-foreground">{t("report.github")}</span>
						<Button variant="secondary" size="sm" disabled={sources.connecting} onClick={sources.connect}>
							{t("projectBots.cloudRepos.connectGitHub")}
						</Button>
					</div>
				)}
			</>
		);
		// While Continue works on the picks they stay as they are: the add panels wait until it settles.
		adds = adding && sources.connected && !busy ? (
			<div className="flex items-center gap-1 px-1 py-1">
				<SearchablePicker
					ariaLabel={t("cloudRepos.selectAdditional")}
					placeholder={t("createProject.searchRepositories")}
					searchPlaceholder={t("createProject.searchRepositories")}
					value=""
					defaultOpen
					className="min-w-0 flex-1"
					options={sources.granted.filter((repo) => !draft.cloudPicked.includes(repo.url)).map((repo) => ({ value: repo.url, label: repo.fullName, private: repo.isPrivate }))}
					onChange={(repoUrl) => {
						if (!repoUrl) return;
						update({ cloudPicked: [...draft.cloudPicked, repoUrl] });
						setAdding(false);
					}}
				/>
				<Button variant="quiet" size="icon" aria-label={t("createProject.cancel")} onClick={() => setAdding(false)}>
					<XIcon aria-hidden="true" className="size-icon-md" />
				</Button>
			</div>
		) : (
			<>
				{sources.connected ? <AddRow icon={<Search className="size-icon-sm" />} label={t("createProject.searchRepositories")} disabled={busy || sources.busy} onClick={() => setAdding(true)} /> : null}
				{folderRow(sources.openFolder, busy || sources.busy)}
			</>
		);
	} else {
		long = localRows.length > LONG_LIST;
		const needle = query.trim().toLowerCase();
		const shown = long && needle ? localRows.filter((row) => row.name.toLowerCase().includes(needle)) : localRows;
		rows = (
			<>
				{shown.map((row) => {
					const status = rowStatus[row.key];
					return (
						<RepoRow
							key={row.key}
							tile={<RepoAvatar seed={row.path ?? row.key} name={row.name} avatarUrl={row.path ? avatarByPath.get(row.path) : row.clone ? remoteAvatar(row.clone.url) : undefined} />}
							name={row.name}
							detail={status ?? (row.path ? homeShort(row.path) : row.clone?.url ?? "")}
							busy={Boolean(status)}
							warning={row.path && localPicked.includes(row.key) ? blocked[row.path] : undefined}
							checked={localPicked.includes(row.key)}
							onToggle={busy ? undefined : (on) => toggleLocal(row.key, on)}
						/>
					);
				})}
				{shown.length === 0 ? <p className="px-3 py-4 text-sm text-muted-foreground">{t("projectBots.create.noReposMatch", { query: query.trim() })}</p> : null}
			</>
		);
		adds = adding && !busy ? (
			<div className="flex animate-in fade-in-0 duration-moderate flex-col gap-2 px-1.5 pt-1.5 pb-1 motion-reduce:animate-none" data-repo-add-panel="">
				<div className="flex h-control-lg items-center gap-1 rounded-(--radius-control) bg-input/50 pr-1 pl-3 ring-1 ring-inset ring-border focus-within:ring-border-strong">
					<GitFork aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					<input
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
						className="h-full min-w-0 flex-1 bg-transparent px-1.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground"
					/>
					<Button variant="quiet" size="icon-sm" aria-label={t("createProject.cancel")} onClick={() => setAdding(false)}>
						<XIcon aria-hidden="true" className="size-icon-sm" />
					</Button>
					<Button variant="secondary" size="sm" disabled={!url.trim()} onClick={addClone}>
						{t("createProject.clone")}
					</Button>
				</div>
				{repoName ? (
					<div className="flex items-center gap-2.5 pr-1 pl-3" data-clone-destination="">
						<FolderOpen aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
						<span className="flex min-w-0 flex-1 flex-col">
							<span className="text-caption text-muted-foreground">{t("createProject.cloneDestination")}</span>
							<span className="truncate text-xs text-foreground">{joinCloneDestination(cloneParent, repoName)}</span>
						</span>
						<Button
							variant="secondary"
							size="sm"
							onClick={() => {
								void aoBridge.app.chooseDirectory({ title: t("bots.repos.chooseFolder") }).then((chosen) => {
									if (chosen) setCloneParent(chosen);
								});
							}}
						>
							{t("projectBots.create.changeFolder")}
						</Button>
					</div>
				) : null}
			</div>
		) : (
			<>
				<AddRow icon={<GitFork className="size-icon-sm" />} label={t("projectBots.create.cloneFromUrl")} disabled={busy} onClick={() => setAdding(true)} />
				{folderRow(() => void openLocalFolder(), busy)}
			</>
		);
	}

	const pickedNames = cloud
		? draft.cloudPicked.map((repoUrl) => (sources.granted.find((repo) => repo.url === repoUrl)?.fullName ?? gitHubFullNameFromRemote(repoUrl) ?? repoUrl).split("/").pop() ?? repoUrl)
		: pickedLocalRows.map((row) => row.name);
	const shownError = stepError ?? error ?? urlError;
	return (
		<OnboardingDialog
			step="repos"
			preview={<ReposPreview name={name} look={look} picked={pickedNames} />}
			heading={t("bots.setup.reposQuestion")}
			subheading={t("bots.setup.pickMore")}
			onClose={onClose}
			// Once made, it is finished with Continue or Add later rather than left without repos.
			closeDisabled={busy || Boolean(made)}
			footer={toSetUp ? null : (
				<>
					<OnboardingBack onClick={onBack} disabled={busy || Boolean(made)} />
					<Button variant="secondary" disabled={busy || (!canMake && !made)} onClick={() => void onCreate(cloud, [])}>
						{t("bots.setup.later")}
					</Button>
					{canMake ? (
						<Button variant="primary" loading={busy} disabled={busy || nothingPicked || pickedBlocked || (cloud && sources.busy)} onClick={() => void continueRepos()}>
							{t("bots.setup.continue")}
						</Button>
					) : null}
				</>
			)}
		>
			{cloudEnabled || cloudLoading ? <PlaceCards cloud={cloud} disabled={busy || Boolean(made) || Boolean(toSetUp)} onCloud={(value) => update({ cloud: value })} /> : null}
			{toSetUp ? (
				<div className="mt-3">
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
			) : cloudState === "error" ? (
				errorCard
			) : cloudState === "upgrade" ? (
				upgradeCard
			) : cloudState === "loading" ? (
				<div className="mt-3 flex justify-center py-6"><Spinner /></div>
			) : cloud && sources.asking && !busy ? (
				<div className="mt-3">{sources.element}</div>
			) : (
				<>
					<div role="group" aria-label={t("bots.setup.reposQuestion")} className="mt-3 flex flex-col">
						{long ? (
							<div className="mb-1 flex h-9 items-center gap-2 rounded-lg bg-interactive-hover px-3">
								<Search aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
								<input
									aria-label={t("projectBots.create.filterRepos")}
									placeholder={t("projectBots.create.filterRepos")}
									value={query}
									onChange={(event) => setQuery(event.target.value)}
									className="h-full min-w-0 flex-1 bg-transparent text-control text-foreground outline-none placeholder:text-muted-foreground"
								/>
								<span className="shrink-0 text-xs text-muted-foreground">{t("projectBots.create.reposSelected", { count: pickedLocalRows.length })}</span>
							</div>
						) : null}
						<div className={cn("flex flex-col", long && (adding ? "max-h-31 overflow-y-auto" : "max-h-49 overflow-y-auto"))} data-repo-list="">
							{rows}
						</div>
						<div className={cn(long && !adding ? "mt-1 grid grid-cols-2" : "flex flex-col", long && adding && "mt-1")}>
							{adds}
						</div>
					</div>
					{cloud && sources.element && !busy ? <div className="mt-2">{sources.element}</div> : null}
				</>
			)}
			{shownError ? <p role="alert" className="mt-3 text-sm text-error">{shownError}</p> : null}
		</OnboardingDialog>
	);
}
