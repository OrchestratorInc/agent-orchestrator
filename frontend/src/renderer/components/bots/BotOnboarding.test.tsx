import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { create, openBot, state } = vi.hoisted(() => ({
	create: vi.fn(),
	openBot: vi.fn(),
	state: { enabled: true, agent: "claude-code" },
}));

vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useBots", () => ({
	useBots: () => ({ data: [{ id: "b0", name: "Bot 1", color: "red", repos: [] }] }),
	useCreateBot: () => ({ mutateAsync: create, isPending: false }),
}));
vi.mock("../../hooks/useDefaultBotAgent", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useDefaultBotAgent")>()),
	useDefaultBotAgent: () => ({ agent: state.agent, loading: false }),
}));
vi.mock("../../hooks/useBotCreation", () => ({ useOpenBot: () => openBot }));
vi.mock("./BotRepoAdder", () => ({
	BotRepoAdder: ({ onAdd }: { onAdd: (path: string) => void }) => <button type="button" onClick={() => onAdd("/src/web")}>Add repo</button>,
}));

import { useBotOnboardingStore } from "../../stores/bot-onboarding-store";
import { BotOnboarding } from "./BotOnboarding";

async function toFocusStep() {
	await userEvent.click(screen.getByRole("button", { name: "Continue" }));
	expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
	await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
	await userEvent.click(screen.getByRole("button", { name: "Continue" }));
}

describe("BotOnboarding", () => {
	beforeEach(() => {
		create.mockReset().mockResolvedValue({ id: "new-bot" });
		openBot.mockReset();
		state.enabled = true;
		state.agent = "claude-code";
		useBotOnboardingStore.setState({ open: true });
	});

	it("walks colour and name, repos, then focus, and opens the new bot's chat with the panel", async () => {
		render(<BotOnboarding />);
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bot 2");
		await userEvent.click(screen.getByRole("radio", { name: "Teal" }));
		await toFocusStep();
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "Keep CI green");
		await userEvent.click(screen.getByRole("button", { name: "Create bot" }));
		expect(create).toHaveBeenCalledWith({
			name: "Bot 2",
			color: "teal",
			objective: "Keep CI green",
			repos: [{ path: "/src/web" }],
			settings: { version: 1, orchestrator: { agent: "claude-code" }, worker: { agent: "claude-code" } },
		});
		expect(openBot).toHaveBeenCalledWith("new-bot", true);
		expect(useBotOnboardingStore.getState().open).toBe(false);
	});

	it("lets the focus step be skipped", async () => {
		render(<BotOnboarding />);
		await toFocusStep();
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "ignored");
		await userEvent.click(screen.getByRole("button", { name: "Skip" }));
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ objective: "" }));
	});

	it("refuses to create without an agent that runs in Chat", async () => {
		state.agent = "";
		render(<BotOnboarding />);
		await toFocusStep();
		await userEvent.click(screen.getByRole("button", { name: "Create bot" }));
		expect(create).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("No ready agent");
	});

	it("closes on Escape and never shows while the Bots Experience is off", async () => {
		const { unmount } = render(<BotOnboarding />);
		await userEvent.keyboard("{Escape}");
		expect(useBotOnboardingStore.getState().open).toBe(false);
		unmount();
		state.enabled = false;
		useBotOnboardingStore.setState({ open: true });
		const { container } = render(<BotOnboarding />);
		expect(container).toBeEmptyDOMElement();
	});
});
