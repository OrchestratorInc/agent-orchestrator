import { Bot as BotIcon, X } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, checkBotRepo, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import { BOT_ROLE_LABEL_KEYS, BOT_ROLES, type BotRole, botRoleOf, botRoleTakesDetail, botSettingsWithRole } from "../../lib/bot-role";
import { InfoRow } from "../InspectorInfoRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { BotLookPopover } from "./BotLookPopover";
import type { BotPanelSection } from "./BotOverviewCard";
import { BotRepoAdder } from "./BotRepoAdder";
import { BotRepoSetupQueue, type BotRepoToSetUp } from "./BotRepoSetup";
import { BotSessionList } from "./BotSessionList";

function Section({ id, title, action, children }: { id?: string; title: string; action?: ReactNode; children: ReactNode }) {
	return (
		<section id={id} className="flex flex-col gap-2" aria-label={title}>
			<div className="flex min-h-7 items-center justify-between gap-2">
				<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
				{action}
			</div>
			{children}
		</section>
	);
}

function ErrorText({ error }: { error?: string }) {
	return error ? <p role="alert" className="text-sm text-error">{error}</p> : null;
}

function NameField({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const [name, setName] = useState(bot.name);
	useEffect(() => setName(bot.name), [bot.name]);
	const save = () => {
		const next = name.trim();
		if (!next || next === bot.name) {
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
				onChange={(event) => setName(event.target.value)}
				onBlur={save}
				onKeyDown={(event) => {
					if (event.key === "Enter") event.currentTarget.blur();
					if (event.key === "Escape") {
						setName(bot.name);
						event.currentTarget.blur();
					}
				}}
				className="h-8 max-w-full border-transparent bg-transparent text-center text-lg font-semibold shadow-none hover:bg-accent/50 focus-visible:bg-accent/50"
			/>
			<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
		</div>
	);
}

function RoleSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const current = botRoleOf(bot);
	const [editing, setEditing] = useState(false);
	const [role, setRole] = useState<BotRole | undefined>(current.role);
	const [detail, setDetail] = useState(current.detail);
	const start = () => {
		setRole(current.role);
		setDetail(current.detail);
		update.reset();
		setEditing(true);
	};
	const save = () => {
		if (!role) return;
		update.mutate(
			{ botId: bot.id, settings: botSettingsWithRole(bot, role, detail) },
			{ onSuccess: () => setEditing(false) },
		);
	};
	const label = current.role === "custom" ? current.detail : current.role ? t(BOT_ROLE_LABEL_KEYS[current.role]) : "";
	return (
		<Section
			id="bot-panel-role"
			title={t("bots.overview.role")}
			action={!editing && current.role ? <Button variant="ghost" size="xs" onClick={start}>{t("bots.edit")}</Button> : undefined}
		>
			{editing ? (
				<div className="flex flex-col gap-2">
					<div role="group" aria-label={t("bots.overview.role")} className="flex flex-wrap gap-1">
						{BOT_ROLES.map((option) => (
							<Button key={option} variant={role === option ? "secondary" : "ghost"} size="sm" aria-pressed={role === option} onClick={() => setRole(option)}>
								{t(BOT_ROLE_LABEL_KEYS[option])}
							</Button>
						))}
					</div>
					{botRoleTakesDetail(role) ? (
						<Textarea
							aria-label={t("bots.role.detail")}
							value={detail}
							maxLength={4096}
							placeholder={role === "specialist" ? t("bots.setup.jobPlaceholder") : t("bots.setup.otherPlaceholder")}
							onChange={(event) => setDetail(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Escape") setEditing(false);
								if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
							}}
						/>
					) : null}
					<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
					<div className="flex justify-end gap-2">
						<Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={update.isPending}>{t("bots.cancel")}</Button>
						<Button variant="primary" size="sm" onClick={save} disabled={update.isPending || !role || (role === "custom" && !detail.trim())}>{t("bots.save")}</Button>
					</div>
				</div>
			) : current.role ? (
				<div className="flex flex-col gap-0.5">
					<p className="text-sm text-foreground">{label}</p>
					{current.role !== "custom" && current.detail ? <p className="whitespace-pre-wrap text-sm text-muted-foreground">{current.detail}</p> : null}
				</div>
			) : (
				<div className="flex flex-col items-start gap-1">
					<p className="text-sm text-muted-foreground">{t("bots.role.none")}</p>
					<Button variant="link" size="sm" className="px-0" onClick={start}>{t("bots.role.choose")}</Button>
				</div>
			)}
		</Section>
	);
}

function ReposSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	// A folder that isn't a Git repo on a remote yet gets a setup card here and joins once it's set up.
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const addRepo = async (path: string) => {
		setToSetUp(undefined);
		const check = await checkBotRepo(path);
		if (check.ready) await setRepos([...botRepoInputs(bot.repos), { path }]);
		else setToSetUp([{ path, check }]);
	};
	return (
		<Section
			id="bot-panel-repos"
			title={t("bots.repos.title")}
			action={
				<BotRepoAdder
					disabled={replace.isPending || Boolean(toSetUp)}
					existingPaths={bot.repos.map((repo) => repo.path)}
					onAdd={addRepo}
				/>
			}
		>
			{bot.repos.length ? (
				<ul className="-mx-1.5 flex flex-col">
					{bot.repos.map((repo) => (
						<li key={repo.id} className="flex min-h-8 min-w-0 items-center gap-2 px-1.5">
							<span className="min-w-0 flex-1 truncate font-mono text-sm text-foreground" title={repo.path}>{repo.name}</span>
							<Button
								variant="destructive-ghost"
								size="icon-xs"
								aria-label={t("bots.repos.remove", { name: repo.name })}
								title={t("bots.repos.remove", { name: repo.name })}
								disabled={replace.isPending}
								onClick={() => void setRepos(botRepoInputs(bot.repos.filter((item) => item.id !== repo.id))).catch(() => undefined)}
							>
								<X aria-hidden="true" />
							</Button>
						</li>
					))}
				</ul>
			) : (
				<p className="text-sm text-muted-foreground">{t("bots.repos.empty")}</p>
			)}
			{toSetUp ? (
				<BotRepoSetupQueue
					items={toSetUp}
					onReady={() => {
						const [item] = toSetUp;
						setToSetUp(undefined);
						if (item) void setRepos([...botRepoInputs(bot.repos), { path: item.path }]).catch(() => undefined);
					}}
					onPickOther={() => setToSetUp(undefined)}
				/>
			) : null}
			<ErrorText error={replace.error ? apiErrorMessage(replace.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/**
 * A bot's details, in the same right rail as a session's: its look and name
 * at the top (the look opens the character and colour picker), then its repos,
 * the sessions it started, its role and its agent. Every field saves as it
 * changes. `focus` scrolls to the section the overview card was opened at.
 */
export function BotPanel({ bot, focus }: { bot: Bot; focus?: BotPanelSection }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const agent = bot.settings.orchestrator?.agent || bot.settings.worker?.agent;
	const { character } = parseBotLook(bot.color);
	const scrollRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!focus) return;
		scrollRef.current?.querySelector(`#bot-panel-${focus}`)?.scrollIntoView({ block: "start" });
	}, [focus]);
	return (
		<div ref={scrollRef} className="flex flex-col gap-6 p-4">
			<div className="flex flex-col items-center gap-1 text-center">
				<BotLookPopover
					name={bot.name}
					look={bot.color}
					size="lg"
					mascotClassName="size-16"
					disabled={update.isPending}
					onChange={(color) => update.mutate({ botId: bot.id, color })}
				/>
				<NameField bot={bot} />
				<span className="text-xs text-muted-foreground">{t(BOT_CHARACTER_LABEL_KEYS[character].name)}</span>
			</div>
			<ReposSection bot={bot} />
			<Section id="bot-panel-sessions" title={t("bots.sessions.title")}>
				<BotSessionList botId={bot.id} homeSessionId={bot.homeSessionId} />
			</Section>
			<RoleSection bot={bot} />
			{agent ? (
				<Section title={t("bots.agent")}>
					<InfoRow icon={BotIcon} label={agentLabel(agent)} />
				</Section>
			) : null}
		</div>
	);
}
