import { BrowserIcon, type AppIcon } from "../icons";
import { Activity, Bell, Bot, CircleHelp, Keyboard, Mic, MousePointerClick, Settings2 } from "@/components/app-icons";
import { lazy, type ReactNode } from "react";
import type { TFunction } from "i18next";
import type { GlobalSettingsSection, HarnessDiagnosticsRequest } from "../../stores/ui-store";
import { BrowserChromeSection } from "./BrowserChromeSection";
import { BrowserDownloadsSection } from "./BrowserDownloadsSection";
import { BrowserPasswordsSection } from "./BrowserPasswordsSection";
import { BrowserProfilesSection } from "./BrowserProfilesSection";
import { DictationSection } from "./DictationSection";
import { ComputerUseSection } from "./ComputerUseSection";
import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { HarnessSettingsSection } from "./HarnessSettingsSection";
import { KeyboardShortcutsContent } from "./KeyboardShortcutsContent";
import { NotificationsSection } from "./NotificationsSection";
import { ReportProblemContent } from "./ReportProblemContent";
import { SettingsSection } from "./SettingsSection";
import { teamsUnavailable } from "../../hooks/useTeams";

/** The memory window's own blocks, loaded only when the page is opened: it
 * samples the machine every two seconds while it is on screen. */
const MemoryDiagnostics = lazy(async () => {
	const module = await import("../SessionMemoryPanel");
	return { default: module.MemoryDiagnostics };
});

/** What Settings › Teams offers; see `teams` below. */
export type TeamsPage = "manage" | "member" | "none";

/**
 * Teams in a workspace that can share; only the person's teams in other
 * workspaces where it can't; nothing until their teams are known (so the
 * rail never shows an item that then goes away) or against a control plane
 * from before teams.
 */
export function teamsPageFor({ share, orgId, mine }: {
	share: boolean;
	orgId: string | undefined;
	mine: { isPending: boolean; error: unknown; data?: Array<{ orgId: string }> };
}): TeamsPage {
	if (mine.isPending || teamsUnavailable(mine.error)) return "none";
	if (share) return "manage";
	return (mine.data ?? []).some((team) => team.orgId !== orgId) ? "member" : "none";
}

type CatalogContext = {
	cloudEnabled: boolean;
	developerMode?: boolean;
	/** Developer mode with the Diagnostics toggle on — gates the memory and CPU page. */
	diagnostics: boolean;
	/** Developer mode with the Dictation toggle on — gates the Dictation settings page. */
	dictation?: boolean;
	/** The org holds the coder capability: gates the bring-your-own-Coder page. */
	customCoder: boolean;
	/**
	 * The offering lists byo_compute and the person administers the org: gates
	 * the Compute page (bring-your-own compute connections).
	 */
	byoCompute?: boolean;
	/** The org is on self-serve billing: gates the Upgrade (plans and usage) page. */
	selfServeBilling: boolean;
	/** Not signed in to AO Cloud: Upgrade shows the plans to sign in for. */
	signedOut?: boolean;
	/**
	 * Teams: "manage" in a workspace with sharing on, "member" when it is off
	 * but the person is in teams of other workspaces (to see or leave them),
	 * "none" otherwise (also against a control plane from before teams).
	 */
	teams?: TeamsPage;
	/** The control plane has mentions and answered with the person's alert preferences. */
	notifications?: boolean;
	/** The person may make API keys in the signed-in org. */
	apiKeys?: boolean;
	focusAgentId?: string;
	hostId?: string;
	harnessView?: "local" | "cloud";
	onHarnessViewChange?: (view: "local" | "cloud") => void;
	startLogin?: boolean;
	showDiagnostics?: HarnessDiagnosticsRequest;
	/** One page is shown, under its own title: a first heading that only
	 * rewords that title ("Keyboard shortcuts" on Shortcuts) is hidden. */
	singlePage?: boolean;
};

