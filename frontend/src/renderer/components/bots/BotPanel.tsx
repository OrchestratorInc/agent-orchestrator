import { Plus, X } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useBotSessions, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BotLookPopover } from "./BotLookPopover";
import { BotRepoAdder } from "./BotRepoAdder";
import { useBotRepoAdd } from "./BotRepoSetup";
import { BotSessionList } from "./BotSessionList";

function Section({ id, title, action, hideTitle, children }: { id?: string; title: string; action?: ReactNode; hideTitle?: boolean; children: ReactNode }) {
	return (
		<section id={id} className="flex flex-col gap-2" aria-label={title}>
			{hideTitle ? null : (
				<div className="flex min-h-7 items-center justify-between gap-2">
					<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
					{action}
				</div>
			)}
			{children}
		</section>
	);
}

/** The rounded box each section's content sits in. */
const CARD = "overflow-hidden rounded-xl border border-border bg-card";

function ErrorText({ error }: { error?: string }) {
	return error ? <p role="alert" className="text-sm text-error">{error}</p> : null;
}

function NameField({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const [name, setName] = useState(bot.name);
	// Escape blurs the field before the restored name renders; this stops that blur from saving the edit.
	const cancelled = useRef(false);
	useEffect(() => setName(bot.name), [bot.name]);
	const save = () => {
		const next = name.trim();
		if (cancelled.current || !next || next === bot.name) {
			cancelled.current = false;
			setName(bot.name);
			return;
		}
		update.mutate({ botId: bot.id, name: next });
	};
	return (
		<div className="flex w-full min-w-0 flex-col items-center gap-1">
			<Input
				aria-label={t("bots.name")}
				value={name}
				maxLength={64}
				disabled={update.isPending}
				// An inline edit: plain text at rest, the field's focus ring while editing.
				data-field="inline"
				onChange={(event) => setName(event.target.value)}
				onBlur={save}
				onKeyDown={(event) => {
					if (event.key === "Enter") event.currentTarget.blur();
					if (event.key === "Escape") {
						cancelled.current = true;
						setName(bot.name);
						event.currentTarget.blur();
					}
				}}
				className="h-8 max-w-full rounded-md border-0 bg-transparent text-center text-lg font-semibold shadow-none focus-visible:ring-1"
			/>
			<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
		</div>
	);
}

/** A bot's repos as a card: each with its branch and remove, then Add repo. `hideTitle` drops the heading where the page already names it (bot settings). */
/** `grouped` draws the list as a settings group (the bot settings dialog) instead of the panel's card. */
export function BotReposSection({ bot, hideTitle, grouped }: { bot: Bot; hideTitle?: boolean; grouped?: boolean }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	// A folder that isn't a Git repo on a remote yet gets a setup card here and joins once it's set up.
	const adding = useBotRepoAdd(bot, setRepos);
	return (
		<Section id="bot-panel-repos" title={t("bots.repos.title")} hideTitle={hideTitle}>
			<ul className={grouped ? "settings-grouped-rows flex flex-col" : cn(CARD, "divide-y divide-border")}>
				{bot.repos.map((repo) => (
					<li key={repo.id} className={cn("group flex min-w-0 items-center px-3", grouped ? "min-h-11.5 gap-3" : "min-h-10 gap-2.5")}>
						<WorkspaceEntryIcon kind="dir" name={repo.name} />
						<span className="min-w-0 flex-1 truncate text-sm text-foreground" title={repo.path}>{repo.name}</span>
						{repo.defaultBranch ? <span className="shrink-0 text-xs text-muted-foreground">{repo.defaultBranch}</span> : null}
						<Button
							variant="destructive-ghost"
							size="icon-xs"
							className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
							aria-label={t("bots.repos.remove", { name: repo.name })}
							title={t("bots.repos.remove", { name: repo.name })}
							disabled={replace.isPending}
							onClick={() => void setRepos(botRepoInputs(bot.repos.filter((item) => item.id !== repo.id))).catch(() => undefined)}
						>
							<X aria-hidden="true" />
						</Button>
					</li>
				))}
				<li>
					<BotRepoAdder
						disabled={replace.isPending || adding.settingUp}
						existingPaths={bot.repos.map((repo) => repo.path)}
						onAdd={adding.add}
						trigger={
							<Button type="button" variant="ghost" size="none" className={cn("flex w-full items-center justify-start rounded-none px-3 text-sm text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60", grouped ? "min-h-11.5 gap-3" : "min-h-10 gap-2.5")}>
								<Plus aria-hidden="true" className="size-icon-md shrink-0" />
								{t("bots.repos.add")}
							</Button>
						}
					/>
				</li>
			</ul>
			{adding.element}
			<ErrorText error={replace.error ? apiErrorMessage(replace.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/**
 * A bot's details, in the same right rail as a session's: its look and name
 * at the top (the look opens the character and colour picker), then the
 * sessions it started and its repos, each in a rounded box. The workers' PR
 * settings are in bot settings. Every field saves as it changes.
 */
export function BotPanel({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const sessionsQuery = useBotSessions(bot.id, bot.homeSessionId);
	const sessions = sessionsQuery.data ?? [];
	// A retry of a failed first read goes back to pending; still failed until a list arrives, so the
	// list below (which reads the same query) stays mounted instead of retrying on every mount.
	const sessionsFailed = sessionsQuery.isError || (sessionsQuery.data === undefined && sessionsQuery.errorUpdateCount > 0);
	const { character } = parseBotLook(bot.color);
	return (
		<div className="flex flex-col gap-6 p-4">
			<div className="flex flex-col items-center gap-1 text-center">
				<BotLookPopover
					name={bot.name}
					look={bot.color}
					size="lg"
					mascotClassName="size-16"
					shadow
					disabled={update.isPending}
					onChange={(color) => update.mutate({ botId: bot.id, color })}
				/>
				<NameField bot={bot} />
				<span className="text-xs text-muted-foreground">{t(BOT_CHARACTER_LABEL_KEYS[character].name)}</span>
			</div>
			{/* Only once the bot has sessions, or to say they couldn't be read. */}
			{sessions.length || sessionsFailed ? (
				<Section id="bot-panel-sessions" title={t("bots.sessions.title")}>
					<BotSessionList botId={bot.id} homeSessionId={bot.homeSessionId} />
				</Section>
			) : null}
			<BotReposSection bot={bot} />
		</div>
	);
}
