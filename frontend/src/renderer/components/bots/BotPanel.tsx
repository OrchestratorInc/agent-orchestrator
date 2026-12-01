import { Bot as BotIcon, Plus, X } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import { InfoRow } from "../InspectorInfoRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { BotLookPopover } from "./BotLookPopover";
import type { BotPanelSection } from "./BotOverviewCard";
import { BotRepoAdder } from "./BotRepoAdder";
import { BotSessionList } from "./BotSessionList";

/** A section of the panel: a quiet heading with an optional action, then its card. */
function Section({ id, title, action, children }: { id?: string; title: string; action?: ReactNode; children: ReactNode }) {
	return (
		<section id={id} className="flex scroll-mt-2 flex-col gap-1.5" aria-label={title}>
			<div className="flex min-h-7 items-center justify-between gap-2 px-0.5">
				<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
				{action}
			</div>
			{children}
		</section>
	);
}

/** The card a section's content sits in. */
function Card({ children, className }: { children: ReactNode; className?: string }) {
	return <div className={`rounded-lg border border-border bg-card ${className ?? ""}`}>{children}</div>;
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
			<Card className="px-3 py-2.5">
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
					<Button variant="link" size="sm" className="px-0" onClick={start}>{t("bots.addObjective")}</Button>
				)}
			</Card>
		</Section>
	);
}

function ReposSection({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const replace = useReplaceBotRepos();
	const setRepos = (repos: ReturnType<typeof botRepoInputs>) => replace.mutateAsync({ botId: bot.id, repos });
	return (
		<Section id="bot-panel-repos" title={t("bots.repos.title")}>
			<Card className="flex flex-col divide-y divide-border">
				{bot.repos.map((repo) => (
					<div key={repo.id} className="group/repo flex min-h-9 min-w-0 items-center gap-2 px-3">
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
					</div>
				))}
				<BotRepoAdder
					disabled={replace.isPending}
					existingPaths={bot.repos.map((repo) => repo.path)}
					onAdd={(path) => setRepos([...botRepoInputs(bot.repos), { path }])}
					trigger={
						<button type="button" className="flex min-h-9 w-full items-center gap-2 rounded-b-lg px-3 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
							<Plus aria-hidden="true" className="size-icon-sm" />
							{bot.repos.length ? t("bots.repos.add") : t("bots.repos.empty")}
						</button>
					}
				/>
			</Card>
			<ErrorText error={replace.error ? apiErrorMessage(replace.error, t("bots.saveFailed")) : undefined} />
		</Section>
	);
}

/**
 * A bot's details, in the same right rail as a session's: its look and name
 * at the top (the look opens the character picker), then the sessions it
 * started, its repos, its objective and its agent. Every field saves as it
 * changes. `focus` scrolls to the section the overview card was opened at.
 */
export function BotPanel({ bot, focus, onClose }: { bot: Bot; focus?: BotPanelSection; onClose?: () => void }) {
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
		<div className="flex h-full min-h-0 flex-col">
			{onClose ? (
				<div className="flex h-12 shrink-0 items-center justify-end px-2">
					<Button variant="quiet" size="icon-sm" aria-label={t("bots.panelClose")} title={t("bots.panelClose")} onClick={onClose}>
						<X aria-hidden="true" />
					</Button>
				</div>
			) : null}
			<div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-5">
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
				<Section id="bot-panel-sessions" title={t("bots.sessions.title")}>
					<Card className="px-1.5 py-1">
						<BotSessionList botId={bot.id} homeSessionId={bot.homeSessionId} />
					</Card>
				</Section>
				<ReposSection bot={bot} />
				<ObjectiveSection bot={bot} />
				{agent ? (
					<Section title={t("bots.agent")}>
						<Card className="px-1.5 py-0.5">
							<InfoRow icon={BotIcon} label={agentLabel(agent)} />
						</Card>
					</Section>
				) : null}
			</div>
		</div>
	);
}
