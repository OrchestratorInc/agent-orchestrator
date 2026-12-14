import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { TeamAction, TeamState } from "./TeamView";
import { HARNESSES, harnessLabel, providerLabel, terminalOnly } from "./TeamView";
import { HarnessChip, HarnessMark } from "./teams/HarnessMark";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import { NameField, TeamDialog } from "./TeamDialog";
import { uniqueId } from "../lib/team-ids";
import { sessionUiKey } from "../lib/hosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";

export type Thread = {
	id: string;
	agent: string;
	title: string;
	prompt: string;
	bootstrap: string;
	status: "open" | "done" | "promoted" | string;
	draft: string | null;
	created_at: string;
	updated_at: string;
};

const choiceKey = (projectId: string) => `ao.team-thread-choice.${projectId}`;
type Choice = { provider: string; mode: string; model: string };

/** The provider, interface and model last used for a project's threads, remembered per viewer. */
function rememberedChoice(projectId: string): Choice {
	try {
		const saved = JSON.parse(localStorage.getItem(choiceKey(projectId)) ?? "null") as Partial<Choice> | null;
		if (saved?.provider && HARNESSES.includes(saved.provider as (typeof HARNESSES)[number])) {
			return {
				provider: saved.provider,
				mode: terminalOnly(saved.provider) ? "tui" : saved.mode === "tui" ? "tui" : "chat",
				model: typeof saved.model === "string" ? saved.model : "",
			};
		}
	} catch {
		// Storage can be unavailable; fall back to the default.
	}
	return { provider: "claude-code", mode: "chat", model: "" };
}

function rememberChoice(projectId: string, choice: Choice) {
	try {
		localStorage.setItem(choiceKey(projectId), JSON.stringify(choice));
	} catch {
		// Best effort only.
	}
}

/** First non-empty line of the ask, as the thread's title. */
export function threadTitle(prompt: string): string {
	return (prompt.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 120);
}

/**
 * Threads: flat agent sessions that start from one ask, with the project's
 * datashard context. Starting one is a single text box; the conversation
 * opens as soon as its session exists.
 */
