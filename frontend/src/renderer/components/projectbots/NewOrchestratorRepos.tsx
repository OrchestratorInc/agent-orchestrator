import { Cloud, CornerDownLeft, FolderOpen, GitFork, Laptop, LoaderCircle, Plus, Search, TriangleAlert } from "@/components/app-icons";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { projectAvatarKey, useProjectAvatars } from "../../hooks/useProjectAvatars";
import { type CloneProgress, usePreparedClone } from "../../hooks/usePreparedClone";
import { providerConnectionsQueryKey, useProviderConnections } from "../../hooks/useProviderConnections";
import { checkRepo, isRepoFolderRefusal } from "../../hooks/useRepoSetup";
import { useRemoteHostWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorCode, apiErrorMessage } from "../../lib/api-client";
import { botRepoCandidates } from "../../lib/bot-setup";
import { aoBridge } from "../../lib/bridge";
import { gitHubFullNameFromRemote } from "../../lib/cloud-folder-upload";
import { ORCHESTRATORS_FEATURE, cloudMeQueryKey } from "../../lib/cloud-offering";
import { LOCAL_HOST } from "../../lib/hosts";
import { queryClient } from "../../lib/query-client";
import { checkRepos, nestedReposOf, repoFailuresText } from "../../lib/repo-add";
import { selectCloudOrchestratorHarness } from "../../lib/cloud-orchestrator";
import { sameRepository } from "../../lib/cloud-project-repos";
import { repositoryOwnerAvatar } from "../../lib/repository-avatar";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { openCloudUpgrade } from "../../lib/cloud-upgrade";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../../types/workspace";
import { BotRepoSetupQueue, type BotRepoToSetUp } from "../bots/BotRepoSetup";
import { cloudReposProblem, useCloudRepoSources } from "../bots/CloudRepoSources";
import { NestedReposOffer } from "../bots/NestedReposOffer";
import { hostGitHubRepoChoices, useHostGitHubRepos } from "../../hooks/useHostGitHubRepos";
import { RepoMultiPicker } from "../bots/RepoMultiPicker";
import { cloneParentKey, clonePhaseKeys, joinCloneDestination, lastCloneParent, repositoryNameFromGitUrl } from "../CloneRepositoryDialog";
import { GitHubIcon } from "../GitHubIcon";
import { ProjectIcon } from "../ProjectIcon";
import { type DirectoryDraft, RemoteDirectoryPicker } from "../RemoteDirectoryPicker";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Label } from "../ui/label";
import { Pressable } from "../ui/pressable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { OnboardingBack, OnboardingDialog, PreviewMascot } from "./OnboardingDialog";

/** A repo the orchestrator will coordinate: a folder (or, in Cloud, a GitHub URL) and its name. */
export type PickedRepo = { path: string; name: string };
/** A repo added in the pop-up: a folder on the machine it is made on, or a link cloned when Continue is pressed (`path` once cloned). */
type AddedRepo = { key: string; name: string; path?: string; clone?: { url: string; parent: string } };
/** The repos step's picks, kept while Back visits the earlier steps. `localPicked` is unset until a row is ticked. `hostId` is the self-hosted machine it runs on, unset for this computer. */
export type RepoDraft = { cloud: boolean; hostId?: string; localPicked?: string[]; added?: AddedRepo[]; cloudPicked: string[] };

const NO_WORKSPACES: WorkspaceSummary[] = [];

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

