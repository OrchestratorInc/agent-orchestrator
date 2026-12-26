import { fireEvent, render as renderUi, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { APP_SHORTCUTS, isSplitPaneShortcut } from "../../shared/shortcuts";
import { shortcutLabelKeys } from "../i18n/key-maps";
import { enMessages } from "../i18n/messages";
import type { ReactNode } from "react";
import { TooltipProvider } from "./ui/tooltip";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { useUiStore } from "../stores/ui-store";

function render(ui: ReactNode) {
	return renderUi(<TooltipProvider>{ui}</TooltipProvider>);
}

function row(label: string): HTMLElement {
	return screen.getByText(label).closest("[cmdk-item]") as HTMLElement;
}

function search(value: string) {
	fireEvent.change(screen.getByRole("combobox"), { target: { value } });
}

describe("KeyboardShortcutsDialog", () => {
	beforeEach(() => {
		useKeybindingsStore.setState({ overrides: {}, loaded: true });
		useUiStore.setState({ chatSendKeyMode: "enter", chatFollowUpMode: "queue", dictation: true });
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
			// Split panes are listed only when they are enabled.
			if (id === "keyboard-shortcuts" || isSplitPaneShortcut(id)) continue;
			const label = enMessages[shortcutLabelKeys[id] as keyof typeof enMessages] as string;
			expect(screen.getAllByText(label), `${id} (${label})`).toHaveLength(1);
		}
		expect(screen.getByText("Jump to session 1–9")).toBeInTheDocument();
		expect(screen.getByText("Dictate")).toBeInTheDocument();
	});

	it("finds the numbered orchestrator shortcut in V2", () => {
		render(<KeyboardShortcutsDialog open orchestratorV2 onOpenChange={vi.fn()} isMac />);
		expect(screen.queryByText("Jump to session 1–9")).toBeNull();
		search("orchestrator");
		expect(within(row("Jump to orchestrator 1–9")).getByText("⌘1–9")).toBeInTheDocument();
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

	it("reflects steer-by-default shortcuts when chatFollowUpMode is steer", () => {
		useUiStore.setState({ chatFollowUpMode: "steer" });
		render(<KeyboardShortcutsDialog open onOpenChange={vi.fn()} isMac />);
		expect(within(row("Steer running agent")).getByText("Enter", { selector: '[data-slot="command-shortcut"]' })).toBeInTheDocument();
		expect(within(row("Queue message while running")).getByText("⌘Enter")).toBeInTheDocument();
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
		for (const query of ["+", "⌘+", "plus", "-", "−", "Cmd+-", "⌘−", "minus"]) {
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
