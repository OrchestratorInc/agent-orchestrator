import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Laptop } from "@/components/app-icons";
import { useCloudGate } from "../hooks/useCloudGate";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { STANDALONE_AGENTS_FEATURE } from "../lib/cloud-offering";
import { useCloudSession } from "../lib/cloud-session";
import { centeredOnboardingDialogClass } from "../lib/onboarding-ui";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { CloseButton } from "./ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Pressable } from "./ui/pressable";

/** How long a request waits for Cloud to say whether it starts standalone agents. */
export const STANDALONE_PLACEMENT_WAIT_MS = 4000;

/**
 * Whether this machine's Cloud workspace starts standalone agents: Cloud is on,
 * the person is signed in with an organization, and its offering lists them.
 * `pending` while that is not known yet: the Cloud setting, the sign-in, the
 * organization or the offering is still loading. Signed out, with Cloud off, or
 * once the offering answers without them, it is neither.
 */
export function useCloudStandaloneAgents(enabled = true): { offered: boolean; pending: boolean } {
	const gate = useCloudGate(enabled);
	const { status } = useCloudSession();
	const { isLoading: orgLoading } = useCloudOrg(enabled);
	const offering = useCloudOffering(enabled);
	const offered = enabled && gate.cloudEnabled && offering.ready && Boolean(offering.org) &&
		offering.features.includes(STANDALONE_AGENTS_FEATURE);
	const pending = enabled && !offered && (gate.loading ||
		(gate.cloudEnabled && (status === "loading" || (offering.ready && (orgLoading || offering.isLoading)))));
	return { offered, pending };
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
	const { offered: cloudOffered, pending: cloudPending } = useCloudStandaloneAgents();
	const [open, setOpen] = useState(false);
	// The request waiting for Cloud to answer, and whether its wait ran out.
	const waiting = useRef<{ nonce: number; expired: boolean; timer?: ReturnType<typeof setTimeout> } | null>(null);
	const [waitExpired, setWaitExpired] = useState(0);
	useEffect(() => () => clearTimeout(waiting.current?.timer), []);

	useEffect(() => {
		if (!request || request.nonce === lastNonce.current) return;
		// A request made before Cloud has said whether it starts standalone agents
		// (right after start-up) waits for it, so the choice is still offered; a
		// wait that runs out starts a local agent. Cloud never runs on a remote
		// machine, so its scratchpad never waits.
		if (!request.hostId && !cloudOffered && cloudPending) {
			if (waiting.current?.nonce !== request.nonce) {
				clearTimeout(waiting.current?.timer);
				const nonce = request.nonce;
				const wait: { nonce: number; expired: boolean; timer?: ReturnType<typeof setTimeout> } = { nonce, expired: false };
				wait.timer = setTimeout(() => {
					wait.expired = true;
					setWaitExpired(nonce);
				}, STANDALONE_PLACEMENT_WAIT_MS);
				waiting.current = wait;
			}
			if (!waiting.current.expired) return;
		}
		clearTimeout(waiting.current?.timer);
		waiting.current = null;
		lastNonce.current = request.nonce;
		if (request.hostId || !cloudOffered) {
			requestNewTask(STANDALONE_WORKSPACE_ID, request.hostId);
			return;
		}
		setOpen(true);
	}, [cloudOffered, cloudPending, request, requestNewTask, waitExpired]);

	const choose = (projectId: string) => {
		setOpen(false);
		requestNewTask(projectId);
	};
	const tile = (key: string, icon: ReactNode, label: string, hint: string, onClick: () => void) => (
		<Pressable
			key={key}
			data-testid={`standalone-placement-${key}`}
			className="group flex flex-col items-start gap-5 rounded-lg bg-interactive-hover p-4 hover:bg-interactive-active focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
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
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent className={centeredOnboardingDialogClass} showCloseButton={false}>
				<DialogClose asChild>
					<CloseButton floating aria-label={t("common.close")} />
				</DialogClose>
				<DialogTitle className="px-4 pr-12 pt-3 text-balance text-dialog-title font-semibold text-foreground">{t("home.newStandaloneAgent")}</DialogTitle>
				<DialogDescription className="px-4 pr-12 pt-1 text-pretty text-control leading-5 text-muted-foreground">{t("standalone.placement.question")}</DialogDescription>
				<div className="grid grid-cols-2 gap-3 px-4 pb-4 pt-4">
					{tile("local", <Laptop className="size-6" aria-hidden="true" />, t("createProject.placementLocal"), t("standalone.placement.localDesc"), () => choose(STANDALONE_WORKSPACE_ID))}
					{tile("cloud", <Cloud className="size-6" aria-hidden="true" />, t("createProject.placementCloud"), t("standalone.placement.cloudDesc"), () => choose(CLOUD_STANDALONE_WORKSPACE_ID))}
				</div>
			</DialogContent>
		</Dialog>
	);
}
