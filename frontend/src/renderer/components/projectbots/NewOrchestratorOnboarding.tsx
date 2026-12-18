import { useNavigate } from "@tanstack/react-router";
import { Cloud, Laptop } from "@/components/app-icons";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { writeBotSetup } from "../../lib/bot-setup";
import { ORCHESTRATORS_FEATURE } from "../../lib/cloud-offering";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { BotCharacterPicker } from "../bots/BotCharacterPicker";
import { BotColorPicker } from "../bots/BotColorPicker";
import { BotMascot } from "../bots/BotMascot";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { CloudMark } from "../CloudMark";
import { PageTopbar } from "../PageTopbar";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";

type Step = "meet" | "where";
type Placement = "local" | "cloud";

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

/** One of the two places its agents can work, as a tile with the orchestrator sitting on the picked one. */
function PlacementTile({ icon, label, hint, look, checked, onSelect }: {
	icon: ReactNode;
	label: string;
	hint: string;
	look: string;
	checked: boolean;
	onSelect: () => void;
}) {
	return (
		<Pressable
			role="radio"
			aria-checked={checked}
			aria-label={label}
			onClick={onSelect}
			data-placement-tile=""
			className={cn(
				"flex flex-col items-center gap-1 rounded-lg px-4 pt-6 pb-4 text-center ring-1 ring-inset",
				checked ? "bg-interactive-hover ring-border-strong" : "ring-border hover:bg-interactive-hover",
			)}
		>
			<span className="relative mb-3 flex h-24 items-end justify-center text-muted-foreground">
				{icon}
				{checked ? <BotMascot color={look} size="lg" className="absolute bottom-7 left-1/2 -translate-x-1/2" /> : null}
			</span>
			<span className="text-body font-medium text-foreground">{label}</span>
			<span className="text-label text-muted-foreground">{hint}</span>
		</Pressable>
	);
}

/**
 * Orchestrator V2's "+" as one guided page: meet the orchestrator (character,
 * colour and name), then where its agents work, then Create. It is made at that
 * moment, as the New orchestrator dialog made it, and opens on its repos,
 * asked on a page of their own before its chat (BotChatSurface). Without Cloud
 * there is nothing to choose, so the first step creates it. Cloud without
 * orchestrators continues into Add Project's cloud step, as in the dialog.
 */
