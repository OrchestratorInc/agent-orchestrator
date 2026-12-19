import { PencilLine } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, useAddNewOrchestratorRepos, useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, BOT_CHARACTER_LABEL_KEYS, type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { writeBotSetup } from "../../lib/bot-setup";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { BotColorPicker } from "../bots/BotColorPicker";
import { BotMascot } from "../bots/BotMascot";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { NewOrchestratorRepos, type PickedRepo, type RepoDraft } from "./NewOrchestratorRepos";
import { OnboardingBack, OnboardingDialog, type OnboardingStep, PreviewMascot } from "./OnboardingDialog";
import { ORCHESTRATOR_OBJECTIVES, type OrchestratorObjective, type OrchestratorObjectiveId } from "./orchestrator-objectives";

/** The order the daemon hands default colours out in (domain.ProjectBotDefaultColors), so new orchestrators continue it. */
const DEFAULT_COLOR_ORDER: readonly BotColor[] = ["blue", "green", "violet", "amber", "teal", "pink", "orange", "red"];

/** The first colour in that order no orchestrator shows yet; once all are used, they repeat. */
export function nextOrchestratorColor(used: readonly string[]): BotColor {
	const colors = new Set(used.map((token) => parseBotLook(token).color));
	return DEFAULT_COLOR_ORDER.find((color) => !colors.has(color)) ?? DEFAULT_COLOR_ORDER[used.length % DEFAULT_COLOR_ORDER.length];
}

/** "Orchestrator N" for the first N, from the count up, that no project or bot is named. */
export function nextOrchestratorName(taken: readonly string[], label: (n: number) => string): string {
	const names = new Set(taken.map((name) => name.trim().toLowerCase()));
	for (let n = taken.length + 1; ; n++) {
		const name = label(n);
		if (!names.has(name.toLowerCase())) return name;
	}
}

/** `base`, or `base 2`, `base 3`… once a project or bot has that name. */
export function uniqueOrchestratorName(base: string, taken: readonly string[]): string {
	const names = new Set(taken.map((name) => name.trim().toLowerCase()));
	if (!names.has(base.toLowerCase())) return base;
	for (let n = 2; ; n++) {
		const name = `${base} ${n}`;
		if (!names.has(name.toLowerCase())) return name;
	}
}

/** The template step's preview: the orchestrator, the picked template's name and what it does. */
function ObjectivePreview({ title, description, look }: { title: string; description: string; look: string }) {
	return (
		<>
			<PreviewMascot look={look} />
			<h3 className="mt-6 line-clamp-2 text-subtitle font-semibold text-foreground">{title}</h3>
			<p className="mt-1.5 text-control text-muted-foreground">{description}</p>
		</>
	);
}

/** The identity step's preview: the orchestrator saying hello, with its name edited in place underneath, where step one shows the template's. */
function CharacterPreview({ name, look, onName, onEnter }: { name: string; look: string; onName: (name: string) => void; onEnter: () => void }) {
	const { t } = useTranslation();
	return (
		<>
			<p className={cn(REPLY_BUBBLE_CLASS, "mb-5 max-w-full text-control")} aria-live="polite">{t("bots.setup.hello", { name: name.trim() || "…" })}</p>
			<PreviewMascot look={look} />
			<input
				aria-label={t("bots.name")}
				value={name}
				maxLength={64}
				autoFocus
				onChange={(event) => onName(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter") onEnter();
				}}
				className="mt-5 w-full rounded-md bg-transparent px-2 py-1 text-center text-subtitle font-semibold text-foreground outline-none hover:bg-interactive-hover focus-visible:bg-interactive-hover"
			/>
		</>
	);
}

// A clear border above and below: the fills sit 2px apart while the rows still touch, so hover never drops between them.
const ROW_CLASS = "flex w-full items-center gap-2.5 rounded-lg border-y border-transparent bg-clip-padding px-2.5 py-1.5 text-left ring-inset";
const rowState = (checked: boolean) => (checked ? "bg-interactive-hover" : "hover:bg-interactive-hover");

function ObjectiveRow({ objective, checked }: { objective: OrchestratorObjective; checked: boolean }) {
	const { t } = useTranslation();
	return (
		<RadioGroupPrimitive.Item value={objective.id} className={cn(ROW_CLASS, "outline-none focus-visible:ring-2 focus-visible:ring-ring/60", rowState(checked))} data-objective={objective.id}>
			<BotMascot color={botLookToken(objective.color, objective.character)} className="h-6 w-7 shrink-0" />
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className="shrink-0 text-control font-medium text-foreground">{t(objective.title)}</span>
				<span className="truncate text-control text-muted-foreground">{t(objective.subtitle)}</span>
			</span>
		</RadioGroupPrimitive.Item>
	);
}

