import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Archive, ArrowLeft, ChevronRight, CircleDot, Cloud, Code2, Eye, ListChecks, LoaderCircle, MessageSquare, Monitor, RefreshCw, Smartphone, type AppIcon } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { MessageKey } from "../../i18n";
import { useAgentAuthPlans, useStartAgentAuth } from "../../hooks/useAgentAuth";
import { useDocumentFlag } from "../../hooks/useElementFlag";
import {
	type AgentReadiness,
	agentReadinessQueryKey,
	cacheAgentReadiness,
	ensureAgentReadiness,
	useAgentReadinessQuery,
	useEnsureAgentReadiness,
} from "../../hooks/useAgentReadinessQuery";
import { useWindowAttention } from "../../hooks/useWindowAttention";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudLocalAuth } from "../../hooks/useCloudLocalAuth";
import {
	githubAuthRequirementQueryOptions,
	systemRequirementsQueryKey,
	useGitHubAuthRequirement,
	useSystemRequirementsGate,
} from "../../hooks/useSystemRequirementsGate";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { useCloudProjectsQuery, useSharedCloudWorkspacesQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { agentLabel, type AgentId } from "../../lib/agent-options";
import { DEFAULT_AGENT_PRIORITY_RANK, defaultProjectAgents, preferredAgentList } from "../../lib/agent-select-options";
import { toReviewerHarnessId } from "../../lib/reviewer-harnesses";
import { INITIAL_PROJECT_DEFAULTS, readProjectDefaults, saveProjectDefaults, type ProjectDefaults } from "../../lib/project-defaults";
import { useSettings } from "../../hooks/useSettings";
import { freshMachineSimActive, setFreshMachineSim } from "../../lib/fresh-machine-sim";
import { aoBridge } from "../../lib/bridge";
import { useCloudSession } from "../../lib/cloud-session";
import { noteSignInSource } from "../../lib/cloud-telemetry";
import { cloudOfferBadgeLabel, useCloudOfferBadge } from "../../lib/cloud-free";
import type { OnboardingStep } from "../../lib/onboarding-steps";
import {
	apiErrorCode,
	beginOnboardingRun,
	completeOnboardingRun,
	ensureOnboardingStepViewed,
	finishOnboardingAction,
	onboardingActionAttempt,
	onboardingActionWatched,
	reportOnboardingBack,
	reportOnboardingStep,
	skipOnboardingStep,
	startOnboardingAction,
	supersedeOnboardingRun,
	useOnboardingStep,
} from "../../lib/onboarding-telemetry";
import type { OnboardingMissing, OnboardingRunKind } from "../../lib/onboarding-telemetry-schema";
import { usesPreviewWorkspaceData } from "../../lib/preview-mode";
import { useShell } from "../../lib/shell-context";
import { cn } from "../../lib/utils";
import { useLocalSignInDialogStore } from "../../stores/local-signin-dialog-store";
import { useUiStore } from "../../stores/ui-store";
import { STANDALONE_PROJECT_KIND } from "../../types/workspace";
import { AgentAvatar } from "../AgentAvatar";
import { CloudLocalSignInDialog } from "../CloudLocalSignInDialog";
import { GitHubIcon } from "../GitHubIcon";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { countBy, sessionImportPreviewQuery, useImportableAgents, useImportOfferShown, type ImportCandidate } from "../../lib/session-import";
import { FolderImport } from "../SessionImportDialog";
import { Badge } from "../ui/badge";
import { ConfirmDialog } from "../ConfirmDialog";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, settingsDialogBodyClass, settingsDialogContentClass, settingsDialogHeaderClass } from "../ui/dialog";
import { CloseButton } from "../ui/close-button";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { GitHubLoginActions, GitHubLoginTerminal, useGitHubLogin } from "../GitHubOnboardingNotice";
import { dragStyle } from "../PageTopbar";
import { HarnessAuthTerminalPanel } from "../settings/harness/HarnessAuthTerminalPanel";
import { Button, type ButtonProps } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { AgentSelectMenuItem } from "../settings/AgentSelectMenuItem";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { landAfterSetup } from "./FirstTaskFunnel";
import { agentRowState, closeLoginWorkflow, InstallDocsLink, InstallProblem, InstallProgress, useAgentInstalls, useGhInstall, useLoginLifetime, useOnboardingLogin, useVerifyWhileSigningIn, verifyAgentSignIn, type AgentRowState } from "./ToolInstalls";
import { PreviewStage, type PreviewCard, type ScenePage } from "./OnboardingPreviews";
import { SchematicPhoneScreen, SchematicScene, type SceneFocus } from "./OnboardingSchematic";
import { EASE_OUT, MOTION_S } from "@/lib/motion";

// Three pages: the tools a worker needs (GitHub CLI and a coding agent), the
// defaults new projects start with (the agent they run on, review, auto-fix,
// archive on merge, assigned issues), where the preview plays the
// orchestrator chat starting its workers, and last the optional AO Cloud
// account. Your tools and Log in are skipped when there is nothing to do on
// them, the first page included; the defaults page always shows. Then the real app takes over with Add Project open: no tour, the
// app has to make the first project and task obvious on its own
// (FirstTaskFunnel only measures whether it does).
const STEPS = ["tools", "defaults", "signin"] as const;
type Step = (typeof STEPS)[number];
// Where a step stored by an earlier flow resumes. Sign in came second there,
// before Tools, so a run stored on it resumes on Tools: resuming on Sign in,
// now last, would finish setup without Tools or the defaults.
const LEGACY_STEPS: Record<string, Step> = {
	welcome: "tools",
	signin: "tools",
	github: "tools",
	agents: "tools",
	orchestrator: "tools",
	start: "tools",
	project: "tools",
	tools: "tools",
	defaults: "defaults",
};
/** Each page's step in the onboarding funnel (onboarding-steps.ts). */
const FUNNEL_STEP: Record<Step, OnboardingStep> = { signin: "sign_in", tools: "tools", defaults: "work_defaults" };
// Resume on the same page after a relaunch mid-setup (per-viewer convenience).
// A new key for this page order; the earlier flows' key is read through LEGACY_STEPS.
const STEP_STORAGE_KEY = "ao.firstRun.page";
const LEGACY_STEP_STORAGE_KEY = "ao.firstRun.step";
/** Longest the Tools page's view waits for its checks before reporting what it knows. */
const TOOLS_VIEW_WAIT_MS = 3_000;
// Always listed so a machine with no agents still has something to install.
const SUGGESTED_AGENTS = ["claude-code", "codex"];
// Where to get the GitHub CLI when it can't be installed from here.
const GITHUB_CLI_URL = "https://cli.github.com/";
// --duration-normal and --ease-out, for motion's JS-driven transitions.
const FADE = { duration: MOTION_S.normal, ease: EASE_OUT } as const;
/** The copy column's width beside the stage. */
const COPY_WIDTH = 520;

/** How long each part of the defaults page's preview holds before the next
 * plays: the request on the orchestrator chat, then the workers it starts. */
const POINT_HOLD_MS = [2400, 3600] as const;
const STORY_POINTS = POINT_HOLD_MS.length;

function readStoredStep(): Step {
	try {
		const stored = window.localStorage.getItem(STEP_STORAGE_KEY);
		if (STEPS.includes(stored as Step)) return stored as Step;
		const legacy = window.localStorage.getItem(LEGACY_STEP_STORAGE_KEY);
		return (legacy && LEGACY_STEPS[legacy]) || STEPS[0];
	} catch {
		return STEPS[0];
	}
}

function hasStoredStep(): boolean {
	try {
		return window.localStorage.getItem(STEP_STORAGE_KEY) !== null || window.localStorage.getItem(LEGACY_STEP_STORAGE_KEY) !== null;
	} catch {
		return false;
	}
}

function storeStep(step: Step | null) {
	try {
		if (step) window.localStorage.setItem(STEP_STORAGE_KEY, step);
		else window.localStorage.removeItem(STEP_STORAGE_KEY);
		window.localStorage.removeItem(LEGACY_STEP_STORAGE_KEY);
	} catch {
		// Resuming is a convenience; the flow still works without storage.
	}
}

/** Full-window first-run onboarding. Shown once per fresh install (the
 * Electron app marker's first-run flag), over the shell, until the user
 * finishes or skips it. Existing installs and installs with projects never
 * see it. */
