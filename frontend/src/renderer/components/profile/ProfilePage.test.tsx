import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError, type CloudCpAccountDeletionPreview, type CloudCpProfile } from "../../lib/cloud-cp";
import { ProfilePage } from "./ProfilePage";

const mocks = vi.hoisted(() => ({
	client: {
		getProfile: vi.fn(),
		updateProfile: vi.fn(),
		deleteProfileAvatar: vi.fn(),
		getAccountDeletion: vi.fn(),
		deleteAccount: vi.fn(),
	},
	upload: vi.fn(),
	signOut: vi.fn(),
	navigate: vi.fn(),
	billing: { offering: { selfServeBilling: true }, data: { plan: "pro" } as unknown },
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cloud.example.test", userId: "user-1" }),
}));
vi.mock("../../lib/cloud-session", () => ({
	useCloudSession: () => ({ configured: true, status: "authenticated", session: { user: { id: "user-1", email: "ada@example.com" } }, signIn: vi.fn(), signOut: mocks.signOut }),
}));
vi.mock("../../hooks/useCloudBilling", () => ({
	useCloudBilling: () => mocks.billing,
	paidPlanBadge: (summary: { plan?: string } | undefined) => (summary?.plan === "pro" ? "Pro" : null),
}));
vi.mock("../../lib/cloud-profile", () => ({ uploadProfileAvatar: mocks.upload }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));
vi.mock("../PageTopbar", () => ({
	PageTopbar: ({ lead }: { lead: React.ReactNode }) => <header>{lead}</header>,
	PageTopbarTitle: ({ children }: { children: React.ReactNode }) => <h1>{children}</h1>,
}));
vi.mock("../settings/DataRetentionSection", () => ({ DataRetentionSection: () => <section>Data retention</section> }));

const profile: CloudCpProfile = {
	id: "user-1",
	email: "ada@example.com",
	displayName: "Ada Lovelace",
	providerDisplayName: "Ada Lovelace",
	displayNameCustom: false,
	avatarUrl: null,
	avatarSource: "none",
	avatarUpload: { enabled: true, maxBytes: 2 * 1024 * 1024, maxDimension: 4096, contentTypes: ["image/png", "image/jpeg", "image/webp"] },
};

const preview: CloudCpAccountDeletionPreview = {
	confirmation: "ada@example.com",
	organizationsDeleted: [{ id: "o1", displayName: "Ada's workspace", kind: "personal", role: "owner", subscriptionCanceled: true }],
	organizationsLeft: [{ id: "o2", displayName: "Analytical Engines", kind: "team", role: "member" }],
	blockers: [],
	sessions: 12,
	personalSkills: 3,
};

function renderPage() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<ProfilePage />
		</QueryClientProvider>,
	);
}

