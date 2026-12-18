import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { BOT_CHARACTERS, type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, isBotColor, parseBotLook } from "../../lib/bot-palette";
import { writeBotSetup } from "../../lib/bot-setup";
import { ORCHESTRATORS_FEATURE } from "../../lib/cloud-offering";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { cn } from "../../lib/utils";
import { type NewOrchestratorStart, useUiStore } from "../../stores/ui-store";
import { BotCharacterPicker } from "../bots/BotCharacterPicker";
import { BotColorPicker } from "../bots/BotColorPicker";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { CloudMark } from "../CloudMark";
import { OnboardingDialog } from "./OnboardingDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";

/** "signIn" stands between picking Cloud and making the orchestrator there, when signed out. */
type Step = "meet" | "where" | "signIn";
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

/** The placement tiles' drawings: the laptop and cloud icons' outlines, drawn large (DESIGN.md, Icons). */
function PlacementArt({ kind, size = "md" }: { kind: Placement; size?: "md" | "lg" }) {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={size === "lg" ? "size-30" : "size-22"} data-placement-art={kind}>
			{kind === "local" ? (
				<>
					<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z" />
					<path d="M20.054 15.987H3.946" />
				</>
			) : (
				<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
			)}
		</svg>
	);
}

/** One of the two places its agents can work, as a tile. */
function PlacementTile({ icon, label, hint, checked, disabled, onSelect }: {
	icon: ReactNode;
	label: string;
	hint: string;
	checked: boolean;
	disabled: boolean;
	onSelect: () => void;
}) {
	return (
		<Pressable
			role="radio"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			onClick={onSelect}
			data-placement-tile=""
			className={cn(
				"flex flex-col items-center gap-1 rounded-lg px-4 pt-6.5 pb-4.5 text-center ring-1 ring-inset",
				checked ? "bg-interactive-hover ring-border-strong" : "ring-border hover:bg-interactive-hover",
			)}
		>
			<span className="mb-2 flex justify-center text-muted-foreground">{icon}</span>
			<span className="text-body font-medium text-foreground">{label}</span>
			<span className="text-label text-muted-foreground">{hint}</span>
		</Pressable>
	);
}

/**
 * Orchestrator V2's "+" as one guided pop-up over the open page: meet the orchestrator (character,
 * colour and name), then where its agents work, then Create. It is made at that
 * moment, as the New orchestrator dialog made it, and opens on its repos,
 * asked in the same pop-up before its chat (BotChatSurface). Without Cloud
 * there is nothing to choose, so the first step creates it. Cloud without
 * orchestrators continues into Add Project's cloud step, as in the dialog.
 */
