import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudSkillsPageContext, CloudSkillsRows } from "./CloudSkillsSettings";

const DEVICE = "a".repeat(32);
const mocks = vi.hoisted(() => ({
	client: { listPersonalSkills: vi.fn(), putPersonalSkillSettings: vi.fn(), deletePersonalSkill: vi.fn() },
	org: { id: "team-1", displayName: "Acme", kind: "team" } as { id: string; displayName: string; kind: string } | undefined,
	get: vi.fn(),
}));

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp", userId: "u1" }) }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: mocks.org }) }));
vi.mock("../../hooks/useSyncPersonalSkillsToCloud", () => ({
	cloudSkillSyncQueryKey: ["cloud-skills-sync"],
	cloudSkillLibraryQueryKey: ["cloud-skill-library"],
	useSyncPersonalSkillsToCloud: () => ({ data: { enabled: true, device: "a".repeat(32), skipped: [{ folder: "_x", reason: "folder" }] } }),
}));
vi.mock("../../lib/api-client", () => ({ apiClient: { GET: (...args: unknown[]) => mocks.get(...args) } }));

function library(enabled: boolean) {
	return {
		enabled, orgIds: [], preloadCount: 15, usedBytes: 1 << 20, limitBytes: 15 << 20, maxSkills: 200,
		skills: [
			{ folder: "mine", name: "mine", description: "", source: "laptop", device: DEVICE, hash: "h", bytes: 1, files: 1 },
			{ folder: "saved", name: "saved", description: "", source: "cloud", device: null, hash: "i", bytes: 1, files: 1 },
		],
	};
}

function renderRows(open = vi.fn()) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<CloudSkillsPageContext.Provider value={{ open, returning: false }}>
				<CloudSkillsRows />
			</CloudSkillsPageContext.Provider>
		</QueryClientProvider>,
	);
	return open;
}

describe("CloudSkillsRows", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.org = { id: "team-1", displayName: "Acme", kind: "team" };
		mocks.get.mockResolvedValue({ data: { device: DEVICE, skills: [], unreadable: [] } });
	});

	it("asks before uploading anything and turns Cloud skills on", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue({ ...library(false), skills: [] });
		mocks.client.putPersonalSkillSettings.mockResolvedValue(library(true));
		renderRows();
		const toggle = await screen.findByRole("switch", { name: "Use my skills in Cloud" });
		expect(toggle).not.toBeChecked();
		expect(screen.queryByRole("switch", { name: "Also use them in Acme" })).toBeNull();
		expect(screen.getByRole("button", { name: /Check all skills/ })).toHaveTextContent("0 skills");
		await userEvent.click(toggle);
		await waitFor(() => expect(mocks.client.putPersonalSkillSettings).toHaveBeenCalledWith({ enabled: true }));
	});

	it("opens the skills page from one row instead of listing every skill, and opts a team in", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library(true));
		mocks.client.putPersonalSkillSettings.mockResolvedValue(library(true));
		const open = renderRows();
		const row = await screen.findByRole("button", { name: /Check all skills/ });
		expect(row).toHaveTextContent("2 skills");
		expect(screen.queryByText("From this computer")).toBeNull();
		expect(screen.queryByText(/rename the folder/)).toBeNull();
		await userEvent.click(row);
		expect(open).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("switch", { name: "Also use them in Acme" }));
		await waitFor(() => expect(mocks.client.putPersonalSkillSettings).toHaveBeenCalledWith({ orgIds: ["team-1"] }));
	});

	it("removes this computer's uploads when turned off", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library(true));
		mocks.client.putPersonalSkillSettings.mockResolvedValue(library(false));
		mocks.client.deletePersonalSkill.mockResolvedValue(undefined);
		renderRows();
		await userEvent.click(await screen.findByRole("switch", { name: "Use my skills in Cloud" }));
		await waitFor(() => expect(mocks.client.putPersonalSkillSettings).toHaveBeenCalledWith({ enabled: false }));
		expect(mocks.client.deletePersonalSkill.mock.calls).toEqual([["mine", { source: "laptop", device: DEVICE }]]);
	});
});
