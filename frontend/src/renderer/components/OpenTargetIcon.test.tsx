import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { OpenTargetIcon } from "./OpenTargetIcon";

const iconDataUrl = "data:image/png;base64,dGVzdA==";

describe("OpenTargetIcon", () => {
	it("shows Finder's native app icon when provided", () => {
		const { container } = render(
			<OpenTargetIcon target={{ id: "file-manager", name: "Finder", kind: "file_manager", iconDataUrl }} />,
		);
		expect(container.querySelector("image")).toHaveAttribute("href", iconDataUrl);
	});

	it("keeps AO symbols for Ghostty, Terminal, Cursor, and VS Code over native app tiles", () => {
		const ghostty = render(<OpenTargetIcon target={{ id: "ghostty", name: "Ghostty", kind: "terminal", iconDataUrl }} />);
		expect(ghostty.container.querySelector("image")).not.toBeInTheDocument();
		expect(ghostty.container.querySelector("svg path")).toBeInTheDocument();

		const terminal = render(<OpenTargetIcon target={{ id: "terminal", name: "Terminal", kind: "terminal", iconDataUrl }} />);
		expect(terminal.container.querySelector("svg.icon-square-terminal")).toBeInTheDocument();
		expect(terminal.container.querySelector("image")).not.toBeInTheDocument();

		const vscode = render(<OpenTargetIcon target={{ id: "vscode", name: "VS Code", kind: "editor", iconDataUrl }} />);
		const cursor = render(<OpenTargetIcon target={{ id: "cursor", name: "Cursor", kind: "editor", iconDataUrl }} />);
		expect(vscode.container.querySelector("image")).not.toBeInTheDocument();
		expect(cursor.container.querySelector("image")).not.toBeInTheDocument();
		expect(vscode.container.querySelector("svg path")?.getAttribute("d")).not.toEqual(
			cursor.container.querySelector("svg path")?.getAttribute("d"),
		);
		expect(vscode.container.querySelector("svg")?.style.color).toBe("rgb(31, 156, 240)");
		expect(cursor.container.querySelector("svg")?.style.color).toBe("");
	});

	it.each(["wezterm", "kitty"] as const)("falls back to a visible SVG when a native %s icon fails to load", (id) => {
		const { container } = render(
			<OpenTargetIcon target={{ id, name: id, kind: "terminal", iconDataUrl }} />,
		);
		const image = container.querySelector("image");
		expect(image).toHaveAttribute("href", iconDataUrl);
		fireEvent.error(image!);
		expect(container.querySelector("image")).not.toBeInTheDocument();
		expect(container.querySelector("svg path")).toBeInTheDocument();
	});
});
