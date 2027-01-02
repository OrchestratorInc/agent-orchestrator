import { useMutation } from "@tanstack/react-query";
import { MAX_PROJECT_DISPLAY_NAME_LEN, ProjectSettingsFormView, ProjectSettingsInputRow, ProjectSettingsRow, ProjectSettingsSection, ProjectSettingsValueRow } from "@aoagents/product-ui";
import { Pencil } from "@/components/app-icons";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { OrchestratorIdentitySaveContext, OrchestratorNameField } from "./projectbots/OrchestratorLookSettings";
import type { ProjectSettingsSaveState, ProjectSettingsSection as SettingsSection } from "./ProjectSettingsForm";
import { deriveRepoHost, deriveRepoPath, IntakeFields, intakeNeedsRule } from "./IntakeFields";
import { ProductExternalLink } from "./ProductExternalLink";
import { AgentModelField, ProjectAttributionCommitTrailerToggle, ProjectAttributionPRFooterToggle, ProjectAutoReviewToggle, ProjectBrowserStartSelect, OrchestratorSummaryToggle, ProjectCoAuthorCommitsToggle, ProjectReviewQuestionToggle, ProjectWorkersRequestReviewToggle } from "./settings/ProjectAgentRoleControls";
import { AutosaveFieldsProvider, useAutosaveFields } from "./settings/AutosaveTextField";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { agentLabel } from "../lib/agent-options";
import { SESSION_SIGN_IN_AGENT } from "../lib/cloud-agents";
import { Button } from "./ui/button";
import { cn } from "../lib/utils";

export type ProjectSettingsDraft = {
	displayName: string;
	defaultBranch: string;
	sessionPrefix: string;
	workerAgent: string;
	orchestratorAgent: string;
	reviewerHarness: string;
	workerModel: string;
	orchestratorModel: string;
	reviewerModel: string;
	workerMode: string;
	orchestratorMode: string;
	reviewerMode: string;
	workerEffort: string;
	orchestratorEffort: string;
	reviewerEffort: string;
	workerPermissions: string;
	orchestratorPermissions: string;
	reviewerPermissions: string;
	autoReview: boolean;
	/** Orchestrator V2: ask in the chat whether to review a ready PR. */
	reviewQuestion?: boolean;
	/** Local-only: workers may ask AO to review their own PRs. */
	workersRequestReview?: boolean;
	/** Local-only: sessions open their desktop browser in a temporary profile. */
	browserTemporary?: boolean;
	/** Orchestrator V2: show the user a "While you were away" summary in the chat. */
	digestEnabled?: boolean;
	/** Cloud-only: agent commits name the AO GitHub App as a co-author. */
	coAuthorCommits?: boolean;
	/** Local-only, Orchestrator attribution beta: add the Co-authored-by trailer to commits. */
	attributionCommitTrailer?: boolean;
	/** Local-only, Orchestrator attribution beta: end PR bodies with the Orchestrator line. */
	attributionPRFooter?: boolean;
	intakeEnabled: boolean;
	intakeRepo: string;
	intakeAssignee: string;
	intakeLabel?: string;
};

