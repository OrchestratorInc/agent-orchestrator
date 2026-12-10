import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCw, WifiOff } from "@/components/app-icons";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { noDragStyle } from "./PageTopbar";
import { formatTimeCompact } from "../lib/format-time";
import { useShellMaybe } from "../lib/shell-context";
import { useUiStore } from "../stores/ui-store";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { offlineReason, retryWithFeedback } from "../lib/remote-host-offline";

export function HostOfflineStatus({ host, label, updatedAt }: { host: RemoteHost | undefined; label: string; updatedAt?: number }) {
	const { t } = useTranslation();
	const shell = useShellMaybe();
	// A dead tunnel refuses within milliseconds; the click still shows it ran,
	// and once it failed the reason shows beside the button.
	const [retrying, setRetrying] = useState(false);
	const [retried, setRetried] = useState(false);
	const mounted = useRef(true);
	useEffect(() => () => { mounted.current = false; }, []);
	useEffect(() => { if (host?.status === "connected" || !host) setRetried(false); }, [host]);
	const retry = async () => {
		if (retrying || !shell?.retryRemoteHosts) return;
		setRetrying(true);
		setRetried(false);
		await retryWithFeedback(shell.retryRemoteHosts);
		if (!mounted.current) return;
		setRetrying(false);
		setRetried(true);
	};
	const reason = offlineReason(host, t);
	const action = host?.status === "connecting" || retrying
		? <Button type="button" size="sm" variant="secondary" aria-busy="true" disabled>{t("terminal.connecting")}</Button>
		: host?.failureReason === "unauthorized"
			? <Button type="button" size="sm" variant="secondary" onClick={() => useUiStore.getState().openGlobalSettings("remoteHosts", { preserveProject: true })}>{t("remote.editHost", { label })}</Button>
			: <Button type="button" size="sm" variant="secondary" aria-label={t("remote.retryHost", { label })} disabled={!shell?.retryRemoteHosts} onClick={() => void retry()}>
				<RotateCw className="size-icon-sm" aria-hidden="true" />
				{t("remote.retry")}
			</Button>;
	return (
		<div className="flex min-w-0 items-center gap-2 text-xs" data-testid="host-offline" role="status" style={noDragStyle}>
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="inline-flex shrink-0 items-center gap-1.5 text-warning" tabIndex={0}>
						<WifiOff className="size-icon-sm" aria-hidden="true" />
						{t("remote.offline")}
					</span>
				</TooltipTrigger>
				<TooltipContent className="max-w-72">{reason}{updatedAt ? ` ${t("remote.offlineCopy")}` : ""}</TooltipContent>
			</Tooltip>
			{updatedAt ? <span className="truncate text-muted-foreground">· {t("shell.updatedAt", { time: formatTimeCompact(new Date(updatedAt).toISOString()) })}</span> : null}
			{action}
			{retried && host?.status === "offline" && !retrying ? <span className="min-w-0 truncate text-muted-foreground" data-testid="host-offline-reason" title={reason}>{reason}</span> : null}
		</div>
	);
}

export function HostAwayBanner({ hostId }: { hostId: string }) {
	const host = useShellMaybe()?.remoteHosts?.find((candidate) => candidate.hostId === hostId);
	return (
		<div className="flex shrink-0 items-center border-b border-border bg-surface px-4 py-2">
			<HostOfflineStatus host={host} label={host?.label ?? hostId} />
		</div>
	);
}
