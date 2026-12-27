import { FolderOpen, GitBranch, Plus } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { usePreparedClone, type CloneProgress } from "../../hooks/usePreparedClone";
import { apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import CloneRepositoryDialog, { cloneParentKey, lastCloneParent, type CloneRepositoryDetails, type CloneRepositorySelection } from "../CloneRepositoryDialog";
import { GitHubIcon } from "../GitHubIcon";
import { RemoteDirectoryPicker } from "../RemoteDirectoryPicker";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { useOptionalBotOps } from "./bot-ops";
import { GitHubAccountRepoDialog } from "./GitHubAccountRepoDialog";

function defaultCloneDetails(hostId?: string): CloneRepositoryDetails {
	return { remoteUrl: "", destinationParent: lastCloneParent(hostId).parent };
}

function isAbort(error: unknown) {
	return error instanceof DOMException && error.name === "AbortError";
}

/**
 * Adding a repo to a bot from a local folder or a clone URL, with the same
 * folder picker and Clone Repository dialog projects use. A clone is checked
 * out without registering a project, then handed to the bot by path: bots
 * never create or read projects. `elements` holds the clone dialog and the
 * folder error, to render wherever the actions are offered.
 */
export function useBotRepoAdding({ onAdd, onAddFolders, existingPaths = [] }: {
	/** Adds the repo at this absolute path; a rejection is shown to the user. */
	onAdd: (path: string, signal?: AbortSignal) => Promise<unknown> | unknown;
	/** Adds the folders picked together; a rejection is shown to the user. */
	onAddFolders: (paths: string[]) => Promise<unknown> | unknown;
	existingPaths?: readonly string[];
}) {
	const { t } = useTranslation();
	// A self-hosted orchestrator's repos are folders on its machine: picked from
	// that machine's folders, never this one's, and cloned there.
	const host = useOptionalBotOps()?.host;
	const [remotePicking, setRemotePicking] = useState<"repo" | "clone">();
	const clone = usePreparedClone(host?.id);
	// The whole clone and add, or the add of a folder already there: Cancel also counts after the clone itself is done, until the repo is added.
	const cloning = useRef<AbortController | null>(null);
	useEffect(() => () => cloning.current?.abort(), []);
	const cancelClone = () => {
		cloning.current?.abort();
		clone.cancel();
		// At once: the request under way may take a while to settle, or never do.
		setActivity(null);
		setProgress(null);
	};
	const [cloneOpen, setCloneOpen] = useState(false);
	const [githubOpen, setGitHubOpen] = useState(false);
	const [details, setDetails] = useState<CloneRepositoryDetails>(() => defaultCloneDetails(host?.id));
	const [activity, setActivity] = useState<"cloning" | null>(null);
	const [progress, setProgress] = useState<CloneProgress | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [folderError, setFolderError] = useState<string | null>(null);

	const addFolders = async (paths: string[]) => {
		try {
			await onAddFolders(paths);
		} catch (err) {
			setFolderError(apiErrorMessage(err, t("bots.repos.addFailed")));
		}
	};

	const openFolder = async () => {
		setFolderError(null);
		if (host) {
			setRemotePicking("repo");
			return;
		}
		const paths = await aoBridge.app.chooseDirectories(t("orchestratorView.chooseRepoFolder"));
		if (paths.length) await addFolders(paths);
	};

	const closeClone = () => {
		cancelClone();
		setCloneOpen(false);
		setError(null);
	};

	const cloneAndAdd = async (selection: CloneRepositorySelection) => {
		setError(null);
		setActivity("cloning");
		const controller = new AbortController();
		cloning.current = controller;
		try {
			// A retry after the clone was done but not handed over finishes that one; its folder is already there.
			const prepared = (clone.matches(selection) ? clone.current() : null)
				?? await clone.prepare(selection.remoteUrl, selection.destinationParent, setProgress);
			// Keep the checkout and drop AO's claim to clean it up: it now belongs to the bot.
			await clone.cleanup();
			if (controller.signal.aborted) return;
			await onAdd(prepared.path, controller.signal);
			if (controller.signal.aborted) return;
			if (host) {
				// The dialog remembers this computer's folder itself.
				try {
					window.localStorage.setItem(cloneParentKey(host.id), selection.destinationParent);
				} catch {
					// Only the next default folder is lost.
				}
			}
			setCloneOpen(false);
			setDetails(defaultCloneDetails(host?.id));
		} catch (err) {
			if (!isAbort(err) && !controller.signal.aborted) setError(apiErrorMessage(err, t("bots.repos.cloneFailed")));
		} finally {
			// A cancelled run settling late leaves a newer one's progress alone.
			if (cloning.current === controller) {
				setActivity(null);
				setProgress(null);
			}
		}
	};

	const addExisting = async (path: string) => {
		const controller = new AbortController();
		cloning.current = controller;
		try {
			await onAdd(path, controller.signal);
			if (!controller.signal.aborted) closeClone();
		} catch (err) {
			if (!controller.signal.aborted) setError(apiErrorMessage(err, t("bots.repos.addFailed")));
		}
	};

	const elements = (
		<>
			{folderError ? (
				<p role="alert" className="whitespace-pre-line text-sm text-error">{folderError}</p>
			) : null}
			{host && remotePicking ? (
				<RemoteDirectoryPicker
					hostId={host.id}
					hostLabel={host.label}
					connected
					initialPath={remotePicking === "clone" ? details.destinationParent : ""}
					onClose={() => setRemotePicking(undefined)}
					onChoose={(path) => {
						setRemotePicking(undefined);
						if (remotePicking === "clone") setDetails((current) => ({ ...current, destinationParent: path }));
						else void addFolders([path]);
					}}
					onChooseMany={remotePicking === "repo" ? (paths) => {
						setRemotePicking(undefined);
						void addFolders(paths);
					} : undefined}
				/>
			) : null}
			{githubOpen ? <GitHubAccountRepoDialog
				open
				onOpenChange={setGitHubOpen}
				hostId={host?.id}
				hostLabel={host?.label}
				onPick={(remoteUrl) => {
					setError(null);
					setDetails((current) => ({ ...current, remoteUrl }));
					setCloneOpen(true);
				}}
			/> : null}
			<CloneRepositoryDialog
				backdrop
				remote={Boolean(host)}
				onChooseRemoteDestination={() => setRemotePicking("clone")}
				open={cloneOpen}
				disabled={activity !== null}
				cloning={activity === "cloning"}
				activity={activity}
				progress={progress}
				error={error}
				value={details}
				existingProjectPaths={existingPaths}
				onChange={(next) => {
					setDetails(next);
					setError(null);
				}}
				onBack={closeClone}
				onClose={closeClone}
				onCancel={cancelClone}
				onCheckDestination={clone.checkDestination}
				onUseExisting={(path) => void addExisting(path)}
				onContinue={(selection) => void cloneAndAdd(selection)}
				onError={setError}
			/>
		</>
	);

	return { openFolder: () => void openFolder(), openClone: () => setCloneOpen(true), openGitHub: () => setGitHubOpen(true), elements };
}

/** The "Add repo" menu: add local folders, pick a repo from the machine's GitHub accounts, or clone one by URL. */
export function BotRepoAdder({
	onAdd,
	onAddFolders,
	disabled,
	existingPaths = [],
	trigger,
	menuClassName,
}: {
	/** Adds the repo at this absolute path; a rejection is shown to the user. */
	onAdd: (path: string, signal?: AbortSignal) => Promise<unknown> | unknown;
	/** Adds the folders picked together; a rejection is shown to the user. */
	onAddFolders: (paths: string[]) => Promise<unknown> | unknown;
	disabled?: boolean;
	existingPaths?: readonly string[];
	/** Replaces the default "Add repo" button. */
	trigger?: ReactNode;
	menuClassName?: string;
}) {
	const { t } = useTranslation();
	const adding = useBotRepoAdding({ onAdd, onAddFolders, existingPaths });
	const host = useOptionalBotOps()?.host;
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild disabled={disabled}>
					{trigger ?? (
						<Button type="button" variant="ghost" size="sm">
							<Plus aria-hidden="true" />
							{t("bots.repos.add")}
						</Button>
					)}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className={menuClassName}>
					<DropdownMenuItem onSelect={adding.openFolder}>
						<FolderOpen aria-hidden="true" />
						<span className="min-w-0 wrap-anywhere">{host ? t("bots.repos.openHostFolder", { host: host.label }) : t("bots.repos.openFolder")}</span>
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={adding.openGitHub}>
						<GitHubIcon className="size-icon-sm" />
						{t("bots.repos.fromGitHub")}
					</DropdownMenuItem>
					<DropdownMenuItem onSelect={adding.openClone}>
						<GitBranch aria-hidden="true" />
						{t("bots.repos.clone")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{adding.elements}
		</>
	);
}
