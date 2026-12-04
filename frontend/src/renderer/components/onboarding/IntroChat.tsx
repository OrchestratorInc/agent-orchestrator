import type { ProjectSource } from "@aoagents/product-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { FolderOpen, GitFork, LogIn } from "@/components/app-icons";
import { useAgentReadinessQuery } from "../../hooks/useAgentReadinessQuery";
import { seedOpeningLocalEcho } from "../../hooks/useConversation";
import { workspaceQueryKey, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { buildRankedAgentOptions, DEFAULT_AGENT_PRIORITY_RANK, isReadyAgent } from "../../lib/agent-select-options";
import { apiClient, apiErrorCode } from "../../lib/api-client";
import { useCloudSession } from "../../lib/cloud-session";
import { appendIntroChatMessage, closeIntroChat, getIntroChat, noteIntroChatMounted, updateIntroChat, useIntroChat, type IntroChatMessage, type IntroChatOffer } from "../../lib/intro-chat";
import { recordOnboardingProblem, type OnboardingProblem } from "../../lib/onboarding-experiment";
import { typedLengthBucket } from "../../lib/onboarding-telemetry-schema";
import { reportOnboardingStep, skipOnboardingStep } from "../../lib/onboarding-telemetry";
import { readProjectDefaults } from "../../lib/project-defaults";
import { useShell } from "../../lib/shell-context";
import { spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { captureRendererEvent } from "../../lib/telemetry";
import { useUiStore } from "../../stores/ui-store";
import type { ConversationItem, ConversationSnapshot } from "../../types/conversation";
import { CLOUD_PROJECT_KIND, STANDALONE_PROJECT_KIND } from "../../types/workspace";
import { ChatMarkdown } from "../chat/ChatMarkdown";
import { humanBubbleClass } from "../chat/ChatTimelineItems";
import { ChatWorkspace, type WelcomeChoice } from "../chat/ChatWorkspace";
import { startingConversationSnapshot } from "../chat/OrchestratorStartingChat";
import { SessionChatSurface } from "../chat/SessionChatSurface";
import { CreateProjectFlow } from "../CreateProjectFlow";
import { Button } from "../ui/button";
import { openAddProjectForFunnel, setFunnelEntry } from "./FirstTaskFunnel";

// The chat-first onboarding test's chat (docs/onboarding.md): Home after setup,
// for installs in the `chat` variant, drawn with the app's own chat. Before
// anything is typed it is the New chat surface: the opening question as its
// heading and the four answers as its chips; a tapped answer and its fixed
// reply sit in the real timeline. The first typed message starts a standalone
// agent on the onboarding guide (backend session_manager/onboarding_guide.md),
// and from then the page is that session's real chat. Open a folder and Clone
// a repo stay above the chat box under every reply.

type Harness = components["schemas"]["SpawnSessionRequest"]["harness"];
type TappedProblem = Exclude<OnboardingProblem, "typed">;

const ANSWERS = [
	{ problem: "parallel", label: "introChat.answer.parallel" },
	{ problem: "mobile", label: "introChat.answer.mobile" },
	{ problem: "hands_off", label: "introChat.answer.handsOff" },
	{ problem: "exploring", label: "introChat.answer.exploring" },
] as const satisfies readonly { problem: TappedProblem; label: string }[];
const FIXED_REPLY = {
	parallel: "introChat.reply.parallel",
	hands_off: "introChat.reply.handsOff",
	exploring: "introChat.reply.exploring",
} as const;

/** No reply by then shows the fixed "Not sure yet" reply (the person is never stuck). */
export const INTRO_CHAT_REPLY_TIMEOUT_MS = 15_000;
const POLL_MS = 1_200;
const DRAFT_ID = "intro-chat";

/** The fixed exchange as conversation items, so the real timeline draws it. */
function preludeItems(messages: readonly Pick<IntroChatMessage, "from" | "text">[]): ConversationItem[] {
	return messages.map((message, index) => ({
		kind: "message",
		id: `intro-${index}`,
		sequence: index + 1,
		revision: 0,
		role: message.from === "user" ? "user" : "assistant",
		origin: message.from === "user" ? "human" : "provider",
		text: message.text,
		streaming: false,
	}) as ConversationItem);
}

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
	const [sourceSignal, setSourceSignal] = useState<{ source: ProjectSource; nonce: number } | null>(null);

	const localProjects = useMemo(
		() => workspaces?.filter((project) => project.kind !== STANDALONE_PROJECT_KIND && project.kind !== CLOUD_PROJECT_KIND) ?? null,
		[workspaces],
	);
	const session = useMemo(
		() => (chat.sessionId ? workspaces?.flatMap((project) => project.sessions).find((candidate) => candidate.id === chat.sessionId) : undefined),
		[chat.sessionId, workspaces],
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

	const tap = (problem: TappedProblem, label: (typeof ANSWERS)[number]["label"]) => {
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

	// The first typed message starts the agent; later ones go through its own chat box.
	const startAgent = async (text: string, clientMessageId: string = crypto.randomUUID()) => {
		const current = getIntroChat();
		if (current.sessionId || current.starting) return;
		const index = current.messagesSent + 1;
		if (index === 1) {
			recordOnboardingProblem("typed");
			void captureRendererEvent("ao.onboarding.chat_problem_picked", { problem: "typed", input: "typed", typed_length_bucket: typedLengthBucket(text.length) });
		} else {
			void captureRendererEvent("ao.onboarding.chat_message_sent", { message_index: index, typed_length_bucket: typedLengthBucket(text.length) });
		}
		updateIntroChat({ messagesSent: index, starting: text, fallback: false });
		const started = Date.now();
		const agent = harness();
		let settled = false;
		// Once: the fixed reply, and why. Timed from the send itself, so a request
		// that never answers cannot hold it back.
		const fail = (errorCode: string) => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timer);
			void captureRendererEvent("ao.onboarding.chat_reply_failed", { error_code: errorCode, harness: agent, duration_ms: Date.now() - started });
			if (getIntroChat().sessionId) {
				updateIntroChat({ fallback: true });
				return;
			}
			// No agent: the message stays in this chat with the fixed reply under it.
			appendIntroChatMessage({ from: "user", text });
			appendIntroChatMessage({ from: "ao", text: t("introChat.reply.exploring"), offer: "projects" });
			updateIntroChat({ starting: undefined });
		};
		const timer = window.setTimeout(() => fail("REPLY_TIMEOUT"), INTRO_CHAT_REPLY_TIMEOUT_MS);
		let sessionId: string | undefined;
		let errorCode: string | undefined;
		try {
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
			sessionId = data?.session.id;
			if (error || !sessionId) errorCode = apiErrorCode(error) ?? "SPAWN_FAILED";
		} catch {
			errorCode = "SPAWN_FAILED";
		}
		if (settled || !getIntroChat().open) return;
		if (errorCode || !sessionId) {
			fail(errorCode ?? "SPAWN_FAILED");
			return;
		}
		// The session's chat shows the message from its first frame, as New chat does.
		seedOpeningLocalEcho(queryClient, sessionId, undefined, { clientMessageId, text, createdAt: new Date().toISOString() });
		updateIntroChat({ sessionId, harness: agent, starting: undefined });
		await queryClient.invalidateQueries({ queryKey: workspaceQueryKey });
		// The real chat draws the reply; this only watches for the first one, for the fallback.
		while (!settled && getIntroChat().open) {
			await new Promise((resolve) => setTimeout(resolve, POLL_MS));
			const { data } = await apiClient
				.GET("/api/v1/sessions/{sessionId}/conversation", { params: { path: { sessionId }, query: { limit: 20 } } })
				.catch(() => ({ data: undefined }));
			if (data?.messages.some((message) => message.role === "assistant" && message.text.trim())) {
				settled = true;
				window.clearTimeout(timer);
			}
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
	const answered = Boolean(lastOffer || chat.sessionId);
	const showSignIn = lastOffer === "projects_sign_in" && !signedIn;
	const skipLink = (
		<Button type="button" variant="link" size="xs" className="ml-auto text-muted-foreground" onClick={skip}>
			{t("introChat.skip")}
		</Button>
	);
	// Above the chat box once there is a reply: the same two actions as the Add Project tiles.
	const offerRow = answered ? (
		<div className="flex flex-col gap-2 px-1">
			{chat.fallback ? <ChatMarkdown text={t("introChat.reply.exploring")} /> : null}
			<div className="flex flex-wrap items-center gap-2">
				{showSignIn ? (
					<Button type="button" variant="secondary" size="sm" onClick={() => offerClicked("sign_in")}>
						<LogIn aria-hidden="true" />
						{t("introChat.signIn")}
					</Button>
				) : null}
				<Button type="button" variant="primary" size="sm" onClick={() => offerClicked("local_folder")}>
					<FolderOpen aria-hidden="true" />
					{t("introChat.openFolder")}
				</Button>
				<Button type="button" variant="secondary" size="sm" onClick={() => offerClicked("clone")}>
					<GitFork aria-hidden="true" />
					{t("introChat.cloneRepo")}
				</Button>
				{skipLink}
			</div>
		</div>
	) : null;

	// The tapped answer and its reply, above the agent's chat once it has one.
	const prelude = chat.messages.length > 0 ? (
		<div className="flex flex-col gap-4 pb-4">
			{chat.messages.map((message, index) =>
				message.from === "user" ? (
					<div key={index} className="flex justify-end"><div className={humanBubbleClass()}>{message.text}</div></div>
				) : (
					<div key={index} data-chat-message-body=""><ChatMarkdown text={message.text} /></div>
				),
			)}
		</div>
	) : undefined;

	const choices: WelcomeChoice[] = ANSWERS.map(({ problem, label }) => ({ id: problem, label: t(label), onPick: () => tap(problem, label) }));
	const agentId = chat.harness || harness() || "claude-code";
	const snapshot = useMemo<ConversationSnapshot>(() => {
		const items = preludeItems(chat.starting ? [...chat.messages, { from: "user", text: chat.starting }] : chat.messages);
		return { ...startingConversationSnapshot(DRAFT_ID, agentId), controller: { state: "ready" }, items, latestSequence: items.length };
	}, [agentId, chat.messages, chat.starting]);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col" data-telemetry-surface="intro_chat">
			{session ? (
				<SessionChatSurface
					key={session.id}
					session={session}
					welcomePrompts={false}
					timelineStart={prelude}
					extraComposerNotice={offerRow}
				/>
			) : (
				<ChatWorkspace
					snapshot={snapshot}
					uiSessionId={DRAFT_ID}
					sessionRole="worker"
					sessionTitle={t("introChat.title")}
					hideHeader
					centerInWindow
					parkUnsentSends={false}
					welcomeHeading={t("introChat.opening")}
					welcomeChoices={chat.messagesSent === 0 ? choices : undefined}
					welcomePrompts={chat.messagesSent === 0}
					composerTray={answered ? undefined : <div className="flex px-1">{skipLink}</div>}
					composerNotice={offerRow}
					busy={Boolean(chat.starting || chat.sessionId)}
					onSend={(text, _attachments, clientMessageId) => startAgent(text, clientMessageId)}
				/>
			)}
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
