import { Check, ExternalLink, FolderOpen, GitFork, LoaderCircle, TriangleAlert } from "@/components/app-icons";
import { type CSSProperties, type KeyboardEvent, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type CloneProgress, usePreparedClone } from "../../hooks/usePreparedClone";
import { checkRepo, isRepoFolderRefusal } from "../../hooks/useRepoSetup";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorCode, apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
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
import { botColorVar } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID } from "../../types/workspace";
import { LAST_CLONE_DESTINATION_KEY, clonePhaseKeys, joinCloneDestination, repositoryNameFromGitUrl } from "../CloneRepositoryDialog";
import { BubbleReplies, formatMessageTimestamp } from "../chat/ChatTimelineItems";
import { BotWorkingBubble } from "../chat/BotWorkingBubble";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { OnboardingDialog } from "../projectbots/OnboardingDialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotMascot } from "./BotMascot";
import { useBotRepoAdding } from "./BotRepoAdder";
import { type BotView, useBotOps } from "./bot-ops";
import { type BotRepoSetUp, BotRepoSetupQueue, type BotRepoToSetUp } from "./BotRepoSetup";
import { type CloudRepoSources, cloudRepoAccount, useCloudRepoSources } from "./CloudRepoSources";
import { GitHubIcon } from "../GitHubIcon";
import { projectTileColor } from "../ProjectIcon";
import { SearchablePicker } from "../SearchablePicker";
import { gitHubFullNameFromRemote, repositoryOwner } from "../../lib/cloud-folder-upload";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
/** A question, open or answered, as a card in the bot's message. */
const CARD_CLASS = "w-full max-w-[35rem] rounded-(--radius-chat-bubble) bg-card px-1.5 pb-1.5 ring-1 ring-border";

/** A choice's letter, filled in the bot's colour once picked. */
function LetterBadge({ letter, color, picked, children }: { letter?: string; color: string; picked?: boolean; children?: ReactNode }) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"flex size-[1.375rem] shrink-0 items-center justify-center rounded-md text-caption font-semibold",
				picked ? "text-(color:--account-badge-foreground)" : "text-muted-foreground ring-1 ring-inset ring-foreground/10",
			)}
			style={picked ? { backgroundColor: botColorVar(color) } : undefined}
		>
			{children ?? letter}
		</span>
	);
}

/** The question each setup step asks: every bot is an orchestrator, so only its repos. */
const SETUP_QUESTION_KEYS = { repos: "bots.setup.reposQuestion" } as const satisfies Record<BotSetupStep, string>;

