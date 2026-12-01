import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import { LocalCommentCard } from "./LocalArtifactComments";

const comment = { id: "c-1", createdAt: "2026-11-29T00:00:00Z", place: { kind: "file" as const }, feedback: "Tighten the intro" };

function renderCard(onSend: () => Promise<boolean>, onClose = vi.fn()) {
	render(<TooltipProvider><LocalCommentCard comment={comment} number={1} onClose={onClose} onRemove={vi.fn()} onSend={onSend} /></TooltipProvider>);
	return onClose;
}

describe("LocalCommentCard", () => {
	it("sends straight to the agent, with no dialog, and closes once sent", async () => {
		const onSend = vi.fn().mockResolvedValue(true);
		const onClose = renderCard(onSend);
		await userEvent.click(screen.getByRole("button", { name: "Send to agent" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(onSend).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalled();
	});

	it("stays open with an error when the send fails", async () => {
		const onClose = renderCard(vi.fn().mockResolvedValue(false));
		await userEvent.click(screen.getByRole("button", { name: "Send to agent" }));
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByText("Tighten the intro")).toBeInTheDocument();
	});
});