export function NewOrchestratorOnboarding({ back }: { back: NewOrchestratorStart }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const close = useUiStore((state) => state.closeNewOrchestrator);
	const { cloudEnabled, loading: cloudLoading } = useCloudGate();
	const requestCreateCloudProject = useUiStore((state) => state.requestCreateCloudProject);
	const projects = useWorkspaceQuery().data ?? [];
	const offering = useCloudOffering();
	const cloudOrgId = offering.org?.id;
	const cloudOrchestrators = cloudEnabled && offering.ready && Boolean(cloudOrgId) && offering.features.includes(ORCHESTRATORS_FEATURE);
	const [step, setStep] = useState<Step>(back.step ?? "meet");
	// Nothing is picked until a tile is clicked, and the click makes the orchestrator.
	const [placement, setPlacement] = useState<Placement>();
	const createLocal = useCreateOrchestratorProject();
	const createCloud = useCreateCloudOrchestrator(cloudOrgId);
	const create = placement === "cloud" ? createCloud : createLocal;
	const backLook = back.look ? parseBotLook(back.look) : undefined;

	const taken = projects.flatMap((project) => [project.name, project.identity?.name ?? ""]).filter(Boolean);
	const defaultName = nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string | undefined>(back.name);
	const [color, setColor] = useState<BotColor>(() => (backLook && isBotColor(backLook.color) ? backLook.color : nextOrchestratorColor(projects.flatMap((project) => (project.identity ? [project.identity.color] : [])))));
	const [character, setCharacter] = useState<BotCharacter>(backLook?.character ?? DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	const shownName = name ?? defaultName;
	const busy = create.isPending;
	// Moving between steps clears the last attempt's error.
	const resetCreate = create.reset;
	useEffect(() => resetCreate(), [step, resetCreate]);

	const session = useCloudSession();
	const [signInStarted, setSignInStarted] = useState(false);
	// Add Project's cloud step takes over, so this pop-up closes for it.
	const toAddProjectCloud = () => {
		close();
		requestCreateCloudProject();
	};
	const pickCloud = () => {
		if (cloudOrchestrators) void submit("cloud");
		else if (session.status !== "authenticated") setStep("signIn");
		// Signed in without orchestrators in Cloud: Add Project's cloud step, as before.
		else toAddProjectCloud();
	};
	// Signed in from the sign-in step: make it in Cloud, or fall back to Add Project's cloud step.
	useEffect(() => {
		if (step !== "signIn" || session.status !== "authenticated" || !offering.ready) return;
		setStep("where");
		setSignInStarted(false);
		if (cloudOrchestrators) void submit("cloud");
		else toAddProjectCloud();
		// oxlint-disable-next-line react-hooks/exhaustive-deps -- runs once, when signing in lands
	}, [step, session.status, offering.ready, cloudOrchestrators]);

	const submit = async (where: Placement) => {
		const value = shownName.trim();
		if (!value || createLocal.isPending || createCloud.isPending) return;
		setPlacement(where);
		try {
			const projectId = await (where === "cloud" ? createCloud : createLocal).mutateAsync({ name: value, color: look });
			// Its repos are asked in the same pop-up before its chat.
			writeBotSetup(projectId, { page: true });
			close();
			void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: projectId } });
		} catch {
			// Shown under the step's action, with nothing picked.
			setPlacement(undefined);
		}
	};
	const error = create.error ? <p role="alert" className="text-sm text-error">{apiErrorMessage(create.error, t("projectBots.create.failed"))}</p> : null;

	return (
		<OnboardingDialog step={step === "meet" ? "meet" : "where"} onBack={step === "where" && !busy ? () => setStep("meet") : undefined} onClose={close}>
				<div key={step} className="flex w-full animate-in fade-in-0 duration-moderate flex-col items-center motion-reduce:animate-none" data-new-orchestrator-onboarding={step}>
					{step === "meet" ? (
						<>
							<p className={cn(REPLY_BUBBLE_CLASS, "text-control")} aria-live="polite">{t("bots.setup.hello", { name: shownName.trim() || "…" })}</p>
							<div className="mt-4.5 w-full">
								<BotCharacterPicker color={look} value={character} onChange={setCharacter} disabled={busy} />
							</div>
							<p className="text-caption tabular-nums text-passive">{t("bots.character.count", { current: BOT_CHARACTERS.indexOf(character) + 1, total: BOT_CHARACTERS.length })}</p>
							<h2 className="mt-5.5 text-heading-sm font-semibold text-foreground">{t("projectBots.create.identityTitle")}</h2>
							<div className="mt-3">
								<BotColorPicker value={color} onChange={setColor} disabled={busy} />
							</div>
							<form
								className="mt-5.5 flex h-14.5 w-full items-center gap-3 rounded-full border border-border bg-input/50 pr-1.5 pl-5 focus-within:border-border-strong"
								onSubmit={(event) => {
									event.preventDefault();
									if (!shownName.trim() || busy) return;
									if (cloudEnabled || cloudLoading) setStep("where");
									else void submit("local");
								}}
							>
								<Input
									aria-label={t("bots.name")}
									value={shownName}
									maxLength={64}
									autoFocus
									disabled={busy}
									onChange={(event) => setName(event.target.value)}
									variant="bare"
									className="flex-1"
								/>
								<Button type="submit" variant="primary" size="lg" shape="pill" disabled={busy || !shownName.trim()}>
									{cloudEnabled || cloudLoading ? t("bots.setup.continue") : t("projectBots.create.submit")}
								</Button>
							</form>
							{error ? <div className="mt-3">{error}</div> : null}
						</>
					) : step === "signIn" ? (
						<>
							<span className="mt-2.5 text-muted-foreground">
								<PlacementArt kind="cloud" size="lg" />
							</span>
							<p className="mt-3.5 max-w-sm text-center text-body text-muted-foreground">{t("createProject.cloudSignInPrompt")}</p>
							<div className="mt-6.5 grid w-full grid-cols-3 gap-2.5">
								<Button
									variant="outline"
									size="lg"
									onClick={() => {
										setStep("where");
										setSignInStarted(false);
									}}
								>
									{t("createProject.backToPlacement")}
								</Button>
								<Button
									variant="primary"
									size="lg"
									className="col-span-2"
									loading={signInStarted}
									loadingLabel={t("cloudSuggest.signingInShort")}
									disabled={session.status === "loading"}
									onClick={() => {
										noteSignInSource("onboarding");
										setSignInStarted(true);
										session.signIn();
									}}
								>
									{t("shell.signInToAOCloud")}
								</Button>
							</div>
							{signInStarted ? <p className="mt-3 text-xs text-muted-foreground" aria-live="polite">{t("cloudSuggest.signingIn")}</p> : null}
						</>
					) : (
						<>
							<h2 className="mt-1 text-center text-heading font-semibold text-foreground">{t("projectBots.create.placementQuestion")}</h2>
							<div role="radiogroup" aria-label={t("projectBots.create.placementQuestion")} className="mt-5.5 grid w-full grid-cols-2 gap-3">
								<PlacementTile
									icon={<PlacementArt kind="local" />}
									label={t("createProject.placementLocal")}
									hint={t("createProject.placementLocalDesc")}
									checked={placement === "local"}
									disabled={busy}
									onSelect={() => void submit("local")}
								/>
								<PlacementTile
									icon={<PlacementArt kind="cloud" />}
									label={t("createProject.placementCloud")}
									hint={t("createProject.placementCloudDesc")}
									checked={placement === "cloud"}
									disabled={busy}
									onSelect={pickCloud}
								/>
							</div>
							{placement === "cloud" ? (
								<p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-muted-foreground" data-new-orchestrator-placement="cloud">
									<CloudMark />
									{t("projectBots.create.cloudPlacement", { org: offering.org?.displayName ?? "" })}
								</p>
							) : null}
							{error ? <div className="mt-3">{error}</div> : null}
						</>
					)}
				</div>
		</OnboardingDialog>
	);
}

/** The New orchestrator pop-up, over whatever page is open, while the store asks for it. */
export function NewOrchestratorDialog() {
	const start = useUiStore((state) => state.newOrchestratorStart);
	// Keyed so Back from a repos step opens a fresh one with that orchestrator's name and look.
	return start ? <NewOrchestratorOnboarding key={JSON.stringify(start)} back={start} /> : null;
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
