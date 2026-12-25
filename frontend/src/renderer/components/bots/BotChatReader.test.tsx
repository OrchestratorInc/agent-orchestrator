import { render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { sessionReadKey, useSessionReadStore } from "../../stores/session-read-store";
import type { WorkspaceSession } from "../../types/workspace";
import type { BotView } from "./bot-ops";

const { surface, connection } = vi.hoisted(() => ({ surface: vi.fn(), connection: { baseUrl: undefined as string | undefined } }));
vi.mock("../chat/SessionChatSurface", () => ({ SessionChatSurface: (props: object) => { surface(props); return null; } }));
vi.mock("../../hooks/useHostConnection", () => ({ useHostConnection: (hostId?: string) => (hostId ? connection : {}) }));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => null }));
vi.mock("./BotRepoTray", () => ({ BotRepoTray: () => null }));
vi.mock("./bot-ops", () => ({ useBotOps: () => ({ updating: false, update: vi.fn() }) }));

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
