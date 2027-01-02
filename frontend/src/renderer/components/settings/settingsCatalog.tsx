import { BrowserIcon, type AppIcon } from "../icons";
import { Activity, Bell, Bot, CircleHelp, Cpu, CreditCard, Database, Keyboard, Mic, KeyRound, Lock, MousePointerClick, Plug, RefreshCw, Server, Settings2, Slack, Smartphone, SquareTerminal, Users } from "@/components/app-icons";
import { lazy, type ReactNode } from "react";
import type { TFunction } from "i18next";
import type { GlobalSettingsSection, HarnessDiagnosticsRequest } from "../../stores/ui-store";
import { ApiKeysSection } from "./ApiKeysSection";
import { BillingSection } from "./BillingSection";
import { BrowserChromeSection } from "./BrowserChromeSection";
import { BrowserDownloadsSection } from "./BrowserDownloadsSection";
import { BrowserPasswordsSection } from "./BrowserPasswordsSection";
import { BrowserScriptsSection } from "./BrowserScriptsSection";
import { BrowserProfilesSection } from "./BrowserProfilesSection";
import { OtherComputersSection } from "./OtherComputersSection";
import { CoderSettingsSection } from "./CoderSettingsSection";
import { DictationSection } from "./DictationSection";
import { ComputeSettingsSection } from "./ComputeSettingsSection";
import { ComputerUseSection } from "./ComputerUseSection";
import { ConnectMobileContent } from "./ConnectMobileContent";
import { ConnectorsSection } from "./ConnectorsSection";
import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { HarnessSettingsSection } from "./HarnessSettingsSection";
import { KeyboardShortcutsContent } from "./KeyboardShortcutsContent";
import { MobileDevicesSection } from "./MobileDevicesSection";
import { UseTailscaleSection } from "./UseTailscaleSection";
import { NotificationsSection } from "./NotificationsSection";
import { ReportProblemContent } from "./ReportProblemContent";
import { RemoteHostsSettings } from "./RemoteHostsSettings";
import { PersonalSecretsSection } from "./PersonalSecretsSection";
import { PersonalToolSignInsSection } from "./ToolSignInsSection";
import { SettingsSection } from "./SettingsSection";
import { SlackSettings } from "./SlackSection";
import { StorageSection } from "./StorageSection";
import { teamsUnavailable } from "../../hooks/useTeams";
import { TeamsSection } from "./TeamsSection";

/** The memory window's own blocks, loaded only when the page is opened: it
 * samples the machine every two seconds while it is on screen. */
const MemoryDiagnostics = lazy(async () => {
	const module = await import("../SessionMemoryPanel");
	return { default: module.MemoryDiagnostics };
});

