import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { aoBridge } from "../../lib/bridge";
import { CliLinkSettings } from "./CliLinkSettingsRow";

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		cliLink: {
			inspect: vi.fn(),
			link: vi.fn(),
			unlink: vi.fn(),
			addToPath: vi.fn(),
		},
	},
}));

const inspect = aoBridge.cliLink.inspect as ReturnType<typeof vi.fn>;
const link = aoBridge.cliLink.link as ReturnType<typeof vi.fn>;
const unlink = aoBridge.cliLink.unlink as ReturnType<typeof vi.fn>;
const addToPath = aoBridge.cliLink.addToPath as ReturnType<typeof vi.fn>;

const appCli = "/Apps/Agent Orchestrator.app/Contents/Resources/daemon/ao";
const oldCli = "/Apps/Old.app/Contents/Resources/daemon/ao";

function status(current: object, extra: object = {}) {
	return { ok: true, status: { linkPath: "/tmp/bin/ao", proposedTarget: appCli, proposedVersion: "9.1.0", onPath: true, current, ...extra } };
}

beforeEach(async () => {
	await appI18n.changeLanguage("en");
	inspect.mockReset();
	link.mockReset();
	unlink.mockReset();
	addToPath.mockReset();
	inspect.mockResolvedValue(status({ kind: "stale", target: oldCli }));
	link.mockResolvedValue({ ok: true, changed: true, linkPath: "/tmp/bin/ao", targetPath: appCli, version: "9.1.0" });
	unlink.mockResolvedValue({ ok: true, changed: true, linkPath: "/tmp/bin/ao", targetPath: "", version: "" });
});

describe("CliLinkSettings", () => {
	it("says why where the app cannot install the command", async () => {
		inspect.mockResolvedValue({ ok: false, code: "unsupported", message: "Move Orchestrator to Applications before installing the ao command." });
		render(<CliLinkSettings />);
		expect(await screen.findByText(/Move Orchestrator to Applications/)).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByText("ao command")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
	});

	it("shows nothing where the command can never be installed", async () => {
		inspect.mockResolvedValue({ ok: false, code: "unsupported", message: "Windows is not supported.", hidden: true });
		const { container } = render(<CliLinkSettings />);
		await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
	});

	it("offers Install when there is no command yet", async () => {
		const user = userEvent.setup();
		inspect.mockResolvedValue(status({ kind: "missing" }));
		render(<CliLinkSettings />);
		expect(await screen.findByText(/nothing is downloaded/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Install" }));
		expect(link).toHaveBeenCalledWith(false, null);
	});

	it("shows a command that already points at this app as installed", async () => {
		inspect.mockResolvedValue(status({ kind: "linked", target: appCli, version: "9.1.0", managed: false }));
		render(<CliLinkSettings />);
		expect(await screen.findByText(/It updates with the app/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Install" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
	});

	it("confirms before repairing a command that runs a copy that moved", async () => {
		const user = userEvent.setup();
		render(<CliLinkSettings />);
		expect(await screen.findByText(/moved or is gone/)).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Repair" }));
		expect(link).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(link).toHaveBeenCalledWith(true, oldCli);
	});

	it("shows an inspect rejection instead of a permanent loading state", async () => {
		inspect.mockRejectedValue(new Error("marker access denied"));
		render(<CliLinkSettings />);
		expect(await screen.findByRole("alert")).toHaveTextContent("marker access denied");
		expect(screen.queryByText(/Checking the ao command/)).not.toBeInTheDocument();
	});

	it("requires confirmation before removing the target shown", async () => {
		const user = userEvent.setup();
		render(<CliLinkSettings />);
		await user.click(await screen.findByRole("button", { name: "Remove" }));
		expect(unlink).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(unlink).toHaveBeenCalledWith(true, oldCli);
	});

	it("leaves another ao alone and keeps Install disabled", async () => {
		inspect.mockResolvedValue(status({ kind: "foreign", target: null }));
		render(<CliLinkSettings />);
		expect(await screen.findByText(/runs first/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Install" })).toBeDisabled();
		expect(screen.queryByRole("button", { name: "Repair" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
	});

	it("offers Add to PATH when the installed command's folder is not on PATH", async () => {
		const user = userEvent.setup();
		const offPath = status(
			{ kind: "linked", target: appCli, version: "9.1.0", managed: true },
			{ linkPath: "/home/u/.local/bin/ao", onPath: false, home: "/home/u", pathSetup: { file: "/home/u/.zshrc", line: 'export PATH="$PATH:$HOME/.local/bin"', added: false } },
		);
		inspect.mockResolvedValue(offPath);
		addToPath.mockResolvedValue(offPath);
		render(<CliLinkSettings />);
		expect(await screen.findByText("~/.zshrc")).toBeInTheDocument();
		expect(screen.getByText("~/.local/bin/ao")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Add to PATH" }));
		expect(addToPath).toHaveBeenCalledTimes(1);
	});
});
