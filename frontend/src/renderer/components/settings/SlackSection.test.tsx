import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SlackReturn } from "../../../shared/deep-links";
import { appI18n } from "../../i18n";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError } from "../../lib/cloud-cp";
import { startSlackAttempt } from "../../lib/slack-connect";
import { useUiStore } from "../../stores/ui-store";
import { SlackConnectHost } from "../SlackConnectHost";
import { SlackSection } from "./SlackSection";

const cloud = vi.hoisted(() => ({
	client: { getSlackConnection: vi.fn(), authorizeSlack: vi.fn(), connectSlack: vi.fn(), disconnectSlack: vi.fn(), getSlackBot: vi.fn(), createSlackBot: vi.fn(), updateSlackBot: vi.fn(), deleteSlackBot: vi.fn() },
	ready: true,
	loading: false,
	baseUrl: "https://cp.test",
	userId: "user-1",
}));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => cloud }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ loading: false }) }));
vi.mock("../../lib/cloud-session", async (original) => ({ ...(await original<object>()), useCloudSession: () => ({ status: "authenticated" }) }));

const state = "s".repeat(43);
const authorization = { authorizeUrl: `https://slack.com/oauth/v2/authorize?state=${state}`, expiresAt: new Date(Date.now() + 600_000).toISOString() };
const connection = { teamId: "T1", teamName: "Acme", reconnect: false, connectedAt: "2026-12-01T00:00:00Z" };
const showGlobalToast = vi.fn();

function show(ui: React.ReactNode) {
	return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
}

function slackReturns(answer: SlackReturn) {
	vi.spyOn(aoBridge.cloud, "takePendingSlackReturn").mockResolvedValueOnce(answer).mockResolvedValue(null);
	show(<SlackConnectHost />);
}

beforeEach(async () => {
	await appI18n.changeLanguage("en");
	vi.restoreAllMocks();
	Object.values(cloud.client).forEach((method) => method.mockReset());
	Object.assign(cloud, { ready: true, userId: "user-1" });
	window.localStorage.clear();
	showGlobalToast.mockReset();
	useUiStore.setState({ showGlobalToast });
	cloud.client.connectSlack.mockResolvedValue({ connection });
});

describe("SlackConnectHost", () => {
	it("finishes once, in the organization that started it", async () => {
		startSlackAttempt(authorization, { orgId: "org-started", userId: "user-1", baseUrl: "https://cp.test" });
		slackReturns({ state, code: "12.34" });
		await waitFor(() => expect(showGlobalToast).toHaveBeenCalledWith("Connected to Acme", undefined, "success"));
		expect(cloud.client.connectSlack.mock.calls).toEqual([["org-started", { state, code: "12.34" }]]);

		slackReturns({ state, code: "12.34" });
		await waitFor(() => expect(showGlobalToast).toHaveBeenLastCalledWith("Couldn't connect Slack", expect.stringContaining("wasn't started here"), "error"));
		expect(cloud.client.connectSlack).toHaveBeenCalledTimes(1);
	});

	it.each([
		["nobody started here", {}, null],
		["another account started", {}, "user-2"],
		["that arrives while signed out", { ready: false }, "user-1"],
	])("refuses an answer %s", async (_name, now, startedBy) => {
		if (startedBy) startSlackAttempt(authorization, { orgId: "org-1", userId: startedBy, baseUrl: "https://cp.test" });
		Object.assign(cloud, now);
		slackReturns({ state, code: "12.34" });
		await waitFor(() => expect(showGlobalToast).toHaveBeenCalledWith("Couldn't connect Slack", expect.any(String), "error"));
		expect(cloud.client.connectSlack).not.toHaveBeenCalled();
	});

	it("opens only Slack's own page", () => {
		expect(() => startSlackAttempt({ ...authorization, authorizeUrl: `https://slack.com.evil.test/?state=${state}` }, { orgId: "o", userId: "u", baseUrl: "b" })).toThrow();
	});
});

describe("SlackSection", () => {
	it("offers to forget a bot only after Slack refuses to delete it", async () => {
		const user = userEvent.setup();
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.getSlackBot.mockResolvedValue({ bot: { name: "Aria", state: "active", createdAt: "2026-12-01T00:00:00Z" } });
		cloud.client.deleteSlackBot.mockRejectedValueOnce(new CloudCpError("Slack says only an admin can delete this app.", { status: 502, code: "SLACK_REFUSED" })).mockResolvedValue(undefined);
		show(<SlackSection orgId="org-1" projectId="p1" orchestratorName="Aria" />);

		await user.click(await screen.findByRole("button", { name: "Remove" }));
		expect(screen.queryByRole("button", { name: "Forget bot" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Remove" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Slack says only an admin can delete this app.");
		await user.click(screen.getByRole("button", { name: "Forget bot" }));

		expect(await screen.findByRole("button", { name: "Add to Slack" })).toBeEnabled();
		expect(cloud.client.deleteSlackBot.mock.calls.map((call) => call[2])).toEqual([{ forget: false }, { forget: true }]);
	});

	it("reads missing rules as private and in channels, and changes one at a time", async () => {
		const user = userEvent.setup();
		const bot = { name: "Aria", state: "active", createdAt: "2026-12-01T00:00:00Z" };
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.getSlackBot.mockResolvedValue({ bot });
		cloud.client.updateSlackBot.mockResolvedValue({ bot: { ...bot, teammates: true, channels: true } });
		show(<SlackSection orgId="org-1" projectId="p1" orchestratorName="Aria" />);

		const teammates = await screen.findByRole("switch", { name: "Teammates can use it" });
		expect(teammates).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Answer in channels" })).toBeChecked();
		await user.click(teammates);
		await waitFor(() => expect(teammates).toBeChecked());
		expect(cloud.client.updateSlackBot).toHaveBeenCalledWith("org-1", "p1", { teammates: true });
	});
});
