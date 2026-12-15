import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockIsMac = vi.hoisted(() => vi.fn(() => false));
const mockIsLinux = vi.hoisted(() => vi.fn(() => false));
const mockIsFullScreen = vi.hoisted(() => vi.fn(() => false));
const mockIsMobile = vi.hoisted(() => vi.fn(() => false));
const uiState = vi.hoisted(() => ({ isSidebarOpen: true, developerMode: false }));
vi.mock("../lib/platform", () => ({
	isMacPlatform: mockIsMac,
	isLinuxPlatform: mockIsLinux,
}));

vi.mock("../hooks/use-mobile", () => ({ useIsMobile: mockIsMobile }));
vi.mock("../hooks/useWindowFullScreen", () => ({ useWindowFullScreen: mockIsFullScreen }));
vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button type="button">Notifications</button> }));
vi.mock("../stores/ui-store", () => ({
	sidebarOccupiesLayout: (state: { isSidebarOpen: boolean }) => state.isSidebarOpen,
	useUiStore: (sel: (s: { isSidebarOpen: boolean; developerMode: boolean }) => unknown) => sel(uiState),
}));

const { CenterPanelShell } = await import("./CenterPanelShell");

describe("CenterPanelShell platform classes", () => {
	beforeEach(() => {
		mockIsMac.mockReturnValue(false);
		mockIsLinux.mockReturnValue(false);
		mockIsFullScreen.mockReturnValue(false);
		mockIsMobile.mockReturnValue(false);
		uiState.isSidebarOpen = true;
		uiState.developerMode = false;
	});

	it("applies center-panel-shell--mac on macOS", () => {
		mockIsMac.mockReturnValue(true);
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--mac")).toBe(true);
	});

	it("does not apply center-panel-shell--mac on Linux", () => {
		mockIsLinux.mockReturnValue(true);
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--mac")).toBe(false);
	});

	it("does not apply center-panel-shell--mac on Windows", () => {
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--mac")).toBe(false);
	});

	it("keeps notifications off utility panels", () => {
		mockIsMobile.mockReturnValue(true);
		render(<CenterPanelShell>x</CenterPanelShell>);
		expect(screen.queryByRole("button", { name: "Notifications" })).not.toBeInTheDocument();
	});

	it("includes notifications in a workspace panel while the window hides the sidebar", () => {
		mockIsMobile.mockReturnValue(true);
		render(<CenterPanelShell notifications>x</CenterPanelShell>);
		expect(screen.getByRole("button", { name: "Notifications" })).toBeVisible();
	});

	it("floats the top bar band above the panel on macOS", () => {
		mockIsMac.mockReturnValue(true);
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--floating-topbar")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--bare")).toBe(false);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--tab-pills")).toBe(true);
	});

	it("keeps the floating top bar and pill tabs in native fullscreen", () => {
		mockIsMac.mockReturnValue(true);
		mockIsFullScreen.mockReturnValue(true);
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--floating-topbar")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--fullscreen")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--tab-pills")).toBe(true);
	});

	it("keeps the bare panel behavior in native fullscreen", () => {
		mockIsMac.mockReturnValue(true);
		mockIsFullScreen.mockReturnValue(true);
		const { container } = render(<CenterPanelShell topbar={false}>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--floating-topbar")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--bare")).toBe(true);
	});

	it("keeps the floating frame on a bare panel, so the sidebar toggle only slides its top", () => {
		mockIsMac.mockReturnValue(true);
		const { container } = render(<CenterPanelShell topbar={false}>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--floating-topbar")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--bare")).toBe(true);
		// A session arriving in this panel never draws its tabs as the flat strip.
		expect(container.firstElementChild!.classList.contains("center-panel-shell--tab-pills")).toBe(true);
	});

	it("keeps the band for a page without a top bar while the sidebar is closed", () => {
		mockIsMac.mockReturnValue(true);
		uiState.isSidebarOpen = false;
		const { container } = render(<CenterPanelShell topbar={false}>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--floating-topbar")).toBe(true);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--bare")).toBe(false);
	});

	it("pads the framed titlebar past the Linux nav cluster when the sidebar is collapsed", () => {
		mockIsLinux.mockReturnValue(true);
		uiState.isSidebarOpen = false;
		const { container } = render(<CenterPanelShell>x</CenterPanelShell>);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--titlebar-clearance-linux")).toBe(
			true,
		);
		expect(container.firstElementChild!.classList.contains("center-panel-shell--titlebar-clearance")).toBe(false);
	});
});
