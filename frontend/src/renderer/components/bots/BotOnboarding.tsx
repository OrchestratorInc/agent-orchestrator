import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenBot } from "../../hooks/useBotCreation";
import { useRememberPlaceBeforeBots } from "../../hooks/useBotReturnPlace";
import { useBots, useCreateBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { botAgentSettings, useDefaultBotAgent } from "../../hooks/useDefaultBotAgent";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotCharacter, DEFAULT_BOT_CHARACTER, botLookToken, nextBotColor } from "../../lib/bot-palette";
import { nextBotName } from "../../lib/bots";
import { closeBotOnboarding, useBotOnboardingStore } from "../../stores/bot-onboarding-store";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { BotCharacterPicker } from "./BotCharacterPicker";
import { BotColorPicker } from "./BotColorPicker";

/**
 * The first bot starts here: a pop-up over whatever the user was on, with the
 * character, its colour and a name. Create bot makes it and opens its page,
 * where the first message gets it going; repos and the objective come later.
 * Mounted once in the shell; opened by openBotOnboarding(). Never shown while
 * the Bots Experience is off. Being always mounted, it also remembers where the
 * user was before a bot's page, for leaving a bot that is gone.
 */
export function BotOnboarding() {
	useRememberPlaceBeforeBots();
	const open = useBotOnboardingStore((state) => state.open);
	const enabled = useBotsExperience();
	if (!enabled) return null;
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) closeBotOnboarding(); }}>
			{open ? <BotOnboardingDialog /> : null}
		</Dialog>
	);
}

function BotOnboardingDialog() {
	const { t } = useTranslation();
	const { data: bots = [] } = useBots();
	const { agent, loading: agentLoading } = useDefaultBotAgent();
	const create = useCreateBot();
	const openBot = useOpenBot();
	const [name, setName] = useState(() => nextBotName(bots));
	const [color, setColor] = useState(() => nextBotColor(bots.map((bot) => bot.color)));
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const [error, setError] = useState<string>();
	const look = botLookToken(color, character);
	const busy = create.isPending;

	const submit = async () => {
		setError(undefined);
		if (!name.trim()) return;
		if (!agent) {
			setError(t("bots.noAgent"));
			return;
		}
		try {
			const bot = await create.mutateAsync({
				name: name.trim(),
				color: look,
				objective: "",
				repos: [],
				settings: botAgentSettings(agent),
			});
			closeBotOnboarding();
			await openBot(bot.id);
		} catch (err) {
			setError(apiErrorMessage(err, t("bots.createFailed")));
		}
	};

	return (
		<DialogContent className="max-w-[29rem] gap-5 px-5 pt-4 pb-5">
			<DialogHeader>
				<DialogTitle className="text-md">{t("bots.onboarding.pickTitle")}</DialogTitle>
			</DialogHeader>
			<div className="flex flex-col items-center gap-3.5">
				<BotCharacterPicker color={look} value={character} onChange={setCharacter} />
				<BotColorPicker value={color} onChange={setColor} />
			</div>
			<div className="flex flex-col gap-1.5">
				<label htmlFor="bot-onboarding-name" className="text-sm font-medium">{t("bots.name")}</label>
				<Input
					id="bot-onboarding-name"
					value={name}
					maxLength={64}
					autoFocus
					onChange={(event) => setName(event.target.value)}
				/>
			</div>
			{error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
			<DialogFooter className="flex-row justify-end">
				<Button variant="ghost" disabled={busy} onClick={closeBotOnboarding}>{t("bots.cancel")}</Button>
				<Button variant="primary" disabled={busy || agentLoading || !name.trim()} onClick={() => void submit()}>{t("bots.onboarding.create")}</Button>
			</DialogFooter>
		</DialogContent>
	);
}
