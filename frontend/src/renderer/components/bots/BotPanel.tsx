import { Bot as BotIcon, X } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorMessage } from "../../lib/api-client";
import { botLookToken, parseBotLook } from "../../lib/bot-palette";
import { InfoRow } from "../InspectorInfoRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { BotColorPicker } from "./BotColorPicker";
import { BotLookPopover } from "./BotLookPopover";
import type { BotPanelSection } from "./BotOverviewCard";
import { BotRepoAdder } from "./BotRepoAdder";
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
		<div className="flex min-w-0 flex-col gap-1">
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
				className="text-md font-semibold"
			/>
			<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
		</div>
	);
}

function ObjectiveSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(bot.objective ?? "");
	const objective = bot.objective?.trim() ?? "";
	const start = () => {
		setDraft(bot.objective ?? "");
		update.reset();
		setEditing(true);
	};
	const save = () => update.mutate({ botId: bot.id, objective: draft.trim() }, { onSuccess: () => setEditing(false) });
	return (
		<Section
			id="bot-panel-objective"
			title={t("bots.objective")}
			action={!editing && objective ? <Button variant="ghost" size="xs" onClick={start}>{t("bots.edit")}</Button> : undefined}
		>
			{editing ? (
				<div className="flex flex-col gap-2">
					<Textarea
						aria-label={t("bots.objective")}
						value={draft}
						maxLength={4096}
						autoFocus
						placeholder={t("bots.objectivePlaceholder")}
						onChange={(event) => setDraft(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") setEditing(false);
							if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
						}}
					/>
					<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
					<div className="flex justify-end gap-2">
						<Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={update.isPending}>{t("bots.cancel")}</Button>
						<Button variant="primary" size="sm" onClick={save} disabled={update.isPending}>{t("bots.save")}</Button>
					</div>
				</div>
			) : objective ? (
				<p className="whitespace-pre-wrap text-sm text-foreground">{objective}</p>
			) : (
				<Button variant="link" size="sm" className="self-start px-0" onClick={start}>{t("bots.addObjective")}</Button>
			)}
		</Section>
	);
}

function ReposSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	return (
		<Section
			id="bot-panel-repos"
			title={t("bots.repos.title")}
			action={
				<BotRepoAdder
					disabled={replace.isPending}
					existingPaths={bot.repos.map((repo) => repo.path)}
					onAdd={(path) => setRepos([...botRepoInputs(bot.repos), { path }])}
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
			<ErrorText error={replace.error ? apiErrorMessage(replace.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/**
 * A bot's right panel: who it is (mascot, name, colour), the repos it works
 * in, the sessions it started, and its objective. Every field saves as it
 * changes, so quick create's defaults are each one step from being changed.
 * Deleting the bot is the sidebar row's, as removing a project is. The mascot
 * opens the character picker; `focus` scrolls to the section the overview card
 * was opened at.
 */
export function BotPanel({ bot, focus }: { bot: Bot; focus?: BotPanelSection }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const agent = bot.settings.orchestrator?.agent || bot.settings.worker?.agent;
	const { character } = parseBotLook(bot.color);
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (focus) ref.current?.querySelector(`#bot-panel-${focus}`)?.scrollIntoView({ block: "start" });
	}, [focus]);
	return (
		<div ref={ref} className="flex flex-col gap-6 p-4">
			<div className="flex items-center gap-3">
				<BotLookPopover name={bot.name} look={bot.color} size="lg" className="-m-1.5" disabled={update.isPending} onChange={(color) => update.mutate({ botId: bot.id, color })} />
				<NameField bot={bot} />
			</div>
			<Section title={t("bots.color")}>
				<BotColorPicker value={bot.color} disabled={update.isPending} onChange={(color) => update.mutate({ botId: bot.id, color: botLookToken(color, character) })} />
				<ErrorText error={update.error ? apiErrorMessage(update.error, t("bots.saveFailed")) : undefined} />
			</Section>
			<ReposSection bot={bot} />
			<Section id="bot-panel-sessions" title={t("bots.sessions.title")}>
				<BotSessionList botId={bot.id} homeSessionId={bot.homeSessionId} />
			</Section>
			<ObjectiveSection bot={bot} />
			{agent ? (
				<Section title={t("bots.agent")}>
					<InfoRow icon={BotIcon} label={agentLabel(agent)} />
				</Section>
			) : null}
		</div>
	);
}
