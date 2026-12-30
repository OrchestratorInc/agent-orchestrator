import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { TooltipProvider } from "../ui/tooltip";
import { addRefusal, CloudSkillsPage, matchesSkill } from "./CloudSkillsPage";

const DEVICE = "a".repeat(32);
const MB = 1 << 20;
const mocks = vi.hoisted(() => ({
	client: { listPersonalSkills: vi.fn(), deletePersonalSkill: vi.fn() },
	post: vi.fn(),
	upload: vi.fn(),
	chooseDirectory: vi.fn(),
	skipped: [] as { folder: string; reason: string; message?: string }[],
}));

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp", userId: "u1" }) }));
vi.mock("../../hooks/useSyncPersonalSkillsToCloud", () => ({
	SKILL_FOLDER: /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/,
	cloudSkillSyncQueryKey: ["cloud-skills-sync"],
	cloudSkillLibraryQueryKey: ["cloud-skill-library"],
	useSyncPersonalSkillsToCloud: () => ({ data: { enabled: true, device: "a".repeat(32), skipped: mocks.skipped } }),
}));
vi.mock("../../lib/api-client", () => ({ apiClient: { POST: (...args: unknown[]) => mocks.post(...args) } }));
vi.mock("../../lib/cloud-personal-skills", async (importActual) => ({
	...(await importActual<typeof import("../../lib/cloud-personal-skills")>()),
	uploadCloudPersonalSkill: (...args: unknown[]) => mocks.upload(...args),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectory: (...args: unknown[]) => mocks.chooseDirectory(...args), chooseZipFile: async () => null } } }));

function skill(folder: string, source: "laptop" | "cloud", extra: Partial<{ name: string; description: string; device: string | null }> = {}) {
	return { folder, name: folder, description: "", source, device: source === "laptop" ? DEVICE : null, hash: "h", bytes: 1, files: 1, ...extra };
}

function library(skills: ReturnType<typeof skill>[]) {
	return { enabled: true, orgIds: [], preloadCount: 15, usedBytes: MB, limitBytes: 15 * MB, maxSkills: 200, skills };
}

function renderPage(onBack = vi.fn()) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<CloudSkillsPage onBack={onBack} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return onBack;
}

function packed(folder: string, bytes: number) {
	const headers = new Headers({ "X-AO-Skill-SHA256": "f".repeat(64), "X-AO-Skill-Folder": folder });
	return { data: new ArrayBuffer(bytes), response: new Response(null, { headers }) };
}

describe("addRefusal", () => {
	const t = appI18n.getFixedT("en");
	const base = library([skill("mine", "laptop"), skill("saved", "cloud")]);

	it("applies the control plane's folder, source, size, count and room rules", () => {
		expect(addRefusal(t, { folder: "_bad", bytes: 1 }, base)).toMatch(/_bad: rename the folder/);
		expect(addRefusal(t, { folder: "mine", bytes: 1 }, base)).toMatch(/already in Cloud from a computer/);
		expect(addRefusal(t, { folder: "big", bytes: 16 * MB }, base)).toBe("big is 16.0 MB packed. A skill can be at most 15.0 MB.");
		expect(addRefusal(t, { folder: "new", bytes: 15 * MB }, base)).toMatch(/needs 15.0 MB and your Cloud skills have 14.0 MB left/);
		expect(addRefusal(t, { folder: "new", bytes: 1 }, { ...base, maxSkills: 2 })).toMatch(/full at 2 skills/);
		expect(addRefusal(t, { folder: "saved", bytes: 1 }, { ...base, maxSkills: 2 })).toBeNull();
		const nearlyFull = { ...base, usedBytes: 14 * MB, skills: [skill("saved", "cloud", {}), skill("mine", "laptop")].map((one) => ({ ...one, bytes: MB })) };
		expect(addRefusal(t, { folder: "saved", bytes: 4 * MB }, nearlyFull)).toMatch(/needs 4.0 MB and your Cloud skills have 2.0 MB left/);
		expect(addRefusal(t, { folder: "saved", bytes: 2 * MB }, nearlyFull)).toBeNull();
		expect(addRefusal(t, { folder: "new skill.v2", bytes: 1 }, base)).toBeNull();
	});
});

describe("matchesSkill", () => {
	it("matches name, folder and description without case", () => {
		const one = { name: "Release notes", folder: "release-notes", description: "Writes the changelog" };
		expect(matchesSkill(one, "")).toBe(true);
		expect(matchesSkill(one, "RELEASE")).toBe(true);
		expect(matchesSkill(one, "changelog")).toBe(true);
		expect(matchesSkill(one, "deploy")).toBe(false);
	});
});

