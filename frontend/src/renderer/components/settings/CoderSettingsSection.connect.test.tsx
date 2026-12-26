import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError } from "../../lib/cloud-cp";
import { cloudMeQueryKey } from "../../lib/cloud-offering";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { CoderSettingsSection } from "./CoderSettingsSection";

// A control plane that offers Coder once a server is connected, read through the
// real hooks: only its client and the sign-in are replaced.
const plane = vi.hoisted(() => ({ connected: false, needsPlan: false, meFails: false, features: [] as string[], headerNames: undefined as string[] | undefined }));
const org = { id: "org-1", slug: "org-1", displayName: "Org", role: "owner" };
const client = vi.hoisted(() => ({
	me: vi.fn(),
	getOrgCoderConfig: vi.fn(),
	putOrgCoderConfig: vi.fn(),
	deleteOrgCoderConfig: vi.fn(),
	listCoderTemplates: vi.fn(),
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }) }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org }) }));

async function open() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
	const user = userEvent.setup();
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<CoderSettingsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	await vi.waitFor(() => expect(queryClient.getQueryData([...cloudMeQueryKey, "https://cp.test", "user-1"])).toBeDefined());
	return user;
}

async function connect() {
	const user = await open();
	await user.type(screen.getByLabelText("Coder URL *"), "https://coder.test");
	await user.type(screen.getByLabelText("API token *"), "secret");
	await user.click(screen.getByRole("button", { name: "Save and fetch templates" }));
	return user;
}

