import { fireEvent, render as renderUi, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { APP_SHORTCUTS, isSplitPaneShortcut } from "../../shared/shortcuts";
import { shortcutLabelKeys } from "../i18n/key-maps";
import { enMessages } from "../i18n/messages";
import type { ReactNode } from "react";
import { TooltipProvider } from "./ui/tooltip";
import { useKeybindingsStore } from "../stores/keybindings-store";

function render(ui: ReactNode) {
	return renderUi(<TooltipProvider>{ui}</TooltipProvider>);
}

const ctx = vi.hoisted(() => ({ commandPaletteEnabled: true }));

vi.mock("../hooks/useCommandPaletteEnabled", () => ({
	useCommandPaletteEnabled: () => ctx.commandPaletteEnabled,
}));

function row(label: string): HTMLElement {
	return screen.getByText(label).closest("[cmdk-item]") as HTMLElement;
}

function search(value: string) {
	fireEvent.change(screen.getByRole("combobox"), { target: { value } });
}

describe("KeyboardShortcutsDialog", () => {
	beforeEach(() => {
		ctx.commandPaletteEnabled = true;
		useKeybindingsStore.setState({ overrides: {}, loaded: true });
	});

	it("shows every shortcut grouped by purpose, with Windows/Linux keys", () => {
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac={false} />);

		expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeInTheDocument();
		for (const heading of ["General", "Navigation", "Session", "Panels", "Chat, terminal and browser"]) {
			expect(screen.getByRole("group", { name: heading })).toBeInTheDocument();
		}
		expect(within(row("Previous session")).getByText("Ctrl+PageUp")).toBeInTheDocument();
		expect(within(row("Previous session")).getByText("Ctrl + PageUp")).toBeInTheDocument();
		expect(within(row("Next session")).getByText("Ctrl + PageDown")).toBeInTheDocument();
		expect(within(row("Go back")).getByText("Alt + Left")).toBeInTheDocument();
	});

	it("lists every customizable and fixed command exactly once", () => {
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac />);

		for (const { id } of APP_SHORTCUTS) {
			// Dictation and split panes are listed only in Developer mode, which is off here.
			if (id === "keyboard-shortcuts" || id === "dictate" || isSplitPaneShortcut(id)) continue;
			const label = enMessages[shortcutLabelKeys[id] as keyof typeof enMessages] as string;
			expect(screen.getAllByText(label), `${id} (${label})`).toHaveLength(1);
		}
		expect(screen.getByText("Jump to session 1–9")).toBeInTheDocument();
		expect(screen.queryByText("Dictate")).toBeNull();
	});

	it("draws keys as Cmd+K does, lists alternatives inline, and spells them out for screen readers", () => {
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac />);

		const inspector = row("Toggle inspector");
		expect(within(inspector).getByText("⇧⌘B")).toBeInTheDocument();
		expect(within(inspector).getByText("Shift + Command + B")).toBeInTheDocument();
		expect(within(inspector).getByText("Option + Command + B")).toBeInTheDocument();
		expect(within(row("Jump to session 1–9")).getByText("Command + 1 through 9")).toBeInTheDocument();
		expect(within(row("Jump to session 1–9")).getByText("⌘1–9")).toBeInTheDocument();
	});

	it("lists the fixed chat, terminal and browser keys for the platform", () => {
		const { unmount } = render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac />);
		// The row also spells "Enter" for screen readers; this is the drawn key.
		expect(within(row("Send message")).getByText("Enter", { selector: '[data-slot="command-shortcut"]' })).toBeInTheDocument();
		expect(within(row("Stop the agent")).getByText("Esc")).toBeInTheDocument();
		expect(within(row("Steer running agent")).getByText("⌘Enter")).toBeInTheDocument();
		unmount();

		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac={false} />);
		expect(within(row("Steer running agent")).getByText("Ctrl+Enter")).toBeInTheDocument();
	});

	it("searches by name, group and keys", () => {
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac />);

		search("inspector");
		expect(screen.getByText("Toggle inspector")).toBeInTheDocument();
		expect(screen.queryByText("Go back")).toBeNull();

		// "cmd shift b" and "⇧⌘B" spell the same keys.
		search("cmd shift b");
		expect(screen.getByText("Toggle inspector")).toBeInTheDocument();
		// "b" is the key, not the letter inside "tab".
		expect(screen.queryByText("Previous tab")).toBeNull();
		expect(screen.queryByText("Reopen closed tab")).toBeNull();
		search("⇧⌘B");
		expect(screen.getByText("Toggle inspector")).toBeInTheDocument();
		expect(screen.queryByText("Go back")).toBeNull();

		search("Cmd+Shift+B");
		expect(screen.getByText("Toggle inspector")).toBeInTheDocument();
		expect(screen.queryByText("Go back")).toBeNull();

		// A "+" on its own is the plus key, not a separator to drop.
		for (const query of ["+", "⌘+", "plus"]) {
			search(query);
			expect(screen.getByText("Terminal text size"), query).toBeInTheDocument();
			expect(screen.queryByText("Go back"), query).toBeNull();
		}

		search("panels");
		expect(screen.getByText("Toggle terminal")).toBeInTheDocument();
		expect(screen.queryByText("Go back")).toBeNull();

		search("nothing matches this");
		expect(screen.getByText("No matching commands.")).toBeInTheDocument();
	});

	it("hides the palette shortcuts when the feature is disabled", () => {
		ctx.commandPaletteEnabled = false;
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac={false} />);

		expect(screen.queryByText("Open command palette")).not.toBeInTheDocument();
		expect(screen.queryByText("Quick open file")).not.toBeInTheDocument();
		expect(screen.getByText("Go back")).toBeInTheDocument();
	});

	it("offers a direct path to customize shortcuts", () => {
		const onCustomize = vi.fn();
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} onCustomize={onCustomize} isMac={false} />);

		fireEvent.click(screen.getByRole("button", { name: "Customize" }));

		expect(onCustomize).toHaveBeenCalledTimes(1);
	});

	it("closes from the close button", () => {
		const onOpenChange = vi.fn();
		render(<KeyboardShortcutsDialog open onOpenChange={onOpenChange} isMac />);

		fireEvent.click(screen.getByRole("button", { name: "Close" }));

		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
