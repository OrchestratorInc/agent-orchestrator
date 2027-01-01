import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserAnnotationSession, type BrowserAnnotationSession } from "./shared/browser-annotations";
import type { DictationEvent } from "./shared/dictation";
import { EASE_OUT, MOTION_S } from "./renderer/lib/motion";

const electronMocks = vi.hoisted(() => {
	const listeners = new Map<string, (...args: unknown[]) => void>();
	// The composer and its level meter both listen to dictation at once.
	const dictationListeners = new Set<(...args: unknown[]) => void>();
	return {
		listeners,
		dictationListeners,
		on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
			if (channel === "dictation:event") dictationListeners.add(listener);
			else listeners.set(channel, listener);
		}),
		removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
			if (channel === "dictation:event") dictationListeners.delete(listener);
		}),
		send: vi.fn(),
		invoke: vi.fn().mockResolvedValue(undefined),
	};
});

vi.mock("electron", () => ({
	ipcRenderer: {
		on: electronMocks.on,
		removeListener: electronMocks.removeListener,
		send: electronMocks.send,
		invoke: electronMocks.invoke,
	},
	webFrame: { setIsolatedWorldInfo: vi.fn() },
}));

const motionMocks = vi.hoisted(() => ({
	animate: vi.fn((
		subject: Element | number,
		keyframes: { height?: string } | number,
		options?: { onUpdate?: (latest: unknown) => void },
	) => {
		if (typeof subject === "number") {
			// Plain-value animations (the composer's panel height) report the frame
			// they are about to write; the caller applies it.
			options?.onUpdate?.(keyframes);
		} else {
			if (subject instanceof HTMLElement && typeof keyframes === "object" && keyframes?.height) {
				subject.style.height = keyframes.height;
			}
			options?.onUpdate?.(undefined);
		}
		const controls = { stop: vi.fn() };
		return Object.assign(Promise.resolve(), controls);
	}),
}));

vi.mock("motion", () => ({ animate: motionMocks.animate }));

// jsdom cannot produce trusted events, so tests opt in to treating clicks as the user's.
const gestureMocks = vi.hoisted(() => ({ trustClicks: false }));
vi.mock("./shared/trusted-event", () => ({
	isTrustedUserEvent: (event: Event) => gestureMocks.trustClicks || event.isTrusted,
}));

// The overlay's shadow root is closed to the page; keep a handle for the tests.
const overlayShadowRoots = new WeakMap<Element, ShadowRoot>();
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
	const root = attachShadow.call(this, init);
	overlayShadowRoots.set(this, root);
	return root;
};

const fontMocks = vi.hoisted(() => ({ add: vi.fn() }));
class MockFontFace {
	constructor(_family: string) {}
	load(): Promise<MockFontFace> { return Promise.resolve(this); }
}
vi.stubGlobal("FontFace", MockFontFace);
Object.defineProperty(document, "fonts", { configurable: true, value: { add: fontMocks.add } });

await import("./annotate-preload");
electronMocks.listeners.get("browser:annotation:pickEvent")?.({}, "picked");

type Bounds = { left: number; top: number; width: number; height: number };

function setMode(enabled: boolean, session?: BrowserAnnotationSession, dictation = false): void {
	const listener = electronMocks.listeners.get("browser:annotation:setMode");
	if (!listener) throw new Error("annotation mode listener was not registered");
	listener({}, { enabled, ...(session ? { session } : {}), ...(dictation ? { dictation } : {}) });
}

/** The run number of the latest dictation the composer started. */
function latestRun(): number {
	return (electronMocks.invoke.mock.calls.findLast(([channel]) => channel === "dictation:start")?.[1] as number) ?? 0;
}

/** Delivers an event as main does: tagged with a run, the latest one by default. */
function emitDictation(event: DictationEvent, run = latestRun()): void {
	for (const listener of [...electronMocks.dictationListeners]) listener({}, { ...event, run });
}

function setElementBounds<T extends Element>(element: T, bounds: Bounds): T {
	Object.defineProperty(element, "getBoundingClientRect", {
		configurable: true,
		value: () => ({
			x: bounds.left,
			y: bounds.top,
			left: bounds.left,
			top: bounds.top,
			right: bounds.left + bounds.width,
			bottom: bounds.top + bounds.height,
			width: bounds.width,
			height: bounds.height,
			toJSON: () => bounds,
		}) as DOMRect,
	});
	return element;
}

/** Reports a click the way main does once Chrome's element picker has caught it. */
function pickElement(element: Element): void {
	element.dispatchEvent(new MouseEvent("picked", { cancelable: true, composed: true }));
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

function pressPage(element: Element): MouseEvent[] {
	const events = ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].map((type) =>
		new MouseEvent(type, { bubbles: true, cancelable: true, composed: true }));
	gestureMocks.trustClicks = true;
	for (const event of events) element.dispatchEvent(event);
	gestureMocks.trustClicks = false;
	return events;
}

const elementPrototypeSpies: Array<{ mockRestore: () => void }> = [];

/** jsdom measures no content, so give the adjustment panel a height to travel to. */
function stubPanelContentHeight(height: number): void {
	elementPrototypeSpies.push(vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(height));
}

function overlayRoot(): ShadowRoot {
	const host = document.querySelector<HTMLDivElement>("[data-ao-annotation-root]");
	const root = host && overlayShadowRoots.get(host);
	if (!root) throw new Error("annotation overlay was not rendered");
	return root;
}

function openAdjust(element: Element): ShadowRoot {
	pickElement(element);
	const root = overlayRoot();
	root.querySelector<HTMLButtonElement>('[data-action="adjust"]')?.click();
	return root;
}

function latestSession(): BrowserAnnotationSession {
	const call = electronMocks.send.mock.calls.findLast(([channel]) => channel === "browser:annotation:state");
	if (!call) throw new Error("annotation state was not emitted");
	return call[1] as BrowserAnnotationSession;
}

