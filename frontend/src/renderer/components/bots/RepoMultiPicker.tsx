import { Check, Lock, Plus, Search } from "@/components/app-icons";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { sameRepository, typedGitHubRepository } from "../../lib/cloud-project-repos";
import { cn } from "../../lib/utils";
import { portaledListScroll } from "../SearchablePicker";
import { Pressable } from "../ui/pressable";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { CloudRepoChoice } from "./CloudRepoSources";

/**
 * Orchestrator V2's repository dropdown: it stays open while repositories are
 * ticked and unticked, and each one joins the caller's picks at once. The
 * search box keeps the focus: arrows move, Enter ticks, Escape closes. A
 * GitHub URL (or owner/name) typed there that the list doesn't hold is offered
 * first, to add by URL.
 */
export function RepoMultiPicker({ trigger, repos, picked, action, onToggle }: {
	/** The button that opens it. */
	trigger: ReactNode;
	repos: readonly CloudRepoChoice[];
	/** The picked repositories, by URL. */
	picked: readonly string[];
	/** Pinned below the repositories, such as giving the GitHub App access to another account. */
	action?: { label: string; onSelect: () => void; disabled?: boolean };
	onToggle: (url: string, on: boolean) => void;
}) {
	const { t } = useTranslation();
	const listId = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const isPicked = (repo: CloudRepoChoice) => picked.some((url) => sameRepository(url, repo.url));
	const typed = typedGitHubRepository(query, repos);
	const shown = [...(typed ? [typed] : []), ...repos.filter((repo) => repo.fullName.toLowerCase().includes(query.trim().toLowerCase()))];
	const optionId = (index: number) => `${listId}-${index}`;
	const move = (index: number) => {
		setActive(index);
		document.getElementById(optionId(index))?.scrollIntoView?.({ block: "nearest" });
	};
	const toggle = (repo: CloudRepoChoice | undefined) => {
		if (repo) onToggle(repo.url, !isPicked(repo));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Enter") {
			event.preventDefault();
			toggle(shown[active]);
		} else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length > 0) {
			event.preventDefault();
			move((active + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
		}
	};
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				setQuery("");
				setActive(0);
			}}
		>
			<PopoverTrigger asChild>{trigger}</PopoverTrigger>
			<PopoverContent align="start" aria-label={t("projectBots.cloudRepos.addRepositories")} className="w-(--radix-popover-trigger-width) min-w-56 overflow-hidden p-0">
				<div className="flex h-10 items-center gap-2 border-b border-border px-3">
					<Search aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					<input
						autoFocus
						role="combobox"
						aria-expanded
						aria-autocomplete="list"
						aria-controls={listId}
						aria-activedescendant={shown[active] ? optionId(active) : undefined}
						aria-label={t("projectBots.cloudRepos.searchOrPaste")}
						placeholder={t("projectBots.cloudRepos.searchOrPaste")}
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setActive(0);
						}}
						onKeyDown={onKeyDown}
						className="h-full min-w-0 flex-1 bg-transparent text-control text-foreground outline-none placeholder:text-muted-foreground"
					/>
					<span aria-live="polite" className="shrink-0 text-xs text-muted-foreground">{picked.length ? t("projectBots.create.reposSelected", { count: picked.length }) : null}</span>
				</div>
				<div ref={portaledListScroll} id={listId} role="listbox" aria-multiselectable aria-label={t("projectBots.cloudRepos.addRepositories")} className="settings-thin-scrollbar max-h-72 overflow-y-auto overscroll-contain p-1">
					{shown.length === 0 ? <p className="px-3 py-5 text-center text-xs text-muted-foreground">{repos.length ? t("projectBots.create.noReposMatch", { query: query.trim() }) : t("projectBots.cloudRepos.noneLeftOrPaste")}</p> : null}
					{shown.map((repo, index) => {
						const on = isPicked(repo);
						return (
							<div
								key={repo.url}
								id={optionId(index)}
								role="option"
								aria-selected={on}
								aria-label={repo === typed ? t("projectBots.cloudRepos.addFromUrl", { repository: repo.fullName }) : repo.fullName}
								// The search box keeps the focus, so the keyboard still works after a click.
								onMouseDown={(event) => event.preventDefault()}
								onMouseMove={() => setActive(index)}
								onClick={() => toggle(repo)}
								className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2 text-control text-foreground", index === active && "bg-accent")}
							>
								<span aria-hidden="true" className={cn("grid size-4 shrink-0 place-items-center rounded-sm border border-border-strong bg-input/90 text-primary-foreground", on && "border-primary bg-primary")}>
									{on ? <Check className="size-icon-xs" /> : null}
								</span>
								<span className="min-w-0 flex-1 truncate">{repo === typed ? t("projectBots.cloudRepos.addFromUrl", { repository: repo.fullName }) : repo.fullName}</span>
								{repo.isPrivate ? <Lock aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
							</div>
						);
					})}
				</div>
				{action ? (
					<div className="border-t border-border p-1">
						<Pressable
							disabled={action.disabled}
							onClick={() => { setOpen(false); action.onSelect(); }}
							className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-control text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:bg-accent disabled:opacity-60"
						>
							<Plus className="size-icon-sm shrink-0" aria-hidden="true" />
							<span className="min-w-0 flex-1 truncate">{action.label}</span>
						</Pressable>
					</div>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