/** One repo: its avatar, name and where it is. The whole row ticks it; while it clones or uploads, a spinner and what is happening. One that can't join carries a mark that says why on hover or focus, and no tick. */
function RepoRow({ tile, name, detail, busy, warning, blocked, checked, onToggle }: {
	tile: ReactNode;
	name: string;
	detail: string;
	busy?: boolean;
	warning?: string;
	blocked?: string;
	checked?: boolean;
	onToggle?: (checked: boolean) => void;
}) {
	const toggleable = !busy && !blocked && Boolean(onToggle);
	const body = (
		<>
			{busy ? <RepoSlot><LoaderCircle className="size-icon-sm animate-spin text-success motion-reduce:animate-none" /></RepoSlot> : tile}
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className="shrink-0 font-medium text-foreground">{name}</span>
				<span title={warning} className={cn("min-w-0 truncate", warning ? "text-error" : "text-muted-foreground", busy && "chat-working-shimmer")} role={busy ? "status" : undefined}>
					{warning ?? detail}
				</span>
			</span>
			{blocked ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<span role="img" aria-label={blocked} tabIndex={0} data-repo-blocked="" onClick={(event) => event.preventDefault()} className="flex shrink-0 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring">
							<TriangleAlert aria-hidden="true" className="size-icon-sm text-error" />
						</span>
					</TooltipTrigger>
					<TooltipContent side="top" className="max-w-80 whitespace-pre-line">{blocked}</TooltipContent>
				</Tooltip>
			) : null}
			{toggleable ? <Checkbox checked={checked} aria-label={name} onCheckedChange={(value) => onToggle?.(value === true)} /> : null}
		</>
	);
	return toggleable ? (
		<label className={cn(REPO_ROW_CLASS, "hover:bg-interactive-hover")} data-repo-row={name}>{body}</label>
	) : (
		<div className={REPO_ROW_CLASS} data-repo-row={name}>{body}</div>
	);
}

/** An action above the list, drawn as a row: a bare muted icon and what it does. */
function AddRow({ icon, label, ...props }: { icon: ReactNode; label: string } & ComponentProps<typeof Pressable>) {
	return (
		<Pressable {...props} className={cn(REPO_ROW_CLASS, "text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:opacity-50")}>
			<RepoSlot>{icon}</RepoSlot>
			<span>{label}</span>
		</Pressable>
	);
}

