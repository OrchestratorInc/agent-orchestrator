import { Clock, Eye, Plus, Trash2, X } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { OrchestratorFollowUp } from "../../hooks/useOrchestratorFollowUps";
import type { MessageKey } from "../../i18n";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { NO_WORKER_FILTERS, workerRepositories, type WorkerFilters } from "../../lib/worker-groups";
import { setSessionListSort, useSessionListOptions } from "../../lib/worker-list-options";
import { WorkerFilterChips, WorkerFilterMenu, WorkerViewMenu } from "../WorkerListControls";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { BotLookPopover } from "./BotLookPopover";
import { BotRepoAdder } from "./BotRepoAdder";
import { CloudRepoAddRow } from "./CloudRepoSources";
import { useBotRepoAdd } from "./BotRepoSetup";
import { BotSessionList, matchingBotSessions } from "./BotSessionList";
import { followUpCondition, followUpTimeText, isReminder } from "./OrchestratorFollowUpLine";
import { BOT_PANEL_LIST_LIMIT, ShowMoreRow } from "./ShowMoreRow";
import { BotSubagentList } from "./BotSubagentList";
import type { SubagentEntry } from "../chat/subagent-team";
import { type BotView, useBotOps } from "./bot-ops";

function Section({ id, title, detail, action, hideTitle, children }: { id?: string; title: string; detail?: string; action?: ReactNode; hideTitle?: boolean; children: ReactNode }) {
	return (
		<section id={id} className="flex flex-col gap-2" aria-label={title}>
			{hideTitle ? null : (
				<div className="flex min-h-7 items-center justify-between gap-2">
					<h3 className="flex shrink-0 items-baseline gap-1.5 text-xs font-medium text-muted-foreground">
						{title}
						{detail ? <span className="font-normal tabular-nums">{detail}</span> : null}
					</h3>
					{action}
				</div>
			)}
			{children}
		</section>
	);
}

/** The rounded box each section's content sits in. */
const CARD = "overflow-hidden rounded-xl bg-card";

function ErrorText({ error }: { error?: string }) {
	return error ? <p role="alert" className="text-sm text-error">{error}</p> : null;
}

function NameField({ bot }: { bot: BotView }) {
	const { t } = useTranslation();
	const ops = useBotOps();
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
		ops.update({ name: next });
	};
	return (
		<div className="flex w-full min-w-0 flex-col items-center gap-1">
			<Input
				aria-label={t("bots.name")}
				value={name}
				maxLength={64}
				disabled={ops.updating || ops.readOnly}
				// Plain text, with no fill even while it is being edited.
				data-field="none"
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
				className="h-8 max-w-full rounded-md border-0 bg-transparent text-center text-lg font-semibold shadow-none focus-visible:ring-1 focus-visible:ring-(--field-edge-focus)"
			/>
			<ErrorText error={ops.updateError ? apiErrorMessage(ops.updateError, t("bots.saveFailed")) : undefined} />
		</div>
	);
}

