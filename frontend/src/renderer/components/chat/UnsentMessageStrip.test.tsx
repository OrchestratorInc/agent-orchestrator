import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n/instance";
import { UNSENT_SENDING_SLOW_MS, UnsentMessageStrip, type UnsentReason } from "./UnsentMessageStrip";

function strip(props: { sending: boolean; reason?: UnsentReason }) {
	return <UnsentMessageStrip text="resolve the conflicts" attachmentCount={0} retryDisabled={false} onRetry={() => {}} onDiscard={() => {}} {...props} />;
}

describe("UnsentMessageStrip", () => {
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
	});

	// A retry Orchestrator is slow to answer (#9795: one took 44 s under load) says it is
	// waiting on a busy Orchestrator instead of only repeating the message.
	it("says Orchestrator is busy once a send has run for a while", () => {
		vi.useFakeTimers();
		render(strip({ sending: true }));
		const line = screen.getByTestId("unsent-message-line");
		expect(line).toHaveTextContent("resolve the conflicts");
		act(() => vi.advanceTimersByTime(UNSENT_SENDING_SLOW_MS - 1));
		expect(line).toHaveTextContent("resolve the conflicts");
		act(() => vi.advanceTimersByTime(1));
		expect(line).toHaveTextContent(appI18n.t("chat.unsent.sendingSlow"));
	});

	it("starts the busy wait over for the next send", () => {
		vi.useFakeTimers();
		const { rerender } = render(strip({ sending: true }));
		act(() => vi.advanceTimersByTime(UNSENT_SENDING_SLOW_MS));
		rerender(strip({ sending: false }));
		rerender(strip({ sending: true }));
		expect(screen.getByTestId("unsent-message-line")).toHaveTextContent("resolve the conflicts");
	});

	// The reason is a sentence or two: it wraps in the open strip, beside the
	// message, rather than being cut off in the one-line row or held in a tooltip.
	it.each([
		["failed", "chat.unsent.reason.failed"],
		["busy", "chat.unsent.reason.busy"],
		["noAnswer", "chat.unsent.reason.noAnswer"],
	] as const)("says in the open strip why a %s send was not sent", (reason, key) => {
		render(strip({ sending: false, reason }));
		expect(screen.queryByTestId("unsent-message-reason")).not.toBeInTheDocument();
		expect(screen.getByText(appI18n.t("chat.unsent.label"))).not.toHaveAttribute("title");
		expect(screen.getByRole("button", { name: appI18n.t("chat.unsent.retry") })).not.toHaveAttribute("title");
		fireEvent.click(screen.getByRole("button", { name: appI18n.t("chat.unsent.expand") }));
		const why = screen.getByTestId("unsent-message-reason");
		expect(why).toHaveTextContent(appI18n.t(key));
		expect(why).not.toHaveClass("truncate");
		expect(screen.getByTestId("unsent-message-line")).toHaveTextContent("resolve the conflicts");
	});

	// A retry started from the open strip shows the message, not why the last try failed.
	it("hides the last failure's reason while a retry runs", () => {
		const { rerender } = render(strip({ sending: false, reason: "failed" }));
		fireEvent.click(screen.getByRole("button", { name: appI18n.t("chat.unsent.expand") }));
		expect(screen.getByTestId("unsent-message-reason")).toHaveTextContent(appI18n.t("chat.unsent.reason.failed"));
		rerender(strip({ sending: true, reason: "failed" }));
		expect(screen.queryByTestId("unsent-message-reason")).not.toBeInTheDocument();
		expect(screen.getByTestId("unsent-message-line")).toHaveTextContent("resolve the conflicts");
	});

	it("announces status changes politely, outside the controls", () => {
		render(strip({ sending: true }));
		const line = screen.getByTestId("unsent-message-line");
		expect(line).toHaveAttribute("aria-live", "polite");
		expect(line.querySelector("button")).toBeNull();
	});

	// After a reload the window never saw the failure, so it keeps the generic hint.
	it("keeps the generic retry hint when the reason is unknown", () => {
		render(strip({ sending: false }));
		fireEvent.click(screen.getByRole("button", { name: appI18n.t("chat.unsent.expand") }));
		expect(screen.getByTestId("unsent-message-reason")).toHaveTextContent(appI18n.t("chat.unsent.retryHint"));
	});
});
