import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AoBridge } from "../../preload";
import type { BrowserImportResult, BrowserImportSource } from "../../shared/browser-profile-import";
import { aoBridge } from "../lib/bridge";
import {
	BROWSER_IMPORT_START_DISMISSED_KEY,
	BrowserImportStart,
	CLOUD_SIGNINS_START_DISMISSED_KEY,
	CloudSigninsStart,
	noteCloudSignins,
	resetBrowserImportStartCache,
} from "./BrowserImportStart";

let importResult: BrowserImportResult | undefined;

vi.mock("./settings/BrowserImportDialog", () => ({
	BrowserImportDialog: ({ open, initialSourceId, onImported }: { open: boolean; initialSourceId?: string; onImported: (result?: BrowserImportResult) => void }) =>
		open ? <button onClick={() => onImported(importResult)} type="button">{`finish import from ${initialSourceId}`}</button> : null,
}));

vi.mock("./CloudSigninsDialog", () => ({
	CloudSigninsDialog: ({ open, initialSourceId, onSent }: { open: boolean; initialSourceId?: string; onSent: (saved: { sites: number }) => void }) =>
		open ? <button onClick={() => onSent({ sites: 2 })} type="button">{`send from ${initialSourceId}`}</button> : null,
}));

const PROFILE = "11111111-1111-4111-8111-111111111111";
const IMPORTED = "22222222-2222-4222-8222-222222222222";

function source(id: string, name: string, cookieSupport: BrowserImportSource["cookieSupport"] = "supported"): BrowserImportSource {
	return {
		id,
		name,
		family: "chromium",
		profiles: [{ id: `${id}-default`, name: "Default", default: true }],
		cookieSupport,
		cookieSupportReason: cookieSupport === "unsupported" ? "chromium-encryption-unsupported" : "firefox-plaintext",
		historySupport: true,
	};
}

function result(cookies: number, history = 3): BrowserImportResult {
	return {
		sourceName: "Firefox",
		entries: [{
			sourceProfileNames: ["Default"],
			destinationProfile: { id: IMPORTED, name: "Firefox", createdAt: "", updatedAt: "" },
			importedCookies: cookies,
			skippedCookies: 0,
			importedHistoryEntries: history,
			warnings: [],
		}],
	};
}

function renderStart(props: Partial<Parameters<typeof BrowserImportStart>[0]> = {}) {
	const onUseProfile = vi.fn(async () => true);
	render(
		<BrowserImportStart
			blank
			fallback={<p>Enter a URL</p>}
			onUseProfile={onUseProfile}
			profileId={PROFILE}
			{...props}
		/>,
	);
	return { onUseProfile };
}

