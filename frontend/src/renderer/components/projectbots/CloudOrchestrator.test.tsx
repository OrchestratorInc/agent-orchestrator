import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { cloudEnsureChatResult, cloudProjectRepo, orchestratorTargetKey } from "../../hooks/useProjectBot";
import { createCloudCpClient } from "../../lib/cloud-cp";
import type { WorkspaceSummary } from "../../types/workspace";
import { CloudRepoPickerDialog, cloudRepoAccount, cloudRepoChoice } from "../bots/CloudRepoSources";
import { isProjectBotWorkspace, showsInV2 } from "./ProjectBotsSidebar";
import { orchestratorTargetOf } from "./ProjectBotView";

// A cloud project is an orchestrator in Orchestrator V2 the same way a local one
// is: the same screens, with only where it lives (the target) told apart.

const bot = { name: "Nova", color: "violet", setUp: true, nameSet: true };

function project(overrides: Partial<WorkspaceSummary>): WorkspaceSummary {
	return { id: "p1", name: "Nova", path: "", sessions: [], ...overrides } as WorkspaceSummary;
}

describe("cloud orchestrators", () => {
	it("shows a cloud project with an orchestrator identity as an orchestrator, never a standalone agent or a share", () => {
		expect(isProjectBotWorkspace(project({ kind: "cloud", cloudOrgId: "org-1", identity: bot }))).toBe(true);
		expect(isProjectBotWorkspace(project({ kind: "cloud", cloudOrgId: "org-1" }))).toBe(false);
		expect(isProjectBotWorkspace(project({ kind: "cloud", cloudOrgId: "org-1", identity: bot, standaloneAgent: true }))).toBe(false);
		expect(isProjectBotWorkspace(project({ kind: "cloud", cloudOrgId: "org-1", identity: bot, shared: { fromOrgName: "Other" } as WorkspaceSummary["shared"] }))).toBe(false);
		expect(isProjectBotWorkspace(project({ identity: bot }))).toBe(true);
	});

	it("shows a Cloud project its creator switched to V2 as V2 for everyone, whatever their own mode", () => {
		expect(showsInV2(project({ kind: "cloud", cloudOrchestratorMode: "v2" }), "v1")).toBe(true);
		expect(showsInV2(project({ kind: "cloud", cloudOrchestratorMode: "v1" }), "v1")).toBe(false);
		expect(showsInV2(project({ kind: "cloud", cloudOrchestratorMode: "v1" }), "v2")).toBe(true);
		expect(showsInV2(project({}), "v1")).toBe(false);
	});

	it("shows a whole project shared from another organization as an orchestrator once its creator switched it to V2", () => {
		const guest = { kind: "cloud", cloudOrgId: "org-1", identity: bot, shared: { wholeProject: {} } } as const;
		expect(isProjectBotWorkspace(project({ ...guest, cloudOrchestratorMode: "v2" }))).toBe(true);
		expect(isProjectBotWorkspace(project({ ...guest, cloudOrchestratorMode: "v1" }))).toBe(false);
		expect(isProjectBotWorkspace(project({ ...guest, cloudOrchestratorMode: "v2", shared: { sessions: { s1: {} } } }))).toBe(false);
	});

	it("targets the control plane for a cloud project and the daemon otherwise", () => {
		expect(orchestratorTargetOf(project({ kind: "cloud", cloudOrgId: "org-1" }))).toEqual({ cloudOrgId: "org-1" });
		expect(orchestratorTargetOf(project({}), "host-1")).toEqual({ hostId: "host-1" });
		expect(orchestratorTargetOf(undefined)).toEqual({ hostId: undefined });
		expect(orchestratorTargetKey({ cloudOrgId: "org-1" })).toBe("cloud:org-1");
		expect(orchestratorTargetKey({ hostId: "h" })).toBe("h");
		expect(orchestratorTargetKey({})).toBe("local");
	});

	it("reads cloud repos and ensure-chat answers in the shapes the screens already read", () => {
		expect(cloudProjectRepo({ name: "api", url: "https://github.com/acme/api", main: true })).toEqual({
			name: "api", relativePath: "api", repo: "https://github.com/acme/api", sourcePath: "https://github.com/acme/api", origin: "added",
		});
		const session = { id: "s1" } as NonNullable<Parameters<typeof cloudEnsureChatResult>[0]["session"]>;
		expect(cloudEnsureChatResult({ state: "ready", session })).toEqual({ state: "ready", session: { id: "s1" } });
		expect(cloudEnsureChatResult({ state: "failed", reason: "No chat", reasonCode: "chat_unsupported" })).toEqual({ state: "failed", reason: "No chat", reasonCode: "chat_unsupported" });
	});

	it("adds repos from every GitHub account the app is installed on to one orchestrator", async () => {
		expect(cloudRepoAccount(["https://github.com/Acme/api", "https://github.com/other/lib"])).toBe("acme");
		expect(cloudRepoAccount([])).toBeUndefined();
		const granted = [
			cloudRepoChoice({ githubRepositoryId: "1", name: "api", fullName: "acme/api", htmlUrl: "https://github.com/acme/api", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "", grantedAt: "" }),
			cloudRepoChoice({ githubRepositoryId: "2", name: "web", fullName: "acme/web", htmlUrl: "https://github.com/acme/web", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "", grantedAt: "" }),
			cloudRepoChoice({ githubRepositoryId: "3", name: "lib", fullName: "other/lib", htmlUrl: "https://github.com/other/lib", defaultBranch: "main", visibility: "public", isPrivate: false, isArchived: false, access: "", grantedAt: "" }),
		];
		const onAdd = vi.fn(async () => undefined);
		render(<CloudRepoPickerDialog open onOpenChange={() => undefined} granted={granted} existing={["https://github.com/acme/api"]} onAdd={onAdd} onGiveAccess={() => undefined} />);
		expect(screen.queryByText("acme/api")).toBeNull();
		const boxes = screen.getAllByRole("checkbox");
		expect(boxes).toHaveLength(2);
		for (const box of boxes) {
			expect(box).toBeEnabled();
			await userEvent.click(box);
		}
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(onAdd).toHaveBeenCalledWith(["https://github.com/acme/web", "https://github.com/other/lib"]);
	});

	it("holds Add while a picked repo would check out into the same folder as one the orchestrator has", async () => {
		const granted = [cloudRepoChoice({ githubRepositoryId: "4", name: "api", fullName: "globex/api", htmlUrl: "https://github.com/globex/api", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "", grantedAt: "" })];
		render(<CloudRepoPickerDialog open onOpenChange={() => undefined} granted={granted} existing={["https://github.com/acme/api"]} onAdd={vi.fn()} onGiveAccess={() => undefined} />);
		await userEvent.click(screen.getByRole("checkbox"));
		expect(screen.getByRole("alert")).toHaveTextContent("globex/api would check out into the same folder as another repository (api).");
		expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
	});

	it("lets Add retry the repos still to add after some of them saved", async () => {
		const choice = (fullName: string, id: string) => cloudRepoChoice({ githubRepositoryId: id, name: fullName.split("/")[1]!, fullName, htmlUrl: `https://github.com/${fullName}`, defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "", grantedAt: "" });
		const granted = [choice("acme/web", "2"), choice("other/lib", "3")];
		const onAdd = vi.fn().mockRejectedValueOnce(new Error("Couldn't add other/lib.")).mockResolvedValue(undefined);
		const dialog = (existing: string[]) => <CloudRepoPickerDialog open onOpenChange={() => undefined} granted={granted} existing={existing} onAdd={onAdd} onGiveAccess={() => undefined} />;
		const { rerender } = render(dialog(["https://github.com/acme/api"]));
		for (const box of screen.getAllByRole("checkbox")) await userEvent.click(box);
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add other/lib.");
		rerender(dialog(["https://github.com/acme/api", "https://github.com/acme/web"]));
		expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(onAdd).toHaveBeenCalledTimes(2);
	});

	it("calls the control plane's orchestrator routes", async () => {
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ project: { id: "p" }, repositories: [], state: "ready" }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.test", getToken: async () => "token", fetchImpl: fetchMock as unknown as typeof fetch });
		await client.createOrchestrator("org-1", { name: "Nova", color: "violet" });
		await client.setOrchestratorIdentity("org-1", "p1", { objective: "Ship" });
		await client.listProjectRepositories("org-1", "p1");
		await client.addProjectRepository("org-1", "p1", "42");
		await client.removeProjectRepository("org-1", "p1", "api");
		await client.ensureChatOrchestrator("org-1", "p1", { harness: "codex" });
		const calls = fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
		expect(calls).toEqual([
			"POST /api/cloud/v1/orgs/org-1/orchestrators",
			"PATCH /api/cloud/v1/orgs/org-1/projects/p1/identity",
			"GET /api/cloud/v1/orgs/org-1/projects/p1/repos",
			"POST /api/cloud/v1/orgs/org-1/projects/p1/repos",
			"DELETE /api/cloud/v1/orgs/org-1/projects/p1/repos/api",
			"POST /api/cloud/v1/orgs/org-1/projects/p1/orchestrator/ensure-chat",
		]);
	});
});
