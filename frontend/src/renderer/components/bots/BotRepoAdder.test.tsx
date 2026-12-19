import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { chooseDirectory, cloneHost, picker } = vi.hoisted(() => ({ chooseDirectory: vi.fn(), cloneHost: vi.fn(), picker: vi.fn() }));

vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { chooseDirectory } } }));
vi.mock("../../hooks/usePreparedClone", () => ({ usePreparedClone: (hostId?: string) => cloneHost(hostId) ?? ({ cancel: vi.fn(), prepare: vi.fn(), cleanup: vi.fn(), checkDestination: vi.fn() }) }));
vi.mock("../CloneRepositoryDialog", () => ({ default: () => null, LAST_CLONE_DESTINATION_KEY: "clone-destination" }));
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
	const ops = { host, sessions: { data: [], isLoading: false, failed: false } } as unknown as BotOps;
	render(<BotOpsProvider ops={ops}><BotRepoAdder onAdd={onAdd} /></BotOpsProvider>);
	return onAdd;
}

describe("BotRepoAdder", () => {
	beforeEach(() => {
		chooseDirectory.mockReset().mockResolvedValue("/Users/me/api");
		picker.mockReset();
	});

	it("adds a folder from this machine, or clones one, for an orchestrator here", async () => {
		const onAdd = show();
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(screen.getByRole("menuitem", { name: "Clone a repo" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Open a local folder" }));
		expect(chooseDirectory).toHaveBeenCalled();
		expect(onAdd).toHaveBeenCalledWith("/Users/me/api");
	});

	it("picks a self-hosted orchestrator's folder on its machine, and clones there", async () => {
		const onAdd = show({ id: "box-b", label: "Box B" });
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(screen.getByRole("menuitem", { name: "Clone a repo" })).toBeInTheDocument();
		expect(cloneHost).toHaveBeenLastCalledWith("box-b");
		await userEvent.click(screen.getByRole("menuitem", { name: "Open a folder on Box B" }));
		expect(chooseDirectory).not.toHaveBeenCalled();
		expect(picker).toHaveBeenCalledWith("box-b");
		await userEvent.click(screen.getByRole("button", { name: "choose /srv/api" }));
		expect(onAdd).toHaveBeenCalledWith("/srv/api");
	});
});
