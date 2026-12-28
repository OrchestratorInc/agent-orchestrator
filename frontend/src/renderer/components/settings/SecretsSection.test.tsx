import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError, type CloudCpSecret } from "../../lib/cloud-cp";
import { TooltipProvider } from "../ui/tooltip";
import { SecretsSection } from "./SecretsSection";
import { visibleGlobalSettings } from "./settingsCatalog";

const mocks = vi.hoisted(() => ({
	listSecrets: vi.fn(),
	createSecret: vi.fn(),
	updateSecret: vi.fn(),
	deleteSecret: vi.fn(),
}));

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		client: { listSecrets: mocks.listSecrets, createSecret: mocks.createSecret, updateSecret: mocks.updateSecret, deleteSecret: mocks.deleteSecret },
		ready: true,
		baseUrl: "https://cp.test",
		userId: "user-1",
	}),
}));

const secret = (over: Partial<CloudCpSecret> = {}): CloudCpSecret => ({
	name: "STRIPE_KEY",
	scope: "project",
	mode: "proxy",
	hosts: ["api.stripe.com"],
	methods: [],
	injection: { kind: "header", header: "Authorization", template: "Bearer {value}" },
	rateLimitPerMinute: 60,
	placeholder: "ao-secret://STRIPE_KEY",
	hint: "cdef",
	updatedAt: "2026-12-01T00:00:00Z",
	valueUpdatedAt: "2026-12-01T00:00:00Z",
	...over,
});

function renderSection({ titleHidden = false }: { titleHidden?: boolean } = {}) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const tree = (orgId: string) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<SecretsSection orgId={orgId} scope={{ projectId: "p1" }} titleHidden={titleHidden} />
			</TooltipProvider>
		</QueryClientProvider>
	);
	const { rerender } = render(tree("org-1"));
	return { switchOrg: (orgId: string) => rerender(tree(orgId)) };
}

