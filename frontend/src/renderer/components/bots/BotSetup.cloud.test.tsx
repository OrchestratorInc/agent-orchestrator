import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BotSetupRecord } from "../../lib/bot-setup";
import type { BotView } from "./bot-ops";

const { saveRepos, sources, asked } = vi.hoisted(() => ({
	saveRepos: vi.fn(),
	sources: { current: {} as Record<string, unknown> },
	asked: { current: {} as { existing: string[]; onRepos: (urls: string[]) => void } },
}));

vi.mock("../../hooks/useProjectBot", () => ({ useOrchestratorRepoFolders: () => [] }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: [] }), useRemoteHostWorkspacesQuery: () => ({ data: undefined }) }));
vi.mock("./BotRepoAdder", () => ({ useBotRepoAdding: () => ({ openFolder: vi.fn(), openClone: vi.fn(), elements: null }) }));
vi.mock("./bot-ops", () => ({
	useBotOps: () => ({ repoKind: "github", cloudOrgId: "org-1", saveRepos, savingRepos: false, recentRepos: [] }),
}));
vi.mock("./CloudRepoSources", async (importOriginal) => ({
	...(await importOriginal<typeof import("./CloudRepoSources")>()),
	useCloudRepoSources: (options: typeof asked.current) => {
		asked.current = options;
		return sources.current;
	},
}));

import { TooltipProvider } from "../ui/tooltip";
import { BotSetup } from "./BotSetup";

const bot = { id: "b1", name: "Nova", color: "red", objective: "", repos: [] } as unknown as BotView;
const repo = (fullName: string) => ({ url: `https://github.com/${fullName}`, fullName, owner: fullName.split("/")[0]!, isPrivate: true });
const connected = (extra: Record<string, unknown> = {}) => ({
	granted: [repo("acme/api"), repo("acme/web")],
	connected: true,
	connecting: false,
	connect: vi.fn(),
	openFolder: vi.fn(),
	busy: false,
	progress: undefined,
	asking: false,
	element: null,
	...extra,
});

function Harness({ repos = [] }: { repos?: string[] }) {
	const [record, setRecord] = useState<BotSetupRecord>({});
	return <TooltipProvider><BotSetup bot={repos.length ? { ...bot, repos: repos.map((path) => ({ path, name: path })) } as unknown as BotView : bot} record={record} onRecord={setRecord} /></TooltipProvider>;
}
const card = () => screen.getByRole("group", { name: "Which repos should I coordinate?" });