function SetupRecord({ bot, record, step, onChange, disabled }: {
	bot: BotView;
	record: BotSetupRecord;
	step: BotSetupStep;
	onChange?: () => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const question = t(SETUP_QUESTION_KEYS[step]);
	const answer = record[step];
	const change = onChange ? (
		<Button variant="quiet" size="xs" className="ml-auto shrink-0 text-muted-foreground" disabled={disabled} onClick={onChange}>
			{t("bots.setup.change")}
		</Button>
	) : null;
	const rowClass = "flex min-h-10 min-w-0 items-center gap-3 px-2.5 py-1 text-sm text-foreground";
	let rows: ReactNode;
	if (!answer || isLater(answer)) {
		rows = (
			<div className={rowClass}>
				<span className="min-w-0 truncate text-muted-foreground">{t("bots.setup.later")}</span>
				{change}
			</div>
		);
	} else {
		rows = answer.names.map((name, index) => {
			// By folder: two picked folders can share a name. Records saved before paths were kept match by name.
			const path = answer.paths?.[index];
			const github = answer.onGitHub?.find((repo) => (path && repo.path ? repo.path === path : repo.name === name));
			const url = github?.url;
			return (
				<div key={`${index}:${name}`} className={rowClass}>
					<LetterBadge color={bot.color} picked><Check className="size-icon-xs" /></LetterBadge>
					<span className="flex min-w-0 flex-1 flex-col">
						<span className="truncate">{name}</span>
						{github ? (
							<span className="truncate text-xs text-muted-foreground">
								{github.private === undefined
									? t("bots.setup.onGitHubRepo", { repository: github.repository })
									: t("bots.setup.onGitHub", { repository: github.repository, visibility: t(github.private ? "bots.repoSetup.private" : "bots.repoSetup.public") })}
							</span>
						) : null}
					</span>
					{url ? (
						<Button variant="secondary" size="xs" className="shrink-0" onClick={() => void aoBridge.app.openExternal(url)}>
							{t("bots.repoSetup.openOnGitHub")}
							<ExternalLink aria-hidden="true" />
						</Button>
					) : null}
					{index === 0 ? change : null}
				</div>
			);
		});
	}
	return (
		<li className={cn(CARD_CLASS, "pt-2.5")} data-setup-record={step}>
			<p className="px-3 pt-0.5 pb-1.5 text-sm text-muted-foreground">{question}</p>
			{rows}
		</li>
	);
}

/**
 * A bot's setup answers as a record in its chat: each question and the answer
 * given. Shown in the thread only; none of it is sent to the bot.
 */
export function BotSetupRecords({ bot, record, onChange, disabled }: {
	bot: BotView;
	record: BotSetupRecord;
	/** Reopens a question; absent once setup is done. */
	onChange?: (step: BotSetupStep) => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const bubble = useContext(BubbleReplies);
	const answered = setupSteps(record).filter((step) => record[step]);
	if (answered.length === 0) return null;
	return (
		<ol aria-label={t("bots.setup.answers")} className={cn("flex flex-col", setupGap(bubble))}>
			{answered.map((step) => (
				<SetupRecord key={step} bot={bot} record={record} step={step} disabled={disabled} onChange={onChange ? () => onChange(step) : undefined} />
			))}
		</ol>
	);
}

type Choice = {
	id: string;
	label: string;
	hint?: string;
	badge?: string;
	/** Shown on hover (a repo's path). */
	title?: string;
	/** Set on a choice that toggles (a repo): its letter fills in once picked. */
	checked?: boolean;
	/** Why a picked choice can't be used (a folder that can never be a bot's repo): shown on a warning icon. */
	warning?: string;
	/** Still on its way in (a folder being uploaded): a spinner stands where the letter will, and it can't be chosen yet. */
	pending?: boolean;
	/** Opens a field for the user's own words. */
	field?: { placeholder: string; onSubmit: (text: string) => void };
	onChoose?: () => void;
};

function ChoiceBody({ letter, choice, color }: { letter: string; choice: Choice; color: string }) {
	return (
		<>
			{choice.pending ? (
				<LetterBadge color={color}><LoaderCircle className="size-icon-xs animate-spin motion-reduce:animate-none" /></LetterBadge>
			) : (
				<LetterBadge letter={letter} color={color} picked={choice.checked} />
			)}
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-sm text-foreground">{choice.label}</span>
				{choice.hint ? <span className={cn("truncate text-xs text-muted-foreground", choice.pending && "chat-working-shimmer")} role={choice.pending ? "status" : undefined}>{choice.hint}</span> : null}
			</span>
			{choice.badge && !choice.warning ? <span className="shrink-0 text-xs text-muted-foreground">{choice.badge}</span> : null}
		</>
	);
}

const choiceClass = (active: boolean) =>
	cn(
		"flex min-h-10 w-full min-w-0 items-center justify-start gap-3 whitespace-normal rounded-md px-2.5 py-1 text-left focus-visible:ring-2 focus-visible:ring-ring/60",
		// A picked row keeps no fill of its own: only its letter fills.
		"aria-pressed:before:opacity-0 aria-pressed:hover:before:opacity-100 aria-pressed:before:bg-interactive-hover",
		active && "bg-accent/50",
	);

/** A repo on the onboarding's page: its letter tile, name and path, Last used, and a check once picked. */
function PageChoiceBody({ choice }: { choice: Choice }) {
	return (
		<>
			<span aria-hidden="true" className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-semibold text-foreground", projectTileColor(choice.title ?? choice.id))}>
				{choice.pending ? <LoaderCircle className="size-icon-sm animate-spin motion-reduce:animate-none" /> : (choice.label.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?")}
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate text-control font-medium text-foreground">{choice.label}</span>
				{choice.hint ?? choice.title ? (
					<span className={cn("truncate text-xs text-muted-foreground", choice.hint ? choice.pending && "chat-working-shimmer" : "font-mono")} role={choice.pending ? "status" : undefined}>
						{choice.hint ?? (choice.title ?? "").replace(/^\/(?:Users|home)\/[^/]+/, "~")}
					</span>
				) : null}
			</span>
			{choice.badge && !choice.warning ? <span className="shrink-0 text-xs text-muted-foreground">{choice.badge}</span> : null}
			{choice.warning || choice.pending ? null : (
				<span
					aria-hidden="true"
					className={cn(
						"flex size-5 shrink-0 items-center justify-center rounded-md",
						choice.checked ? "bg-(--setup-pick) text-(color:--account-badge-foreground)" : "ring-1 ring-inset ring-foreground/20",
					)}
				>
					{choice.checked ? <Check className="size-icon-xs" strokeWidth={3} /> : null}
				</span>
			)}
		</>
	);
}

type SetupAction = { id: string; icon: ReactNode; label: string; disabled: boolean; onClick: () => void };

/** A way to add a repo as a tile, while the onboarding has nothing to pick yet: its icon over its words. */
function SetupActionTile({ action }: { action: SetupAction }) {
	return (
		<Pressable
			disabled={action.disabled}
			onClick={action.onClick}
			className="flex flex-col items-center gap-2 rounded-lg px-4 pt-5.5 pb-4.5 text-body font-medium text-foreground ring-1 ring-inset ring-border hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50"
		>
			<span aria-hidden="true" className="text-muted-foreground [&_svg]:size-icon-lg">{action.icon}</span>
			{action.label}
		</Pressable>
	);
}

const pageChoiceClass = (active: boolean) =>
	cn(
		"flex min-h-14 w-full min-w-0 items-center justify-start gap-3 whitespace-normal rounded-xl px-2 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring/60",
		"aria-pressed:bg-interactive-hover",
		active && "bg-accent/50",
	);

/**
 * One open question as a card of lettered choices, with its actions in a footer
 * row. Answer by click, by the letter key, or with the arrows and Enter. A
 * choice with a field opens it in place; Enter there saves it and Escape closes
 * it. A choice that toggles (a repo) fills its letter in the bot's colour.
 * `picker` sits above the choices: a dropdown that adds to them.
 */
function QuestionCard({ question, hint, color, choices, busy, error, picker, footerStart, footerEnd, page, below }: {
	question: string;
	/** On the onboarding's own page: the question over the card, big rows, and `below` under it. */
	page?: boolean;
	below?: ReactNode;
	hint?: string;
	picker?: ReactNode;
	/** The bot's look, which fills a picked choice's letter. */
	color: string;
	choices: Choice[];
	busy: boolean;
	error?: string;
	footerStart?: ReactNode;
	footerEnd?: ReactNode;
}) {
	const cardRef = useRef<HTMLDivElement>(null);
	const choiceRefs = useRef<(HTMLButtonElement | null)[]>([]);
	// No row is marked until the pointer or the arrow keys land on one.
	const [active, setActive] = useState(-1);
	const [fieldOpen, setFieldOpen] = useState<string>();
	const [draft, setDraft] = useState("");
	useEffect(() => {
		setActive(-1);
		setFieldOpen(undefined);
		setDraft("");
		cardRef.current?.focus({ preventScroll: true });
	}, [question]);

	const choose = (index: number) => {
		const choice = choices[index];
		if (!choice || busy || choice.pending) return;
		setActive(index);
		if (choice.field) {
			setFieldOpen(choice.id);
			return;
		}
		choice.onChoose?.();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.target instanceof HTMLInputElement || event.metaKey || event.ctrlKey || event.altKey) return;
		// The footer's buttons (Continue, Add later, Open a folder, Clone) keep their own keys.
		const inFooter = event.target instanceof Element && Boolean(event.target.closest("[data-setup-footer]"));
		const letter = LETTERS.indexOf(event.key.toUpperCase());
		if (event.key.length === 1 && letter >= 0 && letter < choices.length) {
			if (inFooter) return;
			event.preventDefault();
			choose(letter);
		} else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && choices.length > 0) {
			if (inFooter) return;
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			// From the focused choice when there is one, else the highlighted row.
			const focused = choiceRefs.current.findIndex((element) => element === event.target);
			const from = focused >= 0 ? focused : active;
			const next = from < 0 ? (step > 0 ? 0 : choices.length - 1) : (from + step + choices.length) % choices.length;
			setActive(next);
			// Focus follows, so Enter runs the highlighted choice.
			choiceRefs.current[next]?.focus();
		} else if (event.key === "Enter" && event.target === cardRef.current) {
			event.preventDefault();
			choose(active);
		}
	};

	const card = (
		<div
			ref={cardRef}
			tabIndex={-1}
			role="group"
			aria-label={question}
			onKeyDown={onKeyDown}
			className={page ? "w-full overflow-hidden rounded-2xl border border-border bg-input/50 outline-none" : cn(CARD_CLASS, "pt-3 outline-none")}
			// The picked rows' tint and check, in the bot's colour.
			style={page ? ({ "--setup-pick": botColorVar(color) } as CSSProperties) : undefined}
			data-setup-question=""
		>
			{page ? null : (
				<>
					<p className={cn("px-3 pt-0.5 text-sm font-medium text-foreground", hint ? "pb-0.5" : "pb-2")}>{question}</p>
					{hint ? <p className="px-3 pb-2 text-xs text-muted-foreground">{hint}</p> : null}
				</>
			)}
			{picker && !page ? <div className="px-2.5 pb-1.5">{picker}</div> : null}
			<ul className={cn("flex flex-col", page && "gap-0.5 p-1.5")}>
				{choices.map((choice, index) => {
					const letter = LETTERS[index] ?? "";
					if (choice.field && fieldOpen === choice.id) {
						const submit = () => {
							const text = draft.trim();
							if (text) choice.field?.onSubmit(text);
						};
						return (
							<li key={choice.id} className="flex min-h-10 items-center gap-3 px-2.5 py-1">
								<LetterBadge letter={letter} color={color} />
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
					return (
						<li key={choice.id} className="relative">
							<Button
								ref={(element) => {
									choiceRefs.current[index] = element;
								}}
								type="button"
								variant="ghost"
								size="none"
								disabled={busy || choice.pending}
								title={choice.title}
								aria-pressed={choice.checked}
								className={page ? pageChoiceClass(active === index) : choiceClass(active === index)}
								onMouseEnter={() => setActive(index)}
								onMouseLeave={() => setActive(-1)}
								onClick={() => choose(index)}
							>
								{page ? <PageChoiceBody choice={choice} /> : <ChoiceBody letter={letter} choice={choice} color={color} />}
							</Button>
							{choice.warning ? (
								<Tooltip>
									<TooltipTrigger asChild>
										<Button
											type="button"
											variant="ghost"
											size="none"
											aria-label={choice.warning}
											className="absolute top-1/2 right-2.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-status-needs-you ring-1 ring-inset ring-status-needs-you hover:bg-transparent"
											data-setup-warning=""
										>
											<TriangleAlert aria-hidden="true" className="size-icon-sm" />
										</Button>
									</TooltipTrigger>
									<TooltipContent className="max-w-64">{choice.warning}</TooltipContent>
								</Tooltip>
							) : null}
						</li>
					);
				})}
			</ul>
			{error ? <p role="alert" className="px-3 pt-1 text-sm text-error">{error}</p> : null}
			{page ? (
				footerStart ? (
					<div className="grid auto-cols-fr grid-flow-col gap-2 border-t border-border p-2.5" data-setup-footer="">
						{footerStart}
					</div>
				) : null
			) : footerStart || footerEnd ? (
				<div className="mx-1 mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-border px-0.5 pt-2 pb-0.5" data-setup-footer="">
					{footerStart}
					<span className="flex-1" />
					{footerEnd}
				</div>
			) : null}
		</div>
	);
	if (!page) return card;
	// Nothing to pick yet (GitHub not connected): the page shows only its ways forward, with no empty card.
	const empty = choices.length === 0 && !picker && !error;
	return (
		<div className="flex w-full flex-col gap-2.5">
			<div className="mb-1.5 flex flex-col items-center gap-1 text-center">
				<h2 className="text-heading font-semibold text-foreground">{question}</h2>
				{hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
			</div>
			{picker}
			{empty ? null : card}
			{below}
		</div>
	);
}

/** When the bot was made, the first time in its chat: "Today 2:58 PM", "Yesterday 2:58 PM", then the date. */
function createdLabel(iso: string, language: string): string {
	const created = new Date(iso);
	if (Number.isNaN(created.getTime())) return "";
	const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const daysAgo = Math.round((day(new Date()) - day(created)) / 86_400_000);
	if (daysAgo !== 0 && daysAgo !== 1) return formatMessageTimestamp(iso);
	const relative = new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(daysAgo === 0 ? 0 : -1, "day");
	// The time alone: the chat's timestamp for a message from the same day.
	return `${relative.charAt(0).toLocaleUpperCase(language)}${relative.slice(1)} ${formatMessageTimestamp(iso, created)}`;
}

/** One thing the bot says in its setup: a bubble like its replies in a bubbles chat, otherwise its face and the words. */
function BotLine({ bot, children, ...rest }: { bot: BotView; children: ReactNode; "data-setup-ready"?: string }) {
	if (useContext(BubbleReplies)) {
		// The face shows only beside the thinking bubble, so a setup line is the bubble alone.
		return <p className={REPLY_BUBBLE_CLASS} {...rest}>{children}</p>;
	}
	return (
		<p className="flex items-center gap-2.5 text-sm text-foreground" {...rest}>
			<BotMascot color={bot.color} size="sm" />
			<span className="min-w-0">{children}</span>
		</p>
	);
}

/** In a bubbles chat the setup is one run of the bot's messages, so its pieces sit 4px apart, as its replies do. */
function setupGap(bubble: boolean) {
	return bubble ? "gap-1" : "gap-3.5";
}

/** Where the setup is asked: at the top of the chat, or on the onboarding's own page. */
export type BotSetupLayout = "chat" | "page";

/** The setup's greeting, answers and the rest, one under the other. */
export function BotSetupStack({ children, ...rest }: { children: ReactNode; "data-bot-setup"?: string }) {
	return <div className={cn("flex flex-col", setupGap(useContext(BubbleReplies)))} {...rest}>{children}</div>;
}

/**
 * The bot's greeting, opening its setup and, once setup is done, its chat: the
 * time, then its face and hello. `plain` is the hello alone, for a chat whose
 * setup was asked on the onboarding's page, so no question follows it.
 */
export function BotSetupGreeting({ bot, plain }: { bot: BotView; plain?: boolean }) {
	const { t, i18n } = useTranslation();
	return (
		<>
			<p className="self-center text-xs tabular-nums text-muted-foreground">{bot.createdAt ? createdLabel(bot.createdAt, i18n.language) : null}</p>
			<BotLine bot={bot}>{plain ? t("bots.setup.hello", { name: bot.name }) : t("bots.setup.intro", { name: bot.name })}</BotLine>
		</>
	);
}

/** The bot's line once its setup is done, under the setup answers: with repos or with Add later. */
export function BotSetupReady({ bot }: { bot: BotView }) {
	const { t } = useTranslation();
	return (
		<BotLine bot={bot} data-setup-ready="">
			{t("bots.setup.ready")}
		</BotLine>
	);
}

/**
 * A new bot's setup, asked at the top of its chat as the bot's first message:
 * the time and a greeting, then its question (every bot is an orchestrator,
 * so only its repos), each answered question kept as a record with Change. Answers
 * save to the bot through the API and are never sent to it as messages. The
 * last answer marks the setup done; the chat stays as it is.
 */
export function BotSetup(props: {
	bot: BotView;
	record: BotSetupRecord;
	onRecord: (record: BotSetupRecord) => void;
	/** "page" asks it on the New orchestrator onboarding's own page instead of in the chat. */
	layout?: BotSetupLayout;
	/** The page's back arrow, to the onboarding's placement step. */
	onBack?: () => void;
	/** The page's ✕, giving up the orchestrator the onboarding made. */
	onClose?: () => void;
}) {
	const ops = useBotOps();
	return ops.repoKind === "github" ? <CloudBotSetup {...props} /> : <BotSetupBody {...props} />;
}

/**
 * A cloud orchestrator's setup: the same question, its repos the GitHub
 * repositories its organization grants, or folders that join as one.
 */
function CloudBotSetup(props: { bot: BotView; record: BotSetupRecord; onRecord: (record: BotSetupRecord) => void; layout?: BotSetupLayout; onBack?: () => void; onClose?: () => void }) {
	const ops = useBotOps();
	// The question's own picker takes each repo a folder becomes.
	const addRepoRef = useRef<(url: string) => void>(() => undefined);
	const sources = useCloudRepoSources({
		cloudOrgId: ops.cloudOrgId,
		enabled: true,
		existing: props.bot.repos.map((repo) => repo.path),
		onRepo: (url) => addRepoRef.current(url),
		// A folder on its way in shows on its own row of the question, not in a card under it.
		progressInRow: true,
	});
	return <BotSetupBody {...props} sources={sources} addRepoRef={addRepoRef} />;
}

function BotSetupBody({ bot, record, onRecord, sources, addRepoRef, layout = "chat", onBack, onClose }: {
	bot: BotView;
	record: BotSetupRecord;
	onRecord: (record: BotSetupRecord) => void;
	layout?: BotSetupLayout;
	onBack?: () => void;
	onClose?: () => void;
	/** A cloud orchestrator's repo sources; absent for a local one. */
	sources?: CloudRepoSources;
	addRepoRef?: { current: (url: string) => void };
}) {
	const { t } = useTranslation();
	const ops = useBotOps();
	const { data: workspaces = [] } = useWorkspaceQuery();
	const [error, setError] = useState<string>();
	// Picked folders that aren't Git repos on a remote yet, set up one at a time before the repos are saved.
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const [checking, setChecking] = useState(false);
	// What the check said of each newly picked folder: one that can never be a bot's repo is flagged on its row.
	const [blocked, setBlocked] = useState<Record<string, string>>({});
	// The newest check of each folder; an older one that settles later is ignored.
	const checkIds = useRef<Record<string, number>>({});
	// Folders already set up on GitHub, kept until the repos are saved so a retry still names where they went.
	const [setUpDone, setSetUpDone] = useState<Record<string, BotRepoSetUp>>({});
	const step = openSetupStep(record);
	const busy = ops.savingRepos || checking;

	// This machine's projects, as folders to suggest. Never the orchestrator's own
	// project, nor any folder Orchestrator owns (a V2-made orchestrator's): those
	// hold only Orchestrator's files, not a repo to coordinate.
	const projects = useMemo(
		() => workspaces
			.filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && workspace.path)
			.filter((workspace) => !workspace.rootManaged && !(bot.orchestrator && workspace.id === bot.id))
			.map((workspace) => ({ path: workspace.path, name: workspace.name })),
		[workspaces, bot.orchestrator, bot.id],
	);
	// A cloud orchestrator's repos are GitHub repositories (keyed by URL): the
	// ones the organization's GitHub App grants, or folders that join as one.
	const cloud = Boolean(sources);
	// Repos picked before Continue; it starts from the bot's own.
	const [picked, setPicked] = useState<string[]>(() => bot.repos.map((repo) => repo.path));
	// A self-hosted orchestrator's repos are folders on its machine: this
	// machine's projects and recent folders are not suggested.
	const host = ops.host;
	const localCandidates = useMemo(() => (host ? [] : botRepoCandidates(ops.recentRepos, projects)), [host, ops.recentRepos, projects]);
	const candidates = useMemo(
		() => (sources ? sources.granted.map((repo) => ({ path: repo.url, name: repo.fullName, lastUsed: false })) : localCandidates),
		[localCandidates, sources],
	);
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
	const setRepos = (paths: string[], setUp: BotRepoSetUp[] = []) =>
		save(
			() => ops.saveRepos(paths),
			() => answerSetup(record, "repos", {
				names: paths.map(nameOf),
				paths,
				...(setUp.length
					? { onGitHub: setUp.map((repo) => ({ path: repo.path, name: nameOf(repo.path), repository: repo.repository, url: repo.url, ...(repo.private === undefined ? {} : { private: repo.private }) })) }
					: {}),
			}),
		);
	const keptSetUp = (paths: string[], kept = setUpDone) => paths.flatMap((path) => (kept[path] ? [kept[path]] : []));
	const keepSetUp = (setUp: BotRepoSetUp[]) => {
		const kept = { ...setUpDone, ...Object.fromEntries(setUp.map((repo) => [repo.path, repo])) };
		setSetUpDone(kept);
		return kept;
	};
	// Checks a folder as it is picked, so one that can't join says so on its row at once.
	const checkPicked = (path: string) => {
		// A GitHub repository needs no folder check; the control plane checks it as it joins.
		if (cloud || bot.repos.some((repo) => repo.path === path)) return;
		const id = (checkIds.current[path] ?? 0) + 1;
		checkIds.current[path] = id;
		const current = () => checkIds.current[path] === id;
		void checkRepo(path, host?.id).then(
			() => {
				if (current()) setBlocked(({ [path]: _cleared, ...rest }) => rest);
			},
			(err: unknown) => {
				if (!current()) return;
				// Only a refusal about the folder itself (a REPO_FOLDER_* or REPO_SETUP_* code) blocks it. Anything
				// else (the daemon restarting, a dropped request) leaves it to Continue, which checks again.
				if (isRepoFolderRefusal(apiErrorCode(err))) {
					setBlocked((blockedNow) => ({ ...blockedNow, [path]: apiErrorMessage(err, t("bots.repos.addFailed")) }));
				} else {
					setBlocked(({ [path]: _cleared, ...rest }) => rest);
				}
			},
		);
	};
	// A folder joins only once it's a Git repo on a remote: check the new ones first.
	const continueRepos = async (paths: string[]) => {
		if (cloud) {
			await setRepos(paths);
			return;
		}
		setError(undefined);
		setChecking(true);
		let pending: BotRepoToSetUp[];
		try {
			const fresh = paths.filter((path) => !bot.repos.some((repo) => repo.path === path));
			const checks = await Promise.all(fresh.map(async (path) => ({ path, check: await checkRepo(path, host?.id) })));
			pending = checks.filter((item) => !item.check.ready);
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.repos.addFailed")));
			return;
		} finally {
			setChecking(false);
		}
		if (pending.length && host) {
			// Setting a folder up (a first commit, a GitHub repository) runs where the
			// folder is; this machine's repo setup can't reach a host's folder.
			setError(t("bots.repos.setUpOnHost", { folder: nameOf(pending[0].path), host: host.label }));
			return;
		}
		if (pending.length) setToSetUp(pending);
		else await setRepos(paths, keptSetUp(paths));
	};
	// Add later leaves the bot with no repo, clearing ones picked before a Change.
	const reposLater = () =>
		save(
			() => (bot.repos.length > 0 ? ops.saveRepos([]) : Promise.resolve()),
			() => answerSetup(record, "repos", { later: true }),
		);
	const addRepo = (path: string) => {
		setAdded((current) => (current.some((repo) => repo.path === path) ? current : [...current, { path, name: nameOf(path) }]));
		setPicked((current) => (current.includes(path) ? current : [...current, path]));
		checkPicked(path);
	};
	if (addRepoRef) addRepoRef.current = addRepo;
	const togglePicked = (path: string) => {
		const on = !picked.includes(path);
		setPicked((current) => (on ? [...current, path] : current.filter((item) => item !== path)));
		if (on) checkPicked(path);
	};
	// Every repo of a cloud orchestrator comes through one GitHub account: the first picked one's.
	const cloudAccount = cloud ? cloudRepoAccount(picked) : undefined;
	const otherAccount = (path: string) => {
		const fullName = gitHubFullNameFromRemote(path);
		return Boolean(cloudAccount && fullName && repositoryOwner(fullName).toLowerCase() !== cloudAccount);
	};
	const blockedOf = (path: string) => blocked[path] ?? (otherAccount(path) ? t("projectBots.cloudRepos.otherAccountWarning", { account: cloudAccount }) : undefined);
	const pickedBlocked = picked.some((path) => blockedOf(path));
	const adding = useBotRepoAdding({ onAdd: addRepo, existingPaths: picked, orchestrator: bot.orchestrator });
	const cloning = useChatClone({ bot, onCloned: addRepo });

	let choices: Choice[] = [];
	let picker: ReactNode;
	let footerStart: ReactNode;
	let footerEnd: ReactNode;
	let below: ReactNode;
	const page = layout === "page";
	// Until GitHub is connected there is nothing to pick from: the question shows only its ways forward.
	const nothingToPick = Boolean(sources) && !sources?.connected && picked.length === 0 && !sources?.progress;
	// A real choice next to Continue, so a filled secondary button rather than a muted one that reads as disabled.
	const later = (onClick: () => void) => (
		<Button variant="secondary" size="sm" disabled={busy} onClick={onClick}>
			{t("bots.setup.later")}
		</Button>
	);
	if (step === "repos") {
		const all = [...candidates, ...added.filter((repo) => !candidates.some((candidate) => candidate.path === repo.path)).map((repo) => ({ ...repo, lastUsed: false }))];
		// A cloud orchestrator picks from a dropdown, so only the picked repos are rows, under it.
		const shown = sources ? picked.map((path) => all.find((repo) => repo.path === path) ?? { path, name: nameOf(path), lastUsed: false }) : all;
		if (sources?.connected) {
			picker = (
				<SearchablePicker
					ariaLabel={t("cloudRepos.selectAdditional")}
					placeholder={t("cloudRepos.selectAdditional")}
					searchPlaceholder={t("createProject.searchRepositories")}
					value=""
					disabled={busy}
					className="w-full"
					options={sources.granted.filter((repo) => !picked.includes(repo.url)).map((repo) => ({ value: repo.url, label: repo.fullName, private: repo.isPrivate }))}
					onChange={(url) => {
						if (url) togglePicked(url);
					}}
				/>
			);
		}
		choices = shown.map((repo): Choice => ({
			id: repo.path,
			label: repo.name,
			title: repo.path,
			badge: repo.lastUsed ? t("bots.setup.lastUsed") : undefined,
			checked: picked.includes(repo.path),
			warning: picked.includes(repo.path) ? blockedOf(repo.path) : undefined,
			onChoose: () => togglePicked(repo.path),
		}));
		if (sources?.progress) {
			choices.push({ id: `pending:${sources.progress.path}`, label: sources.progress.folder, hint: sources.progress.text, pending: true });
		}
		footerStart = sources ? (
			<>
				<Button variant="quiet" size="sm" className="text-muted-foreground" disabled={busy || sources.busy} onClick={sources.openFolder}>
					<FolderOpen aria-hidden="true" />
					{t("bots.repos.openFolder")}
				</Button>
				<Button variant={sources.connected ? "quiet" : "secondary"} size="sm" className={sources.connected ? "text-muted-foreground" : undefined} disabled={busy || sources.connecting} onClick={sources.connect}>
					<GitHubIcon className="size-icon-sm" />
					{sources.connected ? t("projectBots.cloudRepos.giveAccessMore") : t("projectBots.cloudRepos.connectGitHub")}
				</Button>
			</>
		) : (
			<>
				<Button variant="quiet" size="sm" className="text-muted-foreground" disabled={busy} onClick={() => adding.openFolder()}>
					<FolderOpen aria-hidden="true" />
					{host ? t("bots.repos.openHostFolder", { host: host.label }) : t("bots.repos.openFolder")}
				</Button>
				{/* A clone lands on this machine, so a self-hosted orchestrator has none. */}
				{host ? null : (
					<Button variant="quiet" size="sm" className="text-muted-foreground" disabled={busy} onClick={() => cloning.start()}>
						<GitFork aria-hidden="true" />
						{t("bots.repos.clone")}
					</Button>
				)}
			</>
		);
		// A folder still uploading is not picked yet, so Continue waits for it.
		const continueButton = nothingToPick ? null : (
			<Button variant="primary" size={page ? "lg" : "sm"} className={page ? "flex-1" : undefined} disabled={busy || Boolean(sources?.busy) || picked.length === 0 || pickedBlocked} onClick={() => void continueRepos(picked)}>
				{t("bots.setup.continue")}
			</Button>
		);
		if (page) {
			const actions: SetupAction[] = sources
				? [
						{ id: "folder", icon: <FolderOpen aria-hidden="true" />, label: t("bots.repos.openFolder"), disabled: busy || sources.busy, onClick: sources.openFolder },
						{
							id: "github",
							icon: <GitHubIcon className="size-icon-sm" />,
							label: sources.connected ? t("projectBots.cloudRepos.giveAccessMore") : t("projectBots.cloudRepos.connectGitHub"),
							disabled: busy || sources.connecting,
							onClick: sources.connect,
						},
					]
				: [
						{ id: "folder", icon: <FolderOpen aria-hidden="true" />, label: host ? t("bots.repos.openHostFolder", { host: host.label }) : t("bots.repos.openFolder"), disabled: busy, onClick: () => adding.openFolder() },
						// A clone lands on this machine, so a self-hosted orchestrator has none.
						...(host ? [] : [{ id: "clone", icon: <GitFork aria-hidden="true" />, label: t("bots.repos.clone"), disabled: busy, onClick: () => cloning.start() }]),
					];
			// The card's footer holds its ways to add a repo; with nothing to pick yet they are tiles instead.
			footerStart = nothingToPick
				? undefined
				: actions.map((action) => (
						<Button key={action.id} variant="secondary" disabled={action.disabled} onClick={action.onClick}>
							{action.icon}
							{action.label}
						</Button>
					));
			below = (
				<>
					{nothingToPick ? (
						<div className="grid auto-cols-fr grid-flow-col gap-2.5" data-setup-footer="">
							{actions.map((action) => <SetupActionTile key={action.id} action={action} />)}
						</div>
					) : null}
					<div className="mt-1.5 flex gap-2.5">
						<Button variant="outline" size="lg" className="flex-1" disabled={busy} onClick={() => void reposLater()}>
							{t("bots.setup.later")}
						</Button>
						{continueButton}
					</div>
				</>
			);
		} else {
			footerEnd = (
				<>
					{later(() => void reposLater())}
					{continueButton}
				</>
			);
		}
	}

	const body = cloning.flow ? (
		<div className="flex flex-col gap-3.5">{cloning.body}</div>
	) : step === "repos" && toSetUp ? (
		<BotRepoSetupQueue
			items={toSetUp}
			look={bot.color}
			onReady={(setUp) => {
				const kept = keepSetUp(setUp);
				setToSetUp(undefined);
				void setRepos(picked, keptSetUp(picked, kept));
			}}
			onPickOther={(path, setUp) => {
				keepSetUp(setUp);
				setToSetUp(undefined);
				setPicked((current) => current.filter((item) => item !== path));
			}}
		/>
	) : sources?.asking ? (
		// A folder's card takes the question's place and its width; Back or a finished upload brings the question back.
		<div className="w-full max-w-[35rem]">{sources.element}</div>
	) : step ? (
		<QuestionCard
			question={t(SETUP_QUESTION_KEYS[step])}
			hint={nothingToPick ? undefined : t("bots.setup.pickMore")}
			color={bot.color}
			choices={choices}
			picker={picker}
			busy={busy}
			error={error}
			footerStart={footerStart}
			footerEnd={footerEnd}
			page={page}
			below={below}
		/>
	) : null;
	const sourcesCard = sources && !sources.asking && sources.element ? <div className="mt-2 w-full max-w-[35rem]">{sources.element}</div> : null;

	if (layout === "page") {
		// The onboarding's pop-up, over the orchestrator's page: the same question, with no greeting and no record of the answer.
		return (
			<OnboardingDialog step="repos" cloud={Boolean(sources)} onBack={onBack} onClose={onClose ?? (() => void reposLater())}>
				<div className="flex w-full animate-in fade-in-0 duration-moderate flex-col gap-3.5 motion-reduce:animate-none" data-bot-setup="" data-setup-layout="page">
					{body}
					{sourcesCard}
					{cloning.status}
					{sources ? null : adding.elements}
				</div>
			</OnboardingDialog>
		);
	}

	return (
		<BotSetupStack data-bot-setup="">
			<BotSetupGreeting bot={bot} />
			<BotSetupRecords bot={bot} record={record} disabled={busy} onChange={(answered) => onRecord(reopenSetupStep(record, answered))} />
			<div className="contents">
			{body}
			{sourcesCard}
			</div>
			{cloning.status}
			{sources ? null : adding.elements}
		</BotSetupStack>
	);
}

type CloneFlow =
	| { stage: "link"; url: string; error?: string }
	| { stage: "folder"; url: string; name: string; error?: string }
	| { stage: "cloning"; url: string; name: string; progress: CloneProgress | null };

function lastCloneParent(): { parent: string; remembered: boolean } {
	try {
		const parent = window.localStorage.getItem(LAST_CLONE_DESTINATION_KEY);
		if (parent) return { parent, remembered: true };
	} catch {
		// Storage can be blocked; the default folder still works.
	}
	return { parent: "~/ao/projects", remembered: false };
}

function isAbort(error: unknown) {
	return error instanceof DOMException && error.name === "AbortError";
}

/** The clone's first question: the repo's link, typed into the card. */
function CloneLinkCard({ initial, error, onBack, onContinue }: {
	initial: string;
	error?: string;
	onBack: () => void;
	onContinue: (url: string) => void;
}) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState(initial);
	const question = t("bots.setup.clone.askLink");
	const url = draft.trim();
	return (
		<div role="group" aria-label={question} className={cn(CARD_CLASS, "pt-3")} data-setup-question="">
			<p className="px-3 pt-0.5 pb-0.5 text-sm font-medium text-foreground">{question}</p>
			<p className="px-3 pb-2 text-xs text-muted-foreground">{t("createProject.cloneCredentialsHint")}</p>
			<div className="px-2.5 py-1">
				<Input
					aria-label={question}
					autoFocus
					value={draft}
					maxLength={4096}
					placeholder={t("createProject.cloneRepositoryUrlPlaceholder")}
					onChange={(event) => setDraft(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && url) {
							event.preventDefault();
							onContinue(url);
						}
						if (event.key === "Escape") {
							event.preventDefault();
							onBack();
						}
					}}
					className="h-8"
				/>
			</div>
			{error ? <p role="alert" className="px-3 pt-1 text-sm text-error">{error}</p> : null}
			<div className="mx-1 mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-border px-0.5 pt-2 pb-0.5" data-setup-footer="">
				<span className="flex-1" />
				<Button variant="quiet" size="sm" className="text-muted-foreground" onClick={onBack}>
					{t("bots.setup.clone.back")}
				</Button>
				<Button variant="primary" size="sm" disabled={!url} onClick={() => onContinue(url)}>
					{t("bots.setup.continue")}
				</Button>
			</div>
		</div>
	);
}

/** The link once given: the question and its answer on one line, with Change until the clone starts. */
function CloneLinkRecord({ url, color, onChange }: { url: string; color: string; onChange?: () => void }) {
	const { t } = useTranslation();
	return (
		<div className={cn(CARD_CLASS, "pt-2.5")} data-setup-record="clone">
			<p className="px-3 pt-0.5 pb-1.5 text-sm text-muted-foreground">{t("bots.setup.clone.askLink")}</p>
			<div className="flex min-h-10 min-w-0 items-center gap-3 px-2.5 py-1 text-sm text-foreground">
				<LetterBadge color={color} picked><Check className="size-icon-xs" /></LetterBadge>
				<span className="min-w-0 flex-1 truncate">{url}</span>
				{onChange ? (
					<Button variant="quiet" size="xs" className="shrink-0 text-muted-foreground" onClick={onChange}>
						{t("bots.setup.change")}
					</Button>
				) : null}
			</div>
		</div>
	);
}

/**
 * Clone a repo asked in the chat, in place of the clone dialog, as two small
 * question cards: the repo's link, then where to clone it. Each answer folds
 * into a one-line record with Change and the next question opens under it.
 * The clone then runs as the bot's bubble, naming the step it is on. Once
 * cloned, the repo is added (picked) and the repos question comes back.
 */
function useChatClone({ bot, onCloned }: { bot: BotView; onCloned: (path: string) => void }) {
	const { t } = useTranslation();
	const bubble = useContext(BubbleReplies);
	const clone = usePreparedClone();
	const [flow, setFlow] = useState<CloneFlow>();
	// The destination check before the clone, so Cancel and leaving the page stop it too and no clone starts after them.
	const checking = useRef<AbortController | null>(null);
	useEffect(() => () => checking.current?.abort(), []);

	const start = () => setFlow({ stage: "link", url: "" });

	const takeLink = (url: string) => {
		const name = repositoryNameFromGitUrl(url);
		setFlow(name ? { stage: "folder", url, name } : { stage: "link", url, error: t("createProject.cloneInvalidUrl") });
	};

	const cloneInto = async (url: string, name: string, parent: string) => {
		setFlow({ stage: "cloning", url, name, progress: null });
		try {
			const controller = new AbortController();
			checking.current = controller;
			const check = await clone.checkDestination({ remoteUrl: url, destinationParent: parent }, controller.signal);
			if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
			if (check.exists) {
				if (check.canUseExisting) {
					onCloned(check.path);
					setFlow(undefined);
				} else {
					setFlow({ stage: "folder", url, name, error: t("createProject.cloneDestinationConflict", { path: check.path }) });
				}
				return;
			}
			const prepared = await clone.prepare(url, parent, (progress) =>
				setFlow((current) => (current?.stage === "cloning" ? { ...current, progress } : current)),
			);
			// Keep the checkout and drop AO's claim to clean it up: it now belongs to the bot.
			await clone.cleanup();
			try {
				window.localStorage.setItem(LAST_CLONE_DESTINATION_KEY, parent);
			} catch {
				// Only the next default folder is lost.
			}
			onCloned(prepared.path);
			setFlow(undefined);
		} catch (err) {
			// A cancelled clone goes back to the folder question; a failed one to the link, with why.
			setFlow(isAbort(err) ? { stage: "folder", url, name } : { stage: "link", url, error: apiErrorMessage(err, t("bots.repos.cloneFailed")) });
		}
	};

	let body: ReactNode = null;
	let status: ReactNode = null;
	if (flow?.stage === "link") {
		// Keyed by the error so a failed clone opens the card again with its link.
		body = <CloneLinkCard key={flow.error ?? ""} initial={flow.url} error={flow.error} onBack={() => setFlow(undefined)} onContinue={takeLink} />;
	} else if (flow?.stage === "folder") {
		const { url, name } = flow;
		const { parent, remembered } = lastCloneParent();
		const choices: Choice[] = [
			{
				id: "last",
				label: parent,
				hint: t("bots.setup.clone.folderHint", { path: joinCloneDestination(parent, name) }),
				badge: remembered ? t("bots.setup.lastUsed") : undefined,
				onChoose: () => void cloneInto(url, name, parent),
			},
			{
				id: "other",
				label: t("bots.setup.clone.otherFolder"),
				onChoose: () => {
					void aoBridge.app.chooseDirectory({ title: t("bots.repos.chooseFolder") }).then((chosen) => {
						if (chosen) void cloneInto(url, name, chosen);
					});
				},
			},
		];
		body = (
			<>
				<CloneLinkRecord url={url} color={bot.color} onChange={() => setFlow({ stage: "link", url })} />
				<QuestionCard question={t("bots.setup.clone.folderQuestion")} color={bot.color} choices={choices} busy={false} error={flow.error} />
			</>
		);
	} else if (flow) {
		const phase = flow.progress?.phase;
		// What is happening, in a few words: no percent and no timer.
		const label = phase ? t(clonePhaseKeys[phase]) : t("bots.setup.clone.cloning", { name: flow.name });
		const cancel = (
			<Button variant="quiet" size="xs" className="shrink-0 text-muted-foreground" onClick={() => { checking.current?.abort(); clone.cancel(); }}>
				{t("bots.setup.clone.cancel")}
			</Button>
		);
		body = <CloneLinkRecord url={flow.url} color={bot.color} />;
		status = (
			<div className="flex min-w-0 flex-col gap-1.5" data-setup-cloning="">
			{/* Beside Cancel the bubble has no row of its own to take its share of, so it is as wide as its words. */}
			<div className="flex min-w-0 items-center gap-2 [&_.chat-bubble]:max-w-none">
				{bubble ? (
					<BotWorkingBubble face={<BotMascot color={bot.color} size="sm" />} label={label} />
				) : (
					<p className="flex min-w-0 items-center gap-2.5 text-sm" role="status">
						<BotMascot color={bot.color} size="sm" />
						<span className="chat-working-shimmer min-w-0 truncate">{label}</span>
					</p>
				)}
				{cancel}
			</div>
			{/* The clone belongs to this page and ends with it, so say so before someone opens another. */}
			<p className="text-xs text-muted-foreground">{t("bots.setup.clone.staysHere")}</p>
			</div>
		);
	}

	return { flow, start, body, status };
}
