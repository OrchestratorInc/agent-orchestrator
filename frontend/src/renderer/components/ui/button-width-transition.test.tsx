import { render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";

describe("Button loading width", () => {
	const animate = vi.fn();
	const cancel = vi.fn();
	const original = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
	let reduced = false;

	beforeEach(() => {
		reduced = false;
		animate.mockReset().mockReturnValue({ cancel });
		cancel.mockReset();
		Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animate });
		vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: reduced, media: query }) as MediaQueryList);
		const computed = window.getComputedStyle.bind(window);
		vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
			const style = computed(element, pseudo);
			if (element.tagName !== "BUTTON") return style;
			return { ...style, width: element.hasAttribute("data-fixed") ? "100px" : element.getAttribute("aria-busy") === "true" ? "116px" : "78px" } as CSSStyleDeclaration;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (original) Object.defineProperty(Element.prototype, "animate", original);
		else Reflect.deleteProperty(Element.prototype, "animate");
	});

	const button = (loading: boolean, props = {}) => <Button loading={loading} loadingLabel="Unpublishing" {...props}>Unpublish</Button>;

	it("eases from the resting width to the working width and back", () => {
		const { rerender } = render(button(false));
		expect(animate).not.toHaveBeenCalled();
		rerender(button(true));
		expect(animate.mock.calls[0]![0]).toMatchObject([{ width: "78px" }, { width: "116px" }]);
		rerender(button(true));
		expect(animate).toHaveBeenCalledTimes(1);
		rerender(button(false));
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(animate.mock.calls[1]![0]).toMatchObject([{ width: "116px" }, { width: "78px" }]);
	});

	it("does not animate an unchanged width or under reduced motion", () => {
		const fixed = render(button(false, { "data-fixed": "" }));
		fixed.rerender(button(true, { "data-fixed": "" }));
		fixed.unmount();
		reduced = true;
		render(button(false)).rerender(button(true));
		expect(animate).not.toHaveBeenCalled();
	});

	it("still hands the button to the caller's ref", () => {
		const ref = createRef<HTMLButtonElement>();
		const { container } = render(button(false, { ref }));
		expect(ref.current).toBe(container.querySelector("button"));
	});
});