export function FirstRunOnboarding({ shellReady = true }: {
	/** False while a first run's onboarding covers startup: Settings, drawn by
	 * the shell, can't open yet, so the flow doesn't step aside for it. */
	shellReady?: boolean;
} = {}) {
	const { daemonStatus } = useShell();
	const workspaceQuery = useWorkspaceQuery();
	// The workspace query reports only the local list as loaded. Cloud projects,
	// own and shared, count as projects too, so wait for them while they load; a signed-out
	// (disabled) or failed cloud query does not hold onboarding back.
	// The own-project query stays disabled until the organization resolves, so
	// that lookup is waited on first.
	const cloudOrg = useCloudOrg();
	const cloudProjects = useCloudProjectsQuery();
	const sharedWorkspaces = useSharedCloudWorkspacesQuery();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	// A first-run launch (read before the daemon started) opens on the first
	// frame, before the daemon or the project list can answer.
	const [launchOpened] = useState(() => useUiStore.getState().firstRunLaunch);
	const endFirstRunLaunch = useUiStore((state) => state.endFirstRunLaunch);
	const [status, setStatus] = useState<"loading" | "pending" | "seen">(launchOpened ? "pending" : "loading");
	const [open, setOpen] = useState(launchOpened);
	// Whether the person has moved through the flow (or resumed it past its
	// start on a later launch), reported by the flow itself.
	const [personMoved, setPersonMoved] = useState(false);
	// The projects there when the earlier-chats import first opened, so the
	// landing can tell whether it added any (null: never opened).
	const projectsBeforeImport = useRef<number | null>(null);
	const setOnboardingOpen = useUiStore((state) => state.setFirstRunOnboardingOpen);
	useEffect(() => {
		setOnboardingOpen(open);
		return () => setOnboardingOpen(false);
	}, [open, setOnboardingOpen]);
	// Once closed, the startup screen may show again while the daemon starts.
	useEffect(() => {
		if (!open) endFirstRunLaunch();
	}, [open, endFirstRunLaunch]);
	const projectCount = (workspaceQuery.data ?? []).filter((project) => project.kind !== STANDALONE_PROJECT_KIND).length;
	const ready =
		(usesPreviewWorkspaceData || daemonStatus.state === "ready") &&
		workspaceQuery.isSuccess &&
		!cloudOrg.isLoading &&
		!cloudProjects.isLoading &&
		!sharedWorkspaces.isLoading;

	useEffect(() => {
		if (launchOpened) return;
		let mounted = true;
		void aoBridge.appState.getFirstRunProjectPrompt()
			.then((next) => { if (mounted) setStatus(next); })
			.catch(() => { if (mounted) setStatus("seen"); });
		return () => { mounted = false; };
	}, []);

	const markSeen = () => {
		setStatus("seen");
		storeStep(null);
		void aoBridge.appState.markFirstRunProjectPromptSeen().catch(() => {
			// A failed write leaves the flag pending; the flow shows again next launch.
		});
	};

	useEffect(() => {
		if (status !== "pending" || !ready || open) return;
		if (projectCount > 0) {
			// A run left open on an earlier launch ends here, for the person.
			supersedeOnboardingRun();
			markSeen();
			return;
		}
		setOpen(true);
	}, [open, projectCount, ready, status]);

	// Developer mode's Replay onboarding: start again from the first page,
	// whatever the first-run flag and the projects say.
	const replayRequest = useUiStore((state) => state.onboardingReplayRequest);
	const handledReplay = useRef(replayRequest);
	const replaySimulated = useRef(false);
	// A replay is its own run in the funnel (run_kind: replay).
	const runKind = useRef<OnboardingRunKind>("first_run");
	// Drop what was read before, so every check is asked again under the new answers.
	const resetToolChecks = () => {
		for (const queryKey of [systemRequirementsQueryKey, agentReadinessQueryKey, githubAuthRequirementQueryOptions.queryKey]) {
			void queryClient.resetQueries({ queryKey });
		}
	};
	useEffect(() => {
		if (replayRequest === handledReplay.current) return;
		handledReplay.current = replayRequest;
		runKind.current = "replay";
		storeStep(null);
		// Each run judges its own import: one from an earlier run doesn't count.
		projectsBeforeImport.current = null;
		// A replay walks the flow as a new machine (dev builds only), so the
		// Tools page shows its installs instead of being skipped on a machine
		// that already has everything. It ends with the replay, unless the
		// Simulate a new machine switch was already on.
		if (!freshMachineSimActive()) {
			setFreshMachineSim(true, { gitInstalled: true });
			replaySimulated.current = freshMachineSimActive();
			resetToolChecks();
		}
		setOpen(true);
	}, [replayRequest]);

	// Opened before the project list could be read: once it can be, projects
	// already there (registered from a terminal before this first launch)
	// close the flow, as the check above would have skipped it.
	const launchChecked = useRef(!launchOpened);
	useEffect(() => {
		if (launchChecked.current || !ready) return;
		launchChecked.current = true;
		if (!open || runKind.current === "replay" || projectCount === 0) return;
		supersedeOnboardingRun();
		setOpen(false);
		markSeen();
	}, [open, projectCount, ready]);
	// Opened before the daemon was up, the flow's checks were answered "not
	// ready", and some (GitHub sign-in) are not asked again on their own: ask
	// every one again once the daemon is ready.
	const daemonReady = usesPreviewWorkspaceData || daemonStatus.state === "ready";
	const checksAskedEarly = useRef(launchOpened);
	useEffect(() => {
		if (!checksAskedEarly.current || !daemonReady) return;
		checksAskedEarly.current = false;
		resetToolChecks();
	}, [daemonReady]);
	// A daemon that fails to start before that check steps the flow aside, so
	// its failure shows. Still pending, the flow opens again once it is ready.
	useEffect(() => {
		if (launchChecked.current || !open || !daemonStatus.code) return;
		setOpen(false);
	}, [daemonStatus.code, open]);

	// A project registered from outside the app while the first page is up
	// (`ao setup` or `ao project add` in a terminal, often run by a coding
	// agent) means setup already happened: close the flow instead of walking
	// the person through it. Only before the person has moved on, so someone
	// who has started the flow is never interrupted, and never during a replay.
	useEffect(() => {
		if (!open || runKind.current === "replay" || projectCount === 0 || personMoved) return;
		supersedeOnboardingRun();
		setOpen(false);
		markSeen();
	}, [open, projectCount, personMoved]);

	if (!open) return null;
	return (
		<OnboardingFlow
			runKind={runKind.current}
			shellReady={shellReady}
			daemonReady={daemonReady}
			onPersonMoved={() => setPersonMoved(true)}
			onImportOpen={() => {
				projectsBeforeImport.current ??= projectCount;
			}}
			onFinish={({ skipped = false } = {}) => {
				completeOnboardingRun(skipped ? "skipped_setup" : "finished");
				setOpen(false);
				markSeen();
				if (replaySimulated.current) {
					replaySimulated.current = false;
					setFreshMachineSim(false);
					resetToolChecks();
				}
				// Setup done: Home (not whatever page was behind the onboarding),
				// with Add Project open over it. A skipped setup has no harness to
				// run a project's agents with, so it lands on Home without it.
				void landAfterSetup(() => navigate({ to: "/" }), {
					skipped,
					replay: runKind.current === "replay",
					// Project lookups still loading (a sign-in during setup): not in the test.
					hasProject: projectCount > 0 || !ready,
					// The import added projects: no Add Project over them. The
					// import waits for the project list before it closes, so the
					// count includes them.
					imported: projectsBeforeImport.current !== null && projectCount > projectsBeforeImport.current,
				});
			}}
		/>
	);
}

