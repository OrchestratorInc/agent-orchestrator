import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { BrowserScriptsSection } from "./BrowserScriptsSection";

const state = vi.hoisted(() => ({ browserScripts: undefined as boolean | undefined, update: vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { browserScripts: state.browserScripts } }),
	useUpdateBrowserScripts: () => ({ update: state.update, saving: false, error: undefined }),
}));

beforeEach(() => state.update.mockReset());

it("switches browser scripts off, and shows nothing where the switch would do nothing", () => {
	state.browserScripts = true;
	const { rerender, container } = render(<BrowserScriptsSection />);
	const toggle = screen.getByRole("switch", { name: "Browser scripts" });
	expect(toggle).toBeChecked();
	fireEvent.click(toggle);
	expect(state.update).toHaveBeenCalledWith(false);

	state.browserScripts = undefined;
	rerender(<BrowserScriptsSection />);
	expect(container).toBeEmptyDOMElement();
});
