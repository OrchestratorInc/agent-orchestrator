import { Cpu } from "@/components/app-icons";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useComputeConnections, useComputeProviders } from "../hooks/useCompute";
import { computeFailureText, computeProviderLabel } from "../lib/compute";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type SessionComputeFact = NonNullable<NonNullable<WorkspaceSession["cloud"]>["compute"]>;
type StartupErrorFact = NonNullable<WorkspaceSession["cloud"]>["startupError"];

/**
 * A session on the org's own compute: its connection's name and provider, and
 * whether the person may open the connection (Settings > Compute is for org
 * owners and admins). Undefined for AO Cloud sessions, a session's other org,
 * or an org without byo_compute.
 */
export function useSessionComputeConnection(orgId: string | undefined, compute: SessionComputeFact | undefined) {
	const offering = useCloudOffering();
	const ours = offering.byoCompute && compute?.kind === "byo" && orgId !== undefined && orgId === offering.org?.id;
	const connections = useComputeConnections(ours);
	const providers = useComputeProviders(ours);
	if (!ours || !compute) return undefined;
	const connection = connections.data?.find((candidate) => candidate.id === compute.connectionId);
	const provider = computeProviderLabel(compute.provider, providers.data);
	return {
		provider,
		label: connection?.label ?? provider,
		connectionLabel: connection?.label,
		canOpen: offering.org?.role === undefined || offering.canManageBilling,
	};
}

/**
 * The session topbar's compute badge: where a session on the org's own
 * compute runs. For an admin it opens the connection in Settings > Compute;
 * for anyone else it is a label. Nothing for AO Cloud sessions.
 */
export function SessionComputeBadge({ orgId, compute, style }: { orgId?: string; compute?: SessionComputeFact; style?: CSSProperties }) {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const connection = useSessionComputeConnection(orgId, compute);
	if (!connection) return null;
	const tooltip = t("compute.badge.runsOn", { label: connection.label, provider: connection.provider });
	const content = (
		<>
			<Cpu className="size-icon-md" aria-hidden="true" />
			<span data-compact-label className="max-w-40 truncate text-xs">{connection.label}</span>
		</>
	);
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex" style={style} data-session-compute="">
					{connection.canOpen ? (
						<Button type="button" size="sm" variant="quiet" data-priority="secondary" aria-label={tooltip}
							onClick={() => openGlobalSettings("compute", connection.connectionLabel ? { focusSetting: connection.connectionLabel } : undefined)}>
							{content}
						</Button>
					) : (
						<span className="inline-flex h-7 items-center gap-1.5 px-2 text-muted-foreground" role="note" aria-label={tooltip} tabIndex={0}>
							{content}
						</span>
					)}
				</span>
			</TooltipTrigger>
			<TooltipContent side="bottom">{tooltip}</TooltipContent>
		</Tooltip>
	);
}

type FailureProps = {
	orgId: string;
	compute: SessionComputeFact | undefined;
	startupError: StartupErrorFact;
};

/** Whose failure a byo session's failed start was, or undefined without byo_compute or an owner. */
function useSessionComputeFailure({ orgId, compute, startupError }: FailureProps) {
	const { t } = useTranslation();
	const offering = useCloudOffering();
	const connection = useSessionComputeConnection(orgId, compute);
	const failure = offering.byoCompute && startupError && compute?.kind === "byo"
		? computeFailureText(t, startupError, compute, connection?.provider ?? computeProviderLabel(compute.provider))
		: undefined;
	if (!failure) return undefined;
	const openConnection = failure.owner === "account" && connection?.canOpen
		? () => useUiStore.getState().openGlobalSettings("compute", connection.connectionLabel ? { focusSetting: connection.connectionLabel } : undefined)
		: undefined;
	return { ...failure, openConnection };
}

/**
 * The failure card's text for a session on the org's own compute: "Your
 * Daytona account refused the start: quota exceeded" in place of the message,
 * or the message with a line saying AO failed and not the account. Without
 * byo_compute or an owner it is just the message (`fallback`).
 */
export function SessionComputeFailure({ fallback, ...props }: FailureProps & { fallback: string }) {
	const failure = useSessionComputeFailure(props);
	return (
		<>
			<p className="text-sm leading-relaxed text-muted-foreground" data-failure-owner={failure?.owner}>
				{failure?.owner === "account" ? failure.text : fallback}
			</p>
			{failure?.owner === "ao" ? <p className="text-xs text-muted-foreground" data-failure-owner-note="">{failure.text}</p> : null}
		</>
	);
}

/** The way from a failure on the customer's own account to its connection (admins). */
export function SessionComputeFailureAction(props: FailureProps) {
	const { t } = useTranslation();
	const failure = useSessionComputeFailure(props);
	if (!failure?.openConnection) return null;
	return (
		<Button type="button" variant="ghost" size="sm" onClick={failure.openConnection} data-open-compute-connection="">
			{t("compute.openConnection")}
		</Button>
	);
}
