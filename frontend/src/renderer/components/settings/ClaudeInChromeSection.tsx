import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { apiClient, apiErrorMessage } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { aoBridge } from "../../lib/bridge";
import { usesPreviewWorkspaceData } from "../../lib/preview-mode";
import { type ClaudeInChromeMode, useUpdateClaudeInChrome } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";
import { Loader2 } from "@/components/app-icons";
import { Button } from "../ui/button";
import { HarnessStateText } from "./harness/harness-ui";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type ClaudeInChromeStatus = components["schemas"]["ControllersClaudeInChromeStatusResponse"];

export const claudeInChromeStatusQueryKey = ["settings", "claude-in-chrome"] as const;

/** Where Claude's own page for Claude in Chrome sends people to install it. */
const EXTENSION_URL = "https://claude.ai/chrome";

const previewStatus: ClaudeInChromeStatus = {
	mode: "follow",
	claudeSetting: true,
	enabled: true,
	signIn: "claude",
	progress: { open: 2, restarting: 0, restarted: 0 },
	overrides: [],
};

async function fetchStatus(): Promise<ClaudeInChromeStatus> {
	if (usesPreviewWorkspaceData) return previewStatus;
	const { data, error } = await apiClient.GET("/api/v1/settings/claude-in-chrome");
	if (error || !data) throw apiErrorException(error);
	return data;
}

/**
 * Settings › Claude in Chrome: whether Claude Code chats get Claude in Chrome,
 * what that gives them now, whether Claude's sign-in can use it, and the
 * projects that decide for themselves.
 */
export function ClaudeInChromeSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const openProjectSettings = useUiStore((state) => state.openProjectSettings);
	const status = useQuery({
		queryKey: claudeInChromeStatusQueryKey,
		queryFn: fetchStatus,
		// Restarts land within seconds of a change; follow them while any wait.
		refetchInterval: (query) => ((query.state.data?.progress.restarting ?? 0) > 0 ? 1_500 : 5_000),
	});
	const { update, saving, error } = useUpdateClaudeInChrome(() => void queryClient.invalidateQueries({ queryKey: claudeInChromeStatusQueryKey }));
	const data = status.data;
	const label = t("settings.claudeInChrome.use.label");

	return <>
		<SettingsSection title={t("settings.claudeInChrome.title")} sectionId="claudeInChrome" titleHidden={titleHidden} description={t("settings.claudeInChrome.description")} grouped>
			<SettingsRow
				label={label}
				description={<>
					<span className="block">{t("settings.claudeInChrome.use.description")}</span>
					{data ? <ClaudeInChromeState status={data} /> : null}
					{error ? <span role="alert" className="mt-1 block text-error">{error}</span> : null}
				</>}
			>
				<SettingsOptionMenu<ClaudeInChromeMode>
					aria-label={label}
					value={data?.mode ?? "follow"}
					options={[
						{ value: "follow", label: t("settings.claudeInChrome.follow") },
						{ value: "on", label: t("settings.claudeInChrome.on") },
						{ value: "off", label: t("settings.claudeInChrome.off") },
					]}
					onChange={update}
					disabled={!data || saving}
					triggerClassName="h-8 w-fit"
				/>
			</SettingsRow>
			<SettingsRow label={t("settings.claudeInChrome.signIn.label")} description={t("settings.claudeInChrome.signIn.description")}>
				{data ? <SignInState signIn={data.signIn} /> : null}
			</SettingsRow>
			<SettingsRow label={t("settings.claudeInChrome.extension.label")} description={t("settings.claudeInChrome.extension.description")}>
				<Button type="button" variant="secondary" size="sm" onClick={() => void aoBridge.app.openExternal(EXTENSION_URL)}>
					{t("settings.claudeInChrome.extension.get")}
				</Button>
			</SettingsRow>
			{status.error ? <p role="alert" className="settings-row-bar text-xs text-error">{apiErrorMessage(status.error)}</p> : null}
		</SettingsSection>
		{data && data.overrides.length > 0 ? (
			<SettingsSection title={t("settings.claudeInChrome.overrides.title")} sectionId="claudeInChromeOverrides" description={t("settings.claudeInChrome.overrides.description")} grouped>
				{data.overrides.map((override) => (
					<SettingsRow key={override.projectId} label={override.name}>
						<span className="flex items-center gap-3">
							<HarnessStateText tone={override.on ? "ok" : "off"}>{override.on ? t("settings.claudeInChrome.on") : t("settings.claudeInChrome.off")}</HarnessStateText>
							<Button type="button" variant="quiet" size="sm" onClick={() => openProjectSettings(override.projectId, { section: "environment" })}>
								{t("settings.claudeInChrome.overrides.edit")}
							</Button>
						</span>
					</SettingsRow>
				))}
			</SettingsSection>
		) : null}
	</>;
}


/** What the current choice gives a chat, then how far open chats are in taking it. */
function ClaudeInChromeState({ status }: { status: ClaudeInChromeStatus }) {
	const { t } = useTranslation();
	const state = status.mode === "follow"
		? t(status.claudeSetting ? "settings.claudeInChrome.state.followOn" : "settings.claudeInChrome.state.followOff")
		: t(status.mode === "on" ? "settings.claudeInChrome.state.on" : "settings.claudeInChrome.state.off");
	const { restarting, restarted } = status.progress;
	return <span role="status" className="mt-1.5 flex flex-col gap-1">
		<HarnessStateText tone={status.enabled ? "ok" : "off"}>{state}</HarnessStateText>
		{restarting > 0 ? (
			<span className="inline-flex items-center gap-2 text-xs text-settings-muted">
				<Loader2 className="size-icon-xs animate-spin" aria-hidden="true" />
				{t("settings.claudeInChrome.state.restarting", { count: restarting })}
			</span>
		) : restarted > 0 ? (
			<span className="text-xs text-settings-muted">{t("settings.claudeInChrome.state.restarted", { count: restarted })}</span>
		) : null}
	</span>;
}

function SignInState({ signIn }: { signIn: ClaudeInChromeStatus["signIn"] }) {
	const { t } = useTranslation();
	switch (signIn) {
		case "claude":
			return <HarnessStateText tone="ok">{t("settings.claudeInChrome.signIn.claude")}</HarnessStateText>;
		case "api_key":
			return <HarnessStateText tone="error">{t("settings.claudeInChrome.signIn.apiKey")}</HarnessStateText>;
		case "cloud_provider":
			return <HarnessStateText tone="error">{t("settings.claudeInChrome.signIn.cloud")}</HarnessStateText>;
		case "none":
			return <HarnessStateText tone="error">{t("settings.claudeInChrome.signIn.none")}</HarnessStateText>;
		default:
			return <HarnessStateText tone="off">{t("settings.claudeInChrome.signIn.unknown")}</HarnessStateText>;
	}
}