const roles = ["worker", "orchestrator", "reviewer"] as const;
/** What a review card in the chat can change while settings are open. */
const REVIEWER_FIELDS = ["reviewerHarness", "reviewerModel", "reviewerMode", "reviewerEffort", "reviewerPermissions"] as const;
const REVIEW_FIELDS = ["autoReview", "reviewQuestion", ...REVIEWER_FIELDS] as const;
const isReviewerField = (field: string) => REVIEWER_FIELDS.some((name) => name === field);
const changedReviewFields = (previous: ProjectSettingsDraft, next: ProjectSettingsDraft) => {
	const reviewerChanged = REVIEWER_FIELDS.some((field) => previous[field] !== next[field]);
	return REVIEW_FIELDS.filter((field) => isReviewerField(field) ? reviewerChanged : previous[field] !== next[field]);
};
const pickFields = (values: ProjectSettingsDraft, fields: readonly (keyof ProjectSettingsDraft)[]) => Object.fromEntries(fields.map((field) => [field, values[field]]));
export type ProjectSettingsRole = typeof roles[number];
export type ProjectAgentPickerProps = {
	role: ProjectSettingsRole;
	draft: ProjectSettingsDraft;
	value: string;
	invalid: boolean;
	disabled?: boolean;
	onChange: (agent: string) => void;
};
type Capabilities = {
	workflow: boolean;
	sessionPrefix: boolean;
	/** Shown in an empty session prefix field: the prefix new sessions get. */
	sessionPrefixPlaceholder?: string;
	intake: boolean;
	reviewer: boolean;
	requiredAgents: boolean;
	workersRequestReview?: boolean;
	browserTemporary?: boolean;
	/**
	 * Orchestrator V2 settings: the page names an orchestrator, not a project.
	 * General holds its name, repositories and what it shows in the chat;
	 * pull request settings get their own page.
	 */
	orchestrator?: boolean;
	coAuthorCommits?: boolean;
	/** Shown while the Orchestrator attribution beta is on (Settings, Advanced). */
	attribution?: boolean;
	nameLimit?: number;
	requiredBranch?: boolean;
	/** Cloud defaults and tuning belong to its runtime, rather than the local catalog. */
	runtimeDefaults?: boolean;
	/** The orchestrator always runs without approvals (Orchestrator V2), so its approval is shown, not chosen. */
	orchestratorBypasses?: boolean;
	/** Cloud keeps each role's agent fixed; its model, effort, and permissions stay editable. Local agents stay editable. */
	lockedAgents?: boolean;
};
type RoleFields = {
	agent: "workerAgent" | "orchestratorAgent" | "reviewerHarness";
	model: "workerModel" | "orchestratorModel" | "reviewerModel";
	mode: "workerMode" | "orchestratorMode" | "reviewerMode";
	effort: "workerEffort" | "orchestratorEffort" | "reviewerEffort";
	permissions: "workerPermissions" | "orchestratorPermissions" | "reviewerPermissions";
};
type ValidationField = "agents" | "displayName" | "defaultBranch" | "tuning";
const roleFields: Record<ProjectSettingsRole, RoleFields> = {
	worker: { agent: "workerAgent", model: "workerModel", mode: "workerMode", effort: "workerEffort", permissions: "workerPermissions" },
	orchestrator: { agent: "orchestratorAgent", model: "orchestratorModel", mode: "orchestratorMode", effort: "orchestratorEffort", permissions: "orchestratorPermissions" },
	reviewer: { agent: "reviewerHarness", model: "reviewerModel", mode: "reviewerMode", effort: "reviewerEffort", permissions: "reviewerPermissions" },
};

