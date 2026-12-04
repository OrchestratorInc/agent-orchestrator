import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "@/components/app-icons";
import { agentReadinessQueryKey } from "../../hooks/useAgentReadinessQuery";
import { useSettings, useUpdateCommitAttribution } from "../../hooks/useSettings";
import { githubAuthRequirementQueryOptions, systemRequirementsQueryKey } from "../../hooks/useSystemRequirementsGate";
import { freshMachineSimActive, setFreshMachineSim } from "../../lib/fresh-machine-sim";
import { IS_DEV } from "../../lib/is-dev";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { BotsExperienceRow } from "./BotsExperienceRow";
import { openChromeAgentsSettings } from "./BrowserChromeSection";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

export function ExperimentalSettingsSection({
	titleHidden,
}: {
	titleHidden?: boolean;
}) {
	const { t } = useTranslation();
	const developerMode = useUiStore((state) => state.developerMode);
	const setDeveloperMode = useUiStore((state) => state.setDeveloperMode);

	return (
		<>
			<SettingsSection
				title={t("settings.experimental")}
				titleHidden={titleHidden}
				description={t("settings.experimental.description")}
				sectionId="experimental"
				grouped
			>
				<SettingsRow label={t("settings.developerMode")} description={t("settings.developerModeHint")}>
					<Switch
						aria-label={t("settings.developerMode")}
						checked={developerMode}
						onCheckedChange={setDeveloperMode}
					/>
				</SettingsRow>
			</SettingsSection>

			{developerMode ? (
				<>
					<SettingsSection title={t("settings.experimental.previewFeatures")} grouped>
						<SplitPanesRow />
						<PRViewRow />
						<ModularSidebarRow />
						<ChromeAgentsRow />
						<CommitAttributionRow />
						<BotsExperienceRow />
					</SettingsSection>

					<SettingsSection title={t("settings.experimental.developerTools")} grouped>
						<DiagnosticsRow />
						{/* Dev builds only: IS_DEV folds to false in production, stripping the rows. */}
						{IS_DEV && <SimulateNewMachineRow />}
						{IS_DEV && <ReplayOnboardingRow />}
					</SettingsSection>
				</>
			) : null}
		</>
	);
}

/**
 * Developer Mode-only toggle for memory and CPU monitoring: the card chips,
 * the board's memory light and window, and the Diagnostics settings page.
 * Off by default so Developer mode alone does not poll process trees.
 */
function DiagnosticsRow() {
	const { t } = useTranslation();
	const diagnostics = useUiStore((state) => state.diagnostics);
	const setDiagnostics = useUiStore((state) => state.setDiagnostics);
	return (
		<SettingsRow label={t("settings.diagnostics")} description={t("settings.diagnosticsToggleHint")}>
			<Switch aria-label={t("settings.diagnostics")} checked={diagnostics} onCheckedChange={setDiagnostics} />
		</SettingsRow>
	);
}

/**
 * Developer Mode-only beta: credit Orchestrator on new sessions' commits and
 * PRs. Daemon-owned, because the daemon installs the commit hook at spawn.
 */
function CommitAttributionRow() {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const { update, saving, error } = useUpdateCommitAttribution();
	return (
		<SettingsRow
			label={t("settings.commitAttribution")}
			description={
				<span className={cn(error && "text-error")} role={error ? "alert" : undefined}>
					{error ? t("settings.commitAttributionSaveFailed") : t("settings.commitAttributionHint")}
				</span>
			}
		>
			<Switch
				aria-label={t("settings.commitAttribution")}
				checked={settings?.commitAttribution ?? false}
				disabled={saving || !settings}
				onCheckedChange={update}
			/>
		</SettingsRow>
	);
}

/** Developer Mode-only switch for dragging center tabs into split panes. Off by default. */
function SplitPanesRow() {
	const { t } = useTranslation();
	const splitPanes = useUiStore((state) => state.splitPanes);
	const setSplitPanes = useUiStore((state) => state.setSplitPanes);
	return (
		<SettingsRow label={t("settings.splitPanes")} description={t("settings.splitPanesHint")}>
			<Switch aria-label={t("settings.splitPanes")} checked={splitPanes} onCheckedChange={setSplitPanes} />
		</SettingsRow>
	);
}

/** Developer Mode-only switch for the PR view: a PR's own tab, comments, stacks and actions. Off by default. */
function PRViewRow() {
	const { t } = useTranslation();
	const prView = useUiStore((state) => state.prView);
	const setPRView = useUiStore((state) => state.setPRView);
	return (
		<SettingsRow label={t("settings.prView")} description={t("settings.prViewHint")}>
			<Switch aria-label={t("settings.prView")} checked={prView} onCheckedChange={setPRView} />
		</SettingsRow>
	);
}

/** Developer Mode-only switch for the modular sidebar: Quick Details panel and modular inspector tabs. Off by default. */
function ModularSidebarRow() {
	const { t } = useTranslation();
	const modularSidebar = useUiStore((state) => state.modularSidebar);
	const setModularSidebar = useUiStore((state) => state.setModularSidebar);
	return (
		<SettingsRow label={t("settings.modularSidebar")} description={t("settings.modularSidebarHint")}>
			<Switch aria-label={t("settings.modularSidebar")} checked={modularSidebar} onCheckedChange={setModularSidebar} />
		</SettingsRow>
	);
}

/**
 * Developer Mode-only entry to Chrome mode. Setup lives with the rest of the
 * browser settings, so this row only takes the user there.
 */
function ChromeAgentsRow() {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	return (
		<SettingsRow label={t("settings.chromeAgents.label")} description={t("settings.chromeAgents.hint")}>
			<Button onClick={() => openChromeAgentsSettings(openGlobalSettings)} size="sm" type="button" variant="ghost">
				{t("settings.chromeAgents.goTo")}
				<ArrowRight aria-hidden="true" className="size-icon-sm" />
			</Button>
		</SettingsRow>
	);
}

/** Dev builds with Developer Mode only: answer as a newly installed machine
 * (fresh-machine-sim), to walk first-run onboarding on a set-up machine. */
function SimulateNewMachineRow() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [on, setOn] = useState(freshMachineSimActive);
	const change = (next: boolean) => {
		setFreshMachineSim(next);
		setOn(next);
		// Drop what was read before, so every check is asked again under the new answers.
		for (const queryKey of [systemRequirementsQueryKey, agentReadinessQueryKey, githubAuthRequirementQueryOptions.queryKey]) {
			void queryClient.resetQueries({ queryKey });
		}
	};
	return (
		<SettingsRow label={t("settings.simulateNewMachine.label")} description={t("settings.simulateNewMachine.hint")}>
			<Switch aria-label={t("settings.simulateNewMachine.label")} checked={on} onCheckedChange={change} />
		</SettingsRow>
	);
}

function ReplayOnboardingRow() {
	const { t } = useTranslation();
	const closeSettings = useUiStore((state) => state.closeSettings);
	const requestOnboardingReplay = useUiStore((state) => state.requestOnboardingReplay);
	return (
		<SettingsRow label={t("settings.replayOnboarding.label")} description={t("settings.replayOnboarding.hint")}>
			<Button
				onClick={() => {
					closeSettings();
					requestOnboardingReplay();
				}}
				size="sm"
				type="button"
				variant="ghost"
			>
				{t("settings.replayOnboarding.open")}
				<ArrowRight aria-hidden="true" className="size-icon-sm" />
			</Button>
		</SettingsRow>
	);
}
