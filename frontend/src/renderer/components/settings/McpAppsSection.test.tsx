import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { McpAppsSection, claudeAddCommand, mcpAddress } from "./McpAppsSection";

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<McpAppsSection />
		</QueryClientProvider>,
	);
}

const oneApp = {
	data: {
		apps: [{ id: "g_1", name: "Claude Code", access: "full", connectedAt: "2026-11-28T12:00:00Z", lastUsedAt: "2026-11-28T12:05:00Z" }],
	},
};

describe("McpAppsSection", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("names the local MCP address and the Claude Code command", () => {
		expect(mcpAddress("http://127.0.0.1:4123")).toBe("http://localhost:4123/api/v1/mcp");
		expect(mcpAddress("")).toBe("http://localhost:3001/api/v1/mcp");
		expect(claudeAddCommand("http://localhost:4123/api/v1/mcp")).toBe(
			"claude mcp add --transport http --scope user orchestrator http://localhost:4123/api/v1/mcp",
		);
	});

	it("lists connected apps as rows of one grouped card", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue(oneApp as never);
		renderSection();

		expect(await screen.findByText("Claude Code")).toBeInTheDocument();
		const row = screen.getByText("Claude Code").closest(".settings-row-bar");
		expect(row).toHaveAttribute("role", "listitem");
		expect(row?.closest(".settings-grouped-rows")).not.toBeNull();
		expect(within(row as HTMLElement).getByText(/Full access · last used/)).toBeInTheDocument();
	});

	it("says when no app is connected", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { apps: [] } } as never);
		renderSection();
		expect(await screen.findByText("No apps are connected.")).toBeInTheDocument();
	});

	it("shows a one-time approval code on request", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { apps: [] } } as never);
		const post = vi.spyOn(apiClient, "POST").mockResolvedValue({
			data: { code: "Ab3dEf9h", expiresAt: "2026-11-28T12:10:00Z" },
		} as never);
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Get approval code" }));
		expect(await screen.findByTestId("mcp-approval-code")).toHaveTextContent("Ab3dEf9h");
		expect(post).toHaveBeenCalledWith("/api/v1/mcp/pairing-code");
		expect(screen.getByRole("button", { name: "New code" })).toBeInTheDocument();
	});

	it("copies the Claude Code command", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { apps: [] } } as never);
		const write = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined as never);
		renderSection();

		fireEvent.click(screen.getByRole("button", { name: "Copy Claude Code command" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument());
		expect(write).toHaveBeenCalledWith(expect.stringContaining("claude mcp add --transport http --scope user orchestrator http://localhost:"));
	});

	it("revokes an app only after confirmation", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue(oneApp as never);
		const del = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: undefined } as never);
		renderSection();

		fireEvent.click(await screen.findByRole("button", { name: "Revoke Claude Code" }));
		expect(del).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Revoke Claude Code?")).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
		await waitFor(() => expect(del).toHaveBeenCalledWith("/api/v1/mcp/apps/{id}", { params: { path: { id: "g_1" } } }));
	});
});
