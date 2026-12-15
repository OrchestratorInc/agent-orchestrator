import { captureFileReference } from "../../../shared/chat-file-reference";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ChatAnnotationSummary, SentAnnotations } from "./ChatAnnotationSummary";

describe("ChatAnnotationSummary", () => {
	it("pages through the composer card's annotations one at a time, removing the one shown", async () => {
		const user = userEvent.setup();
		const first = { id: "one", text: "celebratory feel." };
		const second = { id: "two", text: "nice touches", comment: "hi" };
		function Harness() {
			const [items, setItems] = useState([first, second]);
			return <ChatAnnotationSummary appearance="card" annotations={items} onRemove={(gone) => setItems((list) => list.filter((item) => item.id !== gone.id))} onRemoveAll={() => setItems([])} />;
		}
		render(<Harness />);
		const trigger = screen.getByRole("button", { name: "2 annotations" });
		expect(trigger).toHaveTextContent("“celebratory feel.”");
		await user.click(trigger);
		expect(screen.getByText("Selected text")).toBeVisible();
		expect(screen.getByText("1 of 2")).toBeVisible();
		expect(screen.getByRole("button", { name: "Previous annotation" })).toBeDisabled();
		expect(screen.queryByText("hi")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Next annotation" }));
		expect(screen.getByText("2 of 2")).toBeVisible();
		expect(screen.getByRole("button", { name: "nice touches" })).toHaveTextContent("“nice touches”");
		expect(screen.getByText("hi")).toBeVisible();
		await user.keyboard("{ArrowLeft}");
		expect(screen.getByText("1 of 2")).toBeVisible();
		await user.click(screen.getByRole("button", { name: "Remove annotation 1" }));
		expect(screen.getByRole("button", { name: "nice touches" })).toBeVisible();
		expect(screen.queryByText(/of 2/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "1 annotation" })).toHaveAttribute("aria-expanded", "false"));
	});
	it("navigates from the preview body and keeps a standalone keyboard-accessible header", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		const annotation = { id: "one", text: "click the whole preview" };
		render(<ChatAnnotationSummary annotations={[annotation]} onSelect={onSelect} />);
		const trigger = screen.getByRole("button", { name: "1 annotation" });
		await user.click(trigger);
		const preview = screen.getByText(annotation.text, { selector: "pre" });
		expect(preview.closest("button,[role=button]")).toBeNull();
		await user.click(preview);
		expect(onSelect).toHaveBeenCalledExactlyOnceWith(annotation);
		await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
		for (const key of ["{Enter}", " "]) {
			await user.click(trigger);
			screen.getByRole("button", { name: annotation.text }).focus();
			await user.keyboard(key);
			await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
		}
		expect(onSelect).toHaveBeenCalledTimes(3);
	});
	it("does not navigate on preview text selection, dragging, expansion, or disabled body clicks", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		const annotations = [{ id: "one", text: "preview\n".repeat(8) }];
		const view = render(<ChatAnnotationSummary annotations={annotations} onSelect={onSelect} />);
		await user.click(screen.getByRole("button", { name: "1 annotation" }));
		const preview = screen.getByRole("dialog").querySelector("pre")!;
		const selection = vi.spyOn(window, "getSelection").mockReturnValue({
			isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ intersectsNode: () => true }),
		} as unknown as Selection);
		fireEvent.click(preview);
		expect(onSelect).not.toHaveBeenCalled();
		selection.mockRestore();
		fireEvent.pointerDown(preview, { clientX: 1, clientY: 1 });
		fireEvent.pointerMove(preview, { clientX: 30, clientY: 1 });
		fireEvent.pointerUp(preview);
		fireEvent.click(preview);
		expect(onSelect).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Show more" }));
		expect(onSelect).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog")).toBeVisible();
		view.rerender(<ChatAnnotationSummary annotations={annotations} onSelect={onSelect} disabled />);
		await user.click(preview);
		expect(onSelect).not.toHaveBeenCalled();
	});
	it("switches between main and side chat popovers with one click in either direction", async () => {
		const user = userEvent.setup();
		render(<>
			<ChatAnnotationSummary annotations={[{ id: "main", text: "main excerpt" }]} />
			<ChatAnnotationSummary annotations={[{ id: "side", text: "side excerpt" }, { id: "other", text: "other side excerpt" }]} />
		</>);
		const main = screen.getByRole("button", { name: "1 annotation" });
		const side = screen.getByRole("button", { name: "2 annotations" });
		await user.click(side);
		expect(screen.getByRole("button", { name: "side excerpt" })).toBeInTheDocument();
		await user.click(main);
		await waitFor(() => expect(main).toHaveAttribute("aria-expanded", "true"));
		expect(side).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByRole("button", { name: "main excerpt" })).toHaveFocus();
		await user.click(side);
		await waitFor(() => expect(side).toHaveAttribute("aria-expanded", "true"));
		expect(main).toHaveAttribute("aria-expanded", "false");
		expect(screen.getByRole("button", { name: "side excerpt" })).toHaveFocus();
	});
	it("preserves focus on an outside click and restores it after Escape on reopening", async () => {
		const user = userEvent.setup();
		render(<>
			<ChatAnnotationSummary annotations={[{ id: "one", text: "excerpt" }]} />
			<button type="button">Outside action</button>
		</>);
		const trigger = screen.getByRole("button", { name: "1 annotation" });
		const outside = screen.getByRole("button", { name: "Outside action" });
		await user.click(trigger);
		await user.click(outside);
		await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
		expect(outside).toHaveFocus();
		await user.click(trigger);
		await user.keyboard("{Escape}");
		await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
		expect(trigger).toHaveFocus();
	});
	it("opens once on pointer click and remains closed after row selection", async () => {
		const user = userEvent.setup();
		render(<ChatAnnotationSummary annotations={[{ text: "selected text" }]} />);
		const trigger = screen.getByRole("button", { name: "1 annotation" });
		expect(trigger.parentElement).toHaveClass("w-fit", "self-start");
		await user.click(trigger);
		expect(trigger).toHaveAttribute("aria-expanded", "true");
		await user.click(screen.getByRole("button", { name: "selected text" }));
		await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
		expect(trigger).toHaveFocus();
		await user.click(trigger);
		expect(trigger).toHaveAttribute("aria-expanded", "true");
		await user.keyboard("{Escape}");
		await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
	});
	it("shows the compact count and a clickable annotation list", () => {
		const onSelect = vi.fn();
		render(
			<ChatAnnotationSummary
				annotations={[{ id: "one", text: "first selected text" }, { id: "two", text: "second selected text" }]}
				onSelect={onSelect}
			/>,
		);

		const trigger = screen.getByRole("button", { name: "2 annotations" });
		expect(trigger).toHaveTextContent("2 annotations");
		fireEvent.click(trigger);
		const item = screen.getByRole("button", { name: "first selected text" });
		expect(item.closest("div.relative")).toHaveClass("rounded", "bg-interactive-hover");
		expect(item.closest("div")).not.toHaveClass("border");
		fireEvent.click(item);
		expect(onSelect).toHaveBeenCalledWith({ id: "one", text: "first selected text" });
	});

	it("removes without navigating, focuses the next then previous control, and hides when empty", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		function EditableSummary() {
			const [annotations, setAnnotations] = useState([
				{ id: "one", text: "first" }, { id: "two", text: "second" }, { id: "three", text: "third" },
			]);
			return <ChatAnnotationSummary annotations={annotations} onSelect={onSelect} onRemove={(removed) => setAnnotations((items) => items.filter((item) => item.id !== removed.id))} />;
		}
		render(<EditableSummary />);
		await user.click(screen.getByRole("button", { name: "3 annotations" }));
		await user.click(screen.getByRole("button", { name: "Remove annotation 2" }));
		expect(screen.queryByRole("button", { name: "second" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove annotation 2" })).toHaveFocus();
		expect(screen.getByRole("button", { name: "2 annotations" })).toHaveAttribute("aria-expanded", "true");
		await user.keyboard("{Enter}");
		expect(screen.queryByRole("button", { name: "third" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove annotation 1" })).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(screen.queryByRole("button", { name: "1 annotation" })).not.toBeInTheDocument();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("shows a compact multiline preview with expandable text and no tooltip", async () => {
		const user = userEvent.setup();
		const text = "A long annotation excerpt\nwith several lines\nand more context\nthat should remain available in full.\nline five\nline six\nline seven";
		render(<ChatAnnotationSummary annotations={[{ id: "one", text }]} />);
		await user.click(screen.getByRole("button", { name: "1 annotation" }));
		const item = screen.getByRole("button", { name: /A long annotation excerpt/ });
		expect(screen.getByText(/A long annotation excerpt/, { selector: "pre" })).toHaveClass("whitespace-pre-wrap", "line-clamp-6");
		await user.click(screen.getByRole("button", { name: "Show more" }));
		expect(screen.getByText(text, { selector: "pre", exact: true, normalizer: value => value })).toBeVisible();
		expect(item).not.toHaveAttribute("title");
		expect(screen.getByRole("dialog")).toHaveClass("border-(--color-border-overlay)");
		await user.hover(item);
		expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
		await user.unhover(item);
		await user.keyboard("{Escape}");
		await waitFor(() => expect(screen.getByRole("button", { name: "1 annotation" })).toHaveFocus());
		await user.keyboard("{Enter}");
		expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
	});

	it("keeps sent references read-only and disables an open summary's controls", async () => {
		const user = userEvent.setup();
		const annotations = [{ id: "one", text: "selected text" }];
		const onSelect = vi.fn();
		const onRemove = vi.fn();
		const { rerender } = render(<ChatAnnotationSummary annotations={annotations} onSelect={onSelect} />);
		await user.click(screen.getByRole("button", { name: "1 annotation" }));
		expect(screen.queryByRole("button", { name: /Remove annotation/ })).not.toBeInTheDocument();
		rerender(<ChatAnnotationSummary annotations={annotations} onSelect={onSelect} onRemove={onRemove} disabled />);
		const remove = screen.getByRole("button", { name: "Remove annotation 1" });
		expect(remove).toBeDisabled();
		expect(remove).toHaveClass("absolute", "right-1", "top-1");
		expect(remove.parentElement).toHaveClass("relative");
		expect(screen.getByRole("button", { name: "selected text" }).parentElement?.parentElement).toHaveClass("pr-7");
		expect(remove.querySelector("svg")).toHaveClass("size-icon-xs");
		expect(screen.getByRole("button", { name: "selected text" })).toBeDisabled();
		await user.click(remove);
		expect(onRemove).not.toHaveBeenCalled();
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("clears the selected annotations from the chip without opening the popover", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		const onRemoveAll = vi.fn();
		function EditableSummary() {
			const [annotations, setAnnotations] = useState([{ id: "one", text: "first" }, { id: "two", text: "second" }]);
			return <ChatAnnotationSummary annotations={annotations} onSelect={onSelect} onRemoveAll={() => { onRemoveAll(); setAnnotations([]); }} />;
		}
		render(<EditableSummary />);
		const trigger = screen.getByRole("button", { name: "2 annotations" });
		const clear = screen.getByRole("button", { name: "Remove all annotations" });
		expect(trigger.parentElement).toBe(clear.parentElement);
		expect(trigger.parentElement).toHaveClass("has-[>button:first-child:hover]:bg-interactive-active");
		expect(trigger).toHaveClass("w-full", "pr-7");
		expect(trigger).not.toHaveClass("hover:bg-interactive-active");
		await user.click(screen.getByRole("button", { name: "Remove all annotations" }));
		expect(onRemoveAll).toHaveBeenCalledOnce();
		expect(onSelect).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "2 annotations" })).not.toBeInTheDocument();
	});

	it("disables bulk removal and keeps read-only references without a bulk X", async () => {
		const onRemoveAll = vi.fn();
		const annotations = [{ id: "one", text: "first" }];
		const { rerender } = render(<ChatAnnotationSummary annotations={annotations} onRemoveAll={onRemoveAll} disabled />);
		const clear = screen.getByRole("button", { name: "Remove all annotations" });
		expect(clear).toHaveClass("absolute", "right-1", "top-1/2", "-translate-y-1/2");
		expect(clear.parentElement).toHaveClass("relative", "inline-flex");
		expect(clear.querySelector("svg")).toHaveClass("size-icon-xs");
		expect(clear).toBeDisabled();
		await userEvent.click(clear);
		expect(onRemoveAll).not.toHaveBeenCalled();
		rerender(<ChatAnnotationSummary annotations={annotations} />);
		expect(screen.queryByRole("button", { name: "Remove all annotations" })).not.toBeInTheDocument();
	});

	it("does not open on focus; Enter opens it", async () => {
		const user = userEvent.setup();
		render(<ChatAnnotationSummary annotations={[{ id: "one", text: "selected text" }]} />);
		await user.tab();
		const trigger = screen.getByRole("button", { name: "1 annotation" });
		expect(trigger).toHaveFocus();
		expect(trigger).toHaveAttribute("aria-expanded", "false");
		expect(screen.queryByRole("button", { name: "selected text" })).not.toBeInTheDocument();
		await user.keyboard("{Enter}");
		expect(screen.getByRole("button", { name: "selected text" })).toBeInTheDocument();
	});
});

it("renders captured file code as static selectable context alongside navigable chat excerpts", () => {
 const onSelect = vi.fn();
 const fileReference = captureFileReference({path:"src/retry.ts", side:"file", line:3, endLine:3, lines:[{kind:"context",oldNo:3,newNo:3,text:"await retry();"}]}, "session");
 render(<ChatAnnotationSummary annotations={[{id:"chat", text:"chat selection", order:2}, {id:fileReference.id, text:"file", fileReference, order:1}]} onSelect={onSelect} />);
 fireEvent.click(screen.getByRole("button", {name:"2 annotations"}));
 expect(screen.getByText("1. retry.ts")).toBeVisible();
 expect(screen.getByText("2. Selected text:")).toBeVisible();
 fireEvent.click(screen.getByText("await retry();"));
 expect(onSelect).not.toHaveBeenCalled();
 expect(screen.getByText("await retry();").closest("pre")).toHaveClass("select-text");
 expect(screen.queryByRole("button",{name:/retry.ts/})).not.toBeInTheDocument();
 fireEvent.click(screen.getByRole("button", {name:"chat selection"}));
 expect(onSelect).toHaveBeenCalledOnce();
});

it("keeps raw content and turn context hidden and shows only a diagram badge", async () => {
 const user = userEvent.setup();
 render(<ChatAnnotationSummary annotations={[{ id: "diagram", text: "", snapshot: { version: 1, captureMode: "block", rawText: "flowchart LR; A-->B", containsFlowchart: true, badgeOnly: true, sourceTurnId: "t", turn: { id: "t", messages: [{ role: "assistant", text: "hidden turn" }] } } }]} />);
 await user.click(screen.getByRole("button", { name: "1 annotation" }));
 const badge = screen.getByText("Flowchart attached", { selector: "span" });
 expect(badge).toBeVisible();
 expect(badge.closest("button")).toHaveTextContent("1. Selected text:");
 expect(screen.queryByText("flowchart LR; A-->B")).not.toBeInTheDocument();
 expect(screen.queryByText("hidden turn")).not.toBeInTheDocument();
 expect(screen.queryByText("View selected text")).not.toBeInTheDocument();
 expect(screen.getByRole("dialog").querySelector("pre")).toBeNull();
});

it("expands Unicode quotes without navigating and collapses them again", async () => {
 const user = userEvent.setup();
 const onSelect = vi.fn();
 const text = "🙂".repeat(601);
 render(<ChatAnnotationSummary annotations={[{ id: "unicode", text }]} onSelect={onSelect} />);
 await user.click(screen.getByRole("button", { name: "1 annotation" }));
 expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe("🙂".repeat(600) + "…");
 await user.click(screen.getByRole("button", { name: "Show more" }));
 expect(screen.getByRole("dialog").querySelector("pre")?.textContent).toBe(text);
 await user.click(screen.getByRole("button", { name: "Show less" }));
 expect(screen.getByRole("dialog").querySelector("pre")).toHaveClass("line-clamp-6");
 expect(onSelect).not.toHaveBeenCalled();
});

it("does not bubble preview clicks to the composer and steal selection focus", async () => {
 const user = userEvent.setup();
 const focusComposer = vi.fn();
 const reference = captureFileReference({ path: "src/a.ts", side: "file", line: 1, endLine: 1, lines: [{kind: "context", oldNo: 1, newNo: 1, text: "captured();"}] }, "session");
 render(<div onClick={focusComposer}><ChatAnnotationSummary annotations={[{id: reference.id, text: reference.path, fileReference: reference}]} /></div>);
 await user.click(screen.getByRole("button", { name: "1 annotation" }));
 focusComposer.mockClear();
 await user.click(screen.getByText("captured();"));
 expect(focusComposer).not.toHaveBeenCalled();
 expect(screen.getByRole("dialog")).toBeVisible();
});

it("shows a sent message's quotes and comments, numbered only when there are several", async () => {
	const user = userEvent.setup();
	const onSelect = vi.fn();
	const { rerender } = render(<SentAnnotations annotations={[{ id: "one", text: "first\n\nline", comment: "Why?" }]} onSelect={onSelect} />);
	expect(screen.getByRole("button", { name: "first line" })).toHaveTextContent("“first line”");
	expect(screen.getByText("Why?")).toBeVisible();
	expect(screen.queryByText("1")).toBeNull();
	const quote = screen.getByRole("button", { name: "first line" });
	const range = document.createRange(); range.selectNodeContents(quote);
	window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
	fireEvent.click(quote, { detail: 1 });
	expect(onSelect).not.toHaveBeenCalled();
	window.getSelection()!.removeAllRanges();
	await user.click(quote);
	expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "one" }));
	const many = ["d", "c", "b", "a"].map((text, index) => ({ id: text, text, order: 4 - index }));
	rerender(<SentAnnotations annotations={many} onSelect={onSelect} />);
	expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["“a”", "“b”", "“c”", "Show 1 more"]);
	expect(screen.getByText("3")).toBeVisible();
	await user.click(screen.getByRole("button", { name: "Show 1 more" }));
	expect(screen.getByRole("button", { name: "Annotation 4: d" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
});