/** A bot's repos as a card: each with its remove, then Add repo. `hideTitle` drops the heading where the page already names it (bot settings). */
/** `grouped` draws the list as a settings group (the bot settings dialog) instead of the panel's card. */
export function BotReposSection({ bot, hideTitle, grouped, capped }: { bot: BotView; hideTitle?: boolean; grouped?: boolean; /** Shows the first few repos, then Show more. */ capped?: boolean }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const cut = capped && !expanded && bot.repos.length > BOT_PANEL_LIST_LIMIT;
	const shown = cut ? bot.repos.slice(0, BOT_PANEL_LIST_LIMIT) : bot.repos;
	const ops = useBotOps();
	// A folder that isn't a Git repo on a remote yet gets a setup card here and joins once it's set up.
	const adding = useBotRepoAdd(bot, ops.saveRepos);
	// A repo that fails to join says so where it was added, so the list shows only a failed removal.
	const [removeError, setRemoveError] = useState<unknown>();
	const addTrigger = (
		<Button type="button" variant="ghost" size="none" className={cn("flex w-full items-center justify-start rounded-none text-sm text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60", grouped ? "min-h-10 gap-3 px-(--settings-row-inset) focus-visible:ring-inset" : "min-h-10 gap-2.5 px-3")}>
			<Plus aria-hidden="true" className="size-icon-sm shrink-0" />
			{t("bots.repos.add")}
		</Button>
	);
	return (
		<Section id="bot-panel-repos" title={t("bots.repos.title")} hideTitle={hideTitle}>
			<ul className={grouped ? "settings-grouped-rows flex flex-col" : cn(CARD, "divide-y divide-border")}>
				{shown.map((repo) => (
					<li key={repo.id} className={cn("group flex min-w-0 items-center", grouped ? "min-h-10 gap-3 px-(--settings-row-inset)" : "min-h-10 gap-2.5 px-3")}>
						<WorkspaceEntryIcon kind="dir" name={repo.name} />
						<span className="min-w-0 flex-1 truncate text-sm text-foreground" title={repo.path}>{repo.name}</span>
						<Button
							type="button"
							variant="destructive-ghost"
							size="icon-xs"
							className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
							aria-label={t("bots.repos.remove", { name: repo.name })}
							title={repo.fixed ? t("bots.repos.fixed", { name: repo.name }) : t("bots.repos.remove", { name: repo.name })}
							disabled={ops.savingRepos || repo.fixed}
							onClick={() => {
								setRemoveError(undefined);
								void ops.saveRepos(bot.repos.filter((item) => item.id !== repo.id).map((item) => item.path)).catch(setRemoveError);
							}}
						>
							<X aria-hidden="true" />
						</Button>
					</li>
				))}
				{capped && bot.repos.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((open) => !open)} /> : null}
				<li>
					{ops.repoKind === "github" ? (
						<CloudRepoAddRow bot={bot} saveRepos={ops.saveRepos} cloudOrgId={ops.cloudOrgId} disabled={ops.savingRepos} trigger={addTrigger} cardClassName="px-3 pb-3" menuClassName="w-(--radix-dropdown-menu-trigger-width)" />
					) : (
						<BotRepoAdder
							disabled={ops.savingRepos || adding.settingUp}
							existingPaths={bot.repos.map((repo) => repo.path)}
							onAdd={adding.add}
							onAddFolders={adding.addFolders}
							trigger={addTrigger}
							menuClassName="w-(--radix-dropdown-menu-trigger-width)"
						/>
					)}
				</li>
			</ul>
			{ops.repoKind === "github" ? null : adding.element}
			<ErrorText error={removeError ? apiErrorMessage(removeError, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/** A routine's time: the time of day when it is today, else the weekday too. */
export function routineTimeText(iso: string, now = new Date()): string {
	const at = new Date(iso);
	const sameDay = at.toDateString() === now.toDateString();
	return new Intl.DateTimeFormat(undefined, sameDay ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
}

const LAST_RUN_KEYS = {
	woke: "projectBots.routines.lastRan",
	skipped_unchanged: "projectBots.routines.skipped",
	held_paused: "projectBots.routines.held",
	failed: "projectBots.routines.failed",
	// Only on runs recorded by older versions, which skipped a run past its catch-up window; missed runs now always catch up.
	missed: "projectBots.routines.missed",
} as const;

/** A project orchestrator's routines, once it has any: what each does, when it runs next, and how its last run went. */
function RoutinesSection() {
	const { t } = useTranslation();
	const ops = useBotOps().routines;
	const routines = ops?.data;
	const [expanded, setExpanded] = useState(false);
	if (!routines?.length) return null;
	return (
		<Section id="bot-panel-routines" title={t("projectBots.routines.title")}>
			<ul className={cn(CARD, "flex flex-col divide-y divide-border")} aria-label={t("projectBots.routines.title")}>
				{(expanded ? routines : routines.slice(0, BOT_PANEL_LIST_LIMIT)).map((routine) => {
					const lastKey = routine.lastResult ? LAST_RUN_KEYS[routine.lastResult] : undefined;
					const last = lastKey ? t(lastKey, { time: routine.lastRunAt ? routineTimeText(routine.lastRunAt) : "" }) : undefined;
					// The row says what runs and when. Only a run that went wrong joins it;
					// the rest (what it does, its next run, its last run) is on hover.
					const wrong = routine.lastResult === "missed" || routine.lastResult === "failed";
					const more = [
						routine.instruction,
						routine.nextRunAt ? t("projectBots.routines.next", { time: routineTimeText(routine.nextRunAt) }) : undefined,
						wrong ? undefined : last,
					].filter(Boolean).join("\n");
					return (
						<li key={routine.id} className="flex min-w-0 items-center gap-3 px-3 py-2.5" title={more}>
							<span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
								<Clock className="size-icon-sm" />
							</span>
							<span className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className={cn("truncate text-sm font-medium", routine.paused ? "text-muted-foreground" : "text-foreground")}>{routine.name}</span>
								<span className="truncate text-xs text-muted-foreground">
									{routine.scheduleText}
									{routine.paused ? ` · ${t("projectBots.routines.paused")}` : null}
								</span>
								{wrong && last && !routine.paused ? <span className="text-xs text-warning">{last}</span> : null}
							</span>
							{ops?.setPaused ? (
								<Switch
									className="shrink-0"
									checked={!routine.paused}
									disabled={ops.pausing?.includes(routine.id)}
									aria-label={t("projectBots.routines.toggle", { name: routine.name })}
									onCheckedChange={(on) => ops.setPaused?.(routine.id, !on)}
								/>
							) : null}
						</li>
					);
				})}
				{routines.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((open) => !open)} /> : null}
			</ul>
		</Section>
	);
}

/** The reminders and watches section, which Manage under a chat reply scrolls to. */
export const BOT_PANEL_FOLLOW_UPS_ID = "bot-panel-follow-ups";

function followUpKindKey(f: OrchestratorFollowUp): MessageKey {
	if (isReminder(f)) return "followUps.kind.reminder";
	return f.target === "pr" ? "followUps.kind.prWatch" : "followUps.kind.watch";
}

/** The reminders and watches a project orchestrator set up, once it has any, each with its remove. */
function FollowUpsSection() {
	const { t, i18n } = useTranslation();
	const { followUps, prSessions, sessions } = useBotOps();
	const [expanded, setExpanded] = useState(false);
	const open = followUps?.data?.filter((f) => f.status === "open") ?? [];
	const unread = Boolean(followUps?.failed && !followUps.data);
	if (!followUps || (open.length === 0 && !unread)) return null;
	const nameOf = (f: OrchestratorFollowUp) => {
		if (isReminder(f)) return f.instruction;
		if (f.target === "pr") return f.pr ?? "";
		if (f.target === "user") return t("followUps.you");
		return (prSessions ?? sessions.data)?.find((session) => session.id === f.workerSessionId)?.title || t("followUps.aWorker");
	};
	const whenOf = (f: OrchestratorFollowUp) => {
		const time = f.dueAt ? followUpTimeText(f.dueAt, i18n.language) : "";
		if (isReminder(f)) return time;
		const condition = followUpCondition(f, t);
		return time ? t("followUps.until", { condition, time }) : condition;
	};
	return (
		<Section id={BOT_PANEL_FOLLOW_UPS_ID} title={t("followUps.panel.title")}>
			{unread ? (
				<div role="alert" className="flex items-center gap-2 text-sm text-error">
					<span className="min-w-0">{t("followUps.panel.loadFailed")}</span>
					<Button type="button" variant="ghost" size="xs" onClick={() => void followUps.refetch()}>{t("notify.retry")}</Button>
				</div>
			) : (
				<ul className={cn(CARD, "flex flex-col divide-y divide-border")} aria-label={t("followUps.panel.title")}>
					{(expanded ? open : open.slice(0, BOT_PANEL_LIST_LIMIT)).map((f) => {
						const Icon = isReminder(f) ? Clock : Eye;
						const name = nameOf(f);
						const detail = [t(followUpKindKey(f)), whenOf(f)].filter(Boolean).join(" · ");
						return (
							<li key={f.id} data-follow-up-row={f.id} className="flex min-w-0 items-center gap-3 px-3 py-2.5" title={[...new Set([name, detail, f.instruction])].join("\n")}>
								<span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
									<Icon className="size-icon-sm" />
								</span>
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<span className="truncate text-sm font-medium text-foreground">{name}</span>
									<span className="truncate text-xs text-muted-foreground">{detail}</span>
									{followUps.cancelErrors.has(f.id) ? <span role="alert" className="text-xs text-error wrap-anywhere">{apiErrorMessage(followUps.cancelErrors.get(f.id), t("followUps.panel.removeFailed"))}</span> : null}
								</span>
								{followUps.cancel ? (
									<Button
										type="button"
										variant="destructive-ghost"
										size="icon-xs"
										aria-label={t("followUps.panel.remove", { what: name })}
										title={t("followUps.panel.removeShort")}
										loading={followUps.canceling.includes(f.id)}
										onClick={() => followUps.cancel?.(f.id)}
									>
										<Trash2 className="size-icon-sm" />
									</Button>
								) : null}
							</li>
						);
					})}
					{open.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((shown) => !shown)} /> : null}
				</ul>
			)}
		</Section>
	);
}

/**
 * A bot's details, in the same right rail as a session's: its look and name
 * at the top, with no character name under it (the look opens the character
 * and colour picker, which names it), then the
 * sessions and subagents it started, its routines, its reminders and watches, and its repos,
 * each in a rounded box. The workers' PR
 * settings are in bot settings. Every field saves as it changes.
 */
export function BotPanel({ bot, className, open = true, subagents, onOpenSubagent }: {
	bot: BotView;
	/** The subagents its chat started; each row opens one in a tab. */
	subagents?: readonly SubagentEntry[];
	onOpenSubagent?: (id: string) => void;
	className?: string;
	/** The panel stays mounted while closed; closing it drops the Sessions filter. */
	open?: boolean;
}) {
	const { t } = useTranslation();
	const ops = useBotOps();
	const sessions = ops.sessions;
	const [filters, setFilters] = useState<WorkerFilters>(NO_WORKER_FILTERS);
	useEffect(() => {
		if (!open) setFilters(NO_WORKER_FILTERS);
	}, [open]);
	const listOptions = useSessionListOptions();
	const repositories = useMemo(() => workerRepositories((sessions.data ?? []).map((session) => ({ prs: session.prs ?? [] }))), [sessions.data]);
	const filtered = filters.repositories.length > 0 || filters.hasPullRequest;
	const shown = useMemo(() => (filtered ? matchingBotSessions(sessions.data ?? [], filters).length : 0), [filtered, sessions.data, filters]);
	return (
		<div className={cn("flex flex-col gap-6 p-4 pb-6", className)} data-bot-panel="">
			<div className="flex flex-col items-center gap-1 text-center">
				<BotLookPopover
					name={bot.name}
					look={bot.color}
					size="lg"
					mascotClassName="size-16"
					disabled={ops.updating || ops.readOnly}
					onChange={(color) => ops.update({ color })}
				/>
				<NameField bot={bot} />
			</div>
			{/* Only once the bot has sessions, or to say they couldn't be read. */}
			{sessions.data?.length || sessions.failed ? (
				<Section
					id="bot-panel-sessions"
					title={t("bots.sessions.title")}
					detail={filtered && sessions.data?.length ? t("inspector.workersShown", { shown, total: sessions.data.length }) : undefined}
					action={
						sessions.data?.length ? (
							<div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
								<WorkerFilterChips filters={filters} onFilters={setFilters} />
								{filtered && repositories.length === 0 ? null : <WorkerFilterMenu filters={filters} onFilters={setFilters} repositories={repositories} />}
								<WorkerViewMenu onSort={setSessionListSort} sort={listOptions.sort} sortLabel={t("bots.sessions.sortLabel")} />
							</div>
						) : undefined
					}
				>
					<BotSessionList filters={filters} onFilters={setFilters} />
				</Section>
			) : null}
			{subagents?.length && onOpenSubagent ? (
				<Section id="bot-panel-subagents" title={t("inspector.subagents")}>
					<BotSubagentList subagents={subagents} onOpen={onOpenSubagent} />
				</Section>
			) : null}
			<RoutinesSection />
			<FollowUpsSection />
			{ops.readOnly ? null : <BotReposSection bot={bot} capped />}
		</div>
	);
}