describe("CoderSettingsSection connecting a Coder", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		org.role = "owner";
		plane.connected = false;
		plane.needsPlan = false;
		plane.meFails = false;
		plane.features = [];
		plane.headerNames = undefined;
		client.me.mockReset().mockImplementation(async () => {
			if (plane.meFails) throw new Error("offline");
			return {
				user: { id: "user-1", email: "", displayName: "" },
				organizations: [{
					...org,
					offering: {
						providers: plane.connected && !plane.needsPlan ? ["boat", "coder"] : ["boat"], defaultProvider: "boat",
						billingMode: "contract", kind: "b2b", customCoder: plane.connected || !plane.needsPlan,
						features: plane.needsPlan ? [...plane.features, "own-coder-needs-plan"] : plane.features,
					},
				}],
			};
		});
		client.getOrgCoderConfig.mockReset().mockImplementation(async () => ({
			coderConfig: plane.connected ? { baseUrl: "https://coder.test", owner: "alice", headerNames: plane.headerNames } : null, editable: plane.connected || !plane.needsPlan,
		}));
		client.putOrgCoderConfig.mockReset().mockImplementation(async () => { plane.connected = true; });
		client.deleteOrgCoderConfig.mockReset().mockImplementation(async () => { plane.connected = false; });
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

	describe("behind a gateway", () => {
		const names = () => screen.queryAllByLabelText("Header name").map((input) => (input as HTMLInputElement).value);
		const values = () => screen.getAllByLabelText("Header value");
		const save = () => screen.getByRole("button", { name: "Save and fetch templates" });

		beforeEach(() => { plane.features = ["coder-request-headers"]; });

		it("connects with the service token the gateway asks for, as Cloudflare copies it", async () => {
			client.putOrgCoderConfig.mockRejectedValueOnce(new CloudCpError("server text", { status: 422, code: "coder_gateway_refused" }));
			const user = await connect();
			expect(await screen.findByText(/A gateway in front of your Coder/)).toBeInTheDocument();
			expect(client.putOrgCoderConfig).toHaveBeenLastCalledWith("org-1", { baseUrl: "https://coder.test", token: "secret" });
			await user.click(screen.getByRole("button", { name: "Add header" }));
			await user.click(screen.getByLabelText("Header name"));
			await user.paste("CF-Access-Client-Id: id.access");
			await user.click(screen.getByRole("button", { name: "Add header" }));
			await user.type(screen.getAllByLabelText("Header name")[1], "cf-access-client-secret");
			expect(save()).toBeDisabled();
			await user.click(values()[1]);
			await user.paste("CF-Access-Client-Secret: hidden:value");
			expect(names()).toEqual(["CF-Access-Client-Id", "CF-Access-Client-Secret"]);
			for (const value of values()) expect(value).toHaveAttribute("type", "password");
			client.putOrgCoderConfig.mockImplementation(async () => {
				plane.connected = true;
				plane.headerNames = names();
			});
			await user.click(save());
			expect(client.putOrgCoderConfig).toHaveBeenLastCalledWith("org-1", {
				baseUrl: "https://coder.test", token: "secret",
				headers: { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "hidden:value" },
			});
			expect(await screen.findByText("Dev box")).toBeInTheDocument();
			expect(names()).toEqual(["CF-Access-Client-Id", "CF-Access-Client-Secret"]);
			for (const value of values()) expect(value).toHaveValue("");
			expect(save()).toBeDisabled();
		});

		it("replaces one stored value, keeps the others, and removes a header", async () => {
			plane.connected = true;
			plane.headerNames = ["CF-Access-Client-Id", "CF-Access-Client-Secret", "X-Old"];
			const user = await open();
			await vi.waitFor(() => expect(names()).toEqual(plane.headerNames));
			for (const value of values()) expect(value).toHaveAttribute("placeholder", "Leave empty to keep the saved value");
			expect(save()).toBeDisabled();
			await user.type(values()[1], "new");
			await user.click(screen.getByRole("button", { name: "Remove header X-Old" }));
			await user.click(save());
			expect(client.putOrgCoderConfig.mock.lastCall![1]).toMatchObject({
				token: undefined, headers: { "CF-Access-Client-Id": "", "CF-Access-Client-Secret": "new" },
			});
			await vi.waitFor(() => expect(values()[1]).toHaveValue(""));
		});

		it("asks for the token and each value again for another server", async () => {
			plane.connected = true;
			plane.headerNames = ["X-Gateway"];
			const user = await open();
			await vi.waitFor(() => expect(names()).toEqual(["X-Gateway"]));
			expect(screen.getByLabelText("API token *")).toHaveAttribute("placeholder", "A token is saved. Enter a new one to replace it.");
			await user.type(screen.getByLabelText("Coder URL *"), ".example");
			expect(values()[0]).toHaveAttribute("placeholder", "Header value");
			await user.type(values()[0], "again");
			expect(screen.getByLabelText("API token *")).toHaveAttribute("placeholder", "Paste your Coder API token");
			expect(save()).toBeDisabled();
			await user.type(screen.getByLabelText("API token *"), "secret");
			expect(save()).toBeEnabled();
			await user.clear(values()[0]);
			expect(save()).toBeDisabled();
		});

		it("splits a pasted header in a new row's value, and leaves a value with a colon alone", async () => {
			const user = await open();
			await user.click(screen.getByRole("button", { name: "Add header" }));
			for (const value of ["https://gateway.test", "user:password"]) {
				await user.clear(values()[0]);
				await user.click(values()[0]);
				await user.paste(value);
				expect(names()).toEqual([""]);
				expect(values()[0]).toHaveValue(value);
			}
			await user.clear(values()[0]);
			await user.click(values()[0]);
			await user.paste("CF-Access-Client-Id: id.access");
			expect(names()).toEqual(["CF-Access-Client-Id"]);
			expect(values()[0]).toHaveValue("id.access");
		});

		it("fills a header for each line pasted at once, keeping the ones already there", async () => {
			plane.connected = true;
			plane.headerNames = ["CF-Access-Client-Id"];
			const user = await open();
			await user.click(await screen.findByRole("button", { name: "Add header" }));
			await user.click(screen.getAllByLabelText("Header value")[1]!);
			await user.paste("CF-Access-Client-Id: id.access\r\nCF-Access-Client-Secret: hidden\nX-Team: platform\n");
			expect(screen.getAllByLabelText("Header name").map((input) => (input as HTMLInputElement).value))
				.toEqual(["CF-Access-Client-Id", "CF-Access-Client-Secret", "X-Team"]);
			expect(screen.getAllByLabelText("Header value").map((input) => (input as HTMLInputElement).value))
				.toEqual(["id.access", "hidden", "platform"]);
		});

		it("removes a stored header only with its button, not when its name is cleared", async () => {
			plane.connected = true;
			plane.headerNames = ["X-Gateway"];
			const user = await open();
			await vi.waitFor(() => expect(names()).toEqual(["X-Gateway"]));
			await user.clear(screen.getByLabelText("Header name"));
			expect(screen.getByRole("alert")).toHaveTextContent("Each header needs its own name");
			await user.type(screen.getByLabelText("API token *"), "rotated");
			expect(save()).toBeDisabled();
			await user.click(screen.getByRole("button", { name: /^Remove header/ }));
			expect(save()).toBeEnabled();
		});

		it("refuses a name that cannot be sent or is there twice", async () => {
			const user = await open();
			for (const name of ["X-Gateway", "x-gateway"]) {
				await user.click(screen.getByRole("button", { name: "Add header" }));
				await user.type(screen.getAllByLabelText("Header name").at(-1)!, name);
			}
			expect(screen.getByRole("alert")).toHaveTextContent("Each header needs its own name");
			await user.type(screen.getAllByLabelText("Header name")[1], " two");
			expect(screen.getByRole("alert")).toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Remove header x-gateway two" }));
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		});

		it("leaves stored headers out of a save that does not change them", async () => {
			plane.connected = true;
			plane.headerNames = ["X-Gateway"];
			const user = await open();
			await vi.waitFor(() => expect(names()).toEqual(["X-Gateway"]));
			await user.type(screen.getByLabelText("API token *"), "rotated");
			await user.click(save());
			expect(client.putOrgCoderConfig.mock.lastCall![1]).not.toHaveProperty("headers");
		});

		it("says why the templates cannot be listed", async () => {
			plane.connected = true;
			client.listCoderTemplates.mockRejectedValue(new CloudCpError("server text", { status: 422, code: "coder_gateway_refused" }));
			await open();
			expect(await screen.findByText(/A gateway in front of your Coder/, {}, { timeout: 5000 })).toBeInTheDocument();
			expect(screen.queryByText(/Check the URL and API token/)).not.toBeInTheDocument();
		});

		it("says that a Coder is busy, not that its URL or token is wrong", async () => {
			plane.connected = true;
			client.listCoderTemplates.mockRejectedValue(new CloudCpError("Busy.", { status: 429, code: "rate_limited" }));
			await open();
			expect(await screen.findByText(/still answering earlier requests/, {}, { timeout: 5_000 })).toBeInTheDocument();
			expect(screen.queryByText(/Check the URL/)).not.toBeInTheDocument();
		});

		it("is not offered by a control plane that does not take request headers", async () => {
			plane.features = [];
			await open();
			expect(screen.queryByText("Request headers")).not.toBeInTheDocument();
			cleanup();
			plane.features = ["coder-request-headers"];
			await open();
			expect(await screen.findByText("Request headers")).toBeInTheDocument();
		});
	});

	describe("without a paid plan", () => {
		beforeEach(() => { plane.needsPlan = true; });

		it("says own Coder needs one, and opens the plans", async () => {
			const openGlobalSettings = vi.spyOn(useUiStore.getState(), "openGlobalSettings");
			const user = await open();
			expect(await screen.findByText("Connect your own Coder")).toBeInTheDocument();
			expect(screen.queryByLabelText("Coder URL *")).not.toBeInTheDocument();
			await user.click(screen.getByRole("button", { name: "Choose a plan" }));
			expect(openGlobalSettings).toHaveBeenCalledWith("billing");
			openGlobalSettings.mockRestore();
		});

		it("sends a member to an owner or admin", async () => {
			org.role = "member";
			await open();
			expect(await screen.findByText(/Ask an owner or admin of your organization to choose a plan\./)).toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Choose a plan" })).not.toBeInTheDocument();
		});

		it("takes a new token for the server an ended plan leaves, and shows no templates", async () => {
			plane.connected = true;
			const user = await open();
			expect(await screen.findByText(/no longer includes its own Coder/)).toBeInTheDocument();
			expect(screen.queryByText(/No templates found/)).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: "Refresh templates" })).not.toBeInTheDocument();
			await user.type(screen.getByLabelText("API token *"), "a-new-token");
			await user.click(screen.getByRole("button", { name: "Save and fetch templates" }));
			await vi.waitFor(() => expect(client.putOrgCoderConfig).toHaveBeenCalledWith("org-1",
				expect.objectContaining({ baseUrl: "https://coder.test", token: "a-new-token" })));
			expect(client.listCoderTemplates).not.toHaveBeenCalled();
		});

		it("keeps a connection from an ended plan readable, and removable", async () => {
			plane.connected = true;
			const user = await open();
			expect(await screen.findByText(/no longer includes its own Coder/)).toBeInTheDocument();
			expect(screen.getByLabelText("Coder URL *")).toBeDisabled();
			expect(screen.getByRole("button", { name: "Choose a plan" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Save and fetch templates" })).toBeDisabled();
			await user.click(screen.getByRole("button", { name: "Remove connection" }));
			await user.click(screen.getAllByRole("button", { name: /^Remove/ }).at(-1)!);
			expect(await screen.findByText("Connect your own Coder")).toBeInTheDocument();
		});
	});
});
