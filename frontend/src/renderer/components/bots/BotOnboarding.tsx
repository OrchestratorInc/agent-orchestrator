import { X } from "@/components/app-icons";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenBot } from "../../hooks/useBotCreation";
import { useBots, useCreateBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { botAgentSettings, useDefaultBotAgent } from "../../hooks/useDefaultBotAgent";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotColor, nextBotColor } from "../../lib/bot-palette";
import { nextBotName } from "../../lib/bots";
import { closeBotOnboarding, useBotOnboardingStore } from "../../stores/bot-onboarding-store";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { BotColorPicker } from "./BotColorPicker";
import { BotMascot } from "./BotMascot";
import { BotRepoAdder } from "./BotRepoAdder";

type Step = "identity" | "repos" | "focus";
const STEPS: Step[] = ["identity", "repos", "focus"];

function basename(path: string) {
	return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/**
 * The guided way to make a bot, full window with no sidebar: its colour and
 * name, then the repos it works in (the same folder and clone pickers as
 * projects), then its focus, which can be skipped. It ends in the bot's chat
 * with the right panel open. Mounted once in the shell; opened by
 * openBotOnboarding(). Never shown while the Bots Experience is off.
 */
export function BotOnboarding() {
	const open = useBotOnboardingStore((state) => state.open);
	const enabled = useBotsExperience();
	if (!open || !enabled) return null;
	return <BotOnboardingFlow />;
}

function BotOnboardingFlow() {
	const { t } = useTranslation();
	const { data: bots = [] } = useBots();
	const { agent, loading: agentLoading } = useDefaultBotAgent();
	const create = useCreateBot();
	const openBot = useOpenBot();
	const [step, setStep] = useState<Step>("identity");
	const [name, setName] = useState(() => nextBotName(bots));
	const [color, setColor] = useState<BotColor>(() => nextBotColor(bots.map((bot) => bot.color)));
	const [repos, setRepos] = useState<string[]>([]);
	const [objective, setObjective] = useState("");
	const [error, setError] = useState<string>();

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented) closeBotOnboarding();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	const index = STEPS.indexOf(step);
	const finish = async (withObjective: boolean) => {
		setError(undefined);
		if (!agent) {
			setError(t("bots.noAgent"));
			return;
		}
		try {
			const bot = await create.mutateAsync({
				name: name.trim(),
				color,
				objective: withObjective ? objective.trim() : "",
				repos: repos.map((path) => ({ path })),
				settings: botAgentSettings(agent),
			});
			closeBotOnboarding();
			await openBot(bot.id, true);
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.createFailed")));
		}
	};

	const canContinue = step === "identity" ? name.trim() !== "" : step === "repos" ? repos.length > 0 : true;
	const busy = create.isPending;

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="bot-onboarding-title"
			className="fixed inset-0 z-[calc(var(--z-overlay)-1)] flex flex-col bg-background text-foreground"
		>
			<div className="flex justify-end p-3">
				<CloseButton aria-label={t("bots.onboarding.close")} onClick={closeBotOnboarding} />
			</div>
			<div className="flex flex-1 items-start justify-center overflow-y-auto px-6 pb-10">
				<div className="flex w-full max-w-[480px] flex-col gap-6 pt-[8vh]">
					<div className="flex flex-col items-center gap-3 text-center">
						<BotMascot color={color} size="xl" />
						<p className="text-xs text-muted-foreground">{t("bots.onboarding.step", { current: index + 1, total: STEPS.length })}</p>
						<h1 id="bot-onboarding-title" className="text-heading-sm font-semibold">
							{step === "identity" ? t("bots.onboarding.identityTitle") : step === "repos" ? t("bots.onboarding.reposTitle", { name: name.trim() }) : t("bots.onboarding.focusTitle")}
						</h1>
					</div>

					{step === "identity" ? (
						<div className="flex flex-col gap-4">
							<div className="flex flex-col gap-1.5">
								<label htmlFor="bot-onboarding-name" className="text-sm font-medium">{t("bots.name")}</label>
								<Input
									id="bot-onboarding-name"
									value={name}
									maxLength={64}
									autoFocus
									onChange={(event) => setName(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter" && canContinue) setStep("repos");
									}}
								/>
							</div>
							<div className="flex flex-col gap-1.5">
								<span className="text-sm font-medium">{t("bots.color")}</span>
								<BotColorPicker value={color} onChange={setColor} />
							</div>
						</div>
					) : null}

					{step === "repos" ? (
						<div className="flex flex-col gap-3">
							{repos.length ? (
								<ul className="flex flex-col">
									{repos.map((path) => (
										<li key={path} className="flex min-h-8 min-w-0 items-center gap-2">
											<span className="min-w-0 flex-1 truncate font-mono text-sm" title={path}>{basename(path)}</span>
											<Button
												variant="destructive-ghost"
												size="icon-xs"
												aria-label={t("bots.repos.remove", { name: basename(path) })}
												title={t("bots.repos.remove", { name: basename(path) })}
												onClick={() => setRepos((current) => current.filter((item) => item !== path))}
											>
												<X aria-hidden="true" />
											</Button>
										</li>
									))}
								</ul>
							) : (
								<p className="text-sm text-muted-foreground">{t("bots.onboarding.reposHint")}</p>
							)}
							<BotRepoAdder
								existingPaths={repos}
								onAdd={(path) => setRepos((current) => (current.includes(path) ? current : [...current, path]))}
							/>
						</div>
					) : null}

					{step === "focus" ? (
						<div className="flex flex-col gap-1.5">
							<label htmlFor="bot-onboarding-objective" className="text-sm font-medium">{t("bots.objective")}</label>
							<Textarea
								id="bot-onboarding-objective"
								value={objective}
								maxLength={4096}
								autoFocus
								placeholder={t("bots.objectivePlaceholder")}
								onChange={(event) => setObjective(event.target.value)}
							/>
						</div>
					) : null}

					{error ? <p role="alert" className="text-sm text-error">{error}</p> : null}

					<div className="flex items-center justify-between gap-2">
						{index > 0 ? (
							<Button variant="ghost" disabled={busy} onClick={() => setStep(STEPS[index - 1])}>{t("bots.onboarding.back")}</Button>
						) : <span />}
						<div className="flex gap-2">
							{step === "focus" ? (
								<>
									<Button variant="ghost" disabled={busy || agentLoading} onClick={() => void finish(false)}>{t("bots.onboarding.skip")}</Button>
									<Button variant="primary" disabled={busy || agentLoading} onClick={() => void finish(true)}>{t("bots.onboarding.create")}</Button>
								</>
							) : (
								<Button variant="primary" disabled={!canContinue} onClick={() => setStep(STEPS[index + 1])}>{t("bots.onboarding.continue")}</Button>
							)}
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
