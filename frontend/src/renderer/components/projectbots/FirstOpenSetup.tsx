import { useState } from "react";
import { useTranslation } from "react-i18next";
import { type OrchestratorIdentityView, type OrchestratorTarget, useSetOrchestratorIdentity } from "../../hooks/useProjectBot";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotCharacter, type BotColor, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { CharacterStep } from "./NewOrchestratorOnboarding";

/**
 * Offers once, on one page that can be skipped, to change the name and look of a
 * project that became an orchestrator when V2 was turned on. Its objective is
 * left to its settings.
 */
export function FirstOpenSetup({ projectId, target, bot, onSkip }: {
	projectId: string;
	target: OrchestratorTarget;
	bot: OrchestratorIdentityView;
	onSkip: () => void;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	const shown = parseBotLook(bot.color);
	const [name, setName] = useState(bot.name);
	const [color, setColor] = useState(shown.color as BotColor);
	const [character, setCharacter] = useState<BotCharacter>(shown.character);
	const lookChanged = color !== shown.color || character !== shown.character;

	return (
		<CharacterStep
			title={name}
			description=""
			name={name}
			onName={setName}
			color={color}
			onColor={setColor}
			character={character}
			onCharacter={setCharacter}
			saving={write.isPending}
			error={write.error ? apiErrorMessage(write.error, t("settings.project.saveFailed")) : undefined}
			onSkip={onSkip}
			onContinue={() => write.mutate({
				setUp: true,
				...(name.trim() !== bot.name ? { name: name.trim() } : {}),
				...(lookChanged ? { color: botLookToken(color, character) } : {}),
			})}
			onClose={onSkip}
		/>
	);
}