describe("BotSetup for a cloud orchestrator", () => {
	beforeEach(() => {
		saveRepos.mockReset().mockResolvedValue(undefined);
	});

	it("picks repos from a dropdown and lists the picked ones under it", async () => {
		sources.current = connected();
		const user = userEvent.setup();
		render(<Harness />);
		// No repo is a row until it is picked.
		expect(within(card()).queryByText("acme/api")).toBeNull();
		expect(within(card()).getByRole("button", { name: "Continue" })).toBeDisabled();

		const picker = within(card()).getByRole("button", { name: "Add repositories" });
		await user.click(picker);
		await user.click(await screen.findByRole("option", { name: "acme/api" }));
		// The dropdown stays open for the next one.
		await user.click(screen.getByRole("option", { name: "acme/web" }));
		await user.keyboard("{Escape}");

		const row = within(card()).getByRole("button", { name: /acme\/api/, pressed: true });
		// The picked repo sits below the dropdown, which stays where it was.
		expect(picker.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(within(card()).getByRole("button", { name: "Give access to more" })).toBeInTheDocument();

		await user.click(within(card()).getByRole("button", { name: "Continue" }));
		expect(saveRepos).toHaveBeenCalledWith(["https://github.com/acme/api", "https://github.com/acme/web"]);
	});

	it("holds Continue while two picked repos would check out into the same folder", async () => {
		sources.current = connected({ granted: [repo("acme/api"), repo("globex/api")] });
		const user = userEvent.setup();
		render(<Harness />);
		await user.click(within(card()).getByRole("button", { name: "Add repositories" }));
		await user.click(await screen.findByRole("option", { name: "acme/api" }));
		await user.click(screen.getByRole("option", { name: "globex/api" }));
		await user.keyboard("{Escape}");
		expect(within(card()).getByLabelText(/globex\/api would check out into the same folder as another repository \(api\)/)).toBeInTheDocument();
		expect(within(card()).getByRole("button", { name: "Continue" })).toBeDisabled();
		expect(saveRepos).not.toHaveBeenCalled();
	});

	it("lets an attached repo that was unticked be picked again through its folder", async () => {
		sources.current = connected();
		const url = "https://github.com/acme/api";
		render(<Harness repos={[url]} />);
		expect(asked.current.existing).toEqual([url]);
		await userEvent.click(within(card()).getByRole("button", { name: /acme\/api/, pressed: true }));
		// Folders are checked against these, so its checkout is no longer dropped as already there.
		expect(asked.current.existing).toEqual([]);
		act(() => asked.current.onRepos([url]));
		await userEvent.click(within(card()).getByRole("button", { name: "Continue" }));
		expect(saveRepos).toHaveBeenCalledWith([url]);
	});

	it("shows only the ways forward until GitHub is connected", () => {
		sources.current = connected({ granted: [], connected: false });
		render(<Harness />);
		expect(within(card()).queryByRole("combobox")).toBeNull();
		expect(within(card()).queryByText("Pick one or more.")).toBeNull();
		expect(within(card()).queryByRole("button", { name: "Continue" })).toBeNull();
		expect(within(card()).getByRole("button", { name: "Add a local folder" })).toBeInTheDocument();
		expect(within(card()).getByRole("button", { name: "Connect GitHub" })).toBeInTheDocument();
		expect(within(card()).getByRole("button", { name: "Add later" })).toBeInTheDocument();
	});

	it("shows a folder being uploaded on a row of its own, and holds Continue until it is in", () => {
		sources.current = connected({ busy: true, progress: { path: "/src/notes", folder: "notes", text: "Uploading notes to GitHub…" } });
		render(<Harness />);
		expect(within(card()).getByText("Uploading notes to GitHub…")).toHaveAttribute("role", "status");
		expect(within(card()).getByRole("button", { name: /notes/ })).toBeDisabled();
		expect(within(card()).getByRole("button", { name: "Continue" })).toBeDisabled();
	});

	it("shows a folder's card in place of the question, and the question again once the card is gone", () => {
		sources.current = connected({ asking: true, element: <div data-testid="folder-card">Review before uploading notes</div> });
		const { rerender } = render(<Harness />);
		expect(screen.getByTestId("folder-card")).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: "Which repos should I coordinate?" })).not.toBeInTheDocument();

		sources.current = connected();
		rerender(<Harness />);
		expect(screen.queryByTestId("folder-card")).not.toBeInTheDocument();
		expect(card()).toBeInTheDocument();
	});

	it("keeps Add repositories beside Authorize GitHub while another account works", () => {
		sources.current = connected({ needsAuthorization: false, authorization: <button type="button">Authorize GitHub</button> });
		render(<Harness />);
		expect(within(card()).getByRole("button", { name: "Add repositories" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Authorize GitHub" })).toBeInTheDocument();
	});

	it("asks to authorize GitHub in place of Add repositories while no account works", () => {
		sources.current = connected({ needsAuthorization: true, authorization: <button type="button">Authorize GitHub</button> });
		render(<Harness />);
		expect(within(card()).queryByRole("button", { name: "Add repositories" })).toBeNull();
		expect(within(card()).getByRole("button", { name: "Authorize GitHub" })).toBeInTheDocument();
	});

	it("keeps an error under the question, at its width", () => {
		sources.current = connected({ element: <p role="alert">That folder can't be read.</p> });
		render(<Harness />);
		expect(card()).toBeInTheDocument();
		expect(screen.getByRole("alert").parentElement).toHaveClass("max-w-[35rem]");
	});
});
