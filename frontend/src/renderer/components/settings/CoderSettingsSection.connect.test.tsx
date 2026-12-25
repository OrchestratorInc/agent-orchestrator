import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { cloudMeQueryKey } from "../../lib/cloud-offering";
import { CoderSettingsSection } from "./CoderSettingsSection";

// A control plane that offers Coder once a server is connected, read through the
// real hooks: only its client and the sign-in are replaced.
const plane = vi.hoisted(() => ({ connected: false, meFails: false }));
const org = { id: "org-1", slug: "org-1", displayName: "Org", role: "owner" };
const client = vi.hoisted(() => ({
	me: vi.fn(),
	getOrgCoderConfig: vi.fn(),
	putOrgCoderConfig: vi.fn(),
	listCoderTemplates: vi.fn(),
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }) }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org }) }));

async function connect() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
	const user = userEvent.setup();
	render(
		<QueryClientProvider client={queryClient}>
			<CoderSettingsSection />
		</QueryClientProvider>,
	);
	await vi.waitFor(() => expect(queryClient.getQueryData([...cloudMeQueryKey, "https://cp.test", "user-1"])).toBeDefined());
	await user.type(screen.getByLabelText("Coder URL *"), "https://coder.test");
	await user.type(screen.getByLabelText("API token *"), "secret");
	await user.click(screen.getByRole("button", { name: "Save and fetch templates" }));
	return user;
}

describe("CoderSettingsSection connecting a Coder", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		plane.connected = false;
		plane.meFails = false;
		client.me.mockReset().mockImplementation(async () => {
			if (plane.meFails) throw new Error("offline");
			return {
				user: { id: "user-1", email: "", displayName: "" },
				organizations: [{
					...org,
					offering: {
						providers: plane.connected ? ["boat", "coder"] : ["boat"], defaultProvider: "boat",
						billingMode: "contract", kind: "b2b", features: [], customCoder: true,
					},
				}],
			};
		});
		client.getOrgCoderConfig.mockReset().mockImplementation(async () => ({
			coderConfig: plane.connected ? { baseUrl: "https://coder.test", owner: "alice" } : null, editable: true,
		}));
		client.putOrgCoderConfig.mockReset().mockImplementation(async () => { plane.connected = true; });
		client.listCoderTemplates.mockReset().mockImplementation(async () => ({
			templates: [{ id: "t-1", name: "dev", displayName: "Dev box", description: "", icon: "", parameters: [] }],
		}));
	});

	it("lists the new server's templates, never saying there are none while the offering is read", async () => {
		const readOffering = client.me.getMockImplementation()!;
		let answer = () => {};
		client.putOrgCoderConfig.mockImplementation(async () => {
			plane.connected = true;
			const held = new Promise<void>((resolve) => { answer = resolve; });
			client.me.mockImplementation(async () => {
				await held;
				return readOffering();
			});
		});
		await connect();
		await vi.waitFor(() => expect(client.me.mock.calls.length).toBeGreaterThan(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText(/No templates found/)).not.toBeInTheDocument();
		answer();
		expect(await screen.findByText("Dev box")).toBeInTheDocument();
		expect(client.listCoderTemplates).toHaveBeenCalledWith("org-1");
	});

	it("says the templates couldn't be loaded, not that there are none, until the offering can be read", async () => {
		client.putOrgCoderConfig.mockImplementation(async () => {
			plane.connected = true;
			plane.meFails = true;
		});
		const user = await connect();
		expect(await screen.findByText(/Couldn't load templates/)).toBeInTheDocument();
		expect(screen.queryByText(/no templates/i)).not.toBeInTheDocument();
		plane.meFails = false;
		await user.click(screen.getByRole("button", { name: "Refresh templates" }));
		expect(await screen.findByText("Dev box")).toBeInTheDocument();
	});
});
