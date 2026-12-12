import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleContentRequest, inputEvents } from "./content";
import { RefRegistry } from "./snapshot";

function request(op: string, extra: Record<string, unknown> = {}) {
	return { aoBridge: 1 as const, op, ...extra };
}

describe("content operations", () => {
	let registry: RefRegistry;
	let refs: Record<string, { role: string; name: string }>;
	const refFor = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];

	beforeEach(() => {
		document.body.innerHTML = `
			<label for="email">Email</label><input id="email" value="old">
			<label for="country">Country</label>
			<select id="country"><option value="in">India</option><option value="jp">Japan</option></select>
			<label><input id="agree" type="checkbox"> Agree</label>
			<button id="save">Save</button>
			<label for="pw">Password</label><input id="pw" type="password" value="secret">
			<p id="status">Idle</p>`;
		registry = new RefRegistry();
		refs = (handleContentRequest(document, registry, request("snapshot", { interactive: true })) as { refs: typeof refs }).refs;
	});

	it("fills fields with input and change events", () => {
		const input = document.getElementById("email") as HTMLInputElement;
		const events: string[] = [];
		input.addEventListener("input", () => events.push("input"));
		input.addEventListener("change", () => events.push("change"));
		handleContentRequest(document, registry, request("fill", { ref: refFor("Email"), text: "new@example.com" }));
		expect(input.value).toBe("new@example.com");
		expect(events).toEqual(["input", "change"]);
	});

	it("types at the cursor", () => {
		const input = document.getElementById("email") as HTMLInputElement;
		input.setSelectionRange(3, 3);
		handleContentRequest(document, registry, request("type", { ref: refFor("Email"), text: "!" }));
		expect(input.value).toBe("old!");
	});

	it.each(["fill", "type"])("rejects %s on a read-only field without changing it", (op) => {
		const input = document.getElementById("email") as HTMLInputElement;
		input.readOnly = true;
		const changed = vi.fn();
		input.addEventListener("input", changed);
		input.addEventListener("change", changed);
		expect(() => handleContentRequest(document, registry, request(op, { ref: refFor("Email"), text: "new" }))).toThrow(
			expect.objectContaining({ code: "ELEMENT_NOT_EDITABLE" }),
		);
		expect(input.value).toBe("old");
		expect(changed).not.toHaveBeenCalled();
	});

	it.each([["email", "me@example.test"], ["number", "123"]])("types into %s fields and emits input", (type, text) => {
		const input = document.getElementById("email") as HTMLInputElement;
		input.type = type;
		input.value = "";
		const changed = vi.fn();
		input.addEventListener("input", changed);
		handleContentRequest(document, registry, request("type", { ref: refFor("Email"), text }));
		expect(input.value).toBe(text);
		expect(changed).toHaveBeenCalledOnce();
	});

	it("selects options by value or label", () => {
		const select = document.getElementById("country") as HTMLSelectElement;
		expect(handleContentRequest(document, registry, request("select", { ref: refFor("Country"), value: "Japan" }))).toEqual({ value: "jp" });
		expect(select.value).toBe("jp");
		expect(() => handleContentRequest(document, registry, request("select", { ref: refFor("Country"), value: "Peru" }))).toThrow(
			expect.objectContaining({ code: "OPTION_NOT_FOUND" }),
		);
	});

	it("checks and unchecks idempotently", () => {
		const ref = refFor("Agree");
		expect(handleContentRequest(document, registry, request("check", { ref }))).toEqual({ checked: true });
		expect(handleContentRequest(document, registry, request("check", { ref }))).toEqual({ checked: true });
		expect(handleContentRequest(document, registry, request("uncheck", { ref }))).toEqual({ checked: false });
	});

	it("dispatches synthetic clicks", () => {
		let clicks = 0;
		document.getElementById("save")!.addEventListener("click", () => clicks++);
		handleContentRequest(document, registry, request("click", { ref: refFor("Save") }));
		expect(clicks).toBe(1);
	});

	it("reads text and values but never password values", () => {
		expect(handleContentRequest(document, registry, request("get", { property: "text" }))).toMatchObject({ value: expect.stringContaining("Idle") });
		expect(handleContentRequest(document, registry, request("get", { property: "value", ref: refFor("Email") }))).toEqual({ value: "old" });
		expect(() => handleContentRequest(document, registry, request("get", { property: "value", ref: refFor("Password") }))).toThrow(
			expect.objectContaining({ code: "INVALID_ARGUMENT" }),
		);
	});

	it("waits for text to appear", async () => {
		const pending = handleContentRequest(document, registry, request("wait", { kind: "text", value: "Saved", timeoutMs: 2_000 })) as Promise<unknown>;
		setTimeout(() => (document.getElementById("status")!.textContent = "Saved"), 20);
		await expect(pending).resolves.toEqual({ satisfied: true });
		await expect(
			handleContentRequest(document, registry, request("wait", { kind: "selector", value: "#missing", timeoutMs: 150 })) as Promise<unknown>,
		).resolves.toEqual({ satisfied: false });
	});

	it("waits for a selector to be visible, not merely attached", async () => {
		const box = (width: number, height: number) => ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
		document.body.insertAdjacentHTML("beforeend", `<div id="panel" style="display:none">Ready</div><div id="ghost" style="visibility:hidden">Boo</div>`);
		const panel = document.getElementById("panel")!;
		const ghost = document.getElementById("ghost")!;
		// jsdom has no layout; give elements a box only when they are displayed.
		const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			return getComputedStyle(this).display === "none" ? box(0, 0) : box(100, 20);
		});
		try {
			const wait = (kind: string, value: string, timeoutMs = 150) =>
				handleContentRequest(document, registry, request("wait", { kind, value, timeoutMs })) as Promise<{ satisfied: boolean }>;
			// Attached but display:none, or visibility:hidden: not satisfied.
			await expect(wait("selector", "#panel")).resolves.toEqual({ satisfied: false });
			await expect(wait("selector", "#ghost")).resolves.toEqual({ satisfied: false });
			await expect(wait("selector-gone", "#panel")).resolves.toEqual({ satisfied: false });
			await expect(wait("selector-gone", "#ghost")).resolves.toEqual({ satisfied: false });

			const shown = wait("selector", "#panel", 2_000);
			setTimeout(() => (panel.style.display = "block"), 20);
			await expect(shown).resolves.toEqual({ satisfied: true });
			await expect(wait("selector-gone", "#panel")).resolves.toEqual({ satisfied: false });

			panel.style.display = "none";
			await expect(wait("selector-gone", "#panel")).resolves.toEqual({ satisfied: false });
			const removed = wait("selector-gone", "#panel", 2_000);
			setTimeout(() => panel.remove(), 20);
			await expect(removed).resolves.toEqual({ satisfied: true });
			ghost.style.visibility = "visible";
			await expect(wait("selector", "#ghost")).resolves.toEqual({ satisfied: true });
		} finally {
			rects.mockRestore();
		}
	});

	it("rejects stale refs and unknown operations", () => {
		document.getElementById("save")!.remove();
		expect(() => handleContentRequest(document, registry, request("click", { ref: refFor("Save") }))).toThrow(
			expect.objectContaining({ code: "STALE_REFERENCE" }),
		);
		expect(() => handleContentRequest(document, registry, request("eval"))).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
	});

	it("describes with the document's own address, so a frame is scoped to its site", () => {
		document.body.innerHTML = `<button id="b">Pay</button>`;
		const registry = new RefRegistry();
		const value = handleContentRequest(document, registry, { aoBridge: 1, op: "describe" }) as { url: string; documentId: string };
		expect(value.url).toBe(document.location.href);
		expect(value.documentId).toEqual(expect.any(String));
	});

	it("stops guarding a trusted key on its own after a short time", () => {
		vi.useFakeTimers();
		try {
			const email = document.getElementById("email") as HTMLInputElement;
			email.focus();
			const { documentId, focusId } = handleContentRequest(document, registry, request("describe")) as { documentId: string; focusId: string };
			handleContentRequest(document, registry, request("arm-press", { expectDocument: documentId, expectFocus: focusId }));
			// While armed, a key that lands elsewhere is held back.
			const stray = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
			document.getElementById("save")!.dispatchEvent(stray);
			expect(stray.defaultPrevented).toBe(true);
			// No disarm arrives (the executor lost the page); the guard ends anyway.
			vi.advanceTimersByTime(2000);
			const later = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
			document.getElementById("save")!.dispatchEvent(later);
			expect(later.defaultPrevented).toBe(false);
			// The mismatch it recorded is still reported.
			expect(handleContentRequest(document, registry, request("disarm-press"))).toEqual({ mismatch: true });
		} finally {
			vi.useRealTimers();
		}
	});

	describe("approved release guard", () => {
		// jsdom has no layout: each test says what is stacked under the pointer,
		// topmost first, as a browser's hit test would.
		const stack = (root: Document | ShadowRoot, elements: Element[]) => {
			Object.defineProperty(root, "elementsFromPoint", { configurable: true, value: () => elements });
			Object.defineProperty(root, "elementFromPoint", { configurable: true, value: () => elements[0] ?? null });
		};
		// jsdom marks no event trusted: here every event stands for browser
		// input, except those a test marks as the page's own.
		const fromPage = new WeakSet<Event>();
		const trusted = inputEvents.trusted;
		beforeEach(() => {
			inputEvents.trusted = (event) => !fromPage.has(event);
		});
		afterEach(() => {
			inputEvents.trusted = trusted;
			delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
		});
		// Arms a guard and returns its owner's token.
		const arm = (ref: string, extra: Record<string, unknown> = {}) => {
			const { documentId } = handleContentRequest(document, registry, request("ping")) as { documentId: string };
			return (handleContentRequest(document, registry, request("arm-release", { expectDocument: documentId, ref, ...extra })) as { token: string }).token;
		};
		const disarm = (token: string) => handleContentRequest(document, registry, request("disarm-release", { token }));
		// Returns whether the guard held the event back.
		const release = (target: Element, type = "mouseup") => {
			const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: 5, clientY: 5 });
			target.dispatchEvent(event);
			return event.defaultPrevented;
		};

		it("lets a click the page forwards from the approved button through", () => {
			const save = document.getElementById("save")!;
			const hidden = document.createElement("input");
			hidden.type = "file";
			document.body.append(hidden);
			let forwarded = 0;
			hidden.addEventListener("click", () => forwarded++);
			// A styled button whose handler clicks a hidden input (hiddenInput.click()).
			save.addEventListener("click", () => {
				const click = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true });
				fromPage.add(click);
				hidden.dispatchEvent(click);
			});
			const token = arm(refFor("Save"), { presses: true });
			stack(document, [save, document.body]);
			expect(release(save, "pointerdown")).toBe(false);
			expect(release(save, "pointerup")).toBe(false);
			expect(release(save, "click")).toBe(false);
			expect(forwarded).toBe(1);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("lets a frame's own scripted clicks through in a document that encloses the approved frame", () => {
			const save = document.getElementById("save")!;
			const token = (handleContentRequest(document, registry, request("arm-release", { outside: true, presses: true })) as { token: string }).token;
			const click = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true });
			fromPage.add(click);
			save.dispatchEvent(click);
			expect(click.defaultPrevented).toBe(false);
			expect(disarm(token)).toMatchObject({ mismatch: false });
		});

		it("does not count the page's own synthetic release as the release arriving", () => {
			const save = document.getElementById("save")!;
			const token = arm(refFor("Save"));
			stack(document, [save, document.body]);
			const fake = new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, clientX: 5, clientY: 5 });
			fromPage.add(fake);
			save.dispatchEvent(fake);
			expect(disarm(token)).toEqual({ mismatch: false, released: false });
		});

		it("holds back a release that an overlay covering the approved target would receive", () => {
			const save = document.getElementById("save")!;
			const overlay = document.createElement("div");
			document.body.append(overlay);
			const token = arm(refFor("Save"));
			stack(document, [overlay, save, document.body]);
			expect(release(overlay)).toBe(true);
			expect(disarm(token)).toMatchObject({ mismatch: true });
		});

		it("lets a release reach an approved target inside an open shadow root", () => {
			const host = document.createElement("div");
			document.body.append(host);
			const root = host.attachShadow({ mode: "open" });
			root.innerHTML = `<button>Inside</button>`;
			refs = (handleContentRequest(document, registry, request("snapshot", { interactive: true })) as { refs: typeof refs }).refs;
			const inside = root.querySelector("button")!;
			const token = arm(refFor("Inside"));
			// The document's hit test stops at the shadow host.
			stack(document, [host, document.body]);
			stack(root, [inside]);
			expect(release(inside)).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("lets a release reach an element inside a shadow root within the approved target", () => {
			const save = document.getElementById("save")!;
			const icon = document.createElement("x-icon");
			save.append(icon);
			const root = icon.attachShadow({ mode: "open" });
			root.innerHTML = `<span>icon</span>`;
			const glyph = root.querySelector("span")!;
			const token = arm(refFor("Save"));
			stack(document, [icon, save, document.body]);
			stack(root, [glyph]);
			expect(release(glyph)).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("holds back a click whose events pointer capture sends to another element", () => {
			const save = document.getElementById("save")!;
			const other = document.getElementById("status")!;
			const token = arm(refFor("Save"), { presses: true });
			// The approved button is under the pointer, but the page captured the
			// pointer to another element, so that is where the events go.
			stack(document, [save, document.body]);
			expect(release(other, "pointerup")).toBe(true);
			expect(release(other, "click")).toBe(true);
			expect(disarm(token)).toMatchObject({ mismatch: true });
		});

		it("lets a drag's release through when pointer capture sends it to the dragged element", () => {
			const save = document.getElementById("save")!;
			const dragged = document.getElementById("status")!;
			const token = arm(refFor("Save"));
			stack(document, [save, document.body]);
			expect(release(dragged, "pointerup")).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("lets a label's click through to the control it activates", () => {
			const label = document.querySelector('label[for="email"]')!;
			const input = document.getElementById("email")!;
			const token = arm(registry.refFor(label), { presses: true });
			stack(document, [label, document.body]);
			expect(release(label, "pointerdown")).toBe(false);
			expect(release(label, "pointerup")).toBe(false);
			expect(release(label, "click")).toBe(false);
			// The label then clicks its control, from the control and at no pointer position.
			stack(document, [document.body]);
			expect(release(input, "click")).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("lets a hidden checkbox be pressed through the styled label over it", () => {
			const checkbox = document.getElementById("agree")!;
			const label = checkbox.closest("label")!;
			const box = document.createElement("span");
			label.append(box);
			const token = arm(registry.refFor(checkbox), { presses: true });
			// The checkbox is visually hidden: the styled box is what is hit and pressed.
			stack(document, [box, label, document.body]);
			expect(release(box, "pointerdown")).toBe(false);
			expect(release(box, "pointerup")).toBe(false);
			expect(release(box, "click")).toBe(false);
			// The label then clicks the checkbox itself.
			expect(release(checkbox, "click")).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("looks through a drag's source, which drag UIs keep under the pointer", () => {
			const save = document.getElementById("save")!;
			const dragged = document.getElementById("status")!;
			const token = arm(refFor("Save"), { source: registry.refFor(dragged) });
			stack(document, [dragged, save, document.body]);
			expect(release(dragged, "mouseup")).toBe(false);
			expect(disarm(token)).toEqual({ mismatch: false, released: true });
		});

		it("keeps holding back once a press has missed, even if the target is back under the pointer", () => {
			const save = document.getElementById("save")!;
			const cover = document.createElement("div");
			document.body.append(cover);
			const token = arm(refFor("Save"), { presses: true });
			stack(document, [cover, save]);
			expect(release(cover, "pointerdown")).toBe(true);
			stack(document, [save]);
			expect(release(save, "pointerup")).toBe(true);
			expect(release(save, "click")).toBe(true);
			expect(disarm(token)).toMatchObject({ mismatch: true });
		});

		it("treats a guard that outlives its time as missed, and holds back what follows", () => {
			vi.useFakeTimers();
			try {
				const save = document.getElementById("save")!;
				const token = arm(refFor("Save"));
				vi.advanceTimersByTime(10_000);
				stack(document, [save]);
				expect(disarm(token)).toMatchObject({ mismatch: true });
			} finally {
				vi.useRealTimers();
			}
		});

		it("lets only the gesture that armed a guard disarm it", () => {
			const save = document.getElementById("save")!;
			const cover = document.createElement("div");
			document.body.append(cover);
			const token = arm(refFor("Save"));
			// Someone else's disarm leaves the guard in force.
			expect(disarm("another-gesture")).toEqual({ mismatch: true });
			stack(document, [cover, save]);
			expect(release(cover)).toBe(true);
			expect(disarm(token)).toMatchObject({ mismatch: true });
			// Nothing left: a fresh document's answer.
			expect(disarm(token)).toEqual({ mismatch: false, gone: true });
		});

		it("reports a release that never reached the approved frame", () => {
			// The release went to another frame (one with no guard), so this one saw nothing.
			const token = arm(refFor("Save"));
			expect(disarm(token)).toEqual({ mismatch: false, released: false });
		});

		it("holds back any release in a document that encloses the approved frame", () => {
			const save = document.getElementById("save")!;
			const token = (handleContentRequest(document, registry, request("arm-release", { outside: true })) as { token: string }).token;
			stack(document, [save]);
			expect(release(save)).toBe(true);
			expect(disarm(token)).toMatchObject({ mismatch: true });
		});
	});
});