export function TeamThreads({
	projectId,
	hostId,
	providers = HARNESSES,
	state,
	busy,
	error,
	enabled,
	onAction,
	onEnable,
	autoFocus = false,
}: {
	projectId: string;
	hostId?: string;
	providers?: readonly string[];
	state: TeamState | undefined;
	busy: boolean;
	error?: string;
	enabled: boolean;
	onAction: TeamAction;
	/** Enables the project team before its first thread. */
	onEnable: () => Promise<boolean>;
	autoFocus?: boolean;
}) {
	const navigate = useNavigate();
	const projectKey = sessionUiKey(projectId, hostId);
	const [prompt, setPrompt] = useState("");
	const [preferredChoice, setChoice] = useState(() => rememberedChoice(projectKey));
	const fallbackProvider = providers[0] ?? "";
	const choice = providers.includes(preferredChoice.provider) ? preferredChoice : {
		provider: fallbackProvider,
		mode: terminalOnly(fallbackProvider) ? "tui" : "chat",
		model: "",
	};
	const [starting, setStarting] = useState<string | null>(null);
	const [promoting, setPromoting] = useState<Thread | null>(null);
	const [draftTitle, setDraftTitle] = useState("");
	const [showClosed, setShowClosed] = useState(false);
	const threads = [...(state?.threads ?? [])].sort((left, right) => right.created_at.localeCompare(left.created_at));
	const open = threads.filter((thread) => thread.status === "open");
	const closed = threads.filter((thread) => thread.status !== "open");
	const agentOf = (thread: Thread) => state?.agents.find((agent) => agent.id === thread.agent);
	const takenAgents = [...(state?.agents.map((agent) => agent.id) ?? []), ...threads.map((thread) => thread.id)];
	const takenMissions = [...(state?.drafts ?? []).map((draft) => draft.id), ...(state?.missions ?? []).map((mission) => mission.id)];
	const draftId = uniqueId(draftTitle, takenMissions, "mission");
	const supervisors = (state?.agents ?? []).filter((agent) => agent.tier === "chief" || agent.tier === "orchestrator");

	useEffect(() => setChoice(rememberedChoice(projectKey)), [projectKey]);

	// Open the conversation once the daemon has launched the new thread's session.
	const startedSession = starting ? state?.agents.find((agent) => agent.id === starting)?.session_id : null;
	useEffect(() => {
		if (!startedSession) return;
		setStarting(null);
		void navigate(sessionNavigateTarget(projectId, startedSession, hostId));
	}, [navigate, projectId, hostId, startedSession]);

	async function start(event?: FormEvent<HTMLFormElement>) {
		event?.preventDefault();
		const ask = prompt.trim();
		const title = threadTitle(ask);
		const thread = uniqueId(title, takenAgents, "thread");
		if (!ask || !thread || busy || !choice.provider) return;
		if (!enabled && !(await onEnable())) return;
		rememberChoice(projectKey, choice);
		const model = choice.model.trim();
		if (await onAction("thread-create", { thread, prompt: ask, title, provider: choice.provider, mode: choice.mode, ...(model ? { model } : {}) })) {
			setPrompt("");
			setStarting(thread);
		}
	}

	function submitOnShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void start();
		}
	}

	async function promote(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!promoting || !draftId) return;
		const values = new FormData(event.currentTarget);
		const supervisor = String(values.get("supervisor") ?? "");
		const arguments_: Record<string, unknown> = {
			thread: promoting.id,
			draft: draftId,
			objective: String(values.get("objective") ?? ""),
			criteria: String(values.get("criteria") ?? ""),
		};
		if (supervisor) arguments_.supervisor = supervisor;
		if (await onAction("thread-promote", arguments_)) setPromoting(null);
	}

	const row = (thread: Thread) => {
		const agent = agentOf(thread);
		const state_ =
			thread.status === "promoted"
				? `Promoted to ${thread.draft}`
				: thread.status === "done"
					? "Closed"
					: agent?.launch_error
						? "Failed to start"
						: agent?.session_id
							? "Running"
							: "Starting";
		return (
			<article key={thread.id} aria-label={thread.title} className="py-3">
				<div className="flex items-baseline justify-between gap-3">
					<h3 className="flex min-w-0 items-center gap-2 font-medium">
						{agent && <HarnessMark provider={agent.provider} label={providerLabel(agent.provider)} />}
						<span className="truncate">{thread.title}</span>
					</h3>
					<span className="shrink-0 text-xs text-muted-foreground">{state_}</span>
				</div>
				<p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-muted-foreground">
					{agent && <HarnessChip provider={agent.provider} label={harnessLabel(agent)} />}
					<span>{new Date(thread.updated_at).toLocaleString()}</span>
				</p>
				{agent?.launch_error && <p className="mt-1 text-sm text-destructive">{agent.launch_error}</p>}
				<details className="mt-1 text-sm">
					<summary className="cursor-pointer text-muted-foreground">Started with</summary>
					<p className="mt-2 whitespace-pre-wrap break-words">{thread.prompt}</p>
					<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">{thread.bootstrap}</pre>
				</details>
				<div className="mt-2 flex flex-wrap gap-1">
					{agent?.session_id && (
						<Button asChild variant="secondary" size="sm">
							<Link {...sessionNavigateTarget(projectId, agent.session_id, hostId)}>
								Open
							</Link>
						</Button>
					)}
					{thread.status === "open" && (
						<>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => {
									setDraftTitle(thread.title);
									setPromoting(thread);
								}}
							>
								Promote to mission
							</Button>
							<Button variant="ghost" size="sm" disabled={busy} onClick={() => void onAction("thread-close", { thread: thread.id })}>
								Close
							</Button>
						</>
					)}
					{thread.status === "done" && (
						<Button variant="ghost" size="sm" disabled={busy} onClick={() => void onAction("thread-reopen", { thread: thread.id })}>
							Reopen
						</Button>
					)}
				</div>
			</article>
		);
	};

	return (
		<section aria-label="Threads" className="max-w-3xl space-y-5">
			<form onSubmit={start} className="space-y-2">
				<label className="block text-sm">
					What do you want to work on?
					<textarea
						aria-label="Thread ask"
						autoFocus={autoFocus}
						required
						value={prompt}
						onChange={(event) => setPrompt(event.target.value)}
						onKeyDown={submitOnShortcut}
						className="mt-1 block min-h-24 w-full rounded-md border bg-background p-2"
					/>
				</label>
				<div className="flex flex-wrap items-center gap-2">
					<span className="relative">
					<HarnessMark provider={choice.provider} className="pointer-events-none absolute left-2 top-2" />
					<select
						aria-label="Thread provider"
						className="h-8 rounded-md border bg-background px-2 pl-8 text-sm"
						value={choice.provider}
						onChange={(event) => {
							const provider = event.target.value;
							setChoice({ ...choice, provider, mode: terminalOnly(provider) ? "tui" : choice.mode });
						}}
					>
						{providers.map((provider) => (
							<option key={provider} value={provider}>
								{providerLabel(provider)}
							</option>
						))}
					</select>
					</span>
					<select
						aria-label="Thread interface"
						className="h-8 rounded-md border bg-background px-2 text-sm"
						value={choice.mode}
						disabled={terminalOnly(choice.provider)}
						onChange={(event) => setChoice({ ...choice, mode: event.target.value })}
					>
						<option value="chat">Chat</option>
						<option value="tui">Terminal</option>
					</select>
					<Input
						aria-label="Thread model"
						placeholder="Default model"
						value={choice.model}
						onChange={(event) => setChoice({ ...choice, model: event.target.value })}
						className="h-8 w-48"
					/>
					<Button type="submit" disabled={busy || !prompt.trim() || !choice.provider}>
						{starting ? "Starting…" : "Start thread"}
					</Button>
				</div>
				{!enabled && (
					<p className="text-sm text-muted-foreground">Starting the first thread connects this project to its datashard memory.</p>
				)}
				{error && !promoting && (
					<p role="alert" className="text-sm text-destructive">
						{error}
					</p>
				)}
			</form>
			<div>
				{!open.length && <p className="text-sm text-muted-foreground">No open threads.</p>}
				<div className="divide-y">{open.map(row)}</div>
			</div>
			{closed.length > 0 && (
				<div>
					<Button variant="quiet" size="sm" aria-expanded={showClosed} onClick={() => setShowClosed(!showClosed)}>
						{showClosed ? "Hide closed" : `Closed (${closed.length})`}
					</Button>
					{showClosed && <div className="divide-y">{closed.map(row)}</div>}
				</div>
			)}
			<TeamDialog
				open={promoting !== null}
				title="Promote to mission"
				description="Creates a mission draft from this thread. The thread keeps its conversation, and work starts only when you release the draft."
				error={promoting ? error : undefined}
				onClose={() => setPromoting(null)}
			>
				{promoting && (
					<form key={promoting.id} onSubmit={promote} className="space-y-4">
						<NameField label="Mission title" value={draftTitle} id={draftId} onChange={setDraftTitle} />
						<label className="block text-sm">
							Objective
							<textarea name="objective" required defaultValue={promoting.title} className="mt-1 block min-h-20 w-full rounded-md border bg-background p-2" />
						</label>
						<label className="block text-sm">
							Acceptance criteria (optional)
							<textarea name="criteria" className="mt-1 block min-h-20 w-full rounded-md border bg-background p-2" />
						</label>
						<label className="block text-sm">
							Keep this agent on the mission
							<select name="supervisor" defaultValue="" className="mt-1 block h-8 w-full rounded-md border bg-background px-2">
								<option value="">No, it only drafts the plan</option>
								{supervisors.map((supervisor) => (
									<option key={supervisor.id} value={supervisor.id}>
										As a worker under {supervisor.id} ({supervisor.tier})
									</option>
								))}
							</select>
						</label>
						<div className="flex justify-end gap-2">
							<Button type="button" variant="ghost" disabled={busy} onClick={() => setPromoting(null)}>
								Cancel
							</Button>
							<Button type="submit" disabled={busy || !draftId}>
								{busy ? "Promoting…" : "Create draft"}
							</Button>
						</div>
					</form>
				)}
			</TeamDialog>
		</section>
	);
}
