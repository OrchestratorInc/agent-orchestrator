import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../components/ui/hover-card";
import { inTriangle, resetSessionPreviewWarmth, safeTriangle, useSessionPreviewHover } from "./useSessionPreviewHover";

// Rows sit at x 0..180; the open card sits to their right at x 200..400.
const CARD = { left: 200, right: 400, top: 0, bottom: 200 };

function Row({ id }: { id: string }) {
	const preview = useSessionPreviewHover(false);
	return (
		<>
			<div data-testid={`row-${id}`} ref={preview.rowRef} {...preview.triggerProps} />
			{preview.open ? <div data-testid={`card-${id}`} {...preview.contentProps} /> : null}
		</>
	);
}

function rect({ left, right, top, bottom }: typeof CARD) {
	return { left, right, top, bottom, x: left, y: top, width: right - left, height: bottom - top, toJSON() {} } as DOMRect;
}

const move = (x: number, y: number) => fireEvent.pointerMove(window, { clientX: x, clientY: y });
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const pointAt = (element: Element) => {
	document.elementFromPoint = () => element;
};

function openFirstRow() {
	render(
		<>
			<Row id="a" />
			<Row id="b" />
		</>,
	);
	fireEvent.pointerEnter(screen.getByTestId("row-a"), { clientX: 100, clientY: 40 });
	wait(200);
	expect(screen.getByTestId("card-a")).toBeInTheDocument();
}

describe("safeTriangle", () => {
	it("aims at the card edge facing the exit point, wherever the card sits", () => {
		// Card to the right of the row: its left edge.
		const right = safeTriangle({ x: 180, y: 40 }, CARD);
		expect(right?.slice(1)).toEqual([
			{ x: 200, y: 0 },
			{ x: 200, y: 200 },
		]);
		// Flipped to the left: its right edge.
		const left = safeTriangle({ x: 450, y: 40 }, CARD);
		expect(left?.slice(1)).toEqual([
			{ x: 400, y: 0 },
			{ x: 400, y: 200 },
		]);
		// Above or below: its bottom or top edge.
		expect(safeTriangle({ x: 300, y: 260 }, CARD)?.slice(1)).toEqual([
			{ x: 200, y: 200 },
			{ x: 400, y: 200 },
		]);
		expect(safeTriangle({ x: 300, y: -40 }, CARD)?.slice(1)).toEqual([
			{ x: 200, y: 0 },
			{ x: 400, y: 0 },
		]);
		expect(safeTriangle({ x: 300, y: 100 }, CARD)).toBeUndefined();
	});

	it("contains a diagonal path to the card and nothing behind the exit point", () => {
		const triangle = safeTriangle({ x: 180, y: 40 }, CARD);
		if (!triangle) throw new Error("expected a triangle");
		expect(inTriangle({ x: 181, y: 41 }, triangle)).toBe(true);
		expect(inTriangle({ x: 190, y: 90 }, triangle)).toBe(true);
		expect(inTriangle({ x: 150, y: 60 }, triangle)).toBe(false);
		expect(inTriangle({ x: 185, y: 150 }, triangle)).toBe(false);
	});
});

