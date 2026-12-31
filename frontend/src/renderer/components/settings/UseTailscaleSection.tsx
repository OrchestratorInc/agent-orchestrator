import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Network, type AppIcon } from "@/components/app-icons";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { isLocalOnly } from "../../lib/local-only";
import { mobileStatusQueryKey } from "../../lib/mobile-status-key";
import { CopyButton } from "../chat/CopyButton";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { fetchMobileStatus } from "./ConnectMobileContent";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
const TAILSCALE_DNS_ADMIN_URL = "https://login.tailscale.com/admin/dns";
const OPERATOR_COMMAND = "sudo tailscale set --operator=$USER";

export type TailscaleFailure = { reason: string; detail: string };

export async function setUseTailscale(enabled: boolean): Promise<TailscaleFailure | null> {
	const { error } = await apiClient.POST("/api/v1/mobile/tailscale", { body: { enabled } });
	const reason = error?.details?.reason;
	if (typeof reason === "string") return { reason, detail: String(error?.details?.detail ?? "") };
	if (error) throw apiErrorException(error);
	return null;
}

export function UseTailscaleSection() {
	const { t } = useTranslation();
	const status = useQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus }).data;
	if (!status) return null;
	return (
		<SettingsSection title={t("settings.advanced")} grouped>
			<UseTailscaleRow icon={Network} />
		</SettingsSection>
	);
}

export function UseTailscaleRow({ icon }: { icon?: AppIcon }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const status = useQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus }).data;

	const change = useMutation({
		mutationFn: setUseTailscale,
		onSettled: () => queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey }),
	});

	const enabled = status?.enabled;
	const wasEnabled = useRef(enabled);
	useEffect(() => {
		const before = wasEnabled.current;
		wasEnabled.current = enabled;
		if (before === false && enabled === true && status?.useTailscale && !change.isPending) change.mutate(true);
	}, [enabled, status?.useTailscale, change]);

	if (!status) return null;

	const localOnly = isLocalOnly();
	const checking = change.isPending && change.variables;
	const failure = change.data ?? null;
	const on = change.isPending ? change.variables : status.useTailscale === true;

	let note: ReactNode = null;
	if (checking) {
		note = (
			<span className="flex items-center gap-1.5">
				<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
				{t("mobile.useTailscale.checking", "Setting up Tailscale…")}
			</span>
		);
	} else if (failure) {
		note = <TailscaleFailureNote failure={failure} onRetry={() => change.mutate(true)} />;
	} else if (change.error instanceof Error) {
		note = <span className="text-error">{change.error.message}</span>;
	} else if (status.useTailscale && !status.enabled) {
		note = t("mobile.useTailscale.saved", "Saved. Starts when you turn on access.");
	} else if (status.useTailscale && status.securePairing?.active) {
		const link = `https://${status.securePairing.host}`;
		note = (
			<span className="flex items-center gap-1">
				{t("mobile.useTailscale.ready", "Reachable at {{link}}", { link })}
				<CopyButton compact size="icon-xs" text={link} label={t("mobile.copyAddress")} copiedLabel={t("mobile.addressCopied")} />
			</span>
		);
	} else if (status.useTailscale) {
		note = (
			<span className="text-warning">
				{t("mobile.useTailscale.stopped", "Tailscale isn't running, so devices can't connect.")}
			</span>
		);
	}

	return (
		<SettingsRow
			icon={icon}
			label={t("mobile.useTailscale.label", "Use Tailscale")}
			data-testid="mobile-use-tailscale"
			description={
				<>
					{t(
						"mobile.useTailscale.help",
						"Keep connections private to your devices on Tailscale.",
					)}
					{note && (
						<span className="mt-1 block" role="status">
							{note}
						</span>
					)}
				</>
			}
		>
			<Switch
				aria-label={t("mobile.useTailscale.label", "Use Tailscale")}
				checked={on}
				disabled={change.isPending || (localOnly && on)}
				onCheckedChange={(next) => change.mutate(next)}
			/>
		</SettingsRow>
	);
}

export function TailscaleFailureNote({ failure, onRetry, children }: { failure: TailscaleFailure; onRetry: () => void; children?: ReactNode }) {
	const { t } = useTranslation();
	const { reason, detail } = failure;
	const message =
		reason === "port_in_use"
			? t("mobile.useTailscale.reason.port_in_use", "Tailscale's HTTPS port is used by another app ({{target}}).", { target: detail })
			: reason === "serve_failed"
				? t("mobile.useTailscale.reason.serve_failed", "Tailscale couldn't start sharing: {{detail}}", { detail })
				: reason === "unreachable"
					? t("mobile.useTailscale.reason.unreachable", "Tailscale is set up, but {{link}} doesn't reach Orchestrator.", { link: detail })
					: t(`mobile.useTailscale.reason.${reason}`, "Tailscale isn't ready on this computer.");
	const fix =
		reason === "not_installed"
			? { label: t("mobile.useTailscale.getTailscale", "Get Tailscale"), run: () => void aoBridge.app.openExternal(TAILSCALE_DOWNLOAD_URL) }
			: reason === "no_magicdns" || reason === "no_certs"
				? { label: t("mobile.useTailscale.openAdmin", "Open Tailscale admin"), run: () => void aoBridge.app.openExternal(TAILSCALE_DNS_ADMIN_URL) }
				: reason === "needs_operator"
					? { label: t("mobile.useTailscale.copyCommand", "Copy command"), run: () => void navigator.clipboard.writeText(OPERATOR_COMMAND).catch(() => undefined) }
					: null;
	return (
		<span className="flex flex-col items-start gap-1.5" data-testid="mobile-use-tailscale-failure">
			<span className="text-warning">
				{t("mobile.useTailscale.failed", "Couldn't turn on Tailscale.")} {message}
				{reason === "needs_operator" && <code className="ml-1 font-mono">{OPERATOR_COMMAND}</code>}
			</span>
			<span className="flex items-center gap-1">
				{fix && (
					<Button type="button" variant="quiet" size="sm" onClick={fix.run}>
						{fix.label}
					</Button>
				)}
				<Button type="button" variant="quiet" size="sm" onClick={onRetry}>
					{t("mobile.useTailscale.tryAgain", "Try again")}
				</Button>
				{children}
			</span>
		</span>
	);
}
