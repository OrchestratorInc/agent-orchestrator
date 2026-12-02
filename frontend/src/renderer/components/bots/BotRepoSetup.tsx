import { Check } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, type BotRepoCheck, type BotRepoSetupResult, botRepoInputs, checkBotRepo, useApplyBotRepoSetup, useBotRepoPlan } from "../../hooks/useBots";
import { apiErrorMessage } from "../../lib/api-client";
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
					{done.map(({ item, result }) => <RepoSetupRecord key={item.path} item={item} result={result} />)}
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

function useStepLabel() {
	const { t } = useTranslation();
	return (step: BotRepoSetupResult["steps"][number], repository: string) => {
		switch (step.id) {
			case "git_init":
				return t("bots.repoSetup.step.gitInit");
			case "gitignore":
				return t("bots.repoSetup.step.gitignore");
			case "first_commit":
				return t("bots.repoSetup.step.firstCommit", { count: Number(step.detail) || 0 });
			case "github_created":
				return step.detail === "public"
					? t("bots.repoSetup.step.createdPublic", { repository })
					: t("bots.repoSetup.step.createdPrivate", { repository });
			case "pushed":
				return t("bots.repoSetup.step.pushed", { branch: step.detail || "main" });
		}
	};
}

/** A folder that's been set up, drawn like an answered setup question. */
function RepoSetupRecord({ item, result }: { item: BotRepoToSetUp; result: BotRepoSetupResult }) {
	const { t } = useTranslation();
	const stepLabel = useStepLabel();
	const repository = result.repository ?? item.check.name;
	return (
		<li className="flex flex-col items-stretch gap-1.5" data-bot-repo-setup-done={item.path}>
			<p className="text-sm text-muted-foreground">{t("bots.repoSetup.done", { name: item.check.name })}</p>
			<span className="flex w-fit min-w-0 max-w-[80%] items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-sm text-foreground">
				<Check aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
				<span className="min-w-0 truncate font-mono">{repository}</span>
			</span>
			{result.steps.length ? (
				<p className="text-xs text-muted-foreground">{result.steps.map((step) => stepLabel(step, repository)).join(" · ")}</p>
			) : null}
		</li>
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
	const apply = useApplyBotRepoSetup();
	const input = { path: item.path, option: "create_github", owner: owner.trim(), name: name.trim(), private: visibility === "private", gitignore };
	const plan = useBotRepoPlan(input, Boolean(input.owner && input.name));
	const cardRef = useRef<HTMLDivElement>(null);
	useEffect(() => cardRef.current?.focus({ preventScroll: true }), []);
	useEffect(() => {
		if (plan.data?.gitignore) setSuggested(plan.data.gitignore);
	}, [plan.data?.gitignore]);

	const submit = () => {
		setError(undefined);
		apply.mutate(input, {
			onSuccess: (result) => (result.check.ready ? onDone(result) : setError(t("bots.repoSetup.applyFailed"))),
			onError: (err) => setError(apiErrorMessage(err, t("bots.repoSetup.applyFailed"))),
		});
	};
	const busy = apply.isPending;
	const shown = plan.data;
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
				<Button variant="primary" size="sm" disabled={busy || !input.owner || !input.name} onClick={submit}>
					{busy ? t("bots.repoSetup.applying") : t("bots.repoSetup.apply")}
				</Button>
			</div>
		</div>
	);
}
