import { Fragment, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { type GlobalSettingsSection as GlobalSettingsPage, type HarnessDiagnosticsRequest, useUiStore } from "../stores/ui-store";
import { globalSettingsItemsFor } from "./settings/settingsCatalog";
import { SettingsPageTitleContext } from "./settings/SettingsSection";

export type GlobalSettingsSection = GlobalSettingsPage | "all";

export function GlobalSettingsForm({
	cloudEnabled = true,
	customCoder = false,
	byoCompute = false,
	orgSecrets = false,
	selfServeBilling = false,
	signedOut = false,
	teams = "none",
	notifications = false,
	apiKeys = false,
	focusAgentId,
	hostId,
	harnessView,
	onHarnessViewChange,
	startLogin,
	showDiagnostics,
	section = "all",
}: {
	cloudEnabled?: boolean;
	/** The org's offering includes coder (SettingsDialog reads useCloudOffering). */
	customCoder?: boolean;
	byoCompute?: boolean;
	/** The org keeps secrets and the person owns or administers it (SettingsDialog reads the offering). */
	orgSecrets?: boolean;
	/** The org is on self-serve billing. */
	selfServeBilling?: boolean;
	/** Not signed in to AO Cloud, so Upgrade shows the plans to sign in for. */
	signedOut?: boolean;
	/** What the Teams page offers (SettingsDialog reads the offering and the person's teams). */
	teams?: "manage" | "member" | "none";
	/** The control plane serves mention alert preferences (SettingsDialog reads them). */
	notifications?: boolean;
	/** Signed in to a Cloud org, where any member makes API keys (SettingsDialog reads the offering). */
	apiKeys?: boolean;
	focusAgentId?: string;
	hostId?: string;
	harnessView?: "local" | "cloud";
	onHarnessViewChange?: (view: "local" | "cloud") => void;
	startLogin?: boolean;
	showDiagnostics?: HarnessDiagnosticsRequest;
	section?: GlobalSettingsSection;
}) {
	const { t } = useTranslation();
	const diagnostics = useUiStore((state) => state.developerMode && state.diagnostics);
	const dictation = useUiStore((state) => state.developerMode && state.dictation);
	const developerMode = useUiStore((state) => state.developerMode);
	const all = section === "all";
	const context = { cloudEnabled, developerMode, diagnostics, dictation, customCoder, byoCompute, orgSecrets, selfServeBilling, signedOut, teams, notifications, apiKeys, focusAgentId, hostId, harnessView, onHarnessViewChange, startLogin, showDiagnostics, singlePage: !all };
	const items = globalSettingsItemsFor(section, context);
	// On a single page the pane's title names it; SettingsSection hides only a
	// heading that would repeat that title, so other section headings show.
	const pageTitle = all ? null : (items[0]?.label(t) ?? null);

	return (
		<SettingsPageTitleContext.Provider value={pageTitle}>
			<div
				aria-label={t("settings.title")}
				className="flex w-full flex-col gap-(--size-settings-section-gap)"
			>
				{items.map((item) => (
					<Fragment key={item.id}>
						<Suspense fallback={null}>{item.render(t, false, context)}</Suspense>
					</Fragment>
				))}
			</div>
		</SettingsPageTitleContext.Provider>
	);
}
