import { ChevronLeft, ChevronRight } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { type CSSProperties, type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, useAddNewOrchestratorRepos, useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, BOT_CHARACTER_LABEL_KEYS, type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botColorVar, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { writeBotSetup } from "../../lib/bot-setup";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { BotColorPicker } from "../bots/BotColorPicker";
import { BotMascot } from "../bots/BotMascot";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Pressable } from "../ui/pressable";
import { Textarea } from "../ui/textarea";
import { NewOrchestratorRepos, type PickedRepo, type RepoDraft } from "./NewOrchestratorRepos";
import { OnboardingDialog, type OnboardingStep } from "./OnboardingDialog";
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

/** The band around the objective: the chosen character in every colour, the chosen colour in the middle. */
const BAND: readonly { color: BotColor; x: number; y: number; width: number; turn: number }[] = [
	{ color: "amber", x: 30, y: 10, width: 56, turn: -6 },
	{ color: "orange", x: 128, y: 0, width: 42, turn: 4 },
	{ color: "violet", x: 196, y: 6, width: 58, turn: 7 },
	{ color: "teal", x: 0, y: 86, width: 64, turn: -8 },
	{ color: "blue", x: 214, y: 88, width: 64, turn: 6 },
	{ color: "red", x: 52, y: 142, width: 46, turn: 5 },
	{ color: "pink", x: 176, y: 146, width: 44, turn: -5 },
];

function ObjectivePreview({ objective, look }: { objective: OrchestratorObjective; look: string }) {
	const { t } = useTranslation();
	const { color, character } = parseBotLook(look);
	const others = BAND.filter((member) => member.color !== color);
	return (
		<div className="flex flex-col items-center text-center">
			<span aria-hidden="true" className="relative h-48 w-70">
				<span className="absolute top-33 left-23 h-4 w-28 rounded-full bg-black/35" />
				{others.map((member) => (
					<span
						key={member.color}
						className="absolute top-(--y) left-(--x) h-(--h) w-(--w) rotate-(--turn)"
						style={{ "--x": `${member.x}px`, "--y": `${member.y}px`, "--w": `${member.width}px`, "--h": `${Math.round(member.width * 0.85)}px`, "--turn": `${member.turn}deg` } as CSSProperties}
					>
						<BotMascot color={botLookToken(member.color, character)} className="size-full" />
					</span>
				))}
				<BotMascot color={look} className="absolute top-11.5 left-23.5 h-22 w-26" />
			</span>
			<h3 className="mt-4.5 text-subtitle font-semibold text-foreground">{t(objective.title)}</h3>
			<p className="mt-2 max-w-75 text-sm text-muted-foreground">{objective.text ? t(objective.text) : t("bots.settings.objectiveHint")}</p>
		</div>
	);
}

function CharacterPreview({ name, look, character, onCharacter }: { name: string; look: string; character: BotCharacter; onCharacter: (character: BotCharacter) => void }) {
	const { t } = useTranslation();
	const count = BOT_CHARACTERS.length;
	const index = BOT_CHARACTERS.indexOf(character);
	const step = (by: number) => onCharacter(BOT_CHARACTERS[(index + by + count) % count]);
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		step(event.key === "ArrowLeft" ? -1 : 1);
	};
	return (
		<div className="flex flex-col items-center gap-3.5">
			<p className={cn(REPLY_BUBBLE_CLASS, "max-w-full text-control")} aria-live="polite">{t("bots.setup.hello", { name: name.trim() || "…" })}</p>
			<span className="relative flex h-37.5 w-42.5 items-end justify-center">
				<span aria-hidden="true" className="absolute bottom-0.5 h-4.5 w-37.5 rounded-full bg-(--bot-shadow)" style={{ "--bot-shadow": `color-mix(in oklch, ${botColorVar(look)} 42%, black)` } as CSSProperties} />
				<BotMascot color={look} character={character} className="relative mb-2 h-32 w-37.5" />
			</span>
			<div role="group" aria-label={t("bots.character")} className="flex items-center gap-3" onKeyDown={onKeyDown}>
				<Button variant="outline" size="icon-sm" shape="pill" aria-label={t("bots.character.previous")} onClick={() => step(-1)}>
					<ChevronLeft aria-hidden="true" />
				</Button>
				<span className="flex min-w-23 flex-col items-center">
					<span aria-live="polite" className="text-sm font-semibold text-foreground">{t(BOT_CHARACTER_LABEL_KEYS[character].name)}</span>
					<span className="text-caption tabular-nums text-passive">{t("bots.character.count", { current: index + 1, total: count })}</span>
				</span>
				<Button variant="outline" size="icon-sm" shape="pill" aria-label={t("bots.character.next")} onClick={() => step(1)}>
					<ChevronRight aria-hidden="true" />
				</Button>
			</div>
		</div>
	);
}

