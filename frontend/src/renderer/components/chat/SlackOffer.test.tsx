import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { SlackInvite, SlackNeeded } from "./SlackOffer";

const world = vi.hoisted(() => ({
	features: ["slack"] as string[],
	slack: {} as Record<string, unknown>,
	client: { getSlackConnection: vi.fn(), listSlackBots: vi.fn(), authorizeSlack: vi.fn(), createSlackBot: vi.fn() },
}));
vi.mock("../../hooks/useSlackOrchestrators", () => ({ useSlackOrchestrators: () => world.slack }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: world.features, org: { id: "org-1" } }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: world.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: [{ id: "p1", cloudOrgId: "org-1" }] }) }));

const connection = { teamId: "T1", teamName: "Acme", reconnect: false, connectedAt: "2026-12-01T00:00:00Z" };
const bot = { projectId: "p1", name: "Aria", state: "active", appId: "A1", createdAt: "2026-12-01T00:00:00Z" };
const aria = { name: "Aria", projectId: "p1", place: { projectId: "p1" } };

const show = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

beforeEach(() => {
	vi.clearAllMocks();
	window.localStorage.clear();
	world.features = ["slack"];
	world.slack = { orchestrators: [aria], loading: false };
	world.client.getSlackConnection.mockResolvedValue({ connection });
	world.client.listSlackBots.mockResolvedValue({ bots: [] });
	world.client.createSlackBot.mockResolvedValue({ bot });
});

describe("SlackNeeded", () => {
	it("connects a workspace first", async () => {
		world.client.getSlackConnection.mockResolvedValue({ connection: null });
		world.client.authorizeSlack.mockResolvedValue({ authorizeUrl: `https://slack.com/oauth/v2/authorize?state=${"s".repeat(43)}`, expiresAt: new Date(Date.now() + 600_000).toISOString() });
		const open = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined as never);
		show(<SlackNeeded projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Connect" }));
		expect(await screen.findByText("Finish in your browser.")).toBeInTheDocument();
		expect(open).toHaveBeenCalledWith(expect.stringContaining("https://slack.com/oauth/v2/authorize"));
		expect(world.client.createSlackBot).not.toHaveBeenCalled();
	});

	it("adds the bot, then says to ask again", async () => {
		show(<SlackNeeded projectId="p1" />);
		const add = await screen.findByRole("button", { name: "Add to Slack" });
		world.client.listSlackBots.mockResolvedValue({ bots: [bot] });
		await userEvent.click(add);
		expect(await screen.findByText("Aria is in Slack. Ask again to send your message.")).toBeInTheDocument();
		expect(world.client.createSlackBot).toHaveBeenCalledWith("org-1", { projectId: "p1" }, "T1");
	});

	it("adds the bot in the workspace picked, of those Slack still accepts", async () => {
		const workspace = (teamId: string, teamName: string, reconnect = false) => ({ ...connection, teamId, teamName, reconnect });
		world.client.getSlackConnection.mockResolvedValue({ connection, connections: [connection, workspace("T2", "Globex"), workspace("T3", "Initech", true)] });
		show(<SlackNeeded projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Add to Slack" }));
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Acme", "Globex"]);
		expect(world.client.createSlackBot).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("menuitem", { name: "Globex" }));
		await waitFor(() => expect(world.client.createSlackBot).toHaveBeenCalledWith("org-1", { projectId: "p1" }, "T2"));
	});

	it("does not take a failed read for not connected", async () => {
		world.client.getSlackConnection.mockRejectedValue(new Error("offline"));
		show(<SlackNeeded projectId="p1" />);
		await screen.findByRole("alert");
		expect(world.client.getSlackConnection).toHaveBeenCalledTimes(1);
		world.client.getSlackConnection.mockResolvedValue({ connection });
		await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
		expect(await screen.findByRole("button", { name: "Add to Slack" })).toBeInTheDocument();
	});

	it("does not ask to renew the connection for a bot that works", async () => {
		world.client.getSlackConnection.mockResolvedValue({ connection: { ...connection, reconnect: true } });
		world.client.listSlackBots.mockResolvedValue({ bots: [bot] });
		show(<SlackNeeded projectId="p1" />);
		expect(await screen.findByText("Aria is in Slack. Ask again to send your message.")).toBeInTheDocument();
	});

	it("shows a bot that was made although the answer was lost", async () => {
		world.client.createSlackBot.mockRejectedValue(new Error("timeout"));
		show(<SlackNeeded projectId="p1" />);
		const add = await screen.findByRole("button", { name: "Add to Slack" });
		world.client.listSlackBots.mockResolvedValue({ bots: [{ ...bot, state: "creating" }] });
		await userEvent.click(add);
		expect(await screen.findByText(/^Adding to Slack/)).toBeInTheDocument();
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	it("says to link a computer that is not linked", async () => {
		world.slack = { orchestrators: [{ ...aria, computer: { label: "This computer", here: true, linked: false } }], loading: false };
		show(<SlackNeeded projectId="p1" />);
		expect(await screen.findByText(/^Turn on "Allow access from your devices"/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Add to Slack" })).toBeNull();
	});

	it.each([
		["Slack is off", () => { world.features = []; }],
		["it is someone else's", () => { world.slack = { orchestrators: [], loading: false }; }],
	])("shows nothing when %s", async (_why, set) => {
		set();
		const { container } = show(<SlackNeeded projectId="p1" />);
		await Promise.resolve();
		expect(container).toBeEmptyDOMElement();
	});
});

describe("SlackInvite", () => {
	it("stays away after Not now, for that orchestrator only", async () => {
		const first = show(<SlackInvite projectId="p1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
		expect(first.container).toBeEmptyDOMElement();
		first.unmount();
		const again = show(<SlackInvite projectId="p1" />);
		await waitFor(() => expect(world.client.listSlackBots).toHaveBeenCalledTimes(2));
		await Promise.resolve();
		expect(again.container).toBeEmptyDOMElement();
		again.unmount();
		world.slack = { orchestrators: [{ ...aria, name: "Nova", projectId: "p2", place: { projectId: "p2" } }], loading: false };
		show(<SlackInvite projectId="p2" />);
		expect(await screen.findByText("Use Nova in Slack")).toBeInTheDocument();
	});

	it("offers the way in once added, and is not there for a bot that already is", async () => {
		const first = show(<SlackInvite projectId="p1" />);
		const add = await screen.findByRole("button", { name: "Add to Slack" });
		world.client.listSlackBots.mockResolvedValue({ bots: [bot] });
		await userEvent.click(add);
		expect(await screen.findByRole("button", { name: "Open in Slack" })).toBeInTheDocument();
		first.unmount();
		const { container } = show(<SlackInvite projectId="p1" />);
		await waitFor(() => expect(world.client.getSlackConnection).toHaveBeenCalledTimes(2));
		await Promise.resolve();
		expect(container).toBeEmptyDOMElement();
	});
});