describe("useSessionPreviewHover safe triangle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetSessionPreviewWarmth();
		const original = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this.dataset.testid?.startsWith("card-") ? rect(CARD) : original.call(this);
		});
	});

	afterEach(() => {
		Reflect.deleteProperty(document, "elementFromPoint");
		resetSessionPreviewWarmth();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("opens the card after a brief hover intent delay and skips quick pass-throughs", () => {
		render(<Row id="a" />);
		fireEvent.pointerEnter(screen.getByTestId("row-a"), { clientX: 100, clientY: 40 });
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
		wait(150);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
	});

	it("keeps the card open across other rows while the pointer heads for it", () => {
		openFirstRow();
		fireEvent.pointerLeave(screen.getByTestId("row-a"), { clientX: 180, clientY: 40 });
		// Crossing row b on the way: its preview stays shut.
		fireEvent.pointerEnter(screen.getByTestId("row-b"), { clientX: 185, clientY: 50 });
		move(185, 50);
		wait(250);
		move(192, 70);
		wait(250);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
		expect(screen.queryByTestId("card-b")).not.toBeInTheDocument();

		// On the card it stays open until the pointer leaves the card.
		fireEvent.pointerEnter(screen.getByTestId("card-a"));
		move(210, 70);
		wait(1000);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
		fireEvent.pointerLeave(screen.getByTestId("card-a"));
		wait(100);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
	});

	it("hands over to the row under the pointer when it stalls in the triangle", () => {
		openFirstRow();
		fireEvent.pointerLeave(screen.getByTestId("row-a"), { clientX: 180, clientY: 40 });
		fireEvent.pointerEnter(screen.getByTestId("row-b"), { clientX: 185, clientY: 50 });
		move(185, 50);
		wait(200);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
		wait(150);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
		expect(screen.getByTestId("card-b")).toBeInTheDocument();
	});

	it("switches rows smoothly when the pointer leaves the triangle", () => {
		openFirstRow();
		fireEvent.pointerLeave(screen.getByTestId("row-a"), { clientX: 120, clientY: 40 });
		fireEvent.pointerEnter(screen.getByTestId("row-b"), { clientX: 100, clientY: 60 });
		move(100, 60);
		wait(60);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
		expect(screen.getByTestId("card-b")).toBeInTheDocument();
	});

	it("closes with the normal delay when the pointer leaves away from the card", () => {
		openFirstRow();
		fireEvent.pointerLeave(screen.getByTestId("row-a"), { clientX: -1, clientY: 40 });
		move(-10, 40);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
		wait(100);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
	});

	it("hands the card to the row a still pointer rests on while the list scrolls", () => {
		// The rows as the sidebar renders them, inside the shared HoverCard.
		function CardRow({ id }: { id: string }) {
			const preview = useSessionPreviewHover(false);
			return (
				<HoverCard closeDelay={0} dismissOnScroll={false} onOpenChange={(open) => !open && preview.hide()} open={preview.open} openDelay={0}>
					<HoverCardTrigger asChild>
						<div data-testid={`row-${id}`} ref={preview.rowRef} {...preview.triggerProps} />
					</HoverCardTrigger>
					<HoverCardContent data-testid={`card-${id}`} {...preview.contentProps} />
				</HoverCard>
			);
		}
		render(
			<div data-testid="list" style={{ overflow: "auto", height: 100 }}>
				<CardRow id="a" />
				<CardRow id="b" />
			</div>,
		);
		fireEvent.pointerEnter(screen.getByTestId("row-a"), { clientX: 100, clientY: 40 });
		move(100, 40);
		wait(200);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();

		// The list scrolls row b under the pointer, over several scroll events of one gesture.
		const rowB = screen.getByTestId("row-b");
		Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => rowB });
		try {
			fireEvent.scroll(screen.getByTestId("list"));
			fireEvent.scroll(screen.getByTestId("list"));
			fireEvent.scroll(screen.getByTestId("list"));
			wait(100);
			expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
			expect(screen.getByTestId("card-b")).toBeInTheDocument();
		} finally {
			delete (document as Partial<Document>).elementFromPoint;
		}
	});

	it("keeps the card when the pointer comes back to its row", () => {
		openFirstRow();
		fireEvent.pointerLeave(screen.getByTestId("row-a"), { clientX: 180, clientY: 40 });
		move(182, 42);
		fireEvent.pointerEnter(screen.getByTestId("row-a"), { clientX: 179, clientY: 40 });
		wait(1000);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
	});

	it("cancels a pending hover open and stays closed when the row is pressed and clicked", () => {
		render(<Row id="a" />);
		const row = screen.getByTestId("row-a");
		fireEvent.pointerEnter(row, { clientX: 100, clientY: 40 });
		wait(40);
		fireEvent.pointerDown(row, { button: 0 });
		fireEvent.focus(row, { relatedTarget: document.body });
		fireEvent.click(row);
		wait(300);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();

		// Leaving and re-entering re-enables hover previews.
		fireEvent.pointerLeave(row, { clientX: -10, clientY: 40 });
		fireEvent.pointerEnter(row, { clientX: 100, clientY: 40 });
		wait(200);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
	});

	it("keeps an open card on the row under the pointer while its list scrolls", () => {
		render(
			<div data-testid="list">
				<Row id="a" />
				<Row id="b" />
			</div>,
		);
		const list = screen.getByTestId("list");
		const rowA = screen.getByTestId("row-a");
		const rowB = screen.getByTestId("row-b");
		fireEvent.pointerEnter(rowA, { clientX: 100, clientY: 40 });
		fireEvent.pointerMove(rowA, { clientX: 100, clientY: 40 });
		wait(200);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();

		// Row b slides under the still pointer: the card moves to it at once.
		pointAt(rowB);
		fireEvent.scroll(list);
		expect(screen.getByTestId("card-b")).toBeInTheDocument();
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();

		// The browser's hover update after the scroll is not a pointer move.
		fireEvent.pointerLeave(rowA, { clientX: 100, clientY: 40, relatedTarget: rowB });
		fireEvent.pointerEnter(rowB, { clientX: 100, clientY: 40 });
		wait(1000);
		expect(screen.getByTestId("card-b")).toBeInTheDocument();

		// Between rows no card shows, and the next row under the pointer gets one.
		pointAt(list);
		fireEvent.scroll(list);
		expect(screen.queryByTestId("card-b")).not.toBeInTheDocument();
		pointAt(rowA);
		fireEvent.scroll(list);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();

		// Leaving the window straight after the scroll closes it, even while the list keeps scrolling.
		fireEvent.pointerLeave(rowA, { clientX: -1, clientY: 40 });
		fireEvent.pointerOut(document.documentElement);
		fireEvent.scroll(list);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
	});

	it("opens nothing from cold while a list scrolls under a still pointer", () => {
		render(
			<div data-testid="list">
				<Row id="a" />
				<Row id="b" />
			</div>,
		);
		const list = screen.getByTestId("list");
		const rowB = screen.getByTestId("row-b");
		fireEvent.pointerMove(list, { clientX: 100, clientY: 40 });
		fireEvent.scroll(list);
		fireEvent.pointerEnter(rowB, { clientX: 100, clientY: 40 });
		wait(1000);
		fireEvent.pointerMove(rowB, { clientX: 100, clientY: 40 });
		wait(1000);
		expect(screen.queryByTestId("card-b")).not.toBeInTheDocument();

		fireEvent.pointerMove(rowB, { clientX: 102, clientY: 41 });
		wait(200);
		expect(screen.getByTestId("card-b")).toBeInTheDocument();
	});

	it("closes the card once its row scrolls out of the list under a pointer resting on the card", () => {
		render(
			<div data-testid="list">
				<Row id="a" />
			</div>,
		);
		const list = screen.getByTestId("list");
		const rowA = screen.getByTestId("row-a");
		fireEvent.pointerEnter(rowA, { clientX: 100, clientY: 40 });
		fireEvent.pointerMove(rowA, { clientX: 100, clientY: 40 });
		wait(200);
		const card = screen.getByTestId("card-a");
		let rowTop = 20;
		vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
			if (this.dataset.testid === "list") return rect({ left: 0, right: 180, top: 0, bottom: 200 });
			if (this.dataset.testid === "row-a") return rect({ left: 0, right: 180, top: rowTop, bottom: rowTop + 30 });
			return rect(CARD);
		});
		pointAt(card);
		fireEvent.scroll(list);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
		rowTop = -60;
		fireEvent.scroll(list);
		expect(screen.queryByTestId("card-a")).not.toBeInTheDocument();
	});

	it("keeps the card when an unrelated pane scrolls", () => {
		render(
			<>
				<div data-testid="list">
					<Row id="a" />
				</div>
				<div data-testid="chat" />
			</>,
		);
		const rowA = screen.getByTestId("row-a");
		fireEvent.pointerEnter(rowA, { clientX: 100, clientY: 40 });
		fireEvent.pointerMove(rowA, { clientX: 100, clientY: 40 });
		wait(200);
		fireEvent.scroll(screen.getByTestId("chat"));
		wait(1000);
		expect(screen.getByTestId("card-a")).toBeInTheDocument();
	});
});
