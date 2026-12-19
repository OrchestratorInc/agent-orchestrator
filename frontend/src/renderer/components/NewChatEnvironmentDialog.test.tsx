import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import { NewChatEnvironmentDialog } from "./NewChatEnvironmentDialog";

const mocks = vi.hoisted(() => ({ listOrgSecrets: vi.fn(), openGlobalSettings: vi.fn(), features: ["org-secrets"] as string[] }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { listOrgSecrets: mocks.listOrgSecrets }, ready: true, baseUrl: "https://cp.test", userId: "u1" }) }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: mocks.features }) }));
vi.mock("../stores/ui-store", () => ({ useUiStore: (select: (state: unknown) => unknown) => select({ openGlobalSettings: mocks.openGlobalSettings }) }));

function renderDialog(props: Partial<Parameters<typeof NewChatEnvironmentDialog>[0]> = {}) {
	const onChange = vi.fn();
	const onOpenChange = vi.fn();
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<NewChatEnvironmentDialog open onOpenChange={onOpenChange} rows={[]} onChange={onChange} {...props} />
	</QueryClientProvider>);
	return { onChange, onOpenChange };
}

describe("NewChatEnvironmentDialog", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.features = ["org-secrets"];
	});

	it("lists the org's secrets by name, with Edit to Settings for an admin", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "DATABASE_URL" }, { name: "SENTRY_AUTH_TOKEN" }], editable: true });
		const { onOpenChange } = renderDialog();
		const list = await screen.findByRole("list", { name: "Organization secrets" });
		expect(list.textContent).toContain("DATABASE_URL");
		expect(list.textContent).toContain("SENTRY_AUTH_TOKEN");
		await user.click(screen.getByRole("button", { name: "Edit" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(mocks.openGlobalSettings).toHaveBeenCalledWith("orgSecrets");
	});

	it("offers no Edit to a member who cannot change them", async () => {
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [{ name: "DATABASE_URL" }], editable: false });
		renderDialog();
		await screen.findByRole("list", { name: "Organization secrets" });
		expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
	});

	it("leaves out org secrets where the control plane keeps none", () => {
		mocks.features = [];
		renderDialog();
		expect(screen.queryByText("Organization secrets")).toBeNull();
		expect(mocks.listOrgSecrets).not.toHaveBeenCalled();
		expect(screen.getByText("Secrets only for this chat")).toBeTruthy();
	});

	it("masks a new row again once the draft was emptied", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [], editable: true });
		const onChange = vi.fn();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const ui = (rows: Array<{ name: string; value: string }>) => <QueryClientProvider client={client}><NewChatEnvironmentDialog open onOpenChange={vi.fn()} rows={rows} onChange={onChange} /></QueryClientProvider>;
		const { rerender } = render(ui([{ name: "A", value: "1" }]));
		await user.click(screen.getByRole("button", { name: "Show value" }));
		expect(screen.getByLabelText("Value 1").parentElement).not.toHaveAttribute("data-masked");
		rerender(ui([]));
		rerender(ui([{ name: "", value: "" }]));
		expect(screen.getByLabelText("Value 1").parentElement).toHaveAttribute("data-masked", "true");
	});

	it("adds, edits and removes this chat's own secrets, values masked", async () => {
		const user = userEvent.setup();
		mocks.listOrgSecrets.mockResolvedValue({ secrets: [], editable: true });
		const { onChange } = renderDialog({ rows: [{ name: "API_TOKEN", value: "abc" }], invalidRow: 1 });
		expect(screen.getByLabelText("Value 1").parentElement).toHaveAttribute("data-masked", "true");
		expect(screen.getByRole("alert").textContent).toContain("Secret 1");
		await user.click(screen.getByRole("button", { name: "Add secret" }));
		expect(onChange).toHaveBeenLastCalledWith([{ name: "API_TOKEN", value: "abc" }, { name: "", value: "" }]);
		await user.click(screen.getByRole("button", { name: "Remove API_TOKEN" }));
		expect(onChange).toHaveBeenLastCalledWith([]);
		await waitFor(() => expect(screen.getByText("No organization secrets.")).toBeTruthy());
	});
});
