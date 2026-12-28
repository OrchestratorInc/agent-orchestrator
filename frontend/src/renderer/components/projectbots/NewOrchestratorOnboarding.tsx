import { PencilLine } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, useAddNewOrchestratorRepos, useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, BOT_CHARACTER_LABEL_KEYS, type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { writeBotSetup } from "../../lib/bot-setup";
import { cn } from "../../lib/utils";
import { sessionUiKey } from "../../lib/hosts";
import { useSidebarViewStore } from "../../stores/sidebar-view-store";
import { useUiStore } from "../../stores/ui-store";
import { BotColorPicker } from "../bots/BotColorPicker";
import { BotMascot } from "../bots/BotMascot";
import { projectBotViewId } from "../bots/bot-ops";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { useNewOrchestratorAgent } from "./NewOrchestratorAgent";
import { NewOrchestratorRepos, type PickedRepo, type RepoDraft } from "./NewOrchestratorRepos";
import { OnboardingBack, OnboardingDialog, OnboardingPreviewMotion, type OnboardingStep, PreviewMascot } from "./OnboardingDialog";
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

/**
 * The first two steps' preview, one component so it stays mounted between them: the orchestrator, then
 * the template's name on step one or the name being edited on step two. The template's description shows
 * on step one and folds away on step two, the mascot easing down as it goes.
 */
function IdentityPreview({ look, title, description, name, onName, onEnter }: {
	look: string;
	title: string;
	description: string;
	/** On the identity step: the name, edited in place. */
	name?: string;
	onName?: (name: string) => void;
	onEnter?: () => void;
}) {
	const { t } = useTranslation();
	const editing = name !== undefined;
	return (
		<>
			<PreviewMascot look={look} />
			{editing ? (
				<input
					aria-label={t("bots.name")}
					value={name}
					maxLength={64}
					autoFocus
					onChange={(event) => onName?.(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter") onEnter?.();
					}}
					className="mt-5 w-full rounded-md bg-transparent px-2 py-1 text-center text-subtitle font-semibold text-foreground outline-none hover:bg-interactive-hover focus-visible:bg-interactive-hover"
				/>
			) : (
				<h3 className="mt-5 w-full truncate px-2 py-1 text-subtitle font-semibold text-foreground">{title}</h3>
			)}
			<div
				aria-hidden={editing || undefined}
				className={cn(
					"grid w-full transition-[grid-template-rows,opacity] duration-moderate ease-out motion-reduce:transition-none",
					editing ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
				)}
			>
				<p className="min-h-0 overflow-hidden text-control text-muted-foreground">{description}</p>
			</div>
		</>
	);
}

// A clear border above and below: the fills sit 2px apart while the rows still touch, so hover never drops between them.
const ROW_CLASS = "flex w-full items-center gap-3 rounded-lg border-y border-transparent bg-clip-padding px-3 py-2 text-left ring-inset";
const rowState = (checked: boolean) => (checked ? "bg-interactive-hover" : "hover:bg-interactive-hover");

const OBJECTIVE_INPUT_MAX_LENGTH = 2000;

function ObjectiveRow({ objective, checked }: { objective: OrchestratorObjective; checked: boolean }) {
	const { t } = useTranslation();
	return (
		<RadioGroupPrimitive.Item value={objective.id} className={cn(ROW_CLASS, "outline-none focus-visible:ring-2 focus-visible:ring-ring/60", rowState(checked))} data-objective={objective.id}>
			<BotMascot animation="choice" color={botLookToken(objective.color, objective.character)} className="h-6 w-7 shrink-0" />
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
					className="flex h-16 items-center justify-center rounded-md border-2 border-transparent bg-clip-padding outline-none ring-inset hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=checked]:bg-interactive-hover"
				>
					<BotMascot animation="choice" color={botLookToken(color, character)} className="h-10 w-11 max-w-full" />
				</RadioGroupPrimitive.Item>
			))}
		</RadioGroupPrimitive.Root>
	);
}

const objectiveIsTooLong = (text: string) => new TextEncoder().encode(text.trim()).length > ORCHESTRATOR_OBJECTIVE_MAX_LENGTH;

