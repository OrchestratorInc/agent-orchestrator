import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerBrowserControl } from "./ComposerBrowserControl";

const giveBack = () => vi.spyOn(window.ao!.browser, "giveBack");

afterEach(() => {
	vi.restoreAllMocks();
});

describe("ComposerBrowserControl", () => {
	it("shows nothing until a person has the browser", () => {
		const { container } = render(<ComposerBrowserControl viewId="v1" onReveal={() => undefined} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("gives back only the hold it shows", async () => {
		const set = giveBack();
		render(<ComposerBrowserControl viewId="v1" personControl={{ holdId: "h2" }} onReveal={() => undefined} />);
		expect(screen.getByRole("status")).toHaveTextContent(/^You have controlGive back$/);
		expect(screen.getByRole("button", { name: "You have control. The agent is waiting." })).toHaveAttribute("title", "You have control. The agent is waiting.");
		await userEvent.click(screen.getByRole("button", { name: "Give back" }));
		expect(set).toHaveBeenCalledWith({ viewId: "v1", holdId: "h2" });
	});

	it("shows the agent's reason as text, reveals Browser on it, and ends with Done", async () => {
		const set = giveBack();
		const onReveal = vi.fn();
		const reason = "<b>Sign in</b> to GitHub";
		render(<ComposerBrowserControl viewId="v1" personControl={{ holdId: "h1", reason }} onReveal={onReveal} />);
		const ask = screen.getByRole("button", { name: `The agent needs you in the browser: ${reason}` });
		expect(ask).toHaveTextContent(reason);
		expect(ask.querySelector("b")).toBeNull();
		await userEvent.click(ask);
		expect(onReveal).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(set).toHaveBeenCalledWith({ viewId: "v1", holdId: "h1" });
	});

	it("needs a view to act on", () => {
		const { container } = render(<ComposerBrowserControl viewId="" personControl={{ holdId: "h1" }} onReveal={() => undefined} />);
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
		expect(rule(".chat-composer-top-row:has(> .chat-composer-handoff) > .chat-composer-tasks")).toMatch(/min-width: 0;/);
		expect(css).toContain(".chat-composer-top-row:not(:has(> .chat-composer-handoff)) {\n\tdisplay: contents;");
	});
});
