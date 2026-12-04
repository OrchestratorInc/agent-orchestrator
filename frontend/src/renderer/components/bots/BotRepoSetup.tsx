import { Check, Circle, LoaderCircle, X } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import {
	applyBotRepoSetup,
	type Bot,
	type BotRepoCheck,
	type BotRepoPlan,
	type BotRepoSetupProgress,
	type BotRepoSetupResult,
	botRepoInputs,
	checkBotRepo,
	useBotRepoPlan,
} from "../../hooks/useBots";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { apiErrorMessage } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { type Choice, QuestionCard, SETUP_CARD_CLASS } from "./SetupQuestionCard";

/** A picked folder that isn't ready to join a bot, and what the check found. */
export type BotRepoToSetUp = { path: string; check: BotRepoCheck };

/** Groups left out of the first commit that are listed by name; the rest are counted. */
const LEFT_OUT_SHOWN = 6;
/** Secret-looking files listed by name before the rest are counted. */
const SECRETS_SHOWN = 8;

type Visibility = "private" | "public";

/**
 * Adding one folder to a bot that already exists (side panel, composer tray):
 * a ready folder is saved at once; one that isn't gets a setup card
 * (`element`) and is saved once it's set up. `setRepos` saves the bot's
 * whole repo list.
 */
export function useBotRepoAdd(bot: Bot, setRepos: (repos: ReturnType<typeof botRepoInputs>) => Promise<unknown>): {
	add: (path: string) => Promise<void>;
	settingUp: boolean;
	element: ReactNode;
} {
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const add = async (path: string) => {
		setToSetUp(undefined);
		const check = await checkBotRepo(path);
		if (check.ready) await setRepos([...botRepoInputs(bot.repos), { path }]);
		else setToSetUp([{ path, check }]);
	};
	const element = toSetUp ? (
		<BotRepoSetupQueue
			items={toSetUp}
			onReady={() => {
				const [item] = toSetUp;
				setToSetUp(undefined);
				if (item) void setRepos([...botRepoInputs(bot.repos), { path: item.path }]).catch(() => undefined);
			}}
			onPickOther={() => setToSetUp(undefined)}
		/>
	) : null;
	return { add, settingUp: Boolean(toSetUp), element };
}

/**
 * Picked folders that aren't ready to join a bot, one setup card at a time:
 * each is set up (made a Git repo and pushed to a new GitHub repo) or swapped
 * for another. A folder that's set up stays as a record above the next card.
 * `onReady` runs once every folder is set up; `onPickOther` drops one folder
 * and ends the run, so the caller can go back to its picker.
 */
export function BotRepoSetupQueue({ items, onReady, onPickOther }: {
	items: BotRepoToSetUp[];
	onReady: () => void;
	onPickOther: (path: string) => void;
}) {
	const [done, setDone] = useState<{ item: BotRepoToSetUp; result: BotRepoSetupResult }[]>([]);
	const current = items[done.length];
	const finished = items.length > 0 && done.length >= items.length;
	const reported = useRef(false);
	useEffect(() => {
		if (finished && !reported.current) {
			reported.current = true;
			onReady();
		}
	}, [finished, onReady]);

	return (
		<div className="flex flex-col gap-4" data-bot-repo-setup="">
			{done.length ? (
				<ol className="flex flex-col gap-4">
					{done.map(({ item, result }) => (
						<li key={item.path} data-bot-repo-setup-done={item.path}>
							<RepoSetupStepsCard name={item.check.name} state="done" rows={doneRows(item, result)} url={result.url} />
						</li>
					))}
				</ol>
			) : null}
			{current ? (
				<RepoSetupCard
					key={current.path}
					item={current}
					onDone={(result) => setDone((list) => [...list, { item: current, result }])}
					onPickOther={() => onPickOther(current.path)}
				/>
			) : null}
		</div>
	);
}

type StepId = BotRepoSetupProgress["step"];
type StepState = "pending" | "running" | "done" | "failed";
type StepRow = { id: StepId; state: StepState; label: StepLabel };
/** A step's wording: what it will do (`todo`) and what it did (`done`). */
type StepLabel = { key: StepLabelKey; todoKey?: StepLabelKey; values: Record<string, string | number> };
type StepLabelKey =
	| "bots.repoSetup.step.gitInit"
	| "bots.repoSetup.step.gitignore"
	| "bots.repoSetup.step.gitignoreTodo"
	| "bots.repoSetup.step.firstCommit"
	| "bots.repoSetup.step.firstCommitEmpty"
	| "bots.repoSetup.step.createdPrivate"
	| "bots.repoSetup.step.createdPublic"
	| "bots.repoSetup.step.createPrivateTodo"
	| "bots.repoSetup.step.createPublicTodo"
	| "bots.repoSetup.step.pushed"
	| "bots.repoSetup.step.pushTodo";

