import { BrowserApprovalsSection } from "./BrowserApprovalsSection";
import { BrowserIcon, type AppIcon } from "../icons";
import { Activity, Bell, Bot, CircleHelp, CreditCard, FlaskConical, Keyboard, MousePointerClick, Paintbrush, Plug, RefreshCw, Server, Settings2, Smartphone, Users } from "@/components/app-icons";
import { lazy, type ReactNode } from "react";
import type { TFunction } from "i18next";
import type { GlobalSettingsSection, HarnessDiagnosticsRequest } from "../../stores/ui-store";
import { AppearanceSettingsSection } from "./AppearanceSettingsSection";
import { BillingSection } from "./BillingSection";
import { BrowserChromeSection } from "./BrowserChromeSection";
import { BrowserDownloadsSection } from "./BrowserDownloadsSection";
import { BrowserPasswordsSection } from "./BrowserPasswordsSection";
import { BrowserProfilesSection } from "./BrowserProfilesSection";
import { CoderSettingsSection } from "./CoderSettingsSection";
import { ComputerUseSection } from "./ComputerUseSection";
import { ConnectMobileContent } from "./ConnectMobileContent";
import { ConnectorsSection } from "./ConnectorsSection";
import { ExperimentalSettingsSection } from "./ExperimentalSettingsSection";
import { GeneralSettingsSection } from "./GeneralSettingsSection";
import { HarnessSettingsSection } from "./HarnessSettingsSection";
import { KeyboardShortcutsContent } from "./KeyboardShortcutsContent";
import { MobileDevicesSection } from "./MobileDevicesSection";
import { NotificationsSection } from "./NotificationsSection";
import { ReportProblemContent } from "./ReportProblemContent";
import { RemoteHostsSettings } from "./RemoteHostsSettings";
import { SettingsSection } from "./SettingsSection";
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
	/** The org holds the coder capability: gates the bring-your-own-Coder page. */
	customCoder: boolean;
	/** The org is on self-serve billing: gates the Upgrade (plans and usage) page. */
	selfServeBilling: boolean;
	/**
	 * Teams: "manage" in a workspace with sharing on, "member" when it is off
	 * but the person is in teams of other workspaces (to see or leave them),
	 * "none" otherwise (also against a control plane from before teams).
	 */
	teams?: TeamsPage;
	/** The control plane has mentions and answered with the person's alert preferences. */
	notifications?: boolean;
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

export type SettingsNavGroup = "preferences" | "workspace" | "organization" | "system";

const NAV_GROUP_KEYS: Record<SettingsNavGroup, "settings.navGroup.preferences" | "settings.navGroup.workspace" | "settings.navGroup.organization" | "settings.navGroup.system"> = {
	preferences: "settings.navGroup.preferences",
	workspace: "settings.navGroup.workspace",
	organization: "settings.navGroup.organization",
	system: "settings.navGroup.system",
};

export function settingsNavGroupLabel(group: SettingsNavGroup, t: TFunction): string | undefined {
	if (group === "preferences") return undefined;
	return t(NAV_GROUP_KEYS[group]);
}

