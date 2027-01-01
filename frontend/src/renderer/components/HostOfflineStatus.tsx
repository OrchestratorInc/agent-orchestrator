import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCw, WifiOff } from "@/components/app-icons";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { EmptyState } from "./EmptyState";
import { noDragStyle } from "./PageTopbar";
import { formatTimeCompact } from "../lib/format-time";
import { useRemoteHostAnsweredAt } from "../lib/remote-chat-cache";
import { useShellMaybe } from "../lib/shell-context";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { hostConnectionState, hostStatusText, isHostPending, offlineReason, retryWithFeedback } from "../lib/remote-host-offline";

export function useHostRetry(host: RemoteHost | undefined) {
	const shell = useShellMaybe();
	// A dead tunnel refuses within milliseconds; the click still shows it ran,
	// and once it failed the reason shows beside the button.
	const [retrying, setRetrying] = useState(false);
	const [retried, setRetried] = useState(false);
	const mounted = useRef(true);
	useEffect(() => () => { mounted.current = false; }, []);
	useEffect(() => { if (host?.status === "connected" || !host) setRetried(false); }, [host]);
	const retryRemoteHosts = shell?.retryRemoteHosts;
	const retry = async () => {
		if (retrying || !retryRemoteHosts) return;
		setRetrying(true);
		setRetried(false);
		await retryWithFeedback(retryRemoteHosts);
		if (!mounted.current) return;
		setRetrying(false);
		setRetried(true);
	};
	return { retrying, retried, retry, canRetry: Boolean(retryRemoteHosts) };
}

function HostOfflineAction({ host, hostId, label, retry, variant }: { host: RemoteHost | undefined; hostId?: string; label: string; retry: ReturnType<typeof useHostRetry>; variant: "primary" | "secondary" }) {
	const name = label || host?.hostId || hostId;
	const { t } = useTranslation();
	if (host?.status === "connecting" || retry.retrying) return <Button type="button" size="sm" variant={variant} aria-busy="true" disabled>{t("remote.connectingUnnamed")}</Button>;
	if (host?.failureReason === "unauthorized" && !host.unlinked) {
		return <Button type="button" size="sm" variant={variant} onClick={() => useUiStore.getState().openGlobalSettings("remoteHosts", { preserveProject: true })}>{t("remote.pairAgain")}</Button>;
	}
	return (
		<Button type="button" size="sm" variant={variant} aria-label={name ? t("remote.retryHost", { label: name }) : undefined} disabled={!retry.canRetry} onClick={() => void retry.retry()}>
			<RotateCw className="size-icon-sm" aria-hidden="true" />
			{t("remote.retryNow")}
		</Button>
	);
}

export function HostOfflineStatus({ host, hostId, label, updatedAt }: { host: RemoteHost | undefined; hostId?: string; label: string; updatedAt?: number }) {
	const { t } = useTranslation();
	const retry = useHostRetry(host);
	const reason = offlineReason(host, t);
	const state = hostConnectionState(host, useShellMaybe()?.remoteHostsSettled === true);
	const pending = isHostPending(state);
	const showReason = state === "unreachable" || state === "unauthorized" || state === "unlinked" || state === "incompatible" || state === "failed" || (retry.retried && host?.status === "offline");
	return (
		<div className="flex min-w-0 items-center gap-2 text-xs" data-testid="host-offline" role="status" style={noDragStyle}>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className={cn("inline-flex min-w-0 items-center gap-1.5", pending ? "text-muted-foreground" : "shrink-0 text-warning")} tabIndex={0}>
						<WifiOff className="size-icon-sm shrink-0" aria-hidden="true" />
						<span className="truncate">{hostStatusText(state, label, t) || t("remote.notConnected")}</span>
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-72">{reason}{updatedAt ? ` ${t("remote.offlineCopy")}` : ""}</TooltipContent>
			</Tooltip>
			{updatedAt ? <span className="shrink-0 text-muted-foreground">· {t("shell.updatedAt", { time: formatTimeCompact(new Date(updatedAt).toISOString()) })}</span> : null}
			<HostOfflineAction host={host} hostId={hostId} label={label} retry={retry} variant="secondary" />
			{showReason && !retry.retrying ? <span className="min-w-0 truncate text-muted-foreground" data-testid="host-offline-reason" title={reason}>{reason}</span> : null}
		</div>
	);
}

export function HostAwayBanner({ hostId }: { hostId: string }) {
	const host = useShellMaybe()?.remoteHosts?.find((candidate) => candidate.hostId === hostId);
	const lastSeenAt = useRemoteHostAnsweredAt(hostId);
	return (
		<div className="flex shrink-0 items-center border-b border-border bg-surface px-4 py-2">
			<HostOfflineStatus host={host} hostId={hostId} label={host?.label ?? ""} updatedAt={lastSeenAt} />
		</div>
	);
}

/** A host's page with nothing kept from its last visit, while the host is away. */
export function HostReconnectingEmpty({ hostId, description }: { hostId: string; description: string }) {
	const { t } = useTranslation();
	const shell = useShellMaybe();
	const host = shell?.remoteHosts?.find((candidate) => candidate.hostId === hostId);
	const label = host?.label ?? "";
	const retry = useHostRetry(host);
	const state = hostConnectionState(host, shell?.remoteHostsSettled === true);
	return (
		<div className="flex h-full min-h-0 items-center justify-center overflow-y-auto p-6" data-testid="host-reconnecting">
			<EmptyState
				role="status"
				title={hostStatusText(state, label, t) || t("remote.notConnected")}
				description={isHostPending(state) ? description : offlineReason(host, t)}
				actions={<HostOfflineAction host={host} hostId={hostId} label={label} retry={retry} variant="primary" />}
			/>
		</div>
	);
}
