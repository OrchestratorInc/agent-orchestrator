import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOffering, type UseCloudOfferingResult } from "../../hooks/useCloudOffering";
import { computeConnectionsQueryKey, useComputeConnections, useComputeProviders } from "../../hooks/useCompute";
import { CloudCpError, type CloudCpComputeConnection } from "../../lib/cloud-cp";
import { cloudMeQueryKey } from "../../lib/cloud-offering";
import { computeConnectionReady, computeProviderLabel } from "../../lib/compute";
import { cn } from "../../lib/utils";
import { isWebApp } from "../../lib/web-app";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { CloudSuggestionsSettingRow } from "../cloud-suggestions/CloudSuggestionsSettingRow";
import { NudgeTipsSettingRow } from "../nudges/Nudges";
import { CloudSkillsRows } from "./CloudSkillsSettings";

/** A menu value naming one of the org's own compute connections (built-in providers are their own names). */
const CONNECTION = "connection:";

/**
 * Where the org's cloud sessions run when a project does not pick a provider,
 * and which provider new projects start on. Every org may run on every provider
 * the deployment offers and picks its default here: an org with the coder
 * capability (WorkOS metadata capabilities=coder) starts on Coder, every other
 * org on Freestyle. An org with bring-your-own compute may also make one of
 * its own compute connections the default, as it would Coder. On a deployment
 * with a single provider and no connection the org sees it, fixed. The control
 * plane stores the choice per org and applies it to every session it places,
 * from the desktop, mobile or `ao spawn`.
 */
export function DefaultCloudSandboxRow() {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <DefaultCloudSandboxRowInner />;
}

/**
 * The Cloud section of General settings, whenever Cloud is on: the switch for
 * cloud suggestions, and for every signed-in cloud user (not only Developer
 * Mode) the org's default sandbox, so admins can reach the choice. The
 * sandbox row appears only when the org has a sandbox to choose: another
 * provider, or one of its own compute connections. An org on a single
 * provider with none (a Coder customer, say) sees the switch alone.
 */
export function DefaultCloudSandboxSection() {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <DefaultCloudSandboxSectionInner />;
}

/**
 * The org's own compute connections the menu may list: with byo_compute, from
 * a control plane that can make one the default (its offering carries
 * defaultComputeConnectionId, null or a connection), and never the read-only
 * Coder entry, which is the built-in Coder provider.
 */
function useDefaultConnections(offering: UseCloudOfferingResult) {
	const listed = offering.byoCompute && offering.defaultComputeConnectionId !== undefined;
	const connections = useComputeConnections(listed);
	const providers = useComputeProviders(listed);
	const own = listed ? (connections.data ?? []).filter((connection) => !connection.readOnly) : [];
	return { connections: own, providers: providers.data };
}

/** The org's plan ended: its own Coder stays its default, though its sessions can't start there, and it may move to another provider. */
function keepsEndedDefault({ providers, defaultProvider }: UseCloudOfferingResult): boolean {
	return defaultProvider !== "" && !providers.includes(defaultProvider);
}

function DefaultCloudSandboxSectionInner() {
	const { t } = useTranslation();
	const offering = useCloudOffering();
	const { connections } = useDefaultConnections(offering);
	const sandboxChoice = (offering.offersProviderChoice || keepsEndedDefault(offering) || connections.length > 0) && Boolean(offering.org?.id);
	return (
		<SettingsSection title={t("settings.cloud")} sectionId="cloudSandbox" grouped>
			{sandboxChoice ? <DefaultCloudSandboxRowInner /> : null}
			{isWebApp ? null : <CloudSuggestionsSettingRow />}
			<NudgeTipsSettingRow />
			<CloudSkillsRows />
		</SettingsSection>
	);
}

function connectionOption(t: TFunction, connection: CloudCpComputeConnection, ready: boolean, providers: Parameters<typeof computeProviderLabel>[1]): SettingsOption<string> {
	const values = { label: connection.label, provider: computeProviderLabel(connection.provider, providers) };
	return {
		value: `${CONNECTION}${connection.id}`,
		label: ready ? t("settings.defaultSandbox.connection", values) : t("settings.defaultSandbox.connectionNotReady", values),
		// One that cannot run sessions yet is listed, so the org sees it, but not chosen.
		disabled: !ready,
	};
}

/**
 * Refusals the control plane words for the person: a connection not ready,
 * own compute no longer offered, or a member who is not an owner or admin.
 */
const WORDED_REFUSALS = new Set(["COMPUTE_CONNECTION_INVALID", "COMPUTE_NOT_PREPARED", "BYO_COMPUTE_DISABLED", "ORG_ADMIN_REQUIRED"]);
/** Refusals that mean the menu is stale (a connection gone, or own compute turned off): it is read again. */
const STALE_REFUSALS = new Set(["BYO_COMPUTE_DISABLED", "not_found"]);

function DefaultCloudSandboxRowInner() {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const offering = useCloudOffering();
	const own = useDefaultConnections(offering);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const orgId = offering.org?.id ?? "";
	if (offering.providers.length === 0 || orgId === "") return null;
	const providers = keepsEndedDefault(offering) ? [offering.defaultProvider, ...offering.providers] : offering.providers;
	const choice = offering.offersProviderChoice || keepsEndedDefault(offering) || own.connections.length > 0;

	const options: SettingsOption<string>[] = [
		...providers.map((provider) => ({
			value: provider,
			label: t(`createProject.sandboxProvider.${provider}`, { defaultValue: provider }),
		})),
		...own.connections.map((connection) => connectionOption(t, connection, computeConnectionReady(connection, own.providers), own.providers)),
	];
	const current = offering.defaultComputeConnectionId
		? `${CONNECTION}${offering.defaultComputeConnectionId}`
		: offering.defaultProvider || offering.providers[0];
	const change = async (value: string) => {
		if (value === current) return;
		setSaving(true);
		setError(null);
		try {
			if (value.startsWith(CONNECTION)) await client.putOrgDefaultComputeConnection(orgId, value.slice(CONNECTION.length));
			else await client.putOrgSandboxProvider(orgId, value);
			await queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
		} catch (cause) {
			if (cause instanceof CloudCpError && cause.code && STALE_REFUSALS.has(cause.code)) {
				void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
				void queryClient.invalidateQueries({ queryKey: computeConnectionsQueryKey });
			}
			setError(cause instanceof CloudCpError && cause.code && WORDED_REFUSALS.has(cause.code) && cause.message
				? cause.message
				: t("settings.defaultSandbox.saveFailed"));
		} finally {
			setSaving(false);
		}
	};
	const note = error ?? (choice && !offering.canManageBilling ? t("settings.defaultSandbox.adminOnly") : null);

	return (
		<div className="flex w-full flex-col">
			<SettingsRow
				className="rounded-none"
				label={t("settings.defaultSandbox.label")}
				description={t(choice ? "settings.defaultSandbox.description" : "settings.defaultSandbox.single")}
			>
				<SettingsOptionMenu
					aria-label={t("settings.defaultSandbox.label")}
					value={current}
					options={options}
					onChange={(value) => void change(value)}
					disabled={saving || !choice || !offering.canManageBilling}
				/>
			</SettingsRow>
			{note ? (
				<p
					role={error ? "alert" : undefined}
					className={cn("px-3 pt-0 pb-4 text-xs leading-relaxed", error ? "text-destructive" : "text-muted-foreground")}
				>
					{note}
				</p>
			) : null}
		</div>
	);
}
