import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageLimitMarker, UsageLimitNotice } from "./UsageLimitNotice";

const now = new Date("2026-10-14T15:00:00Z");
const resetsAt = new Date(now.getTime() + 65_000).toISOString();

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
});

afterEach(() => vi.useRealTimers());

describe("UsageLimitNotice", () => {
	it("shows only controls, and nothing once the reset time passes", () => {
		const onResume = vi.fn();
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);

		expect(screen.queryByText("Usage limit reached")).not.toBeInTheDocument();
		expect(document.querySelector("time")).not.toBeInTheDocument();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Auto-resume at reset" })).toBeEnabled();
		expect(screen.getAllByRole("button")).toHaveLength(1);

		act(() => vi.advanceTimersByTime(65_000));

		expect(screen.queryByTestId("usage-limit-notice")).not.toBeInTheDocument();
		expect(onResume).not.toHaveBeenCalled();
		expect(onAutoResumeChange).not.toHaveBeenCalled();
	});

	it("allows scheduling even when the new model can resume immediately", () => {
		const onResume = vi.fn();
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} resumeOn="Sonnet" onAutoResumeChange={onAutoResumeChange} hint="Pick another agent" />);
		expect(screen.queryByText("Pick another agent")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Resume on Sonnet" })).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(onAutoResumeChange).toHaveBeenCalledWith(true);
		expect(onResume).not.toHaveBeenCalled();
	});

	it("keeps a scheduled retry visible and cancellable when the model changes", () => {
		const props = { onResume: vi.fn(), resumeOn: "Sonnet", onAutoResumeChange: vi.fn() };
		const view = render(<UsageLimitNotice {...props} usageLimit={{ resetsAt, autoResume: true }} />);
		expect(screen.getByRole("status")).toHaveTextContent(/^Auto-resume at /);
		expect(screen.getByRole("button", { name: "Resume on Sonnet" })).toBeEnabled();
		view.rerender(<UsageLimitNotice {...props} resumeOn="Codex" usageLimit={{ resetsAt, autoResume: true }} />);
		expect(screen.getByRole("status")).toHaveTextContent(/^Auto-resume at /);
		expect(screen.queryByRole("button", { name: "Resume on Sonnet" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Resume on Codex" })).toBeEnabled();
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(props.onAutoResumeChange).toHaveBeenCalledWith(false);
		expect(props.onResume).not.toHaveBeenCalled();

		view.rerender(<UsageLimitNotice {...props} usageLimit={{ resetsAt, autoResume: false }} />);
		expect(screen.getByText(/^Resets at /)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Cancel auto-resume" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Resume on Sonnet" }));
		expect(props.onResume).toHaveBeenCalledOnce();
	});

	it("opts into automatic resume and lets the user cancel it", () => {
		const onAutoResumeChange = vi.fn();
		const onResume = vi.fn();
		const view = render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);

		fireEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(onAutoResumeChange).toHaveBeenLastCalledWith(true);

		expect(screen.getByText(/^Resets at /)).toBeInTheDocument();

		view.rerender(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);
		expect(screen.getByRole("status")).toHaveTextContent(/^Auto-resume at .+\.$/);
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getAllByRole("button")).toHaveLength(1);
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(onAutoResumeChange).toHaveBeenLastCalledWith(false);

		view.rerender(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Auto-resume at reset" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Cancel auto-resume" })).not.toBeInTheDocument();
		expect(screen.queryByText(/Auto-resume (is scheduled|at \d)/)).not.toBeInTheDocument();
		expect(onResume).not.toHaveBeenCalled();
	});

	it("keeps cancellation available after reset while automatic retry remains armed", () => {
		const onResume = vi.fn();
		const onAutoResumeChange = vi.fn();
		const view = render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		act(() => vi.advanceTimersByTime(65_000));

		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Auto-resume at reset" })).not.toBeInTheDocument();
		expect(screen.queryByText(/Auto-resume (is scheduled|at \d)/)).not.toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Auto-resume is waiting to retry.");
		expect(onResume).not.toHaveBeenCalled();
		expect(onAutoResumeChange).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(onAutoResumeChange).toHaveBeenLastCalledWith(false);

		view.rerender(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} />);
		expect(screen.queryByTestId("usage-limit-notice")).not.toBeInTheDocument();
		expect(onResume).not.toHaveBeenCalled();
	});

	it.each([undefined, "not-a-date"])("offers only manual resume when the reset time is %s", (resetsAt) => {
		const onResume = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={vi.fn()} hint="Pick another agent" />);

		expect(screen.queryByText("Pick another agent")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
		expect(screen.getAllByRole("button")).toHaveLength(1);
		expect(screen.queryByText(/Auto-resume (is scheduled|at \d)/)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(onResume).toHaveBeenCalledOnce();
	});

	it("says the other way forward beside its controls, until a resume is scheduled or nothing is left to offer", () => {
		const hint = <span>To keep going now, pick another agent below.</span>;
		const view = render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onAutoResumeChange={vi.fn()} hint={hint} />);
		const notice = screen.getByTestId("usage-limit-notice");
		// Before the button, so a narrow chat wraps the sentence and keeps the action on the right.
		expect(notice.firstElementChild).toHaveTextContent("To keep going now, pick another agent below.");
		expect(screen.getByRole("button", { name: "Auto-resume at reset" })).toBeEnabled();

		// The user chose to wait.
		view.rerender(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onAutoResumeChange={vi.fn()} hint={hint} />);
		expect(screen.queryByText(/pick another agent/)).not.toBeInTheDocument();
		expect(screen.getByText(/^Auto-resume at /)).toBeInTheDocument();

		// The limit has reset: the notice is gone, and the sentence with it.
		view.rerender(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onAutoResumeChange={vi.fn()} hint={hint} />);
		act(() => vi.advanceTimersByTime(65_000));
		expect(screen.queryByTestId("usage-limit-notice")).not.toBeInTheDocument();
		expect(screen.queryByText(/pick another agent/)).not.toBeInTheDocument();
	});

	it.each([{ pending: true }, { disabled: true }])("prevents scheduling while unavailable: %j", (props) => {
		const onResume = vi.fn();
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} {...props} />);

		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Auto-resume at reset" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Auto-resume at reset" }));
		expect(onAutoResumeChange).not.toHaveBeenCalled();
		expect(onResume).not.toHaveBeenCalled();
	});

	it("allows cancellation while new work is disabled, including after reset", () => {
		const onResume = vi.fn();
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onResume={onResume} onAutoResumeChange={onAutoResumeChange} disabled />);

		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		act(() => vi.advanceTimersByTime(65_000));
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeEnabled();
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(onAutoResumeChange).toHaveBeenCalledTimes(2);
		expect(onAutoResumeChange).toHaveBeenLastCalledWith(false);
		expect(onResume).not.toHaveBeenCalled();
	});

	it("prevents duplicate consent changes while a request is pending, including after reset", () => {
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onResume={vi.fn()} onAutoResumeChange={onAutoResumeChange} pending />);

		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		act(() => vi.advanceTimersByTime(65_000));
		expect(screen.getByRole("button", { name: "Cancel auto-resume" })).toBeDisabled();
		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(onAutoResumeChange).not.toHaveBeenCalled();
	});

	it.each([undefined, "not-a-date"])("keeps armed consent cancellable when the reset time is %s", (resetsAt) => {
		const onAutoResumeChange = vi.fn();
		render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: true }} onResume={vi.fn()} onAutoResumeChange={onAutoResumeChange} />);

		expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel auto-resume" }));
		expect(onAutoResumeChange).toHaveBeenCalledWith(false);
	});

	it("shows resume failures beside the actions and prefers the latest request error", () => {
		const view = render(<UsageLimitNotice usageLimit={{ autoResume: false, resumeError: "Automatic resume failed" }} onResume={vi.fn()} />);
		expect(screen.getByRole("alert")).toHaveTextContent("Automatic resume failed");

		view.rerender(<UsageLimitNotice usageLimit={{ autoResume: false, resumeError: "Automatic resume failed" }} onResume={vi.fn()} error="Resume request failed" />);
		expect(screen.getByRole("alert")).toHaveTextContent("Resume request failed");
	});

	it("keeps the historical marker free of controls and timers", () => {
		render(<UsageLimitMarker />);

		expect(screen.getByText("Usage limit reached")).toBeInTheDocument();
		expect(screen.queryByRole("button")).not.toBeInTheDocument();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("renders nothing before or after the reset when only manual resume is offered", () => {
		const { container } = render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={vi.fn()} />);

		expect(container).toBeEmptyDOMElement();
		act(() => vi.advanceTimersByTime(65_000));
		expect(container).toBeEmptyDOMElement();
	});

	it("refreshes an expired reset immediately when returning to the window", () => {
		const { container } = render(<UsageLimitNotice usageLimit={{ resetsAt, autoResume: false }} onResume={vi.fn()} onAutoResumeChange={vi.fn()} />);
		vi.setSystemTime(new Date(resetsAt));

		fireEvent.focus(window);

		expect(container).toBeEmptyDOMElement();
	});
});