const UpdatesSection = lazy(async () => {
	const module = await import("./UpdatesSection");
	return { default: module.UpdatesSection };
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
	/** The org may connect its own Coder, or could on a paid plan: gates the bring-your-own-Coder page. */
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
	/** The control plane keeps write-only secrets for Cloud sessions (offering feature secrets). */
	secrets?: boolean;
	/** The control plane signs Cloud sessions in to command-line tools (offering feature toolSignIns). */
	toolSignIns?: boolean;
	/** The control plane can add orchestrators to Slack (offering feature slack). */
	slack?: boolean;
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
		id: "connectors",
		icon: Plug,
		label: (t) => t("settings.connectors"),
		visible: ({ developerMode }) => developerMode === true,
		render: (_t, titleHidden) => <ConnectorsSection titleHidden={titleHidden} />,
	},
	{
		id: "teams",
		icon: Users,
		label: (t) => t("settings.teams"),
		// Teams share cloud sessions and projects, so they need AO Cloud and an
		// org that can share, like the Share button.
		visible: ({ cloudEnabled, teams }) => cloudEnabled && (teams === "manage" || teams === "member"),
		pageOnly: true,
		render: (_t, titleHidden, { teams }) => <TeamsSection titleHidden={titleHidden} manage={teams === "manage"} />,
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
		id: "apiKeys",
		icon: KeyRound,
		label: (t) => t("settings.apiKeys.title"),
		visible: ({ cloudEnabled, apiKeys, developerMode }) => cloudEnabled && apiKeys === true && developerMode === true,
		render: (_t, titleHidden) => <ApiKeysSection titleHidden={titleHidden} />,
	},
	{
		id: "secrets",
		icon: Lock,
		label: (t) => t("settings.secrets.title"),
		visible: ({ cloudEnabled, secrets }) => cloudEnabled && secrets === true,
		render: (_t, titleHidden) => <PersonalSecretsSection titleHidden={titleHidden} />,
	},
	{
		id: "tools",
		icon: SquareTerminal,
		label: (t) => t("toolSignIn.title"),
		visible: ({ cloudEnabled, toolSignIns }) => cloudEnabled && toolSignIns === true,
		render: (_t, titleHidden) => <PersonalToolSignInsSection titleHidden={titleHidden} />,
	},
	{
		id: "slack",
		icon: Slack,
		label: (t) => t("settings.slack.title"),
		visible: ({ cloudEnabled, slack }) => cloudEnabled && slack === true,
		render: (_t, titleHidden) => <SlackSettings titleHidden={titleHidden} />,
	},
	{
		id: "billing",
		icon: CreditCard,
		label: (t) => t("settings.billing.navLabel"),
		visible: ({ cloudEnabled, selfServeBilling, signedOut }) => cloudEnabled && (selfServeBilling || signedOut === true),
		render: (_t, titleHidden, { singlePage }) => <BillingSection titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "browserProfiles",
		icon: BrowserIcon,
		label: (t) => t("settings.browserProfiles"),
		render: (_t, titleHidden) => (
			<>
				<BrowserProfilesSection titleHidden={titleHidden} />
				<BrowserScriptsSection />
				<BrowserPasswordsSection />
				<BrowserDownloadsSection />
				<BrowserChromeSection />
				<OtherComputersSection kind="browser" />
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
		id: "coder",
		icon: Server,
		label: (t) => t("settings.coder.navLabel"),
		visible: ({ cloudEnabled, customCoder }) => cloudEnabled && customCoder,
		render: (_t, titleHidden, { singlePage }) => <CoderSettingsSection titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "compute",
		icon: Cpu,
		label: (t) => t("settings.compute.navLabel"),
		visible: ({ cloudEnabled, byoCompute }) => cloudEnabled && byoCompute === true,
		// Its section heading (Connections) is not the page title, so it shows on its own page too.
		render: (_t, titleHidden) => <ComputeSettingsSection titleHidden={titleHidden} />,
	},
	{
		id: "remoteHosts",
		icon: Server,
		label: (t) => t("settings.remoteHosts"),
		render: (_t, titleHidden) => <RemoteHostsSettings titleHidden={titleHidden} />,
	},
	{
		id: "mobile",
		icon: Smartphone,
		label: (t) => t("settings.mobile"),
		render: (t, titleHidden) => (
			<>
				<SettingsSection titleHidden={titleHidden} title={t("settings.mobile")} grouped>
					{/* Its own card rows: the pairing content row, then Keep awake. */}
					<ConnectMobileContent active />
				</SettingsSection>
				{/* Its own section (and card) when devices are paired; renders nothing otherwise. */}
				<MobileDevicesSection />
				<UseTailscaleSection />
			</>
		),
	},
	{
		id: "dictation",
		icon: Mic,
		label: (t) => t("settings.dictation"),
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
		id: "storage",
		icon: Database,
		label: (t) => t("settings.storage.title"),
		pageOnly: true,
		render: () => <StorageSection />,
	},
	{
		id: "updates",
		icon: RefreshCw,
		label: (t) => t("settings.updates"),
		render: (_t, titleHidden) => <UpdatesSection titleHidden={titleHidden} />,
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