function ObjectiveRow({ objective, checked, onSelect }: { objective: OrchestratorObjective; checked: boolean; onSelect: () => void }) {
	const { t } = useTranslation();
	const Icon = objective.icon;
	return (
		<Pressable
			role="radio"
			aria-checked={checked}
			onClick={onSelect}
			className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left ring-inset", checked ? "bg-interactive-hover ring-1 ring-border-strong" : "hover:bg-interactive-hover")}
			data-objective={objective.id}
		>
			<span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
				<Icon className="size-icon-sm" />
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="text-control font-medium text-foreground">{t(objective.title)}</span>
				{objective.subtitle ? <span className="text-label text-muted-foreground">{t(objective.subtitle)}</span> : null}
			</span>
			<span aria-hidden="true" className={cn("flex size-4.5 shrink-0 items-center justify-center rounded-full", checked ? "bg-foreground" : "ring-1 ring-inset ring-foreground/30")}>
				{checked ? <span className="size-1.5 rounded-full bg-background" /> : null}
			</span>
		</Pressable>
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
	const [objectiveId, setObjectiveId] = useState<OrchestratorObjectiveId>("pr-reviewer");
	const [written, setWritten] = useState("");
	const objective = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === objectiveId) ?? ORCHESTRATOR_OBJECTIVES[0];
	const objectiveText = objective.text ? t(objective.text) : written.trim();

	const taken = projects.flatMap((project) => [project.name, project.identity?.name ?? ""]).filter(Boolean);
	// Until the name is edited it follows the objective: a ready one names it, from scratch it is "Orchestrator N".
	const suggestedName = objective.text ? uniqueOrchestratorName(t(objective.title), taken) : nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string>();
	const shownName = name ?? suggestedName;
	const [color, setColor] = useState<BotColor>(() => nextOrchestratorColor(projects.flatMap((project) => (project.identity ? [project.identity.color] : []))));
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	const [repos, setRepos] = useState<RepoDraft>({ cloud: false, local: [], cloudPicked: [] });

	// An orchestrator made by an earlier Continue whose repos then failed to join: Continue only adds them again.
	const made = useRef<{ id: string; cloud: boolean }>();
	const [creating, setCreating] = useState(false);
	const [error, setError] = useState<string>();
	useEffect(() => setError(undefined), [step]);

	const create = useCallback(async (cloud: boolean, picked: readonly PickedRepo[]) => {
		setError(undefined);
		setCreating(true);
		try {
			let projectId = made.current?.cloud === cloud ? made.current.id : undefined;
			if (!projectId) {
				projectId = await (cloud ? createCloud : createLocal).mutateAsync({ name: shownName.trim(), color: look, objective: objectiveText });
				made.current = { id: projectId, cloud };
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
	}, [addRepos, close, createCloud, createLocal, look, navigate, objectiveText, shownName, t]);

	if (step === "repos") {
		return (
			<NewOrchestratorRepos
				draft={repos}
				onDraft={setRepos}
				look={look}
				creating={creating}
				error={error}
				onBack={() => setStep("character")}
				onClose={close}
				onCreate={create}
			/>
		);
	}

	if (step === "character") {
		return (
			<OnboardingDialog
				step="character"
				preview={<CharacterPreview name={shownName} look={look} character={character} onCharacter={setCharacter} />}
				onBack={() => setStep("objective")}
				onClose={close}
			>
				<h2 className="text-heading-sm font-semibold text-foreground">{t("projectBots.create.identityTitle")}</h2>
				<form
					className="flex flex-1 flex-col"
					onSubmit={(event) => {
						event.preventDefault();
						if (shownName.trim()) setStep("repos");
					}}
				>
					<Label htmlFor="new-orchestrator-name" className="mt-4.5 mb-2">{t("bots.name")}</Label>
					<Input id="new-orchestrator-name" value={shownName} maxLength={64} autoFocus onChange={(event) => setName(event.target.value)} />
					<p className="mt-4.5 mb-2.5 text-sm font-medium text-muted-foreground">{t("bots.color")}</p>
					<BotColorPicker value={color} onChange={setColor} />
					<div className="mt-auto flex justify-end pt-5.5">
						<Button type="submit" variant="primary" size="lg" className="min-w-35" disabled={!shownName.trim()}>
							{t("bots.setup.continue")}
						</Button>
					</div>
				</form>
			</OnboardingDialog>
		);
	}

	return (
		<OnboardingDialog step="objective" preview={<ObjectivePreview objective={objective} look={look} />} onClose={close}>
			<h2 className="text-heading-sm font-semibold text-foreground">{t("projectBots.objective.placeholder")}</h2>
			<div role="radiogroup" aria-label={t("projectBots.create.step.objective")} className="mt-4 flex flex-col gap-1">
				{ORCHESTRATOR_OBJECTIVES.map((item) => <ObjectiveRow key={item.id} objective={item} checked={item.id === objectiveId} onSelect={() => setObjectiveId(item.id)} />)}
			</div>
			{objective.text ? null : (
				<Textarea
					aria-label={t("projectBots.objective.title")}
					placeholder={t("projectBots.objective.placeholder")}
					value={written}
					maxLength={ORCHESTRATOR_OBJECTIVE_MAX_LENGTH}
					rows={3}
					autoFocus
					onChange={(event) => setWritten(event.target.value)}
					className="mt-2.5 resize-none"
				/>
			)}
			<div className="mt-auto flex justify-end pt-5.5">
				<Button variant="primary" size="lg" className="min-w-35" disabled={!objectiveText} onClick={() => setStep("character")}>
					{t("bots.setup.continue")}
				</Button>
			</div>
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
