import userEvent from "@testing-library/user-event";
import { render, screen } from "@testing-library/react";
import { MarkdownEditor } from "./MarkdownEditor";

describe("MarkdownEditor", () => {
	it("renders the source and reports edits without recreating the editor", () => {
		const onChange = vi.fn();
		const { rerender } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Hello" />);
		const editor = screen.getByRole("textbox", { name: "Edit README.md" });
		expect(editor.querySelector(".cm-content")).toHaveTextContent("# Hello");
		expect(screen.getByRole("toolbar", { name: "Markdown formatting" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Bold" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Bulleted list" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Insert link" })).toBeInTheDocument();

		rerender(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Hello" />);
		expect(editor.querySelector(".cm-content")).toHaveTextContent("# Hello");
		expect(onChange).not.toHaveBeenCalled();
	});

	it("keeps local edits when the source value refreshes", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { rerender } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Hello" />);
		const content = screen.getByRole("textbox", { name: "Edit README.md" }).querySelector(".cm-content");
		expect(content).not.toBeNull();

		await user.click(content!);
		await user.type(content!, "!");
		expect(content).toHaveTextContent("!# Hello");

		rerender(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Refreshed from disk" />);
		expect(content).toHaveTextContent("!# Hello");
		expect(content).not.toHaveTextContent("Refreshed from disk");
	});

	it("preserves CRLF line endings when emitting edits", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { container } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value={"# Hello\r\n\r\nWorld"} />);
		const content = container.querySelector(".cm-content");
		expect(content).not.toBeNull();

		await user.click(content!);
		await user.type(content!, "!");

		expect(onChange).toHaveBeenLastCalledWith("!# Hello\r\n\r\nWorld");
	});

	it("keeps a leading UTF-8 BOM outside the document across first-character insert, undo, and clearing", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { container } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value={"\uFEFF# Title"} />);
		const content = container.querySelector(".cm-content")!;
		expect(content.textContent).toBe("# Title");

		await user.click(content);
		await user.keyboard("Z");
		expect(content.textContent).toBe("Z# Title");
		expect(onChange).toHaveBeenLastCalledWith("\uFEFFZ# Title");

		await user.keyboard("{Control>}z{/Control}");
		expect(onChange).toHaveBeenLastCalledWith("\uFEFF# Title");

		await user.keyboard("{Control>}a{/Control}{Backspace}");
		expect(onChange).toHaveBeenLastCalledWith("");
	});

	it("updates the tracked BOM on external reload without putting it into the document", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { container, rerender } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Hello" />);
		const content = container.querySelector(".cm-content")!;

		rerender(<MarkdownEditor filePath="README.md" onChange={onChange} value={"\uFEFF# Reloaded"} />);
		expect(content.textContent).toBe("# Reloaded");
		expect(onChange).not.toHaveBeenCalled();

		await user.click(content);
		await user.keyboard("!");
		expect(onChange).toHaveBeenLastCalledWith("\uFEFF!# Reloaded");
	});

	it("drops a removed BOM when an external reload strips it", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { container, rerender } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value={"\uFEFF# Hello"} />);
		const content = container.querySelector(".cm-content")!;

		rerender(<MarkdownEditor filePath="README.md" onChange={onChange} value="# Hello" />);
		expect(content.textContent).toBe("# Hello");
		expect(onChange).not.toHaveBeenCalled();

		await user.click(content);
		await user.keyboard("!");
		expect(onChange).toHaveBeenLastCalledWith("!# Hello");
	});

	it("excludes external reloads that change the BOM from undo history", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const { container, rerender } = render(<MarkdownEditor filePath="README.md" onChange={onChange} value={"\uFEFF# A"} />);
		const content = container.querySelector(".cm-content")!;

		rerender(<MarkdownEditor filePath="README.md" onChange={onChange} value="# B" />);
		expect(content.textContent).toBe("# B");

		await user.click(content);
		await user.keyboard("{Control>}z{/Control}");
		expect(content.textContent).toBe("# B");
		expect(onChange).not.toHaveBeenCalled();
	});
});