describe("BrowserImportStart", () => {
	let originalBridge: AoBridge["browserProfiles"];
	let hasSiteData: ReturnType<typeof vi.fn<AoBridge["browserProfiles"]["hasSiteData"]>>;
	let discover: ReturnType<typeof vi.fn<AoBridge["browserProfiles"]["discoverImportSources"]>>;

	beforeEach(() => {
		resetBrowserImportStartCache();
		window.localStorage.removeItem(BROWSER_IMPORT_START_DISMISSED_KEY);
		importResult = undefined;
		originalBridge = window.ao!.browserProfiles;
		hasSiteData = vi.fn<AoBridge["browserProfiles"]["hasSiteData"]>(async () => false);
		discover = vi.fn<AoBridge["browserProfiles"]["discoverImportSources"]>(async () => ({
			sources: [source("firefox", "Firefox"), source("chrome", "Google Chrome", "unsupported")],
		}));
		window.ao!.browserProfiles = { ...originalBridge, hasSiteData, discoverImportSources: discover };
	});

	afterEach(() => {
		window.ao!.browserProfiles = originalBridge;
	});

	it("offers only browsers whose sign-ins can be imported, to a profile with none", async () => {
		renderStart();

		expect(await screen.findByRole("button", { name: /Firefox/ })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Google Chrome/ })).toBeNull();
		expect(screen.queryByText("Enter a URL")).toBeNull();
		expect(hasSiteData).toHaveBeenCalledWith(PROFILE);
	});

	it("keeps the placeholder for a signed-in profile, the Temporary profile, and when nothing can be imported", async () => {
		hasSiteData.mockResolvedValue(true);
		const { unmount } = render(<BrowserImportStart blank fallback={<p>Enter a URL</p>} onUseProfile={vi.fn()} profileId={PROFILE} />);
		expect(await screen.findByText("Enter a URL")).toBeTruthy();
		unmount();

		renderStart({ profileId: null });
		expect(screen.getByText("Enter a URL")).toBeTruthy();
		expect(screen.queryByTestId("browser-import-start")).toBeNull();
	});

	it("hides for good on Skip", async () => {
		renderStart();
		await userEvent.click(await screen.findByRole("button", { name: "Skip, start fresh" }));

		expect(screen.getByText("Enter a URL")).toBeTruthy();
		expect(window.localStorage.getItem(BROWSER_IMPORT_START_DISMISSED_KEY)).toBe("1");
	});

	it("switches to the imported profile and hides once sign-ins arrive", async () => {
		importResult = result(12);
		const { onUseProfile } = renderStart();
		await userEvent.click(await screen.findByRole("button", { name: /Firefox/ }));
		await userEvent.click(screen.getByRole("button", { name: "finish import from firefox" }));

		await waitFor(() => expect(window.localStorage.getItem(BROWSER_IMPORT_START_DISMISSED_KEY)).toBe("1"));
		expect(onUseProfile).toHaveBeenCalledWith(IMPORTED);
	});

	it("stays when the import brought no sign-ins or the browser could not switch", async () => {
		importResult = result(0);
		const { onUseProfile } = renderStart();
		await userEvent.click(await screen.findByRole("button", { name: /Firefox/ }));
		await userEvent.click(screen.getByRole("button", { name: "finish import from firefox" }));
		expect(onUseProfile).not.toHaveBeenCalled();

		importResult = result(5);
		onUseProfile.mockResolvedValueOnce(false);
		await userEvent.click(screen.getByRole("button", { name: "finish import from firefox" }));
		await waitFor(() => expect(onUseProfile).toHaveBeenCalledWith(IMPORTED));
		expect(window.localStorage.getItem(BROWSER_IMPORT_START_DISMISSED_KEY)).toBeNull();
	});

	it("keeps the dialog open after the tab leaves the blank page", async () => {
		const onUseProfile = vi.fn(async () => true);
		const { rerender } = render(<BrowserImportStart blank fallback={null} onUseProfile={onUseProfile} profileId={PROFILE} />);
		await userEvent.click(await screen.findByRole("button", { name: /Firefox/ }));
		rerender(<BrowserImportStart blank={false} fallback={null} onUseProfile={onUseProfile} profileId={PROFILE} />);

		expect(screen.queryByTestId("browser-import-start")).toBeNull();
		importResult = result(4);
		await userEvent.click(screen.getByRole("button", { name: "finish import from firefox" }));
		await waitFor(() => expect(onUseProfile).toHaveBeenCalledWith(IMPORTED));
	});

	it("asks the cookie jar and browser discovery once per run", async () => {
		const { unmount } = render(<BrowserImportStart blank fallback={null} onUseProfile={vi.fn()} profileId={PROFILE} />);
		await screen.findByRole("button", { name: /Firefox/ });
		unmount();

		render(<BrowserImportStart blank fallback={null} onUseProfile={vi.fn()} profileId={PROFILE} />);
		expect(screen.getByRole("button", { name: /Firefox/ })).toBeTruthy();
		await waitFor(() => expect(hasSiteData).toHaveBeenCalledTimes(2));
		expect(discover).toHaveBeenCalledTimes(1);
	});

	describe("in a Cloud session", () => {
		beforeEach(() => window.localStorage.removeItem(CLOUD_SIGNINS_START_DISMISSED_KEY));

		function renderCloud(onSent = vi.fn()) {
			render(<CloudSigninsStart blank fallback={<p>Local start</p>} onSent={onSent} orgId="org-1" projectId="ws-1" projectName="Shop" />);
			return onSent;
		}

		it("offers a project with no Cloud sign-ins the browsers to send from, and hides once they are sent", async () => {
			const status = vi.spyOn(aoBridge.cloud, "browserSigninsStatus").mockResolvedValue({ keepFromSessions: false, saved: false });
			const onSent = renderCloud();

			expect(await screen.findByRole("heading", { name: "Bring your sign-ins to Cloud" })).toBeTruthy();
			expect(screen.getByText(/agent's browser in Shop/)).toBeTruthy();
			expect(screen.queryByRole("button", { name: /Google Chrome/ })).toBeNull();
			expect(status).toHaveBeenCalledWith({ orgId: "org-1", projectId: "ws-1" });
			await userEvent.click(screen.getByRole("button", { name: /Firefox/ }));
			await userEvent.click(screen.getByRole("button", { name: "send from firefox" }));

			expect(onSent).toHaveBeenCalledWith({ sites: 2 });
			expect(screen.queryByTestId("browser-import-start")).toBeNull();
			expect(screen.getByText("Local start")).toBeTruthy();
		});

		it.each([
			{ answer: { keepFromSessions: false, saved: true }, why: "has sign-ins" },
			{ answer: { keepFromSessions: true, saved: false }, why: "keeps its sessions' sign-ins" },
			{ answer: { keepFromSessions: null }, why: "cannot say" },
		])("falls back to the local start when the project $why", async ({ answer }) => {
			vi.spyOn(aoBridge.cloud, "browserSigninsStatus").mockResolvedValue(answer);
			renderCloud();

			expect(await screen.findByText("Local start")).toBeTruthy();
			expect(screen.queryByTestId("browser-import-start")).toBeNull();
		});

		it("hides when sign-ins are sent another way, and offers again once they are cleared", async () => {
			vi.spyOn(aoBridge.cloud, "browserSigninsStatus").mockResolvedValue({ keepFromSessions: false, saved: false });
			renderCloud();
			expect(await screen.findByRole("heading", { name: "Bring your sign-ins to Cloud" })).toBeTruthy();

			act(() => noteCloudSignins({ orgId: "org-1", projectId: "ws-1" }, true));
			expect(screen.queryByTestId("browser-import-start")).toBeNull();
			expect(screen.getByText("Local start")).toBeTruthy();

			act(() => noteCloudSignins({ orgId: "org-1", projectId: "ws-1" }, false));
			expect(await screen.findByRole("heading", { name: "Bring your sign-ins to Cloud" })).toBeTruthy();
		});

		it("falls back to the local start for good on Skip", async () => {
			vi.spyOn(aoBridge.cloud, "browserSigninsStatus").mockResolvedValue({ keepFromSessions: false, saved: false });
			renderCloud();
			await userEvent.click(await screen.findByRole("button", { name: "Skip, start fresh" }));

			expect(screen.getByText("Local start")).toBeTruthy();
			expect(window.localStorage.getItem(CLOUD_SIGNINS_START_DISMISSED_KEY)).toBe("1");
		});
	});
});
