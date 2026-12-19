import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, Cloud, Laptop } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { useCreateCloudOrchestrator, useCreateOrchestratorProject } from "../../hooks/useProjectBot";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { apiErrorMessage } from "../../lib/api-client";
import { type BotCharacter, type BotColor, DEFAULT_BOT_CHARACTER, botLookToken, parseBotLook } from "../../lib/bot-palette";
import { ORCHESTRATORS_FEATURE } from "../../lib/cloud-offering";
import { LOCAL_HOST } from "../../lib/hosts";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { onboardingPanelDescriptionClass, onboardingPanelTitleClass } from "../../lib/onboarding-ui";
import { useUiStore } from "../../stores/ui-store";
import { BotIdentityContent } from "../bots/BotIdentityContent";
import { CloudMark } from "../CloudMark";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Label } from "../ui/label";
import { Pressable } from "../ui/pressable";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";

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
 * Orchestrator-owned root; with self-hosted machines saved, the same step picks
 * which machine it runs on. Cloud does the same in Orchestrator Cloud, where
 * the control plane offers orchestrators: a private orchestrator with no repo
 * yet, opened on the same setup question; elsewhere it continues into Add
 * Project's cloud step, as in V1. Without Cloud, it opens on the look and name.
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
	const localProjects = useWorkspaceQuery().data ?? [];
	const remoteProjects = useRemoteWorkspaces().data ?? [];
	const projects = [...localProjects, ...remoteProjects];
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const [hostId, setHostId] = useState<string>();
	const hostReady = !hostId || hosts.some((host) => host.hostId === hostId && host.status === "connected");
	const offering = useCloudOffering();
	const cloudOrgId = offering.org?.id;
	const cloudOrchestrators = cloudEnabled && offering.ready && Boolean(cloudOrgId) && offering.features.includes(ORCHESTRATORS_FEATURE);
	const [placement, setPlacement] = useState<"local" | "cloud">("local");
	const createLocal = useCreateOrchestratorProject(hostId);
	const createCloud = useCreateCloudOrchestrator(cloudOrgId);
	const create = placement === "cloud" ? createCloud : createLocal;
	const [step, setStep] = useState<Step | undefined>(undefined);
	useEffect(() => {
		if (!step && !cloudLoading) setStep(cloudEnabled ? "placement" : "identity");
	}, [cloudEnabled, cloudLoading, step]);

	const taken = projects.flatMap((project) => [project.name, project.identity?.name ?? ""]).filter(Boolean);
	const defaultName = nextOrchestratorName(taken, (n) => t("projectBots.create.defaultName", { n }));
	const [name, setName] = useState<string>();
	const [color, setColor] = useState<BotColor>(() => nextOrchestratorColor(projects.flatMap((project) => (project.identity ? [project.identity.color] : []))));
	const [character, setCharacter] = useState<BotCharacter>(DEFAULT_BOT_CHARACTER);
	const look = botLookToken(color, character);
	const shownName = name ?? defaultName;

	const submit = async () => {
		const value = shownName.trim();
		if (!value || create.isPending || (placement === "local" && !hostReady)) return;
		try {
			const projectId = await create.mutateAsync({ name: value, color: look });
			onClose();
			void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: projectId }, search: placement === "local" && hostId ? { host: hostId } : {} });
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
						label={hosts.length > 0 ? t("createProject.placementMachines") : t("createProject.placementLocal")}
						hint={hosts.length > 0 ? t("createProject.placementMachinesDesc") : t("createProject.placementLocalDesc")}
						onClick={() => {
							setPlacement("local");
							setStep("identity");
						}}
					/>
					<Tile
						icon={<Cloud className="size-icon-display" aria-hidden="true" />}
						label={t("createProject.placementCloud")}
						hint={t("createProject.placementCloudDesc")}
						onClick={() => {
							if (cloudOrchestrators) {
								setPlacement("cloud");
								setStep("identity");
								return;
							}
							onClose();
							requestCreateCloudProject();
						}}
					/>
				</div>
			</DialogContent>
		);
	}
	return (
		<BotIdentityContent
			title={t("projectBots.create.identityTitle")}
			name={shownName}
			onNameChange={setName}
			color={color}
			onColorChange={setColor}
			character={character}
			onCharacterChange={setCharacter}
			submitLabel={t("projectBots.create.submit")}
			submitDisabled={placement === "local" && !hostReady}
			busy={create.isPending}
			error={create.error ? apiErrorMessage(create.error, t("projectBots.create.failed")) : undefined}
			onSubmit={() => void submit()}
			onClose={onClose}
			footer={placement === "cloud" ? (
				<p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground" data-new-orchestrator-placement="cloud">
					<CloudMark />
					{t("projectBots.create.cloudPlacement", { org: offering.org?.displayName ?? "" })}
				</p>
			) : hosts.length > 0 || hostId ? (
				<div className="flex items-center justify-between gap-3">
					<Label htmlFor="new-orchestrator-machine">{t("createProject.machine")}</Label>
					<Select value={hostId ?? LOCAL_HOST} disabled={create.isPending} onValueChange={(value) => setHostId(value === LOCAL_HOST ? undefined : value)}>
						<SelectTrigger id="new-orchestrator-machine" className="max-w-[65%]"><SelectValue /></SelectTrigger>
						<SelectContent position="popper" side="bottom" align="end" sideOffset={4}>
							<SelectItem value={LOCAL_HOST}>{t("settings.harness.thisComputer")}</SelectItem>
							{hosts.map((host) => <SelectItem key={host.hostId} value={host.hostId} disabled={host.status !== "connected"}>{host.label}</SelectItem>)}
						</SelectContent>
					</Select>
				</div>
			) : null}
			leading={cloudEnabled ? (
				<Button type="button" variant="ghost" size="icon" className="absolute left-2.5 top-2.5" aria-label={t("createProject.backToPlacement")} onClick={() => setStep("placement")}>
					<ChevronRight className="size-icon-md rotate-180" aria-hidden="true" />
				</Button>
			) : null}
		/>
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