describe("ProfilePage", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(mocks.client)) mock.mockReset();
		mocks.client.getProfile.mockResolvedValue(profile);
		mocks.client.getAccountDeletion.mockResolvedValue(preview);
		mocks.upload.mockReset();
		mocks.signOut.mockReset().mockResolvedValue(undefined);
		mocks.navigate.mockReset();
	});

	it("shows the email read-only, the plan and data retention, and renames", async () => {
		renderPage();
		expect(await screen.findByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Pro")).toBeVisible();
		expect(screen.getByText("Data retention")).toBeVisible();

		mocks.client.updateProfile.mockResolvedValue({ ...profile, displayName: "Ada", displayNameCustom: true });
		await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
		const input = screen.getByRole("textbox", { name: "Display name" });
		await userEvent.clear(input);
		await userEvent.type(input, "  Ada {Enter}");
		await waitFor(() => expect(mocks.client.updateProfile).toHaveBeenCalledWith({ displayName: "Ada" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
		expect(screen.getByText(/Leave it empty to use your sign-in name, Ada Lovelace/)).toBeVisible();
	});

	it("checks a picture's type and size before uploading it, and removes it", async () => {
		renderPage();
		const input = await screen.findByTestId("profile-picture-input");
		await userEvent.upload(input, new File(["x"], "a.gif", { type: "image/gif" }), { applyAccept: false });
		expect(await screen.findByRole("alert")).toHaveTextContent("Choose a PNG, JPEG or WebP image.");
		await userEvent.upload(input, new File([new Uint8Array(2 * 1024 * 1024 + 1)], "big.png", { type: "image/png" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The picture is over 2 MB.");
		expect(mocks.upload).not.toHaveBeenCalled();

		mocks.upload.mockResolvedValue({ ...profile, avatarSource: "uploaded", avatarUrl: "https://cloud.example.test/api/cloud/v1/avatars/user-1/abc" });
		const picture = new File(["png"], "me.png", { type: "image/png" });
		await userEvent.upload(input, picture);
		await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith("https://cloud.example.test", picture, { account: "user-1" }));
		expect(await screen.findByRole("button", { name: "Replace" })).toBeVisible();

		mocks.client.deleteProfileAvatar.mockResolvedValue(profile);
		await userEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.client.deleteProfileAvatar).toHaveBeenCalled());
		expect(await screen.findByRole("button", { name: "Upload" })).toBeVisible();
	});

	it("says what deleting the account removes, asks for the email, then signs out", async () => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		const summary = await within(dialog).findByTestId("account-deletion-summary");
		expect(summary).toHaveTextContent("The content of your 12 cloud sessions");
		expect(summary).toHaveTextContent("Your 3 personal skills");
		expect(summary).toHaveTextContent("Ada's workspace");
		expect(summary).toHaveTextContent("Their subscriptions are canceled");
		expect(summary).toHaveTextContent("Analytical Engines");

		const confirm = within(dialog).getByRole("button", { name: "Delete account" });
		expect(confirm).toBeDisabled();
		await userEvent.type(within(dialog).getByLabelText("Type ada@example.com to confirm"), "ada@example.org");
		expect(confirm).toBeDisabled();
		await userEvent.clear(within(dialog).getByLabelText("Type ada@example.com to confirm"));
		await userEvent.type(within(dialog).getByLabelText("Type ada@example.com to confirm"), "ADA@example.com");
		expect(confirm).toBeEnabled();

		mocks.client.deleteAccount.mockResolvedValue({ status: "deleted", deletedAt: "2026-12-18T10:00:00Z" });
		await userEvent.click(confirm);
		await waitFor(() => expect(mocks.signOut).toHaveBeenCalled());
		expect(mocks.client.deleteAccount).toHaveBeenCalledWith({ confirmation: "ADA@example.com" });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" });
	});

	it("refuses while the account is an organization's only owner, and explains a failure", async () => {
		mocks.client.getAccountDeletion.mockResolvedValue({
			...preview,
			blockers: [{ id: "o3", displayName: "Shared Co", kind: "team", role: "owner", otherMembers: 4 }],
		});
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("You're the only owner of Shared Co.");
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeDisabled();
		expect(within(dialog).queryByRole("textbox")).toBeNull();
	});

	it("keeps the dialog open with the reason when the control plane cannot delete", async () => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		mocks.client.deleteAccount.mockRejectedValue(new CloudCpError("x", { status: 503, code: "account_deletion_incomplete" }));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("nothing was deleted");
		expect(mocks.signOut).not.toHaveBeenCalled();
	});

	it("keeps data retention on a control plane without profiles, with no danger zone", async () => {
		mocks.client.getProfile.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		renderPage();
		expect(await screen.findByText("Profiles aren't available")).toBeVisible();
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
	});

	it("keeps a failed sign-out after deleting visible, and retries only the sign-out", async () => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		mocks.client.deleteAccount.mockResolvedValue({ status: "finishing", deletedAt: "2026-12-18T10:00:00Z" });
		mocks.signOut.mockRejectedValueOnce(new Error("The saved sign-in could not be removed."));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("The saved sign-in could not be removed.");
		expect(mocks.navigate).not.toHaveBeenCalled();

		await userEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));
		await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" }));
		expect(mocks.signOut).toHaveBeenCalledTimes(2);
		expect(mocks.client.deleteAccount).toHaveBeenCalledTimes(1);
	});
});