/** What the orchestrator works toward: a ready objective, or one written on the next step. */
export function ObjectiveStep({ dialogTitle, look, title, description, value, onChange, footer, onClose }: {
	dialogTitle?: string;
	look: string;
	title: string;
	description: string;
	value: OrchestratorObjectiveId;
	onChange: (id: OrchestratorObjectiveId) => void;
	footer: ReactNode;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	return (
		<OnboardingDialog
			step="objective"
			title={dialogTitle}
			preview={<IdentityPreview look={look} title={title} description={description} />}
			heading={t("projectBots.objective.placeholder")}
			onClose={onClose}
			footer={footer}
		>
			<RadioGroupPrimitive.Root
				value={value}
				onValueChange={(next) => onChange(next as OrchestratorObjectiveId)}
				aria-label={t("projectBots.objective.title")}
				className="flex flex-col"
			>
				<ScratchRow checked={value === "own"} />
				{ORCHESTRATOR_OBJECTIVES.map((item) => <ObjectiveRow key={item.id} objective={item} checked={item.id === value} />)}
			</RadioGroupPrimitive.Root>
		</OnboardingDialog>
	);
}

/** The orchestrator's objective in words, its character, name and colour. */
export function CharacterStep({ dialogTitle, title, description, name, onName, objective, onObjective, color, onColor, character, onCharacter, saving = false, error, onBack, onContinue, onClose }: {
	dialogTitle?: string;
	title: string;
	description: string;
	name: string;
	onName: (name: string) => void;
	objective: string;
	onObjective: (objective: string) => void;
	color: BotColor;
	onColor: (color: BotColor) => void;
	character: BotCharacter;
	onCharacter: (character: BotCharacter) => void;
	saving?: boolean;
	error?: string;
	onBack: () => void;
	onContinue: () => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	// The swatch under the pointer, shown on the bot until the pointer leaves the palette.
	const [hoverColor, setHoverColor] = useState<BotColor>();
	const shownColor = hoverColor ?? color;
	// The daemon caps an objective in UTF-8 bytes, which maxLength (UTF-16 units) does not.
	const tooLong = objectiveIsTooLong(objective);
	const blocked = saving || !name.trim() || tooLong;
	const next = () => {
		if (!blocked) onContinue();
	};
	return (
		<OnboardingDialog
			step="character"
			title={dialogTitle}
			preview={<IdentityPreview look={botLookToken(shownColor, character)} title={title} description={description} name={name} onName={onName} onEnter={next} />}
			heading={t("projectBots.create.identityTitle")}
			onClose={onClose}
			closeDisabled={saving}
			footer={
				<>
					<OnboardingBack disabled={saving} onClick={onBack} />
					<Button variant="primary" disabled={blocked} onClick={next}>
						{t("bots.setup.continue")}
					</Button>
				</>
			}
		>
			<Label htmlFor="new-orchestrator-objective" className="mb-2.5">{t("projectBots.objective.title")}</Label>
			<Textarea
				id="new-orchestrator-objective"
				value={objective}
				placeholder={t("projectBots.objectives.writeOwn")}
				maxLength={OBJECTIVE_INPUT_MAX_LENGTH}
				rows={3}
				aria-invalid={tooLong || undefined}
				onChange={(event) => onObjective(event.target.value)}
				className="min-h-0 resize-none placeholder:text-passive"
			/>
			<p className="mt-1.5 text-right text-xs text-muted-foreground tabular-nums">{objective.length}/{OBJECTIVE_INPUT_MAX_LENGTH}</p>
			{tooLong ? <p role="alert" className="mt-2 text-sm text-error">{t("projectBots.objectives.tooLong")}</p> : null}
			<p className="mt-6 mb-2.5 text-sm font-medium text-foreground">{t("bots.character")}</p>
			<CharacterGrid color={shownColor} value={character} onChange={onCharacter} />
			<BotColorPicker size="lg" value={color} onChange={onColor} onPreview={setHoverColor} className="mt-5 justify-center gap-3" />
			{error ? <p role="alert" className="mt-4 text-sm text-error">{error}</p> : null}
		</OnboardingDialog>
	);
}

/**
 * Orchestrator V2's "+" as one pop-up over the open page, in three steps: what
 * it works toward (a ready objective or one written from scratch), its
 * character, name and colour, then its repos, on this computer, on a connected
 * self-hosted machine or in Cloud.
 * Nothing is made until the last Continue: then the orchestrator is created
 * with its objective, its repos are added, and, once its chat is up, it opens
 * on the orchestrator's own hello.
 */
export function NewOrchestratorOnboarding() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const close = useUiStore((state) => state.closeNewOrchestrator);
	const localProjects = useWorkspaceQuery().data ?? [];
	const remoteProjects = useRemoteWorkspaces().data ?? [];
	const projects = [...localProjects, ...remoteProjects];
	const [repos, setRepos] = useState<RepoDraft>(() => ({ cloud: false, cloudPicked: [], hostId: useUiStore.getState().newOrchestratorHostId }));
	// The self-hosted machine it is made on; unset for this computer and Cloud.
	const hostId = repos.cloud ? undefined : repos.hostId;
	const offering = useCloudOffering();
	const cloudOrgId = offering.org?.id;
	const createLocal = useCreateOrchestratorProject(hostId);
	const createCloud = useCreateCloudOrchestrator(cloudOrgId);
	const addRepos = useAddNewOrchestratorRepos(cloudOrgId, hostId);
	const [step, setStep] = useState<OnboardingStep>("objective");
	// The first step picks a template, Start from scratch to begin with; the next step edits its objective.
	const [objectiveId, setObjectiveId] = useState<OrchestratorObjectiveId>("own");
	const objective = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === objectiveId);
	// The box starts filled with the template's objective, to edit; picking another template starts it over.
	const [edited, setEdited] = useState<string>();
	const templateText = objective ? t(objective.text) : "";
	const templateTitle = t(objective ? objective.title : "projectBots.objectives.scratch");
	const templateDescription = t(objective ? objective.subtitle : "projectBots.objectives.writeOwn");
	const objectiveValue = edited ?? templateText;
	const objectiveText = objectiveValue.trim();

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
	// A template brings its own bot; from scratch starts from the next free colour and the Bandleader.
	const pickObjective = (id: OrchestratorObjectiveId) => {
		if (id === objectiveId) return;
		const ready = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === id);
		setObjectiveId(id);
		setEdited(undefined);
		setColor(ready?.color ?? freeColor);
		setCharacter(ready?.character ?? DEFAULT_BOT_CHARACTER);
	};

	const [creating, setCreating] = useState(false);
	const [error, setError] = useState<string>();
	useEffect(() => setError(undefined), [step]);
	const agent = useNewOrchestratorAgent({ cloud: repos.cloud, hostId, cloudOrgId, disabled: creating || Boolean(made) });
	const agentPick = agent.pick;

	const create = useCallback(async (cloud: boolean, picked: readonly PickedRepo[]) => {
		setError(undefined);
		setCreating(true);
		try {
			// Placement and Back are locked once it is made, so a retry always finds it here.
			let projectId = made?.id;
			if (!projectId) {
				projectId = await (cloud ? createCloud : createLocal).mutateAsync({
					name: shownName.trim(),
					color: look,
					objective: objectiveText,
					...(objective ? { objectiveTemplate: objective.id } : {}),
					...(agentPick ? { agent: agentPick } : {}),
				});
				setMade({ id: projectId, cloud, name: shownName.trim() });
				useSidebarViewStore.getState().touchOrchestrator(sessionUiKey(projectId, hostId), Date.now(), { ensureListed: true });
			}
			await addRepos(projectId, cloud, picked.map((repo) => repo.path));
			writeBotSetup(projectBotViewId({ id: projectId, hostId }), {
				page: true,
				repos: picked.length ? { names: picked.map((repo) => repo.name), paths: picked.map((repo) => repo.path) } : { later: true },
				done: true,
				starting: true,
			});
			close();
			void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: projectId }, ...(hostId ? { search: { host: hostId } } : {}) });
		} catch (err) {
			setError(apiErrorMessage(err, t("projectBots.create.failed")));
		} finally {
			setCreating(false);
		}
	}, [addRepos, agentPick, close, createCloud, createLocal, hostId, look, made, navigate, objective, objectiveText, shownName, t]);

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
				agent={agent.element}
				agentPending={agent.pending}
				onBack={() => setStep("character")}
				onClose={close}
				onCreate={create}
			/>
		);
	}

	if (step === "character") {
		return (
			<CharacterStep
				title={templateTitle}
				description={templateDescription}
				name={shownName}
				onName={setName}
				objective={objectiveValue}
				onObjective={setEdited}
				color={color}
				onColor={setColor}
				character={character}
				onCharacter={setCharacter}
				onBack={() => setStep("objective")}
				onContinue={() => setStep("repos")}
				onClose={close}
			/>
		);
	}

	return (
		<ObjectiveStep
			look={look}
			title={templateTitle}
			description={templateDescription}
			value={objectiveId}
			onChange={pickObjective}
			onClose={close}
			footer={
				<Button variant="primary" className="ml-auto" onClick={() => setStep("character")}>
					{t("bots.setup.continue")}
				</Button>
			}
		/>
	);
}

