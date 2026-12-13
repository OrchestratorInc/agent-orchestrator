import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudCpServiceKey } from "../../lib/cloud-cp";
import { TooltipProvider } from "../ui/tooltip";
import { ApiKeysSection } from "./ApiKeysSection";
import { visibleGlobalSettings } from "./settingsCatalog";

const mocks = vi.hoisted(() => ({
	listServiceKeys: vi.fn(),
	createServiceKey: vi.fn(),
	revokeServiceKey: vi.fn(),
	setServiceKeyComputers: vi.fn(),
	orgId: "org-1",
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { listServiceKeys: mocks.listServiceKeys, createServiceKey: mocks.createServiceKey, revokeServiceKey: mocks.revokeServiceKey, setServiceKeyComputers: mocks.setServiceKeyComputers },
		ready: true,
		baseUrl: "https://cp.test",
		userId: "user-1",
	}),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: mocks.orgId } }) }));

const key = (over: Partial<CloudCpServiceKey> = {}): CloudCpServiceKey => ({
	id: "k1",
	name: "CI deploys",
	level: "operate",
	last4: "Ab12",
	createdBy: "u1",
	createdAt: "2026-12-01T00:00:00Z",
	expiresAt: null,
	lastUsedAt: null,
	revokedAt: null,
	...over,
});

function renderSection(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	const ui = () => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<ApiKeysSection />
			</TooltipProvider>
		</QueryClientProvider>
	);
	const { rerender, unmount } = render(ui());
	return { rerender: () => rerender(ui()), unmount };
}

