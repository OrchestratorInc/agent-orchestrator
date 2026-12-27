import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudShareFile, CloudShareGrants, CloudShareInspection, CloudShareLink, CloudShareLinks, CloudShareSubjectGrant } from "../../shared/cloud-share";
import { aoBridge } from "../lib/bridge";
import type { CloudCpShareCandidate } from "../lib/cloud-cp";
import { ShareArtifactButton, resetShareCachesForTests } from "./ShareArtifactPopover";
import { TooltipProvider } from "./ui/tooltip";

const ORG_ID = "0c6e6d0a-7a3b-4c39-9a51-5d0f3c1d2e41";
const TEAM_ID = "1d7f7e1b-8b4c-4d4a-8b62-6e1a4d2e3f52";
const SHARE_ID = "0b6e7a3c-2f4d-4a51-9c8e-1d2f3a4b5c6d";

const mocks = vi.hoisted(() => ({
	teams: true,
	org: undefined as { id: string; displayName: string; kind?: string } | undefined,
	candidates: [] as CloudCpShareCandidate[],
	createTeam: vi.fn(),
}));

vi.mock("../lib/telemetry", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/telemetry")>(),
	captureRendererEvent: vi.fn(async () => true),
}));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cp.test" } }) }));
vi.mock("../lib/cloud-session", () => ({
	useCloudSession: () => ({ status: "authenticated", session: { user: { id: "u-1", email: "aditi@acme.co", displayName: "Aditi Chauhan" } } }),
}));
vi.mock("../stores/ui-store", () => ({
	useUiStore: (select: (state: { openGlobalSettings: () => void }) => unknown) => select({ openGlobalSettings: () => undefined }),
}));
vi.mock("../hooks/useTeamsEnabled", () => ({ useTeamsEnabled: () => mocks.teams }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: mocks.org, isLoading: false, error: null, ready: true, refetch: async () => ({}) }) }));
vi.mock("../hooks/useCloudCp", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useCloudCp")>(),
	useCloudCp: () => ({ client: { createTeam: mocks.createTeam }, baseUrl: "https://cp.test", ready: true, userId: "u-1" }),
}));
vi.mock("../hooks/useTeams", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useTeams")>(),
	useShareCandidates: () => ({ data: mocks.candidates, isPlaceholderData: false }),
}));

const cloudFile: Omit<CloudShareFile, "baseUrl" | "shareId"> = { source: "cloud", orgId: ORG_ID, sessionId: "cloud-1", path: "docs/report.html", projectId: "" };
const localFile = { sessionId: "sess-1", path: "docs/report.html", projectId: "proj-1" };
const inspection: CloudShareInspection = { name: "report.html", size: 2048, unsupported: false, fingerprint: "fp-1" };
const links: CloudShareLinks = { shares: [], limit: 3, used: 1, unlimited: true, privateLinks: true };
const share: CloudShareLink = {
	id: SHARE_ID, slug: "abc", name: "report.html", contentUrl: "https://abc.share.test/", viewerUrl: "https://viewer.test/artifact/abc",
	contentType: "text/html", size: 2048, sha256: "", createdAt: "", updatedAt: "", access: "restricted", grantCount: 0,
};
const design: CloudShareSubjectGrant = { id: "2e8f8f2c-9c5d-4e5b-9c73-7f2b5e3f4a63", orgId: ORG_ID, teamId: TEAM_ID, name: "Design", memberCount: 3, createdAt: "" };
const everyone: CloudShareSubjectGrant = { id: "3f9a9a3d-ad6e-4f6c-ad84-8a3c6f4a5b74", orgId: ORG_ID, name: "Acme", memberCount: 12, createdAt: "" };
const none: CloudShareGrants = { people: [], teams: [], workspaces: [] };

function renderButton(file: Omit<CloudShareFile, "baseUrl" | "shareId">) {
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><ShareArtifactButton file={file} name="report.html" /></TooltipProvider></QueryClientProvider>);
}

async function pickDesign() {
	await userEvent.type(screen.getByRole("combobox", { name: "Add people by email or team" }), "Des");
	await userEvent.click(await screen.findByRole("option", { name: /Design/ }));
}

beforeEach(() => {
	vi.restoreAllMocks();
	resetShareCachesForTests();
	mocks.teams = true;
	mocks.org = { id: ORG_ID, displayName: "Acme", kind: "team" };
	mocks.candidates = [{ kind: "team", teamId: TEAM_ID, name: "Design", memberCount: 3 }];
	mocks.createTeam.mockReset();
});

