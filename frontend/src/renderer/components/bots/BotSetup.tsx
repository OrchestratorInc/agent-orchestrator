import { Check } from "@/components/app-icons";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, checkBotRepo, useBots, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import type { MessageKey } from "../../i18n";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import {
	answerSetup,
	type BotSetupRecord,
	type BotSetupStep,
	botRepoCandidates,
	isLater,
	openSetupStep,
	reopenSetupStep,
	setupSteps,
} from "../../lib/bot-setup";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { Button } from "../ui/button";
import { BotLookPopover } from "./BotLookPopover";
import { useBotRepoAdding } from "./BotRepoAdder";
import { BotRepoSetupQueue, type BotRepoToSetUp } from "./BotRepoSetup";
import { type Choice, QuestionCard } from "./SetupQuestionCard";

/** The question each setup step asks. */
const SETUP_QUESTION_KEYS = { repos: "bots.setup.reposQuestion" } as const satisfies Record<BotSetupStep, MessageKey>;

function useSetupAnswer(record: BotSetupRecord, step: BotSetupStep): string {
	const { t } = useTranslation();
	const answer = record[step];
	if (!answer || isLater(answer)) return t("bots.setup.later");
	return answer.names.join(", ");
}

function SetupRecord({ record, step, onChange, disabled }: {
	record: BotSetupRecord;
	step: BotSetupStep;
	onChange?: () => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const question = t(SETUP_QUESTION_KEYS[step]);
	const answer = useSetupAnswer(record, step);
	return (
		<li className="flex flex-col items-stretch gap-1.5" data-setup-record={step}>
			<p className="text-sm text-muted-foreground">{question}</p>
			<div className="flex min-w-0 items-center gap-2">
				<span className="flex min-w-0 max-w-[80%] items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-sm text-foreground">
					<Check aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="min-w-0 truncate">{answer}</span>
				</span>
				{onChange ? (
					<Button variant="quiet" size="xs" className="text-muted-foreground" disabled={disabled} onClick={onChange}>
						{t("bots.setup.change")}
					</Button>
				) : null}
			</div>
		</li>
	);
}

/**
 * A bot's setup answers as a record in its chat: each question and the answer
 * given. Shown in the thread only; none of it is sent to the bot.
 */
export function BotSetupRecords({ record, onChange, disabled }: {
	record: BotSetupRecord;
	/** Reopens a question; absent once setup is done. */
	onChange?: (step: BotSetupStep) => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const answered = setupSteps(record).filter((step) => record[step]);
	if (answered.length === 0) return null;
	return (
		<ol aria-label={t("bots.setup.answers")} className="flex flex-col gap-4">
			{answered.map((step) => (
				<SetupRecord key={step} record={record} step={step} disabled={disabled} onChange={onChange ? () => onChange(step) : undefined} />
			))}
		</ol>
	);
}

/**
 * A new bot's page while it is being set up: its look and name, a greeting,
 * then its questions one at a time (every bot is an orchestrator, so only its
 * repos), each answered question kept as a record with Change. Answers save to the bot
 * through the API and are never sent to it as messages. The last answer marks
 * the setup done, which turns the page into the bot's chat.
 */
export function BotSetup({ bot, record, onRecord }: {
	bot: Bot;
	record: BotSetupRecord;
	onRecord: (record: BotSetupRecord) => void;
}) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const replaceRepos = useReplaceBotRepos();
	const { data: bots = [] } = useBots();
	const { data: workspaces = [] } = useWorkspaceQuery();
	const [error, setError] = useState<string>();
	// Picked folders that aren't Git repos on a remote yet, set up one at a time before the repos are saved.
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const [checking, setChecking] = useState(false);
	const step = openSetupStep(record);
	const busy = update.isPending || replaceRepos.isPending || checking;
	const { character } = parseBotLook(bot.color);

	const projects = useMemo(
		() => workspaces
			.filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path)
			.map((workspace) => ({ path: workspace.path, name: workspace.name })),
		[workspaces],
	);
	const candidates = useMemo(() => botRepoCandidates(bots, projects), [bots, projects]);
	// Repos picked before Continue; it starts from the bot's own.
	const [picked, setPicked] = useState<string[]>(() => bot.repos.map((repo) => repo.path));
	const [added, setAdded] = useState<{ path: string; name: string }[]>([]);
	useEffect(() => setError(undefined), [step]);

	const save = async (work: () => Promise<unknown>, next: () => BotSetupRecord) => {
		setError(undefined);
		try {
			await work();
			onRecord(next());
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.saveFailed")));
		}
	};

	const nameOf = (path: string) =>
		bot.repos.find((repo) => repo.path === path)?.name
		?? [...candidates, ...added].find((repo) => repo.path === path)?.name
		?? (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path);
	const setRepos = (paths: string[]) =>
		save(
			() => replaceRepos.mutateAsync({
				botId: bot.id,
				repos: paths.map((path) => botRepoInputs(bot.repos).find((repo) => repo.path === path) ?? { path }),
			}),
			() => answerSetup(record, "repos", { names: paths.map(nameOf) }),
		);
	// A folder joins only once it's a Git repo on a remote: check the new ones first.
	const continueRepos = async (paths: string[]) => {
		setError(undefined);
		setChecking(true);
		let pending: BotRepoToSetUp[];
		try {
			const fresh = paths.filter((path) => !bot.repos.some((repo) => repo.path === path));
			const checks = await Promise.all(fresh.map(async (path) => ({ path, check: await checkBotRepo(path) })));
			pending = checks.filter((item) => !item.check.ready);
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.repos.addFailed")));
			return;
		} finally {
			setChecking(false);
		}
		if (pending.length) setToSetUp(pending);
		else await setRepos(paths);
	};
	// Add later leaves the bot with no repo, clearing ones picked before a Change.
	const reposLater = () =>
		save(
			() => (bot.repos.length > 0 ? replaceRepos.mutateAsync({ botId: bot.id, repos: [] }) : Promise.resolve()),
			() => answerSetup(record, "repos", { later: true }),
		);
	const addRepo = (path: string) => {
		setAdded((current) => (current.some((repo) => repo.path === path) ? current : [...current, { path, name: nameOf(path) }]));
		setPicked((current) => (current.includes(path) ? current : [...current, path]));
	};
	const adding = useBotRepoAdding({ onAdd: addRepo, existingPaths: picked });

	let choices: Choice[] = [];
	let footer: ReactNode;
	if (step === "repos") {
		const shown = [...candidates, ...added.filter((repo) => !candidates.some((candidate) => candidate.path === repo.path)).map((repo) => ({ ...repo, lastUsed: false }))];
		choices = [
			{ id: "folder", label: t("bots.repos.openFolder"), onChoose: adding.openFolder },
			{ id: "clone", label: t("bots.repos.clone"), onChoose: adding.openClone },
			{ id: "later", label: t("bots.setup.later"), onChoose: () => void reposLater() },
			...shown.map((repo): Choice => ({
				id: repo.path,
				label: repo.name,
				hint: repo.path,
				badge: repo.lastUsed ? t("bots.setup.lastUsed") : undefined,
				checked: picked.includes(repo.path),
				onChoose: () => setPicked((current) => (current.includes(repo.path) ? current.filter((path) => path !== repo.path) : [...current, repo.path])),
			})),
		];
		footer = (
			<Button variant="primary" size="sm" disabled={busy || picked.length === 0} onClick={() => void continueRepos(picked)}>
				{t("bots.setup.continue")}
			</Button>
		);
	}

	return (
		<div className="flex h-full min-h-0 flex-col" data-bot-setup="">
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-8">
				<div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
					<div className="flex flex-col items-center gap-1 text-center">
						<BotLookPopover
							name={bot.name}
							look={bot.color}
							size="lg"
							mascotClassName="size-16"
							disabled={update.isPending}
							onChange={(color) => update.mutate({ botId: bot.id, color })}
						/>
						<h2 className="text-lg font-semibold text-foreground">{bot.name}</h2>
						<span className="text-xs text-muted-foreground">{t(BOT_CHARACTER_LABEL_KEYS[character].name)}</span>
					</div>
					<p className="text-sm text-foreground">{t("bots.setup.intro", { name: bot.name })}</p>
					<BotSetupRecords record={record} disabled={busy} onChange={(answered) => onRecord(reopenSetupStep(record, answered))} />
					{step === "repos" && toSetUp ? (
						<BotRepoSetupQueue
							items={toSetUp}
							onReady={() => {
								setToSetUp(undefined);
								void setRepos(picked);
							}}
							onPickOther={(path) => {
								setToSetUp(undefined);
								setPicked((current) => current.filter((item) => item !== path));
							}}
						/>
					) : step ? (
						<QuestionCard
							question={t(SETUP_QUESTION_KEYS[step])}
							choices={choices}
							busy={busy}
							error={error}
							footer={footer}
							listLabel={t("bots.setup.yourRepos")}
							listHint={picked.length > 0 ? t("bots.setup.pickMore") : undefined}
						/>
					) : null}
					{adding.elements}
				</div>
			</div>
		</div>
	);
}
