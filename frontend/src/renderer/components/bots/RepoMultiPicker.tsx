import { Check, Lock, Search } from "@/components/app-icons";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { sameRepository } from "../../lib/cloud-project-repos";
import { cn } from "../../lib/utils";
import { portaledListScroll } from "../SearchablePicker";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import type { CloudRepoChoice } from "./CloudRepoSources";

/**
 * Orchestrator V2's repository dropdown: it stays open while repositories are
 * ticked and unticked, and each one joins the caller's picks at once. The
 * search box keeps the focus: arrows move, Enter ticks, Escape closes.
 */
export function RepoMultiPicker({ trigger, repos, picked, account, onToggle }: {
	/** The button that opens it. */
	trigger: ReactNode;
	repos: readonly CloudRepoChoice[];
	/** The picked repositories, by URL. */
	picked: readonly string[];
	/** The GitHub account the picks come through: another account's repositories can't join them. */
	account?: string;
	onToggle: (url: string, on: boolean) => void;
}) {
	const { t } = useTranslation();
	const listId = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const isPicked = (repo: CloudRepoChoice) => picked.some((url) => sameRepository(url, repo.url));
	const isBlocked = (repo: CloudRepoChoice) => !isPicked(repo) && Boolean(account) && repo.owner.toLowerCase() !== account;
	const shown = repos.filter((repo) => repo.fullName.toLowerCase().includes(query.trim().toLowerCase()));
	const optionId = (index: number) => `${listId}-${index}`;
	const move = (index: number) => {
		setActive(index);
		document.getElementById(optionId(index))?.scrollIntoView?.({ block: "nearest" });
	};
	const toggle = (repo: CloudRepoChoice | undefined) => {
		if (repo && !isBlocked(repo)) onToggle(repo.url, !isPicked(repo));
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
						aria-label={t("createProject.searchRepositories")}
						placeholder={t("createProject.searchRepositories")}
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
					{shown.length === 0 ? <p className="px-3 py-5 text-center text-xs text-muted-foreground">{repos.length ? t("projectBots.create.noReposMatch", { query: query.trim() }) : t("projectBots.cloudRepos.noneLeft")}</p> : null}
					{shown.map((repo, index) => {
						const on = isPicked(repo);
						const blocked = isBlocked(repo);
						return (
							<div
								key={repo.url}
								id={optionId(index)}
								role="option"
								aria-selected={on}
								aria-disabled={blocked || undefined}
								aria-label={repo.fullName}
								// The search box keeps the focus, so the keyboard still works after a click.
								onMouseDown={(event) => event.preventDefault()}
								onMouseMove={() => setActive(index)}
								onClick={() => toggle(repo)}
								className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2 text-control text-foreground", index === active && "bg-accent", blocked && "opacity-50")}
							>
								<span aria-hidden="true" className={cn("grid size-4 shrink-0 place-items-center rounded-sm border border-border-strong bg-input/90 text-primary-foreground", on && "border-primary bg-primary")}>
									{on ? <Check className="size-icon-xs" /> : null}
								</span>
								<span className="min-w-0 flex-1 truncate">{repo.fullName}</span>
								{blocked ? <span className="shrink-0 text-xs text-muted-foreground">{t("projectBots.cloudRepos.otherAccount")}</span> : null}
								{repo.isPrivate ? <Lock aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
							</div>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
}