/** First in the list and picked to begin with: no template, the objective is written on the next step. */
function ScratchRow({ checked }: { checked: boolean }) {
	const { t } = useTranslation();
	return (
		<RadioGroupPrimitive.Item value="own" className={cn(ROW_CLASS, "outline-none focus-visible:ring-2 focus-visible:ring-ring/60", rowState(checked))} data-objective="own">
			<span aria-hidden="true" className="flex h-6 w-7 shrink-0 items-center justify-center text-muted-foreground">
				<PencilLine className="size-icon-sm" />
			</span>
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className="shrink-0 text-control font-medium text-foreground">{t("projectBots.objectives.scratch")}</span>
				<span className="truncate text-control text-muted-foreground">{t("projectBots.objectives.writeOwn")}</span>
			</span>
		</RadioGroupPrimitive.Item>
	);
}

/** Every character at once, in the chosen colour: arrow keys move, Space picks, each one named for screen readers. */
function CharacterGrid({ color, value, onChange }: { color: BotColor; value: BotCharacter; onChange: (character: BotCharacter) => void }) {
	const { t } = useTranslation();
	return (
		<RadioGroupPrimitive.Root value={value} onValueChange={(next) => onChange(next as BotCharacter)} aria-label={t("bots.character")} className="grid grid-cols-10">
			{BOT_CHARACTERS.map((character) => (
				<RadioGroupPrimitive.Item
					key={character}
					value={character}
					aria-label={t(BOT_CHARACTER_LABEL_KEYS[character].name)}
					// A clear border keeps the fills apart while the cells touch, so hover never drops between them.
					className="flex h-10 items-center justify-center rounded-md border-2 border-transparent bg-clip-padding outline-none ring-inset hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=checked]:bg-interactive-hover"
				>
					<BotMascot color={botLookToken(color, character)} className="h-6 w-7" />
				</RadioGroupPrimitive.Item>
			))}
		</RadioGroupPrimitive.Root>
	);
}

/**
 * Orchestrator V2's "+" as one pop-up over the open page, in three steps: what
 * it works toward (a ready objective or one written from scratch), its
 * character, name and colour, then its repos, on this computer or in Cloud.
 * Nothing is made until the last Continue: then the orchestrator is created
 * with its objective, its repos are added, and its chat opens on a hello.
 */
