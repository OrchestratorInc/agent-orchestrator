import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { captureRendererEvent } from "../lib/telemetry";
import { appI18n } from "../i18n";
import { DaemonFailureBanner } from "./DaemonFailureBanner";

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

describe("DaemonFailureBanner", () => {
	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		await appI18n.changeLanguage("en");
	});

	it("explains the startup directory for a configured command in translated details", async () => {
		await appI18n.changeLanguage("en");
		render(<DaemonFailureBanner status={{ state: "error", code: "identity_mismatch", details: "AO_DAEMON_COMMAND" }} />);
		fireEvent.click(screen.getByRole("button", { name: "Show details" }));
		expect(screen.getByText(/AO_DAEMON_COMMAND can only reclaim/).textContent).toContain("frontend/");
		await act(async () => { await appI18n.changeLanguage("de"); });
		expect(screen.getByText(/AO_DAEMON_COMMAND kann/).textContent).toContain("frontend/");
	});

	it("shows the daemon failure message, code, and actionable hint", () => {
		render(
			<DaemonFailureBanner
				status={{
					state: "stopped",
					code: "exited",
					message: "Orchestrator daemon exited with code 1",
					details: "go: go.mod requires go >= 1.25.7",
				}}
			/>,
		);

		expect(screen.getByRole("alert")).toHaveTextContent("Orchestrator daemon failed to start");
		expect(screen.getByRole("alert")).toHaveTextContent("Orchestrator daemon exited with code 1");
		expect(screen.getByText("exited")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Restart daemon" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show details" }));
		expect(screen.getByText("go: go.mod requires go >= 1.25.7")).toBeInTheDocument();
	});

	it("tells the user to update instead of offering a restart when a newer AO migrated the database", () => {
		render(
			<DaemonFailureBanner
				status={{
					state: "stopped",
					code: "exited",
					message: "Daemon exited with code 65",
					exitCode: 65,
					exitReason: "schema_newer",
					details: "open store: database schema is newer than this AO build",
				}}
			/>,
		);

		expect(screen.getByRole("alert")).toHaveTextContent("Orchestrator is out of date");
		expect(screen.getByRole("alert")).toHaveTextContent("A newer version of Orchestrator already updated your data. Install the latest version to open it.");
		expect(screen.queryByRole("button", { name: "Restart daemon" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show details" }));
		expect(screen.getByText("open store: database schema is newer than this AO build")).toBeInTheDocument();
	});

	it("resets copy feedback when failure details change", async () => {
		const { rerender } = render(
			<DaemonFailureBanner status={{ state: "stopped", code: "exited", details: "first failure" }} />,
		);

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
		});
		expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

		rerender(<DaemonFailureBanner status={{ state: "stopped", code: "exited", details: "second failure" }} />);

		expect(screen.getByRole("button", { name: "Copy details" })).toBeInTheDocument();
	});

	it("resets copy feedback after two seconds", async () => {
		vi.useFakeTimers();
		render(<DaemonFailureBanner status={{ state: "stopped", code: "exited", details: "failure" }} />);

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
		});
		expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

		act(() => vi.advanceTimersByTime(2_000));

		expect(screen.getByRole("button", { name: "Copy details" })).toBeInTheDocument();
	});

	it("renders nothing while the daemon is not in an error state", () => {
		const { container } = render(<DaemonFailureBanner status={{ state: "starting" }} />);

		expect(container).toBeEmptyDOMElement();
	});

	it("shows slow startup as progress without offering a restart", () => {
		render(
			<DaemonFailureBanner
				status={{
					state: "starting",
					message: "Orchestrator daemon is still starting. Session recovery can take a while.",
					details: "restoring session mer-3",
				}}
			/>,
		);

		expect(screen.getByRole("status")).toHaveTextContent("Orchestrator daemon is not ready yet");
		expect(screen.getByRole("status")).toHaveTextContent("Orchestrator daemon is still starting");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Restart daemon" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show details" }));
		expect(screen.getByText("restoring session mer-3")).toBeInTheDocument();
	});

	it("updates an already-mounted failure when the language changes", async () => {
		render(<DaemonFailureBanner status={{ state: "error", code: "not_ready" }} />);
		expect(screen.getByRole("button", { name: "Restart daemon" })).toBeInTheDocument();

		await act(() => appI18n.changeLanguage("zh-CN"));

		expect(screen.getByRole("button", { name: "重启守护进程" })).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("Orchestrator 守护进程尚未就绪");
	});

	it("restarts a daemon that timed out during startup", async () => {
		const restart = vi.spyOn(aoBridge.daemon, "restart").mockResolvedValue({ state: "starting" });
		render(
			<DaemonFailureBanner
				status={{
					state: "error",
					code: "not_ready",
					message: "Orchestrator daemon did not finish starting within 30 seconds.",
				}}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Restart daemon" }));

		await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
	});

	it("shows a restart failure inline", async () => {
		vi.spyOn(aoBridge.daemon, "restart").mockRejectedValue(new Error("Daemon did not stop"));
		render(<DaemonFailureBanner status={{ state: "error", code: "not_ready" }} />);

		fireEvent.click(screen.getByRole("button", { name: "Restart daemon" }));

		expect(await screen.findByText("Daemon did not stop")).toBeInTheDocument();
	});
});

describe("Report a problem telemetry", () => {
	beforeEach(() => vi.mocked(captureRendererEvent).mockClear());
	afterEach(() => vi.restoreAllMocks());

	it.each([true, false])("reports the terminal launch outcome when ok is %s", async (ok) => {
		const launch = vi.spyOn(aoBridge.triage, "launch").mockResolvedValue(ok ? { ok: true } : { ok: false, error: "report.terminalFailed" });
		render(<DaemonFailureBanner status={{ state: "error", code: "not_ready" }} />);
		fireEvent.click(screen.getByRole("button", { name: "Report a problem" }));
		expect(launch).toHaveBeenCalledWith();
		await waitFor(() => expect(captureRendererEvent).toHaveBeenCalledExactlyOnceWith("ao.renderer.support_submitted", { destination: "terminal", outcome: ok ? "succeeded" : "failed" }));
		if (!ok) expect(screen.getByText("Could not open a terminal. Try again.")).toBeInTheDocument();
	});

	it("reports a failed terminal launch when IPC rejects", async () => {
		vi.spyOn(aoBridge.triage, "launch").mockRejectedValue(new Error("IPC unavailable"));
		render(<DaemonFailureBanner status={{ state: "error", code: "not_ready" }} />);
		fireEvent.click(screen.getByRole("button", { name: "Report a problem" }));
		expect(await screen.findByText("Could not start the report. Try again.")).toBeInTheDocument();
		expect(captureRendererEvent).toHaveBeenCalledExactlyOnceWith("ao.renderer.support_submitted", { destination: "terminal", outcome: "failed" });
	});
});
