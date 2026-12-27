import { Check, Circle, EyeOff, FileText, LoaderCircle, TriangleAlert, X } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import {
	applyRepoSetup as applyBotRepoSetup,
	checkRepo as checkBotRepo,
	type RepoCheck as BotRepoCheck,
	type RepoPlan as BotRepoPlan,
	type RepoSetupProgress as BotRepoSetupProgress,
	type RepoSetupResult as BotRepoSetupResult,
	useRepoPlan as useBotRepoPlan,
} from "../../hooks/useRepoSetup";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { apiErrorMessage } from "../../lib/api-client";
import { checkRepos, nestedReposOf, repoFailuresText, throwRepoFailures } from "../../lib/repo-add";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { BotMascot } from "./BotMascot";
import { NestedReposOffer } from "./NestedReposOffer";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { type Choice, QuestionCard, SETUP_CARD_CLASS } from "./SetupQuestionCard";
import { type BotView, useOptionalBotOps } from "./bot-ops";

/** A picked folder that isn't ready to join a bot, and what the check found. */
export type BotRepoToSetUp = { path: string; check: BotRepoCheck; hostId?: string };
/** A folder the setup put on GitHub: where it went, for the answer that names it. `private` only when the daemon reported creating it. */
export type BotRepoSetUp = { path: string; name: string; repository: string; url?: string; private?: boolean };

/** Groups left out of the first commit that are listed by name; the rest are counted. */
const LEFT_OUT_SHOWN = 6;
/** Secret-looking files listed by name before the rest are counted. */
const SECRETS_SHOWN = 8;

type Visibility = "private" | "public";

/**
 * Adding folders to a bot that already exists (side panel, composer tray):
 * ready ones are saved at once; each one that isn't gets a setup card
 * (`element`) and is saved once it's set up. One that can't join is reported
 * and leaves the others in. `saveRepos` saves the bot's whole repo list, by
 * folder. An aborted `signal` stops the add up to the save.
 */
export function useBotRepoAdd(bot: BotView, saveRepos: (paths: string[]) => Promise<unknown>): {
	add: (path: string, signal?: AbortSignal) => Promise<void>;
	addFolders: (paths: string[]) => Promise<void>;
	settingUp: boolean;
	element: ReactNode;
} {
	const { t } = useTranslation();
	const hostId = useOptionalBotOps()?.host?.id;
	const [toSetUp, setToSetUp] = useState<BotRepoToSetUp[]>();
	const [setUpError, setSetUpError] = useState<unknown>();
	// Folders refused for holding several repos, offered as the repos inside them.
	const [nested, setNested] = useState<{ folder: string; repos: string[] }[]>([]);
	// While an accepted offer's repos are checked, the next offer waits.
	const [addingNested, setAddingNested] = useState(false);
	// While picked folders are saved, an offer that came with them waits too.
	const [savingPicked, setSavingPicked] = useState(false);
	// The repos as they are when the save runs: saving a list read before the folder dialog would drop ones added since.
	const repos = useRef(bot.repos);
	repos.current = bot.repos;
	const save = (paths: string[]) => saveRepos([...repos.current.map((repo) => repo.path), ...paths]);
	const add = async (path: string, signal?: AbortSignal) => {
		setToSetUp(undefined);
		setSetUpError(undefined);
		setNested([]);
		const check = await checkBotRepo(path, hostId).catch((error: unknown) => {
			const inside = nestedReposOf(error);
			if (!inside) throw error;
			if (!signal?.aborted) setNested([{ folder: path, repos: inside }]);
		});
		if (!check || signal?.aborted) return;
		if (check.ready) await save([path]);
		else setToSetUp([{ path, check }]);
	};
	const addFolders = (paths: string[]) => addFoldersKeepingOffers(paths, []);
	const addFoldersKeepingOffers = async (paths: string[], otherOffers: typeof nested) => {
		setToSetUp(undefined);
		setSetUpError(undefined);
		setNested(otherOffers);
		const picked = [...new Set(paths)];
		const fresh = picked.filter((path) => !repos.current.some((repo) => repo.path === path));
		const { checks, failures: checkFailures } = await checkRepos(fresh, hostId);
		const offers = checkFailures.flatMap(({ repo, error }) => {
			const inside = nestedReposOf(error);
			return inside ? [{ folder: repo, repos: inside }] : [];
		});
		setNested([...otherOffers, ...offers]);
		const failures = checkFailures.filter(({ repo }) => !offers.some((offer) => offer.folder === repo));
		const ready = checks.filter((item) => item.check.ready);
		const pending = checks.filter((item) => !item.check.ready);
		setSavingPicked(ready.length > 0);
		const saved = ready.length ? await save(ready.map((item) => item.path)).then(() => undefined, (error: unknown) => ({ error })).finally(() => setSavingPicked(false)) : undefined;
		if (pending.length) setToSetUp(pending);
		// The only folder saved comes back with a bare error: among several picked, it says which one.
		if (saved && ready.length === 1) failures.unshift({ repo: ready[0]!.path, error: saved.error });
		if (!saved || ready.length === 1) {
			throwRepoFailures(failures, picked.length - offers.length, t("bots.repos.addFailed"));
			return;
		}
		const refused = failures.length ? repoFailuresText(failures, t("bots.repos.addFailed")) : "";
		if (refused) throw new AoError("PROJECT_REPOS_NOT_ADDED", `${apiErrorMessage(saved.error, t("bots.repos.addFailed"))}\n${refused}`);
		throw saved.error;
	};
	const element = toSetUp ? (
		<BotRepoSetupQueue
			key={toSetUp.map((item) => item.path).join("\n")}
			items={toSetUp}
			onReady={() => {
				setToSetUp(undefined);
				void save(toSetUp.map((item) => item.path)).catch(setSetUpError);
			}}
			onPickOther={(path, setUp) => {
				const done = setUp.map((repo) => repo.path);
				const rest = toSetUp.filter((item) => item.path !== path && !done.includes(item.path));
				setToSetUp(rest.length ? rest : undefined);
				if (done.length) void save(done).catch(setSetUpError);
			}}
		/>
	) : setUpError || nested[0] ? (
		<div className="flex flex-col gap-2">
			{setUpError ? <p role="alert" className="whitespace-pre-line text-sm text-error">{apiErrorMessage(setUpError, t("bots.repos.addFailed"))}</p> : null}
			{nested[0] ? (
				<NestedReposOffer
					key={nested[0].folder}
					folder={nested[0].folder}
					repos={nested[0].repos}
					disabled={addingNested || savingPicked}
					onAdd={(inside) => {
						setAddingNested(true);
						void addFoldersKeepingOffers(inside, nested.slice(1)).catch(setSetUpError).finally(() => setAddingNested(false));
					}}
					onDismiss={() => {
						setSetUpError(undefined);
						setNested((current) => current.slice(1));
					}}
				/>
			) : null}
		</div>
	) : null;
	return { add, addFolders, settingUp: Boolean(toSetUp) || addingNested || savingPicked, element };
}

