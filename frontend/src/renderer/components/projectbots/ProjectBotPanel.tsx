import { useNavigate } from "@tanstack/react-router";
import { Folder, Plus, X } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ORCHESTRATOR_OBJECTIVE_MAX_LENGTH, type OrchestratorIdentityView, type ProjectRepo, useAddProjectRepo, useProjectRepos, useRemoveProjectRepo, useSetOrchestratorIdentity } from "../../hooks/useProjectBot";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import type { WorkspaceSummary } from "../../types/workspace";
import { RemoteDirectoryPicker } from "../RemoteDirectoryPicker";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { BotLookPopover } from "../bots/BotLookPopover";
import { BotRepoAdder } from "../bots/BotRepoAdder";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const CARD = "overflow-hidden rounded-xl border border-border bg-card";

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-2" aria-label={title}>
			<h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
			{children}
		</section>
	);
}

function ErrorText({ error }: { error?: string }) {
	return error ? <p role="alert" className="text-sm text-error">{error}</p> : null;
}

/** Saves an inline text field when it loses focus; Escape restores it. */
function useInlineField(value: string, onSave: (next: string) => void) {
	const [draft, setDraft] = useState(value);
	const cancelled = useRef(false);
	useEffect(() => setDraft(value), [value]);
	return {
		value: draft,
		onChange: (next: string) => setDraft(next),
		onBlur: () => {
			const next = draft.trim();
			if (cancelled.current || next === value.trim()) {
				cancelled.current = false;
				setDraft(value);
				return;
			}
			onSave(next);
		},
		cancel: () => {
			cancelled.current = true;
			setDraft(value);
		},
	};
}

/** Adds a repo: the local folder and clone choices here, the host's folder browser on a remote. */
function RepoAdder({ projectId, hostId, hostLabel, repos, trigger }: {
	projectId: string;
	hostId?: string;
	hostLabel?: string;
	repos: ProjectRepo[];
	trigger: ReactNode;
}) {
	const add = useAddProjectRepo(projectId, hostId);
	const [browsing, setBrowsing] = useState(false);
	const error = add.error ? apiErrorMessage(add.error) : undefined;
	if (!hostId) {
		return (
			<>
				<BotRepoAdder
					disabled={add.isPending}
					existingPaths={repos.map((repo) => repo.sourcePath ?? "").filter(Boolean)}
					onAdd={(path) => add.mutateAsync(path)}
					trigger={trigger}
				/>
				<ErrorText error={error} />
			</>
		);
	}
	return (
		<>
			<span onClick={() => setBrowsing(true)}>{trigger}</span>
			{browsing ? (
				<RemoteDirectoryPicker
					hostId={hostId}
					hostLabel={hostLabel ?? hostId}
					connected
					onChoose={(path) => {
						setBrowsing(false);
						add.mutate(path);
					}}
					onClose={() => setBrowsing(false)}
				/>
			) : null}
			<ErrorText error={error} />
		</>
	);
}

/** The repos under the composer: each with remove when it was added here, then "+ Repo". */
export function ProjectRepoTray({ projectId, hostId, hostLabel }: { projectId: string; hostId?: string; hostLabel?: string }) {
	const { t } = useTranslation();
	const repos = useProjectRepos(projectId, hostId).data ?? [];
	const remove = useRemoveProjectRepo(projectId, hostId);
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t("projectBots.repos.title")}>
			{repos.map((repo) => (
				<span key={repo.name} className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md pl-2 text-sm text-foreground">
					<Folder aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					<span className="truncate text-xs" title={repo.sourcePath || repo.relativePath}>{repo.name}</span>
					{repo.origin === "added" ? (
						<Button type="button" variant="quiet" size="icon-xs" aria-label={t("projectBots.repos.remove", { name: repo.name })} disabled={remove.isPending} onClick={() => remove.mutate(repo.name)}>
							<X aria-hidden="true" />
						</Button>
					) : <span className="w-1" />}
				</span>
			))}
			<RepoAdder
				projectId={projectId}
				hostId={hostId}
				hostLabel={hostLabel}
				repos={repos}
				trigger={
					<Button type="button" variant="quiet" size="xs" className="text-muted-foreground">
						<Plus aria-hidden="true" />
						{t("projectBots.repos.trayAdd")}
					</Button>
				}
			/>
		</div>
	);
}

/**
 * The bot's details in the right rail: its look and name, its objective (the
 * orchestrator works toward it, alongside the project's orchestrator rules),
 * the sessions it started and its repos. Every field saves as it changes.
 */
