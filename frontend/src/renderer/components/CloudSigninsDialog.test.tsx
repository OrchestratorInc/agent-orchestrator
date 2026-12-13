import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { CloudSigninsDialog } from "./CloudSigninsDialog";

afterEach(() => vi.restoreAllMocks());

describe("CloudSigninsDialog", () => {
	it("starts with no site ticked, so only the sites someone picks are sent", async () => {
		vi.spyOn(aoBridge.browserProfiles, "discoverImportSources").mockResolvedValue({
			sources: [{ id: "chrome", name: "Chrome", family: "chromium", profiles: [{ id: "Default", name: "Default", default: true }], cookieSupport: "supported", cookieSupportReason: "chromium-encryption-partial", historySupport: true }],
		});
		vi.spyOn(aoBridge.cloud, "prepareBrowserSignins").mockResolvedValue({
			token: "t",
			sites: [{ site: "github.com", cookies: 17, origins: 1 }, { site: "linear.app", cookies: 4, origins: 0 }],
			warnings: [],
		});
		const send = vi.spyOn(aoBridge.cloud, "sendBrowserSignins");
		render(<CloudSigninsDialog open onOpenChange={() => undefined} orgId="o" projectId="p" onSent={() => undefined} />);

		await waitFor(() => expect(screen.getByRole("button", { name: "Read sign-ins" })).toBeEnabled());
		await userEvent.click(screen.getByRole("button", { name: "Read sign-ins" }));
		const list = await screen.findByRole("list");
		for (const box of within(list).getAllByRole("checkbox")) expect(box).not.toBeChecked();
		expect(screen.getByRole("button", { name: "Send 0 sites" })).toBeDisabled();

		await userEvent.click(within(list).getByText("github.com"));
		await userEvent.click(screen.getByRole("button", { name: "Send 1 site" }));
		await waitFor(() => expect(send).toHaveBeenCalledWith({ token: "t", sites: ["github.com"], orgId: "o", projectId: "p" }));
	});
});