describe("annotation adjustment preload", () => {
	beforeEach(() => {
		document.body.innerHTML = "";
		electronMocks.send.mockClear();
		electronMocks.invoke.mockClear();
		setMode(true, createBrowserAnnotationSession(window.location.href));
	});

	afterEach(() => {
		setMode(false);
		document.body.innerHTML = "";
		for (const spy of elementPrototypeSpies.splice(0)) spy.mockRestore();
	});

	it("opens a compact adjust panel with native color controls", async () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "primary";
		button.textContent = "Continue";
		document.body.appendChild(button);

		const root = openAdjust(button);
		const form = root.querySelector<HTMLFormElement>(".composer--adjustment");
		const color = root.querySelector<HTMLInputElement>('[data-property="color"]');
		const styles = root.querySelector("style")?.textContent ?? "";

		expect(form?.style.width).toBe("320px");
		// The card takes the room the element leaves below it — a 768px viewport
		// less the gutter, the gap and the element's bottom — not a fixed ceiling.
		expect(form?.style.maxHeight).toBe(`${window.innerHeight - 14 - 66 - 10}px`);
		expect(color).toHaveAttribute("type", "color");
		expect(styles).toContain(".color-picker::-webkit-color-swatch");
		// Unified chrome: modest radius, equal padding, sans by default; mono only for CSS values.
		expect(styles).toContain("--radius:8px");
		expect(styles).toContain("--pad:8px");
		expect(styles).not.toContain("border-radius:999px");
		expect(styles).not.toContain('font:700 10px "Geist Mono Variable"');
		expect(styles).toContain('font:600 10px/1 "Geist Variable"');
		expect(styles).toMatch(/\.field input,\.field select,\.property-textarea\{[^}]*Geist Variable/);
		expect(styles).toMatch(/\.field input\[data-unit\]\{[^}]*Geist Mono Variable/);
		expect(styles).toContain("button:focus-visible{outline:none;box-shadow:inset");
		// The lock wears the same chrome as the composer's icon buttons.
		expect(styles).toMatch(/\.link-button:not\(:disabled\):hover,\.link-button--active\{background:var\(--muted\);color:var\(--fg\)\}/);
		expect(styles).toMatch(/\.link-button:not\(:disabled\):active\{transform:scale\(0\.98\)\}/);
		// One grid for every row: two field boxes and a trailing action cell, so
		// fields, values and link buttons all land on the same edges.
		expect(styles).toMatch(/\.panel-row\{[^}]*grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\) var\(--control\)/);
		expect(styles).toMatch(/\.field\{[^}]*grid-template-columns:40px minmax\(0,1fr\) auto/);
		expect(styles).toContain(".field--wide{grid-column:span 2}");
		// Narrow card (slim browser pane, 200% zoom) stacks the pair instead of
		// clipping the label, the value and the swatch into one row.
		expect(styles).toContain("container-type:inline-size");
		expect(styles).toContain("@container (max-width:296px)");
		expect(styles).toMatch(/@container \(max-width:296px\)\{\s*\.panel-row\{grid-template-columns:minmax\(0,1fr\) auto\}/);
		// The query measures the card's *content* box, so a threshold that only
		// just clears the 320 card (318 minus the borders) can never be met: the
		// paired layout would be dead code and every palette would stack tall.
		expect(Number(styles.match(/@container \(max-width:(\d+)px\)/)?.[1])).toBeLessThan(320 - 2);
		// The panel scrolls without a scrollbar, so the overflowed edge fades.
		expect(styles).toMatch(/\.adjustment-panel\[data-cue~="bottom"\]::after\{opacity:1\}/);
		expect(styles).toMatch(/\.adjustment-panel\[data-cue~="top"\]::before\{opacity:1\}/);
		expect(styles).toMatch(/\.composer--adjustment \.composer-note\{[^}]*padding:4px 0 0/);
		expect(styles).toMatch(/\.composer\{[^}]*border-radius:16px/);
		// The comment and adjustment composers are the same box: switching modes
		// must not resize the card out from under the row (that read as a jerk).
		expect(styles).toContain(".composer--adjustment{display:flex;flex-direction:column;padding:var(--pad) 0}");
		expect(styles).toMatch(/\.composer--comment\{padding:var\(--pad\) 10px\}/);
		expect(styles).not.toMatch(/\.composer--adjustment\{[^}]*border-radius:var\(--radius\)/);
		expect(styles).not.toMatch(/\.composer--adjustment \.composer-input-row\{[^}]*background:var\(--muted\)/);
		expect(styles).toContain(".adjust-button:not(:disabled):active{transform:scale(0.98)}");
		// A changed field swaps its label for its reset, in place.
		expect(styles).toMatch(/\.field-reset\{[^}]*position:absolute/);
		expect(styles).toMatch(/\.field:has\(\.field-reset--on\):hover \.field-reset/);
		// Labels are chrome: dragging across them must not start a selection.
		expect(styles).toContain(".element-header,.field-label,.panel-section summary{");
		expect(styles).toMatch(/\.element-header,\.field-label,\.panel-section summary\{[^}]*user-select:none/);
		expect(root.querySelector("[data-adjustment-panel]")).not.toBeNull();
		const widthInput = root.querySelector<HTMLInputElement>('[data-property="width"]');
		const field = widthInput?.closest(".field");
		const resetButton = field?.querySelector(".field-reset");
		expect(field).not.toBeNull();
		expect(resetButton).not.toBeNull();
		// Untouched fields keep their reset out of the tab order.
		expect(resetButton).toHaveAttribute("tabindex", "-1");
		// The panel unfurls from the row of controls: its height and the card's top
		// are driven from one animated value, so the edge the card shares with the
		// element cannot shear while it travels.
		expect(motionMocks.animate).toHaveBeenCalledWith(
			0,
			expect.any(Number),
			expect.objectContaining({ duration: MOTION_S.slow, ease: [...EASE_OUT], type: "tween" }),
		);
		// The flipped layout belongs to the adjustment panel: the comment composer
		// keeps its own padding when it sits above the element too.
		expect(styles).toContain(".composer--adjustment.composer--above{flex-direction:column-reverse}");
		// No bare rule: an unscoped one would restyle the comment composer too.
		expect(styles).not.toMatch(/(?:^|[};])\.composer--above\{/);
		expect(styles).not.toMatch(/\.adjustment-scroll\{[^}]*max-height:/);

		motionMocks.animate.mockClear();
		root.querySelector<HTMLButtonElement>('[data-action="adjust"]')?.click();
		await vi.waitFor(() => {
			expect(root.querySelector(".composer--comment")).not.toBeNull();
		});
		expect(motionMocks.animate).toHaveBeenCalledWith(
			expect.any(Number),
			0,
			expect.objectContaining({ duration: MOTION_S.moderate, ease: [...EASE_OUT] }),
		);
		expect(root.querySelector(".composer--comment")).not.toBeNull();
		expect(root.querySelector("[data-adjustment-panel]")).toBeNull();
	});

	it("picks the side the panel opens on before it grows, and holds that edge", async () => {
		// Near the bottom of the viewport the panel cannot open downwards, so the
		// card has to flip above the element — decided from the panel's final size
		// rather than from whatever height it happens to be mid-animation.
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 640, width: 140, height: 36 });
		button.id = "low-anchor";
		button.textContent = "Continue";
		document.body.appendChild(button);
		stubPanelContentHeight(300);

		const root = openAdjust(button);
		const form = root.querySelector<HTMLFormElement>(".composer")!;
		const panel = root.querySelector<HTMLElement>("[data-adjustment-panel]")!;
		const [from, to] = motionMocks.animate.mock.calls.at(-1) as unknown as [number, number];

		expect(from).toBe(0);
		expect(to).toBe(300);
		expect(form.classList.contains("composer--above")).toBe(true);
		// jsdom reports zero-sized boxes, so the card is the panel's height alone and
		// its bottom lands one gap above the element's top edge (640 - 10).
		expect(Number.parseFloat(form.style.top) + 300).toBeCloseTo(630, 1);
		expect(panel.style.height).toBe("300px");

		// Replaying the collapse keeps the card on that edge: the top only travels
		// between the two ends, never jumping to the other side of the element.
		root.querySelector<HTMLButtonElement>('[data-action="adjust"]')?.click();
		const [closeFrom, closeTo, closeOptions] = motionMocks.animate.mock.calls.at(-1) as [
			number,
			number,
			{ onUpdate?: (height: number) => void },
		];
		expect(closeFrom).toBe(300);
		expect(closeTo).toBe(0);
		const topAt = (height: number): number => {
			closeOptions.onUpdate?.(height);
			return Number.parseFloat(form.style.top);
		};
		const start = topAt(300);
		const end = topAt(0);
		// Collapsing returns the composer below the element (bottom + gap)...
		expect(end).toBeCloseTo(686, 1);
		expect(start).not.toBeCloseTo(end, 1);
		// ...and travels there in step with the panel rather than re-deriving the
		// card's edge from each intermediate height.
		expect(topAt(150)).toBeCloseTo((start + end) / 2, 0);
		await vi.waitFor(() => expect(root.querySelector(".composer--comment")).not.toBeNull());
	});

	it("keeps the end of a capped panel inside the card's edge", async () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 640, width: 140, height: 36 });
		button.id = "capped-panel";
		button.textContent = "Continue";
		document.body.appendChild(button);
		stubPanelContentHeight(900);

		const root = openAdjust(button);
		const inner = root.querySelector<HTMLElement>(".adjustment-panel-inner")!;
		const scroll = root.querySelector<HTMLElement>(".adjustment-scroll")!;

		// The inner is offset from the panel by the divider gap, so a plain 100%
		// sizes it past the panel's edge and the end of the scroll clips the last
		// row instead of showing it with the panel's own padding.
		await vi.waitFor(() => {
			expect(inner.style.height).toBe("calc(100% - var(--panel-chrome))");
		});
		// Opened upwards, the rows nearest the input row are the ones the grow-in
		// animation left on screen, so a scrollable panel keeps that view.
		expect(scroll.scrollTop).toBe(900);
	});

	it("animates spacing accordions open and closed", async () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		document.body.appendChild(button);
		const root = openAdjust(button);
		const margin = root.querySelector<HTMLDetailsElement>('.panel-section:not([open])');
		const panel = root.querySelector<HTMLElement>("[data-adjustment-panel]")!;
		expect(margin).not.toBeNull();

		motionMocks.animate.mockClear();
		margin?.querySelector("summary")?.click();
		await vi.waitFor(() => expect(motionMocks.animate).toHaveBeenCalled());
		// The group and the panel travel in one motion, so the rows never slide
		// inside a card that has not resized yet.
		expect(motionMocks.animate).toHaveBeenCalledWith(
			0,
			expect.any(Number),
			expect.objectContaining({ duration: MOTION_S.moderate, ease: [...EASE_OUT], type: "tween" }),
		);
		await vi.waitFor(() => expect(panel.style.height).not.toBe("0px"));

		motionMocks.animate.mockClear();
		margin?.querySelector("summary")?.click();
		await vi.waitFor(() => expect(motionMocks.animate).toHaveBeenCalled());
		expect(motionMocks.animate).toHaveBeenCalledWith(
			expect.any(Number),
			0,
			expect.objectContaining({ duration: MOTION_S.moderate, ease: [...EASE_OUT] }),
		);
	});

	it("applies a picked text color live to the element that paints nested text", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "nested-label";
		const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const label = document.createElement("span");
		label.textContent = "Continue";
		button.append(icon, label);
		document.body.appendChild(button);

		const root = openAdjust(button);
		const color = root.querySelector<HTMLInputElement>('[data-property="color"]')!;
		color.value = "#e34b63";
		color.dispatchEvent(new Event("input", { bubbles: true }));

		expect(label.style.getPropertyValue("color")).toBe("rgb(227, 75, 99)");
		expect(label.style.getPropertyPriority("color")).toBe("important");
		expect(root.querySelector(".color-value")?.textContent).toBe("#E34B63");
		expect(latestSession().draft?.adjustments).toContainEqual(expect.objectContaining({
			property: "color",
			value: "#e34b63",
		}));
	});

	it("keeps every field's visible label inside its accessible name", () => {
		// Compact in-field labels must stay part of the control's name (WCAG 2.5.3),
		// and each one has to be specific enough to tell sibling fields apart.
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "naming";
		button.textContent = "Continue";
		document.body.appendChild(button);

		const root = openAdjust(button);
		const fields = Array.from(root.querySelectorAll<HTMLElement>("[data-field]"));
		expect(fields.length).toBeGreaterThan(8);
		const visibleLabels = fields.map((field) => field.querySelector<HTMLElement>(".field-label")?.textContent?.trim() ?? "");
		for (const [index, field] of fields.entries()) {
			const name = field.querySelector<HTMLElement>("[data-property]")?.getAttribute("aria-label") ?? "";
			expect(visibleLabels[index].length).toBeGreaterThan(0);
			expect(name.toLowerCase()).toContain(visibleLabels[index].toLowerCase());
		}
	});

	it("edits only the direct text node and preserves nested markup", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "safe-text";
		const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		icon.appendChild(path);
		const label = document.createElement("span");
		label.textContent = "Continue";
		button.append(icon, label);
		document.body.appendChild(button);

		const root = openAdjust(button);
		const text = root.querySelector<HTMLTextAreaElement>('[data-property="textContent"]')!;
		text.value = "Launch";
		text.dispatchEvent(new Event("input", { bubbles: true }));

		expect(label.textContent).toBe("Launch");
		expect(button.querySelector("svg path")).toBe(path);

		text.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		expect(label.textContent).toBe("Continue");
		expect(button.querySelector("svg path")).toBe(path);
	});

	it("does not offer text editing for logos and non-text elements", () => {
		const image = setElementBounds(document.createElement("img"), { left: 20, top: 30, width: 80, height: 80 });
		image.id = "logo";
		document.body.appendChild(image);

		const root = openAdjust(image);

		expect(root.querySelector('[data-property="textContent"]')).toBeNull();
		expect(root.querySelector('[data-property="color"]')).toBeNull();
		expect(root.querySelector<HTMLInputElement>('[data-property="backgroundColor"]')).toHaveAttribute("type", "color");
	});

	it("keeps the inspector anchored while target dimensions change", () => {
		const bounds = { left: 620, top: 180, width: 160, height: 44 };
		const button = document.createElement("button");
		button.id = "resizable";
		button.textContent = "Resize me";
		Object.defineProperty(button, "getBoundingClientRect", {
			configurable: true,
			value: () => ({
				x: bounds.left,
				y: bounds.top,
				left: bounds.left,
				top: bounds.top,
				right: bounds.left + bounds.width,
				bottom: bounds.top + bounds.height,
				width: bounds.width,
				height: bounds.height,
				toJSON: () => ({}),
			}) as DOMRect,
		});
		document.body.appendChild(button);

		const root = openAdjust(button);
		const form = root.querySelector<HTMLFormElement>(".composer--adjustment")!;
		const width = root.querySelector<HTMLInputElement>('[data-property="width"]')!;
		const initialPosition = { left: form.style.left, top: form.style.top };

		bounds.left = 80;
		bounds.top = 500;
		width.value = "10";
		width.dispatchEvent(new Event("input", { bubbles: true }));
		width.value = "70";
		width.dispatchEvent(new Event("input", { bubbles: true }));

		expect(form.style.left).toBe(initialPosition.left);
		expect(form.style.top).toBe(initialPosition.top);
		expect(button.style.getPropertyValue("width")).toBe("70px");
	});

	it("normalizes leading zeroes before storing pixel adjustments", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "normalized-size";
		button.textContent = "Resize me";
		document.body.appendChild(button);

		const root = openAdjust(button);
		const width = root.querySelector<HTMLInputElement>('[data-property="width"]')!;
		width.value = "089";
		width.dispatchEvent(new Event("input", { bubbles: true }));
		width.dispatchEvent(new Event("change", { bubbles: true }));

		expect(width.value).toBe("89");
		expect(button.style.getPropertyValue("width")).toBe("89px");
		expect(latestSession().draft?.adjustments).toContainEqual(expect.objectContaining({
			property: "width",
			value: "89px",
		}));
	});

	it("uses a concentric comment composer aligned on one row without a separate actions row", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "comment-row";
		button.textContent = "Continue";
		document.body.appendChild(button);

		pickElement(button);
		const root = overlayRoot();
		const form = root.querySelector<HTMLFormElement>(".composer--comment");
		const row = root.querySelector<HTMLElement>(".composer-input-row");
		const styles = root.querySelector("style")?.textContent ?? "";

		expect(form).not.toBeNull();
		expect(root.querySelector(".composer-actions")).toBeNull();
		expect(root.querySelector(".cancel-button")).toBeNull();
		expect(root.querySelector(".send-button")).toBeNull();
		expect(styles).toContain("border-radius:16px");
		expect(styles).toContain(".adjust-button{");
		expect(styles).toMatch(/\.adjust-button\{[^}]*border-radius:var\(--radius\)/);
		expect(styles).toContain("--radius:8px");
		expect(styles).toContain(".composer-input-row{display:flex;min-width:0;align-items:flex-start");
		expect(styles).toMatch(/\.adjust-button\{[^}]*align-self:flex-start/);
		expect(row?.querySelector(".adjust-button")).not.toBeNull();
		expect(row?.querySelector(".composer-note")).not.toBeNull();
		expect(row?.querySelector(".adjust-button svg")?.innerHTML).toContain("M12 22a1 1 0 0 1 0-20 10 9");
		const add = row?.querySelector<HTMLButtonElement>('[data-action="add"]');
		expect(add).not.toBeNull();
		expect(row?.lastElementChild).toBe(add);
		expect(add?.disabled).toBe(true);
		expect(add?.querySelector("svg")?.innerHTML).toContain("M12 19V5m-7 7 7-7 7 7");
		// Same 28px ghost box as the palette control, not a filled primary button.
		expect(styles).toMatch(/\.add-button\{[^}]*background:transparent/);
		expect(styles).toMatch(/\.add-button\{[^}]*align-self:flex-start/);
	});

	it("adds an annotation from the trailing add control instead of Enter", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "add-control";
		button.textContent = "Continue";
		document.body.appendChild(button);

		pickElement(button);
		const root = overlayRoot();
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		const add = root.querySelector<HTMLButtonElement>('[data-action="add"]')!;

		textarea.value = "  Raise this  above\n\n\tthe fold  ";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		expect(add.disabled).toBe(false);

		add.click();

		const session = latestSession();
		expect(session.annotations).toHaveLength(1);
		expect(session.annotations[0]?.body).toBe("  Raise this  above\n\n\tthe fold  ");
		expect(session.draft).toBeUndefined();
		expect(overlayRoot().querySelector(".composer")).toBeNull();
	});

	it("keeps the add control live for an adjustment with no note", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "adjust-add-control";
		button.textContent = "Continue";
		document.body.appendChild(button);

		const root = openAdjust(button);
		const add = root.querySelector<HTMLButtonElement>('[data-action="add"]')!;
		expect(add.disabled).toBe(true);

		const background = root.querySelector<HTMLInputElement>('[data-property="backgroundColor"]')!;
		background.value = "#e34b63";
		background.dispatchEvent(new Event("input", { bubbles: true }));
		expect(add.disabled).toBe(false);

		add.click();

		const session = latestSession();
		expect(session.annotations).toHaveLength(1);
		expect(session.annotations[0]?.kind).toBe("adjustment");
		expect(session.draft).toBeUndefined();
	});

	it("discards an open comment when clicking outside the composer", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "outside-dismiss";
		button.textContent = "Continue";
		document.body.appendChild(button);

		pickElement(button);
		expect(latestSession().draft).toBeDefined();

		pressPage(document.body);
		expect(latestSession().draft).toBeUndefined();
		expect(overlayRoot().querySelector(".composer")).toBeNull();
	});

	it("keeps the selection the same size as the element", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "selected-box";
		button.textContent = "Continue";
		document.body.appendChild(button);

		pickElement(button);
		const highlight = overlayRoot().querySelector<HTMLElement>(".selected");
		expect(highlight?.hidden).toBe(false);
		expect(highlight?.style.left).toBe("20px");
		expect(highlight?.style.top).toBe("30px");
		expect(highlight?.style.width).toBe("140px");
		expect(highlight?.style.height).toBe("36px");
	});

	it("clears open selection when re-entering annotation mode but keeps batch markers", () => {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = "persist-batch";
		button.textContent = "Continue";
		document.body.appendChild(button);

		pickElement(button);
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "keep this in the batch";
		note.dispatchEvent(new Event("input", { bubbles: true }));
		note.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(latestSession().annotations).toHaveLength(1);
		expect(latestSession().draft).toBeUndefined();
		expect(overlayRoot().querySelectorAll(".marker")).toHaveLength(1);

		pickElement(button);
		expect(overlayRoot().querySelector(".composer")).not.toBeNull();
		expect(latestSession().draft).toBeDefined();

		// Main strips draft synchronously on disable, then re-sends the batch.
		const leaving = structuredClone(latestSession());
		delete leaving.draft;
		setMode(false, leaving);
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();

		setMode(true, leaving);

		expect(overlayRoot().querySelector(".composer")).toBeNull();
		expect(latestSession().draft).toBeUndefined();
		expect(latestSession().annotations).toHaveLength(1);
		expect(overlayRoot().querySelectorAll(".marker")).toHaveLength(1);
	});

	it("names an element apart from the words in it", () => {
		const link = setElementBounds(document.createElement("a"), { left: 10, top: 10, width: 80, height: 20 });
		link.textContent = "Pricing";
		document.body.appendChild(link);

		const root = openAdjust(link);

		expect(root.querySelector(".element-kind")?.textContent).toBe("Link");
		expect(root.querySelector(".element-text")?.textContent).toBe("Pricing");
	});

	it("keeps a plain box's label distinct from its text", () => {
		const box = setElementBounds(document.createElement("div"), { left: 10, top: 10, width: 120, height: 40 });
		box.textContent = "Welcome back";
		document.body.appendChild(box);

		const root = openAdjust(box);

		expect(root.querySelector(".element-kind")?.textContent).toBe("Box");
		expect(root.querySelector(".element-text")?.textContent).toBe("Welcome back");
	});

	it("keeps presses and focus changes from the page while a comment is open", () => {
		const seen: string[] = [];
		const record = (event: Event) => seen.push(event.type);
		for (const type of ["pointerdown", "mousedown", "click", "focusin"]) document.addEventListener(type, record, true);
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 40, width: 80, height: 30 });
		document.body.appendChild(button);

		pickElement(button);
		button.dispatchEvent(new FocusEvent("focusin", { bubbles: true, composed: true }));
		button.click();
		expect(latestSession().draft).toBeDefined();
		expect(seen).toEqual(["click"]);

		expect(pressPage(button).every((event) => event.defaultPrevented)).toBe(true);
		expect(latestSession().draft).toBeUndefined();
		expect(seen).toEqual(["click"]);

		pressPage(button);
		expect(seen).toEqual(["click", "pointerdown", "mousedown", "click"]);
		for (const type of ["pointerdown", "mousedown", "click", "focusin"]) document.removeEventListener(type, record, true);
	});

	it("picks one part of a component and finds it again for a saved comment", () => {
		const component = setElementBounds(document.createElement("div"), { left: 0, top: 0, width: 300, height: 60 });
		component.id = "pair";
		component.attachShadow({ mode: "open" }).innerHTML = '<button class="a"><svg></svg></button><button class="b"><svg></svg></button>';
		document.body.appendChild(component);
		const [, second] = Array.from(component.shadowRoot!.querySelectorAll("button"));
		setElementBounds(second!, { left: 120, top: 10, width: 90, height: 40 });

		pickElement(second!.querySelector("svg")!);
		const target = latestSession().draft!.target;
		expect(target.context).toMatchObject({ tag: "button", selector: "div#pair >>> button.b:nth-of-type(2)" });

		const session = createBrowserAnnotationSession(window.location.href);
		session.annotations = [{ id: "one", number: 1, kind: "comment", body: "this one", target: structuredClone(target), adjustments: [], createdAt: "", updatedAt: "" }];
		setMode(false);
		setMode(true, session);
		const marker = overlayRoot().querySelector<HTMLElement>(".marker");
		expect(marker?.style.left).toBe("201px");
	});

	it("keeps the outline on its element when the page moves it", async () => {
		const header = setElementBounds(document.createElement("header"), { left: 0, top: 12, width: 320, height: 40 });
		header.textContent = "Stay";
		document.body.appendChild(header);
		pickElement(header);

		const host = document.querySelector<HTMLElement>("[data-ao-annotation-root]");
		if (!host) throw new Error("annotation overlay was not rendered");
		// A transformed document makes the fixed overlay scroll with the page.
		// The element itself is still at the top of the viewport.
		setElementBounds(host, { left: 0, top: -240, width: 800, height: 4000 });
		await nextFrame();

		const box = overlayRoot().querySelector<HTMLElement>(".selected");
		expect(box?.style.top).toBe("252px");

		setElementBounds(header, { left: 0, top: 12, width: 320, height: 40 });
		await nextFrame();
		expect(box?.style.top).toBe("252px");

		setElementBounds(header, { left: 0, top: 180, width: 320, height: 40 });
		await nextFrame();
		expect(box?.style.top).toBe("420px");

		// Scrolling the element off the top must take the outline with it.
		setElementBounds(header, { left: 0, top: -48, width: 320, height: 40 });
		await nextFrame();
		expect(box?.style.top).toBe("192px");
		expect(box?.style.width).toBe("320px");
		expect(box?.style.height).toBe("40px");
	});

	it("copies a screenshot to the clipboard instead of adding it to the batch", async () => {
		electronMocks.invoke.mockResolvedValue(true);
		const listener = electronMocks.listeners.get("browser:annotation:action");
		if (!listener) throw new Error("annotation action listener was not registered");
		listener({}, "capture");

		await vi.waitFor(() => {
			expect(overlayRoot().querySelector<HTMLElement>(".notice")?.hidden).toBe(false);
		});
		expect(electronMocks.invoke).toHaveBeenCalledWith("browser:annotation:capture");
		expect(overlayRoot().querySelector<HTMLElement>(".notice")?.textContent).toBe(
			"Screenshot copied to clipboard",
		);
		// Nothing joins the annotation batch, so no session state is emitted.
		expect(electronMocks.send.mock.calls.some(([channel]) => channel === "browser:annotation:state")).toBe(false);
	});

	it("keeps the screenshot notice hidden when the clipboard copy fails", async () => {
		electronMocks.invoke.mockResolvedValue(false);
		const listener = electronMocks.listeners.get("browser:annotation:action");
		if (!listener) throw new Error("annotation action listener was not registered");
		listener({}, "capture");

		await vi.waitFor(() => {
			expect(electronMocks.invoke).toHaveBeenCalledWith("browser:annotation:capture");
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(overlayRoot().querySelector<HTMLElement>(".notice")?.hidden).toBe(true);
		expect(electronMocks.send.mock.calls.some(([channel]) => channel === "browser:annotation:state")).toBe(false);
	});
});

