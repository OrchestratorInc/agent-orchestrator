// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../../lib/cloud-cp";
import { useCloudRepoSources } from "./CloudRepoSources";

const createGitHubRepository = vi.fn();
const connect = vi.fn();

vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { createGitHubRepository } }) }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectory: async () => "/code/test" } } }));
vi.mock("../../lib/cloud-folder-upload", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/cloud-folder-upload")>()),
	// A folder that is on no GitHub: it is uploaded to a new private repository.
	describeLocalFolder: async () => ({ remote: "" }),
	pushFolderToCreatedRepository: vi.fn(),
}));
vi.mock("../CloudProjectSetup", () => ({
	useCloudGitHubAppConnection: () => ({ repositories: { data: [], refetch: vi.fn() }, activeInstallations: [{ accountLogin: "acme" }], appConnected: true, busy: false, connect }),
	CloudGitHubConnectCard: ({ connection }: { connection: { connect: () => void } }) => <button type="button" onClick={connection.connect}>Connect repository</button>,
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
	beforeEach(() => vi.clearAllMocks());

	it("offers to change the GitHub App's access when it cannot create the folder's repository, as V1 Cloud does", async () => {
		createGitHubRepository.mockRejectedValue(new CloudCpError("The AO GitHub App on acme cannot create repositories.", { status: 422, code: "github_installation_ineligible" }));
		await uploadFolder();
		expect(await screen.findByRole("alert")).toHaveTextContent("cannot create repositories");
		await userEvent.click(screen.getByRole("button", { name: "Connect repository" }));
		expect(connect).toHaveBeenCalled();
		// Back from GitHub, the same review card creates and uploads it again.
		expect(screen.getByRole("button", { name: "Create and upload" })).toBeEnabled();
	});

	it("shows only the message for other refusals", async () => {
		createGitHubRepository.mockRejectedValue(new CloudCpError("test already exists and has commits.", { status: 409, code: "repository_create_refused" }));
		await uploadFolder();
		expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
		expect(screen.queryByRole("button", { name: "Connect repository" })).toBeNull();
	});
});
