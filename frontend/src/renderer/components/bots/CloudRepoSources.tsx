import { Check, FolderOpen, Search } from "@/components/app-icons";
import type { TFunction } from "i18next";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError } from "../../lib/cloud-cp";
import type { CloudCpGitHubAppRepository } from "../../lib/cloud-cp/types";
import {
	committedUploadHint,
	createdRepositoryUrl,
	createFolderRepository,
	describeLocalFolder,
	folderLabel,
	FolderPushError,
	folderPushErrorText,
	gitHubFullNameFromRemote,
	grantedRepositoryForRemote,
	leftOutNotice,
	type LocalFolderInfo,
	pushFolderToCreatedRepository,
	repositoryOwner,
} from "../../lib/cloud-folder-upload";
import { additionalReposProblem, canonicalGitHubUrl, gitHubRepositoryNameFromFolder, isValidGitHubRepositoryName, repositoryMatchesQuery, sameRepository, typedGitHubRepository } from "../../lib/cloud-project-repos";
import { suffixedName } from "../../lib/repo-add";
import { additionalReposProblemMessage } from "../CloudAdditionalReposEditor";
import { CloudGitHubConnectCard, CloudGitHubConnectionStatus, useCloudGitHubAppConnection } from "../CloudProjectSetup";
import { GitHubIcon } from "../GitHubIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SETUP_CARD_CLASS } from "./SetupQuestionCard";
import { type BotView } from "./bot-ops";

/**
 * Where a cloud orchestrator's repos come from (Orchestrator V2, repoKind
 * "github"): the repositories the organization's GitHub App grants, or a
 * folder on this computer, which joins as the GitHub repository it already
 * is, as a copy the user chose to upload when the app cannot see that
 * repository, or as a new private repository when it is on no GitHub at all.
 * A repo is saved by its GitHub URL through the bot's saveRepos.
 */

/** A granted repository as the repo lists show it. */
export type CloudRepoChoice = { url: string; fullName: string; owner: string; isPrivate: boolean };

export function cloudRepoChoice(repo: CloudCpGitHubAppRepository): CloudRepoChoice {
	return { url: canonicalGitHubUrl(repo.fullName), fullName: repo.fullName, owner: repositoryOwner(repo.fullName), isPrivate: repo.isPrivate };
}

/** The GitHub account of the bot's first repo, if it has one: where a new upload goes unless the user picks another. */
export function cloudRepoAccount(urls: readonly string[]): string | undefined {
	for (const url of urls) {
		const fullName = gitHubFullNameFromRemote(url);
		if (fullName) return repositoryOwner(fullName).toLowerCase();
	}
	return undefined;
}

/** Why a cloud orchestrator can't hold these repos, its first being the main one, as the control plane would refuse them: which repo, and why. */
export function cloudReposProblem(t: TFunction, urls: readonly string[]): { url: string; message: string } | undefined {
	const problem = additionalReposProblem(urls[0], urls.slice(1));
	const message = additionalReposProblemMessage(t, problem);
	return problem && message ? { url: problem.url, message } : undefined;
}

const MAX_GITHUB_REPOSITORY_NAME_LENGTH = 100;

type FolderStep =
	| { kind: "checking"; path: string }
	| { kind: "notGranted"; path: string; fullName: string; info: LocalFolderInfo }
	/** `created`: already uploaded as this repository, and only adding it is left. */
	| { kind: "review"; path: string; info: LocalFolderInfo; name: string; owner: string; created?: string }
	| { kind: "uploading"; path: string };

/**
 * The cloud repo sources for one bot: the granted repositories, the GitHub
 * connection, and adding folders from this computer. `onRepos` takes the
 * repositories they become (their URLs); `element` is the card of a folder
 * that needs one (asking for access, or reviewing an upload), one at a time;
 * `asking` says that card is open.
 * `progress` names a folder being looked at or uploaded; with `progressInRow`
 * the caller draws it (on the folder's own row) and `element` leaves it out.
 */
