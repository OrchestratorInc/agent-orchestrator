import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import type { ChatConnectors } from "./ChatConnectorsMenu";
import { ChatComposer } from "./ChatComposer";

function connectors(overrides: Partial<ChatConnectors> = {}): ChatConnectors {
	return {
		label: "2 connectors in this chat",
		rows: [{ connector: { key: "linear", name: "Linear", transport: "http", status: "connected", enabled: true, calls: 4, lastTool: "create_issue" }, report: { name: "linear", status: "ready" }, state: "loaded" }],
		own: [{ name: "github", status: "ready" }],
		fromOrchestrator: "From Orchestrator",
		fromAgent: "From Claude Code's own settings",
		ownSignIn: false,
		ownToggle: false,
		toggling: new Set(),
		toggleOwn: vi.fn(),
		signIn: vi.fn(),
		watch: vi.fn(),
		...overrides,
	} as ChatConnectors;
}

afterEach(() => vi.restoreAllMocks());

describe("ChatComposer connectors", () => {
	it("lists the chat's connectors in the add menu, opens them in place, and keeps the keys in the menu", async () => {
		const user = userEvent.setup();
		const value = connectors();
		render(<ChatComposer onSend={vi.fn()} holdAttachments connectors={value} />, { wrapper: TooltipProvider });
		const add = screen.getByRole("button", { name: "Add" });
		expect(add).toHaveAttribute("title", "Add files or change mode");
		expect(add.querySelector("[data-connectors-attention]")).toBeNull();
		await user.click(add);
		await user.click(await screen.findByRole("menuitem", { name: /Connectors\s*2 connectors in this chat/ }));
		expect(value.watch).toHaveBeenCalledWith(true);
		expect(screen.getByRole("list", { name: "From Orchestrator" })).toHaveTextContent("Linear");
		expect(screen.getByRole("list", { name: "From Claude Code's own settings" })).toHaveTextContent("github");
		await waitFor(() => expect(screen.getByRole("menuitem", { name: "Connectors" })).toHaveFocus());
		await user.keyboard("{Enter}");
		expect(await screen.findByRole("menuitem", { name: /Files/ })).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("menuitem", { name: /Connectors\s*2 connectors in this chat/ })).toHaveFocus());
		expect(value.watch).toHaveBeenLastCalledWith(false);
	});

	it("badges the add button and names why when a connector needs the user", () => {
		render(<ChatComposer onSend={vi.fn()} holdAttachments connectors={connectors({ attention: "Needs sign-in" })} />, { wrapper: TooltipProvider });
		const add = screen.getByRole("button", { name: "Add" });
		expect(add.querySelector("[data-connectors-attention]")).toHaveClass("bg-warning");
		expect(add.querySelector("svg")).not.toHaveClass("text-warning");
		expect(add).toHaveAttribute("title", "Add files or change mode · Connectors: Needs sign-in");
	});
});
