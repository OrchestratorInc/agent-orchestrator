import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import "../../i18n/instance";
import type { ReportCardRef } from "../../types/conversation";
import { ReportCardAnswerProvider, ReportCardRow } from "./ReportCardRow";

const card: ReportCardRef = {
	question: "Ship the migration?",
	options: ["Ship it", "Hold"],
	recommended: "Ship it",
	reason: "Tests pass on both databases.",
	links: ["https://example.com/plan"],
};

function renderCard(onAnswer?: (answer: string) => unknown, value: ReportCardRef = card) {
	return render(
		<ReportCardAnswerProvider onAnswer={onAnswer}>
			<ReportCardRow card={value} />
		</ReportCardAnswerProvider>,
	);
}

describe("ReportCardRow", () => {
	it("shows the question, reason, one button per option and the links", () => {
		renderCard(vi.fn());
		expect(screen.getByText("Ship the migration?")).toBeTruthy();
		expect(screen.getByText("Tests pass on both databases.")).toBeTruthy();
		expect(screen.getByRole("button", { name: /Ship it/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Hold" })).toBeTruthy();
		expect(screen.getByRole("button", { name: /Ship it/ }).textContent).toContain("Recommended");
		const link = screen.getByRole("link", { name: /example\.com\/plan/ });
		expect(link.getAttribute("href")).toBe("https://example.com/plan");
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it("sends the clicked answer once and locks the other answers", async () => {
		const onAnswer = vi.fn();
		renderCard(onAnswer);
		await userEvent.click(screen.getByRole("button", { name: "Hold" }));
		expect(onAnswer).toHaveBeenCalledExactlyOnceWith("Hold");
		expect(screen.getByRole("button", { name: "Hold" }).getAttribute("aria-pressed")).toBe("true");
		expect((screen.getByRole("button", { name: /Ship it/ }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("frees the buttons again when the answer could not be sent", async () => {
		const onAnswer = vi.fn().mockRejectedValue(new Error("offline"));
		renderCard(onAnswer);
		await userEvent.click(screen.getByRole("button", { name: "Hold" }));
		await waitFor(() => expect((screen.getByRole("button", { name: /Ship it/ }) as HTMLButtonElement).disabled).toBe(false));
	});

	it("disables the answers when the chat cannot take one", () => {
		renderCard(undefined);
		expect((screen.getByRole("button", { name: "Hold" }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("draws a card without options as the question alone", () => {
		renderCard(vi.fn(), { question: "What should the branch be called?" });
		expect(screen.getByText("What should the branch be called?")).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});
});
