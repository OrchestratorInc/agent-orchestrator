import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpProject } from "../lib/cloud-cp/types";

const { cloud } = vi.hoisted(() => ({ cloud: { projects: [] as unknown[], calls: [] as string[], release: undefined as undefined | (() => void) } }));

vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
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
				if (mode === "v2") await new Promise<void>((resolve) => { cloud.release = resolve; });
				cloud.calls.push(`${id}:${mode}`);
				cloud.projects = (cloud.projects as CloudCpProject[]).map((project) => (project.id === id ? { ...project, orchestratorMode: mode } : project));
			},
		},
	}),
}));

import { cloudProjectsToSwitch, useSwitchMyCloudProjects } from "./useCloudOrchestratorMode";

const project = (id: string, over: Partial<CloudCpProject> = {}) => ({ id, orgId: "org", orchestratorMode: "v1", createdByUserId: "me", ...over }) as CloudCpProject;

describe("switching my Cloud projects", () => {
	beforeEach(() => {
		cloud.calls = [];
		cloud.projects = [project("mine")];
	});

	it("takes only the projects this person made, with a mode, that run the other one", () => {
		const projects = [project("mine"), project("already", { orchestratorMode: "v2" }), project("theirs", { createdByUserId: "other" }), project("old", { orchestratorMode: undefined }), project("unknown", { createdByUserId: undefined })];
		expect(cloudProjectsToSwitch(projects, "me", "v2").map((item) => item.id)).toEqual(["mine"]);
		expect(cloudProjectsToSwitch(projects, "", "v2")).toEqual([]);
	});

	it("lands the latest switch when one is made while the first still saves", async () => {
		const { result } = renderHook(() => useSwitchMyCloudProjects());
		await act(async () => {
			const on = result.current.switchMine("v2");
			const off = result.current.switchMine("v1");
			await vi.waitFor(() => expect(cloud.release).toBeDefined());
			cloud.release?.();
			await Promise.all([on, off]);
		});
		expect(cloud.calls).toEqual(["mine:v2", "mine:v1"]);
	});
});