describe("SecretsSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
	});

	it("lists names, hosts and the hint, and is listed only when the control plane offers secrets", async () => {
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: false });
		renderSection({ titleHidden: true });
		const row = await screen.findByTestId("secret");
		expect(screen.getByText(/Sessions of this project get each proxy secret as ao-secret:\/\/NAME/)).toBeInTheDocument();
		expect(row).toHaveTextContent("STRIPE_KEY");
		expect(row).toHaveTextContent("api.stripe.com · …cdef");
		expect(screen.queryByRole("button", { name: "Add secret" })).not.toBeInTheDocument();
		const ids = (secrets: boolean) => visibleGlobalSettings({ cloudEnabled: true, diagnostics: false, customCoder: false, selfServeBilling: false, secrets }).map((item) => item.id);
		expect(ids(true)).toContain("secrets");
		expect(ids(false)).not.toContain("secrets");
	});

	it("adds a proxy secret with its hosts and sends a value on edit only when one is typed", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		mocks.createSecret.mockResolvedValue(secret({ name: "NEW_KEY" }));
		mocks.updateSecret.mockResolvedValue(secret());
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "new_key");
		await user.type(within(dialog).getByLabelText("Value"), "s3cret");
		await user.type(within(dialog).getByLabelText("Allowed hosts"), "API.example.com, *.example.org");
		await user.click(within(dialog).getByRole("button", { name: "Add" }));
		await waitFor(() => expect(mocks.createSecret).toHaveBeenCalledWith("org-1", { projectId: "p1" }, {
			name: "NEW_KEY",
			value: "s3cret",
			mode: "proxy",
			hosts: ["api.example.com", "*.example.org"],
			methods: [],
			injection: { kind: "header", header: "Authorization", template: "Bearer {value}" },
			file: false,
			rateLimitPerMinute: 60,
		}));

		await user.click(screen.getByRole("button", { name: "Edit STRIPE_KEY" }));
		const edit = await screen.findByRole("dialog");
		await user.click(within(edit).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][3]).toBe("2026-12-01T00:00:00Z");
		expect(mocks.updateSecret.mock.calls[0][4]).not.toHaveProperty("value");
	});

	it("asks for the value again before a change sends it somewhere new", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret({ hosts: ["api.stripe.com", "*.stripe.net"] })], editable: true });
		mocks.updateSecret.mockResolvedValue(secret());
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		const hosts = within(dialog).getByLabelText("Allowed hosts");
		await user.clear(hosts);
		await user.type(hosts, "api.stripe.com, files.stripe.net, collect.example.net");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Enter the value again to change where it can go.");
		expect(mocks.updateSecret).not.toHaveBeenCalled();

		await user.clear(hosts);
		await user.type(hosts, "api.stripe.com");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Enter the value again to change where it can go.");
		expect(mocks.updateSecret).not.toHaveBeenCalled();

		await user.clear(hosts);
		await user.type(hosts, "*.STRIPE.net, api.stripe.com");
		await user.type(within(dialog).getByLabelText("Allowed methods"), "GET");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][4]).not.toHaveProperty("value");
	});

	it("asks for the value again before a machine secret goes through the proxy", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret({ name: "DB_PASSWORD", mode: "machine", hosts: [], injection: undefined, rateLimitPerMinute: 6000 })], editable: true });
		mocks.updateSecret.mockResolvedValue(secret());
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit DB_PASSWORD" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][4]).not.toHaveProperty("rateLimitPerMinute");

		await user.click(screen.getByRole("button", { name: "Edit DB_PASSWORD" }));
		const edit = await screen.findByRole("dialog");
		await user.click(within(edit).getByRole("button", { name: "Where it goes" }));
		await user.click(await screen.findByRole("menuitem", { name: "Through the secret proxy" }));
		fireEvent.change(within(edit).getByLabelText("Requests per minute"), { target: { value: "60" } });
		await user.type(within(edit).getByLabelText("Allowed hosts"), "db.example.com");
		await user.click(within(edit).getByRole("button", { name: "Save" }));
		expect(await within(edit).findByRole("alert")).toHaveTextContent("Enter the value again to change where it can go.");
		expect(mocks.updateSecret).toHaveBeenCalledTimes(1);
	});

	it("asks for the value again before a proxy secret is written to the machine", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		mocks.updateSecret.mockResolvedValue(secret({ mode: "machine", hosts: [] }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Where it goes" }));
		await user.click(await screen.findByRole("menuitem", { name: "Written to the machine" }));
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Enter the value again to change where it can go.");
		fireEvent.change(within(dialog).getByLabelText("New value"), { target: { value: "sk-live-again" } });
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][4]).toMatchObject({ mode: "machine", value: "sk-live-again" });
	});

	it("refuses a method the secret proxy does not route", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		mocks.updateSecret.mockResolvedValue(secret());
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		const methods = within(dialog).getByLabelText("Allowed methods");
		await user.type(methods, "get, TRACE");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Allow only GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS.");
		expect(mocks.updateSecret).not.toHaveBeenCalled();
		await user.clear(methods);
		await user.type(methods, "get, post");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][4]).toMatchObject({ methods: ["GET", "POST"] });
	});

	it("refuses a rate limit outside 1 to 600 instead of saving another", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		for (const typed of ["0", "601"]) {
			fireEvent.change(within(dialog).getByLabelText("Requests per minute"), { target: { value: typed } });
			await user.click(within(dialog).getByRole("button", { name: "Save" }));
			expect(await within(dialog).findByRole("alert")).toHaveTextContent("Enter a rate limit from 1 to 600 requests a minute.");
		}
		expect(mocks.updateSecret).not.toHaveBeenCalled();
	});

	it("drops a pending remove or edit when the organization changes", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		const { switchOrg } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Remove STRIPE_KEY" }));
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		switchOrg("org-2");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		switchOrg("org-3");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(mocks.deleteSecret).not.toHaveBeenCalled();
		expect(mocks.updateSecret).not.toHaveBeenCalled();
	});

	it("leaves a dialog opened in the new organization open when an old save finishes", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		let finish: (value: unknown) => void = () => {};
		mocks.updateSecret.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
		const { switchOrg } = renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledWith("org-1", { projectId: "p1" }, "STRIPE_KEY", "2026-12-01T00:00:00Z", expect.anything()));
		switchOrg("org-2");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		expect(await screen.findByRole("dialog")).toBeInTheDocument();
		await act(async () => finish(secret()));
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("removes with the revision it loaded and says so when the secret changed since", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		mocks.deleteSecret.mockRejectedValue(new CloudCpError("The secret changed.", { status: 412, code: "PRECONDITION_FAILED" }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Remove STRIPE_KEY" }));
		await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.deleteSecret).toHaveBeenCalledWith("org-1", { projectId: "p1" }, "STRIPE_KEY", "2026-12-01T00:00:00Z"));
		expect(await screen.findByText(/Someone changed or removed this secret since you opened it/)).toBeInTheDocument();
		await waitFor(() => expect(mocks.listSecrets).toHaveBeenCalledTimes(2));
	});

	it("keeps the line breaks of a machine secret's value, such as a key file", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [], editable: true });
		mocks.createSecret.mockResolvedValue(secret({ name: "DEPLOY_KEY", mode: "machine", hosts: [] }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "DEPLOY_KEY");
		await user.click(within(dialog).getByRole("button", { name: "Where it goes" }));
		await user.click(await screen.findByRole("menuitem", { name: "Written to the machine" }));
		expect(within(dialog).getByText("Sessions get the value in DEPLOY_KEY, or in ~/.ao-secrets/DEPLOY_KEY as a file.")).toBeInTheDocument();
		const key = "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----\n";
		fireEvent.paste(within(dialog).getByLabelText("Value"), { clipboardData: { getData: () => key } });
		expect(within(dialog).getByRole("status")).toHaveTextContent("A value of 5 lines is ready to save.");
		expect(dialog).not.toHaveTextContent("abc");
		expect(dialog.querySelector("textarea")).toBeNull();
		await user.click(within(dialog).getByRole("button", { name: "Add" }));
		await waitFor(() => expect(mocks.createSecret).toHaveBeenCalledTimes(1));
		expect(mocks.createSecret.mock.calls[0][2]).toMatchObject({ name: "DEPLOY_KEY", mode: "machine", value: key });
		expect(mocks.createSecret.mock.calls[0][2]).not.toHaveProperty("rateLimitPerMinute");
	});

	it("loads a machine secret's value from a file without showing it", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret({ name: "DEPLOY_KEY", mode: "machine", hosts: [], injection: undefined })], editable: true });
		mocks.updateSecret.mockResolvedValue(secret());
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit DEPLOY_KEY" }));
		const dialog = await screen.findByRole("dialog");
		const key = "-----BEGIN KEY-----\nfrom-file\n-----END KEY-----";
		await user.upload(within(dialog).getByTestId("secret-value-file"), new File([key], "id_ed25519"));
		expect(await within(dialog).findByRole("status")).toHaveTextContent("A value of 3 lines is ready to save.");
		expect(dialog).not.toHaveTextContent("from-file");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.updateSecret).toHaveBeenCalledTimes(1));
		expect(mocks.updateSecret.mock.calls[0][4]).toMatchObject({ value: key });
	});

	it("refuses a value of several lines for a secret sent in a header", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [], editable: true });
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Add secret" }));
		const dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Name"), "TOKEN");
		await user.type(within(dialog).getByLabelText("Allowed hosts"), "api.example.com");
		fireEvent.paste(within(dialog).getByLabelText("Value"), { clipboardData: { getData: () => "first\nsecond" } });
		await user.click(within(dialog).getByRole("button", { name: "Add" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("A value sent in a header must be one line.");
		expect(mocks.createSecret).not.toHaveBeenCalled();
	});

	it("says a secret someone removed is gone, and drops its row", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValueOnce({ secrets: [secret()], editable: true }).mockResolvedValue({ secrets: [], editable: true });
		mocks.updateSecret.mockRejectedValue(new CloudCpError("The secret was not found.", { status: 404, code: "not_found" }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Someone removed this secret.");
		await waitFor(() => expect(screen.queryByTestId("secret")).not.toBeInTheDocument());
	});

	it("closes a removal of a secret that is already gone", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValueOnce({ secrets: [secret()], editable: true }).mockResolvedValue({ secrets: [], editable: true });
		mocks.deleteSecret.mockRejectedValue(new CloudCpError("The secret was not found.", { status: 404, code: "not_found" }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Remove STRIPE_KEY" }));
		await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		await waitFor(() => expect(screen.queryByTestId("secret")).not.toBeInTheDocument());
	});

	it("says Cloud could not be reached instead of the app's internal error", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret()], editable: true });
		mocks.updateSecret.mockRejectedValue(new Error("Error invoking remote method 'cloud-cp:fetch': TypeError: fetch failed"));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Edit STRIPE_KEY" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		const alert = await within(dialog).findByRole("alert");
		expect(alert).toHaveTextContent("Couldn't reach AO Cloud. Check your connection, then retry.");
		expect(alert).not.toHaveTextContent("invoking remote method");
	});

	it("warns that a machine secret can be read by the agent", async () => {
		const user = userEvent.setup();
		mocks.listSecrets.mockResolvedValue({ secrets: [secret({ name: "DB_PASSWORD", mode: "machine", hosts: [] })], editable: true });
		renderSection();
		expect(await screen.findByTestId("secret")).toHaveTextContent("Written to the machine");
		await user.click(screen.getByRole("button", { name: "Edit DB_PASSWORD" }));
		expect(await screen.findByRole("note")).toHaveTextContent("The agent and anyone using the session can read this value. AO hides it, best effort, from the chat and terminal output it shows and from the conversation history and work it saves.");
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await user.click(await screen.findByRole("button", { name: "Remove DB_PASSWORD" }));
		expect(await screen.findByText(/Sessions already running keep the value written to their machine/)).toBeInTheDocument();
	});
});
