import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("./api-client", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-client")>()), apiClient: { POST: post } }));
const directory = vi.hoisted(() => ({ hosts: [] as { hostId: string; label: string }[] }));
const save = vi.hoisted(() => vi.fn(async (_url: string, _host: unknown) => undefined));
vi.mock("./account-remote-hosts", () => ({ readAccountHostDirectory: async () => directory, saveSyncOnlyHost: save }));
vi.mock("./bridge", () => ({ aoBridge: { remotes: { computerName: async () => "Studio" } } }));

import { linkProject, nudgeProjectSync, useWantedLinks, type WantedLink } from "./project-links";

const link: WantedLink = { projectId: "ops", cloudProjectId: "twin", orgId: "org", accountId: "me" };
const cloud = { linkProjectComputer: vi.fn(async () => ({})) };
const run = (over: Partial<WantedLink> = {}) => linkProject(cloud as unknown as Parameters<typeof linkProject>[0], "https://cp", { ...link, ...over });
const CONNECT = "/api/v1/linked-projects/connect";
const NUDGE = "/api/v1/projects/sync-nudge";

beforeEach(() => {
	post.mockReset().mockImplementation(async (route: string) => (route === CONNECT ? { data: { hostId: "me-host", token: "tok", hostKey: "key", remoteAccess: false } } : {}));
	save.mockClear();
	cloud.linkProjectComputer.mockReset().mockResolvedValue({});
	directory.hosts = [];
	localStorage.clear();
	useWantedLinks.setState({ wanted: [] });
});

describe("linkProject", () => {
	it("gets a credential, lists the computer for syncing only, links both projects, then syncs", async () => {
		await run();
		expect(post).toHaveBeenCalledWith(CONNECT, expect.objectContaining({ body: { accountId: "me" } }));
		expect(save).toHaveBeenCalledWith("https://cp", { hostId: "me-host", label: "Studio", token: "tok", hostKey: "key" });
		expect(cloud.linkProjectComputer).toHaveBeenCalledTimes(1);
		expect(cloud.linkProjectComputer.mock.calls[0].slice(0, 4)).toEqual(["org", "twin", "me-host", { localProjectId: "ops", ownWorkers: true }]);
		expect(post.mock.calls.at(-1)?.[0]).toBe(NUDGE);
	});

	it("keeps the name the account gave this computer", async () => {
		directory.hosts = [{ hostId: "me-host", label: "Office" }];
		await run();
		expect(save.mock.calls[0][1]).toMatchObject({ label: "Office" });
	});

	it("also links a remote host's project", async () => {
		await run({ host: { hostId: "far", projectId: "ops-far" } });
		expect(cloud.linkProjectComputer.mock.calls.map((call: unknown[]) => call[2])).toEqual(["me-host", "far"]);
	});

	it("makes one link for two asks at the same time, and another for a later one", async () => {
		await Promise.all([run(), run()]);
		expect(cloud.linkProjectComputer).toHaveBeenCalledTimes(1);
		await run();
		expect(cloud.linkProjectComputer).toHaveBeenCalledTimes(2);
	});

	it("links nothing when this computer refuses, and keeps the status to tell a refusal from an outage", async () => {
		post.mockResolvedValue({ error: { code: "HELD_BY_OTHER_ACCOUNT", message: "Another account" }, response: { status: 409 } });
		await expect(run()).rejects.toMatchObject({ status: 409 });
		expect(save).not.toHaveBeenCalled();
		expect(cloud.linkProjectComputer).not.toHaveBeenCalled();
	});
});

describe("useWantedLinks", () => {
	it("keeps each link once, past a restart, until it is made", () => {
		const { want, settle } = useWantedLinks.getState();
		want(link);
		want({ ...link });
		want({ ...link, host: { hostId: "far", projectId: "ops-far" } });
		expect(useWantedLinks.getState().wanted).toHaveLength(2);
		expect(JSON.parse(localStorage.getItem("ao.projectLinks.wanted.v1") ?? "[]")).toHaveLength(2);
		settle(link);
		expect(useWantedLinks.getState().wanted).toEqual([{ ...link, host: { hostId: "far", projectId: "ops-far" } }]);
	});
});

describe("nudgeProjectSync", () => {
	it("makes calls during one into a single one after it", async () => {
		let release!: () => void;
		post.mockReset().mockImplementationOnce(() => new Promise<object>((resolve) => { release = () => resolve({}); })).mockResolvedValue({});
		const first = nudgeProjectSync();
		void nudgeProjectSync();
		void nudgeProjectSync();
		release();
		await first;
		expect(post).toHaveBeenCalledTimes(2);
	});

	it("goes on after a failed one", async () => {
		post.mockReset().mockRejectedValueOnce(new Error("down")).mockResolvedValue({});
		await nudgeProjectSync();
		await nudgeProjectSync();
		expect(post).toHaveBeenCalledTimes(2);
	});
});
