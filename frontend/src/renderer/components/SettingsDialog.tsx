import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { settingsSurface, type UiSurface } from "../lib/ui-surfaces";
import type { AppIcon } from "./icons";
import { Bot, Box, Check, FolderGit2, GitPullRequest, KeyRound, Loader2, Lock, LogIn, MonitorCog, ScrollText, Share2, Slack, TriangleAlert, Wrench } from "@/components/app-icons";
import { createPortal, flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { aoBridge } from "../lib/bridge";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../hooks/useCloudGate";
import { useSettings } from "../hooks/useSettings";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudMeUserId } from "../hooks/useCloudMeUserId";
import { useOrgCoderConfig } from "../hooks/useOrgCoderConfig";
import { useCloudSession } from "../lib/cloud-session";
import { useMyTeams } from "../hooks/useTeams";
import { useNotificationPreferences } from "../hooks/useNotificationPreferences";
import { useTeamsEnabled } from "../hooks/useTeamsEnabled";
import { CODER_PROVIDER, OWN_CODER_NEEDS_PLAN_FEATURE, SAVED_SIGN_INS_FEATURE, SECRETS_FEATURE, SERVICE_KEYS_FEATURE, SHARE_FEATURE, SLACK_FEATURE, projectSandboxProvider } from "../lib/cloud-offering";
import { COMPOSER_SELECTOR, useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { queryShown } from "../lib/dom-selectors";
import { useSectionHistory } from "../hooks/useSectionHistory";
import { SwipeNavigation, type SwipeNavigationActions } from "./SwipeNavigation";
import { GlobalSettingsForm } from "./GlobalSettingsForm";
import { ProjectSettingsForm, type ProjectSettingsSaveState, type ProjectSettingsSection as ProjectFormSection } from "./ProjectSettingsForm";
import { CloudProjectScriptsSettings, ProjectScriptsSettings } from "./ProjectScriptsSettings";
import { ProjectInstructionsSettings } from "./ProjectInstructionsSettings";
import { CloudProjectInstructionsSettings, CloudProjectRepositoriesSettings } from "./CloudProjectLayoutSettings";
import { CloudProjectSharingSettings } from "./CloudProjectSharingSettings";
import { cloudProjectSettingsQueryKey } from "./CloudProjectSettingsForm";
import { useCloudCp } from "../hooks/useCloudCp";
import { useSavedSignIns } from "../hooks/useSavedSignIns";
import { isCloudWorkspaceProject, normalizeWorkingDirectory, projectConfigText } from "../lib/cloud-project-repos";
import { CloudProjectEnvironmentSettings, ProjectEnvironmentSettings } from "./ProjectEnvironmentSettings";
import { SavedSignInsSection } from "./settings/SavedSignInsSection";
import { SecretsSection } from "./settings/SecretsSection";
import { ComputerSlackSection, SlackSection } from "./settings/SlackSection";
import { useCloudProjectsQuery, workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { useAppShortcut } from "../hooks/useAppShortcut";
import { type GlobalSettingsSection, type HarnessDiagnosticsRequest, type ProjectSettingsSection, type SettingsModal, useUiStore } from "../stores/ui-store";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { cn } from "../lib/utils";
import { modelFilterTakesEscape } from "./settings/harness/modelFilterEscape";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogOverlay, DialogTitle, settingsDialogBodyClass, settingsDialogContentClass, settingsDialogHeaderClass } from "./ui/dialog";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Pressable } from "./ui/pressable";
import { labelForHost } from "../lib/host-clients";
import { LOCAL_HOST, refKey } from "../lib/hosts";
import { globalSettingsItem, teamsPageFor, type TeamsPage, visibleGlobalSettings } from "./settings/settingsCatalog";
import { searchSettings, type SettingsSearchHit } from "../lib/palette-registry";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { fetchMobileStatus, mobileStatusQueryKey } from "./settings/ConnectMobileContent";
import { fetchDevices, mobileDevicesQueryKey } from "./settings/MobileDevicesSection";
import { fetchPairingCode, mobilePairingCodeQueryKey, PAIRING_CODE_REFRESH_MS } from "../lib/mobile-pairing-code";
import { noteSettingsNavigation } from "../lib/app-links";
import { findSettingsTarget, highlightSettingsTarget, SETTINGS_FOCUS_HIGHLIGHT_MS } from "../lib/settings-focus";
import { useEdgeFade } from "../hooks/useEdgeFade";
import { SettingsBrowserLinkContext, SettingsBrowserOverlay } from "./settings/SettingsBrowserOverlay";

function initialProjectSaveState(): ProjectSettingsSaveState {
	return { phase: "idle" };
}

/**
 * What Settings › Teams offers: managing the workspace's teams where it can
 * share (as the Share button), only the teams the person is in elsewhere
 * where it can't, and nothing against a control plane from before teams.
 * Hidden until the person's teams are known, so the rail never shows an
 * item that then goes away.
 */
function useTeamsPage(enabled: boolean, share: boolean, orgId: string | undefined): TeamsPage {
	const mine = useMyTeams(enabled);
	return enabled ? teamsPageFor({ share, orgId, mine }) : "none";
}

