import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, POST: apiMocks.post },
	apiErrorMessage: vi.fn((_error: unknown, fallback: string) => fallback),
}));

import { appI18n } from "../i18n";
import { checkRequirementsAgain, InstallAction, InstallDependencyDialog, isActiveInstallJob } from "./InstallDependencyDialog";

// A colored version probe followed by a carriage-return progress redraw.
const ANSI_OUTPUT = "\x1b[1m\x1b[32mtool 1.2.3\x1b[0m\nfetching 10%\rfetching 100%";
const PLAIN_OUTPUT = "tool 1.2.3\nfetching 100%";

type InstallRequest = { params: { path: { target: string } } };

describe("isActiveInstallJob", () => {
	it.each(["running", "installing", "verifying"])("treats %s as active", (status) => {
		expect(isActiveInstallJob({ target: "codex", status } as never)).toBe(true);
	});

	it.each(["succeeded", "failed", "unsupported", "interrupted"])("treats %s as terminal", (status) => {
		expect(isActiveInstallJob({ target: "codex", status } as never)).toBe(false);
	});
});

describe("checkRequirementsAgain", () => {
	it("forces an agent refresh before refetching startup requirements", async () => {
		const order: string[] = [];
		apiMocks.post.mockImplementation(async () => {
			order.push("refresh");
			return { data: {}, error: undefined };
		});
		const refetch = vi.fn(async () => {
			order.push("refetch");
		});

		await checkRequirementsAgain(refetch);

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/agents/refresh");
		expect(refetch).toHaveBeenCalledOnce();
		expect(order).toEqual(["refresh", "refetch"]);
	});
});

describe("InstallDependencyDialog", () => {
	it("uses the OpenCode 2 installer preview notice and legacy install endpoint", async () => {
		apiMocks.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/system/install/{target}") {
				return {
					data: { target: "opencode-v2", status: "idle", notice: "The daemon says this replaces OpenCode 1." },
					error: undefined,
				};
			}
			return { data: undefined, error: undefined };
		});
		apiMocks.post.mockResolvedValue({ data: { target: "opencode-v2", status: "installing" }, error: undefined });

		render(
			<InstallDependencyDialog
				requirements={[{ id: "harness", label: "Agent harness", required: true, satisfied: false }] as never}
				onRefetchRequirements={vi.fn()}
			/>,
		);

		const notice = await screen.findByText("The daemon says this replaces OpenCode 1.");
		expect(notice).toHaveAttribute("role", "status");
		// Every agent row carries its own Install; the notice sits under OpenCode 2's.
		const row = screen.getByText("OpenCode 2").closest(".settings-row-bar")?.parentElement as HTMLElement;
		expect(row).toContainElement(notice);
		await userEvent.click(within(row).getByRole("button", { name: "Install" }));

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/system/install/{target}", {
			params: { path: { target: "opencode-v2" } },
		});
	});

	it("shows the command a running install is executing", async () => {
		apiMocks.get.mockImplementation(async (path: string, request: InstallRequest) => {
			if (path === "/api/v1/system/install/{target}" && request.params.path.target === "codex") {
				return { data: { target: "codex", status: "running", command: "brew install codex" }, error: undefined };
			}
			return { data: undefined, error: undefined };
		});
		render(
			<InstallDependencyDialog
				requirements={[{ id: "harness", label: "Agent harness", required: true, satisfied: false }] as never}
				onRefetchRequirements={vi.fn()}
			/>,
		);

		// The dialog checks each install's plan as it opens; one already running shows what it runs.
		expect(await screen.findByText(/brew install codex/)).toBeInTheDocument();
	});

	it("shows a row busy from the click, so a second click can't start the install again", async () => {
		apiMocks.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/system/install/{target}") return { data: { target: "codex", status: "idle" }, error: undefined };
			return { data: undefined, error: undefined };
		});
		let answer: (value: unknown) => void = () => undefined;
		apiMocks.post.mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		render(
			<InstallDependencyDialog
				requirements={[{ id: "harness", label: "Agent harness", required: true, satisfied: false }] as never}
				onRefetchRequirements={vi.fn()}
			/>,
		);

		const row = within((await screen.findByText("Codex")).closest(".settings-row-bar")?.parentElement as HTMLElement);
		await userEvent.click(await row.findByRole("button", { name: "Install" }));
		// The daemon hasn't answered: the row says it's installing, with no Install to press again.
		expect(row.getByText("Installing…")).toBeInTheDocument();
		expect(row.queryByRole("button", { name: "Install" })).toBeNull();
		expect(apiMocks.post).toHaveBeenCalledOnce();
		answer({ data: { target: "codex", status: "succeeded" }, error: undefined });
	});

	it("surfaces a failed Check again refresh", async () => {
		apiMocks.post.mockResolvedValue({ data: undefined, error: { message: "daemon unavailable" } });
		const refetch = vi.fn();

		render(<InstallDependencyDialog requirements={[]} onRefetchRequirements={refetch} />);
		await userEvent.click(screen.getByRole("button", { name: "Check again" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh agent inventory.");
		expect(refetch).not.toHaveBeenCalled();
	});

	it("shows a failed install's captured output as plain text", async () => {
		apiMocks.get.mockImplementation(async (path: string, request: InstallRequest) => {
			if (path === "/api/v1/system/install/{target}" && request.params.path.target === "codex") {
				return { data: { target: "codex", status: "failed", error: "exit status 1", output: ANSI_OUTPUT }, error: undefined };
			}
			return { data: undefined, error: undefined };
		});
		render(
			<InstallDependencyDialog
				requirements={[{ id: "harness", label: "Agent harness", required: true, satisfied: false }] as never}
				onRefetchRequirements={vi.fn()}
			/>,
		);

		const output = await screen.findByText((_content, node) => node?.tagName === "PRE");
		expect(output.textContent).toBe(PLAIN_OUTPUT);
	});
});

describe("InstallAction", () => {
	it("shows a failed install's captured output as plain text", () => {
		const view = render(
			<InstallAction
				primaryLabel="Install"
				disabled={false}
				job={{ target: "gh", status: "failed", error: "exit status 1", output: ANSI_OUTPUT } as never}
				planChecked
				error={undefined}
				onInstall={vi.fn()}
				t={appI18n.t.bind(appI18n) as never}
			/>,
		);

		expect(view.container.querySelector("pre")?.textContent).toBe(PLAIN_OUTPUT);
	});

	it("omits the output block when the capture is only control sequences and whitespace", () => {
		const view = render(
			<InstallAction
				primaryLabel="Install"
				disabled={false}
				job={{ target: "gh", status: "failed", error: "exit status 1", output: "\x1b[?25l\x1b[0m\n" } as never}
				planChecked
				error={undefined}
				onInstall={vi.fn()}
				t={appI18n.t.bind(appI18n) as never}
			/>,
		);

		expect(view.container.querySelector("pre")).toBeNull();
	});
});
