import { ArrowUp, Check } from "@/components/app-icons";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, botRepoInputs, useBots, useReplaceBotRepos, useUpdateBot } from "../../hooks/useBots";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTER_LABEL_KEYS, parseBotLook } from "../../lib/bot-palette";
import {
	BOT_ROLE_HINT_KEYS,
	BOT_ROLE_LABEL_KEYS,
	type BotRole,
	botRoleOf,
	botRoleWorksInSeveralRepos,
	botSettingsWithRole,
	NAMED_BOT_ROLES,
	SPECIALIST_JOB_KEYS,
} from "../../lib/bot-role";
import {
	answerSetup,
	type BotSetupRecord,
	type BotSetupStep,
	botRepoCandidates,
	isLater,
	openSetupStep,
	reopenSetupStep,
	setupRole,
	setupSteps,
} from "../../lib/bot-setup";
import { cn } from "../../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BotLookPopover } from "./BotLookPopover";
import { BotRepoAdder } from "./BotRepoAdder";

const LETTERS = ["A", "B", "C", "D", "E", "F"];

function useSetupQuestion(record: BotSetupRecord, step: BotSetupStep): string {
	const { t } = useTranslation();
	if (step === "role") return t("bots.setup.roleQuestion");
	if (step === "job") return t("bots.setup.focusQuestion");
	return botRoleWorksInSeveralRepos(setupRole(record)) ? t("bots.setup.reposQuestion") : t("bots.setup.repoQuestion");
}

function useSetupAnswer(record: BotSetupRecord, step: BotSetupStep): string {
	const { t } = useTranslation();
	const answer = record[step];
	if (!answer || isLater(answer)) return t("bots.setup.later");
	if ("role" in answer) return answer.role === "custom" && answer.text ? answer.text : t(BOT_ROLE_LABEL_KEYS[answer.role]);
	if ("text" in answer) return answer.text;
	return answer.names.join(", ");
}