/** How a step reads, from what's known of it: the plan before it runs, the result once it has. */
function stepLabel(id: StepId, known: { path: string; repository: string; files: number; isPrivate: boolean; branch?: string }): StepLabel {
	switch (id) {
		case "git_init":
			return { key: "bots.repoSetup.step.gitInit", values: { path: known.path } };
		case "gitignore":
			return { key: "bots.repoSetup.step.gitignore", todoKey: "bots.repoSetup.step.gitignoreTodo", values: {} };
		case "first_commit":
			return known.files === 0
				? { key: "bots.repoSetup.step.firstCommitEmpty", values: {} }
				: { key: "bots.repoSetup.step.firstCommit", values: { count: known.files } };
		case "github_created":
			return known.isPrivate
				? { key: "bots.repoSetup.step.createdPrivate", todoKey: "bots.repoSetup.step.createPrivateTodo", values: { repository: known.repository } }
				: { key: "bots.repoSetup.step.createdPublic", todoKey: "bots.repoSetup.step.createPublicTodo", values: { repository: known.repository } };
		case "pushed":
			return { key: "bots.repoSetup.step.pushed", todoKey: "bots.repoSetup.step.pushTodo", values: { branch: known.branch || "main" } };
	}
}

/** The steps a finished setup ran, as it reported them. */
function doneRows(item: BotRepoToSetUp, result: BotRepoSetupResult): StepRow[] {
	const detail = (id: StepId) => result.steps.find((step) => step.id === id)?.detail ?? "";
	const known = {
		path: detail("git_init") || item.path,
		repository: result.repository ?? item.check.name,
		files: Number(detail("first_commit")) || 0,
		isPrivate: detail("github_created") !== "public",
		branch: detail("pushed"),
	};
	return result.steps.map((step) => ({ id: step.id, state: "done", label: stepLabel(step.id, known) }));
}

const STEP_IDS: readonly StepId[] = ["git_init", "gitignore", "first_commit", "github_created", "pushed"];
const isStepId = (id: string): id is StepId => (STEP_IDS as readonly string[]).includes(id);

/** The steps a setup is about to run or is running, from its plan and the progress so far. */
function runRows(path: string, plan: BotRepoPlan, progress: Partial<Record<StepId, StepState>>): StepRow[] {
	const known = { path, repository: plan.repository, files: plan.includedFiles, isPrivate: plan.private };
	return plan.steps.filter(isStepId).map((id) => ({ id, state: progress[id] ?? "pending", label: stepLabel(id, known) }));
}

function StepIcon({ state }: { state: StepState }) {
	const className = "size-3.5 shrink-0";
	if (state === "done") return <Check aria-hidden="true" className={cn(className, "text-success")} />;
	if (state === "running") return <LoaderCircle aria-hidden="true" className={cn(className, "animate-spin text-muted-foreground motion-reduce:animate-none")} />;
	if (state === "failed") return <X aria-hidden="true" className={cn(className, "text-error")} />;
	return <Circle aria-hidden="true" className={cn(className, "text-muted-foreground/60")} />;
}

/**
 * A setup's steps as a checklist card: while it runs, each step ticks off as
 * the daemon reports it; once done, "<name> is on GitHub" with every step
 * and a link to the repository.
 */
