import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { PlugZap } from "lucide-react";
import type { components } from "../../../api/schema";
import { apiClient, apiErrorMessage } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type GatewayConfig = components["schemas"]["ControllersGatewayConfigResponse"];
type GatewayProbeResponse =
	components["schemas"]["ControllersGatewayProbeResponse"];

// hostId scopes the cache per daemon: project settings on a remote host read
// that host's gateway config, while the global Settings section stays local.
export const gatewayConfigQueryKey = (projectId?: string, hostId?: string) =>
	["settings", "gateway", hostId ?? "local", projectId ?? "app"] as const;

// ScopeForm is one scope's three editable keys.
type ScopeForm = { baseUrl: string; token: string; model: string };

// ScopeDraft holds only the fields the user actually edited in one scope's
// editor. Unedited fields stay absent, so they track the latest stored value
// on screen and are omitted from saves: a background refetch that shows a
// newer stored URL is never clobbered by a stale draft.
type ScopeDraft = Partial<ScopeForm>;

function emptyDrafts(): { app: ScopeDraft; project: ScopeDraft } {
	return { app: {}, project: {} };
}

// ProbeOutcome binds a verdict to the exact values that were tested, so a
// stale result can never masquerade as the verdict for edited values.
type ProbeOutcome = {
	scope: "app" | "project";
	baseUrl: string;
	token: string;
	result?: GatewayProbeResponse;
	error?: string;
};

/**
 * Settings screen for Anthropic-compatible gateway providers (any
 * ANTHROPIC_BASE_URL-fronted endpoint). Writes through the same Claude
 * settings files the daemon's resolution chain reads, so a saved entry and a
 * hand-edited file can never disagree. Without a projectId only the app-wide
 * entry is editable; inside a project's settings the project override is,
 * with the app-wide values shown as inherited.
 */
