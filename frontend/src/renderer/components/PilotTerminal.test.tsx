import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findTab, initialLayout, panes, tabKey } from "../lib/pilot-layout";
import { usePilotLayoutStore } from "../stores/pilot-layout-store";
import { PilotDragProvider } from "./PilotDrag";
import { PilotPanes } from "./PilotPanes";
import { TooltipProvider } from "./ui/tooltip";

const shells = vi.hoisted(() => ({
	list: [] as { handleId: string; title: string; createdAt: string; workingDir: string }[],
	opened: vi.fn(),
	closed: vi.fn(),
}));
const target = vi.hoisted(() => ({ last: undefined as unknown }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../hooks/useShellTerminals", () => ({
	useShellTerminals: () => ({ data: shells.list, isSuccess: true }),
	useOpenShellTerminal: () => ({ mutateAsync: shells.opened }),
	useCloseShellTerminal: () => ({ mutate: shells.closed }),
}));
vi.mock("./TerminalPane", () => ({
	TerminalPane: (props: { terminalTarget: unknown }) => {
		target.last = props.terminalTarget;
		return <div data-testid="xterm" />;
	},
}));
vi.mock("./CenterPanelShell", () => ({ CenterPanelShell: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const shell = { handleId: "sh-1", title: "Terminal 1", createdAt: "2026-01-01T00:00:00Z", workingDir: "C:/work" };

function mount() {
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><PilotDragProvider>
		<PilotPanes
			describe={tab => ({ title: tab.kind === "terminal" ? shells.list.find(item => item.handleId === tab.handle)?.title ?? "Terminal" : tab.project, projectName: tab.project })}
			renderTasks={() => <p>Tasks body</p>}
			renderMemory={() => <p>Memory body</p>}
			wrap={(_tab, content) => content}
		/>
	</PilotDragProvider></TooltipProvider></QueryClientProvider>);
}

beforeEach(() => {
	shells.list = [shell];
	shells.opened.mockReset().mockResolvedValue(shell);
	shells.closed.mockReset();
	usePilotLayoutStore.setState({ layout: initialLayout("p1", "L") });
});
afterEach(cleanup);

it("opens a new shell as a tab in the focused pane and shows it with the shared terminal", async () => {
	mount();
	fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
	expect(await screen.findByTestId("xterm")).toBeTruthy();
	const layout = usePilotLayoutStore.getState().layout;
	expect(panes(layout.root)[0].tabs.map(tabKey)).toEqual(["tasks:p1", "terminal:sh-1"]);
	expect(target.last).toEqual({ kind: "shell", handleId: "sh-1", generation: shell.createdAt, title: "Terminal 1" });
	expect(screen.getByRole("tab", { name: /Terminal 1/ })).toBeTruthy();
});

it("adds no tab when the shell does not start", async () => {
	shells.opened.mockRejectedValue(new Error("no shell"));
	mount();
	fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
	await waitFor(() => expect(shells.opened).toHaveBeenCalled());
	await act(async () => { await Promise.resolve(); });
	expect(panes(usePilotLayoutStore.getState().layout.root)[0].tabs.map(tabKey)).toEqual(["tasks:p1"]);
});

it("destroys the shell when its tab closes, and keeps the shell when another tab closes", async () => {
	usePilotLayoutStore.getState().reveal({ kind: "terminal", project: "p1", handle: "sh-1" });
	mount();
	fireEvent.click(screen.getByRole("button", { name: "Close Terminal 1" }));
	expect(shells.closed).toHaveBeenCalledWith("sh-1");
	expect(findTab(usePilotLayoutStore.getState().layout, "terminal:sh-1")).toBeUndefined();
	fireEvent.click(screen.getByRole("button", { name: "Close p1" }));
	expect(shells.closed).toHaveBeenCalledTimes(1);
});

it("tells the user when the shell of a saved tab has ended", () => {
	shells.list = [];
	usePilotLayoutStore.getState().reveal({ kind: "terminal", project: "p1", handle: "gone" });
	mount();
	expect(screen.queryByTestId("xterm")).toBeNull();
	expect(screen.getByText("This terminal has ended.")).toBeTruthy();
});
