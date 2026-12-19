import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpProject } from "../lib/cloud-cp/types";

const { cloud } = vi.hoisted(() => ({ cloud: { projects: [] as unknown[], calls: [] as string[], release: undefined as undefined | ((error?: Error) => void) } }));

vi.mock("./useWorkspaceQuery", () => ({
	cloudProjectsQueryKey: ["cloud-projects"],
	useCloudProjectsQuery: () => ({ refetch: async () => ({ data: cloud.projects }) }),
}));
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({
		ready: true,
		client: {
			me: async () => ({ user: { id: "me" } }),
			setOrchestratorMode: async (_org: string, id: string, mode: string) => {
				if (mode === "v2") await new Promise<void>((resolve, reject) => { cloud.release = (error) => (error ? reject(error) : resolve()); });
				cloud.calls.push(`${id}:${mode}`);
				cloud.projects = (cloud.projects as CloudCpProject[]).map((project) => (project.id === id ? { ...project, orchestratorMode: mode } : project));
			},
		},
	}),
}));

import { useUiStore } from "../stores/ui-store";
import { cloudProjectsToSwitch, useSwitchMyCloudProjects } from "./useCloudOrchestratorMode";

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
});
