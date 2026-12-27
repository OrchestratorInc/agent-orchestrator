// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserProfileViewState } from "../shared/browser-profiles";
import type { BrowserImportProgress, BrowserImportRequest } from "../shared/browser-profile-import";
import { BrowserProfileStore } from "./browser-profile-store";
import { registerBrowserProfileIpc, type BrowserProfileMenuItem } from "./browser-profile-ipc";

type Handler = (event: { sender: object }, ...args: unknown[]) => unknown;

const labels = {
	temporary: "Temporary",
	manage: "Manage profiles",
};

const tempDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
	const stateDir = await mkdtemp(path.join(os.tmpdir(), "ao-browser-profile-ipc-"));
	tempDirectories.push(stateDir);
	const store = new BrowserProfileStore({ stateDir });
	await store.load();
	const shell = { send: vi.fn() };
	const renderer = { getZoomFactor: vi.fn(() => 1), send: vi.fn(), isDestroyed: vi.fn(() => false) };
	const handlers = new Map<string, Handler>();
	const menuPopup = vi.fn();
	let menuItems: BrowserProfileMenuItem[] = [];
	let state: BrowserProfileViewState = { viewId: "1:worker-1", profileId: null, temporary: true };
	let switchInfo = { hasNavigated: false, agentActive: false };
	const host = {
		isRendererOwned: vi.fn((event: { sender: object }, viewId: string) => event.sender === renderer && viewId === state.viewId),
		getProfileState: vi.fn((viewId: string) => (viewId === state.viewId ? state : null)),
		getProfileSwitchInfo: vi.fn(() => switchInfo),
		switchProfile: vi.fn(async (_viewId: string, profileId: string | null) => {
			state = { viewId: state.viewId, profileId, temporary: profileId === null };
			return state;
		}),
		getProfileUsage: vi.fn((profileId: string) => state.profileId === profileId ? [{ viewId: state.viewId, sessionId: "worker-1", blocker: null }] : []),
		detachProfile: vi.fn(async (_profileId: string) => { state = { ...state, profileId: null, temporary: true }; }),
		isProfileLive: vi.fn((profileId: string) => state.profileId === profileId),
		clearProfileData: vi.fn(async () => undefined),
	};
	const ipcMain = {
		handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
		removeHandler: (channel: string) => handlers.delete(channel),
	};
	const importer = {
		discover: vi.fn(async () => ({ sources: [] })),
		import: vi.fn(async (request: BrowserImportRequest, onProgress: (progress: BrowserImportProgress) => void) => {
			onProgress({ requestId: request.requestId, phase: "reading", completed: 1, total: 1 });
			return { sourceName: "Chrome", entries: [] };
		}),
	};
	const profileHasSiteData = vi.fn(async (_profileId: string) => false);
	const ipc = registerBrowserProfileIpc({
		ipcMain: ipcMain as never,
		shellWebContents: shell as never,
		mainWindow: {},
		store,
		importer: importer as never,
		profileHasSiteData,
		host,
		buildMenu: (items) => {
			menuItems = items;
			return { popup: menuPopup };
		},
	});
	const invoke = (channel: string, sender: object, ...args: unknown[]) => handlers.get(channel)!({ sender }, ...args);
	return { host, importer, invoke, ipc, menuItems: () => menuItems, menuPopup, profileHasSiteData, renderer, shell, state: () => state, store };
}

