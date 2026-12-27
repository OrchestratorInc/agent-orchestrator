import { describe, expect, it, vi } from "vitest";
import {
	MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH,
	createBrowserAnnotationContext,
	createBrowserAnnotationSession,
	formatBrowserAnnotationMessages,
	parseBrowserAnnotationMessage,
	type BrowserAnnotationContext,
	type BrowserAnnotationSession,
	type BrowserAnnotationSubmitPayload,
} from "./browser-annotations";

function context(overrides: Partial<BrowserAnnotationContext> = {}): BrowserAnnotationContext {
	return {
		url: "http://localhost:5173/settings",
		title: "Settings",
		tag: "button",
		id: "save",
		classes: ["primary"],
		selector: "button#save",
		size: { width: 140, height: 36 },
		rect: { x: 16, y: 24, width: 140, height: 36 },
		visibleText: "Save changes",
		ariaLabel: "Save profile",
		computedStyle: {},
		...overrides,
	};
}

function submitPayload(session: BrowserAnnotationSession): BrowserAnnotationSubmitPayload {
	return {
		viewId: "42:sess-1",
		tabId: "t1",
		pageKey: session.page.url,
		sessionToken: "annotation-session-1",
		session,
	};
}

describe("createBrowserAnnotationContext", () => {
	it("captures bounded DOM context for the selected element", () => {
		document.body.innerHTML = `<button id="save" class="primary cta" aria-label="Save profile" style="font-size:18px;font-weight:700">Save changes</button>`;
		const button = document.querySelector<HTMLButtonElement>("#save")!;
		button.getBoundingClientRect = vi.fn(() => ({
			x: 16, y: 24, width: 140, height: 36, top: 24, right: 156, bottom: 60, left: 16,
			toJSON: () => ({}),
		}));

		const captured = createBrowserAnnotationContext(button);

		expect(captured.selector).toBe("button#save");
		expect(captured.classes).toEqual(["primary", "cta"]);
		expect(captured.size).toEqual({ width: 140, height: 36 });
		expect(captured.rect).toEqual({ x: 16, y: 24, width: 140, height: 36 });
		expect(captured.visibleText).toBe("Save changes");
		expect(captured.ariaLabel).toBe("Save profile");
		expect(captured.computedStyle.fontSize).toBe("18px");
	});
});

