import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOpenBot } from "../../hooks/useBotCreation";
import { useRememberPlaceBeforeBots } from "../../hooks/useBotReturnPlace";
import { useBots, useCreateBot } from "../../hooks/useBots";
import { useBotsExperience } from "../../hooks/useBotsExperience";
import { botAgentSettings, useDefaultBotAgent } from "../../hooks/useDefaultBotAgent";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, type BotCharacter, DEFAULT_BOT_CHARACTER, botLookToken, nextBotColor } from "../../lib/bot-palette";
import { nextBotName } from "../../lib/bots";
import { closeBotOnboarding, useBotOnboardingStore } from "../../stores/bot-onboarding-store";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { BotCharacterPicker } from "./BotCharacterPicker";
import { BotColorPicker } from "./BotColorPicker";

/**
 * The first bot starts here: a pop-up over whatever the user was on, with the
 * character, its colour and a name. Create bot makes it and opens its page,
 * where it asks its repos.
 * Mounted once in the shell; opened by openBotOnboarding(). Never shown while
 * the Bots Experience is off. Being always mounted, it also remembers where the
 * user was before a bot's page, for leaving a bot that is gone.
 */
export function BotOnboarding() {
	"use no memo";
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
	// The default name follows the bot list until the user types one: the list
	// can arrive after the pop-up opens, and a stale "Bot 1" would be taken.
	const [nameEdited, setNameEdited] = useState(false);
	const defaultName = nextBotName(bots);
	useEffect(() => {
		if (!nameEdited) setName(defaultName);
	}, [defaultName, nameEdited]);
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
		<DialogContent showCloseButton={false} className="max-w-[32rem] gap-4 rounded-(--radius-panel) bg-popover px-4 pt-4 pb-4 text-popover-foreground">
			<CloseButton floating aria-label={t("common.close")} onClick={closeBotOnboarding} />
			<DialogHeader className="items-center text-center">
				<DialogTitle className="text-lg">{t("bots.onboarding.identityTitle")}</DialogTitle>
				<p className="text-xs tabular-nums text-muted-foreground">{t("bots.character.count", { current: BOT_CHARACTERS.indexOf(character) + 1, total: BOT_CHARACTERS.length })}</p>
			</DialogHeader>
			<div className="rounded-2xl bg-black/60 px-3 pt-10 pb-6">
				<BotCharacterPicker color={look} value={character} onChange={setCharacter} />
			</div>
			<div className="flex justify-center">
				<BotColorPicker value={color} onChange={setColor} />
			</div>
			<div className="flex items-center gap-2">
				<Input
					aria-label={t("bots.name")}
					value={name}
					maxLength={64}
					autoFocus
					onChange={(event) => {
						setNameEdited(true);
						setName(event.target.value);
					}}
					// Out of the shared field style: no edge at rest, a thin focus ring while typing.
					data-field="none"
					className="h-9 flex-1 border-0 shadow-none focus-visible:ring-1 focus-visible:ring-ring/55"
				/>
				<Button variant="primary" disabled={busy || agentLoading || !name.trim()} onClick={() => void submit()}>{t("bots.onboarding.create")}</Button>
			</div>
			{error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
		</DialogContent>
	);
}