function OnboardingFlow({ runKind, shellReady, daemonReady, onFinish, onPersonMoved, onImportOpen }: {
	runKind: OnboardingRunKind;
	shellReady: boolean;
	/** On a first run the flow opens while the daemon is still starting; its checks can't answer until it is up. */
	daemonReady: boolean;
	onFinish: (options?: { skipped?: boolean }) => void;
	onPersonMoved?: () => void;
	/** The earlier-chats import is opening, from the defaults page. */
	onImportOpen?: () => void;
}) {
	const { t } = useTranslation();
	// Settings open over the app (a harness's installers, from Your tools).
	// Not before the shell can draw Settings, or the window would be blank until then.
	const settingsAside = useUiStore((state) => state.settingsModal?.scope === "global") && shellReady;
	const [step, setStepState] = useState<Step>(readStoredStep);
	// A run resumed from storage was already under way on an earlier launch.
	const resumed = useRef(hasStoredStep());
	useEffect(() => {
		if (resumed.current) onPersonMoved?.();
	}, [onPersonMoved]);
	const setStep = (next: Step, { byPerson = true }: { byPerson?: boolean } = {}) => {
		storeStep(next);
		setStepState(next);
		// Tell the parent right away, so its close-on-project check never
		// acts once the person has started the flow.
		if (byPerson) onPersonMoved?.();
	};
	const index = STEPS.indexOf(step);
	// Started, or resumed on a later launch, before any page reports its view.
	const openedOn = useRef(step);
	useLayoutEffect(() => beginOnboardingRun(runKind, FUNNEL_STEP[openedOn.current]), [runKind]);
	const reduceMotion = useReducedMotion();
	const harnessLogin = useOnboardingLogin();
	// The earlier-chats import, opened from the defaults page, as a dialog over
	// the flow: the flow's focus trap lets go while it is open.
	const [importOpen, setImportOpen] = useState(false);
	const [importing, setImporting] = useState(false);
	// Back to the import row, for the keyboard, once the picker closes; to the
	// page's primary action when the row is gone (the import took every chat).
	// Never outside onboarding, as a general fallback (the composer) could be.
	const importOpener = useRef<HTMLElement | null>(null);
	const restoreFocusOnImportClose = (event: Event) => {
		event.preventDefault();
		const opener = importOpener.current;
		const target = opener?.isConnected ? opener : document.querySelector<HTMLElement>("[data-testid=\"first-run-onboarding\"] [data-onboarding-primary]");
		target?.focus();
	};
	// The window's width, for the copy column / stage split (stage from 900px).
	const rowRef = useRef<HTMLDivElement>(null);
	const [rowWidth, setRowWidth] = useState(0);
	useLayoutEffect(() => {
		const element = rowRef.current;
		if (!element) return;
		const measure = () => setRowWidth(element.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	const wide = rowWidth >= 900;
	// Pages with nothing to do are passed over in both directions, decided when
	// the person moves; a page still checking is shown, never flashed. The page
	// the flow opens on waits for its own check instead (below).
	const cloud = useCloudSession();
	const toolsGate = useSystemRequirementsGate();
	const ghAuth = useGitHubAuthRequirement();
	const agentReadiness = useAgentReadinessQuery();
	const attentive = useWindowAttention();
	useEnsureAgentReadiness({
		agentIds: ["opencode-v2"],
		enabled: daemonReady && attentive && step !== "signin" && agentReadiness.data?.agents.some(
			(agent) => agent.id === "opencode-v2" && agent.installation.state === "installed",
		) === true,
	});
	const ghReady = toolsGate.requirements.find((requirement) => requirement.id === "gh")?.satisfied === true && ghAuth.data?.satisfied === true;
	const agentReady = agentReadiness.data?.agents.some((agent) => agent.effectiveReadiness === "ready") ?? false;
	const skips = (candidate: Step) =>
		candidate === "signin" ? cloud.status === "authenticated"
		: candidate === "tools" ? ghReady && agentReady
		// The defaults page is never passed over: the choices are the person's.
		: false;
	// Past the last page with something to do, setup is over: the app takes
	// over with Add Project open. `skipped`: the person moved on without doing
	// the page (Skip on Sign in).
	const goNext = ({ skipped = false }: { skipped?: boolean } = {}) => {
		// Tools reports its view once its checks answer; leaving sooner still reads viewed, then completed.
		if (step === "tools") ensureOnboardingStepViewed("tools", toolsViewed());
		if (skipped) skipOnboardingStep(FUNNEL_STEP[step], "user");
		else reportOnboardingStep(FUNNEL_STEP[step], "completed", pageCompletion());
		const passed: Step[] = [];
		const next = STEPS.slice(index + 1).find((candidate) => {
			if (!skips(candidate)) return true;
			passed.push(candidate);
			return false;
		});
		for (const candidate of passed) skipOnboardingStep(FUNNEL_STEP[candidate], "already_done");
		if (next) setStep(next);
		else onFinish();
	};
	// The nearest earlier page with something to do, if any: Back's target.
	const previousStep = STEPS.slice(0, index).reverse().find((candidate) => !skips(candidate));
	const goBack = () => {
		if (!previousStep) return;
		reportOnboardingBack(FUNNEL_STEP[step], FUNNEL_STEP[previousStep]);
		setStep(previousStep);
	};
	// The page the flow opens on is passed over too when it has nothing to do,
	// once its check answers; until then its copy stays hidden, so a page that
	// is about to be passed over never flashes. Only until the person moves.
	// A harness still being checked doesn't count as not ready (as in useAgentInventoryTelemetry).
	const readinessSettled = agentReadiness.data?.agents.every((agent) => agent.installation.freshness !== "checking" && agent.authentication.freshness !== "checking");
	// The agents' own checks too, not only a cached answer still being checked.
	const toolsSettled = !toolsGate.checking && !ghAuth.isPending && readinessSettled === true;
	const settled = (candidate: Step) =>
		candidate === "signin" ? cloud.status !== "loading" : candidate === "tools" ? toolsSettled : true;
	const [opening, setOpening] = useState(true);
	// A check that never answers doesn't hold the first page back for long,
	// counted from when the daemon can answer.
	useEffect(() => {
		if (!daemonReady) return;
		const timer = window.setTimeout(() => setOpening(false), TOOLS_VIEW_WAIT_MS);
		return () => window.clearTimeout(timer);
	}, [daemonReady]);
	useEffect(() => {
		if (!opening) return;
		if (!settled(step)) return;
		if (!skips(step)) {
			setOpening(false);
			return;
		}
		const next = STEPS.slice(index + 1).find((candidate) => !skips(candidate));
		skipOnboardingStep(FUNNEL_STEP[step], "already_done");
		setOpening(false);
		// Sign in is last: opening on it, already signed in, setup is over.
		if (next) setStep(next, { byPerson: false });
		else onFinish();
	});
	// Pages report their view here and their completion from goNext, never on
	// leaving, since Back leaves a page without finishing it.
	// Unknown (not sent) until the check answers, rather than a false 0.
	const readyAgentCount = readinessSettled ? agentReadiness.data?.agents.filter((agent) => agent.effectiveReadiness === "ready").length : undefined;
	const ghInstalled = toolsGate.requirements.find((requirement) => requirement.id === "gh")?.satisfied;
	const toolsMissing = (): string | undefined => {
		const agents = agentReadiness.data?.agents;
		const missing: OnboardingMissing[] = [];
		if (ghInstalled === false) missing.push("gh");
		if (ghInstalled === true && ghAuth.data?.satisfied === false) missing.push("gh_auth");
		if (agents && !agents.some((agent) => agent.installation.state === "installed")) missing.push("agent");
		else if (agents && !agentReady) missing.push("agent_auth");
		return missing.join(",") || undefined;
	};
	useOnboardingStep("sign_in", step === "signin" && !opening, { autoComplete: false });
	const toolsViewed = () => ({ missing: toolsMissing(), agents_ready: readyAgentCount });
	// Tools' view carries what it found missing, so it waits for the checks
	// behind that (a resumed run can open straight onto it), or TOOLS_VIEW_WAIT_MS.
	const [toolsWaitOver, setToolsWaitOver] = useState(false);
	useEffect(() => {
		if (step !== "tools" || toolsWaitOver || !daemonReady) return;
		const timer = window.setTimeout(() => setToolsWaitOver(true), TOOLS_VIEW_WAIT_MS);
		return () => window.clearTimeout(timer);
	}, [step, toolsWaitOver, daemonReady]);
	useOnboardingStep("work_defaults", step === "defaults", { autoComplete: false });
	useOnboardingStep("tools", step === "tools" && !opening, {
		autoComplete: false,
		viewReady: toolsSettled || toolsWaitOver,
		viewed: step === "tools" ? toolsViewed() : undefined,
	});
	// A browser sign-in started on the Sign in page can come back after the
	// person moved on; it still ends that attempt.
	useEffect(() => {
		if (cloud.status === "authenticated") finishOnboardingAction("cloud_sign_in", "succeeded");
	}, [cloud.status]);
	// The defaults page's preview plays on its own and loops: the request on
	// the orchestrator chat, then the workers it starts; each loop replays it.
	const [point, setPoint] = useState(0);
	const [cycle, setCycle] = useState(0);
	useEffect(() => {
		if (step !== "defaults") return;
		const timer = window.setTimeout(() => {
			if (point === STORY_POINTS - 1) setCycle((current) => current + 1);
			setPoint((point + 1) % STORY_POINTS);
		}, POINT_HOLD_MS[point]);
		return () => window.clearTimeout(timer);
	}, [step, point]);
	// What the funnel records about a page as it's finished.
	function pageCompletion(): Record<string, unknown> {
		if (step === "tools") return { agents_ready: readyAgentCount, gh_ready: ghReady };
		const chosen = readProjectDefaults();
		if (step === "defaults") {
			return chosen ? {
				orchestrator_agent: chosen.orchestratorAgent,
				worker_agent: chosen.workerAgent,
				archive_on_merge: chosen.archiveOnMerge,
				auto_review: chosen.review,
				assigned_issues: chosen.assignedIssues,
				fix_checks: chosen.fixChecks,
				fix_review_comments: chosen.fixReviewComments,
			} : {};
		}
		return {};
	}
	const toolAgents = useToolAgents();
	useDocumentFlag("data-first-run-onboarding", !settingsAside);
	const scene = (
		<OnboardingScene
			step={step}
			point={point}
			cycle={cycle}
			pickerAgents={toolAgents.pickerAgents}
			selectedAgentId={toolAgents.selectedId}
			phoneShown={step === "signin"}
			phoneDelay={0}
		/>
	);

	return (
		// Back on every page that has an earlier page with something to do.
		<BackContext.Provider value={previousStep ? goBack : undefined}>
		{/* A modal: Tab and Shift+Tab stay inside it (the shell behind is inert,
		    see _shell.tsx), except while Settings has it step aside. */}
		<FocusScope asChild loop trapped={!settingsAside && !importOpen}>
		<div
			className={cn("first-run-onboarding fixed inset-0 z-[calc(var(--z-overlay)-1)] flex flex-col bg-background text-foreground", settingsAside && "hidden")}
			data-testid="first-run-onboarding"
			// Settings opened from here (a harness's installers): step aside, keeping the page.
			data-aside={settingsAside ? "" : undefined}
			role="dialog"
			aria-modal="true"
			aria-label={t("firstRun.ariaLabel")}
		>
			{/* Window drag strip over the top edge; the macOS traffic lights sit in it. */}
			<div aria-hidden="true" className="absolute inset-x-0 top-0 z-10 h-toolbar" style={dragStyle} />
			{/* The copy changes per step; the preview stage on the left stays
			    mounted with one app window whose parts animate from step to step
			    (OnboardingScene), so nothing in it is ever swapped out whole. */}
			<div ref={rowRef} className="relative flex min-h-0 flex-1 flex-row-reverse overflow-hidden">
				<div className="relative z-10 min-h-0 shrink-0" style={{ width: wide ? COPY_WIDTH : "100%" }}>
					<AnimatePresence initial={false}>
						{opening ? null : <motion.div
							key={step}
							className="absolute inset-0 flex"
							initial={reduceMotion ? false : { opacity: 0 }}
							animate={{ opacity: 1 }}
							// The outgoing copy leaves at once (the column is see-through in a
							// translucent window, so two steps' text must never overlap).
							exit={{ opacity: 0, transition: { duration: 0 } }}
							transition={FADE}
						>
							{step === "signin" ? <SignInStep onNext={() => goNext()} onSkip={() => goNext({ skipped: true })} /> : null}
							{step === "tools" ? (
								<ToolsStep
									onNext={() => goNext()}
									onSkip={() => {
										skipOnboardingStep("tools", "user");
										onFinish({ skipped: true });
									}}
									login={harnessLogin}
								/>
							) : null}
							{step === "defaults" ? <WorkDefaultsStep onNext={() => goNext()} onImport={() => {
								// The projects an import adds must not close the flow as set up elsewhere.
								onPersonMoved?.();
								onImportOpen?.();
								importOpener.current = document.activeElement as HTMLElement | null;
								setImportOpen(true);
							}} /> : null}
						</motion.div>}
					</AnimatePresence>
				</div>
				{wide ? (
					<div className="flex min-h-0 min-w-0 flex-1">
						{/* Beside the phone, the window drops transparency so both devices show
						    the theme in the same colours. */}
						<PreviewStage
							frameWidth={rowWidth - COPY_WIDTH}
						>
							{scene}
						</PreviewStage>
					</div>
				) : null}
			</div>
			{importOpen ? (
				<Dialog open onOpenChange={(open) => !open && !importing && setImportOpen(false)}>
					<DialogContent className={settingsDialogContentClass} data-testid="onboarding-import-dialog" showCloseButton={false} onCloseAutoFocus={restoreFocusOnImportClose}>
						<FolderImport
							header={
								<div className={settingsDialogHeaderClass}>
									<DialogTitle>{t("sessionImport.foldersTitle")}</DialogTitle>
									<DialogDescription>{t("sessionImport.foldersDescription")}</DialogDescription>
								</div>
							}
							source="onboarding"
							cancelLabel={t("sessionImport.cancel")}
							onCancel={() => setImportOpen(false)}
							onImported={() => setImportOpen(false)}
							onImporting={setImporting}
						/>
					</DialogContent>
				</Dialog>
			) : null}
			{/* Progress floats over the bottom of the drawing; the actions sit under each step's copy. */}
			<div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex h-14 items-center pl-12">
				<Progress index={index} />
			</div>
		</div>
		</FocusScope>
		</BackContext.Provider>
	);
}

/** Quiet progress: one short segment per page and "Step 2 of 7". */
function Progress({ index }: { index: number }) {
	const { t } = useTranslation();
	return (
		<div className="flex items-center gap-3">
			<div aria-hidden="true" className="flex items-center gap-1">
				{STEPS.map((step, i) => (
					<span
						key={step}
						className={cn(
							"h-1 w-6 rounded-full transition-colors duration-normal",
							i <= index ? "bg-foreground" : "bg-muted",
						)}
					/>
				))}
			</div>
			<span className="sr-only">{t("firstRun.stepOf", { current: index + 1, total: STEPS.length })}</span>
		</div>
	);
}

const ActionSlotContext = createContext<HTMLDivElement | null>(null);
/** Portals the step's own actions into the action row under its copy, so they
 * lead the row wherever they're declared among the step's children. */
function StepAction({ children }: { children: ReactNode }) {
	const slot = useContext(ActionSlotContext);
	if (!slot) return null;
	return createPortal(children, slot);
}

/** Back, owned by the flow but drawn in each step's action row. */
const BackContext = createContext<(() => void) | undefined>(undefined);

/** The step's actions, one row just under its content, in the shared Button
 * sizes: Back at the start, the step's own at the end (a way past the step,
 * then its primary last). On a step taller than the window they stay put
 * below the content, which scrolls and fades out above them (StepSplit). */
function StepActions({ setSlot }: { setSlot: (slot: HTMLDivElement | null) => void }) {
	const { t } = useTranslation();
	const onBack = useContext(BackContext);
	return (
		<div className="flex shrink-0 items-center gap-2 pb-14 pt-4" data-testid="first-run-actions">
			{onBack ? (
				<Button type="button" variant="quiet" className="-ms-2" onClick={onBack}>
					<ArrowLeft aria-hidden="true" />
					{t("firstRun.back")}
				</Button>
			) : null}
			<div ref={setSlot} className="ms-auto flex flex-wrap items-center justify-end gap-2" />
		</div>
	);
}

/** A step's primary action: the shared primary Button. While it waits it is
 * only disabled, without a spinner. */
function NextButton({ children, ...props }: Omit<ButtonProps, "variant">) {
	return (
		<Button type="button" variant="primary" data-onboarding-primary="" {...props}>
			{children}
		</Button>
	);
}

/** One page's copy and controls. The app preview beside it is the flow's one
 * persistent scene (OnboardingScene), driven by the step. */
function StepSplit({
	title,
	titleHidden = false,
	body,
	children,
}: {
	title: string;
	/** Kept for assistive tech only: the step's content says it on its own. */
	titleHidden?: boolean;
	body?: ReactNode;
	children?: ReactNode;
}) {
	const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
	return (
		// The copy and its actions sit centred in the column's height, a little
		// below the middle (more padding on top than under it). my-auto rather
		// than justify-center so a tall step still scrolls from its top.
		// A step taller than the window scrolls its content only, never the
		// actions: the content fades out above them along a mask rather than
		// hiding behind a painted bar, since the page is see-through in a
		// translucent window (FADE_FOOT). The side padding keeps focus rings and
		// row edges clear of the scroller's clip.
		<div className="flex min-h-0 w-full flex-col overflow-hidden bg-background pl-12 pr-10 pt-[max(6rem,16vh)]">
			<div className="my-auto flex min-h-0 w-full max-w-md flex-col">
				<div className={cn("-mx-1 flex min-h-0 flex-col overflow-y-auto px-1", FADE_FOOT)}>
					<h1 className={titleHidden ? "sr-only" : "text-balance text-heading-lg font-semibold leading-tight tracking-tight text-foreground"}>{title}</h1>
					{body ? <p className="max-w-sm pt-3 text-pretty text-sm leading-relaxed text-muted-foreground">{body}</p> : null}
					<ActionSlotContext.Provider value={actionSlot}>
						{children ? <div className={cn("flex flex-col gap-4", !titleHidden && "pt-6")}>{children}</div> : null}
					</ActionSlotContext.Provider>
				</div>
				<StepActions setSlot={setActionSlot} />
			</div>
		</div>
	);
}

/** A scroller's fading foot: the bottom padding is the fade's height, so the
 * last row clears it once scrolled to the end, and a short list's fade covers
 * only that padding. */
const FADE_FOOT = "pb-10 [mask-image:linear-gradient(to_bottom,black_calc(100%-2.5rem),transparent)]";

function Waiting({ children }: { children: ReactNode }) {
	return (
		<p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
			<LoaderCircle className="size-icon-md animate-spin" aria-hidden="true" />
			{children}
		</p>
	);
}

/** A group of rows on a step: a short title and what the group is for. */
function RowGroup({ title, hint, action, children }: { title: string; hint: string; action?: ReactNode; children: ReactNode }) {
	const id = useId();
	return (
		<section aria-labelledby={id} className="flex flex-col gap-2">
			<div className="flex items-center gap-2 px-1">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<h3 id={id} className="text-sm font-medium text-foreground">{title}</h3>
					<p className="text-xs text-muted-foreground">{hint}</p>
				</div>
				{action}
			</div>
			{children}
		</section>
	);
}

/** Muted trailing state for a row that needs nothing ("Installed", "Signed in"). */
function RowState({ children }: { children: ReactNode }) {
	return <span className="text-xs text-muted-foreground">{children}</span>;
}

function RowSpinner() {
	return <LoaderCircle className="size-icon-md animate-spin text-muted-foreground" aria-hidden="true" />;
}

/** One row of a shared list (settings card: filled, no outline, hairline
 * dividers): optional leading glyph, label, and a trailing state or the single
 * action that fixes it. */
/** The steps' row lists: an opaque surface with a hairline edge. */
const ROW_LIST = "overflow-hidden rounded-xl border border-border bg-(--schematic-solid)";
/** CheckRows as an open list, without the box or the lines between rows. */
const OPEN_ROW_LIST = "[&>li]:!border-t-0 [&>li]:!px-0";

function CheckRow({ icon, label, detail, trailing, below, wrap = false }: { icon?: ReactNode; label: ReactNode; detail?: ReactNode; trailing?: ReactNode; below?: ReactNode; /** Let the label and detail wrap instead of truncating (a sentence of detail). */ wrap?: boolean }) {
	return (
		<li className="px-4 py-3 [&+&]:border-t [&+&]:border-border">
			<div className={cn("flex gap-3", wrap ? "items-start" : "items-center")}>
				{/* Wrapping rows centre the icon on the label's first line (a box one
				    line of the label's text tall), not on the whole block. */}
				{icon ? <span className={cn("flex shrink-0 items-center", wrap && "h-[1lh] text-sm")} aria-hidden="true">{icon}</span> : null}
				<span className="min-w-0 flex-1">
					<span className={cn("block text-sm text-foreground", wrap ? "text-pretty" : "truncate")}>{label}</span>
					{detail ? <span className={cn("block text-xs text-muted-foreground", wrap ? "text-pretty pt-0.5 leading-relaxed" : "truncate")}>{detail}</span> : null}
				</span>
				<span className="flex h-control-md shrink-0 items-center">{trailing}</span>
			</div>
			{/* Progress, or why an install didn't finish, under the label. */}
			{below ? <div className={cn("mt-2.5 flex flex-col gap-2", icon && "ps-7")}>{below}</div> : null}
		</li>
	);
}

/** Harnesses whose marks stand for "N more" (well-known ones, one per brand). */
const MORE_HARNESS_MARKS = ["cursor", "gemini", "copilot", "opencode", "aider", "amp"];

/** The last row of the harness list: three well-known marks and how many more
 * harnesses AO can install, opening the full list. */
function MoreHarnessesRow({ ids, expanded, onShow }: { ids: string[]; expanded: boolean; onShow: () => void }) {
	const { t } = useTranslation();
	const marks = [...MORE_HARNESS_MARKS.filter((id) => ids.includes(id)), ...ids.filter((id) => !MORE_HARNESS_MARKS.includes(id))].slice(0, 3);
	return (
		<li className="[&+&]:border-t [&+&]:border-border">
			<Pressable
				className="flex w-full items-center gap-3 px-4 py-3 transition-colors duration-fast hover:bg-muted/60 focus-visible:bg-muted/60"
				aria-haspopup="dialog"
				aria-expanded={expanded}
				onClick={onShow}
			>
				<span className="flex shrink-0 -space-x-1.5" aria-hidden="true">
					{/* Each mark sits over the one after it. */}
					{marks.map((id, index) => (
						<span key={id} className="relative grid size-5 place-items-center rounded-full bg-(--schematic-solid) ring-2 ring-(--schematic-solid)" style={{ zIndex: marks.length - index }}>
							<AgentAvatar provider={id} className="size-icon-md" decorative />
						</span>
					))}
				</span>
				<span className="min-w-0 flex-1 truncate text-sm text-foreground">{t("firstRun.moreHarnesses", { count: ids.length })}</span>
				<span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
					{t("firstRun.showAllHarnesses")}
					<ChevronRight className="size-icon-sm" aria-hidden="true" />
				</span>
			</Pressable>
		</li>
	);
}

/** Every harness, over the Tools page. */
function MoreHarnessesDialog({ open, onOpenChange, children }: { open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
	const { t } = useTranslation();
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				showCloseButton={false}
				aria-describedby={undefined}
				className={cn(settingsDialogContentClass, "w-[min(440px,calc(100vw-24px))]")}
				onCloseAutoFocus={restoreFocusOnClose}
			>
				<DialogClose asChild>
					<CloseButton floating aria-label={t("common.close")} title={t("common.close")} />
				</DialogClose>
				<div className={cn(settingsDialogHeaderClass, "border-b-0 p-5 pr-12")}>
					<DialogTitle className="settings-dialog-title text-base">{t("firstRun.toolsAgentsHeading")}</DialogTitle>
				</div>
				<div className={cn(settingsDialogBodyClass, "px-5 pt-0 pb-5")}>{children}</div>
			</DialogContent>
		</Dialog>
	);
}

/** Example work for the previews: clearly sample tasks, not the user's data. */
function useExampleTasks() {
	const { t } = useTranslation();
	return useMemo(() => [
		{
			id: "example-1",
			title: t("firstRun.exampleTask1"),
			provider: "claude-code",
			branch: "tests/sign-in",
			file: "signin.test.ts",
			diff: [["+", "it(\"signs in\", async () => {"], ["+", "  await signIn(user)"]],
			added: 48,
			removed: 0,
		},
		{
			id: "example-2",
			title: t("firstRun.exampleTask2"),
			provider: "codex",
			branch: "fix/auth-redirect",
			file: "redirect.ts",
			diff: [["-", "return \"/\""], ["+", "return next ?? home"]],
			added: 6,
			removed: 2,
			question: t("firstRun.syncQuestion"),
		},
		{
			id: "example-3",
			title: t("firstRun.exampleTask3"),
			provider: "claude-code",
			branch: "docs/readme",
			file: "README.md",
			diff: [["+", "## Getting started"], ["-", "TODO: setup steps"]],
			added: 12,
			removed: 3,
		},
		{
			id: "example-4",
			title: t("firstRun.exampleTask4"),
			provider: "codex",
			branch: "perf/search",
			file: "search.ts",
			diff: [["-", "items.filter(match)"], ["+", "index.query(term)"]],
			added: 31,
			removed: 9,
		},
	] as const, [t]);
}

/**
 * Where the example work stands at each beat of the story:
 * - none: nothing started yet (the person is still describing it);
 * - working: the orchestrator has started a worker on each task;
 * - sorted: the board has sorted them by what they need from you: one is
 *   approved and ready, one waits on your input, one is still going.
 */
type WorkStage = "none" | "working" | "sorted";

function exampleCards(tasks: ReturnType<typeof useExampleTasks>, stage: WorkStage): PreviewCard[] {
	const [task1, task2, task3, task4] = tasks;
	if (stage === "none") return [];
	const working = (task: (typeof tasks)[number]): PreviewCard => ({ ...task, column: "building", status: "working", displayStatus: "Working", working: true, minutesAgo: 0 });
	if (stage === "working") return tasks.map(working);
	// Most of the work lands ready to merge; one change is in review and one
	// worker waits on you.
	return [
		{ ...task1, column: "ready", status: "mergeable", displayStatus: "Mergeable", pr: 41, minutesAgo: 2 },
		{ ...task2, column: "building", status: "needs_input", minutesAgo: 4 },
		{ ...task3, column: "ready", status: "mergeable", displayStatus: "Mergeable", pr: 42, minutesAgo: 1 },
		{ ...task4, column: "needs_review", status: "review_pending", displayStatus: "Review pending", pr: 43, minutesAgo: 3 },
	];
}

/**
 * The flow's one app window, drawn as a line drawing (OnboardingSchematic).
 * Its state comes from the step (and, on Welcome, the story's current part):
 * the pages cross-fade, session rows unfold in the sidebar, cards settle onto
 * the board and glide between lanes, and the agent picker opens.
 */
function OnboardingScene({
	step,
	point,
	cycle,
	pickerAgents,
	selectedAgentId,
	phoneShown,
	phoneDelay,
}: {
	step: Step;
	point: number;
	cycle: number;
	pickerAgents: Array<{ id: string; label: string; dimmed?: boolean }>;
	selectedAgentId?: string;
	phoneShown: boolean;
	phoneDelay: number;
}) {
	const { t } = useTranslation();
	const tasks = useExampleTasks();
	const project = t("firstRun.projectPlaceholder");
	// The defaults page plays the orchestrator chat: the request, then the
	// board with the workers it started all going. The other pages show the
	// board with the work sorted.
	const story = step === "defaults";
	const requesting = story && STORY_FOCUS[point] === "chat";
	const stage: WorkStage = requesting ? "none" : story ? "working" : "sorted";
	const picking = step === "tools";
	const page: ScenePage = requesting ? "chat" : picking ? "new" : "board";
	const cards = exampleCards(tasks, stage);
	// While the chat plays, the board (fading out behind it) keeps the sorted
	// work instead of flashing empty.
	const boardCards = stage === "none" ? exampleCards(tasks, "sorted") : cards;
	const boardKey = stage === "none" ? `${cycle}-previous` : `${cycle}`;
	const sidebarCards = cards
		.slice()
		.sort((a, b) => tasks.findIndex((task) => task.id === a.id) - tasks.findIndex((task) => task.id === b.id));
	return (
		<SchematicScene
			page={page}
			project={project}
			cards={boardCards}
			sidebarCards={sidebarCards}
			boardKey={boardKey}
			runId={cycle}
			pileCards={exampleCards(tasks, "working")}
			pickerAgents={pickerAgents}
			selectedAgentId={selectedAgentId}
			phone={<ExamplePhone />}
			phoneShown={phoneShown}
			phoneDelay={phoneDelay}
			githubShown={false}
			focus={story ? STORY_FOCUS[point]! : picking ? "new" : step === "signin" ? "devices" : "overview"}
		/>
	);
}

/** What the camera frames through the defaults page's preview: the request,
 * then the workers it starts. */
const STORY_FOCUS: readonly SceneFocus[] = ["chat", "working"];

/** The same example work on the mobile app's Workers tab, as the story ends. */
function ExamplePhone() {
	const { t } = useTranslation();
	const [task1, task2, task3, task4] = useExampleTasks();
	return (
		<SchematicPhoneScreen
			project={t("firstRun.projectPlaceholder")}
			workers={[
				{ ...task2, status: "needs_input", minutesAgo: 4 },
				{ ...task3, status: "mergeable", pr: 42, minutesAgo: 1 },
				{ ...task1, status: "mergeable", pr: 41, minutesAgo: 2 },
				{ ...task4, status: "review_pending", pr: 43, minutesAgo: 3 },
			]}
		/>
	);
}

// ── 1. Sign in (optional) ───────────────────────────────────────────────────

/** Why an account is worth it: what only an account unlocks. */
const SIGN_IN_PERKS: Array<{ icon: AppIcon; title: MessageKey; detail: MessageKey; priced?: boolean }> = [
	{ icon: Smartphone, title: "firstRun.signInPerkMobile", detail: "firstRun.signInPerkMobileDetail" },
	{ icon: Monitor, title: "firstRun.signInPerkRemote", detail: "firstRun.signInPerkRemoteDetail" },
	// Orchestrator Cloud names its price: the free first hour when it is offered, else Starter.
	{ icon: Cloud, title: "firstRun.signInPerkCloud", detail: "firstRun.signInPerkCloudDetail", priced: true },
];

function SignInStep({ onNext, onSkip }: { onNext: () => void; onSkip: () => void }) {
	const { t } = useTranslation();
	const cloud = useCloudSession();
	const localAuth = useCloudLocalAuth();
	const { cloudEnabled } = useCloudGate();
	const openLocalSignIn = useLocalSignInDialogStore((state) => state.openDialog);
	const [waiting, setWaiting] = useState(false);
	const account = cloud.status === "authenticated" ? cloud.session : null;
	const accountName = account ? (account.user.displayName?.trim() || account.user.email) : "";
	const browserWaiting = waiting && !localAuth.available;
	const cloudBadge = useCloudOfferBadge();
	// Signed in (the browser came back, or the email dialog closed signed in):
	// nothing is left to do here, so the page moves on by itself. Only once.
	const advanced = useRef(false);
	useEffect(() => {
		if (!account || advanced.current) return;
		advanced.current = true;
		onNext();
	}, [account, onNext]);
	const signIn = () => {
		// cloud_signed_in reads where the sign-in started (source: onboarding).
		noteSignInSource("onboarding");
		startOnboardingAction("cloud_sign_in", { step: "sign_in" });
		if (localAuth.available) {
			openLocalSignIn();
			return;
		}
		// The hosted sign-in page opens in the browser; the session arrives
		// through cloud:sessionChanged and flips this page to the account row.
		setWaiting(true);
		// As cloud.signIn, but the browser failing to open ends the attempt.
		void aoBridge.cloud.signIn().catch(() => {
			finishOnboardingAction("cloud_sign_in", "failed", { reason: "start_failed" });
		});
	};
	return (
		<StepSplit
			title={t("firstRun.signInTitle")}
			body={t("firstRun.signInBody")}
		>
			{cloud.status === "loading" ? (
				<Waiting>{t("firstRun.signInChecking")}</Waiting>
			) : account ? (
				<ul className={OPEN_ROW_LIST}>
					<CheckRow
						label={accountName}
						detail={account.user.displayName ? account.user.email : undefined}
						trailing={<RowState>{t("firstRun.signedIn")}</RowState>}
					/>
				</ul>
			) : (
				<>
				<ul className={OPEN_ROW_LIST}>
					{SIGN_IN_PERKS.map(({ icon: Icon, title, detail, priced }) => (
						<CheckRow
							key={title}
							icon={<Icon className="size-icon-sm text-muted-foreground" />}
							label={
								<span className="inline-flex items-center gap-1.5">
									{t(title)}
									{priced && cloudBadge ? (
										<Badge variant="outline" className="h-4 px-1.5 text-caption" data-testid="cloud-offer-badge" data-offer={cloudBadge.kind}>
											{cloudOfferBadgeLabel(cloudBadge, t)}
										</Badge>
									) : null}
								</span>
							}
							detail={t(detail)}
						/>
					))}
				</ul>
				{/* While the browser has the login page, say so here; the actions
				    stay in the bottom bar. */}
				{browserWaiting ? (
					<div className="flex flex-wrap items-center gap-3">
						<Waiting>{t("firstRun.signInWaiting")}</Waiting>
						<Button type="button" variant="quiet" onClick={() => cloud.signIn()}>
							{t("firstRun.signInReopen")}
						</Button>
					</div>
				) : null}
				</>
			)}
			{/* The local email/password dialog is only mounted by the cloud gate. */}
			{localAuth.available && !cloudEnabled ? <CloudLocalSignInDialog /> : null}
			{/* Continue once logged in, else Not now beside Create account: one row with
			    Back, the way past the step quieter than the primary. */}
			<StepAction>
				{account ? (
					<NextButton onClick={onNext}>{t("firstRun.continue")}</NextButton>
				) : cloud.status === "loading" ? null : (
					<>
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								// Moving on while the browser still has the sign-in page.
								finishOnboardingAction("cloud_sign_in", "cancelled");
								onSkip();
							}}
						>
							{t("firstRun.notNow")}
						</Button>
						<NextButton onClick={signIn} disabled={browserWaiting}>
							{t("firstRun.signInBrowser")}
						</NextButton>
					</>
				)}
			</StepAction>
		</StepSplit>
	);
}

// ── 2. Your tools: GitHub CLI and coding agents ─────────────────────────────



const AGENT_STATE_ORDER: Record<AgentRowState, number> = { ready: 0, signin: 1, checking: 2, missing: 3 };

/**
 * The agents the tools list shows (installed ones, plus the suggested ones to
 * install), ready first; and the New chat picker's view of them for the
 * preview: the ready ones, or until one is, the candidates dimmed.
 */
function useToolAgents() {
	const readiness = useAgentReadinessQuery();
	return useMemo(() => {
		const rows = (readiness.data?.agents ?? [])
			.map((agent) => ({ agent, state: agentRowState(agent) }))
			.sort((a, b) =>
				AGENT_STATE_ORDER[a.state] - AGENT_STATE_ORDER[b.state] ||
				(DEFAULT_AGENT_PRIORITY_RANK.get(a.agent.id) ?? 99) - (DEFAULT_AGENT_PRIORITY_RANK.get(b.agent.id) ?? 99) ||
				a.agent.label.localeCompare(b.agent.label));
		const agents = rows
			.filter(({ agent }) => agent.installation.state !== "not_installed" || SUGGESTED_AGENTS.includes(agent.id))
			.slice(0, 6);
		// Every other harness AO knows, behind "N more harnesses".
		const shown = new Set(agents.map(({ agent }) => agent.id));
		const more = rows.filter(({ agent }) => !shown.has(agent.id));
		const anyReady = agents.some((row) => row.state === "ready");
		const pickerAgents = (anyReady ? agents.filter((row) => row.state === "ready") : agents)
			.map(({ agent }) => ({ id: agent.id, label: agent.label, dimmed: !anyReady }));
		return { agents, more, anyReady, pickerAgents, selectedId: anyReady ? pickerAgents[0]?.id : undefined };
	}, [readiness.data]);
}

function ToolsStep({ onNext, onSkip, login }: {
	onNext: () => void;
	onSkip: () => void;
	/** The harness login in progress, kept by the flow so it survives Back (useOnboardingLogin). */
	login: ReturnType<typeof useOnboardingLogin>;
}) {
	const [workflow, setWorkflow] = login;
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const gate = useSystemRequirementsGate();
	const ghAuth = useGitHubAuthRequirement();
	const readiness = useAgentReadinessQuery();
	const authPlans = useAgentAuthPlans();
	const startAuth = useStartAgentAuth();
	const [authError, setAuthError] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);

	const refresh = useCallback(async (agentIds: string[] = []) => {
		try {
			cacheAgentReadiness(queryClient, await ensureAgentReadiness(agentIds, "display"));
		} catch {
			await readiness.refetch();
		}
	}, [queryClient, readiness]);
	// Readiness reuses sign-in observations for a while, so a login that just
	// finished can still read as signed out. Where the answer must be current
	// (a login's terminal ended, or the person asked to check again), make the
	// daemon verify sign-in first, as Settings > Harness does, then read again.
	const verify = useCallback((agentIds: string[]) => verifyAgentSignIn(queryClient, agentIds, refresh), [queryClient, refresh]);
	const ghInstall = useGhInstall(() => {
		void queryClient.invalidateQueries({ queryKey: systemRequirementsQueryKey });
		void ghAuth.refetch();
	});
	const agentInstalls = useAgentInstalls((agentId) => void refresh([agentId]));
	// Signing the CLI in once it's installed: actions on the row, terminal under it.
	const ghLogin = useGitHubLogin();

	const gh = gate.requirements.find((requirement) => requirement.id === "gh");
	const ghInstalled = gh?.satisfied === true;
	const ghSignedIn = ghAuth.data?.satisfied === true;
	const ghChecking = gate.checking || ghAuth.isPending;
	const ghView = ghInstall.view;

	const { agents, more, anyReady } = useToolAgents();
	const [confirmingSkip, setConfirmingSkip] = useState(false);
	// A harness's own installers (every method, diagnostics) live in Settings >
	// Harness; onboarding steps aside while Settings is open and comes back here.
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const openHarnessSettings = (agentId: string, job?: { startedAt?: string | null; error?: string }) =>
		openGlobalSettings("harness", {
			focusAgentId: agentId,
			showDiagnostics: job ? { jobStartedAt: job.startedAt ?? undefined, error: job.error } : undefined,
		});
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const wasInSettings = useRef(false);
	const [showAllAgents, setShowAllAgents] = useState(false);
	// A sign-in opens its terminal on the page, so the harness dialog steps aside.
	useEffect(() => {
		if (workflow) setShowAllAgents(false);
	}, [workflow]);
	// A login in progress (not one that timed out or is being cleaned up).
	const signingInAgent = workflow?.phase === "running" ? workflow.agentId : undefined;
	// Any harness can be signed in to here, the ones under "more" included.
	const signingInReady = [...agents, ...more].some((row) => row.agent.id === signingInAgent && row.state === "ready");

	// While a login terminal is open, verify that agent's sign-in until it is
	// ready (a login can finish while its terminal stays open), then close the
	// terminal on the user's behalf.
	useVerifyWhileSigningIn(signingInAgent, signingInReady, verify);
	useEffect(() => {
		if (!signingInAgent || !signingInReady || !workflow) return;
		void closeLoginWorkflow(workflow, setWorkflow, t("settings.harness.authFailed"));
	}, [signingInAgent, signingInReady, workflow, setWorkflow, t]);

	const signIn = async (agentId: string) => {
		setAuthError(null);
		const plan = authPlans.data?.find((candidate) => candidate.agentId === agentId);
		startOnboardingAction("agent_sign_in", { target: agentId, step: "tools" });
		if (plan?.launchMode === "documentation" && plan.documentationUrl) {
			// Signs in outside AO: its guide opens, and the attempt ends here.
			finishOnboardingAction("agent_sign_in", "handed_off", { target: agentId, reason: "documentation" });
			await aoBridge.app.openExternal(plan.documentationUrl);
			return;
		}
		// The daemon allows one login at a time: a previous one must close first.
		if (workflow && !(await closeLoginWorkflow(workflow, setWorkflow, t("settings.harness.authFailed")))) {
			finishOnboardingAction("agent_sign_in", "failed", { target: agentId, reason: "cleanup_failed" });
			return;
		}
		// Another harness's login was open; it ends here unless it already signed in.
		if (workflow && workflow.agentId !== agentId) settleSignIn(workflow.agentId, "cancelled");
		try {
			const result = await startAuth.mutateAsync(agentId);
			setWorkflow({
				agentId: agentId as AgentId,
				action: result.action,
				terminal: result.terminal,
				guidance: result.guidance ?? "",
				terminalInput: result.terminalInput,
				phase: "running",
				startedAt: Date.now(),
			});
		} catch (error) {
			// useStartAgentAuth throws the API body wrapped as the Error's cause.
			finishOnboardingAction("agent_sign_in", "failed", { target: agentId, reason: "start_failed", errorCode: apiErrorCode(error instanceof Error ? error.cause : error) });
			setAuthError(error instanceof Error ? error.message : String(error));
		}
	};
	// Once a verify has settled, a sign-in still pending ends as signed in or not.
	// `attempt`: the one the verify was started for, so a newer one is left alone.
	const settleSignIn = (agentId: string, notReady: "cancelled" | "failed", attempt?: number) => {
		if (!onboardingActionWatched("agent_sign_in", agentId)) return;
		const ready = queryClient.getQueryData<AgentReadiness>(agentReadinessQueryKey)?.agents
			.some((agent) => agent.id === agentId && agent.effectiveReadiness === "ready");
		if (ready) finishOnboardingAction("agent_sign_in", "succeeded", { target: agentId, attempt });
		else finishOnboardingAction("agent_sign_in", notReady, { target: agentId, attempt, reason: notReady === "failed" ? "not_signed_in" : undefined });
	};
	// A harness that turns ready ends its sign-in, wherever the login finished.
	const readyIds = [...agents, ...more].filter((row) => row.state === "ready").map((row) => row.agent.id).join(",");
	useEffect(() => {
		for (const agentId of readyIds.split(",")) if (agentId) finishOnboardingAction("agent_sign_in", "succeeded", { target: agentId });
	}, [readyIds]);
	const loginPhase = workflow?.phase;
	const loginAgent = workflow?.agentId;
	useEffect(() => {
		if (!loginAgent) return;
		if (loginPhase === "timed_out") finishOnboardingAction("agent_sign_in", "timed_out", { target: loginAgent });
		if (loginPhase === "cleanup_failed") finishOnboardingAction("agent_sign_in", "failed", { target: loginAgent, reason: "cleanup_failed" });
	}, [loginPhase, loginAgent]);

	// Close the terminal first, then verify that harness afresh, so the row
	// settles as soon as Close returns instead of on the next 5 s check.
	const closeLogin = async () => {
		if (!workflow) {
			void refresh();
			return;
		}
		const attempt = onboardingActionAttempt("agent_sign_in", workflow.agentId);
		if (await closeLoginWorkflow(workflow, setWorkflow, t("settings.harness.authFailed"))) {
			await verify([workflow.agentId]);
			// Closed by the person before the harness was signed in.
			if (attempt !== undefined) settleSignIn(workflow.agentId, "cancelled", attempt);
		}
	};
	useLoginLifetime(workflow, setWorkflow, { timedOut: t("settings.harness.authTimedOut"), failed: t("settings.harness.authFailed") }, (agentId) => void verify([agentId]));

	// A harness from the full list that's installed, waiting to be signed in,
	// installing or failed joins the main list, so it never hides behind
	// "N more" (or scrolls out of sight in the full list).
	// (One still being checked stays where it is, so the list doesn't swell
	// while the daemon looks over every harness.)
	const pinned = more.filter(({ agent, state }) => {
		const view = agentInstalls.view(agent.id);
		return state === "ready" || state === "signin" || view.busy || view.ended;
	});
	const pinnedIds = new Set(pinned.map(({ agent }) => agent.id));
	const listed = [...agents, ...pinned];
	const rest = more.filter(({ agent }) => !pinnedIds.has(agent.id));
	const agentRow = ({ agent, state }: (typeof agents)[number]) => {
		const view = agentInstalls.view(agent.id);
		const plan = agentInstalls.planFor(agent.id);
		const canInstall = agentInstalls.canInstall(agent.id);
		const signingIn = signingInAgent === agent.id && !signingInReady;
		const missing = state === "missing";
		// Its plan says it can't be installed from here: say how instead. With no
		// plan (not loaded, or none for it) Install is tried, and says why if it fails.
		const manual = missing && plan !== undefined && !canInstall;
		return (
			<CheckRow
				key={agent.id}
				icon={<AgentAvatar provider={agent.id} className="size-icon-md" decorative />}
				label={agent.label}
				detail={manual && !view.ended ? plan?.reason : undefined}
				trailing={view.busy ? <InstallProgress compact job={view.job} label={agent.label} />
					: signingIn ? <RowSpinner />
					: state === "ready" ? <RowState>{t("settings.harness.installed")}</RowState>
					: state === "signin" ? (
						<Button size="sm" variant="secondary" disabled={startAuth.isPending} onClick={() => void signIn(agent.id)}>{t("firstRun.signIn")}</Button>
					)
					: missing && !manual ? (
						<Button size="sm" variant="secondary" disabled={!agentInstalls.plansReady} onClick={() => void agentInstalls.start(agent.id)}>
							{view.ended ? t("startup.installTryAgain") : t("firstRun.install")}
						</Button>
					)
					: manual && plan?.documentationUrl ? <InstallDocsLink url={plan.documentationUrl} label={t("firstRun.installHowTo")} />
					: missing ? <RowState>{t("firstRun.agentMissing")}</RowState>
					: <RowSpinner />}
				// Installing shows as a short bar on the row, as for the GitHub CLI;
				// a failed install says why.
				below={view.ended && missing ? (
						<InstallProblem view={view} docsUrl={plan?.documentationUrl} otherWays={() => openHarnessSettings(agent.id, view.job)} />
					)
					: undefined}
			/>
		);
	};

	const checkAgain = async () => {
		setChecking(true);
		try {
			// Installed harnesses still waiting on sign-in are verified afresh.
			const rows = [...agents, ...more];
			const awaitingSignIn = rows.filter((row) => row.state === "signin").map((row) => row.agent.id);
			const refreshIds = rows
				.filter(({ agent, state }) => !awaitingSignIn.length || state === "signin" ||
					(agent.id === "opencode-v2" && agent.installation.state === "installed"))
				.map(({ agent }) => agent.id);
			await Promise.all([
				verifyAgentSignIn(queryClient, awaitingSignIn, () => refresh(refreshIds)),
				queryClient.invalidateQueries({ queryKey: systemRequirementsQueryKey }),
				ghAuth.refetch(),
			]);
		} finally {
			setChecking(false);
		}
	};
	// Back from Settings: whatever was installed or signed in there shows here.
	const checkAgainRef = useRef(checkAgain);
	checkAgainRef.current = checkAgain;
	useEffect(() => {
		if (settingsOpen) wasInSettings.current = true;
		else if (wasInSettings.current) {
			wasInSettings.current = false;
			void checkAgainRef.current();
		}
	}, [settingsOpen]);

	return (
		<StepSplit
			title={t("firstRun.toolsTitle")}
			// The Tools and Harnesses groups say what this page is for.
			titleHidden
		>
			{ghChecking || readiness.isPending ? (
				<Waiting>{t("firstRun.toolsChecking")}</Waiting>
			) : (
				<div className="flex flex-col gap-5">
					{/* GitHub first; it stays optional (agents still work locally without it). */}
					<RowGroup title={t("firstRun.toolsGithubHeading")} hint={t("firstRun.toolsGithubHint")}>
						<ul className={ROW_LIST}>
							<CheckRow
								icon={<GitHubIcon className="size-icon-md text-muted-foreground" />}
								label={t("firstRun.githubTitle")}
								trailing={ghView.busy ? <InstallProgress compact job={ghView.job} label={t("firstRun.githubTitle")} />
									: !ghInstalled && ghView.job?.status === "unsupported" ? null
									: !ghInstalled ? (
										<Button size="sm" variant="secondary" onClick={() => void ghInstall.start()}>
											{ghView.ended ? t("startup.installTryAgain") : t("firstRun.install")}
										</Button>
									)
									: ghSignedIn ? <RowState>{t("firstRun.signedIn")}</RowState>
									: <GitHubLoginActions login={ghLogin} />}
								// Installing shows as a short bar on the row; a failed install says why.
								below={ghView.ended && !ghInstalled ? <InstallProblem view={ghView} docsUrl={GITHUB_CLI_URL} docsLabel={t("firstRun.ghDocs")} />
									// Installed but signed out: the `gh auth login` terminal Sign in
									// with GitHub opens, in the card.
									: ghInstalled && !ghSignedIn && (ghLogin.terminal || ghLogin.startError) ? <GitHubLoginTerminal login={ghLogin} />
									: undefined}
							/>
						</ul>
					</RowGroup>
					<RowGroup
						title={t("firstRun.toolsAgentsHeading")}
						hint={t("firstRun.agentsBodyNone")}
						action={
							// Checks every tool and harness again (one installed outside AO, say).
							<Button
								type="button"
								variant="quiet"
								size="icon-sm"
								aria-label={t("firstRun.checkAgain")}
								title={t("firstRun.checkAgain")}
								onClick={() => void checkAgain()}
								disabled={checking}
							>
								<RefreshCw className={cn("size-icon-sm", checking && "animate-spin")} aria-hidden="true" />
							</Button>
						}
					>
						<ul className={ROW_LIST}>
							{listed.map(agentRow)}
							{rest.length > 0 ? (
								<MoreHarnessesRow ids={rest.map(({ agent }) => agent.id)} expanded={showAllAgents} onShow={() => setShowAllAgents(true)} />
							) : null}
						</ul>
						{/* Every harness, the page's ones first, in a dialog so the page never
						    grows past the window. Installs show on their rows here; a sign-in
						    closes it (its terminal opens on the page). */}
						<MoreHarnessesDialog open={showAllAgents && rest.length > 0} onOpenChange={setShowAllAgents}>
							{/* Its box clips its rows, so it would shrink to the dialog's height
							    instead of the dialog scrolling: it keeps its size. */}
							<ul className={cn(ROW_LIST, "shrink-0")}>{[...listed, ...rest].map(agentRow)}</ul>
						</MoreHarnessesDialog>
					</RowGroup>
				</div>
			)}
			{workflow ? (
				<div className="overflow-hidden rounded-lg">
					<HarnessAuthTerminalPanel
						workflow={workflow}
						onClose={() => void closeLogin()}
						onRetry={() => void signIn(workflow.agentId)}
						onTerminalState={(state) => {
							if (state === "exited" || state === "error") {
								const agentId = workflow.agentId;
								const attempt = onboardingActionAttempt("agent_sign_in", agentId);
								void verify([agentId]).then(() => { if (attempt !== undefined) settleSignIn(agentId, "failed", attempt); });
							}
						}}
					/>
				</div>
			) : null}
			{authError ? <p className="text-xs text-destructive" role="alert">{authError}</p> : null}
			<StepAction>
				{/* At least one ready agent is needed to orchestrate anything; GitHub
				    stays optional (agents still work locally without it). Until one
				    is ready, setup can still be left for later (nothing installs
				    here, or the person would rather do it themselves). */}
				{anyReady ? null : (
					<Button type="button" variant="ghost" onClick={() => setConfirmingSkip(true)}>
						{t("firstRun.skipSetup")}
					</Button>
				)}
				<NextButton onClick={onNext} disabled={!anyReady}>{t("firstRun.continue")}</NextButton>
			</StepAction>
			<ConfirmDialog
				open={confirmingSkip}
				title={t("firstRun.skipConfirmTitle")}
				description={t("firstRun.skipConfirmBody")}
				confirmLabel={t("firstRun.skipSetup")}
				cancelLabel={t("firstRun.skipConfirmCancel")}
				onConfirm={onSkip}
				onOpenChange={setConfirmingSkip}
			/>
		</StepSplit>
	);
}

