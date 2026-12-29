import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { ComputerRequest } from "../../../../packages/shared/cloud/computer-requests";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), requests: [] as unknown[], one: {} as object, link: {} as object, answer: { status: 200, body: { told: true } as object } }));
vi.mock("../lib/cloud-cp/renderer-client", async (original) => ({ ...(await original<object>()), cloudCpFetch: mocks.fetch }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, baseUrl: "https://cloud.test", userId: "u1" }) }));

import { aoBridge } from "../lib/bridge";
import { ComputerRequestPrompt } from "./ComputerRequestPrompt";

const task: ComputerRequest = {
	id: "r1", orgId: "o1", sessionId: "s1", hostId: "host-1", action: "start", digest: "d1", state: "waiting", signedOut: false, outsideFeedback: false,
	askedAt: "2026-12-29T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z", computer: "build-box", sessionName: "Fix login", projectName: "acme", target: "api", harness: "codex", text: "Run the slow tests",
};
const posts = () => mocks.fetch.mock.calls.filter(([, init]) => init.method === "POST").map(([url, init, account]) => [url.replace("https://cloud.test/api/cloud/v1/me/computer-requests", ""), JSON.parse(init.body), account]);
const open = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ComputerRequestPrompt /></QueryClientProvider>);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.requests = [task];
	mocks.answer = { status: 200, body: { told: true } };
	mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
		if (init.method === "GET") return Response.json(url.endsWith("/computer-requests") ? { requests: mocks.requests } : mocks.one);
		if (url.endsWith("/sign-in")) return Response.json(mocks.link);
		if (mocks.answer.status === 200) mocks.requests = [];
		return Response.json(mocks.answer.body, { status: mocks.answer.status });
	});
});

it("answers the exact task it showed, without taking focus", async () => {
	open();
	const allow = await screen.findByRole("button", { name: "Allow once" });
	expect(document.body).toHaveFocus();
	expect(screen.getByText("Run the slow tests")).toBeVisible();
	expect(screen.getByText(/machine host-1/)).toBeVisible();
	await userEvent.click(allow);
	await waitFor(() => expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull());
	expect(posts()).toEqual([["/r1", { allow: true, digest: "d1" }, "u1"]]);
});

it("signs a machine that turns out signed out in first, and never opens a link that isn't for its code", async () => {
	const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
	mocks.answer = { status: 409, body: { error: "Conflict", code: "HOST_SIGNED_OUT", message: "Sign in on build-box first." } };
	mocks.one = { ...task, signedOut: true };
	mocks.link = { url: "https://evil.test/device?user_code=OTHER", code: "WXYZ-7788", expiresAt: "2026-12-29T00:10:00Z" };
	open();
	await userEvent.click(await screen.findByRole("button", { name: "Allow once" }));
	await userEvent.click(await screen.findByRole("button", { name: "Get sign-in link" }));
	await screen.findByText(/Couldn't sign this machine in/);
	expect(screen.queryByRole("button", { name: "Open sign-in page" })).toBeNull();

	mocks.link = { url: "https://auth.test/device?user_code=WXYZ-7788", code: "WXYZ-7788", expiresAt: "2026-12-29T00:10:00Z" };
	await userEvent.click(screen.getByRole("button", { name: "Get sign-in link" }));
	expect(await screen.findByText("WXYZ-7788")).toBeVisible();
	expect(screen.getByText(/On auth\.test/)).toBeVisible();
	await userEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
	expect(openExternal).toHaveBeenCalledWith("https://auth.test/device?user_code=WXYZ-7788");

	mocks.one = { ...task, signedOut: false, signIn: "done" };
	expect(await screen.findByRole("button", { name: "Allow once" }, { timeout: 4_500 })).toBeEnabled();
	expect(screen.queryByText("WXYZ-7788")).toBeNull();
});

it("shows nothing where AO Cloud has no such route", async () => {
	mocks.fetch.mockResolvedValue(new Response("404 page not found", { status: 404 }));
	open();
	await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
	expect(screen.queryByRole("status")).toBeNull();
});
