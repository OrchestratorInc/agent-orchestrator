import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type OrchestratorIdentityView, type OrchestratorTarget, useSetOrchestratorIdentity } from "../../hooks/useProjectBot";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotCharacter, type BotColor, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { Button } from "../ui/button";
import { CharacterStep, ObjectiveStep } from "./NewOrchestratorOnboarding";
import { OnboardingPreviewMotion } from "./OnboardingDialog";
import { ORCHESTRATOR_OBJECTIVES, type OrchestratorObjectiveId } from "./orchestrator-objectives";

/**
 * The New orchestrator pop-up's objective and identity steps, for a project that
 * became an orchestrator when V2 was turned on. It keeps the name and look the
 * project already shows until they are edited, and saves only what changed.
 */
export function FirstOpenSetup({ projectId, target, bot, onSkip }: {
	projectId: string;
	target: OrchestratorTarget;
	bot: OrchestratorIdentityView;
	onSkip: () => void;
}) {
	const { t } = useTranslation();
	const write = useSetOrchestratorIdentity(projectId, target);
	const previewTop = useRef<number | undefined>(undefined);
	const [step, setStep] = useState<"objective" | "character">("objective");
	const [objectiveId, setObjectiveId] = useState<OrchestratorObjectiveId>("own");
	const [edited, setEdited] = useState<string>();
	const [name, setName] = useState(bot.name);
	const shownLook = parseBotLook(bot.color);
	const [color, setColor] = useState(shownLook.color as BotColor);
	const [character, setCharacter] = useState<BotCharacter>(shownLook.character);

	const ready = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === objectiveId);
	const saved = bot.objective ?? "";
	const objective = edited ?? (ready ? t(ready.text) : saved);
	const description = t(ready ? ready.subtitle : "projectBots.objectives.writeOwn");
	const look = botLookToken(color, character);
	const dialogTitle = t("projectBots.create.identityTitle");

	const save = () => write.mutate({
		setUp: true,
		...(name.trim() !== bot.name ? { name: name.trim() } : {}),
		...(look !== botLookToken(shownLook.color as BotColor, shownLook.character) ? { color: look } : {}),
		...(ready || objective.trim() !== saved.trim() ? { objective: objective.trim(), ...(ready && objective.trim() ? { objectiveTemplate: ready.id } : {}) } : {}),
	});

	return (
		<OnboardingPreviewMotion.Provider value={previewTop}>
			{step === "objective" ? (
				<ObjectiveStep
					dialogTitle={dialogTitle}
					look={look}
					title={name}
					description={description}
					value={objectiveId}
					onChange={(id) => {
						setObjectiveId(id);
						setEdited(undefined);
					}}
					onClose={onSkip}
					footer={
						<>
							<Button variant="secondary" className="ml-auto" onClick={onSkip}>{t("bots.question.skip")}</Button>
							<Button variant="primary" onClick={() => setStep("character")}>{t("bots.setup.continue")}</Button>
						</>
					}
				/>
			) : (
				<CharacterStep
					dialogTitle={dialogTitle}
					title={name}
					description={description}
					name={name}
					onName={setName}
					objective={objective}
					onObjective={setEdited}
					color={color}
					onColor={setColor}
					character={character}
					onCharacter={setCharacter}
					saving={write.isPending}
					error={write.error ? apiErrorMessage(write.error, t("settings.project.saveFailed")) : undefined}
					onBack={() => setStep("objective")}
					onContinue={save}
					onClose={onSkip}
				/>
			)}
		</OnboardingPreviewMotion.Provider>
	);
}
