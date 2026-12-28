import { act, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { PageTopbar, PageTopbarSurface, PageTopbarTitle, PageTopbarTrailingAction, SessionTabsTopbar } from "./PageTopbar";

describe("PageTopbar", () => {
	it("renders the lead and right-aligned actions in one responsive container", () => {
		render(
			<PageTopbar
				actions={<button type="button">New task</button>}
				lead={<PageTopbarTitle as="h1">Board</PageTopbarTitle>}
			/>,
		);

		const header = screen.getByRole("banner");
		expect(header).toHaveClass("workspace-topbar-container", "center-panel-titlebar", "h-toolbar", "pr-(--gap-topbar-control)");
		expect(within(header).getByRole("heading", { name: "Board" })).toBeInTheDocument();
		expect(within(screen.getByTestId("workspace-topbar-actions")).getByRole("button", { name: "New task" })).toBeInTheDocument();
	});
});

describe("PageTopbarSurface", () => {
	beforeEach(() => useUiStore.setState({ settingsModal: null }));
	afterEach(() => useUiStore.setState({ settingsModal: null }));

	it("only mounts the trailing controls for workspace panels", () => {
		const view = render(<PageTopbarSurface><PageTopbar /></PageTopbarSurface>);
		expect(screen.queryByTestId("panel-topbar-controls")).not.toBeInTheDocument();

		view.rerender(<PageTopbarSurface notifications><PageTopbar /></PageTopbarSurface>);
		expect(screen.getByTestId("panel-topbar-controls")).toBeInTheDocument();

		view.rerender(<PageTopbarSurface><PageTopbar /></PageTopbarSurface>);
		expect(screen.queryByTestId("panel-topbar-controls")).not.toBeInTheDocument();
	});

	it("places session controls in the panel's trailing group", () => {
		render(
			<PageTopbarSurface notifications>
				<PageTopbarTrailingAction><button type="button">Toggle inspector</button></PageTopbarTrailingAction>
			</PageTopbarSurface>,
		);

		expect(within(screen.getByTestId("panel-topbar-controls")).getAllByRole("button")).toEqual([
			screen.getByRole("button", { name: "Toggle inspector" }),
		]);
	});

	it("hides session controls while settings replaces a still-mounted session", () => {
		render(
			<PageTopbarSurface notifications>
				<SessionTabsTopbar tabs={<div role="tablist" />} />
				<PageTopbarTrailingAction><button type="button">Toggle inspector</button></PageTopbarTrailingAction>
			</PageTopbarSurface>,
		);
		expect(screen.getByRole("button", { name: "Toggle inspector" })).toBeVisible();

		act(() => useUiStore.getState().openGlobalSettings("harness"));
		expect(screen.getByRole("tablist")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Toggle inspector" })).not.toBeInTheDocument();

		act(() => useUiStore.getState().closeSettings());
		expect(screen.getByRole("button", { name: "Toggle inspector" })).toBeVisible();
	});
});

describe("SessionTabsTopbar", () => {
	it("frames the tab strip and trailing actions at the shared toolbar height", () => {
		const { container } = render(
			<SessionTabsTopbar
				actions={<button type="button">Archive</button>}
				clearanceClassName="session-topbar-titlebar-clearance-mac"
				regionWidth={320}
				tabs={<div role="tablist" />}
			/>,
		);

		expect(container.firstElementChild).toHaveClass("h-toolbar", "bg-sidebar");
		const region = screen.getByTestId("session-terminal-region");
		expect(region).toHaveClass("session-topbar-titlebar-clearance-mac");
		expect(region).toHaveStyle({ width: "320px" });
		expect(screen.getByTestId("session-action-region")).toHaveClass("session-topbar-actions");
		expect(within(region).getByRole("tablist")).toBeInTheDocument();
	});

	it("drops the action region when fullscreen hides session actions", () => {
		render(<SessionTabsTopbar actions={<button type="button">Archive</button>} fullscreen hideActions tabs={<div role="tablist" />} />);

		expect(screen.queryByTestId("session-action-region")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Archive" })).not.toBeInTheDocument();
	});
});