/** Where its agents work: this computer (or, with self-hosted machines saved, one of yours) or Cloud, as a segmented switch. */
function PlaceCards({ cloud, machines, disabled, onCloud }: { cloud: boolean; machines: boolean; disabled?: boolean; onCloud: (cloud: boolean) => void }) {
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
			{segment(false, Laptop, t(machines ? "createProject.placementMachines" : "createProject.placementLocal"))}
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

/** The preview on the repos step: the orchestrator and its name. */
function ReposPreview({ name, look }: { name: string; look: string }) {
	return (
		<>
			<PreviewMascot look={look} />
			<h3 className="mt-5 w-full truncate px-2 py-1 text-subtitle font-semibold text-foreground">{name.trim() || "…"}</h3>
		</>
	);
}

/** Past this many repos the list gets a filter and scrolls inside its card. */
const LONG_LIST = 6;

/**
 * The New orchestrator pop-up's last step: which repos it coordinates, with
 * where its agents work as a toggle on top. On this computer it offers the
 * local projects, a link to clone and a local folder, or the same on the
 * self-hosted machine picked under the toggle; in Cloud, after signing
 * in, the repositories its GitHub App grants and folders to upload. The ways
 * to add stay on top, with the repos listed under them. Links
 * clone, in their rows, when Continue is pressed; then `onCreate` makes it.
 */
export function NewOrchestratorRepos({ draft, onDraft, name, look, creating, made, error, agent, agentPending, onBack, onClose, onCreate }: {
	draft: RepoDraft;
	onDraft: (draft: RepoDraft) => void;
	name: string;
	look: string;
	creating: boolean;
	/** Where an earlier Continue already made it, before its repos failed to join: it stays there, as named. */
	made?: { cloud: boolean };
	error?: string;
	/** The agent, model and effort it runs on, beside where it is made. */
	agent?: ReactNode;
	/** What it runs on is still loading: it can't be made until that is known. */
	agentPending?: boolean;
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
	const connections = useProviderConnections(cloud && !made);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	// Back from Settings, an agent connected there is read again.
	useEffect(() => useUiStore.subscribe((state, before) => {
		if (before.settingsModal?.scope === "global" && !state.settingsModal) void queryClient.invalidateQueries({ queryKey: providerConnectionsQueryKey });
	}), []);
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const hostId = draft.hostId;
	const host = hosts.find((item) => item.hostId === hostId);
	const hostLabel = host?.label ?? hostId ?? "";
	const hostReady = !hostId || host?.status === "connected";
	const latest = useRef(draft);
	latest.current = draft;
	const update = (patch: Partial<RepoDraft>) => {
		latest.current = { ...latest.current, ...patch };
		onDraft(latest.current);
	};

	const [adding, setAdding] = useState(false);
	const [url, setUrl] = useState("");
	const [query, setQuery] = useState("");
	const [urlError, setUrlError] = useState<string>();
	const [cloneParent, setCloneParent] = useState(() => lastCloneParent(hostId).parent);
	// On a self-hosted machine its own folders are browsed here: to add one, or to clone into.
	const [browsing, setBrowsing] = useState<{ mode: "repo" | "clone"; draft?: DirectoryDraft }>();
	// What each row is doing while Continue clones it, or why it can't join.
	const [rowStatus, setRowStatus] = useState<Record<string, string>>({});
	const [blocked, setBlocked] = useState<Record<string, string>>({});
	// Folders refused for holding several repos, with the repos inside each.
	const [nested, setNested] = useState<Record<string, string[]>>({});
	const [working, setWorking] = useState(false);
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const [stepError, setStepError] = useState<string>();
	const [signInStarted, setSignInStarted] = useState(false);
	const clone = usePreparedClone(hostId);
	useEffect(() => setAdding(false), [cloud]);
	useEffect(() => {
		if (session.status === "authenticated") setSignInStarted(false);
	}, [session.status]);

	// Every project of the machine it is made on, as folders to pick; never a folder Orchestrator owns.
	const local = useWorkspaceQuery({ enabled: !hostId });
	const remote = useRemoteHostWorkspacesQuery(hostId ?? "", { enabled: Boolean(hostId) && hostReady });
	const workspaces = (hostId ? remote.data : local.data) ?? NO_WORKSPACES;
	const localProjects = useMemo(
		() => workspaces.filter((workspace) => workspace.hostId === hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path && !workspace.rootManaged),
		[workspaces, hostId],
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
	const machine = useRef(hostId);
	machine.current = hostId;
	// Bumped on every machine change, so a check from before it is dropped even back on the same machine.
	const machineEpoch = useRef(0);
	const checkFolder = (path: string, justAdded = false) => {
		const seq = (checkSeq.current[path] ?? 0) + 1;
		checkSeq.current[path] = seq;
		const epoch = machineEpoch.current;
		const current = () => checkSeq.current[path] === seq && machine.current === hostId && machineEpoch.current === epoch;
		setNested(({ [path]: _cleared, ...rest }) => rest);
		void checkRepo(path, hostId).then(
			() => {
				if (!current()) return;
				setBlocked(({ [path]: _cleared, ...rest }) => rest);
				setNested(({ [path]: _cleared, ...rest }) => rest);
			},
			(err: unknown) => {
				if (!current() || !isRepoFolderRefusal(apiErrorCode(err))) return;
				setBlocked((now) => ({ ...now, [path]: apiErrorMessage(err, t("bots.repos.addFailed")) }));
				const inside = nestedReposOf(err);
				setNested(({ [path]: _cleared, ...rest }) => (inside ? { ...rest, [path]: inside } : rest));
				if (justAdded) update({ localPicked: (latest.current.localPicked ?? []).filter((item) => item !== path) });
			},
		);
	};
	// A refused folder has no tick to check it again with: fixed on disk, it is read again when the window comes back.
	useEffect(() => {
		const paths = Object.keys(blocked);
		if (cloud || paths.length === 0) return;
		const recheck = () => paths.forEach((path) => checkFolder(path));
		window.addEventListener("focus", recheck);
		return () => window.removeEventListener("focus", recheck);
	});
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
	// The repositories of the GitHub accounts gh is signed in to on the machine it is made on, cloned there.
	const github = useHostGitHubRepos(hostId, !cloud && hostReady);
	const githubRepos = useMemo(() => hostGitHubRepoChoices(github.data ?? []), [github.data]);
	const githubFailures = (github.data ?? []).filter((account) => account.error);
	const githubPicked = added.flatMap((repo) => (repo.clone && localPicked.includes(repo.key) ? [repo.clone.url] : []));
	const toggleGitHubRepo = (repoUrl: string, on: boolean) => {
		if (on) {
			const name = repositoryNameFromGitUrl(repoUrl);
			if (!name) return;
			const now = latest.current;
			const picked = now.localPicked ?? localPicked;
			const existing = now.added?.find((repo) => repo.clone && sameRepository(repo.clone.url, repoUrl));
			const parent = existing?.clone?.parent ?? cloneParent;
			// Two repositories of one name would clone into the same folder: the second is cloned from its URL into another.
			if (now.added?.some((repo) => repo !== existing && repo.clone && picked.includes(repo.key) && repo.name === name && repo.clone.parent === parent)) {
				setUrlError(t("createProject.cloneDestinationConflict", { path: joinCloneDestination(parent, name) }));
				return;
			}
			if (existing) {
				setUrlError(undefined);
				update({ localPicked: picked.includes(existing.key) ? picked : [...picked, existing.key] });
				return;
			}
			setUrlError(undefined);
			addLocal({ key: `clone:${repoUrl}`, name, clone: { url: repoUrl, parent: cloneParent } });
			return;
		}
		const now = latest.current;
		const keys = (now.added ?? []).filter((repo) => repo.clone && sameRepository(repo.clone.url, repoUrl)).map((repo) => repo.key);
		update({ added: (now.added ?? []).filter((repo) => !keys.includes(repo.key)), localPicked: (now.localPicked ?? localPicked).filter((key) => !keys.includes(key)) });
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
	const addFolders = (paths: string[]) => {
		// The folder dialog doesn't hold the window: these are the picks as they are once it closes.
		if (machine.current !== hostId || !paths.length) return;
		const now = latest.current;
		const known = now.added ?? [];
		const picked = now.localPicked ?? localPicked;
		const fresh = [...new Set(paths)];
		update({
			added: [...known, ...fresh.filter((path) => ![...known.map((item) => item.key), ...candidates.map((item) => item.path)].includes(path)).map((path) => ({ key: path, name: baseName(path), path }))],
			localPicked: [...picked, ...fresh.filter((path) => !picked.includes(path))],
		});
		setAdding(false);
		setQuery("");
		fresh.forEach((path) => checkFolder(path, true));
	};
	const addNested = (folder: string, repos: string[]) => {
		const now = latest.current;
		update({ added: (now.added ?? []).filter((item) => item.key !== folder), localPicked: (now.localPicked ?? localPicked).filter((item) => item !== folder) });
		setBlocked(({ [folder]: _cleared, ...rest }) => rest);
		setNested(({ [folder]: _cleared, ...rest }) => rest);
		addFolders(repos);
	};
	const openLocalFolder = async () => {
		if (hostId) {
			setBrowsing({ mode: "repo" });
			return;
		}
		addFolders(await aoBridge.app.chooseDirectories(t("orchestratorView.chooseRepoFolder")));
	};
	// Folders belong to one machine: another machine starts from its own projects, with nothing picked or typed for the last one.
	const pickMachine = (value: string) => {
		const next = value === LOCAL_HOST ? undefined : value;
		if (next === hostId) return;
		machineEpoch.current += 1;
		update({ hostId: next, localPicked: undefined, added: undefined });
		setAdding(false);
		setUrl("");
		setUrlError(undefined);
		setQuery("");
		setBlocked({});
		setNested({});
		setStepError(undefined);
		setCloneParent(lastCloneParent(next).parent);
	};

	const sources = useCloudRepoSources({
		cloudOrgId,
		enabled: cloud && cloudOrchestrators,
		existing: draft.cloudPicked,
		progressInRow: true,
		onRepos: (urls) => {
			const picked = latest.current.cloudPicked;
			update({ cloudPicked: [...picked, ...urls.filter((repoUrl) => !picked.some((item) => sameRepository(item, repoUrl)))] });
		},
	});

	const busy = working || creating;
	const githubRow = !cloud && githubRepos.length > 0 ? (
		<RepoMultiPicker
			trigger={<AddRow icon={<GitHubIcon className="size-icon-sm" />} label={t("projectBots.create.addFromGitHub")} disabled={busy || !hostReady} />}
			repos={githubRepos}
			picked={githubPicked}
			onToggle={toggleGitHubRepo}
		/>
	) : null;
	const waitingForAgent = !made && Boolean(agentPending);
	// Signed in, the organization and its offering load after: until they do, a plan with orchestrators is not known to be missing.
	// A failed lookup is not a missing plan: it asks to retry, never to upgrade.
	const offeringFailed = offering.ready && (offering.isError || (!cloudOrgId && Boolean(cloudOrg.error)));
	const offeringLoading = !offering.ready || offering.isLoading || !cloudOrgId;
	// One with no agent to run on is made and then can't start; a list that failed to load is not a missing agent.
	const agentMissing = !made && connections.data !== undefined && !selectCloudOrchestratorHarness(connections.data);
	const cloudState = !cloud ? "local" : session.status !== "authenticated" ? "signIn" : offeringFailed ? "error" : offeringLoading ? "loading" : !cloudOrchestrators ? "upgrade" : connections.isLoading ? "loading" : agentMissing ? "agent" : "ready";
	const canMake = (cloudState === "local" && hostReady) || cloudState === "ready";
	const pickedLocalRows = localRows.filter((row) => localPicked.includes(row.key) && !(row.path && blocked[row.path]));
	const cloudProblem = cloud ? cloudReposProblem(t, draft.cloudPicked) : undefined;
	const pickedBlocked = Boolean(cloudProblem);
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
						window.localStorage.setItem(cloneParentKey(hostId), parent);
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
			// This check is now each folder's latest: a tick's check still out can't clear what it finds.
			for (const repo of picked) checkSeq.current[repo.path] = (checkSeq.current[repo.path] ?? 0) + 1;
			const { checks, failures } = await checkRepos(picked.map((repo) => repo.path), hostId);
			if (failures.length) {
				const refused = failures.filter((failure) => isRepoFolderRefusal(apiErrorCode(failure.error)));
				const other = failures.filter((failure) => !refused.includes(failure));
				if (refused.length) setBlocked((now) => ({ ...now, ...Object.fromEntries(refused.map((failure) => [failure.repo, apiErrorMessage(failure.error, t("bots.repos.addFailed"))])) }));
				const offers = refused.flatMap((failure) => {
					const inside = nestedReposOf(failure.error);
					return inside ? [[failure.repo, inside] as const] : [];
				});
				if (offers.length) setNested((now) => ({ ...now, ...Object.fromEntries(offers) }));
				if (other.length) setStepError(repoFailuresText(other, t("bots.repos.addFailed")));
				return;
			}
			pending = checks.filter((item) => !item.check.ready).map((item) => ({ ...item, hostId }));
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

	const agentCard = (
		<CloudGate text={t("projectBots.create.cloudAgentNeeded")}>
			<Button variant="primary" onClick={() => openGlobalSettings("harness", { harnessView: "cloud" })}>
				{t("createProject.openHarnessSettings")}
			</Button>
		</CloudGate>
	);

	const folderRow = (onClick: () => void, disabled?: boolean, label = t("bots.repos.openFolder")) => (
		<AddRow icon={<FolderOpen className="size-icon-sm" />} label={label} disabled={disabled} onClick={onClick} />
	);

	let rows: ReactNode;
	let adds: ReactNode = null;
	let long = false;
	let scrolls = false;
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
							warning={cloudProblem && sameRepository(cloudProblem.url, repoUrl) ? cloudProblem.message : undefined}
							checked
							onToggle={busy ? undefined : (on) => {
								if (!on) update({ cloudPicked: draft.cloudPicked.filter((item) => item !== repoUrl) });
							}}
						/>
					);
				})}
				{progress ? <RepoRow tile={null} name={progress.folder} detail={progress.text} busy /> : null}
			</>
		);
		scrolls = draft.cloudPicked.length > LONG_LIST;
		adds = (
			<>
				{sources.needsAuthorization ? (
					<>
						{sources.authorization}
						<RepoMultiPicker
							trigger={<AddRow icon={<GitFork className="size-icon-sm" />} label={t("projectBots.cloudRepos.addByUrl")} disabled={busy || sources.busy} />}
							repos={[]}
							picked={draft.cloudPicked}
							onToggle={(repoUrl, on) => update({ cloudPicked: on ? [...draft.cloudPicked, repoUrl] : draft.cloudPicked.filter((item) => !sameRepository(item, repoUrl)) })}
						/>
					</>
				) : sources.connected ? (
					<RepoMultiPicker
						trigger={<AddRow icon={<Plus className="size-icon-sm" />} label={t("projectBots.cloudRepos.addRepositories")} disabled={busy || sources.busy} />}
						repos={sources.granted}
						picked={draft.cloudPicked}
						action={{ label: t("createProject.connectMoreRepositories"), disabled: sources.connecting, onSelect: sources.connect }}
						onToggle={(repoUrl, on) => update({ cloudPicked: on ? [...draft.cloudPicked, repoUrl] : draft.cloudPicked.filter((item) => !sameRepository(item, repoUrl)) })}
					/>
				) : (
					<>
						<div className={REPO_ROW_CLASS}>
							<RepoSlot><GitHubIcon className="size-icon-sm" /></RepoSlot>
							<span className="flex-1 font-medium text-foreground">{t("report.github")}</span>
							<Button variant="secondary" size="sm" disabled={sources.connecting} onClick={sources.connect}>
								{t("projectBots.cloudRepos.connectGitHub")}
							</Button>
						</div>
						<RepoMultiPicker
							trigger={<AddRow icon={<GitFork className="size-icon-sm" />} label={t("projectBots.cloudRepos.addByUrl")} disabled={busy || sources.busy} />}
							repos={[]}
							picked={draft.cloudPicked}
							onToggle={(repoUrl, on) => update({ cloudPicked: on ? [...draft.cloudPicked, repoUrl] : draft.cloudPicked.filter((item) => !sameRepository(item, repoUrl)) })}
						/>
					</>
				)}
				{folderRow(sources.openFolder, busy || sources.busy)}
			</>
		);
	} else {
		long = localRows.length > LONG_LIST;
		scrolls = long;
		const needle = query.trim().toLowerCase();
		// The ones added here come first, right under the ways to add, so a long list doesn't hide one that can't join.
		const listed = [...localRows.filter((row) => added.some((item) => item.key === row.key)), ...localRows.filter((row) => !added.some((item) => item.key === row.key))];
		const shown = long && needle ? listed.filter((row) => row.name.toLowerCase().includes(needle)) : listed;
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
							blocked={row.path ? blocked[row.path] : undefined}
							checked={localPicked.includes(row.key)}
							onToggle={busy ? undefined : (on) => toggleLocal(row.key, on)}
						/>
					);
				})}
				{hostId && hostReady && remote.isLoading ? <div className="flex justify-center py-4"><Spinner /></div> : null}
				{shown.length === 0 && needle ? <p className="px-3 py-4 text-sm text-muted-foreground">{t("projectBots.create.noReposMatch", { query: query.trim() })}</p> : null}
			</>
		);
		// While Continue works on the picks they stay as they are: the add panel waits until it settles.
		adds = adding && !busy ? (
			<div className="flex flex-col" data-repo-add-panel="">
				<div className={cn(REPO_ROW_CLASS, "bg-interactive-hover py-0 pr-1")}>
					<RepoSlot><GitFork className="size-icon-sm" /></RepoSlot>
					<input
						aria-label={t("createProject.cloneRepositoryUrl")}
						placeholder={t("projectBots.create.cloneFromUrl")}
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
							} else if (event.key === "Escape" && !url) {
								event.preventDefault();
								setAdding(false);
							}
						}}
						onBlur={() => {
							if (!url.trim()) setAdding(false);
						}}
						className="h-9 min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
					/>
					<Button variant="quiet" size="icon-sm" aria-label={t("createProject.clone")} disabled={!url.trim()} onMouseDown={(event) => event.preventDefault()} onClick={addClone}>
						<CornerDownLeft aria-hidden="true" className="size-icon-sm" />
					</Button>
				</div>
				{repoName ? (
					<div className="flex items-center gap-1 pr-1 pl-11 text-xs text-muted-foreground" data-clone-destination="">
						<span className="shrink-0">{t("createProject.cloneDestination")}</span>
						<span className="min-w-0 truncate text-foreground">{joinCloneDestination(cloneParent, repoName)}</span>
						<Button
							variant="quiet"
							size="sm"
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => {
								if (hostId) {
									setBrowsing({ mode: "clone" });
									return;
								}
								void aoBridge.app.chooseDirectory({ title: t("orchestratorView.chooseRepoFolder") }).then((chosen) => {
									if (chosen) setCloneParent(chosen);
								});
							}}
						>
							{t("projectBots.create.changeFolder")}
						</Button>
					</div>
				) : null}
				{folderRow(() => void openLocalFolder(), busy || !hostReady, hostId ? t("bots.repos.openHostFolder", { host: hostLabel }) : undefined)}
			</div>
		) : (
			<>
				{githubRow}
				<AddRow icon={<GitFork className="size-icon-sm" />} label={t("projectBots.create.cloneFromUrl")} disabled={busy} onClick={() => setAdding(true)} />
				{folderRow(() => void openLocalFolder(), busy || !hostReady, hostId ? t("bots.repos.openHostFolder", { host: hostLabel }) : undefined)}
			</>
		);
	}

	const anyError = stepError ?? error ?? urlError;
	// A reason already on its repo's row is not said again under the list.
	const shownError = !cloud && localRows.some((row) => row.path && blocked[row.path] === anyError) ? undefined : anyError;
	// Shown once, on the row; said aloud here, since the row's mark is only read on focus.
	const blockedSpoken = cloud ? [] : localRows.flatMap((row) => (row.path && blocked[row.path] ? [`${row.name}: ${blocked[row.path]}`] : []));
	return (
		<OnboardingDialog
			step="repos"
			preview={<ReposPreview name={name} look={look} />}
			heading={t("bots.setup.reposQuestion")}
			subheading={t("bots.setup.pickMore")}
			onClose={onClose}
			// Once made, it is finished with Continue or Add later rather than left without repos.
			closeDisabled={busy || Boolean(made)}
			keepOverSettings={Boolean(toSetUp)}
			footer={toSetUp ? null : (
				<>
					<OnboardingBack onClick={onBack} disabled={busy || Boolean(made)} />
					<Button variant="secondary" disabled={busy || waitingForAgent || (!canMake && !(made && (cloud || hostReady)))} onClick={() => void onCreate(cloud, [])}>
						{t("bots.setup.later")}
					</Button>
					{canMake ? (
						<Button variant="primary" loading={busy} disabled={busy || waitingForAgent || nothingPicked || pickedBlocked || (cloud && sources.busy)} onClick={() => void continueRepos()}>
							{t("bots.setup.continue")}
						</Button>
					) : null}
				</>
			)}
		>
			{cloudEnabled || cloudLoading ? <PlaceCards cloud={cloud} machines={hosts.length > 0} disabled={busy || Boolean(made) || Boolean(toSetUp)} onCloud={(value) => update({ cloud: value })} /> : null}
			{!cloud && (hosts.length > 0 || hostId) ? (
				<div className="mt-3 flex items-center justify-between gap-3">
					<Label htmlFor="new-orchestrator-machine">{t("createProject.machine")}</Label>
					<Select value={hostId ?? LOCAL_HOST} disabled={busy || Boolean(made) || Boolean(toSetUp)} onValueChange={pickMachine}>
						<SelectTrigger id="new-orchestrator-machine" className="max-w-[65%]"><SelectValue /></SelectTrigger>
						<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
							<SelectItem value={LOCAL_HOST}>{t("settings.harness.thisComputer")}</SelectItem>
							{hosts.map((item) => <SelectItem key={item.hostId} value={item.hostId} disabled={item.status !== "connected"}>{item.label}</SelectItem>)}
						</SelectContent>
					</Select>
				</div>
			) : null}
			{canMake && !toSetUp && agent ? (
				<div className="mt-3 flex items-center justify-between gap-3" inert={busy} data-new-orchestrator-model-row="">
					<Label>{t("newTask.model")}</Label>
					{agent}
				</div>
			) : null}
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
			) : cloudState === "agent" ? (
				agentCard
			) : cloudState === "loading" ? (
				<div className="mt-3 flex justify-center py-6"><Spinner /></div>
			) : cloud && sources.asking && !busy ? (
				<div className="mt-3">{sources.element}</div>
			) : (
				<>
					<div role="group" aria-label={t("bots.setup.reposQuestion")} className="mt-3 flex flex-col">
						<div className={cn(long && !adding ? "grid grid-cols-2" : "flex flex-col", "mb-1")}>
							{adds}
						</div>
						{!cloud && !adding ? githubFailures.map((account) => (
							<p key={account.login} className="mb-1 px-3 text-xs text-muted-foreground" data-github-account-failed="">{`${account.login}: ${account.error}`}</p>
						)) : null}
						{!cloud && !adding && github.isError ? <p className="mb-1 px-3 text-xs text-muted-foreground" data-github-list-failed="">{t("projectBots.create.githubListFailed")}</p> : null}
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
						{!cloud && !busy ? Object.entries(nested).filter(([folder]) => localRows.some((row) => row.path === folder)).map(([folder, repos]) => (
							<div key={folder} className="mb-1">
								<NestedReposOffer folder={folder} repos={repos} onAdd={(inside) => addNested(folder, inside)} onDismiss={() => setNested(({ [folder]: _cleared, ...rest }) => rest)} />
							</div>
						)) : null}
						<div className={cn("flex flex-col", scrolls && (adding ? "max-h-31 overflow-y-auto" : "max-h-49 overflow-y-auto"))} data-repo-list="">
							{rows}
						</div>
					</div>
					{cloud && sources.authorization && !sources.needsAuthorization && !busy ? <div className="mt-2">{sources.authorization}</div> : null}
					{cloud && sources.element && !busy ? <div className="mt-2">{sources.element}</div> : null}
				</>
			)}
			{!cloud && !hostReady ? <p role="alert" className="mt-3 text-sm text-error">{t("remote.directoryPicker.connect", { host: hostLabel })}</p> : null}
			{hostId && browsing ? (
				<RemoteDirectoryPicker
					draft={browsing.draft}
					onDraftChange={(draft) => setBrowsing({ mode: browsing.mode, draft })}
					hostId={hostId}
					hostLabel={hostLabel}
					connected={hostReady}
					initialPath={browsing.mode === "clone" ? cloneParent : ""}
					onClose={() => setBrowsing(undefined)}
					onChoose={(path) => {
						setBrowsing(undefined);
						if (browsing.mode === "clone") setCloneParent(path);
						else addFolders([path]);
					}}
					onChooseMany={browsing.mode === "repo" ? (paths) => {
						setBrowsing(undefined);
						addFolders(paths);
					} : undefined}
				/>
			) : null}
			{shownError ? <p role="alert" className="mt-3 whitespace-pre-line text-sm text-error">{shownError}</p> : null}
			{blockedSpoken.length ? <p role="alert" className="sr-only">{blockedSpoken.join("\n")}</p> : null}
		</OnboardingDialog>
	);
}
