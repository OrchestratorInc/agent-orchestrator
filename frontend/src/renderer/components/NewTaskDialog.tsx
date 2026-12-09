import * as Dialog from "@radix-ui/react-dialog";
import { StickyNote } from "@/components/app-icons";
import { useMemo } from "react";
import { useUiStore } from "../stores/ui-store";
import { useTranslation } from "react-i18next";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { useOrchestratorMode } from "../hooks/useOrchestratorMode";
import { labelForHost } from "../lib/host-clients";
import { ProjectIcon } from "./ProjectIcon";
import { TaskComposer } from "./TaskComposer";
import { CLOUD_PROJECT_KIND, isScratchpadWorkspace, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";

type NewTaskDialogProps = {
	open: boolean;
	projectId?: string;
	hostId?: string;
	onProjectChange?: (projectId: string) => void;
	onCreated: (sessionId: string) => void;
	onOpenChange: (open: boolean) => void;
};

export function NewTaskDialog({ open, projectId, hostId, onProjectChange, onCreated, onOpenChange }: NewTaskDialogProps) {
	const { t } = useTranslation();
	const orchestrators = useOrchestratorMode() === "v2";
	// Settings opens as a page in the center pane; step aside so it is not hidden behind this modal.
	const settingsOpen = useUiStore((state) => state.settingsModal?.scope === "global");
	const localWorkspaces = useWorkspaceQuery({ subscribed: open }).data ?? [];
	const remoteWorkspaces = useRemoteWorkspaces({ subscribed: open }).data ?? [];
	const workspaces = hostId ? remoteWorkspaces.filter((workspace) => workspace.hostId === hostId) : localWorkspaces;
	// This dialog serves cloud projects only for now; every other project starts
	// from the new chat page.
	// Cloud standalone agents are the Scratchpad's, not projects to start a task in.
	const projects = useMemo(() => workspaces.filter((workspace) => workspace.kind === CLOUD_PROJECT_KIND && !isScratchpadWorkspace(workspace)), [workspaces]);
	// The same icon the sidebar draws for each project.
	const projectAvatars = useProjectAvatars(projects);
	const selectedProjectId = projectId ?? STANDALONE_WORKSPACE_ID;
	const selectedProject = projects.find((project) => project.id === selectedProjectId);
	const selectedProjectName = selectedProject?.name ?? t("standalone.workspaceName");
	const projectOptions = projects.map((project) => ({ value: project.id, label: project.name }));
	return (
		<Dialog.Root open={open && !settingsOpen} onOpenChange={onOpenChange}>
			<Dialog.Portal>
				<Dialog.Overlay className="dialog-overlay data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out" />
				<Dialog.Content className="fixed left-1/2 top-1/2 z-overlay w-dialog-xl -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-lg border border-(--color-border-overlay) overlay-glass p-0 text-foreground shadow-(--shadow-popover) data-[state=open]:animate-modal-in data-[state=closed]:animate-modal-out motion-reduce:animate-none">
					{/* The selected project is the dialog title; the composer remains the main surface. */}
					<Dialog.Title className="settings-dialog-title flex flex-wrap items-center gap-x-1.5 px-3 pt-3">
						<SettingsOptionMenu
							triggerVariant="ghost"
							aria-label={t(orchestrators ? "newTask.orchestrator" : "newTask.project")}
							value={selectedProjectId}
							options={projectOptions}
							onChange={(value) => onProjectChange?.(value)}
							menuAlign="start"
							menuClassName="w-48 max-h-72"
							triggerClassName="w-fit max-w-[45vw] min-w-0 gap-1 rounded-md px-1! py-0! text-[length:inherit]! font-semibold leading-[inherit]! text-foreground"
							menuItemClassName="gap-1!"
							renderTrigger={() => (
								<span className="inline-flex min-w-0 items-center gap-1.5">
									{selectedProject ? (
										<span aria-hidden="true" className="inline-flex shrink-0 -translate-y-px">
											<ProjectIcon avatarUrl={projectAvatars.get(projectAvatarKey(selectedProject))} expanded={false} name={selectedProject.name} seed={selectedProject.path || selectedProject.id} />
										</span>
									) : <StickyNote aria-hidden="true" className="size-[0.85em] shrink-0 -translate-y-px text-muted-foreground" />}
									<span className="min-w-0 -translate-y-px truncate">{selectedProjectName}</span>
								</span>
							)}
							renderMenuItem={(option) => {
								const project = projects.find((candidate) => candidate.id === option.value);
								return (
									<>
										<span aria-hidden="true" className="flex w-5 shrink-0 items-center justify-center">
											{project ? (
												<ProjectIcon avatarUrl={projectAvatars.get(projectAvatarKey(project))} expanded={false} name={project.name} seed={project.path || project.id} />
											) : <StickyNote aria-hidden="true" className="size-icon-md! text-muted-foreground" />}
										</span>
										<span className="min-w-0 truncate text-settings-label">{option.label}</span>
									</>
								);
							}}
						/>
						{hostId ? <span className="text-settings-muted">· {labelForHost(hostId) ?? hostId}</span> : null}
					</Dialog.Title>
					<Dialog.Description className="sr-only">
						{t(selectedProjectId === STANDALONE_WORKSPACE_ID ? "newTask.standaloneDescription" : "newTask.description")}
					</Dialog.Description>
					<TaskComposer
						projectId={selectedProjectId}
						hostId={hostId}
						createLabel={t("newTask.create")}
						autoFocusTitle
						onCreated={(sessionId) => {
							onCreated(sessionId);
							onOpenChange(false);
						}}
					/>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
