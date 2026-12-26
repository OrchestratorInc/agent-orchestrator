import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpProject } from "../lib/cloud-cp/types";

const { cloud } = vi.hoisted(() => ({ cloud: { projects: [] as unknown[], calls: [] as string[], release: undefined as undefined | ((error?: Error) => void) } }));

const { web } = vi.hoisted(() => ({ web: { on: false } }));
vi.mock("../lib/web-app", () => ({ get isWebApp() { return web.on; }, isPhoneWebPage: () => false }));
vi.mock("./useWorkspaceQuery", () => ({
	cloudProjectsQueryKey: ["cloud-projects"],
	useCloudProjectsQuery: () => ({ refetch: async () => ({ data: cloud.projects }) }),
}));
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({
		ready: true,
		client: {
			me: async () => ({ user: { id: "me" } }),
			getProject: async (_org: string, id: string) => ({ project: (cloud.projects as CloudCpProject[]).find((project) => project.id === id) }),
			setOrchestratorMode: async (_org: string, id: string, mode: string) => {
				if (mode === "v2") await new Promise<void>((resolve, reject) => { cloud.release = (error) => (error ? reject(error) : resolve()); });
				cloud.calls.push(`${id}:${mode}`);
				cloud.projects = (cloud.projects as CloudCpProject[]).map((project) => (project.id === id ? { ...project, orchestratorMode: mode } : project));
			},
		},
	}),
}));

import { CloudCpError } from "../lib/cloud-cp/errors";
import { settingsQueryKey } from "./useSettings";
import { useUiStore } from "../stores/ui-store";
import { cloudProjectsToSwitch, useSwitchMyCloudProjects, useSwitchOpenedCloudProjectToV2 } from "./useCloudOrchestratorMode";

const project = (id: string, over: Partial<CloudCpProject> = {}) => ({ id, orgId: "org", orchestratorMode: "v1", createdByUserId: "me", ...over }) as CloudCpProject;

describe("switching my Cloud projects", () => {
	beforeEach(() => {
		cloud.calls = [];
		cloud.projects = [project("mine")];
		cloud.release = undefined;
		useUiStore.setState({ globalToasts: [], globalToast: null });
	});

	const client = new QueryClient();
	const mount = () => renderHook(() => useSwitchMyCloudProjects(), {
		wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
	});

	it("takes only the projects this person made, with a mode, that run the other one", () => {
		const projects = [project("mine"), project("already", { orchestratorMode: "v2" }), project("theirs", { createdByUserId: "other" }), project("old", { orchestratorMode: undefined }), project("unknown", { createdByUserId: undefined })];
		expect(cloudProjectsToSwitch(projects, "me", "v2").map((item) => item.id)).toEqual(["mine"]);
		expect(cloudProjectsToSwitch(projects, "", "v2")).toEqual([]);
	});

	it("lands the latest switch when Settings is closed and reopened while the first still saves", async () => {
		const first = mount();
		act(() => first.result.current("v2"));
		await vi.waitFor(() => expect(cloud.release).toBeDefined());
		first.unmount();
		const second = mount();
		act(() => second.result.current("v1"));
		await act(async () => cloud.release?.());
		await vi.waitFor(() => expect(cloud.calls).toEqual(["mine:v2", "mine:v1"]));
	});

	it("says so when a project did not switch, even with Settings closed", async () => {
		const { result, unmount } = mount();
		act(() => result.current("v2"));
		await vi.waitFor(() => expect(cloud.release).toBeDefined());
		unmount();
		await act(async () => cloud.release?.(new Error("refused")));
		await vi.waitFor(() => expect(useUiStore.getState().globalToasts).toHaveLength(1));
	});

	describe("as its creator opens one in V2", () => {
		const open = () => renderHook(() => useSwitchOpenedCloudProjectToV2(), {
			wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
		});
		beforeEach(() => client.setQueryData(settingsQueryKey, { orchestratorMode: "v2" }));

		it("ends on V1 when the desktop goes back to V1 while the opening still saves", async () => {
			const { result } = open();
			act(() => void result.current("org", "mine"));
			await vi.waitFor(() => expect(cloud.release).toBeDefined());
			client.setQueryData(settingsQueryKey, { orchestratorMode: "v1" });
			const settings = mount();
			act(() => settings.result.current("v1"));
			await act(async () => cloud.release?.());
			await vi.waitFor(() => expect(cloud.calls).toEqual(["mine:v2", "mine:v1"]));
		});

		it("leaves someone else's project alone, even for an admin the control plane would let switch it", async () => {
			cloud.projects = [project("theirs", { createdByUserId: "other" })];
			const { result } = open();
			await act(() => result.current("org", "theirs"));
			expect(cloud.calls).toEqual([]);
			expect(cloud.release).toBeUndefined();
		});

		it("never switches a project opened in the web app, which only shows V2", async () => {
			web.on = true;
			try {
				const { result } = open();
				act(() => void result.current("org", "mine"));
				await new Promise((resolve) => setTimeout(resolve, 20));
				expect(cloud.release).toBeUndefined();
				expect(cloud.calls).toEqual([]);
			} finally {
				web.on = false;
			}
		});

		it("does nothing once the desktop is back on V1", async () => {
			client.setQueryData(settingsQueryKey, { orchestratorMode: "v1" });
			const { result } = open();
			await act(() => result.current("org", "mine"));
			expect(cloud.calls).toEqual([]);
		});

		it.each([
			["says so when it switched it for everyone in it", undefined, 1],
			["says so when it failed, and still lets the chat open", new Error("offline"), 1],
			["says nothing to someone who did not make the project", new CloudCpError("refused", { status: 403, code: "project_creator_required" }), 0],
		])("%s", async (_name, error, toasts) => {
			const { result } = open();
			let opened: Promise<void> | undefined;
			act(() => { opened = result.current("org", "mine"); });
			await vi.waitFor(() => expect(cloud.release).toBeDefined());
			await act(async () => { cloud.release?.(error); await opened; });
			expect(useUiStore.getState().globalToasts).toHaveLength(toasts);
		});
	});
});