// ── 3. Picking agents ───────────────────────────────────────────────────────

/** Ready agents, ranked as a new project would pick them (best first). */
function useReadyAgents() {
	const readiness = useAgentReadinessQuery();
	const agents = readiness.data?.agents ?? [];
	const ready = agents.filter((agent) => agent.effectiveReadiness === "ready");
	const ranked = preferredAgentList(ready);
	return { agents, ranked, ranking: defaultProjectAgents(ready), labelFor: (id: string) => agents.find((agent) => agent.id === id)?.label ?? id };
}

/** An agent picker for a row's trailing slot: the Add Project sheet's agent
 * rows, opening below the trigger with a capped height. */
function AgentPicker({ value, options, labelFor, labelledBy, onChange }: {
	value: string;
	options: readonly string[];
	labelFor: (id: string) => string;
	labelledBy: string;
	onChange: (id: string) => void;
}) {
	return (
		<Select value={value} onValueChange={onChange}>
			<SelectTrigger size="sm" aria-labelledby={labelledBy} className="min-w-40">
				{/* Only the avatar and name: Radix would otherwise copy the whole
				    menu row, checkmark included, into the trigger. */}
				<SelectValue>
					<span className="flex min-w-0 items-center gap-2">
						<AgentAvatar provider={value} className="size-icon-md" decorative />
						<span className="min-w-0 truncate">{labelFor(value)}</span>
					</span>
				</SelectValue>
			</SelectTrigger>
			<SelectContent position="popper" side="bottom" align="end" sideOffset={4} showScrollButtons={false} className="max-h-select-menu-max! min-w-56">
				{options.map((id) => (
					<SelectItem key={id} value={id} className="[&>span:last-child]:w-full">
						<AgentSelectMenuItem agentId={id} label={labelFor(id)} selected={id === value} />
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

// ── 4. What new projects start with ─────────────────────────────────────────

/**
 * Defaults every project added from here starts with (project-defaults.ts): the
 * agent its orchestrator and workers run on (the one a new project would pick
 * anyway until changed; each project's settings can change it later), a
 * second agent reviews each PR, agents fix failing checks and merge conflicts
 * and review comments on their own, a chat is archived once its PR merges, and
 * agents pick up issues assigned to you. The preview plays the PRs' trips
 * through CI and review meanwhile.
 */
/** The import row's agent marks, the agents with the most chats first. */
const MAX_IMPORT_MARKS = 3;
/** Agents named in the import row's line; more are counted instead. */
const MAX_NAMED_IMPORT_AGENTS = 2;

/** A chat the folder import can bring in: not imported yet, and tied to a folder. */
function importableFromFolder(chat: ImportCandidate): boolean {
	return !chat.sessionId && Boolean(chat.projectId || chat.folder);
}

/** Earlier chats on this computer, from the agents the person already uses,
 * offered for import beside the defaults: the agents' logos, how many chats
 * were found, and Import, which opens the folder picker. Not shown at all
 * unless the scan has found chats that can be imported. */
export function ImportChatsRow({ onImport }: { onImport: () => void }) {
	const { t, i18n } = useTranslation();
	const importable = useImportableAgents(true);
	const preview = useQuery({ ...sessionImportPreviewQuery, staleTime: 60_000, enabled: importable.length > 0 });
	// Only agents that can import now (installed, signed in), as the picker
	// suggests folders from: a signed-out agent's chats aren't offered.
	const chats = (preview.data?.candidates ?? []).filter((chat) => importableFromFolder(chat) && importable.includes(chat.harness as AgentId));
	// The agents with the most chats first, so the marks shown are the ones
	// the person uses most.
	const agents = [...countBy(chats.map((chat) => chat.harness))].sort((a, b) => b[1] - a[1]).map(([agent]) => agent);
	// Only once the scan has found chats to bring in: never while it reads,
	// so the row doesn't appear and then vanish on a computer with none.
	const shown = importable.length > 0 && preview.isSuccess && chats.length > 0;
	useImportOfferShown("onboarding", shown);
	if (!shown) return null;
	// "72 chats · Claude Code and Codex"; past two agents they are counted.
	const who = agents.length > MAX_NAMED_IMPORT_AGENTS
		? t("firstRun.importAgentCount", { count: agents.length })
		: new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(agents.map(agentLabel));
	const summary = `${t("sessionImport.chats", { count: chats.length })} · ${who}`;
	const marks = agents.slice(0, MAX_IMPORT_MARKS);
	return (
		<ul className={ROW_LIST} data-testid="onboarding-import-chats">
			<li>
				{/* The same shape as the Tools page's "N more harnesses" row: the
				    agents' marks, one line, the whole row opens the picker. */}
				<Pressable
					className="flex w-full items-center gap-3 px-4 py-3 text-start transition-colors duration-fast hover:bg-muted/60 focus-visible:bg-muted/60"
					aria-haspopup="dialog"
					onClick={onImport}
				>
					<span className="flex shrink-0 items-center gap-1" aria-hidden="true">
						{marks.map((id) => (
							<AgentAvatar key={id} provider={id} className="size-icon-md" decorative />
						))}
					</span>
					<span className="min-w-0 flex-1">
						<span className="block truncate text-sm text-foreground">{t("sessionImport.offerTitle")}</span>
						<span className="block truncate text-xs text-muted-foreground">{summary}</span>
					</span>
					<span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
						{t("sessionImport.importShort")}
						<ChevronRight className="size-icon-sm" aria-hidden="true" />
					</span>
				</Pressable>
			</li>
		</ul>
	);
}

function WorkDefaultsStep({ onNext, onImport }: { onNext: () => void; onImport: () => void }) {
	const { t } = useTranslation();
	const { settings } = useSettings();
	const intakeAvailable = settings?.trackerIntakeEnabled === true;
	const [choices, setChoices] = useState<ProjectDefaults>(() => readProjectDefaults() ?? INITIAL_PROJECT_DEFAULTS);
	const change = (patch: Partial<ProjectDefaults>) => setChoices((current) => ({ ...current, ...patch }));
	// The reviewer isn't asked here: a ready agent that can review (not every
	// worker agent can), the usual pick first; project settings can change it.
	const { ranked, ranking, labelFor } = useReadyAgents();
	const reviewerIds = ranked.filter((id) => toReviewerHarnessId(id) !== undefined);
	const suggested = reviewerIds.includes(ranking.reviewerAgent) ? ranking.reviewerAgent : reviewerIds[0];
	const reviewer = choices.reviewerAgent && reviewerIds.includes(choices.reviewerAgent) ? choices.reviewerAgent : suggested;
	// One agent for the orchestrator and the workers; projects can split them later.
	const chosenAgent = choices.workerAgent ?? choices.orchestratorAgent;
	const agent = chosenAgent && ranked.includes(chosenAgent) ? chosenAgent : ranked.includes(ranking.workerAgent) ? ranking.workerAgent : ranked[0];
	const save = () =>
		saveProjectDefaults({
			...choices,
			// Nothing ready yet (still checking): new projects rank their own.
			orchestratorAgent: agent,
			workerAgent: agent,
			reviewerAgent: choices.review ? reviewer : undefined,
			assignedIssues: intakeAvailable && choices.assignedIssues,
		});
	const finish = () => {
		save();
		onNext();
	};
	const row = (id: string, key: "archiveOnMerge" | "review" | "fixChecks" | "fixReviewComments" | "assignedIssues", icon: ReactNode, label: string, detail: string) => (
		<CheckRow
			key={id}
			icon={icon}
			label={<label htmlFor={id}>{label}</label>}
			detail={detail}
			wrap
			trailing={<Switch id={id} checked={choices[key]} onCheckedChange={(checked) => change({ [key]: checked })} />}
		/>
	);
	const iconClass = "size-icon-sm text-muted-foreground";
	return (
		<StepSplit title={t("firstRun.defaultsTitle")} body={t("firstRun.defaultsBody")}>
			<ul className={ROW_LIST}>
				{agent ? (
					<CheckRow
						icon={<Code2 className={iconClass} />}
						label={<span id="onboarding-default-agent">{t("firstRun.defaultsAgent")}</span>}
						trailing={<AgentPicker value={agent} options={ranked} labelFor={labelFor} labelledBy="onboarding-default-agent" onChange={(id) => change({ orchestratorAgent: id, workerAgent: id })} />}
					/>
				) : null}
				{row("onboarding-review", "review", <Eye className={iconClass} />, t("firstRun.defaultsReview"), t("firstRun.defaultsReviewDetail"))}
				{row("onboarding-fix-checks", "fixChecks", <ListChecks className={iconClass} />, t("firstRun.defaultsFixChecks"), t("firstRun.defaultsFixChecksDetail"))}
				{row("onboarding-fix-comments", "fixReviewComments", <MessageSquare className={iconClass} />, t("firstRun.defaultsFixComments"), t("firstRun.defaultsFixCommentsDetail"))}
				{row("onboarding-archive-on-merge", "archiveOnMerge", <Archive className={iconClass} />, t("firstRun.defaultsArchive"), t("firstRun.defaultsArchiveDetail"))}
				{intakeAvailable ? row("onboarding-assigned-issues", "assignedIssues", <CircleDot className={iconClass} />, t("firstRun.defaultsIssues"), t("firstRun.defaultsIssuesDetail")) : null}
			</ul>
			{/* The projects an import adds start with the choices above, so they
			    are saved before the picker opens. They take the choices as they
			    are then: a switch changed after the import applies to projects
			    added later, like any project setting, not to the imported ones. */}
			<ImportChatsRow onImport={() => {
				save();
				onImport();
			}} />
			<StepAction>
				<NextButton onClick={finish}>{t("firstRun.continue")}</NextButton>
			</StepAction>
		</StepSplit>
	);
}
