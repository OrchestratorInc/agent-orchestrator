import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { chooseDirectories, cloneHost, picker } = vi.hoisted(() => ({ chooseDirectories: vi.fn(), cloneHost: vi.fn(), picker: vi.fn() }));

vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectories } } }));
vi.mock("../../hooks/usePreparedClone", () => ({ usePreparedClone: (hostId?: string) => cloneHost(hostId) ?? ({ cancel: vi.fn(), prepare: vi.fn(), cleanup: vi.fn(), checkDestination: vi.fn() }) }));
vi.mock("../CloneRepositoryDialog", async (importOriginal) => ({
	...(await importOriginal<typeof import("../CloneRepositoryDialog")>()),
	default: ({ open, value, disabled, error, onContinue, onCancel, onClose, onUseExisting }: { open: boolean; value: { destinationParent: string }; disabled: boolean; error: string | null; onContinue: (selection: object) => void; onCancel: () => void; onClose: () => void; onUseExisting: (path: string) => void }) => open ? (
		<div>
			<p>into {value.destinationParent}</p>
			{error ? <p role="alert">{error}</p> : null}
			<button type="button" disabled={disabled} onClick={() => onContinue({ remoteUrl: "https://github.com/acme/api.git", destinationParent: "/srv" })}>clone</button>
			<button type="button" onClick={onCancel}>cancel clone</button>
			<button type="button" onClick={onClose}>close dialog</button>
			<button type="button" onClick={() => onUseExisting("/srv/old")}>use existing</button>
		</div>
	) : null,
}));
vi.mock("../RemoteDirectoryPicker", () => ({
	RemoteDirectoryPicker: (props: { hostId: string; onChoose: (path: string) => void }) => {
		picker(props.hostId);
		return <button type="button" onClick={() => props.onChoose("/srv/api")}>choose /srv/api</button>;
	},
}));

import { BotRepoAdder } from "./BotRepoAdder";
import { type BotOps, BotOpsProvider } from "./bot-ops";

function show(host?: BotOps["host"]) {
	const onAdd = vi.fn();
	const onAddFolders = vi.fn();
	const ops = { host, sessions: { data: [], isLoading: false, failed: false } } as unknown as BotOps;
	render(<BotOpsProvider ops={ops}><BotRepoAdder onAdd={onAdd} onAddFolders={onAddFolders} /></BotOpsProvider>);
	return Object.assign(onAdd, { onAddFolders });
}

