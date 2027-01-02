import { describe, expect, it } from "vitest";

import { approvalLayout, requestCardMaxHeight, requestDockModel } from "./requestDockModel";
import type { ConversationActivity, ConversationSnapshot, InputProperty } from "./types";

const activity = (over: Partial<ConversationActivity> = {}): ConversationActivity =>
	({
		kind: "activity",
		activityKind: "approval",
		status: "pending",
		sequence: 7,
		requestId: "req-1",
		summary: "",
		...over,
	}) as ConversationActivity;

const snapshot = (items: ConversationActivity[]): ConversationSnapshot =>
	({ items, turns: [] }) as unknown as ConversationSnapshot;

const idle = { approval: false, input: false };

const elicitation = (properties: Record<string, InputProperty>, over: Partial<ConversationActivity> = {}) =>
	activity({
		activityKind: "user_input",
		detail: { message: "Answer these", schema: { properties } },
		...over,
	} as Partial<ConversationActivity>);

describe("requestDockModel", () => {
	it("shows nothing when nothing is pending", () => {
		expect(requestDockModel(snapshot([]), idle)).toBeNull();
		expect(requestDockModel(undefined, idle)).toBeNull();
	});

	it("asks the newest question first", () => {
		const older = elicitation({ question_0: { type: "string", enum: ["A", "B"] } }, { sequence: 3, requestId: "older" });
		const newer = elicitation({ question_0: { type: "string", enum: ["C", "D"] } }, { sequence: 9, requestId: "newer" });
		expect(requestDockModel(snapshot([older, newer]), idle)?.requestId).toBe("newer");
	});

	describe("approvals", () => {
		it("shows the command beside the reason, with the decisions", () => {
			const model = requestDockModel(
				snapshot([activity({
					detail: { reason: "Run the test suite?", command: "npm test" } as ConversationActivity["detail"],
					decisions: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
				})]),
				idle,
			);
			expect(model?.kind).toBe("approval");
			expect(model?.title).toBe("Approval needed");
			expect(model?.pages).toHaveLength(1);
			expect(model?.pages[0].question).toBe("Allow this command?");
			expect(model?.reason).toBe("Run the test suite?");
			expect(model?.command).toBe("npm test");
			expect(model?.pages[0].options.map((o) => o.id)).toEqual(["allow", "deny"]);
			expect(model?.canAnswerInline).toBe(true);
		});

		it("shows the command alone when there is no reason", () => {
			const model = requestDockModel(
				snapshot([activity({ detail: { command: "rm -rf build" } as ConversationActivity["detail"], decisions: [{ id: "a", label: "Allow" }] })]),
				idle,
			);
			expect(model?.command).toBe("rm -rf build");
			expect(model?.reason).toBeUndefined();
		});

		it("never offers a typed answer", () => {
			const model = requestDockModel(snapshot([activity({ decisions: [{ id: "a", label: "Allow" }] })]), idle);
			expect(model?.pages[0].freeText).toBeUndefined();
		});

		it("defers when the agent offered no decisions", () => {
			expect(requestDockModel(snapshot([activity({ decisions: [] })]), idle)?.canAnswerInline).toBe(false);
		});
	});

	describe("elicitations", () => {
		const twoQuestions = {
			question_1: { type: "string", description: "Which branch?", enum: ["main", "develop"] },
			question_2: { type: "string", description: "How much cooking are you up for?", enum: ["Barely any", "Some is fine"] },
		} as Record<string, InputProperty>;

		it("pages one question at a time, in order", () => {
			const model = requestDockModel(snapshot([elicitation(twoQuestions)]), idle);
			expect(model?.kind).toBe("input");
			expect(model?.title).toBe("Agent needs input");
			expect(model?.pages).toHaveLength(2);
			expect(model?.pages[0].question).toBe("Which branch?");
			expect(model?.pages[1].question).toBe("How much cooking are you up for?");
			expect(model?.pages[1].options.map((o) => o.label)).toEqual(["Barely any", "Some is fine"]);
			expect(model?.canAnswerInline).toBe(true);
		});

		it("asks a single question in its own words, not by its short title", () => {
			const model = (properties: Record<string, InputProperty>, message: string) => requestDockModel(snapshot([elicitation(properties, { detail: { message, schema: { properties } } } as Partial<ConversationActivity>)]), idle);
			const icon = { type: "string", title: "Icon style", enum: ["Outline", "Filled"] } as InputProperty;
			expect(model({ question_0: icon }, "Which icon style should the app use?")?.pages[0].question).toBe("Which icon style should the app use?");
			expect(model({ question_0: icon }, "Please answer the following question(s):")?.pages[0].question).toBe("Icon style");
			expect(model({ question_0: icon, question_1: icon }, "Two things")?.pages[1].question).toBe("Icon style");
		});

		// question_N_custom is the schema's own way of saying "or write your own".
		it("turns a _custom sibling into the typed-answer row", () => {
			const model = requestDockModel(snapshot([elicitation({
				question_1: { type: "string", description: "Pick one", enum: ["a", "b"] },
				question_1_custom: { type: "string", title: "Something else" },
			} as Record<string, InputProperty>)]), idle);
			expect(model?.pages).toHaveLength(1);
			expect(model?.pages[0].options).toHaveLength(2);
			expect(model?.pages[0].freeText?.name).toBe("question_1_custom");
			expect(model?.pages[0].freeText?.placeholder).toBe("Something else");
		});

		it("offers only a typed answer when the question has no choices", () => {
			const model = requestDockModel(snapshot([elicitation({
				question_1: { type: "string", description: "What should I name it?" },
			} as Record<string, InputProperty>)]), idle);
			expect(model?.pages[0].options).toEqual([]);
			expect(model?.pages[0].freeText?.name).toBe("question_1");
			expect(model?.pages[0].freeText?.numeric).toBe(false);
			expect(model?.canAnswerInline).toBe(true);
		});

		// The card toggles these as checkboxes and sends the list, rather than
		// sending the first one tapped as a single answer.
		it("marks a question that takes several answers", () => {
			const model = requestDockModel(snapshot([elicitation({
				question_1: { type: "array", description: "Which checks?", items: { anyOf: [{ const: "lint", title: "Lint" }, { const: "test", title: "Test" }] } },
			} as Record<string, InputProperty>)]), idle);
			expect(model?.canAnswerInline).toBe(true);
			expect(model?.pages[0].multi).toBe(true);
			expect(model?.pages[0].options.map((o) => o.label)).toEqual(["Lint", "Test"]);
			expect(model?.pages[0].freeText).toBeUndefined();
		});

		it("marks a numeric answer so the right keyboard opens", () => {
			const model = requestDockModel(snapshot([elicitation({
				question_1: { type: "integer", description: "How many retries?" },
			} as Record<string, InputProperty>)]), idle);
			expect(model?.pages[0].freeText?.numeric).toBe(true);
		});

		it("carries required so an optional question can be skipped", () => {
			const model = requestDockModel(snapshot([elicitation(
				{ question_1: { type: "string", description: "Which branch?", enum: ["main"] } } as Record<string, InputProperty>,
				{ detail: { message: "m", schema: { properties: { question_1: { type: "string", description: "Which branch?", enum: ["main"] } }, required: ["question_1"] } } } as Partial<ConversationActivity>,
			)]), idle);
			expect(model?.pages[0].required).toBe(true);
		});
	});

	// The card renders choices and one text row. Anything richer belongs in the
	// inline form, which owns the fields and the validation.
	describe("deferring to the inline form", () => {
		const defers = (properties: Record<string, InputProperty>) =>
			requestDockModel(snapshot([elicitation(properties)]), idle)?.canAnswerInline;

		it("takes a form of up to three fields, and defers a longer one", () => {
			const field = { type: "string" } as InputProperty;
			expect(defers({ proceed: { type: "boolean" }, branch: field, message: field })).toBe(true);
			expect(defers({ proceed: { type: "boolean" }, branch: field, message: field, tag: field })).toBe(false);
			expect(defers({ rows: { type: "array" } })).toBe(false);
		});

		it("takes a link, and defers an unsafe one", () => {
			const unsafe = requestDockModel(snapshot([activity({ activityKind: "user_input", detail: { inputMode: "url", url: "javascript:alert(1)", message: "Sign in" } } as Partial<ConversationActivity>)]), idle);
			expect(unsafe?.canAnswerInline).toBe(false);
			const model = requestDockModel(snapshot([activity({
				activityKind: "user_input",
				detail: { inputMode: "url", url: "https://example.com", message: "Sign in" },
			} as Partial<ConversationActivity>)]), idle);
			expect(model?.canAnswerInline).toBe(true);
			expect(model?.url).toBe("https://example.com/");
			expect(model?.pages[0].question).toBe("Sign in");
		});

		it("defers when there is no request id to answer with", () => {
			const model = requestDockModel(snapshot([elicitation(
				{ question_1: { type: "string", description: "Which?", enum: ["a"] } } as Record<string, InputProperty>,
				{ requestId: undefined },
			)]), idle);
			expect(model?.canAnswerInline).toBe(false);
		});

		it("still reports the sequence, so the card can be reached", () => {
			const model = requestDockModel(snapshot([elicitation(
				{ nope: { type: "boolean" } } as Record<string, InputProperty>,
				{ sequence: 91 },
			)]), idle);
			expect(model?.sequence).toBe(91);
		});
	});

	it("pairs the agent's own no and yes, and guesses nothing without their kinds", () => {
		const deny = { id: "1", label: "Deny", kind: "reject_once" };
		const always = { id: "2", label: "Always", kind: "allow_always" };
		const once = { id: "3", label: "Allow", kind: "allow_once" };
		expect(approvalLayout([deny, always, once])).toEqual({ rows: [always], deny, allow: once });
		expect(approvalLayout([deny, always])).toEqual({ rows: [deny, always] });
		const unnamed = [{ id: "a", label: "Approve plan" }, { id: "b", label: "Reject plan" }];
		expect(approvalLayout(unnamed)).toEqual({ rows: unnamed });
	});

	it("prefers a pending approval over a pending input", () => {
		const model = requestDockModel(
			snapshot([elicitation({ question_1: { type: "string", enum: ["a"] } } as Record<string, InputProperty>, { sequence: 1 }), activity({ sequence: 2, decisions: [{ id: "a", label: "Allow" }] })]),
			idle,
		);
		expect(model?.kind).toBe("approval");
		expect(model?.sequence).toBe(2);
	});

	it("passes the matching in-flight flag through as busy", () => {
		expect(requestDockModel(snapshot([activity({ decisions: [{ id: "a", label: "A" }] })]), { approval: true, input: false })?.busy).toBe(true);
	});
});

describe("requestCardMaxHeight", () => {
	it("leaves the chat half of the screen", () => {
		expect(requestCardMaxHeight(844, 0)).toBe(422);
	});

	it("measures the half from the space above the keyboard", () => {
		expect(requestCardMaxHeight(844, 336)).toBe(254);
	});

	it("never drops below room for the header, a little question and one answer", () => {
		expect(requestCardMaxHeight(390, 200)).toBe(180);
		expect(requestCardMaxHeight(0, 500)).toBe(180);
	});
});