/**
 * Picked folders that aren't ready to join a bot, one setup card at a time and
 * nothing else beside it: each is set up (made a Git repo and pushed to a new
 * GitHub repo) or swapped for another, then its card gives way to the next.
 * `onReady` runs once every folder is set up, with where each went;
 * `onPickOther` drops one folder and ends the run, with the folders already
 * set up, so the caller can go back to its picker without losing where they
 * went. `look` is the bot's look: its face marks the running step.
 */
export function BotRepoSetupQueue({ items, look, onReady, onPickOther }: {
	items: BotRepoToSetUp[];
	look?: string;
	onReady: (setUp: BotRepoSetUp[]) => void;
	onPickOther: (path: string, setUp: BotRepoSetUp[]) => void;
}) {
	const [done, setDone] = useState<BotRepoSetUp[]>([]);
	const current = items[done.length];
	const finished = items.length > 0 && done.length >= items.length;
	const reported = useRef(false);
	useEffect(() => {
		if (finished && !reported.current) {
			reported.current = true;
			onReady(done);
		}
	}, [finished, onReady, done]);

	return current ? (
		<div data-bot-repo-setup="">
			<RepoSetupCard
				key={current.path}
				item={current}
				look={look}
				position={items.length > 1 ? { current: done.length + 1, total: items.length } : undefined}
				onDone={(result) => {
					// No github_created step (the folder already had a remote): its visibility isn't known.
					const created = result.steps.find((step) => step.id === "github_created");
					setDone((list) => [...list, {
						path: current.path,
						name: current.check.name,
						repository: result.repository ?? current.check.name,
						url: result.url,
						...(created ? { private: created.detail !== "public" } : {}),
					}]);
				}}
				onPickOther={() => onPickOther(current.path, done)}
			/>
		</div>
	) : null;
}

type Position = { current: number; total: number };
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

const STEP_IDS: readonly StepId[] = ["git_init", "gitignore", "first_commit", "github_created", "pushed"];
const isStepId = (id: string): id is StepId => (STEP_IDS as readonly string[]).includes(id);