export function ProjectBotPanel({ workspace, bot, hostId, hostLabel, homeSessionId }: {
	workspace: WorkspaceSummary;
	bot: OrchestratorIdentityView;
	hostId?: string;
	hostLabel?: string;
	homeSessionId: string;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const projectId = workspace.id;
	const setBot = useSetOrchestratorIdentity(projectId, hostId);
	const reposQuery = useProjectRepos(projectId, hostId);
	const repos = reposQuery.data ?? [];
	const remove = useRemoveProjectRepo(projectId, hostId);
	const name = useInlineField(bot.name, (next) => next && setBot.mutate({ name: next }));
	const objective = useInlineField(bot.objective ?? "", (next) => setBot.mutate({ objective: next }));
	const sessions = workspace.sessions.filter((session) => session.id !== homeSessionId && session.kind !== "orchestrator");
	const openSession = (sessionId: string) => hostId
		? void navigate({ to: "/host/$hostId/project/$projectId/session/$sessionId", params: { hostId, projectId, sessionId } })
		: void navigate({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId, sessionId } });

	return (
		<div className="flex flex-col gap-6 p-4">
			<div className="flex flex-col items-center gap-1 text-center">
				<BotLookPopover name={bot.name} look={bot.color} size="lg" mascotClassName="size-16" shadow disabled={setBot.isPending} onChange={(color) => setBot.mutate({ color })} />
				<Input
					aria-label={t("projectBots.name")}
					value={name.value}
					maxLength={64}
					disabled={setBot.isPending}
					data-field="inline"
					onChange={(event) => name.onChange(event.target.value)}
					onBlur={name.onBlur}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key === "Escape") {
							name.cancel();
							event.currentTarget.blur();
						}
					}}
					className="h-8 max-w-full rounded-md border-0 bg-transparent text-center text-lg font-semibold shadow-none focus-visible:ring-1"
				/>
				<ErrorText error={setBot.error ? apiErrorMessage(setBot.error, t("projectBots.saveFailed")) : undefined} />
			</div>
			<Section title={t("projectBots.objective.title")}>
				<Textarea
					aria-label={t("projectBots.objective.title")}
					placeholder={t("projectBots.objective.placeholder")}
					value={objective.value}
					maxLength={ORCHESTRATOR_OBJECTIVE_MAX_LENGTH}
					rows={4}
					disabled={setBot.isPending}
					onChange={(event) => objective.onChange(event.target.value)}
					onBlur={objective.onBlur}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							objective.cancel();
							event.currentTarget.blur();
						}
					}}
				/>
			</Section>
			{sessions.length > 0 ? (
				<Section title={t("projectBots.sessions.title")}>
					<ul className={cn(CARD, "divide-y divide-border")}>
						{sessions.slice(0, 20).map((session) => (
							<li key={session.id}>
								<button type="button" className="flex min-h-10 w-full min-w-0 items-center gap-2.5 px-3 text-left text-sm text-foreground hover:bg-interactive-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/60" onClick={() => openSession(session.id)}>
									<span className="min-w-0 flex-1 truncate">{session.title || session.id}</span>
								</button>
							</li>
						))}
					</ul>
				</Section>
			) : null}
			<Section title={t("projectBots.repos.title")}>
				<ul className={cn(CARD, "divide-y divide-border")}>
					{repos.map((repo) => (
						<li key={repo.name} className="group flex min-h-10 min-w-0 items-center gap-2.5 px-3">
							<WorkspaceEntryIcon kind="dir" name={repo.name} />
							<span className="min-w-0 flex-1 truncate text-sm text-foreground" title={repo.sourcePath || repo.relativePath}>{repo.name}</span>
							{repo.origin === "added" ? (
								<Button
									variant="destructive-ghost"
									size="icon-xs"
									className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
									aria-label={t("projectBots.repos.remove", { name: repo.name })}
									title={t("projectBots.repos.remove", { name: repo.name })}
									disabled={remove.isPending}
									onClick={() => remove.mutate(repo.name)}
								>
									<X aria-hidden="true" />
								</Button>
							) : null}
						</li>
					))}
					<li>
						<RepoAdder
							projectId={projectId}
							hostId={hostId}
							hostLabel={hostLabel}
							repos={repos}
							trigger={
								<Button type="button" variant="ghost" size="none" className="flex min-h-10 w-full items-center justify-start gap-2.5 rounded-none px-3 text-sm text-muted-foreground hover:bg-transparent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
									<Plus aria-hidden="true" className="size-icon-md shrink-0" />
									{t("projectBots.repos.add")}
								</Button>
							}
						/>
					</li>
				</ul>
				<ErrorText error={remove.error ? apiErrorMessage(remove.error, t("projectBots.saveFailed")) : undefined} />
			</Section>
		</div>
	);
}
