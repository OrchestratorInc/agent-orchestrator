import { Bot as BotIcon, X } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, type BotSettings, botRepoInputs, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import { InfoRow } from "../InspectorInfoRow";
import { InspectorPolicyRow } from "../InspectorPolicyRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BotLookPopover } from "./BotLookPopover";
import type { BotPanelSection } from "./BotOverviewCard";
import { BotRepoAdder } from "./BotRepoAdder";
import { useBotRepoAdd } from "./BotRepoSetup";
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

function ReposSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	// A folder that isn't a Git repo on a remote yet gets a setup card here and joins once it's set up.
	const adding = useBotRepoAdd(bot, setRepos);
	return (
		<Section
			id="bot-panel-repos"
			title={t("bots.repos.title")}
			action={
				<BotRepoAdder
					disabled={replace.isPending || adding.settingUp}
					existingPaths={bot.repos.map((repo) => repo.path)}
					onAdd={adding.add}
				/>
			}
		>
			{bot.repos.length ? (
				<ul className="-mx-1.5 flex flex-col">
					{bot.repos.map((repo) => (
						<li key={repo.id} className="flex min-h-8 min-w-0 items-center gap-2 px-1.5">
							<span className="min-w-0 flex-1 truncate text-sm text-foreground" title={repo.path}>{repo.name}</span>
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
			{adding.element}
			<ErrorText error={replace.error ? apiErrorMessage(replace.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

type PRSwitch = "autoReview" | "workersRequestReview" | "autoInjectCI" | "autoInjectReview";

/**
 * The PR settings each worker the bot starts takes, as a project's workers
 * take the project's: review, and CI and review feedback sent to the worker.
 * A change applies to workers started after it; each worker keeps its own
 * switches in its session panel.
 */
function PRSettingsSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const settings = bot.settings;
	const save = (key: PRSwitch, checked: boolean) => {
		const next: BotSettings = { ...settings, [key]: checked };
		update.mutate({ botId: bot.id, settings: next });
	};
	const rows: { key: PRSwitch; label: string; description?: string; checked: boolean }[] = [
		{ key: "autoReview", label: t("settings.project.autoReviewToggle"), description: t("settings.project.autoReviewDescription"), checked: settings.autoReview ?? false },
		{ key: "workersRequestReview", label: t("settings.project.workersRequestReviewToggle"), description: t("settings.project.workersRequestReviewDescription"), checked: settings.workersRequestReview ?? false },
		{ key: "autoInjectCI", label: t("inspector.ci.autoInject"), description: t("inspector.ci.autoInjectDescription"), checked: settings.autoInjectCI ?? true },
		{ key: "autoInjectReview", label: t("inspector.review.autoInject"), description: t("inspector.review.autoInjectDescription"), checked: settings.autoInjectReview ?? true },
	];
	return (
		<Section id="bot-panel-prs" title={t("settings.project.pullRequests")}>
			<div className="flex flex-col">
				{rows.map((row) => (
					<InspectorPolicyRow
						key={row.key}
						id={`bot-${bot.id}-${row.key}`}
						label={row.label}
						description={row.description}
						tooltipClassName="max-w-64"
						checked={row.checked}
						disabled={update.isPending}
						onCheckedChange={(checked) => save(row.key, checked)}
					/>
				))}
			</div>
			<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/**
 * A bot's details, in the same right rail as a session's: its look and name
 * at the top (the look opens the character and colour picker), then its repos,
 * the sessions it started, its workers' PR settings (once it has a repo) and
 * its agent. Every field saves as it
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
			{bot.repos.length ? <PRSettingsSection bot={bot} /> : null}
			{agent ? (
				<Section title={t("bots.agent")}>
					<InfoRow icon={BotIcon} label={agentLabel(agent)} />
				</Section>
			) : null}
		</div>
	);
}
