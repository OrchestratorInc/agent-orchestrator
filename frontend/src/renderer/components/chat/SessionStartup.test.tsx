import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { SessionProvisionStep } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";
import { SessionStartup, startupStatusLabel } from "./SessionStartup";

vi.mock("../../lib/bridge", () => ({ aoBridge: { clipboard: { writeText: vi.fn() } } }));

const steps: SessionProvisionStep[] = [
	{ id: "worktree", status: "running" },
	{ id: "agent", status: "pending" },
];

function show(props: Partial<Parameters<typeof SessionStartup>[0]>) {
	return render(
		<TooltipProvider>
			<SessionStartup failed steps={steps} agentName="Codex" {...props} />
		</TooltipProvider>,
	);
}

describe("startupStatusLabel", () => {
	it("shows the active running step directly", () => {
		expect(startupStatusLabel({ failed: false, steps, agentName: "Codex" }, appI18n.t)).toBe("Preparing your workspace");
		expect(
			startupStatusLabel(
				{
					failed: false,
					steps: [
						{ id: "worktree", status: "done" },
						{ id: "agent", status: "running" },
					],
					agentName: "AGY",
				},
				appI18n.t,
			),
		).toBe("Getting AGY ready");
	});

	it("falls back to the generic label when no step is running and shows failure when failed", () => {
		expect(
			startupStatusLabel({ failed: false, steps: [{ id: "worktree", status: "done" }], agentName: "AGY" }, appI18n.t),
		).toBe("Setting up session");
		expect(startupStatusLabel({ failed: true, steps, agentName: "AGY" }, appI18n.t)).toBe("Session setup failed");
		expect(startupStatusLabel({ failed: false, steps, agentName: "AGY", label: "Custom label" }, appI18n.t)).toBe("Custom label");
	});
});

describe("SessionStartup default branch unresolved recovery", () => {
	it("shows guidance and a Project settings button when the default branch is unresolved", () => {
		const onOpenProjectSettings = vi.fn();
		show({
			error: 'spawn paceui.com-1: workspace: workspace: default branch is unresolved: could not resolve remote "origin" HEAD',
			onOpenProjectSettings,
			onRetry: vi.fn(),
		});
		const startup = within(screen.getByTestId("session-startup"));
		expect(startup.getByText("Choose a base branch in project settings, then start again.")).toBeInTheDocument();
		const settingsButton = startup.getByRole("button", { name: "Project settings" });
		settingsButton.click();
		expect(onOpenProjectSettings).toHaveBeenCalledTimes(1);
	});

	it("does not show Project settings for unrelated startup failures", () => {
		show({
			error: "could not create the worktree",
			onOpenProjectSettings: vi.fn(),
			onRetry: vi.fn(),
		});
		const startup = within(screen.getByTestId("session-startup"));
		expect(startup.queryByRole("button", { name: "Project settings" })).not.toBeInTheDocument();
	});
});
