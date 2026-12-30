import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CalendarClock, LayoutGrid, Package, Settings } from "@/components/app-icons";
import { globalSettingsSection, parseAppLink, projectSettingsSection, type AppLinkTarget } from "../../lib/app-links";
import type { GlobalSettingsSection, ProjectSettingsSection } from "../../stores/ui-store";
import type { WorkspaceSummary } from "../../types/workspace";
import { ChipLabel } from "./ComposerChip";

const PLACE_ICONS = { settings: Settings, projectSettings: Settings, artifacts: Package, automations: CalendarClock, project: LayoutGrid };

const SETTINGS_LABELS = {
	general: "settings.general",
	harness: "settings.harness",
	connectors: "settings.connectors",
	teams: "settings.teams",
	notifications: "settings.notifications",
	billing: "settings.billing.navLabel",
	secrets: "settings.secrets.title",
	remoteHosts: "settings.remoteHosts",
	coder: "settings.coder.navLabel",
	mobile: "settings.mobile",
	shortcuts: "settings.shortcuts",
	browserProfiles: "settings.browserProfiles",
	computerUse: "settings.computerUse",
	diagnostics: "settings.diagnostics",
	storage: "settings.storage.title",
	updates: "settings.updates",
	help: "settings.help",
} as const satisfies Partial<Record<GlobalSettingsSection, string>>;

const PROJECT_SETTINGS_LABELS = {
	general: "settings.project.general",
	agents: "settings.project.agents",
	sandbox: "settings.project.sandbox.title",
	environment: "settings.project.environment",
	scripts: "settings.project.scripts",
	repositories: "settings.project.repositories",
	instructions: "settings.project.instructions",
	secrets: "settings.secrets.title",
	sharing: "settings.project.sharing",
} as const satisfies Partial<Record<ProjectSettingsSection, string>>;

function labelOf<K extends string>(labels: Partial<Record<string, K>>, section: string | undefined): K | undefined {
	return section ? labels[section] : undefined;
}

/** What a bare link to a place in the app reads as: `Settings › Connectors`, a project's name. */
function usePlaceLabel(place: AppLinkTarget, workspaces: WorkspaceSummary[]): string {
	const { t } = useTranslation();
	if (place.kind === "artifacts") return t("artifacts.title");
	if (place.kind === "automations") return t("automations.title");
	if (place.kind === "settings") {
		const section = labelOf(SETTINGS_LABELS, place.section && globalSettingsSection(place.section));
		return section ? `${t("settings.title")} › ${t(section)}` : t("settings.title");
	}
	const project = workspaces.find((workspace) => workspace.id === place.projectId)?.name;
	if (place.kind === "project") return project ?? t("shell.board");
	const section = labelOf(PROJECT_SETTINGS_LABELS, place.section && projectSettingsSection(place.section));
	return [...(project ? [project, t("settings.title")] : [t("shell.projectSettings")]), ...(section ? [t(section)] : [])].join(" › ");
}

/** A place in the app (Settings, Artifacts, a project's board): its icon, then the link's words, or its name for a bare link. */
export function PlaceChipContent({ href, bare, workspaces, children }: { href: string; bare: boolean; workspaces: WorkspaceSummary[]; children: ReactNode }) {
	const place = useMemo(() => parseAppLink(href)!, [href]);
	const label = usePlaceLabel(place, workspaces);
	const Icon = PLACE_ICONS[place.kind];
	return (
		<>
			<Icon aria-hidden="true" className="size-icon-sm shrink-0 self-center" />
			{bare ? <ChipLabel label={label}>{children}</ChipLabel> : <span data-link-words="" className="min-w-0 truncate">{children}</span>}
		</>
	);
}