export type SettingsCatalogItem = {
	id: GlobalSettingsSection;
	icon: AppIcon;
	group: SettingsNavGroup;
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
		group: "preferences",
		label: (t) => t("settings.general"),
		render: (_t, titleHidden) => <GeneralSettingsSection titleHidden={titleHidden} />,
	},
	{
		id: "appearance",
		icon: Paintbrush,
		group: "preferences",
		label: (t) => t("settings.appearance"),
		render: (_t, titleHidden) => <AppearanceSettingsSection titleHidden={titleHidden} />,
	},
	{
		id: "harness",
		icon: Bot,
		group: "preferences",
		label: (t) => t("settings.harness"),
		render: (_t, titleHidden, { focusAgentId, hostId, harnessView, onHarnessViewChange, startLogin, showDiagnostics }) => <HarnessSettingsSection focusAgentId={focusAgentId} {...(hostId ? { hostId } : {})} {...(harnessView ? { initialView: harnessView } : {})} {...(onHarnessViewChange ? { onViewChange: onHarnessViewChange } : {})} {...(startLogin ? { startLogin } : {})} {...(showDiagnostics ? { showDiagnostics } : {})} titleHidden={titleHidden} />,
	},
	{
		id: "shortcuts",
		icon: Keyboard,
		group: "preferences",
		label: (t) => t("settings.shortcuts"),
		render: (_t, titleHidden, { singlePage }) => <KeyboardShortcutsContent active bounded={Boolean(singlePage)} titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "notifications",
		icon: Bell,
		group: "preferences",
		label: (t) => t("settings.notifications"),
		// Mention alerts: signed in, against a control plane that has mentions
		// (one from before them has no preferences).
		visible: ({ cloudEnabled, notifications }) => cloudEnabled && notifications === true,
		render: (_t, titleHidden) => <NotificationsSection titleHidden={titleHidden} />,
	},
	{
		id: "connectors",
		icon: Plug,
		group: "workspace",
		label: (t) => t("settings.connectors"),
		visible: ({ developerMode }) => developerMode === true,
		render: (_t, titleHidden) => <ConnectorsSection titleHidden={titleHidden} />,
	},
	{
		id: "browserProfiles",
		icon: BrowserIcon,
		group: "workspace",
		label: (t) => t("settings.browserProfiles"),
		render: (_t, titleHidden) => (
			<>
				<BrowserProfilesSection titleHidden={titleHidden} />
				<BrowserPasswordsSection />
				<BrowserDownloadsSection />
				<BrowserChromeSection />
				<BrowserApprovalsSection />
			</>
		),
	},
	{
		id: "computerUse",
		icon: MousePointerClick,
		group: "workspace",
		label: (t) => t("settings.computerUse"),
		render: (_t, titleHidden) => <ComputerUseSection titleHidden={titleHidden} />,
	},
	{
		id: "mobile",
		icon: Smartphone,
		group: "workspace",
		label: (t) => t("settings.mobile"),
		render: (t, titleHidden) => (
			<>
				<SettingsSection titleHidden={titleHidden} title={t("settings.mobile")} grouped>
					{/* Its own card rows: the pairing content row, then Keep awake. */}
					<ConnectMobileContent active />
				</SettingsSection>
				{/* Its own section (and card) when devices are paired; renders nothing otherwise. */}
				<MobileDevicesSection />
			</>
		),
	},
	{
		id: "remoteHosts",
		icon: Server,
		group: "workspace",
		label: (t) => t("settings.remoteHosts"),
		render: (_t, titleHidden) => <RemoteHostsSettings titleHidden={titleHidden} />,
	},
	{
		id: "coder",
		icon: Server,
		group: "workspace",
		label: (t) => t("settings.coder.navLabel"),
		visible: ({ cloudEnabled, customCoder }) => cloudEnabled && customCoder,
		render: (_t, titleHidden, { singlePage }) => <CoderSettingsSection titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "teams",
		icon: Users,
		group: "organization",
		label: (t) => t("settings.teams"),
		// Teams share cloud sessions and projects, so they need AO Cloud and an
		// org that can share, like the Share button.
		visible: ({ cloudEnabled, teams }) => cloudEnabled && (teams === "manage" || teams === "member"),
		pageOnly: true,
		render: (_t, titleHidden, { teams }) => <TeamsSection titleHidden={titleHidden} manage={teams === "manage"} />,
	},
	{
		id: "billing",
		icon: CreditCard,
		group: "organization",
		label: (t) => t("settings.billing.navLabel"),
		visible: ({ cloudEnabled, selfServeBilling }) => cloudEnabled && selfServeBilling,
		render: (_t, titleHidden, { singlePage }) => <BillingSection titleHidden={titleHidden || Boolean(singlePage)} />,
	},
	{
		id: "experimental",
		icon: FlaskConical,
		group: "system",
		label: (t) => t("settings.experimental"),
		render: (_t, titleHidden) => <ExperimentalSettingsSection titleHidden={titleHidden} />,
	},
	{
		id: "diagnostics",
		icon: Activity,
		group: "system",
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
		id: "updates",
		icon: RefreshCw,
		group: "system",
		label: (t) => t("settings.updates"),
		render: (_t, titleHidden) => <UpdatesSection titleHidden={titleHidden} />,
	},
	{
		id: "help",
		icon: CircleHelp,
		group: "system",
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
