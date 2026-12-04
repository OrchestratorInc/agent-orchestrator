import type { ProjectSource } from "@aoagents/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { ArrowUp, FolderOpen, GitFork, LogIn } from "@/components/app-icons";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { workspaceQueryKey, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { buildRankedAgentOptions, DEFAULT_AGENT_PRIORITY_RANK, isReadyAgent } from "../../lib/agent-select-options";
import { apiClient, apiErrorCode } from "../../lib/api-client";
import { useCloudSession } from "../../lib/cloud-session";
import { appendIntroChatMessage, closeIntroChat, getIntroChat, noteIntroChatMounted, updateIntroChat, useIntroChat, type IntroChatOffer } from "../../lib/intro-chat";
import { recordOnboardingProblem, type OnboardingProblem } from "../../lib/onboarding-experiment";
import { typedLengthBucket } from "../../lib/onboarding-telemetry-schema";
import { reportOnboardingStep, skipOnboardingStep } from "../../lib/onboarding-telemetry";
import { readProjectDefaults } from "../../lib/project-defaults";
import { useShell } from "../../lib/shell-context";
import { spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { captureRendererEvent } from "../../lib/telemetry";
import { useUiStore } from "../../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_PROJECT_KIND } from "../../types/workspace";
import { ChatMarkdown } from "../chat/ChatMarkdown";
import { CreateProjectFlow } from "../CreateProjectFlow";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { openAddProjectForFunnel, setFunnelEntry } from "./FirstTaskFunnel";

// The chat-first onboarding test's chat (docs/onboarding.md): Home after setup,
// for installs in the `chat` variant. A tapped answer gets a fixed reply at
// once; typed text goes to a standalone agent that runs on the onboarding guide
// (backend session_manager/onboarding_guide.md). Every reply ends on the same
// two actions the Add Project tiles offer.

type Harness = components["schemas"]["SpawnSessionRequest"]["harness"];
type TappedProblem = Exclude<OnboardingProblem, "typed">;

const ANSWERS = [
	{ problem: "parallel", label: "introChat.answer.parallel" },
	{ problem: "mobile", label: "introChat.answer.mobile" },
	{ problem: "hands_off", label: "introChat.answer.handsOff" },
	{ problem: "exploring", label: "introChat.answer.exploring" },
] as const satisfies readonly { problem: TappedProblem; label: string }[];
type AnswerLabel = (typeof ANSWERS)[number]["label"];
const FIXED_REPLY = {
	parallel: "introChat.reply.parallel",
	hands_off: "introChat.reply.handsOff",
	exploring: "introChat.reply.exploring",
} as const;

/** No reply by then shows the fixed "Not sure yet" reply (the person is never stuck). */
export const INTRO_CHAT_REPLY_TIMEOUT_MS = 15_000;
/** A reply that comes later still shows, until this long after sending. */
const REPLY_WATCH_MS = 120_000;
const POLL_MS = 1_200;

export function IntroChat() {
	const { t } = useTranslation();
	const chat = useIntroChat();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { cloneProject, createProject, initializeProjectRepository } = useShell();
	const cloud = useCloudSession();
	const signedIn = cloud.status === "authenticated";
	const workspaces = useWorkspaceQuery().data;
	const agents = useAgentReadinessQuery().data?.agents;
	const [draft, setDraft] = useState("");
	const [sourceSignal, setSourceSignal] = useState<{ source: ProjectSource; nonce: number } | null>(null);
	const endRef = useRef<HTMLDivElement>(null);

	const localProjects = useMemo(
		() => workspaces?.filter((project) => project.kind !== STANDALONE_PROJECT_KIND && project.kind !== CLOUD_PROJECT_KIND) ?? null,
		[workspaces],
	);
	const knownProjects = useRef<Set<string> | null>(null);

	useEffect(() => noteIntroChatMounted(), []);
	useEffect(() => {
		reportOnboardingStep("intro_chat", "viewed");
		// Closing the window with the chat up is leaving it (sent at once).
		const onLeave = () => {
			if (getIntroChat().open) reportOnboardingStep("intro_chat", "abandoned");
		};
		window.addEventListener("pagehide", onLeave);
		return () => window.removeEventListener("pagehide", onLeave);
	}, []);

	useEffect(() => {
		endRef.current?.scrollIntoView({ block: "end" });
	}, [chat.messages.length, chat.waiting]);

	// A project added while the chat is up ends it. The Add Project flow lands
	// on the project's orchestrator by itself; a project the agent added with
	// `ao project add` gets its orchestrator started here and opened.
	useEffect(() => {
		if (!localProjects) return;
		if (knownProjects.current === null) {
			knownProjects.current = new Set(localProjects.map((project) => project.id));
			return;
		}
		const added = localProjects.find((project) => !knownProjects.current?.has(project.id));
		if (!added) return;
		knownProjects.current.add(added.id);
		// Added through Add Project: the funnel closes the chat and the flow lands on the orchestrator.
		if (useUiStore.getState().projectCreationPending || !getIntroChat().open) return;
		setFunnelEntry("chat_agent");
		reportOnboardingStep("intro_chat", "completed");
		closeIntroChat();
		void spawnOrchestrator(added.id, "project_add")
			.then((sessionId) => navigate({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: added.id, sessionId } }))
			.catch(() => navigate({ to: "/projects/$projectId", params: { projectId: added.id } }));
	}, [localProjects, navigate]);

	const harness = (): string => {
		const picked = readProjectDefaults()?.workerAgent;
		if (picked) return picked;
		return buildRankedAgentOptions({ agents, priorityRank: DEFAULT_AGENT_PRIORITY_RANK, fallbackAgents: [] }).find(isReadyAgent)?.id ?? "";
	};

	const fallbackReply = () => appendIntroChatMessage({ from: "ao", text: t("introChat.reply.exploring"), offer: "projects" });

	const tap = (problem: TappedProblem, label: AnswerLabel) => {
		if (getIntroChat().messagesSent > 0) return;
		recordOnboardingProblem(problem);
		void captureRendererEvent("ao.onboarding.chat_problem_picked", { problem, input: "tap" });
		appendIntroChatMessage({ from: "user", text: t(label) });
		updateIntroChat({ messagesSent: 1 });
		if (problem === "mobile") {
			const offer: IntroChatOffer = signedIn || !cloud.configured ? "projects" : "projects_sign_in";
			appendIntroChatMessage({ from: "ao", text: t(signedIn ? "introChat.reply.mobileSignedIn" : "introChat.reply.mobileSignedOut"), offer });
			return;
		}
		appendIntroChatMessage({ from: "ao", text: t(FIXED_REPLY[problem]), offer: "projects" });
	};

	const send = async (text: string) => {
		const current = getIntroChat();
		const index = current.messagesSent + 1;
		if (index === 1) {
			recordOnboardingProblem("typed");
			void captureRendererEvent("ao.onboarding.chat_problem_picked", { problem: "typed", input: "typed", typed_length_bucket: typedLengthBucket(text.length) });
		} else {
			void captureRendererEvent("ao.onboarding.chat_message_sent", { message_index: index, typed_length_bucket: typedLengthBucket(text.length) });
		}
		appendIntroChatMessage({ from: "user", text });
		updateIntroChat({ messagesSent: index, waiting: true, waitingOnUser: false });
		const started = Date.now();
		const agent = current.harness ?? harness();
		const watch = beginWatch();
		// Once per send: the fixed reply, and why.
		const fail = (errorCode: string) => {
			if (watch.failed) return;
			watch.failed = true;
			window.clearTimeout(timer);
			if (ownsWaiting(watch)) updateIntroChat({ waiting: false });
			void captureRendererEvent("ao.onboarding.chat_reply_failed", { error_code: errorCode, harness: agent, duration_ms: Date.now() - started });
			fallbackReply();
		};
		// From the send itself, so a request that never answers cannot hold the fallback back.
		const timer = window.setTimeout(() => {
			if (!watch.replied && getIntroChat().open) fail("REPLY_TIMEOUT");
		}, INTRO_CHAT_REPLY_TIMEOUT_MS);
		let sessionId = current.sessionId;
		// The first message starts the agent; later ones go to its chat.
		const failure = await (async (): Promise<string | undefined> => {
			try {
				if (sessionId) {
					const { error } = await apiClient.POST("/api/v1/sessions/{sessionId}/conversation/messages", {
						params: { path: { sessionId } },
						body: { text },
					});
					return error ? (apiErrorCode(error) ?? "SEND_FAILED") : undefined;
				}
				const { data, error } = await apiClient.POST("/api/v1/sessions", {
					body: {
						kind: "worker",
						mode: "chat",
						requestedOutput: "onboarding",
						displayName: t("introChat.sessionName"),
						prompt: text,
						...(agent ? { harness: agent as Harness } : {}),
					},
				});
				if (error || !data?.session.id) return apiErrorCode(error) ?? "SPAWN_FAILED";
				sessionId = data.session.id;
				updateIntroChat({ sessionId, harness: agent });
				void queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
				return undefined;
			} catch {
				return sessionId ? "SEND_FAILED" : "SPAWN_FAILED";
			}
		})();
		if (failure || !sessionId) {
			fail(failure ?? "SPAWN_FAILED");
			return;
		}
		await watchReplies(sessionId, started, watch);
		window.clearTimeout(timer);
	};

	const submit = (event?: FormEvent) => {
		event?.preventDefault();
		const text = draft.trim();
		if (!text || chat.waiting) return;
		setDraft("");
		void send(text);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
			event.preventDefault();
			submit();
		}
	};

	const offerClicked = (action: "local_folder" | "clone" | "sign_in") => {
		void captureRendererEvent("ao.onboarding.chat_offer_clicked", { action, messages_sent: getIntroChat().messagesSent });
		if (action === "sign_in") {
			void cloud.signIn();
			return;
		}
		setFunnelEntry("chat");
		setSourceSignal({ source: action === "clone" ? "clone" : "local", nonce: Date.now() });
	};

	const skip = () => {
		const current = getIntroChat();
		void captureRendererEvent("ao.onboarding.chat_skipped", {
			messages_sent: current.messagesSent,
			answered: current.messagesSent > 0,
			time_on_step_ms: Date.now() - current.openedAt,
		});
		skipOnboardingStep("intro_chat", "user");
		closeIntroChat();
		openAddProjectForFunnel();
	};

	const lastOffer = [...chat.messages].reverse().find((message) => message.offer)?.offer;
	const showSignIn = lastOffer === "projects_sign_in" && !signedIn;

	return (
		<div className="relative flex min-h-0 flex-1 flex-col" aria-label={t("introChat.title")}>
			<div className="min-h-0 flex-1 overflow-y-auto px-6 pt-16">
				<div className="mx-auto flex w-full max-w-[640px] flex-col gap-4 pb-4">
					<p className="text-md leading-6 text-foreground">{t("introChat.opening")}</p>
					{chat.messagesSent === 0 ? (
						<ul className="flex flex-wrap gap-2" aria-label={t("introChat.opening")}>
							{ANSWERS.map(({ problem, label }) => (
								<li key={problem}>
									<Button type="button" variant="quiet" shape="pill" className="welcome-prompt-suggestion border border-border" onClick={() => tap(problem, label)}>
										{t(label)}
									</Button>
								</li>
							))}
						</ul>
					) : null}
					{chat.messages.map((message) =>
						message.from === "user" ? (
							<div key={message.id} className="chat-bubble ml-auto max-w-[85%] whitespace-pre-wrap rounded-lg bg-secondary text-sm text-foreground">
								{message.text}
							</div>
						) : message.agent ? (
							<ChatMarkdown key={message.id} text={message.text} />
						) : (
							<p key={message.id} className="whitespace-pre-line text-md leading-6 text-foreground">
								{message.text}
							</p>
						),
					)}
					{chat.waiting ? <p className="text-sm text-muted-foreground" role="status">{t("introChat.thinking")}</p> : null}
					{chat.waitingOnUser && chat.sessionId ? (
						<p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
							{t("introChat.waitingOnYou")}
							<Button type="button" variant="link" size="xs" onClick={() => void navigate({ to: "/sessions/$sessionId", params: { sessionId: chat.sessionId as string } })}>
								{t("introChat.openSession")}
							</Button>
						</p>
					) : null}
					{lastOffer ? (
						<div className="flex flex-wrap gap-2">
							{showSignIn ? (
								<Button type="button" variant="secondary" onClick={() => offerClicked("sign_in")}>
									<LogIn aria-hidden="true" />
									{t("introChat.signIn")}
								</Button>
							) : null}
							<Button type="button" variant="primary" onClick={() => offerClicked("local_folder")}>
								<FolderOpen aria-hidden="true" />
								{t("introChat.openFolder")}
							</Button>
							<Button type="button" variant="secondary" onClick={() => offerClicked("clone")}>
								<GitFork aria-hidden="true" />
								{t("introChat.cloneRepo")}
							</Button>
						</div>
					) : null}
					<div ref={endRef} />
				</div>
			</div>
			<div className="shrink-0 px-6 pb-6">
				<form className="mx-auto flex w-full max-w-[640px] flex-col gap-2" onSubmit={submit}>
					<div className="flex items-end gap-2">
						<Textarea
							aria-label={t("introChat.placeholder")}
							className="min-h-10 resize-none"
							data-field="textarea"
							onChange={(event) => setDraft(event.target.value)}
							onKeyDown={onKeyDown}
							placeholder={t("introChat.placeholder")}
							rows={1}
							value={draft}
						/>
						<Button type="submit" variant="accent" size="icon" aria-label={t("introChat.send")} disabled={!draft.trim() || chat.waiting}>
							<ArrowUp aria-hidden="true" />
						</Button>
					</div>
					<Button type="button" variant="link" size="xs" className="self-center text-muted-foreground" onClick={skip}>
						{t("introChat.skip")}
					</Button>
				</form>
			</div>
			<CreateProjectFlow
				existingProjectNames={(workspaces ?? []).map((project) => project.name)}
				existingProjectPaths={(workspaces ?? []).map((project) => project.path)}
				mode="choose"
				onCloneProject={cloneProject}
				onCreateProject={createProject}
				onInitializeProject={initializeProjectRepository}
				sourceSignal={sourceSignal}
			/>
		</div>
	);
}

