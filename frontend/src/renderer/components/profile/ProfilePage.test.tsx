import { act, render, screen, waitFor, within } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError, type CloudCpAccountDeletionPreview, type CloudCpProfile } from "../../lib/cloud-cp";
import { ProfilePage } from "./ProfilePage";

const mocks = vi.hoisted(() => ({
	client: {
		getProfile: vi.fn(),
		getAccountDeletion: vi.fn(),
		getGitHubUser: vi.fn(),
		startGitHubUserAuthorization: vi.fn(),
		getGitHubUserDisconnectImpact: vi.fn(),
		disconnectGitHubUser: vi.fn(),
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
		mocks.client.getGitHubUser.mockResolvedValue({ connected: false, installations: [] });
		mocks.client.startGitHubUserAuthorization.mockResolvedValue({ authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: "" });
		mocks.client.getGitHubUserDisconnectImpact.mockResolvedValue({ projects: [] });
		mocks.client.disconnectGitHubUser.mockResolvedValue(undefined);
		mocks.userId = "user-1";
		for (const mock of [mocks.upload, mocks.rename, mocks.remove, mocks.deleteAccount]) mock.mockReset();
		mocks.signOut.mockReset().mockResolvedValue(true);
		mocks.navigate.mockReset();
	});

	it("shows the email read-only, the plan and data retention, and renames", async () => {
		renderPage();
		expect(await screen.findByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Pro")).toBeVisible();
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
		mocks.navigate.mockClear();
		const summary = await within(dialog).findByTestId("account-deletion-summary");
		expect(summary).toHaveTextContent("The content of your 12 cloud sessions");
		expect(summary).toHaveTextContent("Your 3 personal skills");
		expect(summary).toHaveTextContent("Ada's workspace");
		expect(summary).toHaveTextContent("The paid subscriptions of Ada's workspace are canceled");
		expect(summary).toHaveTextContent("Analytical Engines");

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
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
	});

	it("keeps data retention when the profile cannot be read, and reads it again on Retry", async () => {
		mocks.client.getProfile.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 500, code: "internal" }));
		renderPage();
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
		await userEvent.click(retry);
		expect(await screen.findByTestId("profile-email")).toHaveTextContent("ada@example.com");
		expect(screen.getByText("Data retention")).toBeVisible();
		expect(screen.getByRole("button", { name: "Delete account" })).toBeVisible();
	});

	it("opens the delete dialog only once the page behind Settings was left", async () => {
		let left = () => {};
		mocks.navigate.mockReturnValueOnce(new Promise<void>((resolve) => { left = resolve; }));
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/" });
		expect(screen.queryByRole("dialog")).toBeNull();
		await act(async () => left());
		expect(await screen.findByRole("dialog", { name: "Delete your account?" })).toBeVisible();
	});

	it.each([
		["deleted", () => mocks.deleteAccount.mockResolvedValue({ status: "finishing", deletedAt: "2026-12-18T10:00:00Z" })],
		["already deleted", () => mocks.deleteAccount.mockRejectedValue(new CloudCpError("gone", { status: 410, code: "account_deleted" }))],
	])("keeps a failed sign-out after the account is %s visible, and retries only the sign-out", async (_outcome, answer) => {
		renderPage();
		await userEvent.click(await screen.findByRole("button", { name: "Delete account" }));
		const dialog = await screen.findByRole("dialog", { name: "Delete your account?" });
		mocks.navigate.mockClear();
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

describe("GitHub connector", () => {
	const connectedAs = (login: string) => ({ connected: true, login, installations: [] });
	const openExternal = vi.spyOn(aoBridge.app, "openExternal");

	beforeEach(async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await appI18n.changeLanguage("en");
		for (const mock of Object.values(mocks.client)) mock.mockReset();
		mocks.userId = "user-1";
		mocks.client.getProfile.mockResolvedValue(profile);
		mocks.client.getGitHubUser.mockResolvedValue({ connected: false, installations: [] });
		mocks.client.startGitHubUserAuthorization.mockResolvedValue({ authorizeUrl: "https://github.com/login/oauth/authorize?state=s", expiresAt: "" });
		mocks.client.disconnectGitHubUser.mockResolvedValue(undefined);
		openExternal.mockReset().mockResolvedValue(undefined);
	});
	afterEach(() => vi.useRealTimers());

	const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
	const poll = () => act(() => vi.advanceTimersByTimeAsync(2600));

	it("connects through GitHub's page, and Cancel stops waiting", async () => {
		renderPage();
		await user().click(await screen.findByRole("button", { name: "Connect GitHub" }));
		expect(await screen.findByText(/Waiting for GitHub/)).toBeVisible();
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://github.com/login/oauth/authorize?state=s"));
		await user().click(screen.getByRole("button", { name: "Cancel" }));
		expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeVisible();

		await user().click(screen.getByRole("button", { name: "Connect GitHub" }));
		mocks.client.getGitHubUser.mockRejectedValueOnce(new CloudCpError("bad gateway", { status: 502 }));
		await poll();
		expect(screen.getByText(/Waiting for GitHub/)).toBeVisible();
		mocks.client.getGitHubUser.mockResolvedValue(connectedAs("ada"));
		await poll();
		expect(await screen.findByText("ada")).toBeVisible();
		expect(screen.getByRole("button", { name: "Disconnect GitHub" })).toBeVisible();
	});

	it("names what stops before it disconnects, then connects another account", async () => {
		mocks.client.getGitHubUser.mockResolvedValue(connectedAs("ada"));
		mocks.client.getGitHubUserDisconnectImpact.mockResolvedValue({
			projects: [
				{ orgId: "o1", projectId: "p1", displayName: "Engine", people: 3 },
				{ orgId: "o1", projectId: "p2", displayName: "Notes", people: 0 },
			],
		});
		renderPage();
		await user().click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
		const dialog = await screen.findByRole("dialog");
		const rows = await within(dialog).findAllByRole("listitem");
		expect(rows.map((row) => row.textContent)).toEqual(["EngineShared with 3 people", "NotesOnly you"]);
		expect(within(dialog).getByText(/including your own and any running now/)).toBeVisible();
		expect(within(dialog).getByText(/same access restores them/)).toBeVisible();

		mocks.client.disconnectGitHubUser.mockRejectedValueOnce(new CloudCpError("offline", { status: 0 }));
		await user().click(within(dialog).getByRole("button", { name: "Disconnect GitHub" }));
		expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Couldn't reach/);
		await user().click(within(dialog).getByRole("button", { name: "Disconnect GitHub" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(screen.queryByText("ada")).toBeNull();

		await user().click(screen.getByRole("button", { name: "Connect GitHub" }));
		mocks.client.getGitHubUser.mockResolvedValue(connectedAs("grace"));
		await poll();
		expect(await screen.findByText("grace")).toBeVisible();
	});

	it.each([
		["the list fails to load", 500, /Couldn't check which projects/],
		["the server is too old to give it", 404, /can't tell which projects/],
	])("never implies nothing is affected when %s", async (_name, status, message) => {
		mocks.client.getGitHubUser.mockResolvedValue(connectedAs("ada"));
		mocks.client.getGitHubUserDisconnectImpact.mockRejectedValue(new CloudCpError("no", { status }));
		renderPage();
		await user().click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText(message)).toBeVisible();
		expect(within(dialog).queryByText(/No project depends/)).toBeNull();
		expect(within(dialog).queryAllByRole("button", { name: "Retry" })).toHaveLength(status === 500 ? 1 : 0);
	});

	it("offers to authorize again after the authorization ended, and to retry a failed load", async () => {
		mocks.client.getGitHubUser.mockRejectedValueOnce(new CloudCpError("offline", { status: 0 }));
		mocks.client.getGitHubUser.mockResolvedValue({ connected: false, login: "ada", authorizationEnded: true, installations: [] });
		renderPage();
		expect(await screen.findByText(/Couldn't reach/)).toBeVisible();
		await user().click(screen.getByRole("button", { name: "Retry" }));
		expect(await screen.findByText(/authorization for ada ended/)).toBeVisible();
		mocks.client.startGitHubUserAuthorization.mockRejectedValueOnce(new CloudCpError("down", { status: 503 }));
		await user().click(screen.getByRole("button", { name: "Authorize GitHub" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/ran into a problem/);
		expect(openExternal).not.toHaveBeenCalled();
	});
});