function RepoSetupStepsCard({ name, state, rows, url, error, footer }: {
	name: string;
	state: "running" | "done" | "failed";
	rows: StepRow[];
	url?: string;
	error?: string;
	footer?: ReactNode;
}) {
	const { t } = useTranslation();
	const title = state === "done"
		? t("bots.repoSetup.done", { name })
		: state === "failed"
			? t("bots.repoSetup.failedTitle", { name })
			: t("bots.repoSetup.settingUp", { name });
	return (
		<div
			role="group"
			aria-label={title}
			aria-busy={state === "running" || undefined}
			className="flex flex-col overflow-hidden rounded-xl border border-border bg-card"
			data-bot-repo-setup-steps={state}
		>
			<div className="flex items-center justify-between gap-3 px-4 py-3">
				<p className="min-w-0 truncate text-sm font-medium text-foreground">{title}</p>
				{state === "done" ? <span className="shrink-0 text-xs text-success">{t("bots.repoSetup.doneBadge")}</span> : null}
			</div>
			<ol className="flex flex-col gap-2 border-t border-border px-4 py-3" aria-label={t("bots.repoSetup.steps")}>
				{rows.map((row) => (
					<li key={row.id} className={cn("flex min-w-0 items-center gap-2.5 text-sm", row.state === "pending" ? "text-muted-foreground" : "text-foreground")} data-step={row.id} data-state={row.state}>
						<StepIcon state={row.state} />
						<span className="min-w-0 truncate">{t(row.state === "done" ? row.label.key : (row.label.todoKey ?? row.label.key), row.label.values)}</span>
					</li>
				))}
			</ol>
			{error ? <p role="alert" className="border-t border-border px-4 py-3 text-sm text-error">{error}</p> : null}
			{state === "done" ? (
				<div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
					<span className="min-w-0 truncate">{t("bots.repoSetup.readyNote", { name })}</span>
					{url ? (
						<Button variant="link" size="sm" className="shrink-0 text-xs" onClick={() => void aoBridge.app.openExternal(url)}>
							{t("bots.repoSetup.openOnGitHub")}
						</Button>
					) : null}
				</div>
			) : null}
			{footer ? <div className="flex justify-end gap-2 border-t border-border px-4 py-2.5">{footer}</div> : null}
		</div>
	);
}

/** One folder's setup: how to set it up (S1), then a review of what will be pushed (S2). */
function RepoSetupCard({ item, onDone, onPickOther }: {
	item: BotRepoToSetUp;
	onDone: (result: BotRepoSetupResult) => void;
	onPickOther: () => void;
}) {
	const { t } = useTranslation();
	const [reviewing, setReviewing] = useState(false);
	const { check } = item;
	const gaps = check.gaps ?? [];
	const notGit = gaps.some((gap) => gap.id === "not_git");
	const options = gaps.flatMap((gap) => gap.options).filter((option, index, all) => all.findIndex((other) => other.id === option.id) === index);

	if (reviewing) return <RepoReviewCard item={item} onBack={() => setReviewing(false)} onDone={onDone} />;

	const choices = options.map((option): Choice => option.id === "create_github"
		? {
			id: option.id,
			label: t("bots.repoSetup.createGitHub"),
			hint: notGit ? t("bots.repoSetup.createGitHubHint") : t("bots.repoSetup.pushHint"),
			badge: option.recommended ? t("bots.repoSetup.recommended") : undefined,
			onChoose: () => setReviewing(true),
		}
		: {
			id: option.id,
			label: t("bots.repoSetup.pickOther"),
			hint: t("bots.repoSetup.pickOtherHint", { name: check.name }),
			onChoose: onPickOther,
		});
	return (
		<QuestionCard
			question={notGit ? t("bots.repoSetup.notGitQuestion", { name: check.name }) : t("bots.repoSetup.noRemoteQuestion", { name: check.name })}
			choices={choices}
			busy={false}
		/>
	);
}