export function useCloudRepoSources({ cloudOrgId, enabled, existing, onRepos, progressInRow = false }: {
	cloudOrgId?: string;
	enabled: boolean;
	progressInRow?: boolean;
	/** The bot's repos (and ones picked but not saved), by URL. */
	existing: readonly string[];
	onRepos: (urls: string[]) => Promise<unknown> | unknown;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp(enabled);
	const github = useCloudGitHubAppConnection(() => undefined, enabled);
	const granted = useMemo(() => (github.repositories.data ?? []).map(cloudRepoChoice), [github.repositories.data]);
	const accounts = useMemo(() => github.activeInstallations.map((installation) => installation.accountLogin), [github.activeInstallations]);
	const account = cloudRepoAccount(existing);
	const defaultOwner = accounts.find((login) => login.toLowerCase() === account) ?? (accounts.length === 1 ? accounts[0]! : "");
	const [step, setStep] = useState<FolderStep>();
	const [error, setError] = useState<{ message: string; detail?: string }>();
	const [installationNeeded, setInstallationNeeded] = useState(false);
	const [connectedHere, setConnectedHere] = useState(false);
	const [connectStarted, setConnectStarted] = useState(false);
	const connectGitHub = (showStatus = false) => {
		// While one runs, connect does nothing: that attempt stays whose it was.
		if (!github.busy) setConnectStarted(showStatus);
		return github.connect();
	};

	// Picked folders that still need a card, after the one shown.
	const waiting = useRef<{ path: string; info: LocalFolderInfo }[]>([]);
	// What went wrong with folders picked together: which can't be uploaded, and why. Kept apart from the open card's own error.
	const [refused, setRefused] = useState<string[]>([]);
	// The names given to repositories made here, so a second folder with the same name suggests another one.
	const createdNames = useRef(new Set<string>());
	const latestExisting = useRef(existing);
	latestExisting.current = existing;

	const cardFor = ({ path, info }: { path: string; info: LocalFolderInfo }): FolderStep => {
		const fullName = gitHubFullNameFromRemote(info.remote);
		// On GitHub, but the app can't see it: ask before uploading a copy.
		return fullName ? { kind: "notGranted", path, fullName, info } : reviewStep(path, info);
	};

	/** Leaves the open card for the next waiting folder's. */
	const showNext = () => {
		const next = waiting.current.shift();
		setInstallationNeeded(false);
		setStep(next ? cardFor(next) : undefined);
	};

	/** Adds the repositories, with those of waiting folders the app can see by now, then shows the next folder that needs a card. */
	const finish = async (urls: string[], repos: readonly CloudCpGitHubAppRepository[]) => {
		const joining = [...urls];
		const stillWaiting = waiting.current.filter(({ info }) => {
			const seen = grantedRepositoryForRemote(info.remote, [...repos]);
			if (seen) joining.push(canonicalGitHubUrl(seen.fullName));
			return !seen;
		});
		const fresh = joining.filter((url, index) =>
			!latestExisting.current.some((other) => sameRepository(other, url)) && joining.findIndex((other) => sameRepository(other, url)) === index);
		if (fresh.length) await onRepos(fresh);
		waiting.current = stillWaiting;
		showNext();
	};

	const freeRepositoryName = (path: string) => {
		const name = gitHubRepositoryNameFromFolder(folderLabel(path));
		let free = name;
		for (let n = 2; createdNames.current.has(free.toLowerCase()); n += 1) free = suffixedName(name, n, MAX_GITHUB_REPOSITORY_NAME_LENGTH);
		return free;
	};

	const reviewStep = (path: string, info: LocalFolderInfo): FolderStep => ({
		kind: "review",
		path,
		info,
		name: freeRepositoryName(path),
		owner: defaultOwner,
	});

	const openFolder = async () => {
		const paths = [...new Set(await aoBridge.app.chooseDirectories(t("projectBots.cloudRepos.chooseFolder")))];
		if (!paths.length) return;
		setConnectedHere(false);
		setError(undefined);
		setRefused([]);
		waiting.current = [];
		const repos = github.repositories.data ?? [];
		const failed: string[] = [];
		try {
			for (const path of paths) {
				setStep({ kind: "checking", path });
				const info = await describeLocalFolder(path);
				// A folder picked alone says this on its review card.
				if (paths.length > 1 && info.refusal && !gitHubFullNameFromRemote(info.remote)) {
					const { message } = folderPushErrorText(t, info.refusal, path);
					failed.push(message.includes(folderLabel(path)) ? message : `${folderLabel(path)}: ${message}`);
				} else waiting.current.push({ path, info });
			}
			setRefused(failed);
			await finish([], repos);
		} catch (err) {
			setRefused([...failed, apiErrorMessage(err, t("bots.repos.addFailed"))]);
			waiting.current = waiting.current.filter(({ info }) => !grantedRepositoryForRemote(info.remote, repos));
			showNext();
		}
	};

	const upload = async (path: string, info: LocalFolderInfo, name: string, owner: string, uploaded?: string) => {
		setError(undefined);
		setInstallationNeeded(false);
		setConnectedHere(false);
		if (!cloudOrgId) return;
		if (info.refusal) {
			setError(folderPushErrorText(t, info.refusal, path));
			return;
		}
		const clash = !uploaded && owner ? cloudReposProblem(t, [...latestExisting.current, canonicalGitHubUrl(`${owner}/${name.trim()}`)]) : undefined;
		if (clash) {
			setError({ message: clash.message });
			return;
		}
		setStep({ kind: "uploading", path });
		let url = uploaded;
		try {
			if (!url) {
				const created = await createFolderRepository(client, cloudOrgId, { name: name.trim(), ...(owner ? { owner } : {}) });
				await pushFolderToCreatedRepository(path, created);
				url = createdRepositoryUrl(created);
			}
			// The new repository joins the granted ones before it is picked, so it is listed by its full name and can be saved.
			const repos = (await github.repositories.refetch())?.data ?? github.repositories.data ?? [];
			createdNames.current.add(name.trim().toLowerCase());
			await finish([url], repos);
		} catch (err) {
			// Back on the review with the name and owner as they were typed, to fix and try again.
			setStep({ kind: "review", path, info, name, owner, created: url });
			setInstallationNeeded(err instanceof CloudCpError && (err.code === "github_installation_required" || err.code === "github_installation_ineligible"));
			setError(err instanceof FolderPushError ? folderPushErrorText(t, err, path) : { message: apiErrorMessage(err, t("bots.repos.addFailed")) });
		}
	};

	const giveAccess = async (path: string, info: LocalFolderInfo) => {
		setError(undefined);
		await connectGitHub();
		// Back from GitHub: the folder joins as its repository once the app sees it.
		const repos = (await github.repositories.refetch()).data ?? [];
		const now = grantedRepositoryForRemote(info.remote, repos);
		if (!now) {
			setStep(cardFor({ path, info }));
			return;
		}
		try {
			await finish([canonicalGitHubUrl(now.fullName)], repos);
		} catch (err) {
			setError({ message: apiErrorMessage(err, t("bots.repos.addFailed")) });
		}
	};

	const progress = step?.kind === "checking" || step?.kind === "uploading"
		? {
			path: step.path,
			folder: folderLabel(step.path),
			text: t(step.kind === "checking" ? "projectBots.cloudRepos.checking" : "projectBots.cloudRepos.uploading", { folder: folderLabel(step.path) }),
		}
		: undefined;
	let element: ReactNode = null;
	if (progress) {
		element = progressInRow ? null : (
			<div className={SETUP_CARD_CLASS} role="status">
				<p className="px-1 text-sm text-muted-foreground">{progress.text}</p>
			</div>
		);
	} else if (step?.kind === "notGranted") {
		element = (
			<div className={SETUP_CARD_CLASS} data-cloud-repo-step="not-granted">
				<p className="px-1 text-sm font-medium text-foreground">{t("projectBots.cloudRepos.notGrantedTitle", { repository: step.fullName })}</p>
				<p className="px-1 text-xs text-muted-foreground">{t("projectBots.cloudRepos.notGrantedHint", { folder: folderLabel(step.path), repository: step.fullName })}</p>
				{/* The two ways to add this folder share the row. Upload a copy opens the review, whose Back leaves the card. */}
				<div className="mt-1 flex items-center gap-2 border-t border-border px-0.5 pt-2">
					{/* What a copy is shows on hover; the review card it opens is where the copy is decided. */}
					<Button type="button" size="sm" variant="secondary" className="min-w-0 flex-1" title={t("projectBots.cloudRepos.uploadCopyHint", { repository: step.fullName })} onClick={() => setStep(reviewStep(step.path, step.info))}>{t("projectBots.cloudRepos.uploadCopy")}</Button>
					<Button type="button" size="sm" variant="primary" className="min-w-0 flex-1" disabled={github.busy} onClick={() => void giveAccess(step.path, step.info)}>
						<GitHubIcon className="size-icon-sm" />
						{t("projectBots.cloudRepos.giveAccess")}
					</Button>
				</div>
			</div>
		);
	} else if (step?.kind === "review") {
		const ownerChoices = accounts;
		const owner = step.owner || defaultOwner;
		const nameInvalid = !isValidGitHubRepositoryName(step.name.trim());
		const joined = Boolean(step.created) && existing.some((url) => sameRepository(url, step.created!));
		const clash = owner && !nameInvalid && !joined ? cloudReposProblem(t, [...existing, step.created ?? canonicalGitHubUrl(`${owner}/${step.name.trim()}`)]) : undefined;
		element = (
			<div className={SETUP_CARD_CLASS} data-cloud-repo-step="review">
				<div className="flex items-center gap-2 px-1">
					<p className="min-w-0 flex-1 text-sm font-medium text-foreground">{t("projectBots.cloudRepos.reviewTitle", { folder: folderLabel(step.path) })}</p>
					{/* A fact, not a field: the copy is always private. */}
					<Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">{t("bots.repoSetup.private")}</Badge>
				</div>
				<p className="px-1 text-xs text-muted-foreground">{t("projectBots.cloudRepos.reviewHint")}</p>
				<ul className="flex flex-col gap-1 px-1 text-xs text-muted-foreground">
					<li>{step.info.committed ? committedUploadHint(t, step.info.committed) : t("projectBots.cloudRepos.uploadsFiles")}</li>
					{step.info.leftOut?.length ? <li>{leftOutNotice(t, step.info.leftOut)}</li> : null}
				</ul>
				<div className="grid grid-cols-2 items-end gap-2 px-1">
					<label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
						{t("bots.repoSetup.owner")}
						<Select value={owner} onValueChange={(owner) => setStep({ ...step, owner })} disabled={ownerChoices.length < 2 || Boolean(step.created)}>
							<SelectTrigger aria-label={t("bots.repoSetup.owner")}><SelectValue placeholder={t("bots.repoSetup.ownerPlaceholder")} /></SelectTrigger>
							<SelectContent>
								{ownerChoices.map((owner) => <SelectItem key={owner} value={owner}>{owner}</SelectItem>)}
							</SelectContent>
						</Select>
					</label>
					<label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
						{t("bots.repoSetup.name")}
						<Input value={step.name} onChange={(event) => setStep({ ...step, name: event.target.value })} aria-invalid={nameInvalid} disabled={Boolean(step.created)} />
					</label>
				</div>
				{/* A failed upload says why under the fields it asks to change. */}
				{error ? <p role="alert" className="px-1 text-xs text-error" title={error.detail}>{error.message}</p> : clash ? <p role="alert" className="px-1 text-xs text-error">{clash.message}</p> : null}
				{error && installationNeeded ? (
					<CloudGitHubConnectCard
						connection={{ ...github, connect: () => { setConnectedHere(true); return connectGitHub(); } }}
						disabled={false}
					/>
				) : null}
				{connectedHere || github.busy ? <CloudGitHubConnectionStatus connection={github} cardShown={Boolean(error && installationNeeded)} /> : null}
				<div className="mt-1 flex items-center gap-1.5 border-t border-border px-0.5 pt-2">
					<Button type="button"
						size="sm"
						variant="secondary"
						onClick={() => {
							if (github.busy) github.cancelConnect();
							setConnectedHere(false);
							setError(undefined);
							showNext();
						}}
					>
						{t("bots.repoSetup.back")}
					</Button>
					<span className="flex-1" />
					<Button type="button" size="sm" variant="primary" disabled={nameInvalid || !owner || Boolean(clash) || github.busy} onClick={() => void upload(step.path, step.info, step.name, owner, step.created)}>
						{step.created ? t("createProject.retry") : t("projectBots.cloudRepos.createAndUpload")}
					</Button>
				</div>
			</div>
		);
	}
	// The review card shows its own error, under its fields.
	const errorElement = error && step?.kind !== "review" ? (
		<p role="alert" className="whitespace-pre-line text-sm text-error" title={error.detail}>{error.message}</p>
	) : null;
	const refusedElement = refused.length ? <p role="alert" className="whitespace-pre-line text-sm text-error">{refused.join("\n")}</p> : null;

	// A connection whose GitHub authorization ended lists none of its repositories, while the organization still
	// counts as connected and another account's repositories may still be listed: say so, with the way back.
	// The sync after GitHub's approval can still fail once the flag has cleared, so an attempt started here keeps its status.
	const authorization = github.authorizationRequired || (connectStarted && (github.busy || github.error)) ? (
		<div className="flex flex-col gap-2" data-cloud-repo-authorize="">
			{github.authorizationRequired ? (
				<div className="flex items-center gap-3 px-3 py-1">
					<p className="min-w-0 flex-1 text-xs text-muted-foreground">
						{github.busy ? t("createProject.githubAuthorizeInBrowser") : t("createProject.authorizeGitHubHint", { accounts: github.authorizationAccounts })}
					</p>
					<Button type="button" variant="secondary" size="sm" disabled={github.busy} onClick={() => void connectGitHub(true)}>
						<GitHubIcon className="size-icon-sm" />
						{github.busy ? t("createProject.githubWaiting") : t("createProject.authorizeGitHub")}
					</Button>
				</div>
			) : null}
			<CloudGitHubConnectionStatus connection={github} cardShown={github.authorizationRequired} />
		</div>
	) : null;

	return {
		granted,
		/** Asks to authorize GitHub again, while a connected account's authorization has ended. */
		authorization,
		/** No connected account works: `authorization` stands in for picking repositories until one does. */
		needsAuthorization: github.authorizationRequired && github.activeInstallations.every((installation) => installation.userAuthorizationRequired === true),
		connected: github.appConnected,
		connecting: github.busy,
		connect: () => void connectGitHub(true),
		openFolder: () => void openFolder(),
		busy: Boolean(step) && step?.kind !== "review" && step?.kind !== "notGranted",
		progress,
		/** A folder's card is open (asking for access, or reviewing an upload): it stands in for the repos question. */
		asking: step?.kind === "review" || step?.kind === "notGranted",
		element: element || errorElement || refusedElement ? <div className="flex flex-col gap-2">{element}{errorElement}{refusedElement}</div> : null,
	};
}

/**
 * Picks granted repositories to add, grouped by GitHub account. Repositories
 * from every account the GitHub App is installed on can join the same bot.
 */
export function CloudRepoPickerDialog({ open, onOpenChange, granted, existing, authorization, needsAuthorization, onAdd, onGiveAccess }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	granted: readonly CloudRepoChoice[];
	existing: readonly string[];
	authorization?: ReactNode;
	/** Lists no granted repository until a connected account works; a public one can still be added by URL. */
	needsAuthorization?: boolean;
	onAdd: (urls: string[]) => Promise<unknown>;
	onGiveAccess: () => void;
}) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const [picked, setPicked] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	// Until a connected account works again only a public repository, by its URL, can be picked.
	const listed = needsAuthorization ? [] : granted;
	const shown = listed.filter((repo) =>
		!existing.some((url) => sameRepository(url, repo.url)) && repositoryMatchesQuery(repo, query));
	const typed = typedGitHubRepository(query, listed);
	const typedNew = typed && !existing.some((url) => sameRepository(url, typed.url)) ? typed : undefined;
	// Ones added by URL stay listed while the search moves on.
	const pickedByUrl = picked.filter((url) => !listed.some((repo) => sameRepository(repo.url, url)) && !(typedNew && sameRepository(typedNew.url, url)));
	const owners = [...new Set(shown.map((repo) => repo.owner))];
	const isPicked = (url: string) => picked.some((item) => sameRepository(item, url));
	const togglePicked = (url: string, checked: boolean) =>
		setPicked((current) => (checked ? (current.some((item) => sameRepository(item, url)) ? current : [...current, url]) : current.filter((item) => !sameRepository(item, url))));
	const problem = cloudReposProblem(t, [...existing, ...picked.filter((url) => !existing.some((other) => sameRepository(other, url)))]);
	const close = (next: boolean) => {
		if (!next) {
			setPicked([]);
			setQuery("");
			setError(undefined);
		}
		onOpenChange(next);
	};
	const add = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await onAdd(picked);
			close(false);
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.repos.addFailed")));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent className="max-w-[min(520px,calc(100vw-24px))]" data-cloud-repo-picker="">
				<DialogHeader>
					<DialogTitle>{t("projectBots.cloudRepos.pickTitle")}</DialogTitle>
					<DialogDescription>{t("projectBots.cloudRepos.pickHint")}</DialogDescription>
				</DialogHeader>
				{authorization}
				<>
				<div className="relative">
					<Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-icon-sm -translate-y-1/2 text-muted-foreground" />
					<Input className="pl-8" value={query} placeholder={t("projectBots.cloudRepos.searchOrPaste")} aria-label={t("projectBots.cloudRepos.searchOrPaste")} onChange={(event) => setQuery(event.target.value)} />
				</div>
				<div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
					{[...(typedNew ? [typedNew.url] : []), ...pickedByUrl].map((url) => (
						<label key={url} className="flex min-h-9 items-center gap-3 rounded-md px-2 text-sm text-foreground hover:bg-interactive-hover" data-cloud-repo-by-url="">
							<Checkbox checked={isPicked(url)} disabled={busy} onCheckedChange={(checked) => togglePicked(url, checked === true)} />
							<GitHubIcon className="size-icon-sm shrink-0 text-muted-foreground" />
							<span className="min-w-0 flex-1 truncate">{t("projectBots.cloudRepos.addFromUrl", { repository: gitHubFullNameFromRemote(url) ?? url })}</span>
						</label>
					))}
					{owners.length === 0 && !typedNew && !pickedByUrl.length ? <p className="px-1 py-2 text-sm text-muted-foreground">{t("projectBots.cloudRepos.noneLeftOrPaste")}</p> : null}
					{owners.map((owner) => {
						return (
							<div key={owner} className="flex flex-col">
								<p className="flex items-center gap-1.5 px-1 pt-2 pb-1 text-xs font-medium text-muted-foreground">
									<GitHubIcon className="size-icon-xs" />
									{owner}
								</p>
								{shown.filter((repo) => repo.owner === owner).map((repo) => {
									const on = picked.includes(repo.url);
									return (
										<label key={repo.url} className="flex min-h-9 items-center gap-3 rounded-md px-2 text-sm text-foreground hover:bg-interactive-hover">
											<Checkbox
												checked={on}
												disabled={busy}
												onCheckedChange={(checked) => togglePicked(repo.url, checked === true)}
											/>
											<span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
											<span className="shrink-0 text-xs text-muted-foreground">{repo.isPrivate ? t("bots.repoSetup.private") : t("bots.repoSetup.public")}</span>
										</label>
									);
								})}
							</div>
						);
					})}
				</div>
				{error || problem ? <p role="alert" className="whitespace-pre-line text-sm text-error">{error ?? problem?.message}</p> : null}
				<DialogFooter className="flex-row items-center justify-center">
					<Button type="button" variant="secondary" size="sm" onClick={onGiveAccess}>
						<GitHubIcon className="size-icon-sm" />
						{t("projectBots.cloudRepos.giveAccessMore")}
					</Button>
					<Button type="button" variant="primary" size="sm" disabled={busy || picked.length === 0 || Boolean(problem)} onClick={() => void add()}>
						<Check aria-hidden="true" />
						{t("projectBots.cloudRepos.add")}
					</Button>
				</DialogFooter>
				</>
			</DialogContent>
		</Dialog>
	);
}

