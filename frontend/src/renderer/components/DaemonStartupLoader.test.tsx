import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DaemonStartupLoader } from "./DaemonStartupLoader";

vi.mock("../hooks/useSystemRequirementsGate", () => ({
	useSystemRequirementsGate: () => ({
		query: { isSuccess: true, refetch: vi.fn() },
		requirements: [
			{ id: "git", label: "git", satisfied: true, required: true, detail: "/usr/bin/git" },
			{ id: "gh", label: "gh", satisfied: true, required: false, detail: "/usr/bin/gh" },
		],
		blocked: false,
		requirementsBlocked: false,
	}),
}));

describe("DaemonStartupLoader", () => {
	it("shows only the mascot and announces startup to assistive tech", () => {
		render(<DaemonStartupLoader />);

		const status = screen.getByRole("status", { name: "Orchestrator is starting" });
		expect(status.textContent).toBe("");
		expect(status.querySelector("img")).not.toBeNull();
	});

	it("hides a translucent shell only when it stands alone, not beside the saved sidebar", () => {
		const view = render(<div className="app-shell-root"><DaemonStartupLoader /></div>);
		expect(view.container.firstElementChild).toHaveAttribute("data-startup-screen");
		view.rerender(<div className="app-shell-root"><DaemonStartupLoader besideSidebar /></div>);
		expect(view.container.firstElementChild).not.toHaveAttribute("data-startup-screen");
	});
});