function useSettingsLayer(
	settingsModal: SettingsModal | null,
	defaultHarnessView?: "local" | "cloud",
	closeCoveredProject?: (goHome: () => void) => void,
) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const closeSettings = useUiStore((state) => state.closeSettings);
	// Diagnostics (memory and CPU) is listed only with its toggle on in Developer mode.
	const diagnostics = useUiStore((state) => state.developerMode && state.diagnostics);

	const developerMode = useUiStore((state) => state.developerMode);
	// Reads the daemon settings the dialog tree already queries; no extra fetch.
	const { cloudEnabled } = useCloudGate();
	// The org's offering decides the cloud pages: the bring-your-own-Coder page
	// only when the org may connect one or a plan would let it, Upgrade only for
	// self-serve billing.
	const offering = useCloudOffering();
	const { selfServeBilling } = offering;
	const customCoder = offering.customCoder || offering.features?.includes(OWN_CODER_NEEDS_PLAN_FEATURE) === true;
	// Signed out, Upgrade still lists the plans, each with a sign-in.
	const signedOut = useCloudSession().status === "unauthenticated";
	const apiKeys = offering.features?.includes(SERVICE_KEYS_FEATURE) === true;
	const secrets = offering.features?.includes(SECRETS_FEATURE) === true;
	const slack = offering.features?.includes(SLACK_FEATURE) === true;
	// Compute connections are for the org's owners and admins; a role the
	// renderer does not know leaves the decision to the control plane.
	const byoCompute = offering.byoCompute && (offering.org?.role === undefined || offering.canManageBilling);
	// A build without Teams has no Teams page and never asks for the person's teams.
	const teamsEnabled = useTeamsEnabled();
	const teams = useTeamsPage(teamsEnabled && cloudEnabled && settingsModal?.scope === "global", offering.features?.includes(SHARE_FEATURE) === true, offering.org?.id);
	// Listed once the control plane has answered with the person's preferences,
	// so the rail never shows a page that then goes away.
	const notifications = useNotificationPreferences(cloudEnabled && settingsModal?.scope === "global").available;

	const displaySettings = settingsModal;
	// The selected page includes several store/query subscribers. Mount it one
	// frame after the lightweight dialog chrome so the opening interaction can
	// paint first.
	const deferSettingsBody = settingsModal?.scope === "global";
	const [bodySettings, setBodySettings] = useState<SettingsModal | null>(() =>
		deferSettingsBody ? null : settingsModal,
	);
	useEffect(() => {
		if (settingsModal === null) {
			setBodySettings(null);
			return;
		}
		if (!deferSettingsBody) {
			setBodySettings(settingsModal);
			return;
		}
		const frame = requestAnimationFrame(() => setBodySettings(settingsModal));
		return () => cancelAnimationFrame(frame);
	}, [deferSettingsBody, settingsModal]);
	const isBodyReady = bodySettings === displaySettings;

	const globalSections = visibleGlobalSettings({ cloudEnabled, developerMode, diagnostics, customCoder, byoCompute, selfServeBilling, signedOut, teams, notifications, apiKeys, secrets, slack });
	const remoteHostId = displaySettings?.scope === "project" ? displaySettings.hostId : undefined;
	// A cloud project lives only in the control plane; the local daemon has no
	// record of it. Resolve it here so its settings load from the control plane.
	const explicitCloudOrgId = displaySettings?.scope === "project" ? displaySettings.cloudOrgId : undefined;
	const localProjectScope = displaySettings?.scope === "project" && !remoteHostId && explicitCloudOrgId === undefined;
	// Only a project the local daemon may hold needs the org's list to tell
	// whether it is a Cloud project; one opened as a Cloud project is read on
	// its own below.
	const cloudProjects = useCloudProjectsQuery({ enabled: localProjectScope });
	const cloudProject = localProjectScope
		? cloudProjects.data?.find((project) => project.id === displaySettings.projectId)
		: undefined;
	// Only fall back to the local daemon's form for a project the local daemon
	// actually lists: a failed cloud lookup must not masquerade as a local
	// project (the daemon would answer "Unknown project" for a cloud id).
	const projectId = displaySettings?.scope === "project" ? displaySettings.projectId : "";
	const knownLocal = useQuery({
		...workspaceQueryOptions,
		enabled: localProjectScope,
		select: (workspaces) => workspaces.some((workspace) => workspace.id === projectId),
	}).data === true;
	const cloudProjectsPending = localProjectScope && !knownLocal && cloudProjects.isLoading;
	const cloudLookupFailed = localProjectScope && !cloudProject && !knownLocal && cloudProjects.isError;

	const cloudOrgId = explicitCloudOrgId ?? cloudProject?.orgId;
	const isCloudProjectSettings = displaySettings?.scope === "project" && cloudOrgId !== undefined;
	// The Cloud project itself, by the query its settings pages load it with,
	// so they share one read: whichever org it is in, wherever it sits in the
	// org's list.
	const cloudCp = useCloudCp(isCloudProjectSettings);
	const cloudProjectRecord = useQuery({
		queryKey: cloudProjectSettingsQueryKey(cloudCp.baseUrl, cloudOrgId ?? "", projectId),
		enabled: isCloudProjectSettings && cloudCp.ready,
		retry: false,
		queryFn: ({ signal }) => cloudCp.client.getProject(cloudOrgId ?? "", projectId, { signal }).then((response) => response.project),
	});
	const projectOffering = useCloudOffering(isCloudProjectSettings, cloudOrgId);
	const projectSecrets = isCloudProjectSettings && projectOffering.features?.includes(SECRETS_FEATURE) === true;
	const signInsOffered = isCloudProjectSettings && projectOffering.features?.includes(SAVED_SIGN_INS_FEATURE) === true;
	const { list: signInsKept } = useSavedSignIns(cloudOrgId ?? "", projectId, isCloudProjectSettings && projectOffering.loaded && !signInsOffered);
	const isProjectSettings = displaySettings?.scope === "project";
	// Only a local or self-hosted project shows as an orchestrator, so only its
	// settings read the mode; a Cloud project's never ask the daemon for it, and
	// take their title from the mode the app already loaded.
	const { settings: modeSettings } = useSettings(undefined, isProjectSettings && (knownLocal || Boolean(remoteHostId)));
	const orchestratorMode = modeSettings?.orchestratorMode;
	// Orchestrator V2 shows a project as its orchestrator. A Cloud project says itself
	// which it runs, the same for everyone in it.
	const cloudSettingsProject = cloudProjectRecord.data ?? cloudProject;
	const asOrchestrator = isProjectSettings && (isCloudProjectSettings
		? cloudSettingsProject?.orchestratorMode === "v2" && cloudSettingsProject.identity !== undefined
		: orchestratorMode === "v2");
	const meUserId = useCloudMeUserId(isCloudProjectSettings);
	// Only the orchestrator's owner gives it a Slack bot.
	const projectSlack = asOrchestrator && (isCloudProjectSettings
		? projectOffering.features?.includes(SLACK_FEATURE) === true &&
			(cloudSettingsProject?.privateOrchestrator === true || (meUserId !== undefined && cloudSettingsProject?.createdByUserId === meUserId))
		: slack);
	const orchestratorWorkspace = asOrchestrator && isCloudProjectSettings && isCloudWorkspaceProject(cloudSettingsProject);
	const orgOwnsCoder = useOrgCoderConfig(orchestratorWorkspace && offering.hasCoder, cloudOrgId).data != null;
	const globalHistory = useSectionHistory<GlobalSettingsSection>("general");
	const activeSection = globalHistory.current;
	const globalRequestRef = useRef<{ modal: SettingsModal; section: GlobalSettingsSection } | null>(null);
	const [focusAgentId, setFocusAgentId] = useState<string>();
	const [harnessView, setHarnessView] = useState<"local" | "cloud">();
	const [startLogin, setStartLogin] = useState(false);
	const [showDiagnostics, setShowDiagnostics] = useState<HarnessDiagnosticsRequest | undefined>();
	// The row to scroll to and mark once its page shows: a deep link's or a search hit's.
	const [focusRequest, setFocusRequest] = useState<{ section?: GlobalSettingsSection; label: string } | null>(null);
	// The rail's search query. It lives here so Settings' Escape can clear it wherever focus is.
	const [searchQuery, setSearchQuery] = useState("");
	const projectHistory = useSectionHistory<ProjectSettingsSection>("general");
	const [pendingProjectSection, setPendingProjectSection] = useState<{ navigate: () => void } | null>(null);
	const [projectSaveState, setProjectSaveState] = useState<ProjectSettingsSaveState>(initialProjectSaveState);
	const requestedProjectSection = projectHistory.current;

	const projectSections: Array<{
		id: ProjectSettingsSection;
		label: string;
		icon: AppIcon;
	}> = [
		{ id: "general", label: t("settings.project.general"), icon: MonitorCog },
		{ id: "agents", label: t("settings.project.agents"), icon: Bot },
	];
	// Scripts and environment are project settings on local and Cloud projects
	// alike (a Cloud session's worker runs and gets them); remote hosts expose
	// neither.
	// A Cloud project's repositories, where its agent starts, and the
	// instructions added to its agents' prompts live on the control plane.
	if (isCloudProjectSettings) {
		// A workspace's repositories are all its own, side by side in its folder.
		const workspace = isCloudWorkspaceProject(cloudSettingsProject);
		// An orchestrator's General page already lists, adds and removes them. The page
		// stays while it shows the working folder, which is edited nowhere else.
		const workingFolder = cloudSettingsProject !== undefined &&
			((orgOwnsCoder && projectSandboxProvider(cloudSettingsProject.config, offering) === CODER_PROVIDER) ||
				normalizeWorkingDirectory(projectConfigText(cloudSettingsProject.config, "workingDirectory")) !== "");
		// Not offered until the project has loaded, so it never shows and then goes.
		if (cloudSettingsProject && (!orchestratorWorkspace || workingFolder)) projectSections.push({ id: "repositories", label: workspace ? t("settings.cloudProject.workspaceRepositories", { defaultValue: "Workspace repositories" }) : t("settings.project.repositories", { defaultValue: "Repositories" }), icon: FolderGit2 });
		if (!asOrchestrator) projectSections.push({ id: "instructions", label: t("settings.project.instructions", { defaultValue: "Instructions" }), icon: ScrollText });
		projectSections.push({ id: "sandbox", label: t("settings.project.sandbox.title"), icon: Box });
	} else if (!asOrchestrator) {
		projectSections.push({ id: "instructions", label: t("settings.project.instructions", { defaultValue: "Instructions" }), icon: ScrollText });
	}
	// Orchestrator V2 moves pull request settings off General onto their own page.
	if (asOrchestrator) projectSections.push({ id: "pullRequests", label: t("settings.project.pullRequests"), icon: GitPullRequest });
	if (!remoteHostId) projectSections.push({ id: "scripts", label: t("settings.project.scripts"), icon: Wrench });
	if (!remoteHostId) projectSections.push({ id: "environment", label: t("settings.project.environment"), icon: KeyRound });
	if (projectSecrets) projectSections.push({ id: "secrets", label: t("settings.secrets.title"), icon: Lock });
	// Off, people still see and remove what they saved; the page stays until they leave it.
	const signInsWanted = requestedProjectSection === "sign-ins";
	const projectSignIns = signInsOffered || (isCloudProjectSettings && signInsKept.data !== undefined && (signInsWanted || signInsKept.data.signIns.length > 0));
	if (projectSignIns) projectSections.push({ id: "sign-ins", label: t("settings.signIns.title"), icon: LogIn });
	if (projectSlack) projectSections.push({ id: "slack", label: t("settings.slack.title"), icon: Slack });
	// Sharing the whole project, as a session's Share does: only the project's
	// own organization shares it, and only once WorkOS enables sharing for it.
	const canShareProject = isCloudProjectSettings && cloudOrgId === offering.org?.id && offering.features?.includes(SHARE_FEATURE) === true;
	if (canShareProject) projectSections.push({ id: "sharing", label: t("settings.project.sharing"), icon: Share2 });
	// A page this project does not offer (an in-app link to Sharing on a project
	// that cannot share) shows General, not another page's form under its name.
	// The list is final only once the Cloud lookup and, for a Cloud project, its
	// offering (Sharing) have loaded; until then the requested page stands, so a
	// Cloud page never flashes General while it loads.
	const projectSectionsKnown = !cloudProjectsPending && (!isCloudProjectSettings || (offering.loaded && projectOffering.loaded && !(signInsWanted && signInsKept.isLoading) && (cloudSettingsProject !== undefined || cloudProjectRecord.isError)));
	const activeProjectSection: ProjectSettingsSection = !projectSectionsKnown || projectSections.some((section) => section.id === requestedProjectSection) ? requestedProjectSection : "general";
	useEffect(() => {
		const nothingSaved = !projectSaveState.requestPending && (projectSaveState.blocked || (projectSaveState.phase === "idle" && !projectSaveState.dirty));
		if (pendingProjectSection && (nothingSaved || (projectSaveState.phase === "failed" && projectSaveState.shownInline))) {
			setPendingProjectSection(null);
			return;
		}
		if (pendingProjectSection && projectSaveState.phase === "saved" && !projectSaveState.dirty) {
			pendingProjectSection.navigate();
			setPendingProjectSection(null);
		}
	}, [pendingProjectSection, projectSaveState]);
	const closeWhenSavedRef = useRef<(() => void) | null>(null);
	const submitAfterRequestRef = useRef(false);
	const globalSettingsWasOpen = useRef(false);

	const activeLabel = !settingsModal ? "" : isProjectSettings
		? (projectSections.find((s) => s.id === activeProjectSection)?.label ?? t("settings.project.general"))
		: globalSettingsItem(activeSection, { cloudEnabled, developerMode, diagnostics, customCoder, byoCompute, selfServeBilling, signedOut, teams, notifications, apiKeys, secrets, slack }).label(t);

	const closeSettingsDialog = (afterClose?: () => void) => {
		if (!settingsModal) return;
		const finish = () => {
			if (!afterClose) return closeSettings();
			useUiStore.getState().leaveSettings();
			afterClose();
		};
		if (isProjectSettings) {
			if (closeWhenSavedRef.current) return;
			if (projectSaveState.requestPending) {
				closeWhenSavedRef.current = finish;
				submitAfterRequestRef.current = true;
				return;
			}
			// A draft that cannot be saved is dropped; waiting for a save would hang the close.
			if (projectSaveState.unsaveable) {
				finish();
				return;
			}
			if (projectSaveState.blocked) {
				(document.getElementById("project-settings-form") as HTMLFormElement | null)?.requestSubmit();
				return;
			}
			if (projectSaveState.dirty) {
				const form = document.getElementById("project-settings-form") as HTMLFormElement | null;
				if (form) {
					closeWhenSavedRef.current = finish;
					form.requestSubmit();
					return;
				}
				if (afterClose) return;
			}
			if (projectSaveState.phase === "pending" || projectSaveState.phase === "saving") {
				closeWhenSavedRef.current = finish;
				return;
			}
		}
		finish();
	};
	useEffect(() => {
		const finish = closeWhenSavedRef.current;
		if (!finish) return;
		if (projectSaveState.phase === "failed" || projectSaveState.replacementError) {
			closeWhenSavedRef.current = null;
			submitAfterRequestRef.current = false;
			return;
		}
		if (projectSaveState.requestPending) return;
		if (projectSaveState.blocked) {
			closeWhenSavedRef.current = null;
			submitAfterRequestRef.current = false;
			(document.getElementById("project-settings-form") as HTMLFormElement | null)?.requestSubmit();
			return;
		}
		if (submitAfterRequestRef.current) {
			submitAfterRequestRef.current = false;
			if (projectSaveState.dirty && !projectSaveState.unsaveable) {
				(document.getElementById("project-settings-form") as HTMLFormElement | null)?.requestSubmit();
				return;
			}
		}
		if (projectSaveState.unsaveable || (!projectSaveState.dirty &&
			(projectSaveState.phase === "saved" || projectSaveState.phase === "idle"))) {
			closeWhenSavedRef.current = null;
			finish();
		}
	}, [projectSaveState]);
	// Re-resolves the requested page as the gates settle: the org's offering
	// loads after the dialog opens, so a deep link to Upgrade or Coder lands on
	// it once the offering allows it.
	useEffect(() => {
		if (settingsModal?.scope === "global") {
			const section = globalSettingsItem(settingsModal.section ?? "general", { cloudEnabled, developerMode, diagnostics, customCoder, byoCompute, selfServeBilling, signedOut, teams, notifications, apiKeys, secrets, slack }).id;
			if (globalRequestRef.current?.modal !== settingsModal) globalHistory.reset(section);
			else if (globalRequestRef.current.section !== section) globalHistory.visit(section);
			globalRequestRef.current = { modal: settingsModal, section };
		}
	}, [cloudEnabled, developerMode, diagnostics, customCoder, byoCompute, selfServeBilling, signedOut, teams, notifications, apiKeys, secrets, slack, settingsModal, globalHistory.reset, globalHistory.visit]);
	// Project scope resets only when a project is opened, never when a gate
	// settles, so a reported save state survives the offering loading.
	useEffect(() => {
		if (settingsModal?.scope === "project") {
			projectHistory.reset(settingsModal.section ?? "general");
			setPendingProjectSection(null);
			setProjectSaveState(initialProjectSaveState());
		}
	}, [settingsModal, projectHistory.reset]);

	useEffect(() => {
		setFocusAgentId(settingsModal?.scope === "global" ? settingsModal.focusAgentId : undefined);
		setStartLogin(settingsModal?.scope === "global" && settingsModal.startLogin === true);
		setShowDiagnostics(settingsModal?.scope === "global" ? settingsModal.showDiagnostics : undefined);
		setFocusRequest(settingsModal?.scope === "global" && settingsModal.focusSetting ? { section: settingsModal.section, label: settingsModal.focusSetting } : null);
		setSearchQuery("");
	}, [settingsModal]);
	// An opener that names no view gets the one for where it was opened from:
	// the Cloud agents from a Cloud project, this computer's otherwise. That
	// default can settle after the page opens (the Cloud projects load); by then
	// a view the user picked for this request stays. A new request starts over.
	const harnessViewPicked = useRef(false);
	const harnessViewRequest = useRef<SettingsModal | null>(null);
	useEffect(() => {
		if (harnessViewRequest.current !== settingsModal) {
			harnessViewRequest.current = settingsModal;
			harnessViewPicked.current = false;
		}
		if (harnessViewPicked.current) return;
		setHarnessView(settingsModal?.scope === "global" ? settingsModal.harnessView ?? defaultHarnessView : undefined);
	}, [settingsModal, defaultHarnessView]);
	const pickHarnessView = useCallback((view: "local" | "cloud") => {
		harnessViewPicked.current = true;
		setHarnessView(view);
	}, []);

	useEffect(() => {
		const globalSettingsOpen = settingsModal?.scope === "global";
		if (!globalSettingsOpen) {
			globalSettingsWasOpen.current = false;
			return;
		}
		if (globalSettingsWasOpen.current) return;
		globalSettingsWasOpen.current = true;
		// Warm Mobile as soon as global Settings opens: its pairing state and Keep
		// awake are known before the page is first drawn, so nothing pops in or
		// flips after it opens.
		void queryClient.prefetchQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus }).then(() => {
			if (queryClient.getQueryData<{ enabled?: boolean }>(mobileStatusQueryKey)?.enabled !== true) return;
			return queryClient.prefetchQuery({ queryKey: mobilePairingCodeQueryKey, queryFn: fetchPairingCode, staleTime: PAIRING_CODE_REFRESH_MS });
		});
		void queryClient.prefetchQuery({ queryKey: mobileDevicesQueryKey, queryFn: fetchDevices });
	}, [queryClient, settingsModal?.scope]);

	const selectProjectSection = (id: ProjectSettingsSection, navigate = () => projectHistory.visit(id)) => {
		const run = () => {
			if (id !== activeProjectSection) noteSettingsNavigation();
			navigate();
		};
		if (projectSaveState.dirty && !projectSaveState.unsaveable && id !== activeProjectSection) {
			if (!projectSaveState.blocked) setPendingProjectSection({ navigate: run });
			(document.getElementById("project-settings-form") as HTMLFormElement | null)?.requestSubmit();
		} else {
			run();
		}
	};
	const selectGlobalSection = (id: GlobalSettingsSection) => {
		if (id !== activeSection) noteSettingsNavigation();
		globalHistory.visit(id);
		setFocusAgentId(undefined);
	};
	const search = (query: string): SettingsSearchResult[] => {
		const pages = globalSections.map(({ id, label, icon }) => ({ id, label: label(t), icon }));
		return searchSettings(t, query, pages, { developerMode, diagnostics, mac: isMacPlatform(), windows: isWindowsPlatform(), notificationsEnabled: useNotificationPreferencesStore.getState().enabled }).flatMap((hit) => {
			const page = pages.find((entry) => entry.id === hit.section);
			return page ? [{ ...hit, pageLabel: page.label, icon: page.icon }] : [];
		});
	};
	// Visits the page through the history, so Back returns from it, and sets a
	// fresh request each time, so picking the same hit again marks it again.
	const reveal = (hit: SettingsSearchHit) => {
		selectGlobalSection(hit.section);
		setFocusRequest(hit.focus ? { section: hit.section, label: hit.focus } : null);
	};
	const navItems: SettingsNavEntry[] = isProjectSettings
		? projectSections.map(({ id, label, icon }) => ({ id, label, icon, active: activeProjectSection === id, onSelect: () => selectProjectSection(id) }))
		: globalSections.map(({ id, label, icon }) => ({ id, label: label(t), icon, active: activeSection === id, onSelect: () => selectGlobalSection(id) }));
	const navigationBlocked = isProjectSettings && (projectSaveState.requestPending === true || (projectSaveState.phase === "pending" && !projectSaveState.unsaveable) || projectSaveState.phase === "saving");
	const history = isProjectSettings ? projectHistory : globalHistory;
	const navigation: SwipeNavigationActions = {
		canGoBack: !navigationBlocked,
		canGoForward: !navigationBlocked && history.next !== undefined,
		back: () => {
			if (navigationBlocked) return;
			if (isProjectSettings && projectHistory.previous !== undefined) selectProjectSection(projectHistory.previous, projectHistory.back);
			else if (!isProjectSettings && globalHistory.previous !== undefined) { noteSettingsNavigation(); globalHistory.back(); setFocusAgentId(undefined); }
			else closeSettingsDialog();
		},
		forward: () => {
			if (navigationBlocked) return;
			if (isProjectSettings && projectHistory.next !== undefined) selectProjectSection(projectHistory.next, projectHistory.forward);
			else if (!isProjectSettings && globalHistory.next !== undefined) { noteSettingsNavigation(); globalHistory.forward(); setFocusAgentId(undefined); }
		},
	};
	const showSaveStatus = isProjectSettings && activeProjectSection !== "sharing" && activeProjectSection !== "sandbox" && !projectSaveState.shownInline &&
		(projectSaveState.phase === "failed" ||
			(projectSaveState.phase === "pending" && !projectSaveState.unsaveable) ||
			projectSaveState.phase === "saving" ||
			projectSaveState.phase === "saved" ||
			Boolean(remoteHostId && projectSaveState.replacementError));

	return {
		modal: settingsModal,
		/** The project these settings are for is a Cloud one. */
		isCloudProject: isCloudProjectSettings,
		/** Orchestrator V2 names every project's settings, Cloud ones too, as an orchestrator's. */
		orchestratorTitle: isProjectSettings && (asOrchestrator || orchestratorMode === "v2"),
		navigation,
		navItems,
		search,
		searchQuery,
		setSearchQuery,
		reveal,
		focusRequest,
		showSaveStatus,
		projectSaveState,
		activeProjectSection,
		activeSection: isProjectSettings ? activeProjectSection : activeSection,
		remoteHostId,
		close: () => closeSettingsDialog(),
		closeForHome: (goHome: () => void) => {
			if (!closeCoveredProject) return closeSettingsDialog(goHome);
			flushSync(closeSettings);
			closeCoveredProject(goHome);
		},
		title: activeLabel,
		isBodyReady,
		telemetrySurface: (displaySettings?.scope === "project" ? "settings_project" : settingsSurface(activeSection)) as UiSurface,
		bodyKey: displaySettings?.scope === "project" ? refKey({ host: displaySettings.hostId ?? LOCAL_HOST, id: displaySettings.projectId }) : "global",
		body: () => {
			if (!isBodyReady) return <div aria-hidden="true" className="h-full" data-testid="settings-dialog-body-pending" />;
			if (cloudProjectsPending) return <p className="text-sm text-settings-muted">{t("settings.project.loading")}</p>;
			if (cloudLookupFailed) {
				return (
					<div className="space-y-2 text-sm text-error" role="alert">
						<p>{t("settings.project.cloudLoadFailed")} {cloudProjects.error instanceof Error ? cloudProjects.error.message : ""}</p>
						<Button className="text-settings-label" onClick={() => void cloudProjects.refetch()} type="button" variant="link">{t("settings.project.retry")}</Button>
					</div>
				);
			}
			if (displaySettings?.scope === "project" && isCloudProjectSettings && cloudOrgId !== undefined && activeProjectSection === "repositories") {
				return <CloudProjectRepositoriesSettings projectId={displaySettings.projectId} cloudOrgId={cloudOrgId} onSaveState={setProjectSaveState} />;
			}
			if (displaySettings?.scope === "project" && canShareProject && cloudOrgId !== undefined && activeProjectSection === "sharing") {
				return <CloudProjectSharingSettings projectId={displaySettings.projectId} cloudOrgId={cloudOrgId} />;
			}
			if (displaySettings?.scope === "project" && activeProjectSection === "instructions") {
				return isCloudProjectSettings && cloudOrgId !== undefined
					? <CloudProjectInstructionsSettings projectId={displaySettings.projectId} cloudOrgId={cloudOrgId} onSaveState={setProjectSaveState} />
					: <ProjectInstructionsSettings projectId={displaySettings.projectId} hostId={remoteHostId} onSaveState={setProjectSaveState} asOrchestrator={asOrchestrator} />;
			}
			if (displaySettings?.scope === "project" && !remoteHostId && activeProjectSection === "scripts") {
				return isCloudProjectSettings && cloudOrgId !== undefined
					? <CloudProjectScriptsSettings projectId={displaySettings.projectId} cloudOrgId={cloudOrgId} onSaveState={setProjectSaveState} />
					: <ProjectScriptsSettings projectId={displaySettings.projectId} onSaveState={setProjectSaveState} asOrchestrator={asOrchestrator} />;
			}
			if (displaySettings?.scope === "project" && projectSecrets && cloudOrgId !== undefined && activeProjectSection === "secrets") {
				return <SecretsSection orgId={cloudOrgId} scope={{ projectId: displaySettings.projectId }} titleHidden />;
			}
			if (displaySettings?.scope === "project" && projectSignIns && cloudOrgId !== undefined && activeProjectSection === "sign-ins") {
				return <SavedSignInsSection key={`${cloudOrgId}/${displaySettings.projectId}`} orgId={cloudOrgId} projectId={displaySettings.projectId} off={!signInsOffered} />;
			}
			if (displaySettings?.scope === "project" && projectSlack && activeProjectSection === "slack") {
				return cloudOrgId !== undefined
					? <SlackSection orgId={cloudOrgId} orchestrator={{ name: cloudSettingsProject?.identity?.name ?? cloudSettingsProject?.displayName ?? "", place: { projectId: displaySettings.projectId } }} />
					: <ComputerSlackSection orgId={offering.org?.id ?? ""} projectId={displaySettings.projectId} hostId={remoteHostId} />;
			}
			if (displaySettings?.scope === "project" && !remoteHostId && activeProjectSection === "environment") {
				return isCloudProjectSettings && cloudOrgId !== undefined
					? <CloudProjectEnvironmentSettings projectId={displaySettings.projectId} cloudOrgId={cloudOrgId} onSaveState={setProjectSaveState} />
					: <ProjectEnvironmentSettings projectId={displaySettings.projectId} onSaveState={setProjectSaveState} asOrchestrator={asOrchestrator} />;
			}
			if (displaySettings?.scope === "project") {
				const formSection: ProjectFormSection = activeProjectSection === "agents" || activeProjectSection === "sandbox" || activeProjectSection === "pullRequests" ? activeProjectSection : "general";
				return <ProjectSettingsForm projectId={displaySettings.projectId} hostId={remoteHostId} cloudOrgId={cloudOrgId} section={formSection} onSaveState={setProjectSaveState} asOrchestrator={asOrchestrator} />;
			}
			return <GlobalSettingsForm cloudEnabled={cloudEnabled} customCoder={customCoder} byoCompute={byoCompute} selfServeBilling={selfServeBilling} signedOut={signedOut} teams={teams} notifications={notifications} apiKeys={apiKeys} secrets={secrets} slack={slack} focusAgentId={focusAgentId} hostId={displaySettings?.scope === "global" ? displaySettings.hostId : undefined} harnessView={harnessView} onHarnessViewChange={pickHarnessView} startLogin={startLogin} showDiagnostics={showDiagnostics} section={activeSection} />;
		},
	};
}

