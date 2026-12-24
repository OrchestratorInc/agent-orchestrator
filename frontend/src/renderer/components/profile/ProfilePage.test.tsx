import { act, render, screen, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError, type CloudCpAccountDeletionPreview, type CloudCpProfile } from "../../lib/cloud-cp";
import { useUiStore } from "../../stores/ui-store";
import { ProfilePage } from "./ProfilePage";

const mocks = vi.hoisted(() => ({
	client: {
		getProfile: vi.fn(),
		getAccountDeletion: vi.fn(),
	},
	userId: "user-1",
	listeners: new Set<() => void>(),
	upload: vi.fn(),
	rename: vi.fn(),
	remove: vi.fn(),
	deleteAccount: vi.fn(),
	signOut: vi.fn(),
	signIn: vi.fn(),
	storedAt: "2026-12-21T09:00:00.000Z",
	navigate: vi.fn(),
	billing: { offering: { selfServeBilling: true }, data: { plan: "pro" } as unknown },
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
function useUserId(): string {
	return useSyncExternalStore((listener) => {
		mocks.listeners.add(listener);
		return () => mocks.listeners.delete(listener);
	}, () => mocks.userId);
}

function useStoredAt(): string {
	return useSyncExternalStore((listener) => {
		mocks.listeners.add(listener);
		return () => mocks.listeners.delete(listener);
	}, () => mocks.storedAt);
}

function signInAgain(storedAt: string) {
	act(() => {
		mocks.storedAt = storedAt;
		for (const listener of mocks.listeners) listener();
	});
}

function signInAs(userId: string) {
	act(() => {
		mocks.userId = userId;
		for (const listener of mocks.listeners) listener();
	});
}

vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cloud.example.test", userId: useUserId() }),
}));
vi.mock("../../lib/cloud-session", () => ({
	useCloudSession: () => ({ configured: true, status: "authenticated", session: { user: { id: useUserId(), email: "ada@example.com" }, storedAt: useStoredAt() }, signIn: mocks.signIn, signOutAccount: mocks.signOut }),
}));
vi.mock("../../hooks/useCloudBilling", () => ({
	useCloudBilling: () => mocks.billing,
	paidPlanBadge: (summary: { plan?: string } | undefined) => (summary?.plan === "pro" ? "Pro" : null),
}));
vi.mock("../../lib/cloud-profile", () => ({
	uploadProfileAvatar: mocks.upload,
	updateProfileName: mocks.rename,
	removeProfileAvatar: mocks.remove,
	deleteCloudAccount: mocks.deleteAccount,
	getAccountDeletionPreview: (_baseUrl: string, options: { account: string; signal?: AbortSignal }) => mocks.client.getAccountDeletion(options),
}));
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
	return { queryClient };
}