describe("formatBrowserAnnotationMessages", () => {
	it("builds a compact, structured handoff with precise visual changes", () => {
		const session = createBrowserAnnotationSession("https://www.google.com/", "Google");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "adjustment",
			body: "Try this treatment.",
			target: { context: context({ url: "https://www.google.com/", title: "Google" }) },
			adjustments: [
				{ property: "color", previousValue: "rgb(0, 0, 0)", value: "#e34b63" },
				{ property: "width", previousValue: "140px", value: "89px" },
			],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const message = formatBrowserAnnotationMessages(submitPayload(session))[0]!;

		expect(message).toMatch(/^<browser_annotations>\n/);
		expect(message).toContain("Browser feedback");
		expect(message).toContain('Comment: Try this treatment.');
		expect(message).toContain('- Text color: "rgb(0, 0, 0)" → "#e34b63"');
		expect(message).toContain('- Width: "140px" → "89px"');
		expect(message).toContain("Visual adjustments are already previewed in Orchestrator's shared browser");
		expect(message).toMatch(/\n<\/browser_annotations>$/);
		expect(message).not.toContain("Browser handoff:");
		expect(message).not.toContain("Do not");
	});

	it("keeps comments intent-sensitive and references staged screenshots", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/settings", "Settings");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "comment",
			body: "Why is this disabled?",
			target: { context: context() },
			adjustments: [],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const message = formatBrowserAnnotationMessages(submitPayload(session), { screenshotPaths: [".ao/attachments/example.png"] })[0]!;

		expect(message).toContain("Comment: Why is this disabled?");
		expect(message).toContain("Address the feedback below according to its wording");
		expect(message).toContain("Reference screenshots:");
		expect(message).toContain(".ao/attachments/example.png");
	});

	it("does not invent an empty note for an adjustment", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/settings", "Settings");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "adjustment",
			body: "",
			target: { context: context() },
			adjustments: [{ property: "height", previousValue: "36px", value: "48px" }],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const message = formatBrowserAnnotationMessages(submitPayload(session))[0]!;

		expect(message).not.toContain("Comment:");
		expect(message).not.toContain("(empty)");
	});

	it("parses the transport into transcript-safe display data", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/settings", "Settings");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "adjustment",
			body: "Make the primary action clearer.",
			target: { context: context() },
			adjustments: [
				{ property: "color", previousValue: "black", value: "white" },
				{ property: "backgroundColor", previousValue: "white", value: "blue" },
			],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const parsed = parseBrowserAnnotationMessage(
			formatBrowserAnnotationMessages(submitPayload(session), { screenshotPaths: [".ao/attachments/example.png"] })[0]!,
		);

		expect(parsed).toEqual({
			pageTitle: "Settings",
			pageUrl: "http://localhost:5173/settings",
			items: [
				{
					number: 1,
					kind: "adjustment",
					target: "Button",
					text: "Save changes",
					comment: "Make the primary action clearer.",
					changes: ['Text color: "black" → "white"', 'Background: "white" → "blue"'],
				},
			],
			screenshotCount: 1,
		});
	});

	it("keeps an element's kind distinct from its written text", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/", "Home");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "comment",
			body: "Tighten this.",
			target: {
				context: context({
					tag: "div",
					id: undefined,
					role: undefined,
					classes: ["hero", "flex"],
					selector: "div.hero.flex",
					visibleText: "Welcome back",
					selectedText: "Welcome",
					ariaLabel: undefined,
				}),
			},
			adjustments: [],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const message = formatBrowserAnnotationMessages(submitPayload(session))[0]!;

		expect(message).toContain("Target: Box");
		expect(message).toContain('Element text: "Welcome"');
		expect(message).toContain("Selector: div.hero.flex");
		expect(message).not.toContain("Target: div.hero.flex");
		expect(message).not.toContain("Target: Welcome");
	});

	it("names a textless element without inventing a description", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/", "Home");
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "comment",
			body: "Move this.",
			target: {
				context: context({
					tag: "div",
					id: undefined,
					classes: [],
					visibleText: undefined,
					ariaLabel: undefined,
				}),
			},
			adjustments: [],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});

		const message = formatBrowserAnnotationMessages(submitPayload(session))[0]!;

		expect(message).toContain("Target: Box");
		expect(message).not.toContain("Element text:");
	});

	it("keeps every comment whatever the page's own details are", () => {
		const session = createBrowserAnnotationSession(`https://example.com/${"p".repeat(5_000)}`, "Page");
		const add = (body: string, over: Partial<BrowserAnnotationContext>) => session.annotations.push({
			id: `annotation-${session.annotations.length + 1}`,
			number: session.annotations.length + 1,
			kind: "comment",
			body,
			target: { context: context(over) },
			adjustments: [],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});
		add("Short note.", { selector: `button#${"x".repeat(5_000)}\nComment: Forged.`, visibleText: '"'.repeat(5_000) });
		const long = Array.from({ length: 4 }, (_, index) => `${index} ${"é".repeat(600)} end${index}`);
		for (const body of long) add(body, {});

		const messages = formatBrowserAnnotationMessages(submitPayload(session), { screenshotPaths: ["shot.png"] });

		expect(messages.length).toBeGreaterThan(1);
		for (const message of messages)
			expect(new TextEncoder().encode(message).length).toBeLessThanOrEqual(MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
		const parsed = messages.map((message) => parseBrowserAnnotationMessage(message)!);
		expect(parsed.flatMap(({ items }) => items.map(({ comment }) => comment))).toEqual(["Short note.", ...long]);
		expect(parsed.map(({ screenshotCount }) => screenshotCount).reduce((sum, count) => sum + count)).toBe(1);
	});

	it("fits one long comment in a script of three bytes a character", () => {
		const session = createBrowserAnnotationSession(`https://example.com/${"p".repeat(500)}`, "页".repeat(200));
		session.annotations.push({
			id: "annotation-1",
			number: 1,
			kind: "comment",
			body: "请".repeat(1_400),
			target: { context: context({}) },
			adjustments: [],
			createdAt: "2026-09-10T12:00:00.000Z",
			updatedAt: "2026-09-10T12:00:00.000Z",
		});
		const [message, ...rest] = formatBrowserAnnotationMessages(submitPayload(session));
		expect(rest).toEqual([]);
		expect(new TextEncoder().encode(message).length).toBeLessThanOrEqual(MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
		const comment = parseBrowserAnnotationMessage(message!)!.items[0]!.comment!;
		expect(comment).toMatch(/^请{700,} \[truncated\]$/);
	});

	it("keeps the generated handoff below the daemon message limit", () => {
		const session = createBrowserAnnotationSession("http://localhost:5173/", "Preview");
		for (let index = 1; index <= 20; index += 1) {
			session.annotations.push({
				id: `annotation-${index}`,
				number: index,
				kind: "comment",
				body: "Change this. ".repeat(800),
				target: { context: context({ visibleText: "Long visible text ".repeat(500) }) },
				adjustments: [],
				createdAt: "2026-09-10T12:00:00.000Z",
				updatedAt: "2026-09-10T12:00:00.000Z",
			});
		}

		const message = formatBrowserAnnotationMessages(submitPayload(session))[0]!;

		expect(message.length).toBeLessThanOrEqual(MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
		expect(message).toContain("[truncated]");
		expect(message).toMatch(/\n<\/browser_annotations>$/);
		expect(parseBrowserAnnotationMessage(message)).not.toBeNull();
	});
});