export type SettingsSearchResult = SettingsSearchHit & { pageLabel: string; icon: AppIcon };

export type SettingsNavEntry = {
	id: string;
	label: string;
	icon: AppIcon;
	active: boolean;
	disabled?: boolean;
	onSelect: () => void;
};

type SettingsLayer = ReturnType<typeof useSettingsLayer>;

type SettingsPageValue = { active: SettingsLayer; layers: SettingsLayer[] };

type SettingsPageStore = {
	get: () => SettingsPageValue | null;
	set: (next: SettingsPageValue | null) => void;
	subscribe: (listener: () => void) => () => void;
};

function createSettingsPageStore(): SettingsPageStore {
	let current: SettingsPageValue | null = null;
	const listeners = new Set<() => void>();
	return {
		get: () => current,
		set: (next) => {
			if (current === next) return;
			current = next;
			for (const listener of listeners) listener();
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

const SettingsPageStoreContext = createContext<SettingsPageStore | null>(null);

const noopSubscribe = () => () => undefined;
const getNullSettingsPage = () => null;
const useStaticFalse = () => false;

function useSettingsPageValue(): SettingsPageValue | null {
	const store = useContext(SettingsPageStoreContext);
	return useSyncExternalStore(
		store ? store.subscribe : noopSubscribe,
		store ? store.get : getNullSettingsPage,
		getNullSettingsPage,
	);
}

/** The settings layer currently on top, or null while settings is closed. */
export function useSettingsPage() {
	return useSettingsPageValue()?.active ?? null;
}

/**
 * Owns settings state for the shell so the sidebar (section list, Back) and the
 * center pane (page body) stay in sync. A recovery settings page opened above a
 * project form keeps the project layer's state alive underneath.
 *
 * While closed (`settingsModal === null`), only this thin shell stays mounted;
 * `ActiveSettingsBridge` mounts as a sibling of `children` when opened so
 * workspace/cloud queries never re-render the closed settings layer or shell.
 */
export function SettingsProvider({
	children,
	routedProjectIsCloud = false,
	useRoutedProjectIsCloud,
}: {
	children: ReactNode;
	routedProjectIsCloud?: boolean;
	useRoutedProjectIsCloud?: () => boolean;
}) {
	const settingsModal = useUiStore((state) => state.settingsModal);
	const [store] = useState(createSettingsPageStore);
	useLayoutEffect(() => {
		if (!settingsModal) store.set(null);
	}, [settingsModal, store]);
	return (
		<SettingsPageStoreContext.Provider value={store}>
			{children}
			{settingsModal ? (
				<ActiveSettingsBridge
					settingsModal={settingsModal}
					routedProjectIsCloud={routedProjectIsCloud}
					useRoutedProjectIsCloud={useRoutedProjectIsCloud}
					store={store}
				/>
			) : null}
		</SettingsPageStoreContext.Provider>
	);
}

/** The opener itself, else the control that replaced it once the sidebar is back, else the composer or the page heading. */
function restoreSettingsOpenerFocus(opener: HTMLElement | null) {
	if (opener?.isConnected && opener !== document.body) {
		opener.focus({ preventScroll: true });
		return;
	}
	requestAnimationFrame(() => {
		if (document.activeElement !== document.body) return;
		const id = opener?.dataset.telemetryId;
		const replacements = Array.from(id ? document.querySelectorAll<HTMLElement>(`[data-telemetry-id="${id}"]:not([tabindex="-1"])`) : [])
			.filter((element) => !element.closest("[inert]") && sidebarRowKey(element) === sidebarRowKey(opener));
		const target = replacements.length > 1
			? replacements.find((element) => element.getAttribute("aria-label") === opener?.getAttribute("aria-label"))
			: replacements[0];
		(target ?? queryShown<HTMLElement>(COMPOSER_SELECTOR) ?? queryShown<HTMLElement>('main h1[tabindex="-1"]'))?.focus({ preventScroll: true });
	});
}

/** Rows of one kind share a telemetry id, so the session or project tells them apart. */
function sidebarRowKey(element: HTMLElement | null): string | undefined {
	const row = element?.closest<HTMLElement>("[data-session-row], [data-project-id]");
	return row?.dataset.sessionRow ?? row?.dataset.projectId;
}

function ActiveSettingsBridge({
	settingsModal,
	routedProjectIsCloud: staticRoutedProjectIsCloud,
	useRoutedProjectIsCloud,
	store,
}: {
	settingsModal: NonNullable<ReturnType<typeof useUiStore.getState>["settingsModal"]>;
	routedProjectIsCloud: boolean;
	useRoutedProjectIsCloud?: () => boolean;
	store: SettingsPageStore;
}) {
	const dynamicRoutedProjectIsCloud = (useRoutedProjectIsCloud ?? useStaticFalse)();
	const routedProjectIsCloud = useRoutedProjectIsCloud ? dynamicRoutedProjectIsCloud : staticRoutedProjectIsCloud;
	const projectModal = settingsModal.scope === "project" ? settingsModal : settingsModal.returnTo ?? null;
	const globalModal = settingsModal.scope === "global" ? settingsModal : null;
	const projectLayer = useSettingsLayer(projectModal);
	// Agent management opened from a Cloud project, or from a Cloud project's
	// settings, shows the Cloud agents unless the opener asked for a view. Over
	// project settings, that project decides, not the one routed beneath them.
	// A request for a remote host's agents is never about Cloud ones.
	const cloudContext = globalModal?.hostId === undefined
		&& (globalModal?.returnTo !== undefined ? projectLayer.isCloudProject : routedProjectIsCloud);
	const globalLayer = useSettingsLayer(globalModal, cloudContext ? "cloud" : undefined, projectModal ? projectLayer.closeForHome : undefined);
	// Global settings is a page in the shell; project settings stays a modal.
	const active = globalModal ? globalLayer : null;
	const activeRef = useRef(active);
	activeRef.current = active;
	const isOpen = active !== null;
	// Before the store update below: it swaps the sidebar, which unmounts the Settings button.
	const openerRef = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (isOpen) openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	}, [isOpen]);
	useLayoutEffect(() => {
		store.set(active ? { active, layers: [globalLayer] } : null);
	}, [active, globalLayer, store]);
	useLayoutEffect(() => () => store.set(null), [store]);
	useEffect(() => {
		if (!isOpen) return;
		return () => restoreSettingsOpenerFocus(openerRef.current);
	}, [isOpen]);
	// Settings sections follow the app's navigation chords while the page is
	// open: previous/next (⌘⇧[ ⌘⇧], ⌃Tab, ⌘⌥←/→) step through the section list and
	// ⌘1-9 jumps to the Nth section. The shell stands down for these meanwhile.
	const stepSection = useCallback((direction: -1 | 1) => {
		const items = activeRef.current?.navItems.filter((item) => !item.disabled) ?? [];
		if (items.length === 0) return;
		const current = items.findIndex((item) => item.active);
		const next = items[(current + direction + items.length) % items.length];
		next?.onSelect();
	}, []);
	useEffect(() => {
		if (!isOpen) return;
		const disposers = [
			aoBridge.app.onPreviousSessionShortcut(() => stepSection(-1)),
			aoBridge.app.onNextSessionShortcut(() => stepSection(1)),
			aoBridge.app.onPreviousTabShortcut(() => stepSection(-1)),
			aoBridge.app.onNextTabShortcut(() => stepSection(1)),
		];
		return () => disposers.forEach((dispose) => dispose());
	}, [isOpen, stepSection]);
	useAppShortcut(
		"jump-to-session",
		({ index }) => {
			const items = activeRef.current?.navItems.filter((item) => !item.disabled) ?? [];
			if (index !== undefined) items[index]?.onSelect();
		},
		isOpen,
	);
	useEffect(() => {
		if (!isOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing) return;
			const target = event.target instanceof Element ? event.target : null;
			// In-place edits (a profile rename) and login flows (terminal, cloud login panel) take Escape themselves.
			if (target?.closest("[data-settings-inline-edit]")) return;
			// Open menus, listboxes, and dialogs take Escape to dismiss themselves. Only popups the
			// event came from (or that hold focus) count, so a stray tooltip cannot swallow it.
			if (event.isComposing) return;
			const focused = document.activeElement instanceof Element ? document.activeElement : null;
			const popup = '[role="menu"], [role="listbox"], [role="dialog"], [data-radix-popper-content-wrapper]';
			if ([target, focused].some((element) => element?.closest(popup))) return;
			// A focused Models filter with text clears itself first, ahead of the rail search.
			if (modelFilterTakesEscape(target, event.repeat)) return;
			// A rail search query goes first, wherever focus is; the next Escape closes Settings.
			if (activeRef.current?.searchQuery) {
				event.preventDefault();
				activeRef.current.setSearchQuery("");
				return;
			}
			activeRef.current?.close();
		};
		// Capture phase so a field that handles its own Escape cannot swallow the close.
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [isOpen]);
	return projectModal ? <ProjectSettingsModal key={projectLayer.bodyKey} layer={projectLayer} covered={globalModal !== null} /> : null;
}

/**
 * Settings page rendered inside the center panel, in place of the routed page:
 * shared page topbar above a centered, scrolling content column.
 */
let nextSettingsBrowserRequestId = 0;

export function SettingsPane() {
	const page = useSettingsPageValue();
	const scrollerRef = useRef<HTMLDivElement>(null);
	const pageRef = useRef<HTMLDivElement>(null);
	const isOpen = page !== null;
	useEffect(() => {
		if (isOpen) pageRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
	}, [isOpen]);
	const [browserRequest, setBrowserRequest] = useState<{ id: number; url: string } | null>(null);
	const openSettingsBrowser = useCallback((url: string) => {
		setBrowserRequest({ id: ++nextSettingsBrowserRequestId, url });
	}, []);
	useEffect(() => {
		if (!page) setBrowserRequest(null);
	}, [page]);
	useSettingsRowFocus(scrollerRef, page?.active ?? null);
	useEdgeFade(scrollerRef, "y", [page?.active]);
	useTelemetrySurface(page?.active.telemetrySurface ?? "settings_general", Boolean(page));
	if (!page) return null;
	const layer = page.active;
	return (
		<SettingsBrowserLinkContext.Provider value={openSettingsBrowser}>
		<div className="flex min-h-0 flex-1 flex-col" data-testid="settings-page" ref={pageRef}>
			<PageTopbar
				lead={
					<PageTopbarTitle as="h1" tabIndex={-1}>
						{layer.title}
						{layer.remoteHostId && <span className="ml-2 text-xs font-normal text-muted-foreground">· {labelForHost(layer.remoteHostId) ?? layer.remoteHostId}</span>}
					</PageTopbarTitle>
				}
			/>
			{/* A covered project layer stays mounted so its draft survives recovery settings above it. */}
			{page.layers.map((entry) => (
				// `relative` makes the scroller the containing block for absolutely
				// positioned content (sr-only labels, menu triggers). Without it they
				// escape to the shell's overflow-x-hidden wrapper, which then scrolls
				// the whole center panel away.
				<div
					aria-busy={!entry.isBodyReady}
					className={cn("settings-thin-scrollbar edge-fade [--edge-fade-end-size:0px] relative min-h-0 flex-1 overflow-y-auto", entry !== layer && "hidden")}
					key={entry.bodyKey}
					ref={entry === layer ? scrollerRef : undefined}
				>
					<div
						className="settings-dialog-body mx-auto flex w-full max-w-6xl flex-col gap-4 px-6 pb-12 pt-6"
						data-settings-section={entry.activeSection}
						data-telemetry-surface={entry.telemetrySurface}
					>
						{entry.body()}
					</div>
				</div>
			))}
		</div>
		{browserRequest ? createPortal(
			<SettingsBrowserOverlay key={browserRequest.id} request={browserRequest} onClose={() => setBrowserRequest(null)} />,
			document.body,
		) : null}
		</SettingsBrowserLinkContext.Provider>
	);
}

/** Save progress / failure for the project form, shown under the section list. */
export function SettingsSaveStatus({ layer: layerProp }: { layer?: SettingsLayerState }) {
	const { t } = useTranslation();
	const pageLayer = useSettingsPage();
	const layer = layerProp ?? pageLayer;
	if (!layer?.showSaveStatus) return null;
	const { projectSaveState, remoteHostId } = layer;
	return (
		<div className="mt-2 border-t border-(--color-border-settings-dialog-header) px-2 py-3 text-xs" role="status" aria-live="polite">
			{projectSaveState.phase === "failed" || (remoteHostId && projectSaveState.replacementError) ? (
				<div className="space-y-2 text-error">
					<p className="flex items-start gap-2" role="alert"><TriangleAlert className="size-icon-md shrink-0" aria-hidden="true" />{projectSaveState.error ?? projectSaveState.replacementError ?? t("settings.project.saveFailed")}</p>
					<Button className="text-settings-label" variant="link" onClick={() => {
						if (projectSaveState.retry) projectSaveState.retry();
						else (document.getElementById("project-settings-form") as HTMLFormElement | null)?.requestSubmit();
					}} type="button">{t("createProject.retry")}</Button>
				</div>
			) : (
				<p className="flex items-center gap-2 text-settings-muted">
					{projectSaveState.phase === "saved"
						? <><Check className="size-icon-md shrink-0" aria-hidden="true" />{t("settings.project.saved")}</>
						: <><Loader2 className="size-icon-md shrink-0 animate-spin" aria-hidden="true" />{t("settings.project.saving")}</>}
				</p>
			)}
		</div>
	);
}

type SettingsLayerState = ReturnType<typeof useSettingsLayer>;

/** Project settings: a dialog over the shell, sharing the page's section list and body. */
function ProjectSettingsModal({ layer, covered }: { layer: SettingsLayerState; covered: boolean }) {
	const { t } = useTranslation();
	const contentRef = useRef<HTMLDivElement>(null);
	const restoreFocusOnClose = useRestoreFocusOnClose(!covered);
	// The body renders into a detached host so it stays mounted (and keeps its draft)
	// while recovery settings cover the dialog, then is re-attached when it returns.
	const [bodyHost] = useState(() => document.createElement("div"));
	useEffect(() => { bodyHost.className = "flex shrink-0 grow flex-col"; }, [bodyHost]);
	// That portal puts the body outside the Dialog's React tree, so Radix cannot
	// tell that a popover, menu, or picker a page opens (portalled to <body>)
	// belongs to the dialog: a press in one reads as outside and would dismiss
	// the dialog, dropping the pick. React still routes events through portals
	// along the React tree, so remember each press that starts anywhere in the
	// body's tree (the page or anything it portals) and keep the dialog open
	// for exactly that press. A press on the backdrop never passes through here.
	const bodyPointerDown = useRef<Event | null>(null);
	useTelemetrySurface(layer.telemetrySurface, !covered);
	return (
		<>
		{createPortal(
			<div className="contents" data-telemetry-surface={layer.telemetrySurface} onPointerDownCapture={(event) => { bodyPointerDown.current = event.nativeEvent; }}>{layer.body()}</div>,
			bodyHost,
		)}
		<Dialog open={!covered} onOpenChange={(open) => { if (!open) layer.close(); }}>
			<DialogContent
				aria-modal="true"
				className={cn(settingsDialogContentClass, "h-[min(40rem,calc(100vh-3rem))] w-(--size-settings-dialog-wide) max-h-none origin-center")}
				overlay={<DialogOverlay className="z-[calc(var(--z-overlay)-1)]" data-testid="settings-dialog-overlay" onWheel={(event) => event.preventDefault()} />}
				showCloseButton={false}
				onOpenAutoFocus={(event) => {
					// Land on the current section (or the first field), not the close button.
					const root = contentRef.current;
					const target = root?.querySelector<HTMLElement>('nav button[aria-current="page"]:not(:disabled)')
						?? root?.querySelector<HTMLElement>('.settings-dialog-body :is(input, textarea, select, button):not(:disabled)');
					if (!target) return;
					event.preventDefault();
					target.focus({ preventScroll: true });
				}}
				onCloseAutoFocus={restoreFocusOnClose}
				onPointerDownOutside={(event) => {
					if (event.detail.originalEvent === bodyPointerDown.current) {
						event.preventDefault();
						return;
					}
					// An open picker or menu takes the first outside click to close
					// itself, as Escape does; the dialog closes on the next one. A
					// tooltip is not a popup that holds the click, and neither is a
					// picker still playing its exit animation.
					const openPopup = Array.from(document.querySelectorAll("[data-radix-popper-content-wrapper]")).some((wrapper) =>
						!contentRef.current?.contains(wrapper)
						&& wrapper.firstElementChild?.getAttribute("data-state") !== "closed"
						&& wrapper.querySelector('[role="dialog"], [role="menu"], [role="listbox"]'));
					if (openPopup) event.preventDefault();
				}}
				onEscapeKeyDown={(event) => {
					const target = event.target instanceof Element ? event.target : null;
					// In-place edits and login flows take Escape themselves.
					if (target?.closest("[data-settings-inline-edit]")) {
						event.preventDefault();
						return;
					}
					if (contentRef.current?.contains(event.target as Node)) return;
					const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
					const nestedPopup = [target, activeElement].some((element) => element?.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]'));
					if (nestedPopup) event.preventDefault();
				}}
				ref={contentRef}
			>
				<SwipeNavigation containerRef={contentRef} navigation={layer.navigation} />
				<div className="flex h-full min-h-0">
					<aside className="flex w-48 shrink-0 flex-col border-r border-(--color-border-settings-dialog-header)">
						<p className="mt-1.5 flex h-11 items-center px-4.5 text-control font-medium leading-4 tracking-normal text-passive">{layer.orchestratorTitle ? t("shell.orchestratorSettings") : t("shell.projectSettings")}</p>
						<nav aria-label={t("settings.navSectionsAria")} className="flex flex-col gap-0.5 p-2 pt-0">
							{layer.navItems.map(({ id, label, icon: Icon, active, disabled, onSelect }) => (
								<Pressable
									aria-current={active ? "page" : undefined}
									className={cn(
										NAV_ROW_HIGHLIGHT_HOST_CLASS,
										"flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-sm font-medium text-muted-foreground disabled:opacity-50",
									)}
									data-active={active}
									disabled={disabled}
									key={id}
									onClick={onSelect}
								>
									<NavRowHighlight active={active} disabled={disabled} />
									<Icon aria-hidden="true" className="relative z-[1] size-icon-sm shrink-0" />
									<span className="relative z-[1] min-w-0 flex-1 truncate">{label}</span>
								</Pressable>
							))}
						</nav>
						<div className="mt-auto"><SettingsSaveStatus layer={layer} /></div>
					</aside>
					<div className="flex min-w-0 flex-1 flex-col">
						<DialogHeader className={cn(settingsDialogHeaderClass, "flex h-auto shrink-0 flex-row items-center justify-between border-b-0 py-3 pl-(--size-modal-padding) pr-3")}>
							<DialogTitle className="settings-dialog-title">{layer.title}{layer.remoteHostId && <span className="ml-2 text-xs font-normal text-muted-foreground">· {labelForHost(layer.remoteHostId) ?? layer.remoteHostId}</span>}</DialogTitle>
							<DialogDescription className="sr-only">{layer.orchestratorTitle ? t("settings.orchestrator.dialogDescription") : t("settings.project.dialogDescription")}</DialogDescription>
							<CloseButton aria-label={t("settings.close")} onClick={layer.close} />
						</DialogHeader>
						<div
							aria-busy={!layer.isBodyReady}
							className={cn(settingsDialogBodyClass, "settings-dialog-body flex-1 px-(--size-modal-padding) pt-0")}
							data-project-settings=""
							data-settings-section={layer.activeSection}
						>
							<div className="flex shrink-0 grow flex-col" ref={(node) => { if (node && bodyHost.parentElement !== node) node.appendChild(bodyHost); }} />
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
		</>
	);
}

// A page's rows can arrive after it opens (accounts, devices, profiles load),
// so the lookup retries for a few seconds before giving up quietly.
const SETTINGS_FOCUS_RETRY_MS = 100;
const SETTINGS_FOCUS_ATTEMPTS = 40;

/**
 * Scrolls to and briefly highlights the setting the layer's focus request names
 * by its visible label, once the requested page is showing.
 */
function useSettingsRowFocus(scrollerRef: RefObject<HTMLDivElement | null>, layer: SettingsLayer | null) {
	const request = layer?.focusRequest ?? null;
	const layerRef = useRef(layer);
	layerRef.current = layer;
	useEffect(() => {
		const label = request?.label;
		if (!label) return;
		let attempts = 0;
		let timer: number | undefined;
		let clearHighlight: (() => void) | undefined;
		const tryFocus = () => {
			const current = layerRef.current;
			const activeSection = current?.navItems.find((item) => item.active)?.id;
			const onRequestedPage = current?.isBodyReady && (!request.section || activeSection === request.section);
			const target = onRequestedPage && scrollerRef.current ? findSettingsTarget(scrollerRef.current, label) : null;
			if (target) {
				clearHighlight = highlightSettingsTarget(target);
				timer = window.setTimeout(() => clearHighlight?.(), SETTINGS_FOCUS_HIGHLIGHT_MS);
				return;
			}
			if (++attempts < SETTINGS_FOCUS_ATTEMPTS) timer = window.setTimeout(tryFocus, SETTINGS_FOCUS_RETRY_MS);
		};
		timer = window.setTimeout(tryFocus, 0);
		return () => {
			window.clearTimeout(timer);
			clearHighlight?.();
		};
	}, [request, scrollerRef]);
}
