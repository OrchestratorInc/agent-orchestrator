import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AoBridge } from "../../preload";
import type { BrowserImportResult, BrowserImportSource } from "../../shared/browser-profile-import";
import { BROWSER_IMPORT_START_DISMISSED_KEY, BrowserImportStart, forgetBrowserImportSiteData, resetBrowserImportStartCache } from "./BrowserImportStart";

let importResult: BrowserImportResult | undefined;

vi.mock("./settings/BrowserImportDialog", () => ({
	BrowserImportDialog: ({ open, initialSourceId, onImported }: { open: boolean; initialSourceId?: string; onImported: (result?: BrowserImportResult) => void }) =>
		open ? <button onClick={() => onImported(importResult)} type="button">{`finish import from ${initialSourceId}`}</button> : null,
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

	it("offers the import again once a signed-in profile's site data is cleared", async () => {
		hasSiteData.mockResolvedValue(true);
		const { unmount } = render(<BrowserImportStart blank fallback={<p>Enter a URL</p>} onUseProfile={vi.fn()} profileId={PROFILE} />);
		expect(await screen.findByText("Enter a URL")).toBeTruthy();
		unmount();

		hasSiteData.mockResolvedValue(false);
		forgetBrowserImportSiteData(PROFILE);
		renderStart();
		expect(await screen.findByRole("button", { name: /Firefox/ })).toBeTruthy();
		expect(hasSiteData).toHaveBeenCalledTimes(2);
	});

	it("does not let a check that started before the clear restore the profile to the cache", async () => {
		let answer: (value: boolean) => void = () => undefined;
		hasSiteData.mockReturnValueOnce(new Promise<boolean>((resolve) => { answer = resolve; }));
		const { unmount } = render(<BrowserImportStart blank fallback={<p>Enter a URL</p>} onUseProfile={vi.fn()} profileId={PROFILE} />);
		await waitFor(() => expect(hasSiteData).toHaveBeenCalledTimes(1));
		forgetBrowserImportSiteData(PROFILE);
		answer(true);
		expect(await screen.findByText("Enter a URL")).toBeTruthy();
		unmount();

		hasSiteData.mockResolvedValue(false);
		renderStart();
		expect(await screen.findByRole("button", { name: /Firefox/ })).toBeTruthy();
		expect(hasSiteData).toHaveBeenCalledTimes(2);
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
});
