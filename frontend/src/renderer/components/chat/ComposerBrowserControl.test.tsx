import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerBrowserControl } from "./ComposerBrowserControl";

const setPersonControl = () => vi.spyOn(window.ao!.browser, "setPersonControl");

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("ComposerBrowserControl", () => {
	it("shows nothing while the agent is not using the browser", () => {
		const { container } = render(<ComposerBrowserControl viewId="v1" agentActive={false} onReveal={() => undefined} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("takes control of this session's view and shows its Browser", async () => {
		const set = setPersonControl();
		const onReveal = vi.fn();
		render(<ComposerBrowserControl viewId="v1" agentActive onReveal={onReveal} />);
		await userEvent.click(screen.getByRole("button", { name: "Take control" }));
		expect(set).toHaveBeenCalledWith({ viewId: "v1", person: true });
		expect(onReveal).toHaveBeenCalledOnce();
	});

	it("keeps Take control between two scripts, then hides it", () => {
		vi.useFakeTimers();
		const view = render(<ComposerBrowserControl viewId="v1" agentActive onReveal={() => undefined} />);
		view.rerender(<ComposerBrowserControl viewId="v1" agentActive={false} onReveal={() => undefined} />);
		expect(screen.getByRole("button", { name: "Take control" })).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(4_100));
		expect(screen.queryByRole("button", { name: "Take control" })).not.toBeInTheDocument();
	});

	it("gives back only the hold it shows", async () => {
		const set = setPersonControl();
		render(<ComposerBrowserControl viewId="v1" agentActive={false} personControl={{ holdId: "h2" }} onReveal={() => undefined} />);
		expect(screen.getByRole("status")).toHaveTextContent(/^You have controlGive back$/);
		expect(screen.getByRole("button", { name: "You have control. The agent is waiting." })).toHaveAttribute("title", "You have control. The agent is waiting.");
		await userEvent.click(screen.getByRole("button", { name: "Give back" }));
		expect(set).toHaveBeenCalledWith({ viewId: "v1", person: false, holdId: "h2" });
	});

	it("shows the agent's reason as text, reveals Browser on it, and ends with Done", async () => {
		const set = setPersonControl();
		const onReveal = vi.fn();
		const reason = "<b>Sign in</b> to GitHub";
		render(<ComposerBrowserControl viewId="v1" agentActive={false} personControl={{ holdId: "h1", reason }} onReveal={onReveal} />);
		const ask = screen.getByRole("button", { name: `The agent needs you in the browser: ${reason}` });
		expect(ask).toHaveTextContent(reason);
		expect(ask.querySelector("b")).toBeNull();
		await userEvent.click(ask);
		expect(onReveal).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(set).toHaveBeenCalledWith({ viewId: "v1", person: false, holdId: "h1" });
	});

	it("needs a view to act on", () => {
		const { container } = render(<ComposerBrowserControl viewId="" agentActive personControl={{ holdId: "h1" }} onReveal={() => undefined} />);
		expect(container).toBeEmptyDOMElement();
	});
});

describe("composer top row", () => {
	const css = readFileSync(resolve(__dirname, "../../styles.css"), "utf8");
	const rule = (selector: string) => {
		const start = css.indexOf(`\n${selector} {`);
		return css.slice(start, css.indexOf("}", start));
	};

	it("puts the tab at the right, 16px in, and wraps it above background work when narrow", () => {
		expect(rule(".chat-composer-top-row")).toMatch(/flex-wrap: wrap-reverse;[\s\S]*margin: 0 1rem;/);
		expect(rule(".chat-composer-handoff")).toMatch(/margin-left: auto;/);
		expect(rule(".chat-composer-top-row > .chat-composer-tasks")).toMatch(/min-width: 0;/);
		expect(css).toContain(".chat-composer-top-row:not(:has(> .chat-composer-handoff)) {\n\tdisplay: contents;");
	});
});