function SetupRecord({ record, step, onChange, disabled }: {
	record: BotSetupRecord;
	step: BotSetupStep;
	onChange?: () => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const question = useSetupQuestion(record, step);
	const answer = useSetupAnswer(record, step);
	return (
		<li className="flex flex-col items-stretch gap-1.5" data-setup-record={step}>
			<p className="text-sm text-muted-foreground">{question}</p>
			<div className="flex items-center justify-end gap-2">
				{onChange ? (
					<Button variant="quiet" size="xs" className="text-muted-foreground" disabled={disabled} onClick={onChange}>
						{t("bots.setup.change")}
					</Button>
				) : null}
				<span className="max-w-[80%] rounded-2xl bg-muted px-3 py-1.5 text-sm text-foreground">{answer}</span>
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

type Choice = {
	id: string;
	label: string;
	hint?: string;
	badge?: string;
	checked?: boolean;
	/** Opens a field for the user's own words. */
	field?: { placeholder: string; onSubmit: (text: string) => void };
	/** Renders the choice as the trigger of the repo adder. */
	adder?: { existingPaths: readonly string[]; onAdd: (path: string) => Promise<unknown> };
	onChoose?: () => void;
};

function ChoiceBody({ letter, choice }: { letter: string; choice: Choice }) {
	return (
		<>
			<span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-xs font-medium text-muted-foreground">
				{choice.checked ? <Check className="size-3.5 text-foreground" /> : letter}
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
					<span className="truncate">{choice.label}</span>
					{choice.badge ? <span className="shrink-0 text-xs text-muted-foreground">{choice.badge}</span> : null}
				</span>
				{choice.hint ? <span className="truncate text-xs text-muted-foreground">{choice.hint}</span> : null}
			</span>
		</>
	);
}

const choiceClass = (active: boolean) =>
	cn(
		"flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50",
		active && "bg-accent/50",
	);

/**
 * One open question as a card of lettered choices. Answer by click, by the
 * letter key, or with the arrows and Enter. A choice with a field opens it in
 * place; Enter there saves it and Escape closes it.
 */
function QuestionCard({ question, choices, busy, error, footer }: {
	question: string;
	choices: Choice[];
	busy: boolean;
	error?: string;
	footer?: ReactNode;
}) {
	const cardRef = useRef<HTMLDivElement>(null);
	const adderRef = useRef<HTMLButtonElement>(null);
	const [active, setActive] = useState(0);
	const [fieldOpen, setFieldOpen] = useState<string>();
	const [draft, setDraft] = useState("");
	useEffect(() => {
		setActive(0);
		setFieldOpen(undefined);
		setDraft("");
		cardRef.current?.focus({ preventScroll: true });
	}, [question]);

	const choose = (index: number) => {
		const choice = choices[index];
		if (!choice || busy) return;
		setActive(index);
		if (choice.field) {
			setFieldOpen(choice.id);
			return;
		}
		if (choice.adder) {
			// The adder is a menu: open it as its trigger's Enter would.
			adderRef.current?.focus();
			adderRef.current?.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			return;
		}
		choice.onChoose?.();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey || event.altKey) return;
		const letter = LETTERS.indexOf(event.key.toUpperCase());
		if (event.key.length === 1 && letter >= 0 && letter < choices.length) {
			event.preventDefault();
			choose(letter);
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			setActive((current) => (current + step + choices.length) % choices.length);
		} else if (event.key === "Enter" && event.target === cardRef.current) {
			event.preventDefault();
			choose(active);
		}
	};

	return (
		<div
			ref={cardRef}
			tabIndex={-1}
			role="group"
			aria-label={question}
			onKeyDown={onKeyDown}
			className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 outline-none"
			data-setup-question=""
		>
			<p className="px-1 text-sm font-medium text-foreground">{question}</p>
			<ul className="flex flex-col gap-0.5">
				{choices.map((choice, index) => {
					const letter = LETTERS[index] ?? "";
					if (choice.field && fieldOpen === choice.id) {
						const submit = () => {
							const text = draft.trim();
							if (text) choice.field?.onSubmit(text);
						};
						return (
							<li key={choice.id} className="flex items-center gap-3 px-2.5 py-1">
								<span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border text-xs font-medium text-muted-foreground">{letter}</span>
								<Input
									aria-label={choice.label}
									autoFocus
									value={draft}
									maxLength={4096}
									disabled={busy}
									placeholder={choice.field.placeholder}
									onChange={(event) => setDraft(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											submit();
										}
										if (event.key === "Escape") {
											event.preventDefault();
											setFieldOpen(undefined);
											cardRef.current?.focus();
										}
									}}
									className="h-8"
								/>
							</li>
						);
					}
					if (choice.adder) {
						return (
							<li key={choice.id} className="flex flex-col">
								<BotRepoAdder
									disabled={busy}
									existingPaths={choice.adder.existingPaths}
									onAdd={choice.adder.onAdd}
									trigger={
										<button ref={adderRef} type="button" className={choiceClass(active === index)} onMouseEnter={() => setActive(index)}>
											<ChoiceBody letter={letter} choice={choice} />
										</button>
									}
								/>
							</li>
						);
					}
					return (
						<li key={choice.id}>
							<button
								type="button"
								disabled={busy}
								aria-pressed={choice.checked}
								className={choiceClass(active === index)}
								onMouseEnter={() => setActive(index)}
								onClick={() => choose(index)}
							>
								<ChoiceBody letter={letter} choice={choice} />
							</button>
						</li>
					);
				})}
			</ul>
			{error ? <p role="alert" className="px-1 text-sm text-error">{error}</p> : null}
			{footer ? <div className="flex justify-end px-1">{footer}</div> : null}
		</div>
	);
}

/**
 * A new bot's page while it is being set up: its look and name, a greeting,
 * then its questions one at a time (its role, a specialist's job, its repos),
 * each answered question kept as a record with Change. Answers save to the bot
 * through the API and are never sent to it as messages. Typing in the field at
 * the bottom answers the open question in the user's own words. The last
 * answer marks the setup done, which turns the page into the bot's chat.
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
	const [typed, setTyped] = useState("");
	const step = openSetupStep(record);
	const severalRepos = botRoleWorksInSeveralRepos(setupRole(record));
	const busy = update.isPending || replaceRepos.isPending;
	const { character } = parseBotLook(bot.color);

	const projects = useMemo(
		() => workspaces
			.filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path)
			.map((workspace) => ({ path: workspace.path, name: workspace.name })),
		[workspaces],
	);
	const candidates = useMemo(() => botRepoCandidates(bots, projects), [bots, projects]);
	// Repos picked for an orchestrator before Continue; it starts from the bot's own.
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

	const pickRole = (role: BotRole, text?: string) =>
		save(
			() => update.mutateAsync({ botId: bot.id, settings: botSettingsWithRole(bot, role, text) }),
			() => answerSetup(record, "role", text ? { role, text } : { role }),
		);
	// Add later leaves the role unset, clearing one picked before a Change.
	const roleLater = () =>
		save(
			() => (botRoleOf(bot).role ? update.mutateAsync({ botId: bot.id, settings: botSettingsWithRole(bot, undefined) }) : Promise.resolve()),
			() => answerSetup(record, "role", { later: true }),
		);
	const pickJob = (text: string) =>
		save(
			() => update.mutateAsync({ botId: bot.id, settings: botSettingsWithRole(bot, "specialist", text) }),
			() => answerSetup(record, "job", { text }),
		);
	const jobLater = () => onRecord(answerSetup(record, "job", { later: true }));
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
	const reposLater = () => onRecord(answerSetup(record, "repos", { later: true }));
	const addRepo = async (path: string) => {
		if (severalRepos) {
			setAdded((current) => (current.some((repo) => repo.path === path) ? current : [...current, { path, name: nameOf(path) }]));
			setPicked((current) => (current.includes(path) ? current : [...current, path]));
			return;
		}
		await setRepos([path]);
	};

	const onTyped = (event: FormEvent) => {
		event.preventDefault();
		const text = typed.trim();
		if (!text || busy || !step) return;
		setTyped("");
		if (step === "role") void pickRole("custom", text);
		else if (step === "job") void pickJob(text);
		else void addRepo(text);
	};

	let choices: Choice[] = [];
	let footer: ReactNode;
	if (step === "role") {
		choices = [
			...NAMED_BOT_ROLES.map((role): Choice => ({
				id: role,
				label: t(BOT_ROLE_LABEL_KEYS[role]),
				hint: t(BOT_ROLE_HINT_KEYS[role]),
				onChoose: () => void pickRole(role),
			})),
			{ id: "custom", label: t("bots.setup.other"), field: { placeholder: t("bots.setup.otherPlaceholder"), onSubmit: (text) => void pickRole("custom", text) } },
			{ id: "later", label: t("bots.setup.later"), onChoose: () => void roleLater() },
		];
	} else if (step === "job") {
		choices = [
			...SPECIALIST_JOB_KEYS.map((key): Choice => ({ id: key, label: t(key), onChoose: () => void pickJob(t(key)) })),
			{ id: "other", label: t("bots.setup.other"), field: { placeholder: t("bots.setup.jobPlaceholder"), onSubmit: (text) => void pickJob(text) } },
			{ id: "later", label: t("bots.setup.later"), onChoose: jobLater },
		];
	} else if (step === "repos") {
		const shown = [...candidates, ...added.filter((repo) => !candidates.some((candidate) => candidate.path === repo.path)).map((repo) => ({ ...repo, lastUsed: false }))];
		choices = [
			...shown.map((repo): Choice => ({
				id: repo.path,
				label: repo.name,
				hint: repo.path,
				badge: repo.lastUsed ? t("bots.setup.lastUsed") : undefined,
				checked: severalRepos ? picked.includes(repo.path) : undefined,
				onChoose: severalRepos
					? () => setPicked((current) => (current.includes(repo.path) ? current.filter((path) => path !== repo.path) : [...current, repo.path]))
					: () => void setRepos([repo.path]),
			})),
			{ id: "another", label: t("bots.setup.otherRepo"), adder: { existingPaths: severalRepos ? picked : [], onAdd: addRepo } },
			{ id: "later", label: t("bots.setup.later"), onChoose: reposLater },
		];
		if (severalRepos) {
			footer = (
				<Button variant="primary" size="sm" disabled={busy || picked.length === 0} onClick={() => void setRepos(picked)}>
					{t("bots.setup.continue")}
				</Button>
			);
		}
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
					{step ? (
						<QuestionCard
							question={step === "role" ? t("bots.setup.roleQuestion") : step === "job" ? t("bots.setup.focusQuestion") : severalRepos ? t("bots.setup.reposQuestion") : t("bots.setup.repoQuestion")}
							choices={choices}
							busy={busy}
							error={error}
							footer={footer}
						/>
					) : null}
				</div>
			</div>
			<form onSubmit={onTyped} className="mx-auto flex w-full max-w-2xl items-center gap-2 px-4 pb-4">
				<Input
					aria-label={t("bots.setup.answerPlaceholder")}
					value={typed}
					maxLength={4096}
					disabled={busy || !step}
					placeholder={step === "repos" ? t("bots.setup.repoPathPlaceholder") : t("bots.setup.answerPlaceholder")}
					onChange={(event) => setTyped(event.target.value)}
					className="h-10 rounded-xl"
				/>
				<Button type="submit" variant="primary" size="icon" aria-label={t("bots.setup.answerSend")} disabled={busy || !step || !typed.trim()}>
					<ArrowUp aria-hidden="true" />
				</Button>
			</form>
		</div>
	);
}
