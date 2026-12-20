import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetBotSetupCache } from "../../lib/bot-setup";
import type { BotView } from "./bot-ops";

vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceSession: (id: string) => ({ data: { id }, isLoading: false }) }));
vi.mock("../../hooks/useBotLastMessage", () => ({ useBotLastMessage: () => ({ isSuccess: true, isPending: false, data: null }) }));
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
vi.mock("./BotChatReader", () => ({ BotChatReader: ({ timelineStart }: { timelineStart?: ReactNode }) => <div data-testid="chat">{timelineStart}</div> }));
vi.mock("./BotSetup", () => ({
	BotSetup: () => <div data-testid="setup" />,
	BotSetupGreeting: ({ plain }: { plain?: boolean }) => <p data-testid="greeting" data-plain={plain ? "" : undefined} />,
	BotSetupRecords: () => <ol data-testid="records" />,
	BotSetupReady: () => <p data-testid="ready" />,
	BotSetupStack: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { BotChatSurface } from "./BotChatSurface";

const orchestrator: BotView = { id: "p1", name: "Web", color: "teal", homeSessionId: "home-1", repos: [], orchestrator: true };

function show(record?: object) {
	if (record) window.localStorage.setItem("ao.bots.setup.p1", JSON.stringify(record));
	render(<BotChatSurface bot={orchestrator} panelOpen={false} onPanelOpenChange={vi.fn()} />);
	return screen.getByTestId("chat");
}

describe("BotChatSurface", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetBotSetupCache();
	});

	it("asks a new orchestrator's setup inside its chat", () => {
		expect(show()).toContainElement(screen.getByTestId("setup"));
	});

	it("opens the chat of an orchestrator whose repos the onboarding asked on a plain hello, with no record of the answer", () => {
		const chat = show({ page: true, repos: { names: ["web"] }, done: true });
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(chat).toContainElement(screen.getByTestId("greeting"));
		expect(screen.getByTestId("greeting")).toHaveAttribute("data-plain");
		expect(chat).toContainElement(screen.getByTestId("ready"));
		expect(screen.queryByTestId("records")).not.toBeInTheDocument();
	});

	it("keeps the answers in the chat of an orchestrator whose setup was asked there", () => {
		const chat = show({ repos: { names: ["web"] }, done: true });
		expect(chat).toContainElement(screen.getByTestId("records"));
		expect(screen.getByTestId("greeting")).not.toHaveAttribute("data-plain");
	});
});
