import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Laptop } from "@/components/app-icons";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { STANDALONE_AGENTS_FEATURE } from "../lib/cloud-offering";
import {
	onboardingPanelClass,
	onboardingPanelDescriptionClass,
	onboardingPanelTitleClass,
} from "../lib/onboarding-ui";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { CloseButton } from "./ui/close-button";
import { Pressable } from "./ui/pressable";

/**
 * Whether this machine's Cloud workspace starts standalone agents: Cloud is on,
 * the person is signed in with an organization, and its offering lists them.
 * Signed out, with Cloud off, or before the offering answers, it does not.
 */
export function useCloudStandaloneAgentsOffered(enabled = true): boolean {
	const gate = useCloudGate(enabled);
	const offering = useCloudOffering(enabled);
	return enabled && gate.cloudEnabled && offering.ready && Boolean(offering.org) &&
		offering.features.includes(STANDALONE_AGENTS_FEATURE);
}

// Every "Start a standalone agent" entry point raises the ui-store
// `standaloneAgentRequest` signal. Where Cloud starts standalone agents, this
// asks Local or Cloud, as adding a project does; otherwise (signed out, Cloud
// off, the offering lacks them, or a remote machine's scratchpad) it starts a
// local one at once. Either way the new chat page takes it from there.
export function StandaloneAgentPlacement() {
	const { t } = useTranslation();
	const request = useUiStore((state) => state.standaloneAgentRequest);
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const lastNonce = useRef(request?.nonce ?? 0);
	const cloudOffered = useCloudStandaloneAgentsOffered();
	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!request || request.nonce === lastNonce.current) return;
		lastNonce.current = request.nonce;
		// Cloud never runs on a remote machine, so its scratchpad stays local.
		if (request.hostId || !cloudOffered) {
			requestNewTask(STANDALONE_WORKSPACE_ID, request.hostId);
			return;
		}
		setOpen(true);
	}, [cloudOffered, request, requestNewTask]);

	const choose = (projectId: string) => {
		setOpen(false);
		requestNewTask(projectId);
	};
	const tile = (key: string, icon: ReactNode, label: string, hint: string, onClick: () => void) => (
		<Pressable
			key={key}
			data-testid={`standalone-placement-${key}`}
			className="group flex flex-col items-start gap-5 rounded-lg bg-interactive-hover p-4 hover:bg-interactive-active"
			aria-label={label}
			onClick={onClick}
		>
			<span className="flex shrink-0 text-muted-foreground group-hover:text-foreground">{icon}</span>
			<span className="min-w-0">
				<span className="block text-body font-medium text-foreground">{label}</span>
				<span className="mt-1 block text-pretty text-label leading-5 text-muted-foreground">{hint}</span>
			</span>
		</Pressable>
	);

	return (
		<Dialog.Root open={open} onOpenChange={setOpen}>
			<Dialog.Portal>
				<Dialog.Overlay className="dialog-overlay data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out" />
				<Dialog.Content
					className={cn(
						"fixed left-1/2 top-1/2 z-overlay w-[min(560px,calc(100vw-24px))] -translate-x-1/2 -translate-y-1/2 border-0 bg-transparent p-0 shadow-none outline-none",
						"data-[state=open]:animate-modal-in data-[state=closed]:animate-modal-out motion-reduce:animate-none",
					)}
				>
					<div className={onboardingPanelClass}>
						<Dialog.Title className={cn(onboardingPanelTitleClass, "pr-12")}>{t("home.newStandaloneAgent")}</Dialog.Title>
						<Dialog.Description className={onboardingPanelDescriptionClass}>{t("standalone.placement.question")}</Dialog.Description>
						<div className="grid grid-cols-2 gap-3 px-4 pb-4">
							{tile("local", <Laptop className="size-6" aria-hidden="true" />, t("createProject.placementLocal"), t("standalone.placement.localDesc"), () => choose(STANDALONE_WORKSPACE_ID))}
							{tile("cloud", <Cloud className="size-6" aria-hidden="true" />, t("createProject.placementCloud"), t("standalone.placement.cloudDesc"), () => choose(CLOUD_STANDALONE_WORKSPACE_ID))}
						</div>
						<CloseButton className="absolute right-3 top-3" aria-label={t("common.close")} onClick={() => setOpen(false)} />
					</div>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
