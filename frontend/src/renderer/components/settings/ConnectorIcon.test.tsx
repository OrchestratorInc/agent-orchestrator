import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import { ConnectorIcon } from "./ConnectorIcon";

describe("ConnectorIcon", () => {
	afterEach(() => vi.restoreAllMocks());

	it("asks for the website's icon when there is no brand mark, showing the initial until it loads", async () => {
		const get = vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { url: "https://are.na/", faviconUrl: "https://are.na/icon.png" } } as never);
		const { container } = render(<ConnectorIcon name="Arena" address="https://mcp.are.na" />);
		await waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "https://are.na/icon.png"));
		expect(container).toHaveTextContent("A");
		expect(get).toHaveBeenCalledWith("/api/v1/link-preview", expect.objectContaining({ params: { query: { url: "https://are.na/" } } }));
	});

	it("draws a brand mark without asking any website", () => {
		const get = vi.spyOn(apiClient, "GET");
		const { container } = render(<ConnectorIcon presetId="linear" name="Linear" address="https://mcp.linear.app" />);
		expect(container.querySelector("svg path")).not.toBeNull();
		expect(get).not.toHaveBeenCalled();
	});
});