/**
 * The cloud "+ Repo" for an orchestrator that exists (panel and composer
 * tray): Add repositories opens the picker; Add a local folder resolves the
 * folders. Each repo saves to the bot at once. `menu(trigger)` is the menu on
 * the caller's trigger; `element` is a folder's card, for the caller to place.
 */
export function useCloudRepoAdder({ bot, saveRepos, cloudOrgId, enabled, disabled }: {
	bot: BotView;
	saveRepos: (paths: string[]) => Promise<unknown>;
	cloudOrgId?: string;
	enabled: boolean;
	disabled?: boolean;
}): { menu: (trigger: ReactNode, menuClassName?: string) => ReactNode; element: ReactNode } {
	const { t } = useTranslation();
	const existing = bot.repos.map((repo) => repo.path);
	// The repos as they are when the save runs: saving a list read before the folder dialog would drop ones added since.
	const latest = useRef(existing);
	latest.current = existing;
	const [pickerOpen, setPickerOpen] = useState(false);
	const sources = useCloudRepoSources({
		cloudOrgId,
		enabled,
		existing,
		onRepos: (urls) => saveRepos([...latest.current, ...urls]),
	});
	const menu = (trigger: ReactNode, menuClassName?: string) => (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild disabled={disabled || sources.busy}>
					{trigger}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className={menuClassName}>
					<DropdownMenuItem onSelect={() => setPickerOpen(true)}>
						<GitHubIcon className="size-icon-sm" />
						{sources.needsAuthorization ? t("createProject.authorizeGitHub") : t("projectBots.cloudRepos.addRepositories")}
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={sources.openFolder}>
						<FolderOpen aria-hidden="true" />
						{t("bots.repos.openFolder")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<CloudRepoPickerDialog
				open={pickerOpen}
				onOpenChange={setPickerOpen}
				granted={sources.granted}
				existing={existing}
				authorization={sources.authorization}
				needsAuthorization={sources.needsAuthorization}
				onAdd={(urls) => saveRepos([...existing, ...urls])}
				onGiveAccess={sources.connect}
			/>
		</>
	);
	return { menu, element: sources.element };
}

/** The cloud "+ Repo" as one row of a repo list: the menu on `trigger`, then a folder's card under it. */
export function CloudRepoAddRow({ bot, saveRepos, cloudOrgId, disabled, trigger, cardClassName, menuClassName }: {
	bot: BotView;
	saveRepos: (paths: string[]) => Promise<unknown>;
	cloudOrgId?: string;
	disabled?: boolean;
	trigger: ReactNode;
	/** Wraps the card, such as the tray's full-width row. */
	cardClassName?: string;
	menuClassName?: string;
}) {
	const adder = useCloudRepoAdder({ bot, saveRepos, cloudOrgId, enabled: true, disabled });
	return (
		<>
			{adder.menu(trigger, menuClassName)}
			{adder.element ? <div className={cardClassName}>{adder.element}</div> : null}
		</>
	);
}

export type CloudRepoSources = ReturnType<typeof useCloudRepoSources>;
