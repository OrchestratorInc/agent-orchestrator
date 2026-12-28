import { ChevronDown, File, Plus } from "@/components/app-icons";
import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { projectAvatarKey, useProjectAvatars } from "../hooks/useProjectAvatars";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	settingsDialogBodyClass,
} from "./ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";
import { ProjectIcon } from "./ProjectIcon";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

export type ArtifactCreationScope = { projectId?: string; cloudOrgId?: string };

function ArtifactProjectIcon({ workspace, avatarUrl }: { workspace: Pick<WorkspaceSummary, "id" | "name" | "path">; avatarUrl?: string }) {
	return (
		<span aria-hidden="true" className="inline-flex size-icon-sm shrink-0 items-center justify-center">
			<ProjectIcon avatarUrl={avatarUrl} expanded={false} name={workspace.name} seed={workspace.path || workspace.id} />
		</span>
	);
}

export function ArtifactCreationMenu({
	workspaces,
	onChoose,
	pending,
	label = "create",
	align,
	className,
	localDisabledReason,
}: {
	workspaces: readonly WorkspaceSummary[];
	onChoose: (scope: ArtifactCreationScope) => void;
	pending: boolean;
	label?: "create" | "new";
	align: "center" | "end";
	className?: string;
	localDisabledReason?: string;
}) {
	const { t } = useTranslation();
	const projectAvatars = useProjectAvatars(workspaces);
	const projects = workspaces.filter(
		(workspace) => workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.hostId && (workspace.kind !== CLOUD_PROJECT_KIND || Boolean(workspace.cloudOrgId)),
	);
	const localBlocked = Boolean(localDisabledReason);
	const hasCloudProject = projects.some((project) => project.kind === CLOUD_PROJECT_KIND);
	const disabledReason = localBlocked && !hasCloudProject ? localDisabledReason : undefined;
	const disabled = pending || Boolean(disabledReason);
	const trigger = label === "new" ? (
		<Button loading={pending} type="button" size="sm" variant="quiet" className={cn("shrink-0 whitespace-nowrap", className)} disabled={disabled}>
			<Plus aria-hidden="true" className="size-icon-sm" />
			{t("artifacts.new")}
		</Button>
	) : (
		<Button loading={pending} loadingLabel={t("artifacts.creating")} size="sm" className={className} disabled={disabled}>
			{t("artifacts.create")}
			<ChevronDown aria-hidden="true" className="size-icon-sm" />
		</Button>
	);
	if (disabledReason) {
		return (
			<Tooltip>
				<TooltipTrigger asChild><span tabIndex={0} className="inline-flex rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60">{trigger}</span></TooltipTrigger>
				<TooltipContent>{disabledReason}</TooltipContent>
			</Tooltip>
		);
	}
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
			<DropdownMenuContent align={align} className="min-w-56">
				{localBlocked ? <DropdownMenuLabel>{localDisabledReason}</DropdownMenuLabel> : null}
				<DropdownMenuItem disabled={localBlocked} onSelect={() => onChoose({})}>
					<File aria-hidden="true" className="size-icon-sm" />
					{t("standalone.workspaceName")}
				</DropdownMenuItem>
				{projects.length > 0 ? <DropdownMenuSeparator /> : null}
				{projects.map((project) => (
					<DropdownMenuItem
						key={project.id}
						disabled={localBlocked && project.kind !== CLOUD_PROJECT_KIND}
						onSelect={() => onChoose({ projectId: project.id, ...(project.kind === CLOUD_PROJECT_KIND ? { cloudOrgId: project.cloudOrgId } : {}) })}
					>
						<ArtifactProjectIcon avatarUrl={projectAvatars.get(projectAvatarKey(project))} workspace={project} />
						<span className="truncate">{project.name}</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function ArtifactIntentDialog({ open, pending, onOpenChange, onCreate }: {
	open: boolean;
	pending: boolean;
	onOpenChange: (open: boolean) => void;
	onCreate: (intent: string) => Promise<boolean>;
}) {
	const { t } = useTranslation();
	const inputId = useId();
	const [intent, setIntent] = useState("");
	const close = () => {
		if (pending) return;
		setIntent("");
		onOpenChange(false);
	};
	const changeOpen = (next: boolean) => {
		if (next) return onOpenChange(true);
		close();
	};
	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmed = intent.trim();
		if (!trimmed || pending) return;
		if (await onCreate(trimmed)) {
			setIntent("");
			onOpenChange(false);
		}
	};

	return (
		<Dialog onOpenChange={changeOpen} open={open}>
			<DialogContent showCloseButton={false}>
				<div data-slot="dialog-header" data-dialog-header="" className="flex shrink-0 flex-col gap-1 p-0">
					<DialogTitle>{t("artifacts.intent.title")}</DialogTitle>
				</div>
				<form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => void submit(event)}>
					<div className={cn(settingsDialogBodyClass, "gap-2")}>
						<Label htmlFor={inputId}>{t("artifacts.intent.label")}</Label>
						<Textarea
							autoFocus
							disabled={pending}
							id={inputId}
							maxLength={102400}
							onChange={(event) => setIntent(event.target.value)}
							placeholder={t("artifacts.intent.placeholder")}
							value={intent}
						/>
					</div>
					<div data-slot="dialog-footer" className="mt-auto flex flex-row flex-wrap items-center justify-end gap-3 p-0">
						<Button disabled={pending} onClick={close} size="sm" type="button" variant="secondary">{t("confirm.cancel")}</Button>
						<Button disabled={pending || !intent.trim()} loading={pending} loadingLabel={t("artifacts.creating")} size="sm" type="submit" variant="primary">
							{t("artifacts.create")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