describe("CloudSkillsPage", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		mocks.skipped = [];
	});

	it("lists each skill with where it came from, filters by search and goes back", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([
			skill("mine", "laptop", { name: "Mine", description: "Triage bugs" }),
			skill("other", "laptop", { device: "b".repeat(32) }),
			skill("saved", "cloud", { name: "Saved", description: "Draft release notes" }),
		]));
		const onBack = renderPage();
		expect(await screen.findByRole("heading", { name: "Skills" })).toBeInTheDocument();
		expect(await screen.findByText("1.0 of 15.0 MB used")).toBeInTheDocument();
		const rows = () => document.querySelectorAll("[data-cloud-skill]");
		expect(rows()).toHaveLength(3);
		expect(within(rows()[0] as HTMLElement).getByText("From this computer")).toBeInTheDocument();
		expect(within(rows()[0] as HTMLElement).getByText("Triage bugs")).toBeInTheDocument();
		expect(within(rows()[1] as HTMLElement).getByText("From another computer")).toBeInTheDocument();
		expect(within(rows()[2] as HTMLElement).getByText("Added in Cloud")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Remove Mine" })).toBeNull();

		await userEvent.type(screen.getByRole("searchbox", { name: "Search skills" }), "release");
		expect(rows()).toHaveLength(1);
		expect(screen.getByText("Saved")).toBeInTheDocument();
		await userEvent.clear(screen.getByRole("searchbox", { name: "Search skills" }));
		await userEvent.type(screen.getByRole("searchbox", { name: "Search skills" }), "nothing");
		expect(screen.getByText("No skills match your search.")).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "General" }));
		expect(onBack).toHaveBeenCalledOnce();
	});

	it("shows No skills when the library is empty, and the skills left out and why", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([]));
		mocks.skipped = [
			{ folder: "_x", reason: "folder" },
			{ folder: "huge", reason: "unreadable", message: "assets/model.bin takes the skill over the limit of 32 MB" },
		];
		renderPage();
		expect(await screen.findByText("No skills")).toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Not uploaded" })).toBeInTheDocument();
		const skipped = document.querySelector('[data-cloud-skill-skipped="huge"]') as HTMLElement;
		expect(within(skipped).getByText("assets/model.bin takes the skill over the limit of 32 MB. Its Cloud copy is kept.")).toBeInTheDocument();
		expect(within(document.querySelector('[data-cloud-skill-skipped="_x"]') as HTMLElement).getByText(/Rename the folder/)).toBeInTheDocument();
	});

	it("says sessions don't get the skills while Use my skills in Cloud is off", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue({ ...library([skill("saved", "cloud")]), enabled: false });
		renderPage();
		expect(await screen.findByText(/is off, so your Cloud sessions don't get these skills yet/)).toBeInTheDocument();
		expect(document.querySelectorAll("[data-cloud-skill]")).toHaveLength(1);
	});

	it("removes a skill only after confirming", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([skill("saved", "cloud", { name: "Saved" })]));
		mocks.client.deletePersonalSkill.mockResolvedValue(undefined);
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Remove Saved" }));
		expect(mocks.client.deletePersonalSkill).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Remove Saved?")).toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.client.deletePersonalSkill).toHaveBeenCalledWith("saved"));
	});

	it("adds a chosen folder as a skill added in Cloud", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([]));
		mocks.chooseDirectory.mockResolvedValue("/home/me/skills/triage");
		mocks.post.mockResolvedValue(packed("triage", 2048));
		mocks.upload.mockResolvedValue(undefined);
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Add a skill" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Choose a folder" }));
		await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
		expect(mocks.post).toHaveBeenCalledWith("/api/v1/settings/cloud-skills/pack", { body: { path: "/home/me/skills/triage" }, parseAs: "arrayBuffer", signal: expect.any(AbortSignal) });
		const [baseUrl, folder, origin, bundle, sha, signal, account] = mocks.upload.mock.calls[0];
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(account).toBe("u1");
		expect([baseUrl, folder, origin, (bundle as Uint8Array).byteLength, sha]).toEqual(["https://cp", "triage", { source: "cloud" }, 2048, "f".repeat(64)]);
	});

	it("does not upload a skill packed after the page has closed", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([]));
		mocks.chooseDirectory.mockResolvedValue("/home/me/skills/triage");
		let finishPack: (value: ReturnType<typeof packed>) => void = () => {};
		mocks.post.mockReturnValue(new Promise((resolve) => { finishPack = resolve; }));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { unmount } = render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<CloudSkillsPage onBack={vi.fn()} />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		await userEvent.click(await screen.findByRole("button", { name: "Add a skill" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Choose a folder" }));
		await waitFor(() => expect(mocks.post).toHaveBeenCalledOnce());
		expect(mocks.post.mock.calls[0][1].signal.aborted).toBe(false);
		unmount();
		expect(mocks.post.mock.calls[0][1].signal.aborted).toBe(true);
		finishPack(packed("triage", 10));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(mocks.upload).not.toHaveBeenCalled();
	});

	it("says inline why a chosen skill cannot be added, without uploading", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([skill("triage", "laptop")]));
		mocks.chooseDirectory.mockResolvedValue("/home/me/triage");
		mocks.post.mockResolvedValue(packed("triage", 10));
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Add a skill" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Choose a folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("A skill named triage is already in Cloud from a computer.");
		expect(mocks.upload).not.toHaveBeenCalled();
	});

	it("shows the daemon's reason when a folder cannot be packed", async () => {
		mocks.client.listPersonalSkills.mockResolvedValue(library([]));
		mocks.chooseDirectory.mockResolvedValue("/home/me/notes");
		mocks.post.mockResolvedValue({ error: { message: "no SKILL.md at the top of the skill" }, response: new Response(null, { status: 422 }) });
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Add a skill" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Choose a folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("no SKILL.md at the top of the skill");
		expect(mocks.upload).not.toHaveBeenCalled();
	});
});