describe("annotation composer dictation", () => {
	function openComment(id: string): ShadowRoot {
		const button = setElementBounds(document.createElement("button"), { left: 20, top: 30, width: 140, height: 36 });
		button.id = id;
		button.textContent = "Continue";
		document.body.appendChild(button);
		pickElement(button);
		return overlayRoot();
	}

	beforeEach(() => {
		document.body.innerHTML = "";
		electronMocks.send.mockClear();
		electronMocks.invoke.mockClear();
		// Main starts the run unless a test says otherwise.
		electronMocks.invoke.mockImplementation(async (channel: string) => channel === "dictation:start");
		vi.stubGlobal("requestAnimationFrame", () => 0);
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
		gestureMocks.trustClicks = true;
	});

	afterEach(() => {
		gestureMocks.trustClicks = false;
		setMode(false);
		document.body.innerHTML = "";
		vi.unstubAllGlobals();
		vi.stubGlobal("FontFace", MockFontFace);
	});

	it("offers the mic only when the shell allows dictation", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href));
		expect(openComment("no-dictation").querySelector('[data-action="dictate"]')).toBeNull();
		setMode(false);

		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const row = openComment("with-dictation").querySelector<HTMLElement>(".composer-input-row");
		const mic = row?.querySelector<HTMLButtonElement>('[data-action="dictate"]');
		expect(mic?.getAttribute("aria-label")).toBe("Dictate");
		// The add control stays the trailing one.
		expect(mic?.nextElementSibling).toBe(row?.querySelector('[data-action="add"]'));
	});

	it("does not let the page's scripts start the microphone or read the comment", () => {
		gestureMocks.trustClicks = false;
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-untrusted");
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;

		// What a page script can do: a synthetic click on the control.
		mic.click();
		mic.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

		expect(electronMocks.invoke).not.toHaveBeenCalledWith("dictation:start", expect.anything());
		expect(mic.getAttribute("aria-pressed")).toBe("false");
		expect(document.querySelector("[data-ao-annotation-root]")?.shadowRoot).toBeNull();
	});

	it("streams the transcript into the comment at the caret and keeps it when done", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-text");
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		textarea.value = "Make this later";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		// The caret sits before "later", inside the comment.
		textarea.setSelectionRange(10, 10);
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;

		mic.click();
		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:start", expect.any(Number), { onDeviceOnly: true });
		expect(mic.getAttribute("aria-pressed")).toBe("true");
		emitDictation({ type: "listening" });
		expect(mic.querySelectorAll(".dictation-bar")).toHaveLength(11);

		emitDictation({ type: "text", text: "bigger" });
		expect(textarea.value).toBe("Make this bigger later");
		emitDictation({ type: "text", text: "bigger and bold" });
		expect(textarea.value).toBe("Make this bigger and bold later");
		expect(latestSession().draft?.body).toBe("Make this bigger and bold later");

		mic.click();
		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:stop");
		emitDictation({ type: "end", text: "bigger and bolder" });
		expect(textarea.value).toBe("Make this bigger and bolder later");
		expect(mic.getAttribute("aria-pressed")).toBe("false");
		expect(root.querySelector<HTMLButtonElement>('[data-action="add"]')?.disabled).toBe(false);
	});

	it.each([
		["the helper finishes", () => emitDictation({ type: "end", text: "done" })],
		["the user types", (root: ShadowRoot) => {
			const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
			textarea.value = "typed";
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		}],
		["the composer closes", (root: ShadowRoot) => {
			root.querySelector<HTMLTextAreaElement>(".composer-note")!
				.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		}],
		["another surface takes the mic", () => emitDictation({ type: "superseded" })],
	])("stops the level meter when %s while listening", (_name, finish) => {
		const cancelFrame = vi.fn();
		vi.stubGlobal("requestAnimationFrame", () => 42);
		vi.stubGlobal("cancelAnimationFrame", cancelFrame);
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-meter");
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();
		emitDictation({ type: "listening" });
		// The run and its meter each listen.
		expect(electronMocks.dictationListeners.size).toBe(2);

		finish(root);

		expect(cancelFrame).toHaveBeenCalledWith(42);
		expect(electronMocks.dictationListeners.size).toBe(0);
	});

	it("finishes dictating, with the final wording, when its tab is hidden", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-hidden");
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();
		emitDictation({ type: "listening" });
		emitDictation({ type: "text", text: "Keep this" });

		electronMocks.listeners.get("browser:annotation:stopDictation")?.({});

		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:stop");
		expect(electronMocks.invoke).not.toHaveBeenCalledWith("dictation:cancel");
		emitDictation({ type: "end", text: "Keep this one" });
		expect(root.querySelector<HTMLTextAreaElement>(".composer-note")?.value).toBe("Keep this one");
		expect(root.querySelector('[data-action="dictate"]')?.getAttribute("aria-pressed")).toBe("false");
	});

	it("lets go of the mic control when main refuses to start", async () => {
		electronMocks.invoke.mockImplementation(async () => false);
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-refused");
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;

		mic.click();

		await vi.waitFor(() => expect(mic.getAttribute("aria-pressed")).toBe("false"));
		// Escape closes the comment again rather than trying to finish a dictation.
		root.querySelector<HTMLTextAreaElement>(".composer-note")!
			.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		expect(overlayRoot().querySelector(".composer")).toBeNull();
	});

	it("re-fits the note when the mic control widens", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-refit");
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;
		mic.click();
		// The narrower note now wraps to two lines.
		stubPanelContentHeight(44);
		const widened = new Event("transitionend");
		Object.defineProperty(widened, "propertyName", { value: "width" });

		mic.dispatchEvent(widened);

		expect(textarea.style.height).toBe("44px");
		for (const spy of elementPrototypeSpies.splice(0)) spy.mockRestore();
	});

	it("adds a space before the words when they would run into the text before them", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-prefix");
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		textarea.value = "Make this";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.setSelectionRange(9, 9);
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();

		emitDictation({ type: "end", text: "bigger" });

		expect(textarea.value).toBe("Make this bigger");
	});

	it.each([
		["Hello ()", 7, "Hello (world)"],
		["Say it.", 6, "Say it world."],
		["Done, ok", 4, "Done world, ok"],
		["[]", 1, "[world]"],
		['Change the label to "Start"', 20, 'Change the label to world "Start"'],
		['Say ""', 5, 'Say "world"'],
	])("does not space the words from punctuation around them in %j", (value, caret, expected) => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-punctuation");
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		textarea.value = value;
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.setSelectionRange(caret, caret);
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();

		emitDictation({ type: "end", text: "world" });

		expect(textarea.value).toBe(expected);
	});

	it("keeps the selected text when the run ends without words", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-empty");
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		textarea.value = "Make this red";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.setSelectionRange(10, 13);
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();

		emitDictation({ type: "end", text: "" });

		expect(textarea.value).toBe("Make this red");
		expect(latestSession().draft?.body).toBe("Make this red");
		expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([10, 13]);
	});

	it("ignores a late event from an earlier run", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-stale");
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		mic.click();
		const first = latestRun();
		// Typing ends the first run; the user starts another straight away.
		textarea.value = "typed";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		mic.click();
		expect(latestRun()).not.toBe(first);

		emitDictation({ type: "superseded" }, first);
		emitDictation({ type: "end", text: "stale" }, first);

		expect(mic.getAttribute("aria-pressed")).toBe("true");
		expect(textarea.value).toBe("typed");
		emitDictation({ type: "text", text: "fresh" });
		expect(textarea.value).toBe("typed fresh");
	});

	it("stops at once, keeping the words, on Escape while already finishing", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-stalled");
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;
		mic.click();
		emitDictation({ type: "text", text: "Almost there" });
		const escape = () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		escape();
		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:stop");

		// The recognizer never sends its final wording.
		escape();

		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:cancel");
		expect(mic.getAttribute("aria-pressed")).toBe("false");
		expect(textarea.value).toBe("Almost there");
		// The next Escape closes the comment as usual.
		escape();
		expect(overlayRoot().querySelector(".composer")).toBeNull();
	});

	it("keeps one accessible name and reports dictating through aria-pressed", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const mic = openComment("dictate-name").querySelector<HTMLButtonElement>('[data-action="dictate"]')!;

		mic.click();

		expect(mic.getAttribute("aria-label")).toBe("Dictate");
		expect(mic.getAttribute("aria-pressed")).toBe("true");
		expect(mic.title).toBe("Finish dictation");
	});

	it("finishes dictation on Escape instead of closing the composer", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-escape");
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;

		textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:stop");
		expect(overlayRoot().querySelector(".composer")).not.toBeNull();
	});

	it("hands the comment back to the keyboard when the user types", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-type");
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();
		emitDictation({ type: "text", text: "hello" });
		const textarea = root.querySelector<HTMLTextAreaElement>(".composer-note")!;

		textarea.value = "hello there";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:cancel");
		emitDictation({ type: "text", text: "overwritten" });
		expect(textarea.value).toBe("hello there");
	});

	it("cancels a running dictation when the composer closes", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-close");
		root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!.click();
		emitDictation({ type: "text", text: "Tighten the spacing" });

		root.querySelector<HTMLTextAreaElement>(".composer-note")!
			.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

		expect(electronMocks.invoke).toHaveBeenCalledWith("dictation:cancel");
		expect(latestSession().annotations[0]?.body).toBe("Tighten the spacing");
	});

	it("shows the helper's error and ends the run", () => {
		setMode(true, createBrowserAnnotationSession(window.location.href), true);
		const root = openComment("dictate-error");
		const mic = root.querySelector<HTMLButtonElement>('[data-action="dictate"]')!;
		mic.click();

		emitDictation({ type: "error", message: "Microphone access is off." });

		expect(mic.getAttribute("aria-pressed")).toBe("false");
		const notice = root.querySelector<HTMLElement>(".notice");
		expect(notice?.hidden).toBe(false);
		expect(notice?.textContent).toBe("Microphone access is off.");
	});
});