describe("browser profile IPC", () => {
	it("reports a profile's site data to the shell only, and treats any doubt as signed in", async () => {
		const { invoke, profileHasSiteData, renderer, shell, store } = await setup();
		const profile = await store.createProfile("Work");

		expect(await invoke("browserProfiles:hasSiteData", shell, { id: profile.id })).toBe(false);
		expect(profileHasSiteData).toHaveBeenCalledWith(profile.id);

		expect(await invoke("browserProfiles:hasSiteData", renderer, { id: profile.id })).toBe(true);
		expect(await invoke("browserProfiles:hasSiteData", shell, { id: "00000000-0000-4000-8000-000000000000" })).toBe(true);
		profileHasSiteData.mockRejectedValueOnce(new Error("cookie store closed"));
		expect(await invoke("browserProfiles:hasSiteData", shell, { id: profile.id })).toBe(true);
		await expect(invoke("browserProfiles:hasSiteData", shell, { id: "../escape" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(profileHasSiteData).toHaveBeenCalledTimes(2);
	});

	it("rejects untrusted profile management and invalid renderer ownership", async () => {
		const { invoke, renderer, host } = await setup();

		expect(await invoke("browserProfiles:list", renderer)).toEqual({ profiles: [], defaultProfileId: null });
		await expect(invoke("browserProfiles:create", renderer, { name: "Work" })).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
		expect(await invoke("browser:profile:get", renderer, "2:other")).toEqual({
			viewId: "",
			profileId: null,
			temporary: true,
		});
		expect(await invoke("browser:profile:menu", renderer, { viewId: "2:other", bounds: {}, labels })).toBeUndefined();
		expect(() => invoke("browser:profile:menu", renderer, { viewId: "1:worker-1", bounds: {}, labels })).toThrow(
			"Browser profile menu bounds are invalid.",
		);
		expect(() => invoke("browser:profile:menu", renderer, {
			viewId: "1:worker-1",
			bounds: { x: 100_001, y: 0, width: 40, height: 20 },
			labels,
		})).toThrow("Browser profile menu bounds are invalid.");
		expect(host.switchProfile).not.toHaveBeenCalled();
	});

	it("builds a native menu with bounded coordinates and switches only through menu actions", async () => {
		const { invoke, renderer, store, menuItems: getMenuItems, menuPopup, host } = await setup();
		const profile = await store.createProfile("Work");
		renderer.getZoomFactor.mockReturnValue(1.5);

		await invoke("browser:profile:menu", renderer, {
			viewId: "1:worker-1",
			bounds: { x: 12.4, y: 34.6, width: 120, height: 28 },
			labels,
		});
		expect(getMenuItems().map((item) => item.label ?? item.type)).toEqual(["Temporary", "Work", "separator", "Manage profiles"]);
		expect(getMenuItems().slice(0, 2)).toEqual([
			expect.objectContaining({ type: "radio", checked: true, enabled: true }),
			expect.objectContaining({ type: "radio", checked: false, enabled: true }),
		]);
		expect(menuPopup).toHaveBeenCalledWith({ window: {}, x: 19, y: 94 });
		await getMenuItems()[1]!.click?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(host.switchProfile).toHaveBeenCalledWith("1:worker-1", profile.id);
		// The menu is native: opening it only builds/pops the menu and never changes
		// the browser view bounds or paints a renderer overlay over the page.
		expect(host.isRendererOwned).toHaveBeenCalledWith(expect.objectContaining({ sender: renderer }), "1:worker-1");
	});

	it("keeps a literal ampersand in profile names", async () => {
		const { invoke, renderer, store, menuItems: getMenuItems } = await setup();
		await store.createProfile("Work & Personal");

		await invoke("browser:profile:menu", renderer, { viewId: "1:worker-1", bounds: { x: 0, y: 0, width: 120, height: 28 }, labels });
		expect(getMenuItems()[1]?.label).toBe("Work && Personal");
	});

	it("switches profiles through the renderer-owned AO menu endpoint", async () => {
		const { invoke, renderer, store, host } = await setup();
		const profile = await store.createProfile("Work");

		await invoke("browser:profile:select", renderer, {
			viewId: "1:worker-1",
			profileId: profile.id,
		});

		expect(host.switchProfile).toHaveBeenCalledWith("1:worker-1", profile.id);
		expect(renderer.send).not.toHaveBeenCalled();
	});

	it("reports a failed switch instead of silently leaving the worker temporary", async () => {
		const { invoke, renderer, store, host, state } = await setup();
		const profile = await store.createProfile("Work");
		host.switchProfile.mockRejectedValueOnce(new Error("Profile storage is unavailable."));

		await invoke("browser:profile:select", renderer, {
			viewId: "1:worker-1",
			profileId: profile.id,
		});

		expect(state()).toMatchObject({ profileId: null, temporary: true });
		// The shell shows the failure in the app; there is no native error dialog.
		expect(renderer.send).toHaveBeenCalledWith("browser:profileSwitchFailed", {
			viewId: "1:worker-1",
			message: "Profile storage is unavailable.",
		});
	});

	it("asks the shell to confirm a switch on a loaded page and switches only once confirmed", async () => {
		const { invoke, renderer, store, host, state } = await setup();
		const profile = await store.createProfile("Work");
		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: true, agentActive: false });

		await invoke("browser:profile:select", renderer, { viewId: "1:worker-1", profileId: profile.id });
		expect(host.switchProfile).not.toHaveBeenCalled();
		expect(renderer.send).toHaveBeenCalledWith("browser:profileSwitchConfirm", {
			viewId: "1:worker-1",
			profileId: profile.id,
		});

		// Only a literal `true` counts as the user's confirmation.
		await invoke("browser:profile:select", renderer, { viewId: "1:worker-1", profileId: profile.id, confirmed: "yes" });
		expect(host.switchProfile).not.toHaveBeenCalled();

		await invoke("browser:profile:select", renderer, { viewId: "1:worker-1", profileId: profile.id, confirmed: true });
		expect(host.switchProfile).toHaveBeenCalledWith("1:worker-1", profile.id);
		expect(state()).toMatchObject({ profileId: profile.id, temporary: false });
	});

	it("refuses a confirmed switch once an agent is using the browser, and says why", async () => {
		const { invoke, renderer, store, host } = await setup();
		const profile = await store.createProfile("Work");
		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: true, agentActive: true });

		await invoke("browser:profile:select", renderer, { viewId: "1:worker-1", profileId: profile.id, confirmed: true });

		expect(host.switchProfile).not.toHaveBeenCalled();
		expect(renderer.send).toHaveBeenCalledWith("browser:profileSwitchFailed", {
			viewId: "1:worker-1",
			message: "An agent is using this browser.",
			reason: "agent-active",
		});
	});

	it("stays quiet for an unconfirmed selection while an agent is using the browser", async () => {
		const { invoke, renderer, store, host } = await setup();
		const profile = await store.createProfile("Work");
		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: true, agentActive: true });

		await invoke("browser:profile:select", renderer, { viewId: "1:worker-1", profileId: profile.id });

		// The menus already show switching as disabled; nothing was confirmed.
		expect(host.switchProfile).not.toHaveBeenCalled();
		expect(renderer.send).not.toHaveBeenCalled();
	});

	it("requires confirmation for a loaded page and refuses switching during agent activity", async () => {
		const { invoke, renderer, store, host, menuItems: getMenuItems } = await setup();
		const profile = await store.createProfile("Work");
		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: true, agentActive: false });
		await invoke("browser:profile:menu", renderer, {
			viewId: "1:worker-1",
			bounds: { x: 1, y: 1, width: 40, height: 20 },
			labels,
		});
		await getMenuItems().find((item) => item.label === profile.name)!.click?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(renderer.send).toHaveBeenCalledWith("browser:profileSwitchConfirm", {
			viewId: "1:worker-1",
			profileId: profile.id,
		});
		expect(host.switchProfile).not.toHaveBeenCalled();

		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: false, agentActive: true });
		await invoke("browser:profile:menu", renderer, {
			viewId: "1:worker-1",
			bounds: { x: 1, y: 1, width: 40, height: 20 },
			labels,
		});
		expect(getMenuItems().slice(0, 2).every((item) => item.enabled === false)).toBe(true);
		await getMenuItems().find((item) => item.label === profile.name)!.click?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(host.switchProfile).not.toHaveBeenCalled();
	});

	it("drops a switch prompt for a renderer that has gone away", async () => {
		const { invoke, renderer, store, host, menuItems: getMenuItems } = await setup();
		const profile = await store.createProfile("Work");
		host.getProfileSwitchInfo.mockReturnValue({ hasNavigated: true, agentActive: false });
		await invoke("browser:profile:menu", renderer, {
			viewId: "1:worker-1",
			bounds: { x: 1, y: 1, width: 40, height: 20 },
			labels,
		});
		renderer.isDestroyed.mockReturnValue(true);

		await getMenuItems().find((item) => item.label === profile.name)!.click?.();
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect(renderer.send).not.toHaveBeenCalled();
		expect(host.switchProfile).not.toHaveBeenCalled();
	});

	it("keeps clear guarded but switches live browsers before deleting on confirmation", async () => {
		const { invoke, shell, store, host, state } = await setup();
		const profile = await store.createProfile("Work");
		state().profileId = profile.id;
		await expect(invoke("browserProfiles:clear", shell, { id: profile.id })).rejects.toMatchObject({ code: "BROWSER_PROFILE_ACTIVE" });
		expect(await invoke("browserProfiles:usage", shell, { id: profile.id })).toEqual({ sessions: [{ viewId: state().viewId, sessionId: "worker-1", blocker: null }] });
		expect(await invoke("browserProfiles:delete", shell, { id: profile.id, confirmedViewIds: [state().viewId] })).toEqual({});
		expect(host.detachProfile).toHaveBeenCalledWith(profile.id);
		expect(host.clearProfileData).toHaveBeenCalledWith(profile.id);
		expect(host.detachProfile.mock.invocationCallOrder[0]).toBeLessThan(host.clearProfileData.mock.invocationCallOrder[0]!);
		expect(store.getProfile(profile.id)).toBeUndefined();
	});

	it("requires fresh confirmation when another browser joins and rejects untrusted deletion", async () => {
		const { invoke, shell, renderer, store, host, state } = await setup();
		const profile = await store.createProfile("Work");
		state().profileId = profile.id;
		expect(await invoke("browserProfiles:delete", renderer, { id: profile.id, confirmedViewIds: [] })).toMatchObject({ error: expect.stringContaining("denied") });
		expect(await invoke("browserProfiles:usage", renderer, { id: profile.id })).toMatchObject({ sessions: [], error: expect.any(String) });
		expect(await invoke("browserProfiles:delete", shell, { id: profile.id, confirmedViewIds: [] })).toMatchObject({ error: expect.stringContaining("sessions changed") });
		expect(host.detachProfile).not.toHaveBeenCalled();
		expect(host.clearProfileData).not.toHaveBeenCalled();
		expect(store.getProfile(profile.id)).toBeDefined();
	});

	it("reserves the profile during switching and retains it when switching fails", async () => {
		const { invoke, shell, store, host, state } = await setup();
		const profile = await store.createProfile("Work");
		state().profileId = profile.id;
		host.detachProfile.mockImplementationOnce(async () => {
			expect(store.isProfileOperationInProgress(profile.id)).toBe(true);
			throw Object.assign(new Error("Wait for browser activity in worker-1."), { code: "BROWSER_PROFILE_ACTIVE" });
		});
		expect(await invoke("browserProfiles:delete", shell, { id: profile.id, confirmedViewIds: [state().viewId] })).toEqual({ error: "Wait for browser activity in worker-1." });
		expect(host.clearProfileData).not.toHaveBeenCalled();
		expect(store.getProfile(profile.id)).toBeDefined();
		expect(store.isProfileOperationInProgress(profile.id)).toBe(false);
	});

	it("does not expose raw storage errors or delete the registry after cleanup fails", async () => {
		const { invoke, shell, store, host } = await setup();
		const profile = await store.createProfile("Work");
		host.clearProfileData.mockRejectedValueOnce(new Error("secret/path: disk error"));
		const result = await invoke("browserProfiles:delete", shell, { id: profile.id, confirmedViewIds: [] });
		expect(result).toMatchObject({ error: expect.stringContaining("Could not finish deleting") });
		expect(JSON.stringify(result)).not.toContain("secret/path");
		expect(store.getProfile(profile.id)).toBeDefined();
	});

	it("allows import only from the trusted shell and forwards scoped progress", async () => {
		const { importer, invoke, renderer, shell } = await setup();
		const request = {
			requestId: "11111111-1111-4111-8111-111111111111",
			sourceId: "a".repeat(32),
			profileIds: ["b".repeat(32)],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Imported" },
		};

		expect(await invoke("browserProfiles:import:discover", renderer)).toEqual({ sources: [] });
		await expect(invoke("browserProfiles:import:start", renderer, request)).rejects.toThrow("Untrusted");
		expect(importer.discover).not.toHaveBeenCalled();
		expect(importer.import).not.toHaveBeenCalled();

		await expect(invoke("browserProfiles:import:discover", shell)).resolves.toEqual({ sources: [] });
		await expect(invoke("browserProfiles:import:start", shell, request)).resolves.toEqual({
			sourceName: "Chrome",
			entries: [],
		});
		expect(importer.import).toHaveBeenCalledWith(request, expect.any(Function));
		expect(shell.send).toHaveBeenCalledWith("browserProfiles:import:progress", {
			requestId: request.requestId,
			phase: "reading",
			completed: 1,
			total: 1,
		});
	});

	it("disposes every registered handler", async () => {
		const { invoke, ipc, renderer } = await setup();
		await invoke("browserProfiles:list", renderer);
		ipc.dispose();
		expect(() => invoke("browserProfiles:list", renderer)).toThrow();
	});
});
