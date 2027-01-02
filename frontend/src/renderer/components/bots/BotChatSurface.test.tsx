import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readBotSetup, resetBotSetupCache } from "../../lib/bot-setup";
import type { BotView } from "./bot-ops";

const state = vi.hoisted(() => ({ cloud: undefined as object | undefined, presence: vi.fn(), hold: "none" as "none" | "blank" | "loading", held: [] as (string | undefined)[], last: null as { fromUser: boolean } | null, dictate: vi.fn(), pickModel: vi.fn() }));

vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceSession: (id: string) => ({ data: { id, cloud: state.cloud }, isLoading: false }),
}));
vi.mock("../../hooks/useSwitchHistoryRead", () => ({
	readsSessionChatHistory: (session?: { cloud?: object }) => !session?.cloud,
	useHistoryReadHold: (sessionId?: string) => {
		state.held.push(sessionId);
		return state.hold;
	},
}));
vi.mock("../../hooks/useBotLastMessage", () => ({ useBotLastMessage: () => ({ isSuccess: true, isPending: false, data: state.last }) }));
vi.mock("../../hooks/useCloudSessionPresence", () => ({ useCloudSessionPresence: state.presence }));
vi.mock("../PageTopbar", () => ({
	noDragStyle: undefined,
	PageTopbar: ({ lead }: { lead: ReactNode }) => <header>{lead}</header>,
	PageTopbarTrailingAction: () => null,
}));
vi.mock("../SessionInspectorRail", async (importOriginal) => ({
	...(await importOriginal<typeof import("../SessionInspectorRail")>()),
	SessionInspectorRail: () => null,
}));
vi.mock("./BotInspector", () => ({ useBotInspector: () => ({ enabled: false }) }));
vi.mock("./BotPanel", () => ({ BotPanel: () => null }));
vi.mock("./BotChatReader", () => ({
	BotChatReader: ({ timelineStart, hideStartup, onSetUp }: { timelineStart?: ReactNode; hideStartup?: boolean; onSetUp?: (quiet?: boolean) => void }) => (
		<>
			<div data-testid="chat" data-hide-startup={String(Boolean(hideStartup))}>{timelineStart}</div>
			{onSetUp ? <button type="button" onClick={() => onSetUp()}>chat has something to read</button> : null}
			{onSetUp ? <button type="button" onClick={() => onSetUp(true)}>chat is up with nothing coming</button> : null}
			{onSetUp ? <button type="button" onClick={() => onSetUp(false)}>chat has its hello</button> : null}
			<form>
				<button type="button" data-shortcut-target="model-picker" onKeyDown={state.pickModel}>model</button>
				<button type="button" data-shortcut-target="dictate" onClick={state.dictate}>dictate</button>
			</form>
		</>
	),
}));
vi.mock("./BotSetup", () => ({
	BotSetup: () => <div data-testid="setup" />,
	BotSetupGreeting: ({ plain }: { plain?: boolean }) => <p data-testid="greeting" data-plain={plain ? "" : undefined} />,
	BotSetupRecords: () => <ol data-testid="records" />,
	BotSetupReady: () => <p data-testid="ready" />,
	BotSetupStack: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { runAppShortcut } from "../../hooks/useAppShortcut";
import { STALLED_SETUP_MS } from "../chat/ChatTimelineItems";
import { BotChatSurface } from "./BotChatSurface";

const orchestrator: BotView = { id: "p1", name: "Web", color: "teal", homeSessionId: "home-1", repos: [], orchestrator: true };

function show(record?: object, bot = orchestrator) {
	if (record) window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify(record));
	render(<BotChatSurface bot={bot} panelOpen={false} onPanelOpenChange={vi.fn()} />);
	return screen.getByTestId("chat");
}

describe("BotChatSurface", () => {
	beforeEach(() => {
		state.cloud = undefined;
		state.hold = "none";
		state.held = [];
		state.last = null;
		state.dictate.mockClear();
		state.pickModel.mockClear();
		window.localStorage.clear();
		resetBotSetupCache();
	});

	it("asks a new orchestrator's setup inside its chat", () => {
		expect(show()).toContainElement(screen.getByTestId("setup"));
	});

	it("asks a project that came with its own repo nothing, even where an earlier load left the question open", () => {
		show(undefined, { ...orchestrator, reposPending: true });
		expect(window.localStorage.getItem("ao.bots.setup.p1")).toBeNull();
		cleanup();
		resetBotSetupCache();
		show({}, { ...orchestrator, repos: [{ id: "web", name: "web", path: "/src/web", fixed: true }] });
		expect(screen.queryByTestId("setup")).toBeNull();
	});

	it("asks nothing of an orchestrator made on another client, even where it once did", () => {
		const madeElsewhere = { ...orchestrator, setUp: true };
		window.localStorage.setItem("ao.bots.setup.p1", "{}");
		const { unmount } = render(<BotChatSurface bot={madeElsewhere} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Setting up Web");
		unmount();
		window.localStorage.setItem("ao.bots.setup.p1", "{}");
		resetBotSetupCache();
		state.last = { fromUser: false };
		render(<BotChatSurface bot={madeElsewhere} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("keeps an unanswered question open once its first visit marked the orchestrator set up", () => {
		show();
		cleanup();
		resetBotSetupCache();
		render(<BotChatSurface bot={{ ...orchestrator, setUp: true }} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("setup")).toBeInTheDocument();
	});

	it("leaves the opening of a chat made in the onboarding on this computer to the orchestrator itself", () => {
		const chat = show({ page: true, repos: { names: ["web"] }, done: true });
		expect(chat).toBeEmptyDOMElement();
		// Nothing stands in for its hello, so the chat shows the start until it arrives.
		expect(chat).toHaveAttribute("data-hide-startup", "false");
	});

	it("leaves a Cloud chat's opening to the orchestrator in Orchestrator V2, and counts its reader as present", () => {
		state.cloud = { orgId: "org-1", orchestratorV2: true };
		const chat = show({ page: true, repos: { names: ["web"] }, done: true });
		expect(chat).toBeEmptyDOMElement();
		expect(chat).toHaveAttribute("data-hide-startup", "false");
		expect(state.presence).toHaveBeenLastCalledWith("org-1", "home-1", true);
	});

	it("opens a Cloud chat made in the onboarding on a plain hello, with no record of the answer", () => {
		state.cloud = { orgId: "org-1" };
		const chat = show({ page: true, repos: { names: ["web"] }, done: true });
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(chat).toContainElement(screen.getByTestId("greeting"));
		expect(screen.getByTestId("greeting")).toHaveAttribute("data-plain");
		expect(chat).toContainElement(screen.getByTestId("ready"));
		expect(screen.queryByTestId("records")).not.toBeInTheDocument();
	});

	it("waits for the chat's history before drawing it, so it opens on its final transcript", () => {
		state.hold = "blank";
		render(<BotChatSurface bot={orchestrator} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(state.held).toContain("home-1");
	});

	it("shows the page's loading state when the history read runs long", () => {
		state.hold = "loading";
		render(<BotChatSurface bot={orchestrator} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toBeInTheDocument();
	});

	it("does not hold a Cloud chat, which reads through its own path", () => {
		state.cloud = { orgId: "org-1" };
		show();
		expect(state.held.every((id) => id === undefined)).toBe(true);
	});

	it("keeps the answers in the chat of an orchestrator whose setup was asked there", () => {
		const chat = show({ repos: { names: ["web"] }, done: true });
		expect(chat).toContainElement(screen.getByTestId("records"));
		expect(screen.getByTestId("greeting")).not.toHaveAttribute("data-plain");
	});

	const made = { page: true, repos: { names: ["web"] }, done: true, starting: true };

	it("covers a new orchestrator's chat with its loader until the chat has something to read", () => {
		show(made);
		expect(screen.getByRole("status")).toHaveTextContent("Setting up Web");
		fireEvent.click(screen.getByRole("button", { name: "chat has something to read" }));
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(readBotSetup("p1")?.starting).toBe(false);
	});

	it("stands in a plain hello on a host that never says one, until a late one arrives", () => {
		show(made);
		fireEvent.click(screen.getByRole("button", { name: "chat is up with nothing coming" }));
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.getByTestId("greeting")).toHaveAttribute("data-plain");
		fireEvent.click(screen.getByRole("button", { name: "chat has something to read" }));
		expect(screen.getByTestId("greeting")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "chat has its hello" }));
		expect(screen.queryByTestId("greeting")).not.toBeInTheDocument();
	});

	it("keeps the loader until the chat reports, whatever the last-message poll read", () => {
		state.last = { fromUser: false };
		show(made);
		expect(screen.getByRole("status")).toBeInTheDocument();
		expect(readBotSetup("p1")?.starting).toBe(true);
	});

	it("releases the loader when the history read never answers", () => {
		vi.useFakeTimers();
		state.hold = "loading";
		window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify(made));
		render(<BotChatSurface bot={orchestrator} panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByText("Setting up Web")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(STALLED_SETUP_MS));
		expect(screen.queryByText("Setting up Web")).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toBeInTheDocument();
		expect(readBotSetup("p1")?.starting).toBe(true);
		vi.useRealTimers();
	});

	it("gives a replacement home session its own wait", () => {
		vi.useFakeTimers();
		state.hold = "loading";
		window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify(made));
		const page = (homeSessionId: string) => <BotChatSurface bot={{ ...orchestrator, homeSessionId }} panelOpen={false} onPanelOpenChange={vi.fn()} />;
		const { rerender } = render(page("home-1"));
		act(() => vi.advanceTimersByTime(STALLED_SETUP_MS - 1));
		rerender(page("home-2"));
		act(() => vi.advanceTimersByTime(1));
		expect(screen.getByText("Setting up Web")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(STALLED_SETUP_MS));
		expect(screen.queryByText("Setting up Web")).not.toBeInTheDocument();
		rerender(page("home-3"));
		expect(screen.getByText("Setting up Web")).toBeInTheDocument();
		vi.useRealTimers();
	});

	it("runs the chat shortcuts a session's page has: Dictate, Choose model and Toggle inspector", () => {
		window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify({ repos: { names: ["web"] }, done: true }));
		const onPanelOpenChange = vi.fn();
		render(<BotChatSurface bot={orchestrator} panelOpen={false} onPanelOpenChange={onPanelOpenChange} />);
		act(() => runAppShortcut({ id: "dictate" }));
		expect(state.dictate).toHaveBeenCalledTimes(1);
		act(() => runAppShortcut({ id: "model-picker" }));
		expect(state.pickModel).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
		act(() => runAppShortcut({ id: "toggle-inspector" }));
		expect(onPanelOpenChange).toHaveBeenCalledWith(true);
	});

	it("does not cover a start that failed", () => {
		window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify(made));
		render(<BotChatSurface bot={{ ...orchestrator, homeSessionId: undefined }} noHome={<p>no agent</p>} noHomeFailed panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByText("no agent")).toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});
});
