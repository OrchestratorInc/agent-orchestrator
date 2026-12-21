import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { apiClient } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsOptionMenu, type SettingsOption } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type EngineConfig = components["schemas"]["ComputerUseEngineConfig"];
type UpdateEngineConfig = components["schemas"]["UpdateComputerUseEngineConfigRequest"];
type MetricsSummary = components["schemas"]["ComputerUseMetricsSummary"];
type PlannerMode = NonNullable<EngineConfig["plannerMode"]>;
type VisionProvider = NonNullable<EngineConfig["provider"]>;

export const computerUseEngineConfigQueryKey = ["computer-use", "config"] as const;
export const computerUseMetricsQueryKey = ["computer-use", "metrics"] as const;

async function fetchEngineConfig(): Promise<EngineConfig | null> {
	if (!apiClient?.GET) return null;
	const { data, error } = await apiClient.GET("/api/v1/computer-use/config");
	if (error || !data) return null;
	return data;
}

async function fetchMetrics(): Promise<MetricsSummary | null> {
	if (!apiClient?.GET) return null;
	const { data, error } = await apiClient.GET("/api/v1/computer-use/metrics");
	if (error || !data) return null;
	return data;
}

export function ComputerUseEngineSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();

	const configQuery = useQuery({
		queryKey: computerUseEngineConfigQueryKey,
		queryFn: fetchEngineConfig,
		retry: false,
	});
	const metricsQuery = useQuery({
		queryKey: computerUseMetricsQueryKey,
		queryFn: fetchMetrics,
		retry: false,
		enabled: Boolean(configQuery.data),
	});

	const updateMutation = useMutation({
		mutationFn: async (patch: UpdateEngineConfig) => {
			const { data, error } = await apiClient.PATCH("/api/v1/computer-use/config", { body: patch });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: (updated) => {
			queryClient.setQueryData(computerUseEngineConfigQueryKey, updated);
		},
	});

	const cfg = configQuery.data;
	const [modelDraft, setModelDraft] = useState("");
	useEffect(() => {
		if (cfg?.model !== undefined) setModelDraft(cfg.model);
	}, [cfg?.model]);

	if (!cfg) return null;

	const plannerOptions: SettingsOption<PlannerMode>[] = [
		{ value: "streaming", label: t("settings.computerUse.engine.mode.streaming") },
		{ value: "baseline", label: t("settings.computerUse.engine.mode.baseline") },
		{ value: "freefall", label: t("settings.computerUse.engine.mode.freefall") },
	];

	const providerOptions: SettingsOption<VisionProvider>[] = [
		{ value: "openai", label: t("settings.computerUse.engine.provider.openai") },
		{ value: "anthropic", label: t("settings.computerUse.engine.provider.anthropic") },
		{ value: "openai_compatible", label: t("settings.computerUse.engine.provider.openai_compatible") },
	];

	const safetyStrict = Boolean(
		cfg.safety.blockCredentialEntry &&
		cfg.safety.blockPurchases &&
		cfg.safety.blockDeletion &&
		cfg.safety.blockSending,
	);

	const commitModel = () => {
		const trimmed = modelDraft.trim();
		if (trimmed && trimmed !== cfg.model) {
			updateMutation.mutate({ model: trimmed });
		}
	};

	const metrics = metricsQuery.data;
	const blockedTotal = (metrics?.safetyBlocked ?? 0) + (metrics?.staleRejected ?? 0) + (metrics?.duplicateRejected ?? 0);

	return (
		<SettingsSection
			title={t("settings.computerUse.engine")}
			description={t("settings.computerUse.engineDescription")}
			sectionId="computerUseEngine"
			titleHidden={titleHidden}
			grouped
		>
			<SettingsRow
				label={t("settings.computerUse.engine.plannerMode")}
				description={t("settings.computerUse.engine.plannerModeDescription")}
			>
				<SettingsOptionMenu
					aria-label={t("settings.computerUse.engine.plannerMode")}
					disabled={updateMutation.isPending}
					options={plannerOptions}
					value={cfg.plannerMode}
					onChange={(plannerMode) => updateMutation.mutate({ plannerMode })}
				/>
			</SettingsRow>

			{cfg.plannerMode !== "freefall" ? (
				<>
					<SettingsRow
						label={t("settings.computerUse.engine.provider")}
						description={
							cfg.hasApiKey ? (
								<span className="text-success">
									{t("settings.computerUse.engine.keyReady", { env: cfg.apiKeyEnv })}
								</span>
							) : (
								<span className="text-warning">
									{t("settings.computerUse.engine.keyMissing", { env: cfg.apiKeyEnv })}
								</span>
							)
						}
					>
						<SettingsOptionMenu
							aria-label={t("settings.computerUse.engine.provider")}
							disabled={updateMutation.isPending}
							options={providerOptions}
							value={cfg.provider}
							onChange={(provider) => updateMutation.mutate({ provider })}
						/>
					</SettingsRow>

					<SettingsRow
						label={t("settings.computerUse.engine.model")}
						description={t("settings.computerUse.engine.providerDescription")}
					>
						<Input
							aria-label={t("settings.computerUse.engine.model")}
							className="w-48"
							disabled={updateMutation.isPending}
							value={modelDraft}
							onBlur={commitModel}
							onChange={(event) => setModelDraft(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.currentTarget.blur();
								}
							}}
						/>
					</SettingsRow>
				</>
			) : null}

			<SettingsRow
				label={t("settings.computerUse.engine.localShortcuts")}
				description={t("settings.computerUse.engine.localShortcutsDescription")}
			>
				<Switch
					aria-label={t("settings.computerUse.engine.localShortcuts")}
					checked={cfg.localShortcuts}
					disabled={updateMutation.isPending}
					onCheckedChange={(localShortcuts) => updateMutation.mutate({ localShortcuts })}
				/>
			</SettingsRow>

			<SettingsRow
				label={t("settings.computerUse.engine.dryRun")}
				description={t("settings.computerUse.engine.dryRunDescription")}
			>
				<Switch
					aria-label={t("settings.computerUse.engine.dryRun")}
					checked={cfg.dryRun}
					disabled={updateMutation.isPending}
					onCheckedChange={(dryRun) => updateMutation.mutate({ dryRun })}
				/>
			</SettingsRow>

			<SettingsRow
				label={t("settings.computerUse.engine.safety")}
				description={t("settings.computerUse.engine.safetyDescription")}
			>
				<Switch
					aria-label={t("settings.computerUse.engine.safety")}
					checked={safetyStrict}
					disabled={updateMutation.isPending}
					onCheckedChange={(enabled) =>
						updateMutation.mutate({
							safety: {
								blockSending: enabled,
								blockPurchases: enabled,
								blockDeletion: enabled,
								blockCredentialEntry: enabled,
							},
						})
					}
				/>
			</SettingsRow>

			<SettingsRow
				label={t("settings.computerUse.engine.metrics")}
				description={
					metrics && metrics.totalRequests > 0 ? (
						<span className="tabular-nums">
							{t("settings.computerUse.engine.metricsSummary", {
								p50: metrics.p50Ms,
								p95: metrics.p95Ms,
								shortcuts: metrics.localShortcutCount,
								blocked: blockedTotal,
							})}
						</span>
					) : (
						t("settings.computerUse.engine.metricsEmpty")
					)
				}
			>
				<span className="text-xs tabular-nums text-passive">
					{metrics?.totalRequests ?? 0}
				</span>
			</SettingsRow>

			{updateMutation.isError ? (
				<div className="settings-content-row">
					<p role="alert" className="text-xs text-destructive">
						{updateMutation.error instanceof Error ? updateMutation.error.message : String(updateMutation.error)}
					</p>
				</div>
			) : null}
		</SettingsSection>
	);
}