// Both persistence adapters render this page. Drafts, validation, autosave and
// common controls live here so a UI change applies to local and Cloud projects.
export function ProjectSettingsEditor({ initialValues, section, capabilities, details, workspaceRepos, repository, renderAgent, defaultReviewer = () => "", modelScope, modelHostId, defaultPermissions, cloudOrgId, reviewerWarning, autoReviewDescription, intakeDescription, save, onSaveState, saveUnchanged = false, disabled = false, intakeWarning, generalExtra, orchestratorExtra, repositories, objective, instructions, workerInstructions, look, refreshOrchestratorDefaults = false }: {
	initialValues: ProjectSettingsDraft;
	section: SettingsSection;
	capabilities: Capabilities;
	details: Array<{ label: string; value: string; href?: string }>;
	workspaceRepos?: Array<{ name: string; relativePath: string; repo?: string }>;
	repository?: string;
	renderAgent: (props: ProjectAgentPickerProps) => ReactNode;
	defaultReviewer?: (draft: ProjectSettingsDraft) => string;
	modelScope: (agent: string) => string;
	/** A Cloud project's organization: its models are Cloud's for the account. */
	cloudOrgId?: string;
	/** Self-hosted daemon whose model catalog the role pickers read. */
	modelHostId?: string;
	/** The mode a role starts in while the project sets none. */
	defaultPermissions?: (agent: string) => string | undefined;
	reviewerWarning?: (agent: string) => string | null;
	autoReviewDescription?: string;
	/** The issue intake row's description, for an intake with rules of its own. */
	intakeDescription?: string;
	/** Shown while intake is on, when another computer also picks up this repository's issues. */
	intakeWarning?: string;
	/** The saved baseline stays authoritative while project queries catch up. */
	save: (values: ProjectSettingsDraft, baseline: ProjectSettingsDraft) => Promise<{ values?: ProjectSettingsDraft; replacementError?: string | null }>;
	onSaveState?: (state: ProjectSettingsSaveState) => void;
	saveUnchanged?: boolean;
	/** Follow Chat choices without overwriting an edited orchestrator selection. */
	refreshOrchestratorDefaults?: boolean;
	/** Read-only sections appended to the General page (e.g. a Cloud project's Coder template). */
	generalExtra?: ReactNode;
	/** The same for Orchestrator V2's General page. */
	orchestratorExtra?: ReactNode;
	/** Orchestrator V2: the orchestrator's repositories, shown on General under its name. */
	repositories?: ReactNode;
	/** Orchestrator V2: its objective, shown on General under its name. */
	objective?: ReactNode;
	/** Orchestrator V2: the user's own instructions to it, under the objective. */
	instructions?: ReactNode;
	/** Orchestrator V2: the instructions every worker gets, last in the Worker card. */
	workerInstructions?: ReactNode;
	/** Orchestrator V2: the bot at the top of General, given its name field. */
	look?: (nameField: ReactNode) => ReactNode;
	/** Pauses autosave and submit, e.g. while the owning host is offline. */
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState(initialValues);
	const saved = useRef(JSON.stringify(initialValues));
	const upstreamOrchestrator = useRef({ agent: initialValues.orchestratorAgent, model: initialValues.orchestratorModel });
	const orchestratorRefreshVersion = useRef(0);
	useEffect(() => {
		const previous = upstreamOrchestrator.current;
		const next = { agent: initialValues.orchestratorAgent, model: initialValues.orchestratorModel };
		upstreamOrchestrator.current = next;
		if (!refreshOrchestratorDefaults || (previous.agent === next.agent && previous.model === next.model)) return;
		orchestratorRefreshVersion.current += 1;
		const baseline = JSON.parse(saved.current) as ProjectSettingsDraft;
		const baselineAgent = baseline.orchestratorAgent;
		const baselineModel = baseline.orchestratorModel;
		baseline.orchestratorAgent = next.agent;
		baseline.orchestratorModel = next.model;
		saved.current = JSON.stringify(baseline);
		setDraft((current) => current.orchestratorAgent === baselineAgent && current.orchestratorModel === baselineModel
			? { ...current, orchestratorAgent: next.agent, orchestratorModel: next.model }
			: current);
	}, [initialValues.orchestratorAgent, initialValues.orchestratorModel, refreshOrchestratorDefaults]);
	const upstreamReviews = useRef(initialValues);
	const upstreamReviewsKey = JSON.stringify(REVIEW_FIELDS.map((field) => initialValues[field]));
	useEffect(() => {
		const previous = upstreamReviews.current;
		upstreamReviews.current = initialValues;
		const changed = changedReviewFields(previous, initialValues);
		if (!refreshOrchestratorDefaults || changed.length === 0) return;
		const baseline = JSON.parse(saved.current) as ProjectSettingsDraft;
		const refreshed = (values: ProjectSettingsDraft, fields: typeof changed) => ({ ...values, ...pickFields(initialValues, fields) });
		saved.current = JSON.stringify(refreshed(baseline, changed));
		setDraft((current) => {
			const reviewerEdited = REVIEWER_FIELDS.some((field) => current[field] !== baseline[field]);
			return refreshed(current, changed.filter((field) => isReviewerField(field) ? !reviewerEdited : current[field] === baseline[field]));
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the key covers every field read here.
	}, [upstreamReviewsKey, refreshOrchestratorDefaults]);
	const failedKey = useRef<{ draft: string; validity?: string; section?: SettingsSection; field?: ValidationField } | undefined>(undefined);
	const [error, setError] = useState<string>();
	const [replacementError, setReplacementError] = useState<string>();
	const [didSave, setDidSave] = useState(false);
	const [showSaving, setShowSaving] = useState(false);
	const [identitySave, setIdentitySave] = useState<"idle" | "saving" | "saved">("idle");
	const identitySaves = useRef(0);
	const reportIdentitySave = useCallback((phase: "idle" | "saving" | "saved") => {
		identitySaves.current += phase === "saving" ? 1 : -1;
		setIdentitySave(identitySaves.current > 0 ? "saving" : phase);
	}, []);
	const [validity, setValidity] = useState({ worker: true, orchestrator: true, reviewer: true });
	const textFields = useAutosaveFields();
	const mutation = useMutation({
		mutationFn: (values: ProjectSettingsDraft) => textFields.context.run(() => save(values, JSON.parse(saved.current) as ProjectSettingsDraft)),
		onMutate: () => ({ version: orchestratorRefreshVersion.current, reviews: upstreamReviews.current }),
		onSuccess: (result, values, started) => {
			const newerRefresh = refreshOrchestratorDefaults && started !== undefined && started.version !== orchestratorRefreshVersion.current;
			const latest = upstreamOrchestrator.current;
			const newerReviews = refreshOrchestratorDefaults && started ? changedReviewFields(started.reviews, upstreamReviews.current) : [];
			const normalized = {
				...(result.values ?? values),
				...(newerRefresh ? { orchestratorAgent: latest.agent, orchestratorModel: latest.model } : {}),
				...pickFields(upstreamReviews.current, newerReviews),
			};
			saved.current = JSON.stringify(normalized);
			failedKey.current = undefined;
			setDraft((current) => {
				if (JSON.stringify(current) === JSON.stringify(values)) return { ...normalized, ...pickFields(current, newerReviews) };
				if (!newerRefresh && normalized.orchestratorAgent !== values.orchestratorAgent && current.orchestratorAgent === values.orchestratorAgent && current.orchestratorModel === values.orchestratorModel) {
					return { ...current, orchestratorAgent: normalized.orchestratorAgent, orchestratorModel: normalized.orchestratorModel, orchestratorMode: normalized.orchestratorMode, orchestratorEffort: normalized.orchestratorEffort, orchestratorPermissions: normalized.orchestratorPermissions };
				}
				if (newerRefresh && current.orchestratorAgent === values.orchestratorAgent && current.orchestratorModel === values.orchestratorModel) {
					return { ...current, orchestratorAgent: latest.agent, orchestratorModel: latest.model };
				}
				return current;
			});
			setReplacementError(result.replacementError ?? undefined);
			setDidSave(true);
		},
		onError: (cause, values) => {
			failedKey.current = { draft: JSON.stringify(values) };
			setError(cause instanceof Error ? cause.message : t("settings.project.saveFailed"));
		},
	});
	const dirty = JSON.stringify(draft) !== saved.current;
	const savedValues = JSON.parse(saved.current) as ProjectSettingsDraft;
	const failed = failedKey.current;
	const failedDraft = failed !== undefined && failed.draft === JSON.stringify(draft) &&
		(failed.validity === undefined || failed.validity === JSON.stringify(validity)) &&
		(failed.section === undefined || failed.section === section);
	const inlineError = failedDraft ? error : undefined;
	const settingRow = (id: string, fields: (keyof ProjectSettingsDraft)[], content: ReactNode) => {
		const changed = fields.some((field) => draft[field] !== savedValues[field]);
		return <div data-testid={`setting-${id}`}>
			{content}
			{changed && inlineError && <p id={`setting-${id}-feedback`} className="px-(--settings-row-inset) pb-2 text-xs text-warning" aria-live="polite">
				{t("settings.project.unsavedChanges")} · {inlineError}
			</p>}
		</div>;
	};
	const intake = { enabled: draft.intakeEnabled, repo: draft.intakeRepo, assignee: draft.intakeAssignee, label: draft.intakeLabel };
	const intakeIncomplete = capabilities.intake && intakeNeedsRule(intake);
	const visibleRoles = capabilities.reviewer ? roles : roles.slice(0, 2);
	const nameLimit = capabilities.nameLimit ?? MAX_PROJECT_DISPLAY_NAME_LEN;
	const nameInvalid = inlineError !== undefined && failed?.field === "displayName";
	const validate = (): { field: ValidationField; message: string } | undefined => {
		if (capabilities.requiredAgents &&
			(section === "agents" || draft.workerAgent !== savedValues.workerAgent || draft.orchestratorAgent !== savedValues.orchestratorAgent) &&
			(!draft.workerAgent || !draft.orchestratorAgent)) return { field: "agents", message: t("settings.project.agentsRequired") };
		if (!draft.displayName.trim()) return { field: "displayName", message: t(capabilities.orchestrator ? "settings.orchestrator.nameRequired" : "settings.project.nameRequired") };
		if ([...draft.displayName.trim()].length > nameLimit && draft.displayName.trim() !== initialValues.displayName.trim()) return { field: "displayName", message: t(capabilities.orchestrator ? "settings.orchestrator.nameTooLong" : "settings.project.nameTooLong", { max: nameLimit }) };
		if (capabilities.requiredBranch && (!draft.defaultBranch.trim() || [...draft.defaultBranch.trim()].length > 255)) return { field: "defaultBranch", message: t("settings.cloudProject.identityValidation") };
		if (visibleRoles.some((role) => !validity[role])) return { field: "tuning", message: t("settings.project.tuningInvalid") };
		return undefined;
	};
	const submit = () => {
		if (disabled || mutation.isPending || intakeIncomplete || (!dirty && !saveUnchanged)) return;
		const problem = validate();
		setError(problem?.message);
		if (problem) {
			failedKey.current = { draft: JSON.stringify(draft), validity: JSON.stringify(validity), section, field: problem.field };
			return;
		}
		setReplacementError(undefined);
		setDidSave(false);
		mutation.mutate(draft);
	};
	useEffect(() => {
		if (error && !failedDraft) {
			failedKey.current = undefined;
			setError(undefined);
		}
	}, [draft, error, failedDraft, validity, section]);
	useEffect(() => {
		if (disabled || !dirty || mutation.isPending || failedDraft) return;
		const timeout = window.setTimeout(submit, 650);
		return () => window.clearTimeout(timeout);
	}, [disabled, draft, dirty, mutation.isPending, validity, failedDraft, section]);
	useEffect(() => {
		if (!mutation.isPending) { setShowSaving(false); return; }
		const timeout = window.setTimeout(() => setShowSaving(true), 200);
		return () => window.clearTimeout(timeout);
	}, [mutation.isPending]);
	const { dirty: textDirty, blocked: textBlocked, saving: textSaving, failed: textFailed, saved: textSaved } = textFields;
	useEffect(() => {
		const ownPhase = error ? "failed" : mutation.isPending ? showSaving ? "saving" : "pending" : dirty && !intakeIncomplete ? "pending" : identitySave === "saving" ? "saving" : didSave ? "saved" : identitySave;
		const ownBusy = ownPhase === "failed" || ownPhase === "pending" || ownPhase === "saving";
		const textPhase = textSaving ? "saving" : textFailed ? "failed" : textSaved && !textDirty ? "saved" : undefined;
		const fromText = !ownBusy && textPhase !== undefined && !(ownPhase === "saved" && textPhase === "saved");
		onSaveState?.({
			phase: fromText ? textPhase : ownPhase,
			dirty: (dirty && !intakeIncomplete) || textDirty,
			requestPending: mutation.isPending || identitySave === "saving" || textSaving,
			error,
			replacementError,
			blocked: textBlocked,
			shownInline: fromText,
		});
	}, [dirty, didSave, error, identitySave, intakeIncomplete, mutation.isPending, onSaveState, replacementError, showSaving, textBlocked, textDirty, textFailed, textSaved, textSaving]);
	useEffect(() => () => onSaveState?.({ phase: "idle" }), [onSaveState]);
	useEffect(() => {
		if (identitySave !== "saved") return;
		const timeout = window.setTimeout(() => setIdentitySave("idle"), 1800);
		return () => window.clearTimeout(timeout);
	}, [identitySave]);
	useEffect(() => {
		if (!didSave) return;
		const timeout = window.setTimeout(() => setDidSave(false), 1800);
		return () => window.clearTimeout(timeout);
	}, [didSave]);
	const submitAll = () => {
		const hadText = textFields.flush();
		if (!hadText || dirty) submit();
	};
	const patch = (values: Partial<ProjectSettingsDraft>) => setDraft((current) => ({ ...current, ...values }));
	const warning = reviewerWarning?.(draft.reviewerHarness);
	const nameLabel = t(capabilities.orchestrator ? "settings.orchestrator.name" : "settings.project.name");
	const nameRow = settingRow("displayName", ["displayName"], <ProjectSettingsInputRow id="projectName" label={nameLabel} editLabel={t("settings.field.edit", { label: nameLabel })} editIcon={<Pencil className="settings-inline-edit-icon" aria-hidden="true" />} value={draft.displayName} describedBy={inlineError && draft.displayName !== savedValues.displayName ? "setting-displayName-feedback" : undefined} invalid={nameInvalid} onChange={(displayName) => patch({ displayName })} />);
	const intakeSection = capabilities.intake && <ProjectSettingsSection large={capabilities.orchestrator} title={t("settings.project.issues")} grouped>{settingRow("intake", ["intakeEnabled", "intakeRepo", "intakeAssignee", "intakeLabel"], <IntakeFields variant="settings" description={intakeDescription} form={intake} onChange={(values) => patch({ intakeEnabled: values.enabled ?? draft.intakeEnabled, intakeRepo: values.repo ?? draft.intakeRepo, intakeAssignee: values.assignee ?? draft.intakeAssignee, intakeLabel: values.label ?? draft.intakeLabel })} repoPreview={{ value: draft.intakeRepo.trim() || deriveRepoPath(repository ?? ""), host: deriveRepoHost(repository ?? "") }} />)}{draft.intakeEnabled && intakeWarning ? <p className="px-(--settings-row-inset) text-xs text-warning" role="status">{intakeWarning}</p> : null}</ProjectSettingsSection>;
	const pullRequests = <>
		<ProjectSettingsSection title={t(section === "pullRequests" && capabilities.attribution ? "settings.project.reviews" : "settings.project.pullRequests")} titleHidden={section === "pullRequests" && !capabilities.attribution} grouped>
			{settingRow("autoReview", ["autoReview"], <ProjectAutoReviewToggle description={autoReviewDescription} checked={draft.autoReview} onCheckedChange={(autoReview) => patch({ autoReview })} />)}
			{capabilities.orchestrator && draft.reviewQuestion !== undefined && settingRow("reviewQuestion", ["reviewQuestion"], <ProjectReviewQuestionToggle checked={draft.reviewQuestion} onCheckedChange={(reviewQuestion) => patch({ reviewQuestion })} />)}
			{capabilities.workersRequestReview && settingRow("workersRequestReview", ["workersRequestReview"], <ProjectWorkersRequestReviewToggle checked={draft.workersRequestReview ?? false} onCheckedChange={(workersRequestReview) => patch({ workersRequestReview })} />)}
			{capabilities.coAuthorCommits && settingRow("coAuthorCommits", ["coAuthorCommits"], <ProjectCoAuthorCommitsToggle checked={draft.coAuthorCommits ?? true} onCheckedChange={(coAuthorCommits) => patch({ coAuthorCommits })} />)}
		</ProjectSettingsSection>
		{capabilities.attribution && <ProjectSettingsSection title={t("settings.project.attribution")} grouped>
			{settingRow("attributionCommitTrailer", ["attributionCommitTrailer"], <ProjectAttributionCommitTrailerToggle checked={draft.attributionCommitTrailer ?? true} onCheckedChange={(attributionCommitTrailer) => patch({ attributionCommitTrailer })} />)}
			{settingRow("attributionPRFooter", ["attributionPRFooter"], <ProjectAttributionPRFooterToggle checked={draft.attributionPRFooter ?? true} onCheckedChange={(attributionPRFooter) => patch({ attributionPRFooter })} />)}
		</ProjectSettingsSection>}
	</>;
	const busy = disabled || mutation.isPending;
	const pageClass = "flex min-w-0 flex-col gap-(--size-settings-section-gap)";
	// A text field keeps what is typed while the page saves, so only the controls around it are disabled.
	const hasTextField = (section === "general" && Boolean(objective || instructions)) || (section === "agents" && Boolean(workerInstructions));
	const controls = (content: ReactNode, className?: string) => hasTextField ? <fieldset disabled={busy} className={cn("min-w-0", className)}>{content}</fieldset> : content;
	const page = (content: ReactNode) => hasTextField ? <div className={pageClass}>{content}</div> : <fieldset disabled={busy} className={pageClass}>{content}</fieldset>;
	return <ProjectSettingsFormView id="project-settings-form" className={`project-settings-form${capabilities.runtimeDefaults ? " cloud-project-settings-form" : ""}`} onSubmit={submitAll}>
		<AutosaveFieldsProvider value={textFields.context}>
		{page(section === "general" && capabilities.orchestrator ? <OrchestratorIdentitySaveContext.Provider value={reportIdentitySave}>
				{controls(look
					? <ProjectSettingsSection title={t("settings.orchestrator.details")} titleHidden>
						{look(settingRow("displayName", ["displayName"], <OrchestratorNameField id="projectName" label={nameLabel} value={draft.displayName} describedBy={inlineError && draft.displayName !== savedValues.displayName ? "setting-displayName-feedback" : undefined} invalid={nameInvalid} onChange={(displayName) => patch({ displayName })} />))}
					</ProjectSettingsSection>
					: <ProjectSettingsSection title={t("settings.orchestrator.details")} titleHidden grouped>
						{nameRow}
					</ProjectSettingsSection>)}
				{objective}
				{instructions}
				{controls(<>
				{repositories}
				{intakeSection}
				<ProjectSettingsSection large title={t("settings.orchestrator.chat")} grouped>
					{settingRow("summary", ["digestEnabled"], <OrchestratorSummaryToggle checked={draft.digestEnabled ?? false} onCheckedChange={(digestEnabled) => patch({ digestEnabled })} />)}
				</ProjectSettingsSection>
				{orchestratorExtra}
				</>, pageClass)}
			</OrchestratorIdentitySaveContext.Provider> : section === "pullRequests" ? <>
				{capabilities.workflow ? pullRequests : <p className="px-(--settings-row-inset) text-sm text-settings-muted">{t("settings.orchestrator.pullRequestsNoRepo")}</p>}
			</> : section === "general" ? <>
				<ProjectSettingsSection title={t("settings.project.details")} grouped>
					{nameRow}
					{details.map((detail) => <ProjectSettingsValueRow key={detail.label} {...detail} externalLink={ProductExternalLink} />)}
				</ProjectSettingsSection>
				{workspaceRepos && <ProjectSettingsSection title={t("settings.project.workspaceRepos")} grouped>
					{workspaceRepos.length ? workspaceRepos.map((repo) => <ProjectSettingsRow key={repo.name} label={repo.name}><span className="settings-row-value">{repo.relativePath}{repo.repo ? ` · ${repo.repo}` : ""}</span></ProjectSettingsRow>) : <div className="settings-row-bar text-sm text-settings-muted">{t("settings.project.childReposEmpty")}</div>}
				</ProjectSettingsSection>}
				{capabilities.workflow && <>
					<ProjectSettingsSection title={t("settings.project.worktrees")} grouped>
						{settingRow("defaultBranch", ["defaultBranch"], <ProjectSettingsInputRow id="defaultBranch" label={t("settings.project.defaultBranch")} editLabel={t("settings.field.edit", { label: t("settings.project.defaultBranch") })} editIcon={<Pencil className="settings-inline-edit-icon" aria-hidden="true" />} value={draft.defaultBranch} placeholder={capabilities.requiredBranch ? undefined : "auto"} describedBy={inlineError && draft.defaultBranch !== savedValues.defaultBranch ? "setting-defaultBranch-feedback" : undefined} invalid={inlineError !== undefined && failed?.field === "defaultBranch"} onChange={(defaultBranch) => patch({ defaultBranch })} />)}
						{capabilities.sessionPrefix && settingRow("sessionPrefix", ["sessionPrefix"], <ProjectSettingsInputRow id="sessionPrefix" label={t("settings.project.sessionPrefix")} editLabel={t("settings.field.edit", { label: t("settings.project.sessionPrefix") })} editIcon={<Pencil className="settings-inline-edit-icon" aria-hidden="true" />} value={draft.sessionPrefix} placeholder={capabilities.sessionPrefixPlaceholder ?? "ao"} describedBy={inlineError && draft.sessionPrefix !== savedValues.sessionPrefix ? "setting-sessionPrefix-feedback" : undefined} onChange={(sessionPrefix) => patch({ sessionPrefix })} />)}
					</ProjectSettingsSection>
					{intakeSection}
					{pullRequests}
				</>}
				{capabilities.browserTemporary && <ProjectSettingsSection title={t("settings.project.browser")} grouped>
					{settingRow("browserTemporary", ["browserTemporary"], <ProjectBrowserStartSelect temporary={draft.browserTemporary ?? false} onChange={(browserTemporary) => patch({ browserTemporary })} />)}
				</ProjectSettingsSection>}
				{generalExtra}
			</> : <>
				{visibleRoles.map((role) => {
					const fields = roleFields[role];
					const selectedAgent = draft[fields.agent];
					const agent = selectedAgent || (role === "reviewer" ? defaultReviewer(draft) : "");
					// With no reviewer configured, review runs with the worker agent's own
					// model and effort when that agent is also the reviewer. Show that, and
					// keep it when the user pins the reviewer by editing one field.
					const inheritsWorker = role === "reviewer" && !selectedAgent && agent !== "" && agent === draft.workerAgent;
					// The saved model is read the same way from what the project holds, so a
					// reviewer that inherited the worker's model keeps it once a pick sets the
					// reviewer's own agent, until that pick is saved.
					const savedSelected = savedValues[fields.agent];
					const savedAgent = savedSelected || (role === "reviewer" ? defaultReviewer(savedValues) : "");
					const savedInherits = role === "reviewer" && !savedSelected && savedAgent !== "" && savedAgent === savedValues.workerAgent;
					const savedModel = savedAgent !== agent ? "" : savedInherits ? savedValues.workerModel : savedValues[fields.model];
					const neverAsks = Boolean(capabilities.runtimeDefaults) && agent === SESSION_SIGN_IN_AGENT;
					const updateConfig = (key: RoleFields["model"] | RoleFields["mode"] | RoleFields["effort"] | RoleFields["permissions"], value: string) => setDraft((current) => ({
						...current,
						...(role === "reviewer" && !current.reviewerHarness && agent
							? { reviewerHarness: agent, ...(agent === current.workerAgent ? { reviewerModel: current.workerModel, reviewerEffort: current.workerEffort } : {}) }
							: {}),
						[key]: value,
					}));
					const updatePermissions = (value: string) => setDraft((current) => ({
						...current,
						...(role === "reviewer" && !current.reviewerHarness && agent
							? { reviewerHarness: agent, ...(agent === current.workerAgent ? { reviewerModel: current.workerModel, reviewerEffort: current.workerEffort } : {}) }
							: {}),
						[fields.permissions]: value,
					}));
					return <ProjectSettingsSection key={role} title={t(`settings.models.${role}Role`)} grouped>
						{controls(<>
						{/* A warning wraps onto its own line under the whole row, starting at the label. Top-aligned, so it grows the row downward and moves nothing; the control-height label box keeps "Agent" level with the pickers. */}
						{settingRow(`${role}-agent`, [fields.agent, fields.model, fields.mode, fields.effort], <ProjectSettingsRow label={t("settings.project.agent")} className="flex-wrap items-start justify-end gap-x-2 gap-y-1.5 [&>:first-child]:mr-auto [&>:first-child]:min-h-control-md [&>:last-child]:contents"><div className="contents"><div className="min-w-0">{renderAgent({ disabled: capabilities.lockedAgents, role, draft, value: selectedAgent, invalid: inlineError !== undefined && failed?.field === "agents" && !selectedAgent, onChange: (value) => setDraft((current) => ({ ...current, [fields.agent]: value, ...(value !== current[fields.agent] ? { [fields.model]: "", [fields.mode]: "", [fields.effort]: "", ...(role === "reviewer" || capabilities.runtimeDefaults ? { [fields.permissions]: "" } : {}) } : {}) })) })}</div>
						<div className="contents"><AgentModelField pinCatalogDefaults warningClassName="order-last basis-full px-0" role={role} agentId={agent} projectId={modelScope(agent)} hostId={modelHostId} cloudOrgId={cloudOrgId} model={inheritsWorker ? draft.workerModel : draft[fields.model]} savedModel={savedModel} mode={draft[fields.mode]} effort={inheritsWorker ? draft.workerEffort : draft[fields.effort]}
							allowCustomFallback={capabilities.runtimeDefaults} followCatalogDefaults={!capabilities.runtimeDefaults}
							supportedEfforts={capabilities.runtimeDefaults ? agent === "codex" ? ["low", "medium", "high", "xhigh", "max"] : agent === "claude-code" ? ["low", "medium", "high", "max"] : undefined : undefined}
							emptyLabel={capabilities.runtimeDefaults && agent === "" ? t("settings.cloudProject.sessionModel") : undefined}
							independentMode={capabilities.runtimeDefaults && agent === "cursor"}
							onModelChange={(value) => updateConfig(fields.model, value)} onModeChange={(value) => updateConfig(fields.mode, value)} onEffortChange={(value) => updateConfig(fields.effort, value)} onValidityChange={(valid) => setValidity((current) => current[role] === valid ? current : { ...current, [role]: valid })} />
							{capabilities.runtimeDefaults && agent === "cursor" && <SettingsOptionMenu aria-label={t(`settings.models.${role}Mode`)} value={draft[fields.mode]} triggerClassName="w-fit" options={[{ value: "", label: t("settings.cloudProject.agentMode") }, { value: "plan", label: t("settings.cloudProject.plan") }, { value: "ask", label: t("settings.cloudProject.ask") }]} onChange={(value) => updateConfig(fields.mode, value)} />}
						</div></div></ProjectSettingsRow>)}
						{/* Local reviewers run with a fixed approval mode chosen by each reviewer adapter, so a reviewer value would never apply. */}
						{(role !== "reviewer" || capabilities.runtimeDefaults) && settingRow(`${role}-permissions`, [fields.permissions], <><ProjectSettingsRow label={t("settings.project.approval")}><div className="min-w-0"><ProjectRolePermissions role={role} agent={agent} value={draft[fields.permissions] || (defaultPermissions?.(agent) ?? "")} runtimeDefaults={capabilities.runtimeDefaults} bypasses={neverAsks || (role === "orchestrator" && capabilities.orchestratorBypasses)} describedBy={neverAsks ? `${role}-never-asks` : undefined} onChange={updatePermissions} /></div></ProjectSettingsRow>
							{neverAsks && <p id={`${role}-never-asks`} className="px-(--settings-row-inset) pb-2 text-xs text-settings-muted">{t("settings.cloudProject.neverAsks", { agent: agentLabel(agent) })}</p>}</>)}
						</>)}
						{role === "worker" ? workerInstructions : null}
					</ProjectSettingsSection>;
				})}
				{capabilities.requiredAgents && (!draft.workerAgent || !draft.orchestratorAgent) && <p className="px-(--settings-row-inset) text-xs text-error" role="alert">{t("settings.project.agentsRequired")}</p>}
				{warning && <p className="px-(--settings-row-inset) text-xs text-warning" role="status">{warning}</p>}
			</>)}
		</AutosaveFieldsProvider>
		{error && !onSaveState && <p role="alert" className="px-(--settings-row-inset) text-xs text-error">{error}</p>}
		{!onSaveState && <div className="flex justify-end"><Button type="submit" loading={mutation.isPending} loadingLabel={t("settings.project.saving")} disabled={!dirty}>{t("files.saveFile")}</Button></div>}
	</ProjectSettingsFormView>;
}

function ProjectRolePermissions({ role, agent, value, runtimeDefaults, bypasses, describedBy, onChange }: { role: ProjectSettingsRole; agent: string; value: string; runtimeDefaults?: boolean; bypasses?: boolean; describedBy?: string; onChange: (value: string) => void }) {
	const { t } = useTranslation();
	const label = t("settings.project.roleApproval", { role: t(`settings.models.${role}Role`) });
	const values = runtimeDefaults ? ["", "default", "auto", ...(agent === "opencode" ? [] : ["accept-edits"]), "bypass-permissions"] : [...(agent === "codex" ? [] : ["default"]), "auto", "accept-edits", "bypass-permissions"];
	const options = values.map((permission) => ({ value: permission, label: permission === "" ? t("settings.cloudProject.sessionPolicy") : permission === "default" ? t(agent === "claude-code" ? "settings.project.permissionUseClaude" : "settings.project.permissionUseAgent") : t(permission === "accept-edits" ? "settings.project.permissionAcceptEdits" : permission === "auto" ? "settings.project.permissionAuto" : "settings.project.permissionBypass") }));
	return <SettingsOptionMenu aria-label={label} aria-describedby={describedBy} value={bypasses ? "bypass-permissions" : runtimeDefaults ? value : value === "default" && agent === "codex" ? "bypass-permissions" : value || "auto"} options={options} disabled={bypasses || (runtimeDefaults && !agent)} placeholder={t("settings.project.permissionNotReported")} triggerClassName="w-fit" onChange={onChange} />;
}
