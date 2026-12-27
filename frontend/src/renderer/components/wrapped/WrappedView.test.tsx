import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WrappedStats } from "../../../shared/wrapped";
import { aoBridge } from "../../lib/bridge";
import WrappedView from "./WrappedView";

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: {}, ready: false, loading: false, baseUrl: "", userId: "" }) }));
vi.mock("../../lib/api-client", async (original) => ({ ...(await original<typeof import("../../lib/api-client")>()), apiClient: { GET: async () => ({ data: { sessions: [] } }) } }));
vi.mock("../PageTopbar", () => ({ PageTopbar: () => null, PageTopbarTitle: () => null }));

const stats = vi.fn<() => Promise<WrappedStats | null>>();

function show() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<WrappedView />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	stats.mockReset();
	aoBridge.wrapped.stats = stats;
});

it("explains an empty year instead of showing a blank page", async () => {
	stats.mockResolvedValue(null);
	show();
	await screen.findByText("Nothing to wrap up yet");
	expect(document.querySelector("iframe")).toBeNull();
});

it("offers a retry when the database can't be read", async () => {
	stats.mockRejectedValue(new Error("no database"));
	show();
	await screen.findByRole("button", { name: "Try again" });
});

it("fills the page without letting a model name break out of the script", async () => {
	stats.mockResolvedValue({ year: 2026, models: [{ id: "</script><b>" }] } as unknown as WrappedStats);
	show();
	const page = (await screen.findByTitle("Wrapped 2026")).getAttribute("srcdoc") ?? "";
	expect(page).toContain('"year":2026');
	expect(page).not.toContain("</script><b>");
	expect(page).not.toContain("/*DATA*/null");
});
