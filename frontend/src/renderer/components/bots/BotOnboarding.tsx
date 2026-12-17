import { TriangleAlert } from "@/components/app-icons";
import { useEffect, useState } from "react";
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
import { Dialog } from "../ui/dialog";
import { BotIdentityContent } from "./BotIdentityContent";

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
		<BotIdentityContent
			title={t("bots.onboarding.identityTitle")}
			name={name}
			onNameChange={(next) => {
				setNameEdited(true);
				setName(next);
			}}
			color={color}
			onColorChange={setColor}
			character={character}
			onCharacterChange={setCharacter}
			submitLabel={t("bots.onboarding.create")}
			submitDisabled={agentLoading}
			busy={busy}
			error={error}
			onSubmit={() => void submit()}
			onClose={closeBotOnboarding}
			footer={
				<p data-bots-deprecation="" className="flex items-center justify-center gap-1.5 text-xs text-warning">
					<TriangleAlert aria-hidden="true" className="size-icon-xs shrink-0" />
					<span>{t("settings.botsExperienceDeprecated")}</span>
				</p>
			}
		/>
	);
}