export function NewOrchestratorOnboarding() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const close = useUiStore((state) => state.closeNewOrchestrator);
	const projects = useWorkspaceQuery().data ?? [];
	const offering = useCloudOffering();
	const cloudOrgId = offering.org?.id;
	const createLocal = useCreateOrchestratorProject();
	const createCloud = useCreateCloudOrchestrator(cloudOrgId);
	const addRepos = useAddNewOrchestratorRepos(cloudOrgId);
	const [step, setStep] = useState<OnboardingStep>("objective");
	// The first step picks a template, Start from scratch to begin with; the next step edits its objective.
	const [objectiveId, setObjectiveId] = useState<OrchestratorObjectiveId>("own");
	const objective = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === objectiveId);
	// The template's objective until it is edited; picking another template starts over from that one's.
	const [edited, setEdited] = useState<string>();
	const objectiveValue = edited ?? (objective ? t(objective.text) : "");
	const objectiveText = objectiveValue.trim();
	// The daemon caps an objective in UTF-8 bytes, which maxLength (UTF-16 units) does not.
	const objectiveTooLong = new TextEncoder().encode(objectiveText).length > ORCHESTRATOR_OBJECTIVE_MAX_LENGTH;

	const taken = projects.flatMap((project) => [project.name, project.identity?.name ?? ""]).filter(Boolean);
	// Until the name is edited it follows the objective: a ready one names it, from scratch it is "Orchestrator N".
	const suggestedName = objective ? uniqueOrchestratorName(t(objective.title), taken) : nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string>();
	// An orchestrator made by an earlier Continue whose repos then failed to join: Continue only adds them again.
	const [made, setMade] = useState<{ id: string; cloud: boolean; name: string }>();
	// Once made it keeps the name it was made with: its own name now counts as taken for the suggestion.
	const shownName = made?.name ?? name ?? suggestedName;
	const [freeColor] = useState<BotColor>(() => nextOrchestratorColor(projects.flatMap((project) => (project.identity ? [project.identity.color] : []))));
	const [color, setColor] = useState<BotColor>(freeColor);
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	// The swatch under the pointer, shown on the bot until the pointer leaves the palette.
	const [hoverColor, setHoverColor] = useState<BotColor>();
	const shownColor = hoverColor ?? color;
	// A template brings its own bot; from scratch starts from the next free colour and the Bandleader.
	const pickObjective = (id: OrchestratorObjectiveId) => {
		if (id === objectiveId) return;
		const ready = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === id);
		setObjectiveId(id);
		setEdited(undefined);
		setColor(ready?.color ?? freeColor);
		setCharacter(ready?.character ?? DEFAULT_BOT_CHARACTER);
	};
	const [repos, setRepos] = useState<RepoDraft>({ cloud: false, cloudPicked: [] });

	const [creating, setCreating] = useState(false);
	const [error, setError] = useState<string>();
	useEffect(() => setError(undefined), [step]);

	const create = useCallback(async (cloud: boolean, picked: readonly PickedRepo[]) => {
		setError(undefined);
		setCreating(true);
		try {
			// Placement and Back are locked once it is made, so a retry always finds it here.
			let projectId = made?.id;
			if (!projectId) {
				projectId = await (cloud ? createCloud : createLocal).mutateAsync({ name: shownName.trim(), color: look, objective: objectiveText });
				setMade({ id: projectId, cloud, name: shownName.trim() });
			}
			await addRepos(projectId, cloud, picked.map((repo) => repo.path));
			writeBotSetup(projectId, {
				page: true,
				repos: picked.length ? { names: picked.map((repo) => repo.name), paths: picked.map((repo) => repo.path) } : { later: true },
				done: true,
			});
			close();
			void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: projectId } });
		} catch (err) {
			setError(apiErrorMessage(err, t("projectBots.create.failed")));
		} finally {
			setCreating(false);
		}
	}, [addRepos, close, createCloud, createLocal, look, made, navigate, objectiveText, shownName, t]);

	if (step === "repos") {
		return (
			<NewOrchestratorRepos
				draft={repos}
				onDraft={setRepos}
				name={shownName}
				look={look}
				creating={creating}
				made={made}
				error={error}
				onBack={() => setStep("character")}
				onClose={close}
				onCreate={create}
			/>
		);
	}

	const toRepos = () => {
		if (shownName.trim() && !objectiveTooLong) setStep("repos");
	};
	if (step === "character") {
		return (
			<OnboardingDialog
				step="character"
				preview={<CharacterPreview name={shownName} look={botLookToken(shownColor, character)} onName={setName} onEnter={toRepos} />}
				heading={t("projectBots.create.identityTitle")}
				onClose={close}
				footer={
					<>
						<OnboardingBack onClick={() => setStep("objective")} />
						<Button variant="primary" disabled={!shownName.trim() || objectiveTooLong} onClick={toRepos}>
							{t("bots.setup.continue")}
						</Button>
					</>
				}
			>
				<Label htmlFor="new-orchestrator-objective" className="mb-2">{t("projectBots.objective.title")}</Label>
				<Textarea
					id="new-orchestrator-objective"
					value={objectiveValue}
					placeholder={t("projectBots.objectives.writeOwn")}
					maxLength={ORCHESTRATOR_OBJECTIVE_MAX_LENGTH}
					rows={4}
					aria-invalid={objectiveTooLong || undefined}
					onChange={(event) => setEdited(event.target.value)}
					className="min-h-0 resize-none"
				/>
				{objectiveTooLong ? <p role="alert" className="mt-2 text-sm text-error">{t("projectBots.objectives.tooLong")}</p> : null}
				<p className="mt-4 mb-2 text-sm font-medium text-foreground">{t("bots.character")}</p>
				<CharacterGrid color={shownColor} value={character} onChange={setCharacter} />
				<p className="mt-4 mb-2.5 text-sm font-medium text-foreground">{t("bots.color")}</p>
				<BotColorPicker value={color} onChange={setColor} onPreview={setHoverColor} />
			</OnboardingDialog>
		);
	}

	return (
		<OnboardingDialog
			step="objective"
			preview={
				<ObjectivePreview
					title={t(objective ? objective.title : "projectBots.objectives.scratch")}
					description={t(objective ? objective.subtitle : "projectBots.objectives.writeOwn")}
					look={look}
				/>
			}
			heading={t("projectBots.objective.placeholder")}
			onClose={close}
			footer={
				<Button variant="primary" className="ml-auto" onClick={() => setStep("character")}>
					{t("bots.setup.continue")}
				</Button>
			}
		>
			<RadioGroupPrimitive.Root
				value={objectiveId}
				onValueChange={(next) => pickObjective(next as OrchestratorObjectiveId)}
				aria-label={t("projectBots.objective.title")}
				className="-ml-2.75 flex flex-col"
			>
				<ScratchRow checked={objectiveId === "own"} />
				{ORCHESTRATOR_OBJECTIVES.map((item) => <ObjectiveRow key={item.id} objective={item} checked={item.id === objectiveId} />)}
			</RadioGroupPrimitive.Root>
		</OnboardingDialog>
	);
}

/** The New orchestrator pop-up, over whatever page is open, while the store asks for it. */
export function NewOrchestratorDialog() {
	const open = useUiStore((state) => state.newOrchestratorOpen);
	return open ? <NewOrchestratorOnboarding /> : null;
}

/**
 * The sidebar's "+" in V2: the New orchestrator pop-up instead of Add Project,
 * opened by the button and by ⌘N (the same request Add Project listens for).
 */
export function useNewOrchestratorEntry(enabled: boolean): { open: () => void } {
	const nonce = useUiStore((state) => state.createProjectNonce);
	const openNewOrchestrator = useUiStore((state) => state.openNewOrchestrator);
	const seen = useRef(nonce);
	const open = useCallback(() => openNewOrchestrator(), [openNewOrchestrator]);
	useEffect(() => {
		if (nonce === seen.current) return;
		seen.current = nonce;
		if (enabled) open();
	}, [enabled, nonce, open]);
	return { open };
}