describe("ApiKeysSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgId = "org-1";
	});

	it("lists live keys with their level, last 4 characters and expiry", async () => {
		mocks.listServiceKeys.mockResolvedValue({ keys: [key(), key({ id: "k2", name: "Old", revokedAt: "2026-12-02T00:00:00Z" })] });
		renderSection();
		const row = await screen.findByTestId("api-key");
		expect(row).toHaveTextContent("CI deploys");
		expect(row).toHaveTextContent("Operate · …Ab12 · Never used · Never expires");
		expect(screen.queryByText("Old")).not.toBeInTheDocument();
	});

	it("replaces a key’s selected computers from Settings", async () => {
		const user = userEvent.setup();
		const computers = [
			{ id: "h_air", name: "Air", fixedAddress: true },
			{ id: "h_office", name: "Office VM", fixedAddress: true },
			{ id: "h_quick", name: "Quick Mac", fixedAddress: false },
		];
		mocks.listServiceKeys
			.mockResolvedValueOnce({ keys: [key({ computerIds: ["h_air"] })], computers })
			.mockResolvedValue({ keys: [key({ computerIds: ["h_office"] })], computers });
		mocks.setServiceKeyComputers.mockRejectedValueOnce(new Error("Service unavailable")).mockResolvedValue(undefined);
		renderSection();

		expect(await screen.findByTestId("api-key")).toHaveTextContent("Computers: Air");
		await user.click(screen.getByRole("button", { name: "Edit computers for CI deploys" }));
		expect(screen.getByRole("checkbox", { name: "Air" })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Quick Mac" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
		await user.click(screen.getByRole("checkbox", { name: "Air" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await user.click(screen.getByRole("checkbox", { name: "Office VM" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenCalledWith("org-1", "k1", { computerIds: ["h_office"] });
		await waitFor(() => expect(screen.getByTestId("api-key")).toHaveTextContent("Computers: Office VM"));
	});

	it("keeps the selection within the API limit even if more fixed addresses are listed", async () => {
		const user = userEvent.setup();
		const computers = Array.from({ length: 11 }, (_, i) => ({ id: `h_${i + 1}`, name: `Computer ${i + 1}`, fixedAddress: true }));
		mocks.listServiceKeys.mockResolvedValue({
			keys: [key({ computerIds: [...computers.slice(0, 10).map((computer) => computer.id), "h_removed"] })],
			computers,
		});
		mocks.setServiceKeyComputers.mockResolvedValue(undefined);
		renderSection();

		await user.click(await screen.findByRole("button", { name: "Edit computers for CI deploys" }));
		const extra = screen.getByRole("checkbox", { name: "Computer 11" });
		expect(extra).toBeDisabled();
		expect(extra).toHaveAccessibleDescription("You can select up to 10 computers.");
		await user.click(screen.getByRole("checkbox", { name: "Computer 1" }));
		expect(extra).toBeEnabled();
		await user.click(extra);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenCalledWith("org-1", "k1", { computerIds: computers.slice(1).map((computer) => computer.id) });
	});

	it("keeps a saved removal when Edit reopens before the list refresh", async () => {
		const user = userEvent.setup();
		const computers = [
			{ id: "h_air", name: "Air", fixedAddress: true },
			{ id: "h_office", name: "Office VM", fixedAddress: true },
		];
		type KeysResponse = { keys: CloudCpServiceKey[]; computers: typeof computers };
		let finishRefresh: (response: KeysResponse) => void = () => {};
		const refresh = new Promise<KeysResponse>((resolve) => { finishRefresh = resolve; });
		mocks.listServiceKeys
			.mockResolvedValue({ keys: [key({ computerIds: ["h_office"] })], computers })
			.mockResolvedValueOnce({ keys: [key({ computerIds: ["h_air"] })], computers })
			.mockReturnValueOnce(refresh);
		mocks.setServiceKeyComputers.mockResolvedValue(undefined);
		renderSection();

		const edit = await screen.findByRole("button", { name: "Edit computers for CI deploys" });
		await user.click(edit);
		await user.click(screen.getByRole("checkbox", { name: "Air" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(mocks.setServiceKeyComputers).toHaveBeenLastCalledWith("org-1", "k1", { computerIds: [] });
		expect(mocks.listServiceKeys).toHaveBeenCalledTimes(2);

		await user.click(edit);
		expect(screen.getByRole("checkbox", { name: "Air" })).not.toBeChecked();
		finishRefresh({ keys: [key({ computerIds: [] })], computers });
		await user.click(screen.getByRole("checkbox", { name: "Office VM" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenLastCalledWith("org-1", "k1", { computerIds: ["h_office"] });
	});

	it("distinguishes same-name computers in the picker and saved row", async () => {
		const user = userEvent.setup();
		const computers = [
			{ id: "h_left", name: "Mac mini", fixedAddress: true },
			{ id: "h_right", name: "Mac mini", fixedAddress: true },
		];
		mocks.listServiceKeys
			.mockResolvedValue({ keys: [key({ computerIds: ["h_right"] })], computers })
			.mockResolvedValueOnce({ keys: [key({ computerIds: ["h_left"] })], computers });
		mocks.setServiceKeyComputers.mockResolvedValue(undefined);
		renderSection();

		const row = await screen.findByTestId("api-key");
		expect(row).toHaveTextContent("Computers: Mac mini (h_left)");
		await user.click(screen.getByRole("button", { name: "Edit computers for CI deploys" }));
		const left = screen.getByRole("checkbox", { name: "Mac mini (h_left)" });
		const right = screen.getByRole("checkbox", { name: "Mac mini (h_right)" });
		expect(left).toBeChecked();
		expect(right).not.toBeChecked();
		await user.click(left);
		await user.click(right);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenLastCalledWith("org-1", "k1", { computerIds: ["h_right"] });
		await waitFor(() => expect(row).toHaveTextContent("Computers: Mac mini (h_right)"));
	});

	it("distinguishes a computer named like another computer's formatted label", async () => {
		const user = userEvent.setup();
		const computers = [
			{ id: "h_left", name: "Mac mini", fixedAddress: true },
			{ id: "h_right", name: "Mac mini", fixedAddress: true },
			{ id: "h_third", name: "Mac mini (h_left)", fixedAddress: true },
		];
		mocks.listServiceKeys
			.mockResolvedValue({ keys: [key({ computerIds: ["h_left"] })], computers })
			.mockResolvedValueOnce({ keys: [key({ computerIds: ["h_third"] })], computers });
		mocks.setServiceKeyComputers.mockResolvedValue(undefined);
		renderSection();

		const row = await screen.findByTestId("api-key");
		expect(row).toHaveTextContent("Computers: Mac mini (h_left) (h_third)");
		await user.click(screen.getByRole("button", { name: "Edit computers for CI deploys" }));
		const left = screen.getByRole("checkbox", { name: "Mac mini (h_left)" });
		const third = screen.getByRole("checkbox", { name: "Mac mini (h_left) (h_third)" });
		expect(third).toBeChecked();
		await user.click(third);
		await user.click(left);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenLastCalledWith("org-1", "k1", { computerIds: ["h_left"] });
		await waitFor(() => expect(row).toHaveTextContent("Computers: Mac mini (h_left) · Edit"));
	});

	it("keeps a newer grant when Save finishes after its editor unmounts", async () => {
		const user = userEvent.setup();
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const computers = [
			{ id: "h_air", name: "Air", fixedAddress: true },
			{ id: "h_office", name: "Office VM", fixedAddress: true },
		];
		const initial = { keys: [key({ computerIds: [] })], computers };
		let finishOldSave = () => {};
		const oldSave = new Promise<void>((resolve) => { finishOldSave = resolve; });
		mocks.listServiceKeys.mockReturnValue(new Promise(() => {})).mockResolvedValueOnce(initial).mockResolvedValueOnce(initial);
		mocks.setServiceKeyComputers.mockResolvedValue(undefined).mockReturnValueOnce(oldSave);
		const first = renderSection(queryClient);

		await user.click(await screen.findByRole("button", { name: "Edit computers for CI deploys" }));
		await user.click(screen.getByRole("checkbox", { name: "Air" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(mocks.setServiceKeyComputers).toHaveBeenLastCalledWith("org-1", "k1", { computerIds: ["h_air"] });
		first.unmount();

		renderSection(queryClient);
		await waitFor(() => expect(mocks.listServiceKeys).toHaveBeenCalledTimes(2));
		await user.click(await screen.findByRole("button", { name: "Edit computers for CI deploys" }));
		await user.click(screen.getByRole("checkbox", { name: "Office VM" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.getByTestId("api-key")).toHaveTextContent("Computers: Office VM"));
		await act(async () => finishOldSave());
		await waitFor(() => expect(mocks.listServiceKeys).toHaveBeenCalledTimes(4));
		expect(screen.getByTestId("api-key")).toHaveTextContent("Computers: Office VM");

		await user.click(screen.getByRole("button", { name: "Edit computers for CI deploys" }));
		expect(screen.getByRole("checkbox", { name: "Air" })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: "Office VM" })).toBeChecked();
	});

	it("makes an operate key for 30 days by default and shows its secret once", async () => {
		const user = userEvent.setup();
		mocks.listServiceKeys.mockResolvedValue({ keys: [] });
		mocks.createServiceKey.mockResolvedValue({ key: key(), secret: "aok_secret" });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "New key" }));
		await user.type(screen.getByLabelText("Name"), "CI deploys");
		await user.click(screen.getByRole("button", { name: "Create key" }));
		expect(mocks.createServiceKey).toHaveBeenCalledWith("org-1", { name: "CI deploys", level: "operate", expiresInDays: 30 });
		expect(await screen.findByDisplayValue("aok_secret")).toBeInTheDocument();
	});

	it("makes a key that never expires", async () => {
		const user = userEvent.setup();
		mocks.listServiceKeys.mockResolvedValue({ keys: [] });
		mocks.createServiceKey.mockResolvedValue({ key: key(), secret: "aok_secret" });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "New key" }));
		await user.type(screen.getByLabelText("Name"), "Bot");
		await user.click(screen.getByRole("button", { name: "Expires after" }));
		await user.click(await screen.findByRole("menuitem", { name: "Never" }));
		await user.click(screen.getByRole("button", { name: "Create key" }));
		expect(mocks.createServiceKey).toHaveBeenCalledWith("org-1", { name: "Bot", level: "operate", expiresInDays: null });
	});

	it("closes the new key dialog when the organization changes", async () => {
		const user = userEvent.setup();
		mocks.listServiceKeys.mockResolvedValue({ keys: [] });
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "New key" }));
		await user.type(screen.getByLabelText("Name"), "CI deploys");
		mocks.orgId = "org-2";
		rerender();
		await waitFor(() => expect(screen.queryByLabelText("Name")).not.toBeInTheDocument());
		expect(mocks.createServiceKey).not.toHaveBeenCalled();
	});

	it("revokes a key after confirming", async () => {
		const user = userEvent.setup();
		mocks.listServiceKeys.mockResolvedValue({ keys: [key()] });
		mocks.revokeServiceKey.mockResolvedValue(undefined);
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Revoke CI deploys" }));
		await user.click(await screen.findByRole("button", { name: "Revoke" }));
		await waitFor(() => expect(mocks.revokeServiceKey).toHaveBeenCalledWith("org-1", "k1"));
	});

	it("closes the revoke confirmation when the organization changes", async () => {
		const user = userEvent.setup();
		mocks.listServiceKeys.mockResolvedValue({ keys: [key()] });
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Revoke CI deploys" }));
		expect(await screen.findByRole("button", { name: "Revoke" })).toBeInTheDocument();
		mocks.orgId = "org-2";
		rerender();
		await waitFor(() => expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument());
		expect(mocks.revokeServiceKey).not.toHaveBeenCalled();
	});
});

describe("Settings > API keys", () => {
	it("shows only in Developer mode, with Cloud on and the control plane offering keys", () => {
		const shows = (developerMode: boolean, apiKeys: boolean) =>
			visibleGlobalSettings({ cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false, developerMode, apiKeys }).some((item) => item.id === "apiKeys");
		expect(shows(true, true)).toBe(true);
		expect(shows(false, true)).toBe(false);
		expect(shows(true, false)).toBe(false);
	});
});