/** The steps a setup is about to run or is running, from its plan and the progress so far. */
function runRows(path: string, plan: BotRepoPlan, progress: Partial<Record<StepId, StepState>>): StepRow[] {
	const known = { path, repository: plan.repository, files: plan.includedFiles, isPrivate: plan.private };
	return plan.steps.filter(isStepId).map((id) => ({ id, state: progress[id] ?? "pending", label: stepLabel(id, known) }));
}

function StepIcon({ state, look }: { state: StepState; look?: string }) {
	const className = "size-icon-sm shrink-0";
	if (state === "running" && look) return <BotMascot color={look} size="xs" />;
	if (state === "done") return <Check aria-hidden="true" className={cn(className, "text-success")} />;
	if (state === "running") return <LoaderCircle aria-hidden="true" className={cn(className, "animate-spin text-muted-foreground motion-reduce:animate-none")} />;
	if (state === "failed") return <X aria-hidden="true" className={cn(className, "text-error")} />;
	return <Circle aria-hidden="true" className={cn(className, "text-passive")} />;
}

/**
 * A setup's steps as a checklist card, in the setup questions' card: each step
 * ticks off as the daemon reports it, the bot's face on the one running. A
 * failed run names the step and the error, with Back and Try again.
 */
function RepoSetupStepsCard({ name, state, rows, detail, look, error, footer }: {
	name: string;
	state: "running" | "failed";
	rows: StepRow[];
	/** Where it is going and, with several folders, which one this is. */
	detail?: string;
	look?: string;
	error?: string;
	footer?: ReactNode;
}) {
	const { t } = useTranslation();
	const title = state === "failed" ? t("bots.repoSetup.failedTitle", { name }) : t("bots.repoSetup.settingUp", { name });
	return (
		<div
			role="group"
			aria-label={title}
			aria-busy={state === "running" || undefined}
			className="w-full max-w-[35rem] rounded-2xl bg-card px-1.5 pt-3 pb-1.5 ring-1 ring-border"
			data-bot-repo-setup-steps={state}
		>
			<p className={cn("px-3 pt-0.5 text-sm font-medium text-foreground", detail ? "pb-0.5" : "pb-2")}>{title}</p>
			{detail ? <p className="px-3 pb-2 text-xs text-muted-foreground">{detail}</p> : null}
			<ol className="flex flex-col gap-0.5 px-1.5 pb-1" aria-label={t("bots.repoSetup.steps")}>
				{rows.map((row) => (
					<li key={row.id} className={cn("flex min-h-[1.875rem] min-w-0 items-center gap-2.5 px-1.5 text-sm", row.state === "pending" ? "text-muted-foreground" : "text-foreground")} data-step={row.id} data-state={row.state}>
						<StepIcon state={row.state} look={look} />
						<span className={cn("min-w-0 truncate", row.state === "running" && "chat-working-shimmer")}>{t(row.state === "done" ? row.label.key : (row.label.todoKey ?? row.label.key), row.label.values)}</span>
					</li>
				))}
			</ol>
			{error ? <p role="alert" className="px-3 py-1 text-sm text-error">{error}</p> : null}
			{footer ? <div className="mx-1 mt-1.5 flex items-center justify-end gap-1.5 border-t border-border px-0.5 pt-2 pb-0.5">{footer}</div> : null}
		</div>
	);
}

