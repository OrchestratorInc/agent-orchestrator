import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpToolSignInRequest } from "../../lib/cloud-cp/types";
import { ToolSignInRequests } from "./ToolSignInRequests";

const cloud = vi.hoisted(() => ({
	listToolSignInRequests: vi.fn(), declineToolSignInRequest: vi.fn(), createToolConnection: vi.fn(), startToolSignIn: vi.fn(), getToolSignIn: vi.fn(),
}));
const openExternal = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, client: cloud, baseUrl: "https://cloud.test", userId: "user-1" }) }));
vi.mock("../../lib/bridge", async (original) => {
	const real = await original<typeof import("../../lib/bridge")>();
	return { ...real, aoBridge: { ...real.aoBridge, app: { ...real.aoBridge.app, openExternal } } };
});

const request = (over: Partial<CloudCpToolSignInRequest> = {}): CloudCpToolSignInRequest => ({
	id: "req-1", tool: "vercel", reason: "to read the build log", canSignIn: true, canShareWithProject: false, createdAt: "2026-12-23T10:00:00Z", ...over,
});
const mount = () => render(
	<QueryClientProvider client={new QueryClient()}><ToolSignInRequests orgId="org" projectId="project" sessionId="s" /></QueryClientProvider>,
);
const asks = (...requests: CloudCpToolSignInRequest[]) => cloud.listToolSignInRequests.mockResolvedValue({ requests });

beforeEach(() => vi.resetAllMocks());

describe("an agent's request to sign in to a tool", () => {
	it("keeps the token to the person's own sessions unless they choose the project", async () => {
		asks(request({ canShareWithProject: true }));
		cloud.createToolConnection.mockResolvedValue({});
		mount();
		expect(await screen.findByText("It says: “to read the build log”")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
		const token = await screen.findByLabelText("Token");
		expect(token).toHaveAttribute("type", "password");
		fireEvent.change(token, { target: { value: " vcp_token123 " } });
		asks();
		fireEvent.submit(token.closest("form")!);
		await waitFor(() => expect(cloud.createToolConnection).toHaveBeenCalledWith("org", "me", { tool: "vercel", token: "vcp_token123" }));
		await waitFor(() => expect(screen.queryByTestId("tool-sign-in-request")).not.toBeInTheDocument());
	});

	it("never saves a personal token for the project when the person's own stops applying", async () => {
		const client = new QueryClient();
		const at = (version: string) => <QueryClientProvider client={client}><ToolSignInRequests orgId="org" projectId="project" sessionId="s" version={version} /></QueryClientProvider>;
		asks(request({ canShareWithProject: true }));
		cloud.createToolConnection.mockResolvedValue({});
		const view = render(at("1"));
		fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
		const token = await screen.findByLabelText("Token");
		fireEvent.change(token, { target: { value: "vcp_mine" } });
		asks(request({ canSignIn: false, canShareWithProject: true }));
		view.rerender(at("2"));
		expect(await screen.findByText(/“Only sessions I start” is no longer available here/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Sign in" })).toBeDisabled();
		fireEvent.submit(token.closest("form")!);
		expect(cloud.createToolConnection).not.toHaveBeenCalled();

		asks(request({ canSignIn: false }));
		view.rerender(at("3"));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Your own sign-in is not used in this session."));
		fireEvent.submit(token.closest("form")!);
		expect(cloud.createToolConnection).not.toHaveBeenCalled();

		asks(request({ canSignIn: false, canShareWithProject: true }));
		view.rerender(at("4"));
		await screen.findByText(/no longer available here/);
		fireEvent.keyDown(screen.getByRole("button", { name: /Who uses it/ }), { key: "Enter" });
		fireEvent.click(await screen.findByRole("menuitem", { name: "Every session in this project" }));
		fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
		await waitFor(() => expect(cloud.createToolConnection).toHaveBeenCalledWith("org", { projectId: "project" }, { tool: "vercel", token: "vcp_mine" }));
	});

	it("shows AWS's code from the control plane and waits there until it is connected", async () => {
		asks(request({ tool: "aws" }));
		const pending = {
			id: "sign-1", tool: "aws", state: "pending", userCode: "ABCD-EFGH", verificationUrl: "https://acme.awsapps.com/start/#/device", pollSeconds: 5, expiresAt: "2026-12-23T10:10:00Z",
		};
		cloud.startToolSignIn.mockResolvedValue(pending);
		cloud.getToolSignIn.mockResolvedValue(pending);
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
		fireEvent.change(await screen.findByLabelText("AWS access portal URL"), { target: { value: "https://acme.awsapps.com/start" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByText("Fill in all four fields.")).toBeInTheDocument();
		expect(cloud.startToolSignIn).not.toHaveBeenCalled();
		fireEvent.change(screen.getByLabelText("IAM Identity Center region"), { target: { value: "us-east-1" } });
		fireEvent.change(screen.getByLabelText("Account ID"), { target: { value: "123456789012" } });
		fireEvent.change(screen.getByLabelText("Permission set"), { target: { value: "ReadOnly" } });
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByTestId("tool-sign-in-code")).toHaveTextContent("ABCD-EFGH");
		expect(screen.getByText(/acme\.awsapps\.com/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open AWS" }));
		expect(openExternal).toHaveBeenCalledWith("https://acme.awsapps.com/start/#/device");
	});

	it("offers no sign-in to someone whose own would not be used here", async () => {
		asks(request({ canSignIn: false }));
		mount();
		expect(await screen.findByText(/Your own sign-in is not used in this session/)).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});

	it("shows a request for a tool it does not know, without a sign-in", async () => {
		asks(request({ tool: "newtool" }));
		mount();
		expect(await screen.findByText("Update Orchestrator to sign in to this tool.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Not now" })).toBeInTheDocument();
	});

	it("is read again on opening the chat, and goes once someone else answers the last one", async () => {
		asks(request());
		const client = new QueryClient();
		const at = (version?: string) => <QueryClientProvider client={client}><ToolSignInRequests orgId="org" projectId="project" sessionId="s" version={version} /></QueryClientProvider>;
		const view = render(at("1"));
		expect(await screen.findByTestId("tool-sign-in-request")).toBeInTheDocument();
		asks(request({ tool: "stripe" }));
		view.unmount();
		client.setQueryDefaults(["cloud-tool-sign-in-requests"], { staleTime: Infinity });
		const again = render(at("1"));
		expect(await screen.findByText(/Stripe/)).toBeInTheDocument();
		asks();
		again.rerender(at());
		await waitFor(() => expect(screen.queryByTestId("tool-sign-in-request")).not.toBeInTheDocument());
	});

	it("declines", async () => {
		asks(request());
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
		await waitFor(() => expect(cloud.declineToolSignInRequest).toHaveBeenCalledWith("org", "s", "req-1"));
	});
});
