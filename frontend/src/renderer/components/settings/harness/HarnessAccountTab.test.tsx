import { cleanup, render, screen } from "@testing-library/react";
import type { TFunction } from "i18next";
import { appI18n } from "../../../i18n";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentAuthPlan } from "../../../hooks/useAgentAuth";
import type { InstallJob } from "../../../hooks/useHarnessUpdates";
import { agentReadiness } from "../../../test/agent-readiness-fixtures";
import { describeHarness } from "./describe-harness";
import { HarnessAccountTab } from "./HarnessAccountTab";

afterEach(cleanup);

vi.mock("../AgentAccountsSection", () => ({
	AgentAccountsPanel: ({ cliLoginPanel }: { cliLoginPanel?: React.ReactNode }) => <div data-testid="accounts-panel">{cliLoginPanel}</div>,
}));

function details(freshness: "fresh" | "stale" = "fresh") {
	return describeHarness({
		agentId: "goose", t: appI18n.t.bind(appI18n) as TFunction, language: "en",
		readinessAgent: agentReadiness("goose", "goose", { authentication: "authorized", freshness }),
		authPlan: { available: true, action: "login" } as AgentAuthPlan,
		installed: true, pending: false, readinessPending: false, readinessFailed: false,
		authPlansPending: false, authPlansFailed: false, authWorkflow: null,
	});
}

function renderTab(props: Partial<ComponentProps<typeof HarnessAccountTab>> = {}) {
	return render(<HarnessAccountTab details={details()} authWorkflowActive={false} copied={false} diagnosticsExpanded={false}
		onToggleDiagnostics={vi.fn()} onCopyDiagnostics={vi.fn()} onInstall={vi.fn()} onSelectMethod={vi.fn()} onCopyCommand={vi.fn()} onUpdate={vi.fn()}
		onLogin={vi.fn()} onConnect={vi.fn()} onLogout={vi.fn()} onVerify={vi.fn()} onCloseAuth={vi.fn()} onRetryAuth={vi.fn()} onTerminalState={vi.fn()} {...props} />);
}

describe("HarnessAccountTab sign-in row", () => {
	it("marks a fresh sign-in with the same green tone the Health tab uses", () => {
		renderTab();
		expect(screen.getByText("Connected", { selector: "span" }).querySelector(".bg-success")).not.toBeNull();
	});

	it("drops the green mark once the sign-in check is stale", () => {
		renderTab({ details: details("stale") });
		expect(screen.getByText("Connected", { selector: "span" }).querySelector(".bg-success")).toBeNull();
	});

	it("announces a verified sign-in and hands focus to the login action", () => {
		const view = renderTab({ loginPanel: <button type="button">Save and verify</button> });
		const announcer = view.container.querySelector("[data-signed-in-announcer]");
		expect(announcer).toHaveTextContent("");
		// It is not a status role, so the tab's own progress statuses stay unique.
		expect(screen.queryByRole("status")).toBeNull();
		view.rerender(<HarnessAccountTab details={details()} authWorkflowActive={false} signedIn copied={false} diagnosticsExpanded={false}
			onToggleDiagnostics={vi.fn()} onCopyDiagnostics={vi.fn()} onInstall={vi.fn()} onSelectMethod={vi.fn()} onCopyCommand={vi.fn()} onUpdate={vi.fn()}
			onLogin={vi.fn()} onConnect={vi.fn()} onLogout={vi.fn()} onVerify={vi.fn()} onCloseAuth={vi.fn()} onRetryAuth={vi.fn()} onTerminalState={vi.fn()} />);
		expect(announcer).toHaveTextContent("Connected");
		expect(screen.getByRole("button", { name: "Log in again" })).toHaveFocus();
	});
});

describe("HarnessAccountTab diagnostics", () => {
	function withDiagnostics(output?: string) {
		const job = { agentId: "goose", status: "failed", method: "npm", error: "install failed", output } as unknown as InstallJob;
		return { ...details(), hasDiagnostics: true, job };
	}

	it("labels the copy button Copy diagnostics before a copy", () => {
		const view = renderTab({ details: withDiagnostics(), diagnosticsExpanded: true });
		const button = view.container.querySelector("[data-harness-copy-diagnostics]");
		expect(button).toHaveAccessibleName("Copy diagnostics");
	});

	it("confirms a copy with a check and Copied, like the Health tab", () => {
		const view = renderTab({ details: withDiagnostics(), diagnosticsExpanded: true, copied: true });
		const button = view.container.querySelector("[data-harness-copy-diagnostics]");
		expect(button).toHaveAccessibleName("Copied");
		expect(button?.querySelector(".icon-check")).not.toBeNull();
		expect(button?.querySelector(".icon-copy")).toBeNull();
	});

	it("shows captured output as plain text and copies the raw capture", () => {
		const raw = "\x1b[1m\x1b[32mgoose 1.2.3\x1b[0m\nfetching 10%\rfetching 100%";
		const onCopyDiagnostics = vi.fn();
		const view = renderTab({ details: withDiagnostics(raw), diagnosticsExpanded: true, onCopyDiagnostics });
		expect(view.container.querySelector("[data-harness-diagnostics] pre")?.textContent).toBe("goose 1.2.3\nfetching 100%");
		(view.container.querySelector("[data-harness-copy-diagnostics]") as HTMLButtonElement).click();
		expect(onCopyDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ output: raw }));
	});

	it("omits the output block when the capture is only control sequences and a newline", () => {
		const view = renderTab({ details: withDiagnostics("\x1b[?25l\x1b[0m\n"), diagnosticsExpanded: true });
		expect(view.container.querySelector("[data-harness-diagnostics] pre")).toBeNull();
	});
});