/** One folder's setup: how to set it up (S1), then a review of what will be pushed (S2). */
function RepoSetupCard({ item, look, position, onDone, onPickOther }: {
	item: BotRepoToSetUp;
	look?: string;
	position?: Position;
	onDone: (result: BotRepoSetupResult) => void;
	onPickOther: () => void;
}) {
	const { t } = useTranslation();
	const [reviewing, setReviewing] = useState(false);
	const { check } = item;
	const gaps = check.gaps ?? [];
	const notGit = gaps.some((gap) => gap.id === "not_git");
	const options = gaps.flatMap((gap) => gap.options).filter((option, index, all) => all.findIndex((other) => other.id === option.id) === index);

	if (reviewing) return <RepoReviewCard item={item} look={look} position={position} onBack={() => setReviewing(false)} onDone={onDone} />;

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

function RepoReviewCard({ item, look, position, onBack, onDone }: {
	item: BotRepoToSetUp;
	look?: string;
	position?: Position;
	onBack: () => void;
	onDone: (result: BotRepoSetupResult) => void;
}) {
	const { t } = useTranslation();
	const { check } = item;
	// The folder is on the orchestrator's machine, so its daemon plans and runs the setup.
	// The New orchestrator pop-up has no orchestrator yet, so there the folder names its machine.
	const opsHostId = useOptionalBotOps()?.host?.id;
	const hostId = item.hostId ?? opsHostId;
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
	const plan = useBotRepoPlan(preview, Boolean(preview.owner && preview.name), hostId);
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
			const result = await applyBotRepoSetup(input, onProgress, hostId);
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
		// "acme/notes-app · Private", and "· 1 of 2" when several folders are being set up.
		const detail = [
			run.plan.repository,
			t(run.plan.private ? "bots.repoSetup.private" : "bots.repoSetup.public"),
			...(position ? [t("bots.repoSetup.position", position)] : []),
		].join(" · ");
		return run.failed ? (
			<RepoSetupStepsCard
				name={check.name}
				state="failed"
				rows={rows}
				detail={detail}
				look={look}
				error={run.failed}
				footer={
					<>
						<Button type="button" variant="quiet" size="sm" onClick={() => setRun(undefined)}>{t("bots.repoSetup.back")}</Button>
						<Button type="button" variant="primary" size="sm" onClick={() => void submit()}>{t("bots.repoSetup.retry")}</Button>
					</>
				}
			/>
		) : (
			<RepoSetupStepsCard name={check.name} state="running" rows={rows} detail={detail} look={look} />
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
			className={cn(SETUP_CARD_CLASS, "w-full max-w-[35rem]")}
			data-setup-question=""
			onKeyDown={(event) => {
				if (event.key === "Escape" && !busy) {
					event.preventDefault();
					onBack();
				}
			}}
		>
			<p className="px-1 text-sm font-medium wrap-anywhere text-foreground">{t("bots.repoSetup.reviewQuestion", { name: check.name })}</p>
			<div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-1">
				<Label htmlFor="bot-repo-setup-owner" className="text-sm text-muted-foreground">{t("bots.repoSetup.owner")}</Label>
				{owners.length ? (
					<Select value={owner} onValueChange={setOwner} disabled={busy}>
						<SelectTrigger id="bot-repo-setup-owner" className="w-full min-w-0">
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
					size={12}
					className="h-8 w-full"
				/>
				<Label htmlFor="bot-repo-setup-visibility" className="text-sm text-muted-foreground">{t("bots.repoSetup.visibility")}</Label>
				<Select value={visibility} onValueChange={(value) => setVisibility(value === "public" ? "public" : "private")} disabled={busy}>
					<SelectTrigger id="bot-repo-setup-visibility" className="w-full min-w-0">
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
						<p className="flex items-center gap-2.5 text-sm text-foreground">
							<FileText aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
							{!shown.newCommit
								? t("bots.repoSetup.pushAsIs")
								: shown.includedFiles === 0
									? t("bots.repoSetup.emptyCommit")
									: t("bots.repoSetup.included", { count: shown.includedFiles })}
						</p>
						{leftOut.length ? (
							<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
								<EyeOff aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
								<span className="text-sm text-muted-foreground">{t("bots.repoSetup.leftOut")}</span>
								<ul className="flex flex-wrap gap-1.5">
									{leftOut.slice(0, LEFT_OUT_SHOWN).map((group) => (
										<li
											key={group.name}
											className={cn(
												"flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-foreground",
												group.secret && "ring-1 ring-inset ring-status-needs-you/60",
											)}
											title={group.secret ? t("bots.repoSetup.secret") : undefined}
										>
											{group.secret ? <TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-status-needs-you" /> : null}
											{group.dir ? `${group.name}/` : group.name}
											{group.secret ? <span className="font-sans text-muted-foreground">{t("bots.repoSetup.secret")}</span> : null}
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
					<div className="flex flex-col gap-1 pt-0.5">
						<div className="flex items-center gap-2.5">
							<Switch id="bot-repo-setup-gitignore" aria-describedby="bot-repo-setup-gitignore-lines" checked={gitignore} disabled={busy} onCheckedChange={setGitignore} />
							<Label htmlFor="bot-repo-setup-gitignore" className="text-sm text-foreground">
								{t("bots.repoSetup.gitignore")} <span className="text-muted-foreground">{t("bots.repoSetup.gitignoreHint")}</span>
							</Label>
						</div>
						{/* The lines it adds, in view (not only on hover) so every reader can see them; under the label. */}
						<p id="bot-repo-setup-gitignore-lines" className="pl-10.5 font-mono text-xs text-muted-foreground">{ignoreLines.join("  ")}</p>
					</div>
				) : null}
			</div>

			{error ? <p role="alert" className="px-1 text-sm text-error">{error}</p> : null}
			<div className="flex flex-wrap justify-end gap-2 px-1">
				<Button type="button" variant="quiet" size="sm" disabled={busy} onClick={onBack}>{t("bots.repoSetup.back")}</Button>
				<Button type="button"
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
