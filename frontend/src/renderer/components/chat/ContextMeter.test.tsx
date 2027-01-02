import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ContextMeter } from "./ContextMeter";
import type { ConversationUsage } from "../../types/conversation";

// The behaviour under test is the threshold encoding, because that is what carries
// the meaning: a user glances at the fill and the colour, and only reads the digits
// if something looks wrong. The numbers here are the real ones a live codex
// app-server reported (18055 of a 258400 window).

function usage(over: Partial<ConversationUsage> = {}): ConversationUsage {
	return {
		contextUsed: 18055,
		contextWindow: 258400,
		inputTokens: 18050,
		outputTokens: 5,
		cachedTokens: 11008,
		totalTokens: 18055,
		...over,
	};
}

/** The circular fill inside the gauge. */
function fill(): SVGCircleElement {
	const inner = screen.getByRole("progressbar").querySelector("circle:last-child");
	if (!inner) throw new Error("meter has no fill element");
	return inner as SVGCircleElement;
}

describe("ContextMeter", () => {
	it("reports exact accessible values with compact numbers on hover", async () => {
		render(<ContextMeter usage={usage({ cost: 0.4594, currency: "USD" })} />);
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "7");
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "18,055 / 258,400 tokens (7%)");
		await userEvent.hover(screen.getByRole("progressbar"));
		const tooltip = await screen.findByRole("tooltip");
		expect(tooltip).toHaveTextContent("18.1K / 258.4K tokens");
		expect(tooltip).toHaveTextContent("7% used");
		expect(tooltip).not.toHaveTextContent("tokens spent in total");
		expect(tooltip).not.toHaveTextContent("Provider-reported cost");
	});

	it("names the size the agent compacts at", async () => {
		render(<ContextMeter usage={usage({ contextWindow: 1_000_000 })} compactsAt="200k" />);
		await userEvent.hover(screen.getByRole("progressbar"));
		expect(await screen.findByRole("tooltip")).toHaveTextContent("Compacts at 200K");
	});

	describe("compact button", () => {
		it("compacts from the card that opens on hover", async () => {
			const onCompact = vi.fn().mockResolvedValue(undefined);
			render(<ContextMeter usage={usage()} onCompact={onCompact} />);
			await userEvent.hover(screen.getByRole("progressbar"));
			await userEvent.click(await screen.findByRole("button", { name: "Compact now" }));
			expect(onCompact).toHaveBeenCalledTimes(1);
		});

		it("says why it cannot compact right now", async () => {
			const onCompact = vi.fn();
			render(<ContextMeter usage={usage()} onCompact={onCompact} compactBlockedReason="Stop the current turn before compacting." />);
			const user = userEvent.setup();
			await user.hover(screen.getByRole("progressbar"));
			const button = await screen.findByRole("button", { name: "Compact now" });
			expect(button).toHaveAttribute("aria-disabled", "true");
			// The reason is on the button's tooltip, not in the card.
			expect(screen.queryByText("Stop the current turn before compacting.")).not.toBeInTheDocument();
			await user.hover(button);
			expect(await screen.findByRole("tooltip")).toHaveTextContent("Stop the current turn before compacting.");
			await user.click(button);
			expect(onCompact).not.toHaveBeenCalled();
		});

		it("reports a failed compaction", async () => {
			render(<ContextMeter usage={usage()} onCompact={() => Promise.reject(new Error("nope"))} />);
			await userEvent.hover(screen.getByRole("progressbar"));
			await userEvent.click(await screen.findByRole("button", { name: "Compact now" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("Conversation history could not be compacted. Try again.");
		});

		it("is reached from the meter with the keyboard, and Escape or Tab returns there", async () => {
			const user = userEvent.setup();
			render(<ContextMeter usage={usage()} onCompact={vi.fn()} />);
			const meter = screen.getByRole("progressbar");
			for (const leave of ["{Escape}", "{Tab}"]) {
				act(() => meter.focus());
				await user.keyboard("{Enter}");
				const button = await screen.findByRole("button", { name: "Compact now" });
				await waitFor(() => expect(button).toHaveFocus());
				await user.keyboard(leave);
				await waitFor(() => expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument());
				expect(meter).toHaveFocus();
				act(() => meter.blur());
			}
		});

		it("stays open when a key opens it before the hover delay", async () => {
			const user = userEvent.setup();
			render(<ContextMeter usage={usage()} onCompact={vi.fn()} />);
			act(() => screen.getByRole("progressbar").focus());
			await user.keyboard("{Enter}");
			await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
			expect(screen.getByRole("button", { name: "Compact now" })).toHaveFocus();
		});

		it("returns focus to the meter after compacting from the keyboard", async () => {
			const user = userEvent.setup();
			const onCompact = vi.fn().mockResolvedValue(undefined);
			render(<ContextMeter usage={usage()} onCompact={onCompact} />);
			const meter = screen.getByRole("progressbar");
			act(() => meter.focus());
			await user.keyboard("{ArrowDown}");
			await waitFor(() => expect(screen.getByRole("button", { name: "Compact now" })).toHaveFocus());
			await user.keyboard("{Enter}");
			expect(onCompact).toHaveBeenCalledTimes(1);
			await waitFor(() => expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument());
			expect(meter).toHaveFocus();
		});

		it("is absent without a compact action", async () => {
			render(<ContextMeter usage={usage()} />);
			await userEvent.hover(screen.getByRole("progressbar"));
			await screen.findByRole("tooltip");
			expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument();
		});
	});

	it("encodes fullness in the circular stroke", () => {
		render(<ContextMeter usage={usage({ contextUsed: 129200 })} />);
		expect(fill()).toHaveAttribute("stroke-dasharray", "50 100");
	});

	it("keeps a nearly-empty conversation's fill visible", () => {
		render(<ContextMeter usage={usage({ contextUsed: 100 })} />);
		expect(fill()).toHaveAttribute("stroke-dasharray", "8 100");
	});

	describe("threshold colours", () => {
		it("uses the AO logo accent below 70%", () => {
			render(<ContextMeter usage={usage({ contextUsed: 172_000 })} />);
			expect(screen.getByRole("progressbar")).toHaveClass("text-logo-accent");
		});

		it("shifts to the needs-you token from 70%", () => {
			// Exactly at the boundary, which must warn rather than stay normal.
			render(<ContextMeter usage={usage({ contextUsed: 180_880 })} />);
			expect(screen.getByRole("progressbar")).toHaveClass("text-status-in-review");
		});

		it("shifts to the exited token from 90%, where the next turn is at risk", () => {
			render(<ContextMeter usage={usage({ contextUsed: 232_560 })} />);
			expect(screen.getByRole("progressbar")).toHaveClass("text-status-exited");
		});
	});

	it("clamps a provider that overreports past its own window", () => {
		render(<ContextMeter usage={usage({ contextUsed: 300_000 })} />);
		// Full, not overflowing the track and not claiming 116%.
		expect(fill()).toHaveAttribute("stroke-dasharray", "100 100");
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
	});

	it("shows known context without claiming a window the provider did not report", async () => {
		render(<ContextMeter usage={usage({ contextWindow: 0, contextUsed: 18_055 })} />);
		// No window means no honest fullness. Drawing an empty bar would claim a
		// conversation is roomy when it might be nearly full.
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
		const readout = screen.getByRole("img", { name: "Context 18,055 / unknown" });
		await userEvent.hover(readout);
		const card = await screen.findByRole("tooltip");
		expect(card).toHaveTextContent("18.1K tokens used");
		expect(card).toHaveTextContent("has not reported a context window");
		expect(card).not.toHaveTextContent("% used");
	});

	it("does not present cumulative spending as current context", () => {
		const { container } = render(<ContextMeter usage={usage({ contextWindow: 0, contextUsed: 0, totalTokens: 900 })} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("draws a failed turn with zero reported used as an empty 0% ring", () => {
		render(<ContextMeter usage={usage({ contextUsed: 0, contextWindow: 262_144 })} />);
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
		// An empty track, not the sliver a nearly-empty conversation gets.
		expect(fill()).toHaveAttribute("stroke-dasharray", "0 100");
		expect(screen.queryByText("?")).not.toBeInTheDocument();
	});

	it("renders nothing before the provider has reported anything", () => {
		const { container } = render(<ContextMeter />);
		// Absent is distinct from zero: an empty meter for an unreported conversation
		// would be a claim AO has not earned.
		expect(container).toBeEmptyDOMElement();
	});
});
