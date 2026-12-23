// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../../lib/cloud-cp";
import { FolderPushError } from "../../lib/cloud-folder-upload";
import { CloudRepoAddRow, useCloudRepoSources } from "./CloudRepoSources";
import type { BotView } from "./bot-ops";

const createGitHubRepository = vi.fn();
const connect = vi.fn();
const cancelConnect = vi.fn();
let connectError: string | undefined;
let connecting = false;
let installations: { accountLogin: string; userAuthorizationRequired?: boolean }[] = [];
let repositories: { fullName: string; isPrivate: boolean }[] = [];

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { createGitHubRepository } }) }));
let chosen: string[] = [];
let folders: Record<string, { remote: string; refusal?: Error }> = {};
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectories: async () => chosen } } }));
vi.mock("../../lib/cloud-folder-upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/cloud-folder-upload")>()),
	describeLocalFolder: async (path: string) => folders[path] ?? { remote: "" },
	pushFolderToCreatedRepository: vi.fn(),
}));
vi.mock("../CloudProjectSetup", () => ({
	useCloudGitHubAppConnection: () => ({ repositories: { data: repositories, refetch: vi.fn() }, activeInstallations: installations, appConnected: true, busy: connecting, connect, cancelConnect, error: connectError, authorizationRequired: installations.some((installation) => installation.userAuthorizationRequired) }),
	CloudGitHubConnectCard: ({ connection }: { connection: { connect: () => void } }) => <button type="button" onClick={connection.connect}>Connect repository</button>,
	CloudGitHubConnectionStatus: ({ connection }: { connection: { error?: string; busy: boolean; cancelConnect: () => void } }) => (
		<>
			{connection.busy ? <button type="button" onClick={connection.cancelConnect}>Cancel connecting</button> : null}
			{connection.error ? <p>{connection.error}</p> : null}
		</>
	),
}));

const onRepos = vi.fn();
function Sources({ existing = [] }: { existing?: string[] }) {
	const sources = useCloudRepoSources({ cloudOrgId: "org-1", enabled: true, existing, onRepos });
	return (
		<>
			<button type="button" onClick={sources.openFolder}>Open folder</button>
			<button type="button" onClick={sources.connect}>Connect more</button>
			{sources.authorization}
			{sources.element}
		</>
	);
}

async function uploadFolder() {
	render(<Sources />);
	await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
	await userEvent.click(await screen.findByRole("button", { name: "Create and upload" }));
}