describe("annotation on an agent tab's viewer", () => {
	const page = { url: "https://agent.example/a", title: "Agent page" };
	const context = {
		url: page.url,
		title: page.title,
		tag: "button",
		id: "save",
		classes: [],
		selector: "button#save",
		size: { width: 80, height: 30 },
		rect: { x: 10, y: 20, width: 80, height: 30 },
		visibleText: "Save",
		computedStyle: {},
	};
	let requests: Array<Record<string, unknown>> = [];
	let located: unknown = { x: 110, y: 220, width: 80, height: 30 };
	let locator: string | undefined;
	let holdLocate: ((selectors: string[], answer: () => void) => void) | undefined;
	const spies: Array<{ mockRestore: () => void }> = [];

	function fromViewer(data: Record<string, unknown>): void {
		window.dispatchEvent(new MessageEvent("message", { data, source: window }));
	}

	function setRemoteMode(enabled: boolean): void {
		const listener = electronMocks.listeners.get("browser:annotation:setMode");
		if (!listener) throw new Error("annotation mode listener was not registered");
		listener({}, { enabled, remote: true });
	}

	beforeEach(() => {
		document.body.innerHTML = '<canvas id="c"></canvas>';
		document.documentElement.dataset.aoAnnotate = "1";
		requests = [];
		locator = '[["button#save"]]';
		located = { x: 110, y: 220, width: 80, height: 30 };
		// jsdom lays nothing out: a stand-in's box is where its fixed style puts it.
		spies.push(vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const [x, y, width, height] = [this.style.left, this.style.top, this.style.width, this.style.height].map((v) => Number.parseFloat(v) || 0);
			return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
		}));
		// The viewer, in the page's world: it answers what the preload posts.
		spies.push(vi.spyOn(window, "postMessage").mockImplementation(((data: unknown) => {
			const request = data as Record<string, unknown>;
			if (typeof request?.aoAnnotate !== "string") return;
			requests.push(request);
			const answer =
				request.aoAnnotate === "inspect"
					? { context, locator, rect: { x: 100, y: 200, width: 80, height: 30 } }
					: { rects: (request.selectors as string[]).map(() => located) };
			const reply = () => queueMicrotask(() => fromViewer({ aoAnnotateReply: request.id, page, ...answer }));
			if (holdLocate && request.aoAnnotate === "locate") holdLocate(request.selectors as string[], reply);
			else reply();
		}) as typeof window.postMessage));
		fromViewer({ aoAnnotatePage: page });
		electronMocks.send.mockClear();
		holdLocate = undefined;
		setRemoteMode(true);
	});

	afterEach(() => {
		setRemoteMode(false);
		for (const spy of spies.splice(0)) spy.mockRestore();
		delete document.documentElement.dataset.aoAnnotate;
		document.body.innerHTML = "";
	});

	it("picks the agent's element through the viewer and annotates the agent's page", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer")).not.toBeNull());
		expect(requests[0]).toMatchObject({ aoAnnotate: "inspect", x: 130, y: 215 });
		const session = latestSession();
		expect(session.page.url).toBe(page.url);
		expect(session.draft?.target.context).toMatchObject({ selector: "button#save", visibleText: "Save" });
		// Adjusting would restyle the stand-in, not the agent's page.
		expect(overlayRoot().querySelector('[data-action="adjust"]')).toBeNull();
	});

	it("lets the viewer dismiss an alert without picking the element underneath", () => {
		const alert = document.createElement("div");
		alert.setAttribute("role", "alert");
		const dismiss = document.createElement("button");
		dismiss.onclick = () => alert.remove();
		alert.append(dismiss);
		document.body.append(alert);
		dismiss.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
		dismiss.click();
		expect(alert.isConnected).toBe(false);
		expect(requests).toEqual([]);
	});

	it("keeps presses from reaching the agent's page while annotating", () => {
		const canvas = document.getElementById("c")!;
		const pressed = vi.fn();
		canvas.addEventListener("mousedown", pressed);
		canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
		expect(pressed).not.toHaveBeenCalled();
		setRemoteMode(false);
		canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
		expect(pressed).toHaveBeenCalledTimes(1);
	});

	it("moves an annotation's marker with its element as the agent's page scrolls", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Make this primary";
		note.dispatchEvent(new Event("input"));
		overlayRoot().querySelector<HTMLButtonElement>('[data-action="add"]')!.click();
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		await vi.waitFor(() => expect(overlayRoot().querySelector<HTMLElement>(".marker")?.style.top).toBe(`${220 - 9}px`));
		// Gone from the page: no marker until it is back.
		located = null;
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".marker")).toBeNull());
	});

	async function saveComment(): Promise<void> {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Make this primary";
		note.dispatchEvent(new Event("input"));
		overlayRoot().querySelector<HTMLButtonElement>('[data-action="add"]')!.click();
	}
	const asked = (kind: string) => requests.filter((request) => request.aoAnnotate === kind);

	it("shows no marker for an element the viewer can't find again, and never looks for another one", async () => {
		electronMocks.listeners.get("browser:annotation:action")!({}, "discard-all");
		requests = [];
		locator = "";
		await saveComment();
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(asked("locate")).toEqual([]);
		expect(overlayRoot().querySelector(".marker")).toBeNull();
		expect(latestSession().annotations).toHaveLength(1);
	});

	it("finds an element again by its selector on a viewer that sends no locator", async () => {
		electronMocks.listeners.get("browser:annotation:action")!({}, "discard-all");
		requests = [];
		locator = undefined;
		await saveComment();
		await vi.waitFor(() => expect(asked("locate").at(-1)).toMatchObject({ selectors: ["button#save"] }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".marker")).not.toBeNull());
	});

	it("takes the hover ring off when the page scrolls and looks again under the pointer", async () => {
		const hover = () => overlayRoot().querySelector<HTMLElement>(".hover")!;
		document.getElementById("c")!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(hover().hidden).toBe(false));
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		expect(hover().hidden).toBe(true);
		await vi.waitFor(() => expect(hover().hidden).toBe(false));
		expect(asked("inspect")).toMatchObject([{ x: 130, y: 215 }, { x: 130, y: 215 }]);
	});

	it("distinguishes hash routes beyond the displayed address", () => {
		setRemoteMode(false);
		const url = `https://agent.example/#${"s".repeat(9_000)}`;
		fromViewer({ aoAnnotatePage: { url, title: "Editor" } });
		electronMocks.send.mockClear();
		electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, pageUrl: url });
		expect(electronMocks.send).not.toHaveBeenCalledWith("browser:annotation:cancel", expect.anything());
		expect(document.querySelector("[data-ao-annotation-root]")).not.toBeNull();
		fromViewer({ aoAnnotatePage: { url: url + "/orders", title: "Orders" } });
		expect(electronMocks.send).toHaveBeenCalledWith("browser:annotation:cancel", { reason: "navigation" });
	});

	it.each(["https://agent.example/b", "https://agent.example/a#/billing", "about:blank"])("ends annotating when the agent's page moves to %s", (url) => {
		fromViewer({ aoAnnotatePage: { url, title: "B" } });
		expect(electronMocks.send).toHaveBeenCalledWith("browser:annotation:cancel", { reason: "navigation" });
	});

	it("keeps an unmoved marker, so a press or focus on it survives the position checks", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Make this primary";
		note.dispatchEvent(new Event("input"));
		overlayRoot().querySelector<HTMLButtonElement>('[data-action="add"]')!.click();
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		await vi.waitFor(() => expect(overlayRoot().querySelector<HTMLElement>(".marker")?.style.top).toBe(`${220 - 9}px`));
		const marker = overlayRoot().querySelector(".marker");
		const asked = requests.length;
		document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		await vi.waitFor(() => expect(requests.length).toBeGreaterThan(asked));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(overlayRoot().querySelector(".marker")).toBe(marker);
	});

	it("saves the comment being written when its tab is left", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Half a thought";
		note.dispatchEvent(new Event("input"));
		electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: false, saveDraft: true });
		expect(latestSession().annotations.at(-1)?.body).toBe("Half a thought");
		expect(latestSession().draft).toBeUndefined();
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();
	});

	it("saves the comment being written when the agent moves the page", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Cut off by the agent";
		note.dispatchEvent(new Event("input"));
		fromViewer({ aoAnnotatePage: { url: "https://agent.example/b", title: "Next" } });
		expect(latestSession().page.url).toBe(page.url);
		expect(latestSession().annotations.at(-1)?.body).toBe("Cut off by the agent");
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();
	});

	it("keeps typing, pastes and drops from reaching the agent's page while annotating", () => {
		const ime = document.body.appendChild(document.createElement("textarea"));
		const reached = vi.fn();
		const types = ["keydown", "keyup", "beforeinput", "input", "paste", "drop"];
		for (const type of types) ime.addEventListener(type, reached);
		const type = (name: string, init: KeyboardEventInit = {}) =>
			ime.dispatchEvent(name.startsWith("key") ? new KeyboardEvent(name, { bubbles: true, cancelable: true, key: "a", ...init }) : new Event(name, { bubbles: true, cancelable: true }));
		for (const name of types) type(name);
		type("keydown", { key: "Enter", ctrlKey: true });
		type("keydown", { key: "Escape" });
		expect(reached).not.toHaveBeenCalled();
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();
		type("keydown");
		expect(reached).toHaveBeenCalledTimes(1);
	});

	it("ignores a position reply older than the one in use", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Make this primary";
		note.dispatchEvent(new Event("input"));
		overlayRoot().querySelector<HTMLButtonElement>('[data-action="add"]')!.click();
		await new Promise((resolve) => setTimeout(resolve, 200));
		const held: Array<Record<string, unknown>> = [];
		vi.mocked(window.postMessage).mockImplementation(((data: unknown) => void held.push(data as Record<string, unknown>)) as typeof window.postMessage);
		const ask = async () => {
			const count = held.length;
			document.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
			await vi.waitFor(() => expect(held.length).toBeGreaterThan(count));
			return held.at(-1)!;
		};
		const answer = (request: Record<string, unknown>, y: number) =>
			fromViewer({ aoAnnotateReply: request.id, page, rects: [{ x: 110, y, width: 80, height: 30 }] });
		const older = await ask();
		const newer = await ask();
		answer(newer, 320);
		await vi.waitFor(() => expect(overlayRoot().querySelector<HTMLElement>(".marker")?.style.top).toBe(`${320 - 9}px`));
		answer(older, 220);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(overlayRoot().querySelector<HTMLElement>(".marker")?.style.top).toBe(`${320 - 9}px`);
	});

	it.each(["match", "changed", "discard"])("handles Send before the reloaded viewer confirms its page: %s", async (scenario) => {
		const stored = createBrowserAnnotationSession(page.url, page.title);
		stored.annotations.push({ id: "a1", number: 1, kind: "comment", body: "Saved", target: { context: { ...context, locator } }, adjustments: [] } as unknown as (typeof stored.annotations)[number]);
		setRemoteMode(false);
		fromViewer({ aoAnnotatePage: { url: "about:blank", title: "" } });
		electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, session: stored, pageUrl: page.url });
		electronMocks.invoke.mockClear();
		const action = electronMocks.listeners.get("browser:annotation:action")!;
		action({}, "submit", { pageUrl: page.url });
		action({}, "submit", { pageUrl: page.url });
		if (scenario === "discard") action({}, "discard-all", { pageUrl: page.url });
		const sent = () => electronMocks.invoke.mock.calls.filter(([name]) => name === "browser:annotation:submit");
		await new Promise(resolve => setTimeout(resolve, 80));
		expect(sent()).toHaveLength(0);
		fromViewer({ aoAnnotatePage: scenario === "changed" ? { ...page, url: page.url + "#other" } : page });
		fromViewer({ aoAnnotatePage: page });
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(sent()).toHaveLength(scenario === "match" ? 1 : 0);
		if (scenario === "match") expect(sent()[0]![1]).toMatchObject({ session: stored });
	});

	it("keeps the stored annotations when a reloaded viewer reports its page after annotating resumes", async () => {
		const stored = createBrowserAnnotationSession(page.url, page.title);
		stored.annotations.push({ id: "a1", updatedAt: "original", number: 1, kind: "comment", body: "Saved", target: { context: { ...context, locator } }, adjustments: [] } as unknown as (typeof stored.annotations)[number]);
		setRemoteMode(false);
		// A reloaded preload does not know the agent's page yet.
		fromViewer({ aoAnnotatePage: { url: "about:blank", title: "" } });
		electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, session: stored });
		fromViewer({ aoAnnotatePage: page });
		await vi.waitFor(() => expect(overlayRoot().querySelector(".marker")).not.toBeNull());
		overlayRoot().querySelector<HTMLElement>(".marker")!.click();
		await vi.waitFor(() => expect(overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")?.value).toBe("Saved"));
		expect(latestSession().page.url).toBe(page.url);
		expect(latestSession().annotations).toHaveLength(1);
		const savedVersion = stored.annotations[0]!.updatedAt;
		electronMocks.listeners.get("browser:annotation:action")!({}, "submit");
		expect(latestSession().annotations[0]!.updatedAt).toBe(savedVersion);
		await new Promise(resolve => setTimeout(resolve, 100));
	});

	it("does not send a batch discarded while its send waits for paint", async () => {
		document.getElementById("c")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer-note")).not.toBeNull());
		const note = overlayRoot().querySelector<HTMLTextAreaElement>(".composer-note")!;
		note.value = "Make this primary";
		note.dispatchEvent(new Event("input"));
		overlayRoot().querySelector<HTMLButtonElement>('[data-action="add"]')!.click();
		electronMocks.invoke.mockClear();
		const action = electronMocks.listeners.get("browser:annotation:action")!;
		action({}, "submit");
		action({}, "discard-all");
		action({}, "discard-all");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(electronMocks.invoke).not.toHaveBeenCalledWith("browser:annotation:submit", expect.anything());
	});

	it("stops annotating a page main has yet to hear of, whose saved batch it could not hand over", () => {
		const start = () => electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, pageUrl: "https://agent.example/left" });
		const moved = ["browser:annotation:cancel", { reason: "navigation" }];
		setRemoteMode(false);
		start();
		expect(electronMocks.send).toHaveBeenCalledWith(...moved);
		// The same when a reloaded viewer reports the page only afterwards.
		fromViewer({ aoAnnotatePage: { url: "about:blank", title: "" } });
		electronMocks.send.mockClear();
		start();
		expect(electronMocks.send).not.toHaveBeenCalledWith(...moved);
		fromViewer({ aoAnnotatePage: page });
		expect(electronMocks.send).toHaveBeenCalledWith(...moved);
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();
	});

	it("uses a slow group's answer although the next round's fast group has answered", async () => {
		const held: Array<() => void> = [];
		holdLocate = (selectors, answer) => {
			if (selectors.length < 64) return answer();
			held.push(answer);
		};
		await annotateSeventy();
		window.dispatchEvent(new Event("resize"));
		await vi.waitFor(() => expect(held).toHaveLength(2));
		await vi.waitFor(() => expect(overlayRoot().querySelectorAll(".marker")).toHaveLength(6));
		held[0]!();
		await vi.waitFor(() => expect(overlayRoot().querySelectorAll(".marker")).toHaveLength(70));
		// For the same elements the newer answer still wins, whichever comes last.
		located = { x: 110, y: 300, width: 80, height: 30 };
		window.dispatchEvent(new Event("resize"));
		await vi.waitFor(() => expect(held).toHaveLength(3));
		held[2]!();
		const top = () => overlayRoot().querySelector<HTMLElement>(".marker")?.style.top;
		await vi.waitFor(() => expect(top()).toBe(`${300 - 9}px`));
		held[1]!();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(top()).toBe(`${300 - 9}px`);
	});

	it("leaves the batch alone when the toolbar's action was meant for another page", async () => {
		electronMocks.listeners.get("browser:annotation:action")!({}, "discard-all");
		await saveComment();
		const act = (action: string, pageUrl: string) => electronMocks.listeners.get("browser:annotation:action")!({}, action, { pageUrl });
		electronMocks.send.mockClear();
		electronMocks.invoke.mockClear();
		act("discard-all", "https://left.example/");
		act("submit", "https://left.example/");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(electronMocks.send).not.toHaveBeenCalledWith("browser:annotation:discard", expect.anything());
		expect(electronMocks.invoke).not.toHaveBeenCalled();
		act("discard-all", page.url);
		expect(electronMocks.send).toHaveBeenCalledWith("browser:annotation:discard", expect.objectContaining({ pageUrl: page.url }));
	});

	it("says which run of annotating a submit or cancel ends", async () => {
		const mode = (run: number) => electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, run });
		electronMocks.listeners.get("browser:annotation:action")!({}, "discard-all");
		mode(7);
		await saveComment();
		electronMocks.invoke.mockClear();
		// Turned on again while the submit is still on its way.
		let arrive = (): void => undefined;
		electronMocks.invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { arrive = () => resolve(); }));
		electronMocks.listeners.get("browser:annotation:action")!({}, "submit");
		await vi.waitFor(() => expect(electronMocks.invoke).toHaveBeenCalledWith("browser:annotation:submit", expect.objectContaining({ run: 7 })));
		mode(8);
		arrive();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(overlayRoot()).not.toBeNull();
		electronMocks.send.mockClear();
		fromViewer({ aoAnnotatePage: { url: "https://next.example/", title: "Next" } });
		expect(electronMocks.send).toHaveBeenCalledWith("browser:annotation:cancel", { reason: "navigation", run: 8 });
	});

	async function annotateSeventy(): Promise<void> {
		electronMocks.listeners.get("browser:annotation:action")!({}, "discard-all");
		await saveComment();
		const [saved] = latestSession().annotations;
		const annotations = Array.from({ length: 70 }, (_, index) => ({
			...saved!,
			id: `many-${index}`,
			number: index + 1,
			target: { ...saved!.target, context: { ...saved!.target.context, selector: `#item-${index}`, locator: `[["#item-${index}"]]` } },
		}));
		setRemoteMode(false);
		requests = [];
		electronMocks.listeners.get("browser:annotation:setMode")!({}, { enabled: true, remote: true, session: { ...latestSession(), annotations } });
	}

	it("asks for more elements than a viewer finds at once in groups, and marks them all", async () => {
		await annotateSeventy();
		await vi.waitFor(() => expect(overlayRoot().querySelectorAll(".marker")).toHaveLength(70));
		const groups = asked("locate").map(({ selectors }) => (selectors as string[]).length);
		expect(groups.slice(0, 2)).toEqual([64, 6]);
	});

	it("drops a pick asked for before annotating was turned off and on again", async () => {
		const canvas = document.getElementById("c")!;
		canvas.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		setRemoteMode(false);
		setRemoteMode(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(overlayRoot().querySelector(".composer")).toBeNull();
		canvas.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 130, clientY: 215 }));
		await vi.waitFor(() => expect(overlayRoot().querySelector(".composer")).not.toBeNull());
	});

	it("turns down remote annotating on a viewer that cannot answer it", () => {
		setRemoteMode(false);
		delete document.documentElement.dataset.aoAnnotate;
		electronMocks.send.mockClear();
		setRemoteMode(true);
		expect(electronMocks.send).toHaveBeenCalledWith("browser:annotation:cancel", { reason: "cancel" });
		expect(document.querySelector("[data-ao-annotation-root]")).toBeNull();
	});
});