describe("BotRepoAdder", () => {
	beforeEach(() => {
		chooseDirectories.mockReset().mockResolvedValue(["/Users/me/api", "/Users/me/web"]);
		picker.mockReset();
		cloneHost.mockReset();
		window.localStorage.clear();
	});

	const openClone = async () => {
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Clone a repo" }));
		await userEvent.click(screen.getByRole("button", { name: "clone" }));
	};

	it("adds nothing when the clone is cancelled while its folder is handed over", async () => {
		let handOver = () => {};
		const cleanup = vi.fn(() => new Promise<void>((resolve) => { handOver = resolve; }));
		cloneHost.mockReturnValue({ cancel: vi.fn(), prepare: vi.fn(async () => ({ path: "/srv/api" })), cleanup, matches: () => false, current: () => null });
		const onAdd = show({ id: "box-b", label: "Box B" });
		await openClone();
		await waitFor(() => expect(cleanup).toHaveBeenCalled());
		await userEvent.click(screen.getByRole("button", { name: "cancel clone" }));
		// The dialog is free again at once, before the hand-over settles.
		expect(screen.getByRole("button", { name: "clone" })).toBeEnabled();
		await act(async () => handOver());
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("adds nothing when the page is left while the folder is handed over", async () => {
		let handOver = () => {};
		const release = vi.fn(() => new Promise<void>((resolve) => { handOver = resolve; }));
		cloneHost.mockReturnValue({ cancel: vi.fn(), prepare: vi.fn(async () => ({ path: "/srv/api" })), cleanup: release, matches: () => false, current: () => null });
		const onAdd = show({ id: "box-b", label: "Box B" });
		await openClone();
		await waitFor(() => expect(release).toHaveBeenCalled());
		cleanup();
		await act(async () => handOver());
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("stops adding a folder already there when the dialog is closed", async () => {
		let settle = () => {};
		const onAdd = show({ id: "box-b", label: "Box B" });
		onAdd.mockReturnValue(new Promise<void>((resolve) => { settle = resolve; }));
		const open = async () => {
			await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Clone a repo" }));
		};
		await open();
		await userEvent.click(screen.getByRole("button", { name: "use existing" }));
		const signal = onAdd.mock.lastCall?.[1] as AbortSignal;
		expect(signal.aborted).toBe(false);
		await userEvent.click(screen.getByRole("button", { name: "close dialog" }));
		expect(signal.aborted).toBe(true);
		// Settling late does not close a dialog opened since.
		await open();
		await act(async () => settle());
		expect(screen.getByRole("button", { name: "use existing" })).toBeInTheDocument();
	});

	it("still offers a clone when storage is blocked", async () => {
		const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
		try {
			show({ id: "box-b", label: "Box B" });
			await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Clone a repo" }));
			expect(screen.getByText("into ~/ao/projects")).toBeInTheDocument();
		} finally {
			read.mockRestore();
		}
	});

	it("remembers a machine's last clone folder for that machine only", async () => {
		const done = { cancel: vi.fn(), prepare: vi.fn(async () => ({ path: "/srv/api" })), cleanup: vi.fn(), matches: () => false, current: () => null };
		cloneHost.mockReturnValue(done);
		const reopen = async (host?: BotOps["host"]) => {
			cleanup();
			show(host);
			await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
			await userEvent.click(screen.getByRole("menuitem", { name: "Clone a repo" }));
		};
		const onAdd = show({ id: "box-b", label: "Box B" });
		await openClone();
		await waitFor(() => expect(onAdd).toHaveBeenCalled());
		await reopen({ id: "box-b", label: "Box B" });
		expect(screen.getByText("into /srv")).toBeInTheDocument();
		await reopen();
		expect(screen.getByText("into ~/ao/projects")).toBeInTheDocument();
	});

	it("finishes a clone whose hand-over failed instead of cloning again", async () => {
		let prepared: { path: string } | null = null;
		const prepare = vi.fn(async () => (prepared = { path: "/srv/api" }));
		const cleanup = vi.fn().mockRejectedValueOnce(new Error("host dropped")).mockResolvedValue(undefined);
		cloneHost.mockReturnValue({ cancel: vi.fn(), prepare, cleanup, matches: () => prepared !== null, current: () => prepared });
		const onAdd = show({ id: "box-b", label: "Box B" });
		await openClone();
		await screen.findByRole("alert");
		await userEvent.click(screen.getByRole("button", { name: "clone" }));
		await waitFor(() => expect(onAdd).toHaveBeenCalledWith("/srv/api", expect.any(AbortSignal)));
		expect(prepare).toHaveBeenCalledTimes(1);
	});

	it("adds folders from this machine, or clones one, for an orchestrator here", async () => {
		const onAdd = show();
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(screen.getByRole("menuitem", { name: "Clone a repo" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Add a local folder" }));
		expect(chooseDirectories).toHaveBeenCalled();
		expect(onAdd.onAddFolders).toHaveBeenCalledWith(["/Users/me/api", "/Users/me/web"]);
	});

	it("picks a self-hosted orchestrator's folder on its machine, and clones there", async () => {
		const onAdd = show({ id: "box-b", label: "Box B" });
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(screen.getByRole("menuitem", { name: "Clone a repo" })).toBeInTheDocument();
		expect(cloneHost).toHaveBeenLastCalledWith("box-b");
		await userEvent.click(screen.getByRole("menuitem", { name: "Add a folder on Box B" }));
		expect(chooseDirectories).not.toHaveBeenCalled();
		expect(picker).toHaveBeenCalledWith("box-b");
		await userEvent.click(screen.getByRole("button", { name: "choose /srv/api" }));
		expect(onAdd.onAddFolders).toHaveBeenCalledWith(["/srv/api"]);
	});
});
