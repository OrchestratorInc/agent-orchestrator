import { render as renderRaw, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { create, openBot, state } = vi.hoisted(() => ({
	create: vi.fn(),
	openBot: vi.fn(),
	state: { enabled: true, agent: "claude-code", bots: undefined as object[] | undefined },
}));

vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useBots", () => ({
	useBots: () => ({ data: state.bots }),
	useCreateBot: () => ({ mutateAsync: create, isPending: false }),
}));
vi.mock("../../hooks/useDefaultBotAgent", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useDefaultBotAgent")>()),
	useDefaultBotAgent: () => ({ agent: state.agent, loading: false }),
}));
vi.mock("../../hooks/useBotCreation", () => ({ useOpenBot: () => openBot }));
vi.mock("../../hooks/useBotReturnPlace", () => ({ useRememberPlaceBeforeBots: () => undefined }));

import { useBotOnboardingStore } from "../../stores/bot-onboarding-store";
import { TooltipProvider } from "../ui/tooltip";
import { BotOnboarding } from "./BotOnboarding";

const render = (ui: ReactElement) => renderRaw(<TooltipProvider>{ui}</TooltipProvider>);

describe("BotOnboarding", () => {
	beforeEach(() => {
		create.mockReset().mockResolvedValue({ id: "new-bot" });
		openBot.mockReset();
		state.enabled = true;
		state.agent = "claude-code";
		state.bots = [{ id: "b0", name: "Bot 1", color: "red", repos: [] }];
		useBotOnboardingStore.setState({ open: true });
	});

	it("picks a character, colour and name in a pop-up, then opens the new bot's page with the panel closed", async () => {
		render(<BotOnboarding />);
		expect(screen.getByRole("dialog", { name: "Pick your bot" })).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bot 2");
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
		expect(screen.getByText("Bandleader")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Next character" }));
		expect(screen.getByText("Drummer")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("radio", { name: "Teal" }));
		await userEvent.click(screen.getByRole("button", { name: "Create bot" }));
		expect(create).toHaveBeenCalledWith({
			name: "Bot 2",
			color: "teal.drummer",
			repos: [],
			settings: { version: 1, orchestrator: { agent: "claude-code" }, worker: { agent: "claude-code" } },
		});
		expect(openBot).toHaveBeenCalledWith("new-bot");
		expect(useBotOnboardingStore.getState().open).toBe(false);
	});

	it("keeps the default name free when the bot list arrives after the pop-up opened, but never replaces a typed one", async () => {
		state.bots = undefined;
		const { rerender } = render(<BotOnboarding />);
		const field = screen.getByRole("textbox", { name: "Name" });
		expect(field).toHaveValue("Bot 1");
		state.bots = [{ id: "b0", name: "Bot 1", color: "red", repos: [] }];
		rerender(<TooltipProvider><BotOnboarding /></TooltipProvider>);
		expect(field).toHaveValue("Bot 2");
		await userEvent.clear(field);
		await userEvent.type(field, "Release bot");
		state.bots = [...state.bots, { id: "b2", name: "Bot 2", color: "blue", repos: [] }];
		rerender(<TooltipProvider><BotOnboarding /></TooltipProvider>);
		expect(field).toHaveValue("Release bot");
	});

	it("moves through the characters with the arrow keys", async () => {
		render(<BotOnboarding />);
		await userEvent.click(screen.getByRole("button", { name: "Next character" }));
		await userEvent.keyboard("{ArrowRight}{ArrowRight}");
		expect(screen.getByText("Listener")).toBeInTheDocument();
		await userEvent.keyboard("{ArrowLeft}");
		expect(screen.getByText("Trumpeter")).toBeInTheDocument();
	});

	it("needs a name", async () => {
		render(<BotOnboarding />);
		await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
		expect(screen.getByRole("button", { name: "Create bot" })).toBeDisabled();
	});

	it("refuses to create without an agent that runs in Chat", async () => {
		state.agent = "";
		render(<BotOnboarding />);
		await userEvent.click(screen.getByRole("button", { name: "Create bot" }));
		expect(create).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("No ready agent");
	});

	it("closes from its close button and Escape, and never shows while the Bots Experience is off", async () => {
		const { unmount } = render(<BotOnboarding />);
		expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(useBotOnboardingStore.getState().open).toBe(false);
		useBotOnboardingStore.setState({ open: true });
		await userEvent.keyboard("{Escape}");
		expect(useBotOnboardingStore.getState().open).toBe(false);
		unmount();
		state.enabled = false;
		useBotOnboardingStore.setState({ open: true });
		render(<BotOnboarding />);
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});
});
