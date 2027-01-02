import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SlackReturn } from "../../../shared/deep-links";
import { appI18n } from "../../i18n";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError } from "../../lib/cloud-cp";
import { startSlackAttempt, withSlackConnection } from "../../lib/slack-connect";
import { useUiStore } from "../../stores/ui-store";
import { SlackConnectHost } from "../SlackConnectHost";
import { SlackSection, SlackSettings } from "./SlackSection";

const computers = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../../hooks/useSlackOrchestrators", () => ({ useSlackOrchestrators: () => computers.value }));

const cloud = vi.hoisted(() => ({
	client: { me: vi.fn(), getSlackConnection: vi.fn(), authorizeSlack: vi.fn(), connectSlack: vi.fn(), disconnectSlack: vi.fn(), listSlackBots: vi.fn(), createSlackBot: vi.fn(), updateSlackBot: vi.fn(), deleteSlackBot: vi.fn(), reinstallSlackBot: vi.fn(), listSlackBotChannels: vi.fn(), listOrgMembers: vi.fn() },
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
const connection = { teamId: "T1", teamName: "Acme", slackUserId: "U1", reconnect: false, connectedAt: "2026-12-01T00:00:00Z" };
const aria = { projectId: "p1", name: "Aria", state: "active", createdAt: "2026-12-01T00:00:00Z" };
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
	cloud.client.me.mockResolvedValue({ user: { id: "cp-1" } });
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

	it("finishes the one started here when a page opens the link with another", async () => {
		startSlackAttempt(authorization, { orgId: "org-1", userId: "user-1", baseUrl: "https://cp.test" });
		vi.spyOn(aoBridge.cloud, "takePendingSlackReturn").mockResolvedValueOnce({ state: "t".repeat(43), code: "5" }).mockResolvedValueOnce({ state, code: "12.34" }).mockResolvedValue(null);
		show(<SlackConnectHost />);
		await waitFor(() => expect(showGlobalToast).toHaveBeenCalledWith("Connected to Acme", undefined, "success"));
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
		let bots: object[] = [aria];
		const user = userEvent.setup();
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.listSlackBots.mockImplementation(async () => ({ bots }));
		cloud.client.deleteSlackBot.mockRejectedValueOnce(new CloudCpError("Slack says only an admin can delete this app.", { status: 502, code: "SLACK_REFUSED" })).mockImplementation(async () => { bots = []; });
		show(<SlackSection orgId="org-1" orchestrator={{ name: "Aria", place: { projectId: "p1" } }} />);

		await user.click(await screen.findByRole("button", { name: "Remove" }));
		expect(screen.queryByRole("button", { name: "Forget bot" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Remove" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Slack says only an admin can delete this app.");
		await user.click(screen.getByRole("button", { name: "Forget bot" }));

		expect(await screen.findByRole("button", { name: "Add to Slack" })).toBeEnabled();
		expect(cloud.client.deleteSlackBot.mock.calls.map((call) => call[2])).toEqual([{ forget: false }, { forget: true }]);
	});

	it("reads missing rules as private and in channels, and changes one at a time", async () => {
		let bots: object[] = [aria];
		const user = userEvent.setup();
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.listSlackBots.mockImplementation(async () => ({ bots }));
		cloud.client.updateSlackBot.mockImplementation(async () => {
			bots = [{ ...aria, teammates: true, channels: true }];
			return { bot: bots[0] };
		});
		show(<SlackSection orgId="org-1" orchestrator={{ name: "Aria", place: { projectId: "p1" } }} />);

		const teammates = await screen.findByRole("switch", { name: "Teammates can use it" });
		expect(teammates).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Answer in channels" })).toBeChecked();
		await user.click(teammates);
		await waitFor(() => expect(teammates).toBeChecked());
		expect(cloud.client.updateSlackBot).toHaveBeenCalledWith("org-1", aria, { teammates: true });
	});

	it("saves only the chosen people when the menu closes, and reinstalls a bot that can't list its channels", async () => {
		let bots: object[] = [{ ...aria, teammates: true, people: null }];
		const user = userEvent.setup();
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.listSlackBots.mockImplementation(async () => ({ bots }));
		cloud.client.listOrgMembers.mockResolvedValue({ members: [{ userId: "cp-1", displayName: "Me" }, { userId: "user-2", displayName: "Sam" }, { userId: "user-3", displayName: "Kit" }] });
		cloud.client.listSlackBotChannels.mockRejectedValueOnce(new CloudCpError("Reinstall the bot to list its channels.", { status: 409, code: "SLACK_REINSTALL" })).mockResolvedValue({ channels: [{ id: "C1", name: "secret", private: true }] });
		cloud.client.updateSlackBot.mockImplementation(async (_org, _place, rules) => ({ bot: (bots = [{ ...bots[0], ...rules }])[0] }));
		cloud.client.reinstallSlackBot.mockImplementation(async () => ({ bot: bots[0] }));
		show(<SlackSection orgId="org-1" orchestrator={{ name: "Aria", place: { projectId: "p1" } }} />);

		const people = await screen.findByRole("button", { name: "People: All teammates" });
		await waitFor(() => expect(people).toBeEnabled());
		await user.click(people);
		expect(screen.queryByRole("menuitemcheckbox", { name: "Me" })).toBeNull();
		await user.click(await screen.findByRole("menuitemcheckbox", { name: "Sam" }));
		expect(cloud.client.updateSlackBot).not.toHaveBeenCalled();
		await user.keyboard("{Escape}");
		expect(await screen.findByRole("button", { name: "People: Sam" })).toBeInTheDocument();
		expect(cloud.client.updateSlackBot.mock.calls.map((call) => call[2])).toEqual([{ people: ["user-2"] }]);

		expect(screen.getByRole("alert")).toHaveTextContent("Reinstall the bot to list its channels.");
		await user.click(screen.getByRole("button", { name: "Reinstall" }));
		const channels = screen.getByRole("button", { name: "Channels: All channels" });
		await waitFor(() => expect(channels).toBeEnabled());
		await user.click(channels);
		expect(await screen.findByRole("menuitemcheckbox", { name: "#secret (private)" })).not.toBeChecked();
	});

	it("disconnects only the workspace asked for, and connecting one keeps the others", async () => {
		const globex = { ...connection, teamId: "T2", teamName: "Globex" };
		const user = userEvent.setup();
		const both = { connection, connections: [connection, globex], canConnectMore: false };
		cloud.client.getSlackConnection.mockResolvedValueOnce(both).mockReturnValue(new Promise(() => undefined));
		cloud.client.listSlackBots.mockResolvedValue({ bots: [] });
		cloud.client.disconnectSlack.mockResolvedValue(undefined);
		show(<SlackSection orgId="org-1" orchestrator={{ name: "Aria", place: { projectId: "p1" } }} />);
		await user.click(await screen.findByRole("button", { name: "Disconnect: Globex" }));
		await user.click(screen.getByRole("button", { name: "Disconnect" }));
		await waitFor(() => expect(screen.queryByText("Globex")).toBeNull());
		expect(screen.getByText("Acme")).toBeInTheDocument();
		expect(cloud.client.disconnectSlack).toHaveBeenCalledWith("org-1", "T2");

		expect(withSlackConnection({ connection, connections: [connection] }, "T2", globex).connections).toEqual([connection, globex]);
		expect(withSlackConnection(both, "T1", { ...connection, teamName: "Acme 2" })).toMatchObject({ connection: { teamName: "Acme 2" }, connections: [{ teamId: "T1" }, { teamId: "T2" }] });
		expect(withSlackConnection({ connection }, "T2", globex)).toEqual({ connection: globex });
	});

	it("pauses and renames a bot in its own workspace, and offers neither on an older control plane", async () => {
		const globex = { ...connection, teamId: "T2", teamName: "Globex" };
		let bots: object[] = [aria];
		const user = userEvent.setup();
		cloud.client.getSlackConnection.mockResolvedValue({ connection, connections: [connection, globex] });
		cloud.client.listSlackBots.mockImplementation(async () => ({ bots }));
		cloud.client.listSlackBotChannels.mockResolvedValue({ channels: [] });
		const page = <SlackSection orgId="org-1" orchestrator={{ name: "Aria", place: { projectId: "p1" } }} />;
		const older = show(page);
		await screen.findByRole("switch", { name: "Answer in channels" });
		expect(screen.queryByRole("switch", { name: "Pause in Slack" })).toBeNull();
		expect(screen.queryByRole("button", { name: /Name in Slack/ })).toBeNull();
		older.unmount();

		bots = [{ ...aria, teamId: "T2", paused: false, pausedThreads: 2, appMessages: false, reinstall: true }];
		cloud.client.updateSlackBot.mockImplementation(async (_org, _place, rules) => ({ bot: (bots = [{ ...bots[0], pausedThreads: 0, ...rules }])[0] }));
		cloud.client.reinstallSlackBot.mockImplementation(async (_org, _place, { name }) => ({ bot: (bots = [{ ...bots[0], name, reinstall: false }])[0] }));
		show(page);
		expect(await screen.findByText("Send it a message or mention it in Globex.")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Resume" }));
		await waitFor(() => expect(screen.queryByText("Paused threads: 2")).toBeNull());
		const pause = screen.getByRole("switch", { name: "Pause in Slack" });
		await user.click(pause);
		await waitFor(() => expect(pause).toBeEnabled());
		expect(screen.getByText("Paused in Slack.")).toBeInTheDocument();
		expect(cloud.client.updateSlackBot.mock.calls.map((call) => call[2])).toEqual([{ paused: false }, { paused: true }]);

		await user.click(screen.getByRole("button", { name: /Name in Slack/ }));
		await user.clear(screen.getByRole("textbox", { name: "Name in Slack" }));
		await user.keyboard(" Nova {Enter}");
		await waitFor(() => expect(cloud.client.reinstallSlackBot.mock.calls.map((call) => call[2])).toEqual([{ name: "Nova" }]));
		expect(await screen.findByRole("button", { name: /Name in Slack/ })).toHaveTextContent("Nova");
	});

	it.each([[[]], [[aria]]])("says when this computer could not be read, with bots %j", async (bots) => {
		computers.value = { loading: false, error: new Error("The daemon is not answering."), computer: () => undefined, orchestrators: [] };
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		cloud.client.listSlackBots.mockResolvedValue({ bots });
		show(<SlackSettings />);
		await screen.findByText("Acme");
		await waitFor(() => expect(screen.queryAllByRole("button", { name: "Remove: Aria" })).toHaveLength(bots.length));
		expect(screen.getByRole("alert")).toHaveTextContent("The daemon is not answering.");
	});

	it("lists orchestrators on computers, and still removes a bot whose computer was unlinked", async () => {
		const user = userEvent.setup();
		computers.value = {
			loading: false, error: null,
			computer: () => ({ label: "Unlinked computer", here: false, linked: false }),
			orchestrators: [
				{ name: "Here", projectId: "a", place: { projectId: "a", hostId: "h1" }, computer: { label: "This computer", here: true, linked: false } },
				{ name: "Mini", projectId: "b", remoteHostId: "mini", place: { projectId: "b", hostId: "h2" }, computer: { label: "Mac mini", here: false, linked: true } },
			],
		};
		const gone = { ...aria, name: "Gone", hostId: "h9" };
		cloud.client.getSlackConnection.mockResolvedValue({ connection });
		let bots = [gone];
		cloud.client.listSlackBots.mockImplementation(async () => ({ bots }));
		const mini = { ...aria, projectId: "b", hostId: "h2", name: "Mini", appId: "A1" };
		cloud.client.createSlackBot.mockImplementation(async () => {
			bots = [gone, mini];
			return { bot: mini };
		});
		cloud.client.deleteSlackBot.mockImplementation(async () => { bots = [mini]; });
		show(<SlackSettings />);

		expect(await screen.findByText(/Turn on "Allow access from your devices" in Settings › Remote hosts first/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Add to Slack: Here" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add to Slack: Mini" }));
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		await user.click(await screen.findByRole("button", { name: "Open in Slack: Mini" }));
		expect(openExternal).toHaveBeenCalledWith("https://slack.com/app_redirect?app=A1&team=T1");
		expect(screen.queryByRole("button", { name: "Remove: Mini" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Settings: Mini" }));
		expect(useUiStore.getState().settingsModal).toEqual({ scope: "project", projectId: "b", hostId: "mini", section: "slack" });
		expect(cloud.client.createSlackBot).toHaveBeenCalledWith("org-1", { projectId: "b", hostId: "h2" }, "T1");

		expect(screen.getByText(/It can't answer until its computer is linked again/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Remove: Gone" }));
		await user.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Remove: Gone" })).toBeNull());
		expect(cloud.client.deleteSlackBot).toHaveBeenCalledWith("org-1", gone, { forget: false });
	});
});
