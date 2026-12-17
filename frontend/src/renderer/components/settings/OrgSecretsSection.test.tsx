import { render, screen, waitFor } from "@testing-library/react";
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
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { listOrgSecrets: mocks.listOrgSecrets, setOrgSecret: mocks.setOrgSecret, deleteOrgSecret: mocks.deleteOrgSecret },
		ready: true,
		baseUrl: "https://cp.test",
		userId: "user-1",
	}),
}));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<TooltipProvider>
				<OrgSecretsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("OrgSecretsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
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

	it("takes shell names that are not the app's own", () => {
		expect(validSecretName("API_TOKEN")).toBe(true);
		expect(validSecretName("_x1")).toBe(true);
		expect(validSecretName("1BAD")).toBe(false);
		expect(validSecretName("ao_session")).toBe(false);
		expect(validSecretName("HAS-DASH")).toBe(false);
	});
});
