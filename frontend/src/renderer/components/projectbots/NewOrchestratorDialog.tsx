import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, Cloud, Laptop } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { onboardingPanelDescriptionClass, onboardingPanelTitleClass } from "../../lib/onboarding-ui";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { BotCharacterPicker } from "../bots/BotCharacterPicker";
import { BotColorPicker } from "../bots/BotColorPicker";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Pressable } from "../ui/pressable";

type Step = "placement" | "identity";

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

/** The same borderless tile Add Project uses for its placement step. */
function Tile({ icon, label, hint, onClick }: { icon: ReactNode; label: string; hint: string; onClick: () => void }) {
	return (
		<Pressable
			className="group flex flex-col items-start gap-5 rounded-lg bg-interactive-hover p-4 hover:bg-interactive-active"
			aria-label={label}
			onClick={onClick}
		>
			<span className="flex shrink-0 text-muted-foreground group-hover:text-foreground">{icon}</span>
			<span className="min-w-0 text-left">
				<span className="block text-body font-medium text-foreground">{label}</span>
				<span className="mt-0.5 block text-label leading-5 text-muted-foreground">{hint}</span>
			</span>
		</Pressable>
	);
}

/**
 * Orchestrator V2's "+": where the new orchestrator's agents work. On this
 * computer gives it a look and a name and makes its project with an
 * Orchestrator-owned root; Cloud continues into Add Project's cloud step, as in
 * V1. Without Cloud, it opens on the look and name.
 */
export function NewOrchestratorDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{open ? <NewOrchestratorContent onClose={() => onOpenChange(false)} /> : null}
		</Dialog>
	);
}

function NewOrchestratorContent({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { cloudEnabled, loading: cloudLoading } = useCloudGate();
	const requestCreateCloudProject = useUiStore((state) => state.requestCreateCloudProject);
	const projects = useWorkspaceQuery({ includeCloud: false }).data ?? [];
	const create = useCreateOrchestratorProject();
	const [step, setStep] = useState<Step | undefined>(undefined);
	useEffect(() => {
		if (!step && !cloudLoading) setStep(cloudEnabled ? "placement" : "identity");
	}, [cloudEnabled, cloudLoading, step]);

	const taken = projects.flatMap((project) => [project.name, project.bot?.name ?? ""]).filter(Boolean);
	const defaultName = nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string>();
	const [color, setColor] = useState<BotColor>(() => nextOrchestratorColor(projects.flatMap((project) => (project.bot ? [project.bot.color] : []))));
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	const shownName = name ?? defaultName;
	const nameRef = useRef<HTMLInputElement>(null);

	const submit = async () => {
		const value = shownName.trim();
		if (!value || create.isPending) return;
		try {
			const projectId = await create.mutateAsync({ name: value, color: look });
			onClose();
			void navigate({ to: "/bots/$botId", params: { botId: projectId } });
		} catch {
			// Shown under the name field.
		}
	};

	const title = t("projectBots.create.title");
	if (!step) return null;
	if (step === "placement") {
		return (
			<DialogContent className="max-w-[min(560px,calc(100vw-24px))] gap-0 p-0" data-new-orchestrator-step="placement">
				<DialogTitle className={onboardingPanelTitleClass}>{title}</DialogTitle>
				<DialogDescription className={onboardingPanelDescriptionClass}>{t("projectBots.create.placementQuestion")}</DialogDescription>
				<div className="grid grid-cols-2 gap-3 px-4 pb-4">
					<Tile
						icon={<Laptop className="size-icon-display" aria-hidden="true" />}
						label={t("createProject.placementLocal")}
						hint={t("createProject.placementLocalDesc")}
						onClick={() => {
							setStep("identity");
							requestAnimationFrame(() => nameRef.current?.focus());
						}}
					/>
					<Tile
						icon={<Cloud className="size-icon-display" aria-hidden="true" />}
						label={t("createProject.placementCloud")}
						hint={t("createProject.placementCloudDesc")}
						onClick={() => {
							onClose();
							requestCreateCloudProject();
						}}
					/>
				</div>
			</DialogContent>
		);
	}
	return (
		<DialogContent className="max-w-[min(440px,calc(100vw-24px))] gap-0 p-0" data-new-orchestrator-step="identity">
			{cloudEnabled ? (
				<Button type="button" variant="ghost" size="icon" className="absolute left-2.5 top-2.5" aria-label={t("createProject.backToPlacement")} onClick={() => setStep("placement")}>
					<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
				</Button>
			) : null}
			<DialogTitle className={cn(onboardingPanelTitleClass, "pt-12 text-center")}>{t("projectBots.create.identityTitle")}</DialogTitle>
			<DialogDescription className={cn(onboardingPanelDescriptionClass, "text-center")}>{t("projectBots.create.identityHint")}</DialogDescription>
			<form
				className="flex flex-col gap-5 px-4 pb-4"
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<div className="flex flex-col items-center gap-4">
					<BotCharacterPicker color={look} value={character} onChange={setCharacter} size="md" disabled={create.isPending} />
					<BotColorPicker value={color} onChange={setColor} disabled={create.isPending} label={t("projectBots.look")} />
				</div>
				<div className="flex flex-col gap-1.5">
					<Label htmlFor="new-orchestrator-name">{t("projectBots.name")}</Label>
					<Input
						id="new-orchestrator-name"
						ref={nameRef}
						value={shownName}
						maxLength={64}
						disabled={create.isPending}
						onChange={(event) => setName(event.target.value)}
					/>
					{create.error ? <p role="alert" className="text-label leading-5 text-destructive">{apiErrorMessage(create.error, t("projectBots.create.failed"))}</p> : null}
				</div>
				<div className="flex justify-end">
					<Button type="submit" variant="primary" disabled={create.isPending || !shownName.trim()}>{t("projectBots.create.submit")}</Button>
				</div>
			</form>
		</DialogContent>
	);
}

/**
 * The sidebar's "+" in V2: the New orchestrator dialog instead of Add Project,
 * opened by the button and by ⌘N (the same request Add Project listens for).
 */
export function useNewOrchestratorEntry(enabled: boolean): { open: () => void; dialog: ReactNode } {
	const [isOpen, setOpen] = useState(false);
	const nonce = useUiStore((state) => state.createProjectNonce);
	const seen = useRef(nonce);
	useEffect(() => {
		if (nonce === seen.current) return;
		seen.current = nonce;
		if (enabled) setOpen(true);
	}, [enabled, nonce]);
	return {
		open: () => setOpen(true),
		dialog: enabled ? <NewOrchestratorDialog open={isOpen} onOpenChange={setOpen} /> : null,
	};
}