describe("ProfilePage", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(mocks.client)) mock.mockReset();
		mocks.client.getProfile.mockResolvedValue(profile);
		mocks.client.getAccountDeletion.mockResolvedValue(preview);
		mocks.userId = "user-1";
		for (const mock of [mocks.upload, mocks.rename, mocks.remove, mocks.deleteAccount]) mock.mockReset();
		mocks.signOut.mockReset().mockResolvedValue(true);
		mocks.navigate.mockReset();
	});

	it("shows the email read-only, the plan and data retention, and renames", async () => {
		renderPage();
		expect(await screen.findByText("Pro")).toBeVisible();
		expect(screen.getByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Data retention")).toBeVisible();

		mocks.rename.mockResolvedValue({ ...profile, displayName: "Ada", displayNameCustom: true });
		await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
		const input = screen.getByRole("textbox", { name: "Display name" });
		await userEvent.clear(input);
		await userEvent.type(input, "  Ada {Enter}");
		await waitFor(() => expect(mocks.rename).toHaveBeenCalledWith("https://cloud.example.test", "Ada", { account: "user-1" }));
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

		mocks.remove.mockResolvedValue(profile);
		await userEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("https://cloud.example.test", { account: "user-1" }));
		expect(await screen.findByRole("button", { name: "Upload" })).toBeVisible();
	});

	it("says what deleting the account removes, asks for the email, then signs out", async () => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		const summary = await within(dialog).findByTestId("account-deletion-summary");
		expect(summary).toHaveTextContent("The content of your 12 cloud sessions");
		expect(summary).toHaveTextContent("Your private projects and everything in them, even if you shared them");
		expect(summary).toHaveTextContent("Sessions that guests or teammates started through your orchestrator");
		expect(summary).toHaveTextContent("Your 3 personal skills");
		expect(summary).toHaveTextContent("Ada's workspace");
		expect(summary).toHaveTextContent("The paid subscriptions of Ada's workspace are canceled");
		expect(summary).toHaveTextContent("Analytical Engines");
		expect(summary).toHaveTextContent("Deleted user");
		const stays = within(within(dialog).getByTestId("account-deletion-stays")).getAllByRole("listitem");
		expect(stays.map((item) => item.textContent)).toEqual([
			"Messages you sent in teammates' sessions, by “Deleted user”, with the files you attached",
			"Prompts you saved in a shared project, without your name",
			"Pull requests from your sessions that a teammate took over, without your name",
			"Your GitHub username on a GitHub connection or repository address an organization shares",
			"Your name where teammates typed it",
			"What agents already received or wrote",
		]);
		expect(dialog).toHaveTextContent("Beyond that, we keep only what we must");
		const kept = within(within(dialog).getByTestId("account-deletion-kept")).getAllByRole("listitem");
		expect(kept.map((item) => item.textContent)).toEqual([
			"An anonymous record of the deletion, and of what the account did and used",
			"Fingerprints of your email, sign-in, and GitHub account, so a free trial is once per person and the deleted account stays deleted",
			"Your GitHub account's ID number on records of past access",
			"What GitHub sent us about your activity there, for up to 8 days",
			"The payment records our payment provider must keep for tax law",
			"Our email provider's log of the emails we sent you, until it expires",
			"Backups and logs, which expire within 90 days",
		]);
		expect(within(dialog).getByTestId("account-deletion-github-app")).toHaveTextContent("The Orchestrator GitHub App stays installed on GitHub until you uninstall it there");
		expect(within(dialog).getByRole("link", { name: "Settings > Applications > Installed GitHub Apps" })).toHaveAttribute("href", "https://github.com/settings/installations");

		const confirm = within(dialog).getByRole("button", { name: "Delete account" });
		expect(confirm).toBeDisabled();
		await userEvent.type(within(dialog).getByLabelText("Type ada@example.com to confirm"), "ada@example.org");
		expect(confirm).toBeDisabled();
		await userEvent.clear(within(dialog).getByLabelText("Type ada@example.com to confirm"));
		await userEvent.type(within(dialog).getByLabelText("Type ada@example.com to confirm"), "ADA@example.com");
		expect(confirm).toBeEnabled();

		mocks.deleteAccount.mockResolvedValue({ status: "deleted", deletedAt: "2026-12-18T10:00:00Z" });
		await userEvent.click(confirm);
		await waitFor(() => expect(mocks.signOut).toHaveBeenCalledWith("user-1"));
		expect(mocks.deleteAccount).toHaveBeenCalledWith("https://cloud.example.test", "ADA@example.com", { account: "user-1" });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" });
		expect(useUiStore.getState().globalToasts.at(-1)).toMatchObject({ title: "Your account is deleted.", tone: "success" });
	});

	it("reads what deletion removes for the signed-in account, and names only the paid subscriptions it cancels", async () => {
		mocks.client.getAccountDeletion.mockResolvedValue({
			...preview,
			organizationsDeleted: [
				{ id: "o1", displayName: "Ada's workspace", kind: "personal", role: "owner", subscriptionCanceled: true },
				{ id: "o4", displayName: "Side project", kind: "team", role: "owner", subscriptionCanceled: false },
			],
		});
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		const summary = await within(dialog).findByTestId("account-deletion-summary");
		expect(summary).toHaveTextContent("Ada's workspace, Side project");
		expect(summary).toHaveTextContent("The paid subscriptions of Ada's workspace are canceled");
		expect(summary).not.toHaveTextContent("subscriptions of Ada's workspace, Side project");
		expect(mocks.client.getAccountDeletion).toHaveBeenCalledWith(expect.objectContaining({ account: "user-1" }));
	});

	it("asks for a fresh sign-in before deleting, then lets the account be deleted", async () => {
		mocks.client.getAccountDeletion.mockResolvedValue({ ...preview, reauthenticationRequired: true });
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		expect(await within(dialog).findByText("For your security, sign in again before you delete your account.")).toBeVisible();
		expect(within(dialog).queryByLabelText("Type ada@example.com to confirm")).toBeNull();
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeDisabled();
		await userEvent.click(within(dialog).getByRole("button", { name: "Sign in again" }));
		expect(mocks.signIn).toHaveBeenCalledTimes(1);

		mocks.client.getAccountDeletion.mockResolvedValue({ ...preview, reauthenticationRequired: false });
		signInAgain("2026-12-21T09:30:00.000Z");
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeEnabled();
	});

	it("asks for a fresh sign-in when the control plane refuses for want of one", async () => {
		mocks.deleteAccount.mockRejectedValueOnce(new CloudCpError("Sign in again", { status: 403, code: "reauthentication_required" }));
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("button", { name: "Sign in again" })).toBeVisible();
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeDisabled();
		expect(mocks.signOut).not.toHaveBeenCalled();
	});

	it("asks for the email again when another account with the same email signs in", async () => {
		const { queryClient } = renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeEnabled();

		queryClient.setQueryData(["cloud-profile", "https://cloud.example.test", "user-2"], { ...profile, id: "user-2" });
		signInAs("user-2");
		const input = await within(dialog).findByLabelText("Type ada@example.com to confirm");
		await waitFor(() => expect(input).toHaveValue(""));
		expect(within(dialog).getByRole("button", { name: "Delete account" })).toBeDisabled();
	});

	it("never shows another account's profile read meanwhile as this one's", async () => {
		mocks.client.getProfile.mockResolvedValue({ ...profile, id: "user-2", displayName: "Grace Hopper" });
		renderPage();
		expect(await screen.findByText("Couldn't load your profile")).toBeVisible();
		expect(screen.queryByText("Grace Hopper")).toBeNull();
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
		mocks.deleteAccount.mockRejectedValue(new CloudCpError("x", { status: 503, code: "account_deletion_incomplete" }));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("nothing was deleted");

		mocks.deleteAccount.mockRejectedValue(new CloudCpError("timed out", { status: 504, code: "timeout" }));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("Couldn't confirm whether your account was deleted");
		expect(within(dialog).getByRole("alert")).not.toHaveTextContent("nothing was deleted");

		mocks.deleteAccount.mockRejectedValue(new CloudCpError("connection lost", { status: 0, code: "network" }));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("Couldn't confirm whether your account was deleted"));
		expect(within(dialog).getByRole("alert")).not.toHaveTextContent("Couldn't reach");

		mocks.deleteAccount.mockRejectedValue(new CloudCpError("You are the only owner of Shared Co.", {
			status: 409, code: "account_deletion_blocked",
			details: { organizations: [{ id: "o3", displayName: "Shared Co", kind: "team", role: "owner", otherMembers: 2 }] },
		}));
		await appI18n.changeLanguage("fr");
		await userEvent.click(within(dialog).getByRole("button", { name: appI18n.t("profile.delete.confirm") }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent(appI18n.t("profile.delete.blocked", { names: "Shared Co" }));
		expect(mocks.signOut).not.toHaveBeenCalled();
	});

	it("keeps data retention on a control plane without profiles, with no danger zone", async () => {
		mocks.client.getProfile.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		renderPage();
		expect(await screen.findByText("Profiles aren't available")).toBeVisible();
		expect(screen.getByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
	});

	it("keeps data retention when the profile cannot be read, and reads it again on Retry", async () => {
		mocks.client.getProfile.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 500, code: "internal" }));
		renderPage();
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.getByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
		await userEvent.click(retry);
		expect(await screen.findByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.getByRole("button", { name: "Delete account" })).toBeVisible();
	});

	it.each([
		["deleted", () => mocks.deleteAccount.mockResolvedValue({ status: "finishing", deletedAt: "2026-12-18T10:00:00Z" })],
		["already deleted", () => mocks.deleteAccount.mockRejectedValue(new CloudCpError("gone", { status: 410, code: "account_deleted" }))],
	])("keeps a failed sign-out after the account is %s visible, and retries only the sign-out", async (_outcome, answer) => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		answer();
		mocks.signOut.mockRejectedValueOnce(new Error("Error invoking remote method 'cloud:signOut': Error: The saved sign-in could not be removed."));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent("this app couldn't sign out of it yet");
		expect(mocks.navigate).not.toHaveBeenCalled();

		await userEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));
		await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" }));
		expect(mocks.signOut).toHaveBeenCalledTimes(2);
		expect(mocks.deleteAccount).toHaveBeenCalledTimes(1);
	});

	it("tells no other account signed in meanwhile that it was deleted", async () => {
		useUiStore.setState({ globalToasts: [] });
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		mocks.deleteAccount.mockResolvedValue({ status: "deleted", deletedAt: "2026-12-18T10:00:00Z" });
		mocks.signOut.mockResolvedValueOnce(false);
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		await waitFor(() => expect(mocks.signOut).toHaveBeenCalledWith("user-1"));
		expect(useUiStore.getState().globalToasts).toEqual([]);
	});

	it("shows another account signed in meanwhile its own deletion, not the deleted one's", async () => {
		const { queryClient } = renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		await userEvent.type(await within(dialog).findByLabelText("Type ada@example.com to confirm"), "ada@example.com");
		mocks.deleteAccount.mockResolvedValue({ status: "deleted", deletedAt: "2026-12-18T10:00:00Z" });
		mocks.signOut.mockRejectedValueOnce(new Error("The saved sign-in could not be removed."));
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete account" }));
		expect(await within(dialog).findByRole("button", { name: "Sign out" })).toBeVisible();

		queryClient.setQueryData(["cloud-profile", "https://cloud.example.test", "user-2"], { ...profile, id: "user-2" });
		signInAs("user-2");
		expect(await within(dialog).findByLabelText("Type ada@example.com to confirm")).toBeVisible();
		expect(within(dialog).queryByRole("button", { name: "Sign out" })).toBeNull();
	});

	it("saves a name committed back to the saved one while an earlier rename waits", async () => {
		renderPage();
		const input = await screen.findByTestId("profile-picture-input");
		let finishUpload: (value: CloudCpProfile) => void = () => undefined;
		mocks.upload.mockReturnValue(new Promise<CloudCpProfile>((resolve) => { finishUpload = resolve; }));
		await userEvent.upload(input, new File(["png"], "me.png", { type: "image/png" }));
		mocks.rename.mockImplementation(async (_base: string, displayName: string | null) => ({ ...profile, displayName: displayName ?? "Ada Lovelace", displayNameCustom: displayName !== null }));

		for (const typed of ["Ada", "Ada Lovelace"]) {
			await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
			const name = screen.getByRole("textbox", { name: "Display name" });
			await userEvent.clear(name);
			await userEvent.type(name, `${typed}{Enter}`);
		}
		finishUpload(profile);
		await waitFor(() => expect(mocks.rename).toHaveBeenCalledTimes(2));
		expect(mocks.rename).toHaveBeenLastCalledWith("https://cloud.example.test", "Ada Lovelace", { account: "user-1" });
		await waitFor(() => expect(screen.getByRole("button", { name: /Display name/ })).toHaveTextContent("Ada Lovelace"));
	});

	it("goes back to the last saved name when a later rename fails", async () => {
		renderPage();
		const input = await screen.findByTestId("profile-picture-input");
		let finishUpload: (value: CloudCpProfile) => void = () => undefined;
		mocks.upload.mockReturnValue(new Promise<CloudCpProfile>((resolve) => { finishUpload = resolve; }));
		await userEvent.upload(input, new File(["png"], "me.png", { type: "image/png" }));
		mocks.rename
			.mockResolvedValueOnce({ ...profile, displayName: "Ada", displayNameCustom: true })
			.mockRejectedValueOnce(new CloudCpError("down", { status: 503, code: "unavailable" }));

		for (const typed of ["Ada", "Grace"]) {
			await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
			const name = screen.getByRole("textbox", { name: "Display name" });
			await userEvent.clear(name);
			await userEvent.type(name, `${typed}{Enter}`);
		}
		finishUpload(profile);
		await waitFor(() => expect(mocks.rename).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(screen.getByRole("button", { name: /Display name/ })).toHaveTextContent(/^Ada$/));
	});

	it("keeps what is typed while a rename is still saving", async () => {
		renderPage();
		await screen.findByTestId("profile-picture-input");
		let finishRename: (value: CloudCpProfile) => void = () => undefined;
		mocks.rename.mockReturnValue(new Promise<CloudCpProfile>((resolve) => { finishRename = resolve; }));
		await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
		const first = screen.getByRole("textbox", { name: "Display name" });
		await userEvent.clear(first);
		await userEvent.type(first, "Ada{Enter}");
		await waitFor(() => expect(mocks.rename).toHaveBeenCalledOnce());

		await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
		const draft = screen.getByRole("textbox", { name: "Display name" });
		await userEvent.clear(draft);
		await userEvent.type(draft, "Grace");
		finishRename({ ...profile, displayName: "Ada", displayNameCustom: true });
		await waitFor(() => expect(screen.getByText("Saved.")).toBeVisible());
		expect(screen.getByRole("textbox", { name: "Display name" })).toHaveValue("Grace");
	});

	it("sends one change at a time, so a picture's older answer never replaces a newer name", async () => {
		renderPage();
		const input = await screen.findByTestId("profile-picture-input");
		let finishUpload: (value: CloudCpProfile) => void = () => undefined;
		mocks.upload.mockReturnValue(new Promise<CloudCpProfile>((resolve) => { finishUpload = resolve; }));
		await userEvent.upload(input, new File(["png"], "me.png", { type: "image/png" }));
		await waitFor(() => expect(mocks.upload).toHaveBeenCalled());

		mocks.rename.mockResolvedValue({ ...profile, displayName: "Ada", displayNameCustom: true, avatarSource: "uploaded", avatarUrl: "https://cloud.example.test/a" });
		await userEvent.click(screen.getByRole("button", { name: /Display name/ }));
		const name = screen.getByRole("textbox", { name: "Display name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Ada{Enter}");
		expect(mocks.rename).not.toHaveBeenCalled();

		finishUpload({ ...profile, avatarSource: "uploaded", avatarUrl: "https://cloud.example.test/a" });
		await waitFor(() => expect(mocks.rename).toHaveBeenCalled());
		expect(await screen.findByText(/Leave it empty to use your sign-in name, Ada Lovelace/)).toBeVisible();
		expect(screen.getByRole("button", { name: /Display name/ })).toHaveTextContent("Ada");
	});
});
