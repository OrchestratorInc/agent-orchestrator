import { render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { HideTurnChanges } from "../chat/ChatTimelineItems";
import { sessionReadKey, useSessionReadStore } from "../../stores/session-read-store";
import type { WorkspaceSession } from "../../types/workspace";
import type { BotView } from "./bot-ops";

const { surface, cloudSurface, hidesChanges, connection, workers, started, post } = vi.hoisted(() => ({ post: vi.fn(async () => ({})), surface: vi.fn(), cloudSurface: vi.fn(), hidesChanges: vi.fn(), connection: { baseUrl: undefined as string | undefined }, workers: [{ id: "p1-2" }], started: [{ id: "p1-2" }, { id: "p1-1", isTerminated: true }] }));
vi.mock("../chat/CloudSessionChatSurface", () => ({ CloudSessionChatSurface: (props: object) => { cloudSurface(props); hidesChanges("cloud", useContext(HideTurnChanges)); return null; } }));
vi.mock("../chat/SessionChatSurface", () => ({ SessionChatSurface: (props: object) => { surface(props); hidesChanges("local", useContext(HideTurnChanges)); return null; } }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: {} }) }));
vi.mock("../../hooks/useHostConnection", () => ({ useHostConnection: (hostId?: string) => (hostId ? connection : {}) }));
vi.mock("../../lib/api-client", async (original) => ({ ...(await original<object>()), apiClient: { POST: post } }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { attention: { get: async () => "app", onChange: () => () => {} } } }));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => null }));
vi.mock("./BotRepoTray", () => ({ BotRepoTray: () => null }));
vi.mock("./bot-ops", () => ({ useBotOps: () => ({ updating: false, update: vi.fn(), sessions: { data: workers }, prSessions: started }) }));

import { BotChatReader } from "./BotChatReader";

const bot = { id: "p1", name: "Docs bot", color: "blue", orchestrator: true } as unknown as BotView;
const home = { id: "p1-1", updatedAt: "2026-12-19T00:00:00Z" } as WorkspaceSession;
const show = (hostId?: string) => render(<BotChatReader style="bubbles" bot={bot} hostId={hostId} home={home} setupActive={false} hideStartup={false} />);

beforeEach(() => {
	surface.mockClear();
	connection.baseUrl = undefined;
});

// Without these the chat of a reachable host's orchestrator reads "Offline".
it("reads a connected host's chat through that host", () => {
	connection.baseUrl = "http://127.0.0.1:5001";
	show("h1");
	expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: "h1", assetBaseUrl: "http://127.0.0.1:5001", daemonReady: true }));
});

it("shows a host's chat as away while the host is not connected", () => {
	show("h1");
	expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: "h1", assetBaseUrl: undefined, daemonReady: false }));
});

it("leaves this computer's chat as it was", () => {
	show();
	expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: undefined, assetBaseUrl: undefined, daemonReady: undefined }));
});

it("marks a later reply read when the preview arrives after the chat opens", () => {
	const { rerender } = show();
	const updated = Date.parse(home.updatedAt);
	const key = sessionReadKey(home);
	expect(useSessionReadStore.getState().readAt[key]).toBe(updated);
	const replyAt = updated + 1000;
	rerender(<BotChatReader style="bubbles" bot={bot} home={home} setupActive={false} hideStartup={false} assistantMessageTimes={[replyAt]} />);
	expect(useSessionReadStore.getState().readAt[key]).toBe(replyAt);
});

it("tells the computer its shown reply is read, so other devices drop their count", async () => {
	const replyAt = "2026-12-19T00:00:00Z";
	render(<BotChatReader style="bubbles" bot={bot} home={{ ...home, unread: true, replyAt }} setupActive={false} hideStartup={false} />);
	await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/read", { params: { path: { sessionId: home.id } }, body: { upTo: replyAt } }));
});

it("opens its workers' PRs in its own right sidebar, an ended worker's too", () => {
	show();
	expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ pullRequestPanelSessions: started }));
});

it("opens a Cloud chat's links in its own Browser tab", () => {
	const openLink = vi.fn(async () => {});
	render(<BotChatReader style="bubbles" bot={bot} home={{ ...home, cloud: { orgId: "org" } } as WorkspaceSession} setupActive={false} hideStartup={false} onOpenLinkInBrowser={openLink} />);
	expect(cloudSurface).toHaveBeenLastCalledWith(expect.objectContaining({ onOpenLinkInBrowser: openLink }));
});

it.each(["bubbles", "full"] as const)("never shows a turn's changed files in a local or Cloud %s chat", (style) => {
	hidesChanges.mockClear();
	render(<BotChatReader style={style} bot={bot} home={home} setupActive={false} hideStartup={false} />);
	expect(hidesChanges).toHaveBeenLastCalledWith("local", true);
	render(<BotChatReader style={style} bot={bot} home={{ ...home, id: "p1-cloud", cloud: { orgId: "org" } } as WorkspaceSession} setupActive={false} hideStartup={false} />);
	expect(hidesChanges).toHaveBeenLastCalledWith("cloud", true);
});

it("draws a Cloud chat's side chats and subagents in the page's own panel", () => {
	const panel = { subagentContainer: document.createElement("div"), onRevealSubagents: vi.fn(), sideChatContainer: document.createElement("div"), onSideChatsChange: vi.fn() };
	render(<BotChatReader style="bubbles" bot={bot} home={{ ...home, cloud: { orgId: "org" } } as WorkspaceSession} setupActive={false} hideStartup={false} {...panel} />);
	expect(cloudSurface).toHaveBeenLastCalledWith(expect.objectContaining(panel));
});

it("forwards browser handoff controls to local chats only", () => {
	const handoff = <div data-testid="handoff" />;
	render(<BotChatReader style="bubbles" bot={bot} home={home} setupActive={false} hideStartup={false} browserHandoff={handoff} />);
	expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ browserHandoff: handoff }));
	cloudSurface.mockClear();
	render(<BotChatReader style="bubbles" bot={bot} home={{ ...home, id: "p1-cloud", cloud: { orgId: "org" } } as WorkspaceSession} setupActive={false} hideStartup={false} browserHandoff={handoff} />);
	expect(cloudSurface.mock.lastCall?.[0]).not.toHaveProperty("browserHandoff");
});
