import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, state } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { enabled: true, bots: [] as unknown[] },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useBots", () => ({ useBots: () => ({ data: state.bots }) }));

import { BotSessionCrumb } from "./BotSessionCrumb";

describe("BotSessionCrumb", () => {
	beforeEach(() => {
		navigate.mockReset();
		state.enabled = true;
		state.bots = [{ id: "b1", name: "Bot 1", color: "teal", homeSessionId: "home-1", repos: [] }];
	});

	it("shows the bot that started the session and goes back to it", async () => {
		render(<BotSessionCrumb botId="b1" />);
		expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open Bot 1" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/bots/$botId", params: { botId: "b1" } });
	});

	it("shows nothing for a session no bot started, a deleted bot, or with Bots off", () => {
		const { container, rerender } = render(<BotSessionCrumb />);
		expect(container).toBeEmptyDOMElement();
		rerender(<BotSessionCrumb botId="gone" />);
		expect(container).toBeEmptyDOMElement();
		state.enabled = false;
		rerender(<BotSessionCrumb botId="b1" />);
		expect(container).toBeEmptyDOMElement();
	});

	it("shows the outside bot that owns the session, even with Bots off", () => {
		state.enabled = false;
		render(<BotSessionCrumb botId="b1" ownerName="Grok Bot" />);
		expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Grok Bot");
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	it("keeps the link to the bot that started the session when an outside bot owns it", () => {
		render(<BotSessionCrumb botId="b1" ownerName="Grok Bot" />);
		expect(screen.getByRole("button", { name: "Open Bot 1" })).toBeInTheDocument();
		expect(screen.getByText("Grok Bot")).toBeInTheDocument();
	});
});
