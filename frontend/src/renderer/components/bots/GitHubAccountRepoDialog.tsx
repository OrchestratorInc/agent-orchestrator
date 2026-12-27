import { Lock } from "@/components/app-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useHostGitHubRepos } from "../../hooks/useHostGitHubRepos";
import { apiErrorMessage } from "../../lib/api-client";
import { GitHubIcon } from "../GitHubIcon";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { Spinner } from "../ui/spinner";

/**
 * Picks one repository from the GitHub accounts gh is signed in to on the
 * machine a repo is cloned on (this one, or a host's), grouped by account.
 */
export function GitHubAccountRepoDialog({ open, onOpenChange, hostId, hostLabel, onPick }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	hostId?: string;
	hostLabel?: string;
	onPick: (cloneUrl: string) => void;
}) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const repos = useHostGitHubRepos(hostId, open);
	const needle = query.trim().toLowerCase();
	const accounts = (repos.data ?? []).map((account) => ({ ...account, shown: (account.repos ?? []).filter((repo) => repo.fullName.toLowerCase().includes(needle)) }));
	const close = (next: boolean) => {
		if (!next) setQuery("");
		onOpenChange(next);
	};
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent data-github-account-repos="">
				<DialogHeader>
					<DialogTitle>{t("bots.repos.fromGitHubTitle")}</DialogTitle>
					<DialogDescription>{hostLabel ? t("bots.repos.fromGitHubHostHint", { host: hostLabel }) : t("bots.repos.fromGitHubHint")}</DialogDescription>
				</DialogHeader>
				<Input value={query} autoFocus placeholder={t("createProject.searchRepositories")} aria-label={t("createProject.searchRepositories")} onChange={(event) => setQuery(event.target.value)} />
				<div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
					{repos.isLoading ? <div className="flex justify-center py-4"><Spinner /></div> : null}
					{repos.error ? <p role="alert" className="px-1 py-2 text-sm text-error">{apiErrorMessage(repos.error, t("bots.repos.fromGitHubFailed"))}</p> : null}
					{repos.data && repos.data.length === 0 ? <p className="px-1 py-2 text-sm text-muted-foreground">{t("bots.repos.fromGitHubSignedOut")}</p> : null}
					{accounts.map((account) => (
						<div key={account.login} className="flex flex-col">
							<p className="flex items-center gap-1.5 px-1 pt-2 pb-1 text-xs font-medium text-muted-foreground">
								<GitHubIcon className="size-icon-xs" />
								{account.login}
							</p>
							{account.error ? <p className="px-2 py-1 text-xs text-muted-foreground">{account.error}</p> : null}
							{account.shown.map((repo) => (
								<Pressable
									key={repo.fullName}
									onClick={() => {
										close(false);
										onPick(repo.cloneUrl);
									}}
									className="flex min-h-9 w-full items-center gap-3 rounded-md px-2 text-left text-sm text-foreground hover:bg-interactive-hover focus-visible:bg-interactive-hover"
								>
									<span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
									{repo.private ? <Lock aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
								</Pressable>
							))}
							{!account.error && account.shown.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">{needle ? t("projectBots.create.noReposMatch", { query: query.trim() }) : t("bots.repos.fromGitHubNone")}</p> : null}
						</div>
					))}
				</div>
			</DialogContent>
		</Dialog>
	);
}
