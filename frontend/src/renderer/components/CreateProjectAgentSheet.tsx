import {
	canSubmitProjectSetup,
	ProjectSetupFormView,
	ProjectSetupHeaderView,
} from "@aoagents/product-ui";
import { useUiStore } from "../stores/ui-store";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronLeft, TriangleAlert, X, type AppIcon } from "@/components/app-icons";
import { memo, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { components } from "../../api/schema";
import { AGENT_OPTIONS, agentLabel } from "../lib/agent-options";
import {
	buildRankedAgentOptions,
	isLaunchableAgent,
	DEFAULT_AGENT_PRIORITY_RANK,
	type AgentInfo,
	unknownAgentReadiness,
} from "../lib/agent-select-options";
import { cn } from "../lib/utils";
import { readProjectDefaults } from "../lib/project-defaults";
import { getGitHubStatus } from "../lib/github-daemon";
import { useAgentManagementMenu } from "../hooks/useAgentManagementMenu";
import { AgentAvatar } from "./AgentAvatar";
import { FieldDefaultHint } from "./FieldDefaultHint";
import { buildIntake, type IntakeForm, IntakeFields, intakeNeedsRule } from "./IntakeFields";
import { AgentSelectMenuItem } from "./settings/AgentSelectMenuItem";
import { SettingsRow } from "./settings/SettingsRow";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import type { ProjectKind } from "../types/workspace";
import { Label } from "./ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { appI18n } from "../i18n";
import { Button } from "./ui/button";

type TrackerIntakeConfig = components["schemas"]["TrackerIntakeConfig"];

// What the setup sheet still asks for. Agents are not chosen here: the
// project starts on the most preferred ready agent (see defaultProjectAgents)
// and project settings can change it.
export type CreateProjectSetup = {
	trackerIntake?: TrackerIntakeConfig;
};

const EMPTY_INTAKE: IntakeForm = { enabled: false, repo: "", assignee: "", label: "" };
const AGENT_MENU_WIDTH = "w-56! min-w-56! max-w-56!";
type CreateProjectAgentSheetProps = {
	preparedClonePath?: string;
	onKeepCheckout?: () => void;
	error?: string | null;
	action?: "create" | "clone";
	connected?: boolean;
	intakeVisible?: boolean;
	// Whether intake applies is still unknown; hold Create until it is.
	settingsLoading?: boolean;
	isCreating: boolean;
	isInitializing?: boolean;
	kind: ProjectKind;
	onOpenChange: (open: boolean) => void;
	onBack?: () => void;
	onSubmit: (setup: CreateProjectSetup) => Promise<void>;
	open: boolean;
	path: string | null;
	repositorySetupNeeded?: boolean;
	repositorySetupWarning?: string | null;
	shake?: boolean;
};

type SheetError = {
	title: string;
	message: string;
	tone: "warning" | "error";
};

function projectSheetError(error: string, action: "create" | "clone"): SheetError {
	const setupMessage = error.replace(/^Setup failed:\s*/i, "").trim();
	const codeMatch = setupMessage.match(/\(([A-Z0-9_]+)\)\s*$/);
	const code = codeMatch?.[1];
	const message = codeMatch ? setupMessage.slice(0, codeMatch.index).trim() : setupMessage;

	switch (code) {
		case "PROJECT_PATH_NOT_REPO_ROOT":
			return {
				title: appI18n.t("createProject.error.notRepoRootTitle"),
				message: appI18n.t("createProject.error.notRepoRootBody"),
				tone: "warning",
			};
		case "PROJECT_BARE_REPOSITORY":
			return {
				title: appI18n.t("createProject.error.bareTitle"),
				message: appI18n.t("createProject.error.bareBody"),
				tone: "warning",
			};
		case "UNSUPPORTED_GIT_REPO":
			return {
				title: appI18n.t("createProject.error.unsupportedTitle"),
				message: appI18n.t("createProject.error.unsupportedBody"),
				tone: "warning",
			};
		default:
			return {
				title: error.toLowerCase().startsWith("setup failed:")
					? appI18n.t("createProject.error.setupFailedTitle")
					: action === "clone"
						? appI18n.t("createProject.cloneFailedTitle")
						: appI18n.t("createProject.error.createFailedTitle"),
				message: message || appI18n.t("createProject.error.tryAgain"),
				tone: "error",
			};
	}
}

export function CreateProjectAgentSheet({
	preparedClonePath,
	onKeepCheckout,
	action = "create",
	connected = true,
	error,
	intakeVisible = false,
	settingsLoading = false,
	isCreating,
	isInitializing = false,
	kind,
	onBack,
	onOpenChange,
	onSubmit,
	open,
	path,
	repositorySetupNeeded = false,
	repositorySetupWarning = null,
	shake = false,
}: CreateProjectAgentSheetProps) {
	const { t } = useTranslation();
	// Settings opens as a page in the center pane; step aside so it is not hidden behind this modal.
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const displayedAction = useRef(action);
	const displayedError = useRef(error);
	const displayedOnBack = useRef(onBack);
	if (open) {
		displayedAction.current = action;
		displayedError.current = error;
		displayedOnBack.current = onBack;
	}
	const isBusy = isCreating || isInitializing;
	const [intake, setIntake] = useState<IntakeForm>(EMPTY_INTAKE);
	const intakeIncomplete = intakeVisible && intakeNeedsRule(intake);
	const canSubmit =
		canSubmitProjectSetup({
			intakeEnabled: intakeVisible && intake.enabled,
			intakeAssignee: intake.assignee,
		}) &&
		!intakeIncomplete &&
		!isBusy &&
		!settingsLoading &&
		connected;
	const sheetError = displayedError.current
		? projectSheetError(displayedError.current, displayedAction.current)
		: null;
	const wasOpen = useRef(false);
	// Each opening, so a login answered after the sheet closed and opened again is dropped.
	const openCount = useRef(0);

	useEffect(() => {
		if (open && !wasOpen.current) {
			setIntake(EMPTY_INTAKE);
			// Onboarding's "Start work on issues assigned to me" turns intake on
			// for the GitHub user AO is signed in as, once the daemon says who that
			// is. Without a login it stays off: on with no assignee would hold
			// Create until the person filled a rule in.
			if (readProjectDefaults()?.assignedIssues) {
				const opening = ++openCount.current;
				void getGitHubStatus()
					.then(({ login }) => {
						if (!login || openCount.current !== opening) return;
						// Unless the person set intake up themselves meanwhile.
						setIntake((current) => (current.enabled || current.assignee ? current : { ...EMPTY_INTAKE, enabled: true, assignee: login }));
					})
					.catch(() => undefined);
			}
		}
		wasOpen.current = open;
	}, [open]);

	if (isBusy) return null;

	return (
		<Dialog.Root
			open={open && !settingsOpen}
			onOpenChange={(next) => {
				if (isBusy) return;
				onOpenChange(next);
			}}
		>
			<Dialog.Portal>
				<Dialog.Content data-slot="dialog-content"
					className={cn("fixed left-1/2 top-1/2 z-overlay w-dialog-lg -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-lg border border-(--color-border-overlay) bg-popover p-0 text-popover-foreground shadow-(--shadow-popover) data-[state=open]:animate-modal-in data-[state=closed]:animate-modal-out motion-reduce:animate-none", shake && "modal-shake")}
				>
					<ProjectSetupHeaderView
						CloseButton={ProjectSheetCloseButton}
						Description={ProjectSheetDescription}
						Title={ProjectSheetTitle}
						closeIcon={<X className="size-icon-md" aria-hidden="true" />}
						closeLabel={t("createProject.closeAgents")}
						disabled={isBusy}
						leadingAction={
							displayedOnBack.current ? (
								<Button
									type="button"
									variant="secondary"
									size="icon"
									aria-label={t("createProject.cloneBackToDetails")}
									disabled={isBusy}
								onClick={displayedOnBack.current}
								>
									<ChevronLeft className="size-icon-md" aria-hidden="true" />
								</Button>
							) : undefined
						}
						path={path ?? ""}
						showPath={false}
						title={
							kind === "workspace"
								? t("createProject.setupWorkspace")
								: t("createProject.setupProject")
						}
					/>
					{preparedClonePath ? <p className="px-4 pt-3 text-label text-muted-foreground">{t("createProject.cloneReady", { path: preparedClonePath })}</p> : null}
					<ProjectSetupFormView
						alert={
							sheetError
								? {
										...sheetError,
										icon: (
											<TriangleAlert
												className={
													sheetError.tone === "warning"
														? "mt-0.5 size-icon-sm shrink-0 text-warning"
														: "mt-0.5 size-icon-sm shrink-0 text-destructive"
												}
												aria-hidden="true"
											/>
										),
									}
								: null
						}
						canSubmit={canSubmit}
						intakeControl={
							intakeVisible ? (
								<IntakeFields
									form={intake}
									onChange={(patch) => setIntake((f) => ({ ...f, ...patch }))}
									compact
									controlClassName="agents-sheet-control"
									labelClassName="agents-sheet-label"
								/>
							) : null
						}
						onSubmit={() =>
							void onSubmit({ trackerIntake: intakeVisible ? buildIntake(intake) : undefined })
						}
						setupNotice={
							repositorySetupNeeded
								? { message: t("createProject.gitSetupNotice"), warning: repositorySetupWarning }
								: null
						}
						actions={
							<Button
								type="submit"
								variant="primary"
								disabled={!canSubmit}
								className={cn(
									"gap-2",
									(isCreating || isInitializing) && "before:size-icon-sm before:shrink-0 before:animate-spin before:rounded-full before:border-2 before:border-current before:border-r-transparent before:content-['']",
								)}
							>
								{
									preparedClonePath && error && !isBusy ? t("createProject.cloneRetrySetup") : isInitializing
										? t("createProject.settingUp")
										: isCreating
											? action === "clone"
												? t("createProject.cloning")
												: t("createProject.creating")
											: action === "clone"
												? t("createProject.clone")
												: kind === "workspace"
													? t("createProject.createWorkspaceAndStart")
													: t("createProject.createAndStart")
								}
							</Button>
						}
					/>
					{onKeepCheckout ? <div className="px-4 pb-4"><Button type="button" variant="secondary" disabled={isBusy} onClick={onKeepCheckout}>{t("createProject.cloneKeepCheckout")}</Button></div> : null}
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}

// Slotted so Interface v2's dialog title and description type reaches them.
function ProjectSheetTitle(props: ComponentProps<typeof Dialog.Title>) {
	return <Dialog.Title data-slot="dialog-title" {...props} />;
}

function ProjectSheetDescription(props: ComponentProps<typeof Dialog.Description>) {
	return <Dialog.Description data-slot="dialog-description" {...props} />;
}

function ProjectSheetCloseButton({
	children,
	disabled,
	"aria-label": ariaLabel,
}: {
	children: ReactNode;
	disabled: boolean;
	"aria-label": string;
}) {
	return (
		<Dialog.Close asChild>
			<Button type="button" variant="quiet" size="icon" aria-label={ariaLabel} disabled={disabled}>
				{children}
			</Button>
		</Dialog.Close>
	);
}

export const RequiredAgentField = memo(function RequiredAgentField({
	agents,
	disabled = false,
	hint,
	icon,
	id,
	invalid = false,
	label,
	onChange,
	placeholder,
	hostId,
	manageAgents = true,
	manageView = "local",
	triggerClassName,
	managementLabel: managementLabelOverride,
	labelClassName,
	contentClassName,
	value,
	variant = "stacked",
}: {
	agents?: AgentInfo[];
	disabled?: boolean;
	/** Caption beside the label, e.g. naming where a preselected default came from. */
	hint?: string;
	icon?: AppIcon;
	id: string;
	invalid?: boolean;
	label: string;
	onChange: (value: string) => void;
	placeholder: string;
	hostId?: string;
	/** Cloud tasks use remote availability, not this computer's Harness settings. */
	manageAgents?: boolean;
	/** Which Harness settings view "manage" opens: local logins or cloud connections. */
	manageView?: "local" | "cloud";
	triggerClassName?: string;
	/** Optional shorter action copy for compact selectors. */
	managementLabel?: string;
	labelClassName?: string;
	contentClassName?: string;
	value: string;
	variant?: "stacked" | "settings-row" | "settings-control" | "chip";
}) {
	const { t } = useTranslation();
	const fallbackAgents: AgentInfo[] = AGENT_OPTIONS.map((agent) => unknownAgentReadiness(agent, agentLabel(agent)));
	const options = buildRankedAgentOptions({
		agents,
		priorityRank: DEFAULT_AGENT_PRIORITY_RANK,
		fallbackAgents,
	});

	const selectedOption = options.find((agent) => agent.id === value) ?? (value ? unknownAgentReadiness(value, agentLabel(value)) : undefined);
	const hasReadinessSnapshot = agents !== undefined;
	const needsSetup = manageAgents && hasReadinessSnapshot && Boolean(selectedOption && !isLaunchableAgent(selectedOption));
	const visibleOptions = manageAgents && hasReadinessSnapshot ? options.filter(isLaunchableAgent) : options;
	// Named either way: with no view, Settings would follow the routed project, and
	// a local project's picker can sit over a Cloud one.
	const management = useAgentManagementMenu(needsSetup ? value : undefined, hostId, manageView);
	const manageLabel = managementLabelOverride ?? (manageView === "cloud" ? t("agentSelector.manageCloud") : t("agentSelector.manage"));
	const managementAction = manageAgents ? { label: manageLabel, onSelect: management.requestManagement } : undefined;
	const setupHint = needsSetup ? <span className="text-xs text-muted-foreground">{t("agentSelector.needsSetup")}</span> : null;

	if (variant === "settings-row" || variant === "settings-control") {
		const menuOptions = visibleOptions.map((agent) => ({
			value: agent.id,
			label: agent.label,
			disabled: agent.disabled,
		}));

		const control = (
				<SettingsOptionMenu
					aria-label={label}
					value={value}
					placeholder={placeholder}
					options={menuOptions}
					action={managementAction}
					emptyLabel={manageAgents ? t("agentSelector.noneReady") : undefined}
					triggerRef={management.triggerRef}
					onCloseAutoFocus={management.onCloseAutoFocus}
					disabled={disabled}
					onChange={onChange}
					triggerClassName={cn(variant === "settings-control" && "w-fit", invalid && "text-error")}
					menuClassName={cn("settings-agent-menu-surface", AGENT_MENU_WIDTH)}
					menuItemClassName="settings-agent-menu-item"
					renderTrigger={() => (
						<span className="flex min-w-0 items-center gap-2">
							{selectedOption ? <AgentAvatar provider={selectedOption.id} className="size-icon-md" /> : null}
							<span className="min-w-0 truncate">{selectedOption?.label ?? placeholder}</span>
							{setupHint}
						</span>
					)}
					renderMenuItem={(option, selected) => {
						const agent = options.find((entry) => entry.id === option.value);
						if (!agent) return option.label;
						return (
							<AgentSelectMenuItem
								agentId={agent.id}
								label={agent.label}
								selected={selected}
								status={agent.status}
								statusTone={agent.statusTone}
								disabled={agent.disabled}
							/>
						);
					}}
				/>
		);
		return variant === "settings-row" ? <SettingsRow icon={icon} label={label}>{control}</SettingsRow> : control;
	}

	// Chip: the value reads as part of a sentence ("Runs with Codex") rather than
	// as a form field, so the label is carried by that sentence, not by a <Label>.
	// Built on the same SettingsOptionMenu as the settings-row variant (and the
	// model chip beside it) so both halves of the pill share one dropdown
	// component instead of a Select-based menu and a DropdownMenu-based one.
	if (variant === "chip") {
		const menuOptions = visibleOptions.map((agent) => ({
			value: agent.id,
			label: agent.label,
			disabled: agent.disabled,
		}));

		return (
			<SettingsOptionMenu
				aria-label={label}
				value={value}
				placeholder={placeholder}
				options={menuOptions}
				action={managementAction}
				emptyLabel={manageAgents ? t("agentSelector.noneReady") : undefined}
				triggerRef={management.triggerRef}
				onCloseAutoFocus={management.onCloseAutoFocus}
				disabled={disabled}
				onChange={onChange}
				menuAlign="start"
				triggerClassName={cn(
					"composer-chip composer-toolbar-option w-full justify-between",
					invalid && "text-error",
					triggerClassName,
				)}
				menuClassName={cn(
					AGENT_MENU_WIDTH,
					contentClassName,
				)}
				renderTrigger={() => (
					<span className="flex min-w-0 items-center gap-2">
						{selectedOption ? (
							<AgentAvatar provider={selectedOption.id} className="size-icon-md" decorative />
						) : null}
						<span className="min-w-0 truncate text-control text-foreground" title={selectedOption?.label ?? placeholder}>
							{selectedOption?.label ?? placeholder}
						</span>
						{setupHint}
					</span>
				)}
				renderMenuItem={(option, selected) => {
					const agent = options.find((entry) => entry.id === option.value);
					if (!agent) return option.label;
					return (
						<AgentSelectMenuItem
							agentId={agent.id}
							label={agent.label}
							selected={selected}
							status={agent.status}
							statusTone={agent.statusTone}
							disabled={agent.disabled}
						/>
					);
				}}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-1.5">
			<div className="flex min-w-0 items-baseline gap-1.5">
				<Label htmlFor={id} className={cn("text-xs font-medium text-muted-foreground", labelClassName)}>
					{label}
				</Label>
				{hint && <FieldDefaultHint text={hint} />}
			</div>
			<Select value={value} onValueChange={(next) => {
				if (manageAgents && next === "__manage_agents__") management.requestManagement();
				else onChange(next);
			}} disabled={disabled}>
				<SelectTrigger
					ref={management.triggerRef}
					id={id}
					size="sm"
					className={cn("w-full text-control", triggerClassName)}
					aria-label={label}
					aria-invalid={invalid || undefined}
				>
					{/* Radix would otherwise clone the whole menu row into the trigger,
					    dragging the selected checkmark and install status with it. */}
					<SelectValue placeholder={placeholder}>
						{selectedOption ? (
							<span className="flex min-w-0 items-center gap-3">
								<AgentAvatar provider={selectedOption.id} className="size-icon-md" decorative />
								<span className="min-w-0 truncate">{selectedOption.label}</span>
								{setupHint}
							</span>
						) : null}
					</SelectValue>
				</SelectTrigger>
				<SelectContent
					onCloseAutoFocus={management.onCloseAutoFocus}
					position="popper"
					side="bottom"
					align="start"
					sideOffset={4}
					className={cn("max-h-select-menu-max!", contentClassName)}
				>
					{visibleOptions.map((agent) => (
						<SelectItem
							key={agent.id}
							value={agent.id}
							disabled={agent.disabled}
							className="[&>span:last-child]:w-full"
						>
							<AgentSelectMenuItem
								agentId={agent.id}
								label={agent.label}
								selected={value === agent.id}
								status={agent.status}
								statusTone={agent.statusTone}
								disabled={agent.disabled}
							/>
						</SelectItem>
					))}
					{manageAgents && visibleOptions.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("agentSelector.noneReady")}</p>}
					{manageAgents && <SelectItem value="__manage_agents__" className="mt-1 border-t border-border">{manageLabel}</SelectItem>}
				</SelectContent>
			</Select>
		</div>
	);
});
