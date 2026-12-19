// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../../lib/cloud-cp";
import { useCloudRepoSources } from "./CloudRepoSources";

const createGitHubRepository = vi.fn();
const connect = vi.fn();
const cancelConnect = vi.fn();
let connectError: string | undefined;
let connecting = false;

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { createGitHubRepository } }) }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectory: async () => "/code/test" } } }));
vi.mock("../../lib/cloud-folder-upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/cloud-folder-upload")>()),
	describeLocalFolder: async () => ({ remote: "" }),
	pushFolderToCreatedRepository: vi.fn(),
}));
vi.mock("../CloudProjectSetup", () => ({
	useCloudGitHubAppConnection: () => ({ repositories: { data: [], refetch: vi.fn() }, activeInstallations: [{ accountLogin: "acme" }], appConnected: true, busy: connecting, connect, cancelConnect, error: connectError }),
	CloudGitHubConnectCard: ({ connection }: { connection: { connect: () => void } }) => <button type="button" onClick={connection.connect}>Connect repository</button>,
	CloudGitHubConnectionStatus: ({ connection }: { connection: { error?: string; busy: boolean; cancelConnect: () => void } }) => (
		<>
			{connection.busy ? <button type="button" onClick={connection.cancelConnect}>Cancel connecting</button> : null}
			{connection.error ? <p>{connection.error}</p> : null}
		</>
	),
}));

function Sources() {
	const sources = useCloudRepoSources({ cloudOrgId: "org-1", enabled: true, existing: [], onRepo: vi.fn() });
	return (
		<>
			<button type="button" onClick={sources.openFolder}>Open folder</button>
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