describe("HarnessAccountTab npm install failure", () => {
	const rawError = "exit status 1";
	const rawOutput = "npm error code ENOTFOUND\nnpm error network request to https://registry.example.test/goose failed, reason: getaddrinfo ENOTFOUND registry.example.test";
	function failedNpmInstall(failureCause: InstallJob["failureCause"]) {
		const job = { agentId: "goose", status: "failed", method: "npm", error: rawError, output: rawOutput, failureCause } as unknown as InstallJob;
		return describeHarness({
			agentId: "goose", t: appI18n.t.bind(appI18n) as TFunction, language: "en", job,
			installed: false, pending: false, readinessPending: false, readinessFailed: false,
			authPlansPending: false, authPlansFailed: false, authWorkflow: null,
		});
	}

	it("summarizes a registry failure and keeps the raw output in diagnostics", () => {
		renderTab({ details: failedNpmInstall("network"), diagnosticsExpanded: true });
		const alert = screen.getByRole("alert");
		expect(alert).toHaveTextContent("Couldn't reach the npm registry. Check this machine's network or proxy, then try again.");
		expect(alert).not.toHaveTextContent(rawError);
		expect(alert).not.toHaveTextContent("registry.example.test");
		expect(document.querySelector("[data-harness-diagnostics]")).toHaveTextContent(rawError);
		expect(document.querySelector("[data-harness-diagnostics] pre")).toHaveTextContent("registry.example.test");
	});

	it("keeps the existing message for a failure it does not recognize", () => {
		renderTab({ details: failedNpmInstall("exit_nonzero") });
		expect(screen.getByRole("alert")).toHaveTextContent(rawError);
	});
});

describe("HarnessAccountTab failed update", () => {
	function failedUpdate(error: string, latestVersion: string) {
		const startedAt = "2026-12-29T00:00:00Z";
		return describeHarness({
			agentId: "goose", t: appI18n.t.bind(appI18n) as TFunction, language: "en",
			job: { target: "goose", status: "failed", method: "npm", error, failureCause: "exit_nonzero", startedAt } as unknown as InstallJob,
			attempt: { operation: "update", startedAt },
			advisoryQuery: { data: { agentId: "goose", checkedAt: startedAt, currentVersion: "1.0.0", latestVersion, maintenanceMethod: "npm", status: latestVersion === "1.0.0" ? "current" : "behind_latest" }, isError: false, isPending: false, isFetching: false },
			installed: true, pending: false, readinessPending: false, readinessFailed: false,
			authPlansPending: false, authPlansFailed: false, authWorkflow: null,
		});
	}

	it.each([
		["hides the check while the update is still needed", "exit status 1", "2.0.0", false],
		["offers the check when the error asks for it", "Install it another way, then check the installation again.", "2.0.0", true],
		["offers the check once the agent is current", "exit status 1", "1.0.0", true],
	])("%s", (_name, error, latestVersion, offered) => {
		renderTab({ details: failedUpdate(error, latestVersion) });
		expect(screen.queryAllByRole("button", { name: "Check installation" })).toHaveLength(offered ? 1 : 0);
	});
});

describe("HarnessAccountTab with accounts", () => {
	it("hands the CLI's sign-in to the accounts list, with no Account card of its own", () => {
		const claude = describeHarness({
			agentId: "claude-code", t: appI18n.t.bind(appI18n) as TFunction, language: "en",
			readinessAgent: agentReadiness("claude-code", "Claude Code", { authentication: "authorized" }),
			authPlan: { available: true, action: "login" } as AgentAuthPlan,
			installed: true, pending: false, readinessPending: false, readinessFailed: false,
			authPlansPending: false, authPlansFailed: false, authWorkflow: null,
		});
		renderTab({ details: claude, loginPanel: <button type="button">Save and verify</button> });
		expect(screen.getByTestId("accounts-panel")).toContainElement(screen.getByRole("button", { name: "Save and verify" }));
		expect(screen.queryByRole("heading", { name: "Account" })).toBeNull();
	});
});