export function GatewayProvidersSection({
	titleHidden,
	projectId,
}: {
	titleHidden?: boolean;
	projectId?: string;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [drafts, setDrafts] = useState(emptyDrafts);
	const [probe, setProbe] = useState<ProbeOutcome | null>(null);

	const configQuery = useQuery({
		queryKey: gatewayConfigQueryKey(projectId),
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/settings/gateway", {
				params: projectId ? { query: { projectId } } : undefined,
			});
			if (error) throw apiErrorException(error);
			return data satisfies GatewayConfig;
		},
	});

	// Editors stay disabled until the stored entry lands: a form typed against
	// the empty default could otherwise send empty strings and delete stored
	// keys on save. Unedited fields then keep following the stored value.
	const loaded = configQuery.isSuccess;
	const config = configQuery.data;

	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: gatewayConfigQueryKey(projectId),
		});

	const save = useMutation({
		mutationFn: async (input: {
			scope: "app" | "project";
			draft: ScopeDraft;
			saved?: components["schemas"]["GatewayScopeValue"];
			clearToken?: boolean;
		}) => {
			const { error } = await apiClient.PUT("/api/v1/settings/gateway", {
				body: {
					scope: input.scope,
					// The project context anchors both scopes' writes: a project page's
					// app-scope save must land in the same config directory that page
					// read from, not in one anchored to the daemon's directory.
					...(projectId ? { projectId } : {}),
					// Keys are tri-state on the backend: omitted (nil) leaves the
					// stored value, an empty string clears it. Only edited keys are
					// sent, so a token rotation can never wipe a stored base URL or
					// model that another writer has since changed.
					...(input.draft.baseUrl !== undefined &&
					input.draft.baseUrl !== (input.saved?.baseUrl ?? "")
						? { baseUrl: input.draft.baseUrl }
						: {}),
					...(input.clearToken || input.draft.token
						? { token: input.clearToken ? "" : input.draft.token }
						: {}),
					...(input.draft.model !== undefined &&
					input.draft.model !== (input.saved?.model ?? "")
						? { model: input.draft.model }
						: {}),
				},
			});
			if (error) throw apiErrorException(error);
		},
		onSuccess: (_result, input) => {
			void refresh();
			// The submitted token was stored; drop it from the draft so Save does
			// not re-send it. A token typed while the request was in flight stays.
			setDrafts((prev) => {
				const draft = prev[input.scope];
				if (!draft || draft.token !== (input.draft.token ?? "")) return prev;
				const next: ScopeDraft = { ...draft, token: "" };
				if (!next.token) delete next.token;
				return { ...prev, [input.scope]: next };
			});
		},
	});

	const runProbe = useMutation({
		mutationFn: async (input: {
			scope: "app" | "project";
			baseUrl: string;
			token: string;
		}) => {
			const { data, error } = await apiClient.POST(
				"/api/v1/settings/gateway/probe",
				{
					body: { baseUrl: input.baseUrl, token: input.token },
				},
			);
			if (error) throw apiErrorException(error);
			return data satisfies GatewayProbeResponse;
		},
		onSuccess: (result, input) => setProbe({ ...input, result }),
		onError: (error: Error, input) =>
			setProbe({ ...input, error: error.message }),
	});

	if (configQuery.isError) {
		return (
			<SettingsSection
				title={t("settings.gateway.title")}
				sectionId="gateway"
				titleHidden={titleHidden}
			>
				<p className="text-caption text-destructive">
					{apiErrorMessage(configQuery.error)}
				</p>
			</SettingsSection>
		);
	}

	const scopeEditor = (scope: "app" | "project") => {
		const saved = config && (scope === "app" ? config.app : config.project);
		const draft = drafts[scope];
		const setDraft = (patch: ScopeDraft) =>
			setDrafts((prev) => ({ ...prev, [scope]: { ...prev[scope], ...patch } }));
		// Dirty counts only the fields the user edited: an untouched field
		// always equals the latest stored value by construction.
		const dirty =
			(draft.baseUrl !== undefined &&
				draft.baseUrl !== (saved?.baseUrl ?? "")) ||
			(draft.model !== undefined && draft.model !== (saved?.model ?? "")) ||
			(draft.token !== undefined && draft.token !== "");
		const shown = (value: string | undefined, stored: string | undefined) =>
			value ?? stored ?? "";
		const matchProbe =
			probe?.scope === scope &&
			probe.baseUrl === shown(draft.baseUrl, saved?.baseUrl) &&
			probe.token === (draft.token ?? "");
		const verdict = matchProbe ? probe.result : undefined;
		const probeError = matchProbe ? probe.error : undefined;
		return (
			<div className="flex flex-col gap-1.5">
				<p className="text-sm font-medium">{t(scope === "app" ? "settings.gateway.appScopeTitle" : "settings.gateway.projectScopeTitle")}</p>
				<p className="text-caption text-settings-muted">{t(scope === "app" ? "settings.gateway.appScopeHint" : "settings.gateway.projectScopeHint")}</p>
				<SettingsRow
					label={t("settings.gateway.baseUrl")}
					description={t("settings.gateway.baseUrlHint")}
				>
					<Input
						className="max-w-96"
						placeholder="https://gateway.example.com"
						aria-label={t("settings.gateway.baseUrl")}
						disabled={!loaded}
						onChange={(event) => setDraft({ baseUrl: event.target.value })}
						value={shown(draft.baseUrl, saved?.baseUrl)}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("settings.gateway.token")}
					description={
						saved?.tokenSet
							? t("settings.gateway.tokenStored")
							: t("settings.gateway.tokenHint")
					}
				>
					<Input
						className="max-w-96"
						type="password"
						autoComplete="off"
						placeholder={saved?.tokenSet ? "••••••••" : undefined}
						aria-label={t("settings.gateway.token")}
						disabled={!loaded}
						onChange={(event) => setDraft({ token: event.target.value })}
						value={draft.token ?? ""}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("settings.gateway.model")}
					description={t("settings.gateway.modelHint")}
				>
					<Input
						className="max-w-96"
						list={`gateway-models-${scope}`}
						placeholder="claude-sonnet-4-5"
						aria-label={t("settings.gateway.model")}
						disabled={!loaded}
						onChange={(event) => setDraft({ model: event.target.value })}
						value={shown(draft.model, saved?.model)}
					/>
					<datalist id={`gateway-models-${scope}`}>
						{(verdict?.models ?? []).map((model) => (
							<option key={model.id} value={model.id}>
								{model.displayName || model.id}
							</option>
						))}
					</datalist>
				</SettingsRow>
				<div className="flex items-center gap-2">
					<Button
						type="button"
						variant="outline"
						disabled={!loaded || !shown(draft.baseUrl, saved?.baseUrl) || !shown(draft.token, undefined) || runProbe.isPending}
						onClick={() => runProbe.mutate({ scope, baseUrl: shown(draft.baseUrl, saved?.baseUrl), token: shown(draft.token, undefined) })}
					>
						<PlugZap aria-hidden="true" className="size-icon-sm" />
						{t("settings.gateway.probe")}
					</Button>
					<Button
						type="button"
						disabled={!loaded || !dirty || save.isPending}
						onClick={() => save.mutate({ scope, draft, saved })}
					>
						{t("settings.gateway.save")}
					</Button>
					{saved?.tokenSet ? (
						<Button
							type="button"
							variant="quiet"
							disabled={!loaded || save.isPending}
							// Token removal is a token-only update: an unsaved URL or model
							// draft is left for the Save button and can neither be stored
							// nor block the removal.
							onClick={() => save.mutate({ scope, draft: { token: "" }, saved, clearToken: true })}
						>
							{t("settings.gateway.tokenClear")}
						</Button>
					) : null}
					{verdict ? (
						<span
							className={
								verdict.state === "valid"
									? "text-caption text-settings-muted"
									: "text-caption text-destructive"
							}
						>
							{verdict.state === "valid"
								? t("settings.gateway.probeOk")
								: verdict.detail || t("settings.gateway.probeFailed")}
						</span>
					) : null}
					{probeError ? (
						<span className="text-caption text-destructive">{probeError}</span>
					) : null}
					{save.isError ? (
						<span className="text-caption text-destructive">
							{apiErrorMessage(save.error)}
						</span>
					) : null}
				</div>
			</div>
		);
	};

	const effective = config?.effective;
	return (
		<SettingsSection
			title={t("settings.gateway.title")}
			sectionId="gateway"
			titleHidden={titleHidden}
		>
			<p className="text-caption text-settings-muted">
				{effective?.source
					? t(
							effective.baseUrl
								? "settings.gateway.effectiveOn"
								: "settings.gateway.effectiveSourceOnly",
							{ baseUrl: effective.baseUrl, source: effective.source },
						)
					: t("settings.gateway.effectiveOff")}
			</p>
			{scopeEditor("app")}
			{projectId ? scopeEditor("project") : null}
		</SettingsSection>
	);
}