describe("useCloudRepoSources", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		connectError = undefined;
		connecting = false;
		installations = [{ accountLogin: "acme" }];
		repositories = [];
		chosen = ["/code/test"];
		folders = {};
	});

	it("adds the folders already on GitHub together, says which can't be uploaded, and asks about the rest one at a time", async () => {
		repositories = [{ fullName: "acme/api", isPrivate: true }, { fullName: "acme/web", isPrivate: true }];
		chosen = ["/code/api", "/code/web", "/code/api-again", "/code/huge", "/a/notes", "/b/notes"];
		folders = {
			"/code/api": { remote: "git@github.com:acme/api.git" },
			"/code/web": { remote: "https://github.com/acme/web" },
			"/code/api-again": { remote: "https://github.com/acme/api.git" },
			"/code/huge": { remote: "", refusal: new FolderPushError("folder_too_large", "huge is too large to upload.") },
		};
		createGitHubRepository.mockImplementation(async (_org: string, { name }: { name: string }) => ({ repository: { fullName: `acme/${name}` } }));
		render(<Sources existing={["https://github.com/acme/web"]} />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		expect(await screen.findByText("Review before uploading notes")).toBeInTheDocument();
		// web is already there and api was picked twice.
		expect(onRepos.mock.calls).toEqual([[["https://github.com/acme/api"]]]);
		expect(screen.getByRole("alert")).toHaveTextContent("huge");
		await userEvent.click(screen.getByRole("button", { name: "Create and upload" }));
		await vi.waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("notes-2"));
		await userEvent.click(screen.getByRole("button", { name: "Create and upload" }));
		await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Create and upload" })).toBeNull());
		expect(createGitHubRepository.mock.calls.map(([, input]) => input.name)).toEqual(["notes", "notes-2"]);
	});

	it("retries only the save when an uploaded folder can't be added, never creating its repository twice", async () => {
		createGitHubRepository.mockResolvedValue({ repository: { fullName: "acme/test" } });
		onRepos.mockRejectedValueOnce(new Error("Couldn't add it."));
		await uploadFolder();
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add it.");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Retry" })).toBeNull());
		expect(createGitHubRepository).toHaveBeenCalledTimes(1);
		expect(onRepos).toHaveBeenLastCalledWith(["https://github.com/acme/test"]);
	});

	it("keeps Retry open once the uploaded repository has joined the bot meanwhile", async () => {
		createGitHubRepository.mockResolvedValue({ repository: { fullName: "acme/test" } });
		onRepos.mockRejectedValueOnce(new Error("Couldn't add it."));
		const { rerender } = render(<Sources />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		await userEvent.click(await screen.findByRole("button", { name: "Create and upload" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add it.");
		rerender(<Sources existing={["https://github.com/acme/test"]} />);
		expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
	});

	it("goes on to the next folder when one is left with Back, and does nothing when Finder is cancelled", async () => {
		chosen = ["/code/one", "/code/two"];
		render(<Sources />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		await screen.findByText("Review before uploading one");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		await screen.findByText("Review before uploading two");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		chosen = [];
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		expect(screen.queryByText(/Review before uploading/)).toBeNull();
		expect(onRepos).not.toHaveBeenCalled();
	});

	it("offers to change the GitHub App's access when it cannot create the folder's repository, as V1 Cloud does", async () => {
		createGitHubRepository.mockRejectedValue(new CloudCpError("The AO GitHub App on acme cannot create repositories.", { status: 422, code: "github_installation_ineligible" }));
		await uploadFolder();
		expect(await screen.findByRole("alert")).toHaveTextContent("cannot create repositories");
		await userEvent.click(screen.getByRole("button", { name: "Connect repository" }));
		expect(connect).toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeEnabled();
	});

	it("says why connecting to GitHub failed, beside the card, only for a connection started there", async () => {
		connectError = "GitHub didn't finish connecting.";
		createGitHubRepository.mockRejectedValue(new CloudCpError("The AO GitHub App on acme cannot create repositories.", { status: 422, code: "github_installation_ineligible" }));
		await uploadFolder();
		await screen.findByRole("alert");
		expect(screen.queryByText("GitHub didn't finish connecting.")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Connect repository" }));
		expect(await screen.findByText("GitHub didn't finish connecting.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeEnabled();
		await userEvent.click(screen.getByRole("button", { name: "Create and upload" }));
		await screen.findByRole("alert");
		expect(screen.queryByText("GitHub didn't finish connecting.")).toBeNull();
	});

	it("holds the upload while GitHub is connecting, and cancels the connection when the review is left", async () => {
		createGitHubRepository.mockRejectedValue(new CloudCpError("The AO GitHub App on acme cannot create repositories.", { status: 422, code: "github_installation_ineligible" }));
		await uploadFolder();
		await screen.findByRole("alert");
		connecting = true;
		await userEvent.click(screen.getByRole("button", { name: "Connect repository" }));
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(cancelConnect).toHaveBeenCalled();
	});

	it("shows a connection started elsewhere, with its Cancel, while it holds the upload", async () => {
		connecting = true;
		render(<Sources />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		expect(await screen.findByRole("button", { name: "Create and upload" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Cancel connecting" }));
		expect(cancelConnect).toHaveBeenCalled();
	});

	it("shows only the message for other refusals", async () => {
		createGitHubRepository.mockRejectedValue(new CloudCpError("test already exists and has commits.", { status: 409, code: "repository_create_refused" }));
		await uploadFolder();
		expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
		expect(screen.queryByRole("button", { name: "Connect repository" })).toBeNull();
	});
});

describe("a connection whose GitHub authorization ended", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		connectError = undefined;
		connecting = false;
		installations = [{ accountLogin: "acme", userAuthorizationRequired: true }];
		repositories = [{ fullName: "personal/notes", isPrivate: true }];
	});

	it("asks to authorize GitHub again", async () => {
		render(<Sources />);
		await userEvent.click(screen.getByRole("button", { name: "Authorize GitHub" }));
		expect(connect).toHaveBeenCalledTimes(1);
	});

	it("shows why authorizing failed and lets it be cancelled", async () => {
		connectError = "GitHub did not finish connecting. Try again.";
		connecting = true;
		render(<Sources />);
		expect(screen.getByText(connectError)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Cancel connecting" }));
		expect(cancelConnect).toHaveBeenCalledTimes(1);
	});

	it("keeps the reason when the sync after GitHub's approval fails, once the authorization is back", async () => {
		const { rerender } = render(<Sources />);
		await userEvent.click(screen.getByRole("button", { name: "Authorize GitHub" }));
		installations = [{ accountLogin: "acme" }];
		connectError = "Failed to load repositories.";
		rerender(<Sources />);
		expect(screen.queryByRole("button", { name: "Authorize GitHub" })).toBeNull();
		expect(screen.getByText(connectError)).toBeInTheDocument();
	});

	it("uploads a folder to any account the app is installed on, starting with the bot's first repo's", async () => {
		installations = [{ accountLogin: "personal" }, { accountLogin: "Acme" }];
		chosen = ["/code/test"];
		render(<Sources existing={["https://github.com/acme/api"]} />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		const owner = await screen.findByRole("combobox", { name: "Owner" });
		expect(owner).toBeEnabled();
		expect(owner).toHaveTextContent("Acme");
	});

	it("picks the upload owner once the installations load after the review opened", async () => {
		installations = [];
		chosen = ["/code/test"];
		const { rerender } = render(<Sources existing={["https://github.com/acme/api"]} />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		await screen.findByRole("combobox", { name: "Owner" });
		installations = [{ accountLogin: "personal" }, { accountLogin: "Acme" }];
		rerender(<Sources existing={["https://github.com/acme/api"]} />);
		expect(screen.getByRole("combobox", { name: "Owner" })).toHaveTextContent("Acme");
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeEnabled();
	});

	it("says why connecting more repositories failed while an account is already connected", async () => {
		installations = [{ accountLogin: "acme" }];
		connectError = "GitHub didn't finish connecting.";
		render(<Sources />);
		expect(screen.queryByText(connectError)).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Connect more" }));
		expect(await screen.findByText(connectError)).toBeInTheDocument();
		expect(connect).toHaveBeenCalledTimes(1);
	});

	it("refuses an upload whose repository would check out into the same folder as one the bot has, before creating it", async () => {
		installations = [{ accountLogin: "personal" }];
		chosen = ["/code/api"];
		render(<Sources existing={["https://github.com/acme/api"]} />);
		await userEvent.click(screen.getByRole("button", { name: "Open folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("personal/api would check out into the same folder as another repository (api).");
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeDisabled();
		await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "api-copy");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeEnabled();
		expect(createGitHubRepository).not.toHaveBeenCalled();
	});

	it("asks for nothing while every authorization holds", () => {
		installations = [{ accountLogin: "acme" }, { accountLogin: "personal" }];
		render(<Sources />);
		expect(screen.queryByRole("button", { name: "Authorize GitHub" })).toBeNull();
	});

	const openPicker = async (item: string) => {
		const bot = { id: "b1", name: "Nova", color: "red", objective: "", repos: [] } as unknown as BotView;
		render(<CloudRepoAddRow bot={bot} saveRepos={vi.fn()} cloudOrgId="org-1" trigger={<button type="button">Repo</button>} />);
		await userEvent.click(screen.getByRole("button", { name: "Repo" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: item }));
		return within(await screen.findByRole("dialog"));
	};

	it("offers only repositories to add while every account works", async () => {
		installations = [{ accountLogin: "acme" }, { accountLogin: "personal" }];
		const dialog = await openPicker("Add repositories");
		expect(dialog.getByRole("checkbox", { name: /personal\/notes/ })).toBeEnabled();
		expect(dialog.queryByRole("button", { name: "Authorize GitHub" })).toBeNull();
	});

	it("offers a working account's repositories beside authorizing the other account", async () => {
		installations = [{ accountLogin: "acme", userAuthorizationRequired: true }, { accountLogin: "personal" }];
		const dialog = await openPicker("Add repositories");
		await userEvent.click(dialog.getByRole("checkbox", { name: /personal\/notes/ }));
		expect(dialog.getByRole("button", { name: "Add" })).toBeEnabled();
		await userEvent.click(dialog.getByRole("button", { name: "Authorize GitHub" }));
		expect(connect).toHaveBeenCalledTimes(1);
	});

	it("offers only authorizing while no account works", async () => {
		installations = [{ accountLogin: "acme", userAuthorizationRequired: true }, { accountLogin: "personal", userAuthorizationRequired: true }];
		const dialog = await openPicker("Authorize GitHub");
		expect(dialog.queryByText("personal/notes")).toBeNull();
		await userEvent.click(dialog.getByRole("button", { name: "Authorize GitHub" }));
		expect(connect).toHaveBeenCalledTimes(1);
	});
});