describe("ShareArtifactButton on a team workspace", () => {
	it("shares the live link with a team, lists it, and removes it", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		const invite = vi.spyOn(aoBridge.cloudShare, "invite").mockResolvedValue({ ...none, teams: [design] });
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockResolvedValue();
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await screen.findByRole("combobox", { name: "Add people by email or team" });
		// Picking the team shares at once: there is no Add button.
		await pickDesign();
		expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
		expect(invite).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, { orgId: ORG_ID, teamIds: [TEAM_ID] });
		const people = await screen.findByRole("region", { name: "People with access" });
		expect(within(people).getByText("Design")).toBeTruthy();
		expect(within(people).getByText("3 members")).toBeTruthy();
		await userEvent.click(within(people).getByRole("button", { name: "Remove access for Design" }));
		expect(remove).toHaveBeenCalledWith("https://cp.test", SHARE_ID, design.id);
		await waitFor(() => expect(within(people).queryByText("Design")).toBeNull());
	});

	it("does not offer Everyone at the workspace in General access", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.click(await screen.findByRole("button", { name: /Only you/ }));
		expect(screen.getByRole("menuitemradio", { name: /Only people invited/ })).toBeTruthy();
		expect(screen.queryByRole("menuitemradio", { name: /Everyone at/ })).toBeNull();
	});

	it("does not claim owner-only access before a workspace grant is verified, including on failure and retry", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const read = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValueOnce(read.promise).mockResolvedValueOnce({ ...none, workspaces: [everyone] });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const field = await screen.findByRole("combobox");
		expect(screen.queryByText("Only you")).toBeNull();
		expect(screen.getByRole("status")).toHaveTextContent("Checking who already has access");
		await act(async () => read.reject(new Error("offline")));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load who this link is shared with");
		expect(screen.queryByText(/Nobody else can open/)).toBeNull();
		screen.getByRole("button", { name: "Try again" }).focus();
		await userEvent.keyboard("{Enter}");
		expect(await screen.findByRole("button", { name: "Everyone at Acme" })).toBeTruthy();
		expect(field).toHaveFocus();
	});

	it("keeps a workspace grant private without claiming owner-only access when the org is unresolved", async () => {
		mocks.org = undefined;
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const read = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValue(read.promise);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await screen.findByRole("combobox");
		await act(async () => read.resolve({ ...none, workspaces: [everyone] }));
		expect(screen.queryByRole("status")).toBeNull();
		expect(screen.queryByText(/Nobody else can open/)).toBeNull();
		expect(screen.getByRole("button", { name: "Only people with access" })).toBeTruthy();
	});

	it("keeps each removal disabled until its own request settles", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const editor = { id: "editor", email: "editor@example.test", createdAt: "" };
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValueOnce({ ...none, people: [editor], teams: [design] }).mockResolvedValue({ ...none, people: [editor] });
		const team = Promise.withResolvers<void>();
		const person = Promise.withResolvers<void>();
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockReturnValueOnce(team.promise).mockReturnValueOnce(person.promise);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const removeTeam = await screen.findByRole("button", { name: "Remove access for Design" });
		const removeEditor = screen.getByRole("button", { name: "Remove access for editor@example.test" });
		await userEvent.click(removeTeam);
		await userEvent.click(removeEditor);
		expect(removeTeam).toBeDisabled();
		expect(removeEditor).toBeDisabled();
		await userEvent.click(removeTeam);
		expect(remove).toHaveBeenCalledTimes(2);
		await act(async () => person.reject(new Error("offline")));
		expect(removeEditor).toBeEnabled();
		expect(removeTeam).toBeDisabled();
		await act(async () => team.resolve());
		expect(screen.queryByText("Design")).toBeNull();
		expect(screen.getByText("editor@example.test")).toBeTruthy();
		expect(screen.getByRole("alert")).toHaveTextContent("Removing access failed");
	});

	it("keeps a pending invite visible after removing a team from a delayed lookup", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const peopleAfter = [{ id: "editor", email: "editor@example.test", createdAt: "" }];
		const read = Promise.withResolvers<CloudShareGrants>();
		const invite = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValueOnce(read.promise).mockResolvedValue({ ...none, people: peopleAfter });
		vi.spyOn(aoBridge.cloudShare, "invite").mockReturnValue(invite.promise);
		const removal = Promise.withResolvers<void>();
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockReturnValue(removal.promise);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.type(await screen.findByRole("combobox"), "editor@example.test{Enter}");
		await act(async () => read.resolve({ ...none, teams: [design] }));
		await userEvent.click(await screen.findByRole("button", { name: "Remove access for Design" }));
		expect(remove).toHaveBeenCalledWith("https://cp.test", SHARE_ID, design.id);
		expect(screen.getByRole("button", { name: "Remove access for Design" })).toBeDisabled();
		await act(async () => removal.resolve());
		expect(screen.queryByText("Design")).toBeNull();
		expect(screen.queryByText("Only you")).toBeNull();
		await act(async () => invite.resolve({ ...none, teams: [design], people: peopleAfter }));
		const people = screen.getByRole("region", { name: "People with access" });
		expect(within(people).queryByText("Design")).toBeNull();
		expect(within(people).getByText("editor@example.test")).toBeTruthy();
		expect(screen.queryByText("Only you")).toBeNull();
	});

	it.each([true, false])("requires a fresh owner action for a cross-window regrant (invite succeeds: %s)", async (success) => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const read = Promise.withResolvers<CloudShareGrants>();
		const invite = Promise.withResolvers<CloudShareGrants>();
		const verify = Promise.withResolvers<CloudShareGrants>();
		const lookup = vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValueOnce(read.promise).mockReturnValueOnce(verify.promise);
		const send = vi.spyOn(aoBridge.cloudShare, "invite").mockReturnValue(invite.promise);
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockResolvedValue();
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const editor = { id: "original", email: "editor@example.test", createdAt: "" };
		await userEvent.type(await screen.findByRole("combobox"), editor.email + "{Enter}");
		await userEvent.keyboard("{Enter}");
		await act(async () => read.resolve({ ...none, people: [editor] }));
		await userEvent.click(screen.getByRole("button", { name: "Remove access for editor@example.test" }));
		expect(remove).toHaveBeenCalledWith("https://cp.test", SHARE_ID, "original");
		const restored = { ...none, people: [{ ...editor, id: "restored" }] };
		lookup.mockResolvedValue(restored);
		await act(async () => success ? invite.resolve(restored) : invite.reject(new Error("offline")));
		expect(send).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(screen.queryByText("Only you")).toBeNull();
		if (success) {
			await act(async () => verify.resolve(restored));
		} else {
			await act(async () => verify.reject(new Error("offline")));
			expect(screen.queryByText("Only you")).toBeNull();
			await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		}
		expect(await screen.findByText(/editor@example.test still has access/)).toHaveAttribute("role", "alert");
		await userEvent.type(screen.getByRole("combobox"), "{Enter}");
		expect(send).toHaveBeenCalledTimes(1);
		expect(remove).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("button", { name: "Remove access for editor@example.test" }));
		expect(remove).toHaveBeenLastCalledWith("https://cp.test", SHARE_ID, "restored");
		expect(screen.queryByText(/still has access/)).toBeNull();
		expect(screen.getByRole("combobox")).toHaveFocus();
		await userEvent.keyboard("{Enter}");
		expect(send).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Only you")).toBeTruthy();
	});

	it("finishes checking the new link when an invitation on the unpublished link returns", async () => {
		const inspect = vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		const list = vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const next = Promise.withResolvers<CloudShareGrants>();
		const invite = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValueOnce({ ...none, teams: [design] }).mockReturnValue(next.promise);
		const removal = Promise.withResolvers<void>();
		vi.spyOn(aoBridge.cloudShare, "removeGrant").mockReturnValue(removal.promise);
		vi.spyOn(aoBridge.cloudShare, "invite").mockReturnValue(invite.promise);
		vi.spyOn(aoBridge.cloudShare, "unpublish").mockImplementation(async () => {
			inspect.mockResolvedValue(inspection);
			list.mockResolvedValue(links);
		});
		vi.spyOn(aoBridge.cloudShare, "publish").mockResolvedValue({ status: "published", replaced: false, share: { ...share, id: "new" } });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.type(await screen.findByRole("combobox"), "editor@example.test{Enter}");
		await userEvent.click(screen.getByRole("button", { name: "Remove access for Design" }));
		await userEvent.click(screen.getByRole("button", { name: "Unpublish" }));
		await userEvent.click(screen.getByRole("button", { name: "Unpublish" }));
		await userEvent.click(await screen.findByRole("button", { name: "Publish" }));
		await screen.findByText("Checking who already has access…");
		await act(async () => invite.resolve({ ...none, teams: [design] }));
		await act(async () => next.resolve({ ...none, teams: [design] }));
		const button = screen.getByRole("button", { name: "Remove access for Design" });
		expect(button).toBeEnabled();
		await act(async () => removal.resolve());
		expect(button).toBeInTheDocument();
		expect(button).toBeEnabled();
	});

	it.each([true, false])("rechecks a late invite after retry, workspace already visible: %s", async (visible) => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const refreshed = Promise.withResolvers<CloudShareGrants>();
		const retry = Promise.withResolvers<CloudShareGrants>();
		const invite = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(retry.promise).mockReturnValueOnce(refreshed.promise).mockResolvedValue({ ...none, workspaces: [everyone] });
		vi.spyOn(aoBridge.cloudShare, "removeGrant").mockResolvedValue();
		vi.spyOn(aoBridge.cloudShare, "invite").mockReturnValue(invite.promise);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.type(await screen.findByRole("combobox"), "editor@example.test{Enter}");
		await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
		const people = [{ id: "editor", email: "editor@example.test", createdAt: "" }];
		await act(async () => retry.resolve(visible ? { ...none, people, workspaces: [everyone] } : none));
		await act(async () => invite.resolve({ ...none, people }));
		expect(screen.queryByText("Only you")).toBeNull();
		if (visible) {
			expect(screen.getByRole("button", { name: "Everyone at Acme" })).toBeTruthy();
			await userEvent.click(screen.getByRole("button", { name: "Remove access for editor@example.test" }));
		}
		await act(async () => refreshed.resolve({ ...none, people, workspaces: [everyone] }));
		expect(screen.getByRole("button", { name: "Everyone at Acme" })).toBeTruthy();
		expect(Boolean(screen.queryByText("editor@example.test"))).toBe(!visible);
	});

	it("preserves the recipient lookup that finished during a failed unpublish", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const read = Promise.withResolvers<CloudShareGrants>();
		const stop = Promise.withResolvers<void>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValue(read.promise);
		vi.spyOn(aoBridge.cloudShare, "unpublish").mockReturnValue(stop.promise);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.click(await screen.findByRole("button", { name: "Unpublish" }));
		await userEvent.click(screen.getByRole("button", { name: "Unpublish" }));
		await act(async () => read.resolve({ ...none, workspaces: [everyone] }));
		await act(async () => stop.reject(new Error("offline")));
		expect(screen.getByRole("alert")).toHaveTextContent("The link still works");
		expect(screen.getByRole("button", { name: "Everyone at Acme" })).toBeTruthy();
		expect(screen.queryByText("Checking who already has access…")).toBeNull();
	});

	it("still shows a link already shared with the workspace, and another choice stops it", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue({ ...none, workspaces: [everyone] });
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockResolvedValue();
		const setAccess = vi.spyOn(aoBridge.cloudShare, "setAccess");
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		expect(await screen.findByText("Everyone at Acme can open it after signing in, and finds it under Shared with you.")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: /Everyone at Acme/ }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: /Only people invited/ }));
		expect(remove).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, everyone.id);
		expect(await screen.findByText("Only you")).toBeTruthy();
		expect(setAccess).not.toHaveBeenCalled();
		// Once stopped, it is not offered again.
		await userEvent.click(screen.getByRole("button", { name: /Only you/ }));
		expect(screen.queryByRole("menuitemradio", { name: /Everyone at/ })).toBeNull();
	});

	it("shares a new link with the teams set up before Publish, once it is live, and offers no workspace", async () => {
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue(inspection);
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue(links);
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		const publish = vi.spyOn(aoBridge.cloudShare, "publish").mockResolvedValue({ status: "published", replaced: false, share });
		const invite = vi.spyOn(aoBridge.cloudShare, "invite").mockResolvedValue({ ...none, teams: [design] });
		renderButton(localFile);
		await userEvent.click(await screen.findByRole("button", { name: "Publish: report.html" }));
		await screen.findByRole("combobox", { name: "Add people by email or team" });
		await pickDesign();
		expect(await screen.findByText("Gets access when you publish")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: /Only people invited/ }));
		expect(screen.queryByRole("menuitemradio", { name: /Everyone at/ })).toBeNull();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Publish" }));
		// Publishing sends people only, privately; the teams follow.
		expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ access: "restricted" }));
		expect(publish.mock.calls[0]![0]).not.toHaveProperty("teamIds");
		await waitFor(() => expect(invite).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, { orgId: ORG_ID, teamIds: [TEAM_ID] }));
		expect(await screen.findByText("3 members")).toBeTruthy();
	});

	it("shares with a typed email on Enter", async () => {
		mocks.candidates = [];
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		const invite = vi.spyOn(aoBridge.cloudShare, "invite").mockResolvedValue({ ...none, people: [{ id: "4a0b0b4e-be7f-4a7d-be95-9b4d7a5b6c85", email: "maya@acme.co", createdAt: "" }] });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		await userEvent.type(await screen.findByRole("combobox", { name: "Add people by email or team" }), "maya@acme.co{Enter}");
		expect(invite).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, { emails: ["maya@acme.co"] });
		expect(await screen.findByText("maya@acme.co")).toBeTruthy();
	});

	it("keeps a pick that failed to share in the field, and Enter tries it again", async () => {
		mocks.candidates = [];
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const read = Promise.withResolvers<CloudShareGrants>();
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValue(read.promise);
		const maya = { id: "4a0b0b4e-be7f-4a7d-be95-9b4d7a5b6c85", email: "maya@acme.co", createdAt: "" };
		const invite = vi.spyOn(aoBridge.cloudShare, "invite")
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ ...none, teams: [design], people: [maya] });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const field = await screen.findByRole("combobox", { name: "Add people by email or team" });
		await userEvent.type(field, "maya@acme.co{Enter}");
		await screen.findByText(/Inviting failed/);
		await act(async () => read.resolve({ ...none, teams: [design] }));
		expect(await screen.findByText("Design")).toBeTruthy();
		const kept = await screen.findByText("maya@acme.co");
		expect(kept.closest("[data-artifact-recipient-field]")).not.toBeNull();
		await userEvent.type(field, "{Enter}");
		await waitFor(() => expect(invite).toHaveBeenCalledTimes(2));
		expect(invite).toHaveBeenLastCalledWith("https://cp.test", SHARE_ID, { emails: ["maya@acme.co"] });
		await waitFor(() => expect(screen.getByText("maya@acme.co").closest("[data-artifact-recipient-field]")).toBeNull());
	});

	it.each(["single", "batch", "reinvite"])("cancels a queued recipient on removal before the first invite finishes (%s)", async (mode) => {
		mocks.candidates = [];
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		const lookup = Promise.withResolvers<CloudShareGrants>();
		const first = Promise.withResolvers<CloudShareGrants>();
		const editor = { email: "editor@example.test", id: "original", createdAt: "" };
		const writer = { email: "writer@example.test", id: "writer", createdAt: "" };
		vi.spyOn(aoBridge.cloudShare, "grants").mockReturnValueOnce(lookup.promise).mockResolvedValue({ ...none, people: [writer] });
		const remove = vi.spyOn(aoBridge.cloudShare, "removeGrant").mockResolvedValue();
		const invite = vi.spyOn(aoBridge.cloudShare, "invite");
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const field = await screen.findByRole("combobox");
		if (mode === "batch") {
			// Enter retries all refused picks as one batch.
			invite.mockRejectedValue(new Error("offline"));
			await userEvent.type(field, editor.email + "{Enter}guest@example.test{Enter}");
			expect(invite).toHaveBeenCalledTimes(2);
			invite.mockClear();
		}
		invite.mockReturnValueOnce(first.promise).mockResolvedValue({ ...none, people: [writer] });
		await userEvent.type(field, writer.email + "{Enter}");
		await userEvent.type(field, mode === "batch" ? "{Enter}" : editor.email + "{Enter}");
		expect(invite).toHaveBeenCalledTimes(1);
		await act(async () => lookup.resolve({ ...none, people: [editor] }));
		await userEvent.click(screen.getByRole("button", { name: "Remove access for editor@example.test" }));
		expect(remove).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, editor.id);
		if (mode === "reinvite") {
			// A new pick can queue immediately. Its own failure must stay retryable.
			invite.mockRejectedValueOnce(new Error("offline"));
			await userEvent.type(field, editor.email + "{Enter}");
			expect(invite).toHaveBeenCalledTimes(1);
		} else {
			await userEvent.click(document.body);
			expect(screen.queryByRole("combobox")).toBeNull();
		}
		await act(async () => first.resolve({ ...none, people: [writer, editor] }));
		const expected = [[writer.email]];
		if (mode === "batch") expected.push(["guest@example.test"]);
		if (mode === "reinvite") expected.push([editor.email]);
		expect(invite.mock.calls.map((call) => call[2].emails)).toEqual(expected);
		if (mode === "reinvite") {
			expect(screen.getByText(/Inviting failed/)).toBeTruthy();
			invite.mockResolvedValue({ ...none, people: [writer, { ...editor, id: "new" }] });
			await userEvent.type(field, "{Enter}");
			expect(invite).toHaveBeenCalledTimes(3);
			expect(invite).toHaveBeenLastCalledWith("https://cp.test", SHARE_ID, { emails: [editor.email] });
			expect(await screen.findByRole("button", { name: "Remove access for editor@example.test" })).toBeEnabled();
		}
	});

	it("sends quick picks one after another, so the last answer lists them all", async () => {
		mocks.candidates = [];
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		const maya = { id: "4a0b0b4e-be7f-4a7d-be95-9b4d7a5b6c85", email: "maya@acme.co", createdAt: "" };
		const ravi = { id: "5b1c1c5f-cf80-4b8e-cfa6-ac5e8b6c7d96", email: "ravi@acme.co", createdAt: "" };
		let release!: () => void;
		const first = new Promise<CloudShareGrants>((resolve) => { release = () => resolve({ ...none, people: [maya] }); });
		const invite = vi.spyOn(aoBridge.cloudShare, "invite")
			.mockReturnValueOnce(first)
			.mockResolvedValueOnce({ ...none, people: [maya, ravi] });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const field = await screen.findByRole("combobox", { name: "Add people by email or team" });
		await userEvent.type(field, "maya@acme.co{Enter}");
		await userEvent.type(field, "ravi@acme.co{Enter}");
		// The second waits for the first to be saved.
		expect(invite).toHaveBeenCalledOnce();
		release();
		await waitFor(() => expect(invite).toHaveBeenCalledTimes(2));
		expect(invite).toHaveBeenLastCalledWith("https://cp.test", SHARE_ID, { emails: ["ravi@acme.co"] });
		expect(await screen.findByText("maya@acme.co")).toBeTruthy();
		expect(await screen.findByText("ravi@acme.co")).toBeTruthy();
	});

	it("makes a new team from the field, as session sharing does, and shares the link with it", async () => {
		mocks.candidates = [];
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		const invite = vi.spyOn(aoBridge.cloudShare, "invite").mockResolvedValue({ ...none, teams: [{ ...design, name: "Research" }] });
		mocks.createTeam.mockResolvedValue({ team: { id: TEAM_ID, name: "Research", memberCount: 1 } });
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		const field = await screen.findByRole("combobox", { name: "Add people by email or team" });
		await userEvent.type(field, "Research");
		await userEvent.click(await screen.findByRole("option", { name: /New team/ }));
		const dialog = await screen.findByRole("dialog", { name: "New team" });
		expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Research");
		// The popover stays open behind the dialog.
		expect(screen.getByRole("combobox", { name: "Add people by email or team", hidden: true })).toBeTruthy();
		await userEvent.click(within(dialog).getByRole("button", { name: "Create team" }));
		expect(mocks.createTeam).toHaveBeenCalledWith(ORG_ID, { name: "Research", members: [] });
		await waitFor(() => expect(invite).toHaveBeenCalledExactlyOnceWith("https://cp.test", SHARE_ID, { orgId: ORG_ID, teamIds: [TEAM_ID] }));
		expect(await screen.findByText("Research")).toBeTruthy();
	});

	it("offers only email and the link's access on a personal workspace", async () => {
		mocks.org = { id: ORG_ID, displayName: "Aditi's workspace", kind: "personal" };
		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ ...inspection, shareId: SHARE_ID });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ ...links, shares: [share] });
		vi.spyOn(aoBridge.cloudShare, "grants").mockResolvedValue(none);
		renderButton(cloudFile);
		await userEvent.click(await screen.findByRole("button", { name: "Published: report.html" }));
		// The session share field, for people only: no teams, no New team.
		const field = await screen.findByRole("combobox", { name: "Add people by email" });
		await userEvent.type(field, "Des");
		expect(screen.queryByRole("option", { name: /Design/ })).toBeNull();
		expect(screen.queryByRole("option", { name: /New team/ })).toBeNull();
		await userEvent.clear(field);
		await userEvent.click(screen.getByRole("button", { name: /Only you/ }));
		expect(screen.queryByRole("menuitemradio", { name: /Everyone at/ })).toBeNull();
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
	});
});