function RepoReviewCard({ item, onBack, onDone }: {
	item: BotRepoToSetUp;
	onBack: () => void;
	onDone: (result: BotRepoSetupResult) => void;
}) {
	const { t } = useTranslation();
	const { check } = item;
	const fields = (check.gaps ?? []).flatMap((gap) => gap.options).find((option) => option.id === "create_github")?.inputs ?? [];
	const owners = check.owners ?? [];
	const [owner, setOwner] = useState(owners[0] ?? "");
	const [name, setName] = useState(fields.find((field) => field.id === "name")?.default || check.name);
	const [visibility, setVisibility] = useState<Visibility>(fields.find((field) => field.id === "visibility")?.default === "public" ? "public" : "private");
	const [gitignore, setGitignore] = useState(true);
	const [suggested, setSuggested] = useState<string>();
	const [error, setError] = useState<string>();
	// Set while Create and push runs, and after it fails: each step's state as the daemon reports it.
	const [run, setRun] = useState<{ plan: BotRepoPlan; progress: Partial<Record<StepId, StepState>>; failed?: string }>();
	const queryClient = useQueryClient();
	// The user's yes to pushing the secret-looking files the plan lists; it
	// covers only the list it was given for.
	const [secretsYes, setSecretsYes] = useState<string>();
	const preview = { path: item.path, option: "create_github", owner: owner.trim(), name: name.trim(), private: visibility === "private", gitignore };
	const plan = useBotRepoPlan(preview, Boolean(preview.owner && preview.name));
	const secrets = plan.data?.secrets ?? [];
	const secretsKey = secrets.join("\n");
	const secretsConfirmed = secrets.length === 0 || secretsYes === secretsKey;
	const input = { ...preview, pushSecrets: secrets.length > 0 && secretsConfirmed };
	const cardRef = useRef<HTMLDivElement>(null);
	useEffect(() => cardRef.current?.focus({ preventScroll: true }), []);
	useEffect(() => {
		if (plan.data?.gitignore) setSuggested(plan.data.gitignore);
	}, [plan.data?.gitignore]);

	const submit = async () => {
		const planned = plan.data;
		if (!planned) return;
		setError(undefined);
		setRun({ plan: planned, progress: {} });
		const onProgress = (event: BotRepoSetupProgress) =>
			setRun((current) => current && { ...current, progress: { ...current.progress, [event.step]: event.state } });
		try {
			const result = await applyBotRepoSetup(input, onProgress);
			if (!result.check.ready) throw new AoError("BOT_REPO_SETUP_NOT_READY", t("bots.repoSetup.applyFailed"));
			onDone(result);
		} catch (err) {
			const message = apiErrorMessage(err, t("bots.repoSetup.applyFailed"));
			setRun((current) => current && {
				...current,
				failed: message,
				progress: Object.fromEntries(Object.entries(current.progress).map(([id, state]) => [id, state === "running" ? "failed" : state])),
			});
			// Some steps may have run: the next preview starts from where the folder is now.
			void queryClient.invalidateQueries({ queryKey: ["bots", "repo-plan"] });
		}
	};
	const busy = Boolean(run);
	const shown = plan.data;

	if (run) {
		const rows = runRows(item.path, run.plan, run.progress);
		return run.failed ? (
			<RepoSetupStepsCard
				name={check.name}
				state="failed"
				rows={rows}
				error={run.failed}
				footer={
					<>
						<Button variant="quiet" size="sm" onClick={() => setRun(undefined)}>{t("bots.repoSetup.back")}</Button>
						<Button variant="primary" size="sm" onClick={() => void submit()}>{t("bots.repoSetup.retry")}</Button>
					</>
				}
			/>
		) : (
			<RepoSetupStepsCard name={check.name} state="running" rows={rows} />
		);
	}
	const leftOut = shown?.leftOut ?? [];
	const ignoreLines = suggested?.split("\n").filter(Boolean) ?? [];

	return (
		<div
			ref={cardRef}
			tabIndex={-1}
			role="group"
			aria-label={t("bots.repoSetup.reviewQuestion", { name: check.name })}
			className={SETUP_CARD_CLASS}
			data-setup-question=""
			onKeyDown={(event) => {
				if (event.key === "Escape" && !busy) {
					event.preventDefault();
					onBack();
				}
			}}
		>
			<p className="px-1 text-sm font-medium text-foreground">{t("bots.repoSetup.reviewQuestion", { name: check.name })}</p>
			<div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-1">
				<Label htmlFor="bot-repo-setup-owner" className="text-sm text-muted-foreground">{t("bots.repoSetup.owner")}</Label>
				{owners.length ? (
					<Select value={owner} onValueChange={setOwner} disabled={busy}>
						<SelectTrigger id="bot-repo-setup-owner" className="w-fit min-w-40">
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
							{owners.map((account) => <SelectItem key={account} value={account}>{account}</SelectItem>)}
						</SelectContent>
					</Select>
				) : (
					<div className="flex min-w-0 flex-col gap-1">
						<Input
							id="bot-repo-setup-owner"
							value={owner}
							disabled={busy}
							placeholder={t("bots.repoSetup.ownerPlaceholder")}
							onChange={(event) => setOwner(event.target.value)}
							className="h-8"
						/>
						<span className="text-xs text-muted-foreground">{t("bots.repoSetup.signedOut")}</span>
					</div>
				)}
				<Label htmlFor="bot-repo-setup-name" className="text-sm text-muted-foreground">{t("bots.repoSetup.name")}</Label>
				<Input
					id="bot-repo-setup-name"
					value={name}
					disabled={busy}
					maxLength={100}
					onChange={(event) => setName(event.target.value)}
					className="h-8"
				/>
				<Label htmlFor="bot-repo-setup-visibility" className="text-sm text-muted-foreground">{t("bots.repoSetup.visibility")}</Label>
				<Select value={visibility} onValueChange={(value) => setVisibility(value === "public" ? "public" : "private")} disabled={busy}>
					<SelectTrigger id="bot-repo-setup-visibility" className="w-fit min-w-40">
						<SelectValue />
					</SelectTrigger>
					<SelectContent position="popper" side="bottom" align="start" sideOffset={4}>
						<SelectItem value="private">{t("bots.repoSetup.private")}</SelectItem>
						<SelectItem value="public">{t("bots.repoSetup.public")}</SelectItem>
					</SelectContent>
				</Select>
			</div>

			<div className="flex flex-col gap-1.5 px-1 pt-2" data-bot-repo-plan="">
				{plan.isError ? (
					<p className="text-sm text-muted-foreground">{apiErrorMessage(plan.error, t("bots.repoSetup.planFailed"))}</p>
				) : shown ? (
					<>
						<p className="text-sm text-foreground">
							{!shown.newCommit
								? t("bots.repoSetup.pushAsIs")
								: shown.includedFiles === 0
									? t("bots.repoSetup.emptyCommit")
									: t("bots.repoSetup.included", { count: shown.includedFiles })}
						</p>
						{leftOut.length ? (
							<div className="flex flex-col gap-1">
								<span className="text-xs font-medium text-muted-foreground">{t("bots.repoSetup.leftOut")}</span>
								<ul className="flex flex-wrap gap-1.5">
									{leftOut.slice(0, LEFT_OUT_SHOWN).map((group) => (
										<li key={group.name} className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground" title={group.secret ? t("bots.repoSetup.secret") : undefined}>
											{group.dir ? `${group.name}/` : group.name}
											{group.secret ? <span className="ml-1.5 font-sans text-muted-foreground">{t("bots.repoSetup.secret")}</span> : null}
										</li>
									))}
									{leftOut.length > LEFT_OUT_SHOWN ? (
										<li className="px-1 py-0.5 text-xs text-muted-foreground">{t("bots.repoSetup.more", { count: leftOut.length - LEFT_OUT_SHOWN })}</li>
									) : null}
								</ul>
							</div>
						) : null}
					</>
				) : (
					<p className="text-sm text-muted-foreground">{t("bots.repoSetup.planning")}</p>
				)}
				{shown && secrets.length ? (
					<div role="alert" className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2" data-bot-repo-secrets="">
						<p className="text-sm font-medium text-foreground">{t("bots.repoSetup.secretsTitle", { count: secrets.length })}</p>
						<ul className="flex flex-col gap-0.5">
							{secrets.slice(0, SECRETS_SHOWN).map((file) => (
								<li key={file} className="truncate font-mono text-xs text-foreground" title={file}>{file}</li>
							))}
							{secrets.length > SECRETS_SHOWN ? (
								<li className="text-xs text-muted-foreground">{t("bots.repoSetup.more", { count: secrets.length - SECRETS_SHOWN })}</li>
							) : null}
						</ul>
						<p className="text-xs text-muted-foreground">
							{visibility === "public" ? t("bots.repoSetup.secretsPublic") : t("bots.repoSetup.secretsPrivate")}
							{" "}
							{shown.newCommit && !gitignore && ignoreLines.length ? t("bots.repoSetup.secretsUseGitignore") : t("bots.repoSetup.secretsMove")}
						</p>
						<div className="flex items-center gap-2">
							<Checkbox
								id="bot-repo-setup-secrets"
								checked={secretsConfirmed}
								disabled={busy || plan.isFetching}
								onCheckedChange={(value) => setSecretsYes(value === true ? secretsKey : undefined)}
							/>
							<Label htmlFor="bot-repo-setup-secrets" className="text-sm text-foreground">{t("bots.repoSetup.secretsConfirm")}</Label>
						</div>
					</div>
				) : null}
				{shown?.newCommit && ignoreLines.length ? (
					<div className="flex flex-col gap-1 pt-1">
						<div className="flex items-center gap-2">
							<Checkbox id="bot-repo-setup-gitignore" checked={gitignore} disabled={busy} onCheckedChange={(value) => setGitignore(value === true)} />
							<Label htmlFor="bot-repo-setup-gitignore" className="text-sm text-foreground">{t("bots.repoSetup.gitignore")}</Label>
						</div>
						<p className="pl-6 font-mono text-xs text-muted-foreground">{ignoreLines.join("  ")}</p>
					</div>
				) : null}
			</div>

			{error ? <p role="alert" className="px-1 text-sm text-error">{error}</p> : null}
			<div className="flex justify-end gap-2 px-1">
				<Button variant="quiet" size="sm" disabled={busy} onClick={onBack}>{t("bots.repoSetup.back")}</Button>
				<Button
					variant="primary"
					size="sm"
					disabled={!shown || plan.isError || plan.isFetching || !secretsConfirmed || !input.owner || !input.name}
					onClick={() => void submit()}
				>
					{t("bots.repoSetup.apply")}
				</Button>
			</div>
		</div>
	);
}