/** The New orchestrator pop-up, over whatever page is open, while the store asks for it. */
export function NewOrchestratorDialog() {
	const open = useUiStore((state) => state.newOrchestratorOpen);
	// One per opening, so the preview glides between steps but never from a previous opening.
	const previewTop = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!open) previewTop.current = undefined;
	}, [open]);
	return open ? (
		<OnboardingPreviewMotion.Provider value={previewTop}>
			<NewOrchestratorOnboarding />
		</OnboardingPreviewMotion.Provider>
	) : null;
}

/**
 * The sidebar's "+" in V2: the New orchestrator pop-up instead of Add Project,
 * opened by the button and by ⌘N (the same request Add Project listens for).
 */
export function useNewOrchestratorEntry(enabled: boolean): { open: () => void } {
	const nonce = useUiStore((state) => state.createProjectNonce);
	const openNewOrchestrator = useUiStore((state) => state.openNewOrchestrator);
	const openNewOrchestratorOn = useUiStore((state) => state.openNewOrchestratorOn);
	const seen = useRef(nonce);
	const open = useCallback(() => openNewOrchestrator(), [openNewOrchestrator]);
	useEffect(() => {
		if (nonce === seen.current) return;
		seen.current = nonce;
		if (enabled) openNewOrchestratorOn(useUiStore.getState().createProjectHostId);
	}, [enabled, nonce, openNewOrchestratorOn]);
	return { open };
}
