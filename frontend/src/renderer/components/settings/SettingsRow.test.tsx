import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsPageTitleContext, SettingsSection } from "./SettingsSection";

describe("SettingsRow", () => {
	it("renders a node description under the label and passes row attributes through", () => {
		render(
			<SettingsSection title="Version" grouped>
				<SettingsRow
					data-agent="codex"
					id="row"
					label={<span id="row-label">v1.2.3</span>}
					leading={<span data-testid="avatar" />}
					description={<span role="status">Checked 2 minutes ago</span>}
				>
					<button type="button">Check for updates</button>
				</SettingsRow>
			</SettingsSection>,
		);
		const row = document.getElementById("row");
		expect(row).toHaveAttribute("data-agent", "codex");
		expect(row).toHaveClass("settings-row-bar");
		expect(row?.parentElement).toHaveClass("settings-grouped-rows");
		expect(screen.getByRole("status")).toHaveTextContent("Checked 2 minutes ago");
		expect(screen.getByTestId("avatar")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Check for updates" })).toBeInTheDocument();
	});

	it("gives the free space to the text and keeps the control at its own width", () => {
		render(
			<SettingsRow id="row" label="Label" description="A long description that wraps rather than running under the control">
				<button type="button">Action</button>
			</SettingsRow>,
		);
		const control = screen.getByRole("button", { name: "Action" }).parentElement;
		const text = control?.previousElementSibling;
		// The text column flexes; the control slot never shrinks, so it cannot spill over the text.
		expect(text).toHaveClass("min-w-0", "flex-1");
		expect(control).toHaveClass("shrink-0");
		expect(control).not.toHaveClass("flex-1");
	});

	it("lets a click on the label, description or empty row work the row's one control", () => {
		const onToggle = vi.fn();
		render(
			<SettingsSection title="Rows" grouped>
				<SettingsRow label="Sounds" description="Play a sound when a task finishes">
					<Switch aria-label="Sounds" onCheckedChange={onToggle} />
				</SettingsRow>
				<SettingsRow label="Theme">
					<SettingsOptionMenu aria-label="Theme" value="dark" options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} onChange={() => {}} />
				</SettingsRow>
				<SettingsRow label="Name">
					<input aria-label="Name" />
				</SettingsRow>
			</SettingsSection>,
		);
		fireEvent.click(screen.getByText("Sounds"));
		fireEvent.click(screen.getByText("Play a sound when a task finishes"));
		expect(onToggle.mock.calls).toEqual([[true], [false]]);
		fireEvent.click(screen.getByText("Name"));
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
		fireEvent.click(screen.getByText("Theme"));
		expect(screen.getByRole("menuitem", { name: "Light" })).toBeInTheDocument();
	});

	it("leaves rows inert when the control is destructive, opted out, one of several, or the click hit a link", () => {
		const pressed = vi.fn();
		render(
			<SettingsSection title="Rows" grouped>
				<SettingsRow label="Delete account"><Button variant="destructive-ghost" onClick={pressed}>Delete</Button></SettingsRow>
				<SettingsRow label="Signed in" activatesControl={false}><Button variant="secondary" onClick={pressed}>Sign out</Button></SettingsRow>
				<SettingsRow label="Two actions"><Button onClick={pressed}>Edit</Button><Button onClick={pressed}>Copy</Button></SettingsRow>
				<SettingsRow label="Updates" description={<a href="#notes">Release notes</a>}><Button onClick={pressed}>Check</Button></SettingsRow>
			</SettingsSection>,
		);
		for (const text of ["Delete account", "Signed in", "Two actions", "Release notes"]) fireEvent.click(screen.getByText(text));
		expect(pressed).not.toHaveBeenCalled();
		fireEvent.click(screen.getByText("Updates"));
		expect(pressed).toHaveBeenCalledTimes(1);
	});

	it("truncates a label that has no description", () => {
		render(<SettingsRow label="A very long paired device name from someone's phone" />);
		const label = screen.getByText("A very long paired device name from someone's phone");
		expect(label).toHaveClass("min-w-0", "truncate");
		expect(label).not.toHaveClass("whitespace-nowrap");
		expect(label.parentElement).toHaveClass("min-w-0", "flex-1");
	});
});

describe("SettingsSection", () => {
	it("renders the toolbar between the heading and the card", () => {
		render(
			<SettingsSection title="Downloads" grouped toolbar={<div data-testid="toolbar" />}>
				<SettingsRow label="Row" />
			</SettingsSection>,
		);
		const heading = screen.getByRole("heading", { name: "Downloads" });
		const toolbar = screen.getByTestId("toolbar");
		const card = toolbar.nextElementSibling;
		expect(heading.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(card).toHaveClass("settings-grouped-rows");
		expect(card).not.toContainElement(toolbar);
	});

	it("keeps a title-less toolbar inside the page body's top padding", () => {
		render(
			<SettingsPageTitleContext.Provider value="Harness">
				<SettingsSection title="Harness" sectionId="harness" toolbar={<div data-testid="toolbar" />}>
					<SettingsRow label="Row" />
				</SettingsSection>
			</SettingsPageTitleContext.Provider>,
		);
		expect(screen.queryByRole("heading", { name: "Harness" })).not.toBeInTheDocument();
		// The page title is in the top bar, so nothing in the body to tuck under:
		// a negative top margin would pull the search onto the panel's top edge.
		expect(screen.getByTestId("toolbar").parentElement?.className).not.toMatch(/(^|\s)-mt-/);
	});

	it("hides only a heading equal to the page title", () => {
		render(
			<SettingsPageTitleContext.Provider value="Coder">
				<SettingsSection title=" coder " grouped><SettingsRow label="Row" /></SettingsSection>
				<SettingsSection title="Templates on your Coder" grouped><SettingsRow label="Row" /></SettingsSection>
			</SettingsPageTitleContext.Provider>,
		);
		expect(screen.queryByRole("heading", { name: "coder" })).not.toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Templates on your Coder" })).toBeInTheDocument();
	});

	it("renders a heading action on the heading line, outside the card", () => {
		render(
			<SettingsSection title="Machine" testId="machine" grouped action={<button type="button">Copy report</button>}>
				<SettingsRow label="Row" />
			</SettingsSection>,
		);
		const heading = screen.getByRole("heading", { name: "Machine" });
		const action = screen.getByRole("button", { name: "Copy report" });
		expect(heading.parentElement).toContainElement(action);
		expect(screen.getByTestId("machine").querySelector(".settings-grouped-rows")).not.toContainElement(action);
	});

	it("renders a title action right after the heading text, outside the card", () => {
		render(
			<SettingsSection title="Machine" testId="machine" grouped titleAction={<button aria-label="Copy report" type="button" />}>
				<SettingsRow label="Row" />
			</SettingsSection>,
		);
		const action = screen.getByRole("button", { name: "Copy report" });
		expect(screen.getByRole("heading", { name: "Machine" }).nextElementSibling).toBe(action);
		expect(screen.getByTestId("machine").querySelector(".settings-grouped-rows")).not.toContainElement(action);
	});
});
