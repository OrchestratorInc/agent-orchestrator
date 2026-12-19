import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { TooltipProvider } from "../ui/tooltip";
import { OrgSecretsSection, validSecretName } from "./OrgSecretsSection";
import { visibleGlobalSettings } from "./settingsCatalog";

const mocks = vi.hoisted(() => ({
	listOrgSecrets: vi.fn(),
	setOrgSecret: vi.fn(),
	deleteOrgSecret: vi.fn(),
	orgId: "org-1",
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { listOrgSecrets: mocks.listOrgSecrets, setOrgSecret: mocks.setOrgSecret, deleteOrgSecret: mocks.deleteOrgSecret },
		ready: true,
		baseUrl: "https://cp.test",
		userId: "user-1",
	}),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: mocks.orgId } }) }));

function renderSection() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const ui = () => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<OrgSecretsSection />
			</TooltipProvider>
		</QueryClientProvider>
	);
	const { rerender } = render(ui());
	return { rerender: () => rerender(ui()) };
}

describe("OrgSecretsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.orgId = "org-1";
	});

	it("is listed only for an org admin on a control plane that keeps org secrets", () => {
		const listed = (orgSecrets: boolean) => visibleGlobalSettings({ cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false, orgSecrets })
			.some((item) => item.id === "orgSecrets");
		expect(listed(true)).toBe(true);
		expect(listed(false)).toBe(false);
		expect(visibleGlobalSettings({ cloudEnabled: false, diagnostics: false, customCoder: false, selfServeBilling: false, orgSecrets: true })
			.some((item) => item.id === "orgSecrets")).toBe(false);
	});

	it("shows names only to a member who cannot edit them", async () => {
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: false });
		renderSection();
		expect(await screen.findByText("API_TOKEN")).toBeTruthy();
		expect(screen.getByText(/Only owners and admins can change them/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add secret" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Replace API_TOKEN" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Remove API_TOKEN" })).toBeNull();
	});

	it("adds a secret as an admin, and never shows its value again", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValueOnce({ secrets: [], editable: true });
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		mocks.setOrgSecret.mockResolvedValue({ name: "API_TOKEN" });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		const save = screen.getByRole("button", { name: "Save" });
		await user.type(screen.getByLabelText("Name"), "AO_TOKEN");
		await user.type(screen.getByLabelText("Value"), "s3cret");
		// An AO_ name is the app's own.
		expect(save.hasAttribute("disabled")).toBe(true);
		await user.clear(screen.getByLabelText("Name"));
		await user.type(screen.getByLabelText("Name"), "API_TOKEN");
		await user.click(save);
		await waitFor(() => expect(mocks.setOrgSecret).toHaveBeenCalledWith("org-1", "API_TOKEN", "s3cret"));
		expect(await screen.findByText("API_TOKEN")).toBeTruthy();
		await waitFor(() => expect(screen.queryByLabelText("Value")).toBeNull());
		expect(screen.queryByText("s3cret")).toBeNull();
	});

	it("replaces and removes a secret as an admin", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN", updatedAt: "2026-12-01T00:00:00Z" }], editable: true });
		mocks.setOrgSecret.mockResolvedValue({ name: "API_TOKEN" });
		mocks.deleteOrgSecret.mockResolvedValue(undefined);
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		// Replacing keeps the name: only a new value is asked for.
		expect(screen.queryByLabelText("Name")).toBeNull();
		await user.type(screen.getByLabelText("Value"), "rotated");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.setOrgSecret).toHaveBeenCalledWith("org-1", "API_TOKEN", "rotated"));
		await waitFor(() => expect(screen.queryByLabelText("Value")).toBeNull());
		await user.click(screen.getByRole("button", { name: "Remove API_TOKEN" }));
		await user.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.deleteOrgSecret).toHaveBeenCalledWith("org-1", "API_TOKEN"));
	});

	it("shows the control plane's refusal, such as a member who is not an admin", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [], editable: true });
		mocks.setOrgSecret.mockRejectedValue(new Error("Only owners and admins can change organization secrets."));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		await user.type(screen.getByLabelText("Name"), "API_TOKEN");
		await user.type(screen.getByLabelText("Value"), "x");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Only owners and admins can change organization secrets.")).toBeTruthy();
	});

	it("closes an open dialog when the org changes, so it never saves to another org", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		await user.type(screen.getByLabelText("Value"), "rotated");
		mocks.orgId = "org-2";
		rerender();
		await waitFor(() => expect(screen.queryByLabelText("Value")).toBeNull());
		expect(mocks.setOrgSecret).not.toHaveBeenCalled();
	});

	it("keeps a save's outcome to the org it started in", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		let fail!: (error: Error) => void;
		mocks.setOrgSecret.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		await user.type(screen.getByLabelText("Value"), "rotated");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.setOrgSecret).toHaveBeenCalledWith("org-1", "API_TOKEN", "rotated"));
		mocks.orgId = "org-2";
		rerender();
		fail(new Error("org-1 refused"));
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		expect(screen.getByLabelText("Value")).toBeTruthy();
		expect(screen.queryByText("org-1 refused")).toBeNull();
	});

	it("closes a completed save's dialog even when it finished in another org", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		let done!: (value: unknown) => void;
		mocks.setOrgSecret.mockReturnValue(new Promise((resolve) => { done = resolve; }));
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		await user.type(screen.getByLabelText("Value"), "rotated");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.setOrgSecret).toHaveBeenCalled());
		mocks.orgId = "org-2";
		rerender();
		await act(async () => { done({ name: "API_TOKEN" }); });
		mocks.orgId = "org-1";
		rerender();
		expect(await screen.findByRole("button", { name: "Replace API_TOKEN" })).toBeTruthy();
		expect(screen.queryByLabelText("Value")).toBeNull();
	});

	it("drops an open dialog and its typed value on an org switch, also after switching back", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		const { rerender } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Replace API_TOKEN" }));
		await user.type(screen.getByLabelText("Value"), "typed-in-org-1");
		mocks.orgId = "org-2";
		rerender();
		mocks.orgId = "org-1";
		rerender();
		await screen.findByRole("button", { name: "Replace API_TOKEN" });
		expect(screen.queryByLabelText("Value")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Replace API_TOKEN" }));
		expect(screen.getByLabelText("Value")).toHaveValue("");
	});

	it("refuses to add a name that exists, in any case", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "API_TOKEN" }], editable: true });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		await user.type(screen.getByLabelText("Name"), "api_token");
		await user.type(screen.getByLabelText("Value"), "x");
		expect(screen.getByText(/A secret named api_token already exists/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	});

	it("keeps a multi-line value whole and refuses a NUL, masking it", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [], editable: true });
		mocks.setOrgSecret.mockResolvedValue({ name: "PEM_KEY" });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		await user.type(screen.getByLabelText("Name"), "PEM_KEY");
		const value = screen.getByLabelText("Value");
		expect(value.parentElement).toHaveAttribute("data-masked", "true");
		await user.click(value);
		await user.paste("x\0y");
		expect(screen.getByText("A value can't contain a null character.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		await user.clear(value);
		await user.paste("-----BEGIN KEY-----\nabc\n-----END KEY-----");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.setOrgSecret).toHaveBeenCalledWith("org-1", "PEM_KEY", "-----BEGIN KEY-----\nabc\n-----END KEY-----"));
	});

	it("takes shell names that are not the app's own", () => {
		expect(validSecretName("API_TOKEN")).toBe(true);
		expect(validSecretName("_x1")).toBe(true);
		expect(validSecretName("1BAD")).toBe(false);
		expect(validSecretName("ao_session")).toBe(false);
		expect(validSecretName("HAS-DASH")).toBe(false);
	});
});