export function NewOrchestratorOnboarding() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { cloudEnabled, loading: cloudLoading } = useCloudGate();
	const requestCreateCloudProject = useUiStore((state) => state.requestCreateCloudProject);
	const projects = useWorkspaceQuery().data ?? [];
	const offering = useCloudOffering();
	const cloudOrgId = offering.org?.id;
	const cloudOrchestrators = cloudEnabled && offering.ready && Boolean(cloudOrgId) && offering.features.includes(ORCHESTRATORS_FEATURE);
	const [step, setStep] = useState<Step>("meet");
	const [placement, setPlacement] = useState<Placement>("local");
	const createLocal = useCreateOrchestratorProject();
	const createCloud = useCreateCloudOrchestrator(cloudOrgId);
	const create = placement === "cloud" ? createCloud : createLocal;

	const taken = projects.flatMap((project) => [project.name, project.identity?.name ?? ""]).filter(Boolean);
	const defaultName = nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string>();
	const [color, setColor] = useState<BotColor>(() => nextOrchestratorColor(projects.flatMap((project) => (project.identity ? [project.identity.color] : []))));
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	const shownName = name ?? defaultName;
	const busy = create.isPending;
	// Moving between steps clears the last attempt's error.
	const resetCreate = create.reset;
	useEffect(() => resetCreate(), [step, placement, resetCreate]);

	const submit = async () => {
		const value = shownName.trim();
		if (!value || busy) return;
		try {
			const projectId = await create.mutateAsync({ name: value, color: look });
			// Its repos are asked on a page of their own before its chat.
			writeBotSetup(projectId, { page: true });
			void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: projectId } });
		} catch {
			// Shown under the step's action.
		}
	};
	const error = create.error ? <p role="alert" className="text-sm text-error">{apiErrorMessage(create.error, t("projectBots.create.failed"))}</p> : null;

	return (
		<div className="flex h-full min-h-0 flex-col" data-new-orchestrator-onboarding={step}>
			<PageTopbar lead={<h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{t("projectBots.create.title")}</h1>} />
			<div className="min-h-0 flex-1 overflow-y-auto px-5 pt-2 pb-7">
				<div className="flex min-h-full flex-col items-center justify-center gap-3.5">
					{step === "meet" ? (
						<>
							<p className={cn(REPLY_BUBBLE_CLASS, "text-control")} aria-live="polite">{t("bots.setup.hello", { name: shownName.trim() || "…" })}</p>
							<div className="w-full max-w-lg">
								<BotCharacterPicker color={look} value={character} onChange={setCharacter} disabled={busy} />
							</div>
							<p className="text-caption tabular-nums text-passive">{t("bots.character.count", { current: BOT_CHARACTERS.indexOf(character) + 1, total: BOT_CHARACTERS.length })}</p>
							<h2 className="text-heading font-semibold text-foreground">{t("projectBots.create.identityTitle")}</h2>
							<BotColorPicker value={color} onChange={setColor} disabled={busy} />
							<form
								className="flex w-full max-w-sm items-center gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									if (!shownName.trim() || busy) return;
									if (cloudEnabled || cloudLoading) setStep("where");
									else void submit();
								}}
							>
								<Input
									aria-label={t("bots.name")}
									value={shownName}
									maxLength={64}
									autoFocus
									disabled={busy}
									onChange={(event) => setName(event.target.value)}
									className="h-9 flex-1"
								/>
								<Button type="submit" variant="primary" disabled={busy || !shownName.trim()}>
									{cloudEnabled || cloudLoading ? t("bots.setup.continue") : t("projectBots.create.submit")}
								</Button>
							</form>
							{error}
						</>
					) : (
						<>
							<h2 className="text-heading font-semibold text-foreground">{t("projectBots.create.placementQuestion")}</h2>
							<div role="radiogroup" aria-label={t("projectBots.create.placementQuestion")} className="grid w-full max-w-xl grid-cols-2 gap-3">
								<PlacementTile
									icon={<Laptop className="size-icon-display" aria-hidden="true" />}
									label={t("createProject.placementLocal")}
									hint={t("createProject.placementLocalDesc")}
									look={look}
									checked={placement === "local"}
									onSelect={() => setPlacement("local")}
								/>
								<PlacementTile
									icon={<Cloud className="size-icon-display" aria-hidden="true" />}
									label={t("createProject.placementCloud")}
									hint={t("createProject.placementCloudDesc")}
									look={look}
									checked={placement === "cloud"}
									onSelect={() => {
										if (cloudOrchestrators) {
											setPlacement("cloud");
											return;
										}
										// Cloud without orchestrators is still Add Project's cloud step.
										requestCreateCloudProject();
									}}
								/>
							</div>
							{placement === "cloud" ? (
								<p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground" data-new-orchestrator-placement="cloud">
									<CloudMark />
									{t("projectBots.create.cloudPlacement", { org: offering.org?.displayName ?? "" })}
								</p>
							) : null}
							<div className="flex gap-2">
								<Button variant="quiet" disabled={busy} onClick={() => setStep("meet")}>{t("createProject.backToPlacement")}</Button>
								<Button variant="primary" disabled={busy || !shownName.trim()} onClick={() => void submit()}>{t("projectBots.create.submit")}</Button>
							</div>
							{error}
						</>
					)}
				</div>
			</div>
		</div>
	);
}

/**
 * The sidebar's "+" in V2: the New orchestrator onboarding page instead of Add
 * Project, opened by the button and by ⌘N (the same request Add Project listens
 * for). The page asks the look and name, where its agents work, then its repos.
 */
export function useNewOrchestratorEntry(enabled: boolean): { open: () => void } {
	const navigate = useNavigate();
	const nonce = useUiStore((state) => state.createProjectNonce);
	const seen = useRef(nonce);
	const open = useCallback(() => void navigate({ to: "/orchestrators/new" }), [navigate]);
	useEffect(() => {
		if (nonce === seen.current) return;
		seen.current = nonce;
		if (enabled) open();
	}, [enabled, nonce, open]);
	return { open };
}