type ReplyWatch = { token: number; replied: boolean; failed: boolean };
// The newest send owns the chat's waiting state; an older watcher still shows
// replies but never clears a newer send's "Thinking".
let currentSend = 0;
function beginWatch(): ReplyWatch {
	currentSend += 1;
	return { token: currentSend, replied: false, failed: false };
}
function ownsWaiting(watch: ReplyWatch): boolean {
	return watch.token === currentSend;
}

/**
 * Shows the agent's replies as they settle, until the turn ends or
 * {@link REPLY_WATCH_MS} passes. Replies after the fallback still show. Every
 * watcher reads the chat's shown sequence first, so two never show one reply twice.
 */
async function watchReplies(sessionId: string, started: number, watch: ReplyWatch) {
	while (getIntroChat().open && getIntroChat().sessionId === sessionId && Date.now() - started < REPLY_WATCH_MS) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const { data } = await apiClient
			.GET("/api/v1/sessions/{sessionId}/conversation", { params: { path: { sessionId }, query: { limit: 30 } } })
			.catch(() => ({ data: undefined }));
		if (!data || !getIntroChat().open) continue;
		let latest = getIntroChat().repliedSequence;
		for (const message of data.messages) {
			if (message.role !== "assistant" || message.streaming || message.sequence <= latest || !message.text.trim()) continue;
			latest = message.sequence;
			watch.replied = true;
			appendIntroChatMessage({ from: "ao", text: message.text, agent: true, offer: "projects" });
		}
		updateIntroChat({ repliedSequence: latest });
		const turnOver = data.controller !== "busy" && data.controller !== "connecting";
		if (ownsWaiting(watch)) {
			updateIntroChat({ waitingOnUser: (data.threadState?.waitingOn?.length ?? 0) > 0 });
			if (!watch.failed) updateIntroChat({ waiting: !watch.replied || !turnOver });
		}
		if (watch.replied && turnOver) break;
	}
	if (ownsWaiting(watch)) updateIntroChat({ waiting: false });
}