export type SettingsCatalogItem = {
	id: GlobalSettingsSection;
	icon: AppIcon;
	label: (t: TFunction) => string;
	visible?: (context: CatalogContext) => boolean;
	/** Left out of the single-page "all" view; it has its own page in the nav.
	 * Diagnostics is a live monitor, not a preference: rendering it inside the
	 * whole-settings page would sample the machine whenever settings opens. */
	pageOnly?: boolean;
	render: (t: TFunction, titleHidden: boolean, context: CatalogContext) => ReactNode;
};

const globalSettingsCatalog: SettingsCatalogItem[] = [
	{
		id: "general",
		icon: Settings2,
		label: (t) => t("settings.general"),
		render: (_t, titleHidden) => <GeneralSettingsSection titleHidden={titleHidden} />,
	},
	{
		id: "harness",
		icon: Bot,
		label: (t) => t("settings.harness"),
		render: (_t, titleHidden, { focusAgentId, hostId, harnessView, onHarnessViewChange, startLogin, showDiagnostics }) => <HarnessSettingsSection focusAgentId={focusAgentId} {...(hostId ? { hostId } : {})} {...(harnessView ? { initialView: harnessView } : {})} {...(onHarnessViewChange ? { onViewChange: onHarnessViewChange } : {})} {...(startLogin ? { startLogin } : {})} {...(showDiagnostics ? { showDiagnostics } : {})} titleHidden={titleHidden} />,
	},
	{
		id: "notifications",
		icon: Bell,
		label: (t) => t("settings.notifications"),
		// Always listed: this computer's notifications live here. The mention
		// switches join them once a control plane with mentions answered.
		render: (_t, titleHidden) => <NotificationsSection titleHidden={titleHidden} />,
	},
	{
		id: "browserProfiles",
		icon: BrowserIcon,
		label: (t) => t("settings.browserProfiles"),
		render: (_t, titleHidden) => (
			<>
				<BrowserProfilesSection titleHidden={titleHidden} />
				<BrowserPasswordsSection />
				<BrowserDownloadsSection />
				<BrowserChromeSection />

			</>
		),
	},
	{
		id: "computerUse",
		icon: MousePointerClick,
		label: (t) => t("settings.computerUse"),
		render: (_t, titleHidden) => <ComputerUseSection titleHidden={titleHidden} />,
	},
	{
		id: "dictation",
		icon: Mic,
		label: (t) => t("settings.dictation"),
		visible: ({ dictation }) => Boolean(dictation),
		render: (_t, titleHidden) => <DictationSection titleHidden={titleHidden} />,
	},
	{
		id: "shortcuts",
		icon: Keyboard,
		label: (t) => t("settings.shortcuts"),
		render: (_t, titleHidden, { singlePage }) => <KeyboardShortcutsContent active bounded={Boolean(singlePage)} titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "diagnostics",
		icon: Activity,
		label: (t) => t("settings.diagnostics"),
		pageOnly: true,
		visible: ({ diagnostics }) => diagnostics,
		render: (t, titleHidden) => (
			<SettingsSection titleHidden={titleHidden} title={t("settings.diagnostics")}>
				<MemoryDiagnostics />
			</SettingsSection>
		),
	},
	{
		id: "help",
		icon: CircleHelp,
		label: (t) => t("settings.help"),
		render: (t, titleHidden) => (
			<SettingsSection titleHidden={titleHidden} title={t("settings.reportProblem")} grouped>
				<div className="settings-content-row">
					<ReportProblemContent active />
				</div>
			</SettingsSection>
		),
	},
];

export function visibleGlobalSettings(context: CatalogContext): SettingsCatalogItem[] {
	return globalSettingsCatalog.filter((item) => item.visible?.(context) ?? true);
}

export function globalSettingsItem(section: GlobalSettingsSection, context: CatalogContext): SettingsCatalogItem {
	return visibleGlobalSettings(context).find((item) => item.id === section) ?? globalSettingsCatalog[0];
}

export function globalSettingsItemsFor(section: GlobalSettingsSection | "all", context: CatalogContext): SettingsCatalogItem[] {
	return section === "all"
		? visibleGlobalSettings(context).filter((item) => !item.pageOnly)
		: [globalSettingsItem(section, context)];
}
