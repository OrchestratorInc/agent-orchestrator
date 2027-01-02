import { act, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { clearChatElicitationDraft, readChatElicitationDraft, writeChatElicitationDraft } from "../../lib/chat-drafts";
import { useUiStore } from "../../stores/ui-store";
import type { ConversationActivity } from "../../types/conversation";
import { TooltipProvider } from "../ui/tooltip";
import { reviewOffer, startedReviews } from "../../lib/review-offer";
import { asksInTimeline } from "./BotQuestionCard";
import { ChatHostId } from "./ChatTimelineItems";
import { ElicitationDock, ElicitationHistory, questionAnnouncement } from "./ElicitationDock";
import { forgetQuestionDraft } from "./questionDrafts";
import { ReviewQuestionCard } from "./ReviewQuestion";
import codexInput from "../../../../../backend/pkg/chatdriver/codexappserver/testdata/user_input.json";

const { host } = vi.hoisted(() => ({ host: { GET: vi.fn(), POST: vi.fn(), PATCH: vi.fn(), id: undefined as string | undefined } }));
vi.mock("../../lib/host-clients", async (original) => ({
	...(await original<typeof import("../../lib/host-clients")>()),
	clientForSessionHost: (id?: string) => { host.id = id; return host; },
}));

function render(ui: ReactElement) {
	const result = rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
	return { ...result, rerender: (next: ReactElement) => result.rerender(<TooltipProvider>{next}</TooltipProvider>) };
}

function activity(detail: ConversationActivity["detail"]): ConversationActivity {
	return {
		kind: "activity",
		id: "question-1",
		sequence: 1,
		revision: 0,
		activityKind: "user_input",
		status: "pending",
		summary: "Choose a direction",
		requestId: "request-1",
		detail,
		createdAt: "2026-08-04T00:00:00Z",
	};
}

/** The marker claude-agent-acp puts on the Other field it adds after each question. */
function otherAnswerFor(questionId: string) {
	return { _askUserQuestionCustomAnswer: { questionId, isCustomAnswer: true } };
}

describe("ElicitationDock", () => {
	it("offers 1Password only on a secret card that asks for one value", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		useUiStore.setState({ developerMode: true });
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
		client.setQueryData(["secret-accounts", "local"], [{ id: "work", name: "Work", account: "acme.1password.com" }]);
		const card = (labels: string[]) => ({
			...activity({
				message: "Shop login",
				schema: {
					required: labels.map((_, index) => `secret_${index}`),
					properties: Object.fromEntries(labels.map((title, index) => [`secret_${index}`, { type: "string", title, writeOnly: true }])),
					secretRequest: { reason: "To sign in." },
				},
			}),
			requestId: "ao-ask-1",
		});
		const dock = (labels: string[]) => <QueryClientProvider client={client}><ElicitationDock activity={card(labels)} onResolve={onResolve} /></QueryClientProvider>;
		const view = render(dock(["Password", "PIN"]));
		expect(screen.queryByRole("button", { name: /From/ })).not.toBeInTheDocument();
		view.rerender(dock(["Password"]));
		expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
		await user.click(screen.getByRole("button", { name: /From/ }));
		await user.click(await screen.findByRole("menuitem", { name: "Work" }));
		await user.type(screen.getByLabelText("Password"), "op://Work/Shop/password");
		await user.click(screen.getByRole("button", { name: "Save securely" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("ao-ask-1", "accept", { onePassword: { accountId: "work", reference: "op://Work/Shop/password" } });
	});

	it("never saves a half-typed secret with the chat drafts", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-secret", incarnation: "inc-secret" };
		const secret = {
			...activity({ message: "Shop login", schema: { required: ["secret_0"], properties: { secret_0: { type: "string", title: "Password", writeOnly: true } }, secretRequest: { reason: "To sign in." } } }),
			requestId: "ao-ask-1",
		};
		const view = render(<QueryClientProvider client={new QueryClient()}><ElicitationDock activity={secret} draftScope={scope} onResolve={vi.fn()} /></QueryClientProvider>);
		await user.type(screen.getByLabelText("Password"), "hunter2");
		view.unmount();
		expect(readChatElicitationDraft(scope, "ao-ask-1")).toBeUndefined();
	});

	it("renders Codex question, header and option descriptions and submits the native question id", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(<ElicitationDock activity={activity({ ...codexInput.detail, inputMode: "form", schema: { ...codexInput.detail.schema, type: "object" } })} onResolve={onResolve} />);
		expect(screen.getAllByText(codexInput.params.questions[0].question).length).toBeGreaterThan(0);
		expect(screen.getByRole("group", { name: "Direction *" })).toBeVisible();
		expect(screen.getByText("Use the native protocol")).toBeVisible();
		expect(screen.getByText("Keep the bridge")).toBeVisible();
		expect(screen.queryByText("Do you want to run this command?")).not.toBeInTheDocument();
		expect(onResolve).not.toHaveBeenCalled();
		await user.click(screen.getByRole("radio", { name: /Bridge/ }));
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { first_value: "Bridge" });
	});

	it("can answer a Codex Other question with free text without inventing an option", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(<ElicitationDock activity={activity({
			...codexInput.detail,
			inputMode: "form",
			schema: {
				...codexInput.detail.schema,
				type: "object",
				required: [],
				properties: {
					...codexInput.detail.schema.properties,
					codex_other_0: { type: "string", title: "Direction — other answer or additional details", description: codexInput.detail.message },
				},
			},
		})} onResolve={onResolve} />);
		await user.type(screen.getByRole("textbox", { name: /other answer or additional details/ }), "SDK wrapper");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { codex_other_0: "SDK wrapper" });
		expect(screen.getAllByRole("radio")).toHaveLength(2);
	});

	it("keeps a Codex choice and its additional details independent in the redesigned card", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(<ElicitationDock activity={activity({
			...codexInput.detail,
			inputMode: "form",
			schema: {
				...codexInput.detail.schema,
				type: "object",
				required: [],
				properties: {
					...codexInput.detail.schema.properties,
					codex_other_0: { type: "string", title: "Direction — other answer or additional details", description: codexInput.detail.message },
				},
			},
		})} onResolve={onResolve} />);
		const details = screen.getByRole("textbox", { name: /other answer or additional details/ });
		await user.type(details, "Keep the typed transport");
		await user.click(screen.getByRole("radio", { name: /Native/ }));
		expect(details).toHaveValue("Keep the typed transport");
		await user.type(details, " and ACK ownership");
		expect(screen.getByRole("radio", { name: /Native/ })).toBeChecked();
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", {
			first_value: "Native",
			codex_other_0: "Keep the typed transport and ACK ownership",
		});
	});

	it.each([ ["Skip", "decline"], ["Cancel", "cancel"] ] as const)("keeps Codex %s explicit in the redesigned card", async (button, action) => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(<ElicitationDock activity={activity({ ...codexInput.detail, inputMode: "form", schema: { ...codexInput.detail.schema, type: "object" } })} onResolve={onResolve} />);
		expect(onResolve).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: button }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", action, undefined);
	});

	const claudeQuestions = {
		type: "object" as const,
		required: ["question_0", "question_1"],
		properties: {
			question_0: {
				type: "string",
				title: "Approach",
				oneOf: [
					{ const: "Native", title: "Native", description: "Use ACP directly" },
					{ const: "Bridge", title: "Bridge" },
				],
			},
			question_0_custom: { type: "string", title: "Other approach", _meta: otherAnswerFor("question_0") },
			question_1: {
				type: "string",
				title: "Language",
				oneOf: [
					{ const: "Go", title: "Go" },
					{ const: "TypeScript", title: "TypeScript" },
				],
			},
			question_1_custom: { type: "string", title: "Other language", _meta: otherAnswerFor("question_1") },
		},
	};

	it("shows the full single-question message above the options instead of its topic label", () => {
		const prompt = "Where should we move the untracked specification file before removing the old worktree? Keep it available as a reference for the test plan.\nChoose the location that works best for you.";
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					message: prompt,
					schema: {
						type: "object",
						properties: {
							question_0: {
								type: "string",
								title: "Spec file",
								oneOf: [{ const: "Keep", title: "Move it here, untracked" }],
							},
						},
					},
				})}
				onResolve={vi.fn()}
			/>,
		);

		const question = screen.getByText(prompt, { exact: true, normalizer: (text) => text });
		expect(question).toBeVisible();
		expect(question.compareDocumentPosition(screen.getByRole("radio")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByRole("group", { name: /Where should we move/ })).toBeInTheDocument();
	});

	it("shows each full question description when navigating a multi-question form", async () => {
		const user = userEvent.setup();
		const firstPrompt = "Which implementation approach should we use for this project?";
		const secondPrompt = "Which language should we use for the implementation?";
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					message: "Please answer the following questions.",
					schema: {
						...claudeQuestions,
						properties: {
							...claudeQuestions.properties,
							question_0: { ...claudeQuestions.properties.question_0, description: firstPrompt },
							question_1: { ...claudeQuestions.properties.question_1, description: secondPrompt },
						},
					},
				})}
				onResolve={vi.fn()}
			/>,
		);

		expect(screen.getByRole("group", { name: firstPrompt })).toBeVisible();
		expect(screen.queryByText("Please answer the following questions.")).not.toBeInTheDocument();
		await user.click(screen.getByRole("radio", { name: /Native/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByRole("group", { name: secondPrompt })).toBeVisible();
		expect(screen.queryByText(firstPrompt)).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: firstPrompt })).toBeVisible();
	});

	it("shows one Claude question and its Other field at a time", () => {
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		expect(screen.getByRole("group", { name: /Approach/ })).toBeInTheDocument();
		expect(screen.getByLabelText("Other approach")).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: /Language/ })).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Other language")).not.toBeInTheDocument();
	});

	it("validates the active Claude question before moving forward", async () => {
		const user = userEvent.setup();
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Next" }));

		expect(screen.getByText("Choose an answer.")).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: /Language/ })).not.toBeInTheDocument();
	});

	it("navigates Claude questions and preserves answers when going back", async () => {
		const user = userEvent.setup();
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		await user.type(screen.getByLabelText("Other approach"), "Hybrid");
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByRole("group", { name: /Language/ })).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByLabelText("Other approach")).toHaveValue("Hybrid");
	});

	it("submits all Claude answers together from the final question", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					message: "Which implementation should we use?",
					schema: claudeQuestions,
				})}
				onResolve={onResolve}
			/>,
		);

		// Each question is answered once: by a choice or by its Other field.
		await user.click(screen.getByRole("radio", { name: /Native/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.type(screen.getByLabelText("Other language"), "Rust");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledWith("request-1", "accept", {
			question_0: "Native",
			question_1_custom: "Rust",
		});
	});

	// claude-agent-acp marks no question required, so any of them can be skipped.
	const optionalClaudeQuestions = { ...claudeQuestions, required: [] };

	it("keeps earlier Claude answers when the last question is skipped", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: optionalClaudeQuestions })} onResolve={onResolve} />);

		await user.click(screen.getByRole("radio", { name: /Native/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.click(screen.getByRole("radio", { name: /Go/ }));
		await user.click(screen.getByRole("button", { name: "Skip" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { question_0: "Native" });
	});

	it("moves past a skipped Claude question and leaves it blank", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: optionalClaudeQuestions })} onResolve={onResolve} />);

		await user.click(screen.getByRole("radio", { name: /Native/ }));
		await user.click(screen.getByRole("button", { name: "Skip" }));
		expect(onResolve).not.toHaveBeenCalled();
		expect(screen.getByRole("group", { name: /Language/ })).toBeVisible();

		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("radio", { name: /Native/ })).not.toBeChecked();
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.click(screen.getByRole("radio", { name: /TypeScript/ }));
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { question_1: "TypeScript" });
	});

	it("skips the whole Claude form when every question is skipped", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: optionalClaudeQuestions })} onResolve={onResolve} />);

		await user.click(screen.getByRole("button", { name: "Skip" }));
		await user.click(screen.getByRole("button", { name: "Skip" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "decline", undefined);
	});

	it("sends no schema default for a skipped Claude question", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		const { properties } = optionalClaudeQuestions;
		const withDefaults = {
			...optionalClaudeQuestions,
			properties: {
				...properties,
				question_0: { ...properties.question_0, default: "Native" },
				question_1: { ...properties.question_1, default: "Go" },
			},
		};
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: withDefaults })} onResolve={onResolve} />);

		await user.click(screen.getByRole("button", { name: "Skip" }));
		await user.click(screen.getByRole("button", { name: "Skip" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "decline", undefined);
	});

	it("opens a new question fresh though an earlier one with its request id left answers", async () => {
		const earlier = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "earlier-question" };
		const { unmount } = render(<ElicitationDock activity={earlier} onResolve={vi.fn()} />);
		await userEvent.click(screen.getByRole("radio", { name: /Bridge/ }));
		unmount();
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: claudeQuestions })} onResolve={vi.fn()} />);
		expect(screen.getByRole("radio", { name: /Bridge/ })).not.toBeChecked();
	});

	it("offers no Skip on a required Claude question", () => {
		render(<ElicitationDock activity={activity({ inputMode: "form", schema: claudeQuestions })} onResolve={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Skip" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
	});

	// The form `agy acp` sends: the prompt is the field title, each question has an
	// unmarked `q<n>_other` field, and the message only counts the questions.
	const agyQuestions = {
		type: "object" as const,
		properties: {
			q1: {
				type: "string",
				title: "How should this panel relate to the Inspector?",
				oneOf: [
					{ const: "1", title: "(Recommended) Add a Quick Details toggle" },
					{ const: "2", title: "Redesign the Summary tab" },
				],
			},
			q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: How should this panel relate to the Inspector?" },
			q2: {
				type: "string",
				title: "Which session details should be shown?",
				oneOf: [
					{ const: "1", title: "Project and branch" },
					{ const: "2", title: "Changes" },
				],
			},
			q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which session details should be shown?" },
		},
	};

	it("shows one Antigravity question at a time with its full prompt", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", message: "The agent has 2 questions.", schema: agyQuestions })}
				harness="agy"
				onResolve={onResolve}
			/>,
		);

		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("How should this panel relate to the Inspector?");
		expect(screen.getByText("1 of 2", { exact: false })).toBeVisible();
		expect(screen.queryByText("The agent has 2 questions.")).not.toBeInTheDocument();
		expect(screen.queryByText("Which session details should be shown?")).not.toBeInTheDocument();
		expect(screen.getAllByRole("textbox")).toHaveLength(1);

		await user.click(screen.getByRole("radio", { name: /Quick Details/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Which session details should be shown?");
		await user.type(screen.getByRole("textbox"), "Only the branch");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { q1: "1", q2_other: "Only the branch" });
	});

	it("shows a single Antigravity question's prompt instead of its generic message", () => {
		const { q1, q1_other } = agyQuestions.properties;
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", message: "The agent has a question.", schema: { type: "object", properties: { q1, q1_other } } })}
				harness="agy"
				onResolve={vi.fn()}
			/>,
		);
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("How should this panel relate to the Inspector?");
		expect(screen.queryByText("The agent has a question.")).not.toBeInTheDocument();
	});

	it("keeps another agent's q1, q2 form in the all-fields layout", () => {
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", message: "Tell us about the deploy.", schema: { ...agyQuestions, description: "Both are optional." } })}
				harness="claude-code"
				onResolve={vi.fn()}
			/>,
		);
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Tell us about the deploy.");
		expect(screen.getByText("Both are optional.")).toBeVisible();
		expect(screen.getByText("Which session details should be shown?")).toBeVisible();
		expect(screen.getAllByRole("textbox")).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
	});

	it("keeps generic MCP forms in the all-fields layout", () => {
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					schema: {
						type: "object",
						properties: {
							name: { type: "string", title: "Name" },
							team: { type: "string", title: "Team" },
						},
					},
				})}
				onResolve={vi.fn()}
			/>,
		);

		expect(screen.getByLabelText("Name")).toBeInTheDocument();
		expect(screen.getByLabelText("Team")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
	});

	it("keeps a generic form's name_custom field independent of name", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					schema: {
						type: "object",
						required: ["name"],
						properties: {
							name: { type: "string", title: "Name" },
							name_custom: { type: "string", title: "Alias" },
						},
					},
				})}
				onResolve={onResolve}
			/>,
		);

		// Without the adapter's marker, name_custom never stands in for name.
		await user.type(screen.getByLabelText("Alias"), "Al");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(screen.getByText("This field is required.")).toBeInTheDocument();
		expect(onResolve).not.toHaveBeenCalled();

		await user.type(screen.getByLabelText(/^Name/), "Alice");
		await user.type(screen.getByLabelText("Alias"), "ias");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledWith("request-1", "accept", { name: "Alice", name_custom: "Alias" });
	});

	it("checks and submits only distinct offered multi-select defaults", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		const schema = {
			type: "object" as const,
			required: ["formats"],
			properties: {
				formats: {
					type: "array",
					items: { anyOf: [{ const: "PDF" }, { const: "CSV" }, { const: "JSON" }] },
					default: ["JSON", "unknown", "PDF", "JSON", 1],
				},
			},
		};
		render(<ElicitationDock activity={activity({ inputMode: "form", schema })} onResolve={onResolve} />);

		expect(screen.getByRole("checkbox", { name: /PDF/ })).toBeChecked();
		expect(screen.getByRole("checkbox", { name: /CSV/ })).not.toBeChecked();
		expect(screen.getByRole("checkbox", { name: /JSON/ })).toBeChecked();
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { formats: ["JSON", "PDF"] });
	});

	it("keeps required fields actionable instead of sending an invalid form", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					schema: {
						type: "object",
						required: ["name"],
						properties: { name: { type: "string", title: "Name" } },
					},
				})}
				onResolve={onResolve}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(screen.getByText("This field is required.")).toBeInTheDocument();
		expect(onResolve).not.toHaveBeenCalled();
	});

	it("gives an invalid boolean the error node its aria-describedby names", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn();
		render(
			<ElicitationDock
				activity={activity({
					inputMode: "form",
					schema: {
						type: "object",
						required: ["diagnostics"],
						properties: { diagnostics: { type: "boolean", title: "Share diagnostics" } },
					},
				})}
				onResolve={onResolve}
			/>,
		);

		const checkbox = screen.getByRole("checkbox", { name: /Share diagnostics/ });
		expect(checkbox).not.toHaveAttribute("aria-describedby");

		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).not.toHaveBeenCalled();

		// A description that points at nothing reads as an unlabelled error to a
		// screen reader, so the target has to exist and carry the wording.
		const describedBy = checkbox.getAttribute("aria-describedby") ?? "";
		expect(describedBy).not.toBe("");
		expect(document.getElementById(describedBy)).toHaveTextContent("This field is required.");
	});

	it("shows the Other row as a single field named by its placeholder", () => {
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		// The hidden label keeps the accessible name; the placeholder is what shows.
		const other = screen.getByLabelText("Other approach");
		expect(other).toHaveAttribute("placeholder", "Or type your own answer");
	});

	it("picks a choice with its number key and jumps to Other with 0", async () => {
		const user = userEvent.setup();
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		screen.getAllByRole("radio")[0]?.focus();
		await user.keyboard("2");
		expect(screen.getAllByRole("radio")[1]).toBeChecked();
		await user.keyboard("0");
		expect(screen.getByLabelText("Other approach")).toHaveFocus();
	});

	it("sends with Enter on a choice and clears Other when a choice is picked", async () => {
		const user = userEvent.setup();
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		await user.type(screen.getByLabelText("Other approach"), "Something custom");
		screen.getAllByRole("radio")[0]?.focus();
		await user.keyboard("1");
		expect(screen.getByLabelText("Other approach")).toHaveValue("");
		await user.keyboard("{Enter}");
		expect(screen.getByLabelText("Other language")).toBeInTheDocument();
	});

	it("answers every question from the keyboard alone", async () => {
		const user = userEvent.setup();
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={onResolve}
			/>,
		);

		// Focus is placed once; Enter swaps the question under it, and the next
		// number key still has to land in the card.
		screen.getAllByRole("radio")[0]?.focus();
		await user.keyboard("1{Enter}");
		expect(screen.getByRole("radio", { name: /Go/ })).toHaveFocus();
		await user.keyboard("2{Enter}");
		expect(onResolve).toHaveBeenCalledWith("request-1", "accept", {
			question_0: "Native",
			question_1: "TypeScript",
		});
	});

	it("keeps focus in the card when Back leaves the first question", async () => {
		const user = userEvent.setup();
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		screen.getAllByRole("radio")[0]?.focus();
		await user.keyboard("1{Enter}");
		screen.getByRole("button", { name: "Back" }).focus();
		await user.keyboard("{Enter}");
		expect(screen.getByRole("radio", { name: /Native/ })).toHaveFocus();
	});

	it("opens an external URL only after the user explicitly consents", async () => {
		const user = userEvent.setup();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(
			<ElicitationDock
				activity={activity({ inputMode: "url", url: "https://console.anthropic.com/oauth", message: "Sign in" })}
				onResolve={onResolve}
			/>,
		);
		expect(openExternal).not.toHaveBeenCalled();
		expect(screen.getByText("https://console.anthropic.com/oauth")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Open console.anthropic.com" }));
		expect(openExternal).toHaveBeenCalledWith("https://console.anthropic.com/oauth");
		expect(onResolve).toHaveBeenCalledWith("request-1", "accept", undefined);
	});

	it("refuses unsafe URL schemes", () => {
		render(
			<ElicitationDock
				activity={activity({ inputMode: "url", url: "file:///Users/alice/.ssh/id_rsa" })}
				onResolve={vi.fn()}
			/>,
		);
		expect(screen.getByRole("alert")).toHaveTextContent(/unsafe or invalid URL/i);
		expect(screen.getByRole("button", { name: "Open link" })).toBeDisabled();
	});

	it("makes the form body scrollable with composer scrollbar and caps dock height", () => {
		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: claudeQuestions })}
				onResolve={vi.fn()}
			/>,
		);

		const dock = screen.getByTestId("elicitation-dock");
		expect(dock).toHaveClass("flex", "max-h-[min(65vh,32rem)]", "flex-col", "overflow-hidden");

		const scrollBody = screen.getByTestId("elicitation-scroll-body");
		expect(scrollBody).toHaveClass("chat-composer-scrollbar", "min-h-0", "flex-1", "overflow-y-auto", "overscroll-contain");
	});

	it("keeps multi-question generic forms in a scrollable body with pinned footer", () => {
		const genericSchema = {
			type: "object" as const,
			properties: {
				scope: {
					type: "string",
					title: "Scope",
					description: "Which scope?",
					oneOf: [
						{ const: "entries", title: "Only entries" },
						{ const: "all", title: "All crontab" },
					],
				},
				scope_other: { type: "string", title: "Scope (other)" },
				location: {
					type: "string",
					title: "Code location",
					description: "Where to put code?",
					oneOf: [
						{ const: "tool", title: "Own tool" },
						{ const: "repo", title: "In repo" },
					],
				},
				location_other: { type: "string", title: "Code location (other)" },
			},
		};

		render(
			<ElicitationDock
				activity={activity({ inputMode: "form", schema: genericSchema })}
				onResolve={vi.fn()}
			/>,
		);

		const scrollBody = screen.getByTestId("elicitation-scroll-body");
		expect(scrollBody).toHaveClass("chat-composer-scrollbar", "overflow-y-auto");

		expect(screen.getByRole("group", { name: /Scope/ })).toBeInTheDocument();
		expect(screen.getByLabelText("Scope (other)")).toBeInTheDocument();
		expect(screen.getByRole("group", { name: /Code location/ })).toBeInTheDocument();
		expect(screen.getByLabelText("Code location (other)")).toBeInTheDocument();

		expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Skip" })).toBeInTheDocument();
		const continueBtn = screen.getByRole("button", { name: "Continue" });
		expect(continueBtn).toBeInTheDocument();
		expect(scrollBody).not.toContainElement(continueBtn);
	});

	it("caps a long question so the answers and actions keep their room", () => {
		const longQuestion = "Before I refactor the scheduler, confirm the scope. ".repeat(20).trim();
		const schema = {
			type: "object" as const,
			properties: { answer: { type: "string", title: "Answer" } },
			required: ["answer"],
		};
		render(
			<ElicitationDock activity={activity({ inputMode: "form", message: longQuestion, schema })} onResolve={vi.fn()} />,
		);

		const question = screen.getByTestId("elicitation-question");
		expect(question).toHaveTextContent(longQuestion);
		expect(question).toHaveClass("max-h-[min(25vh,8rem)]", "overflow-y-auto");
		expect(screen.getByTestId("elicitation-scroll-body")).toContainElement(screen.getByLabelText(/Answer/));
		expect(question).not.toContainElement(screen.getByRole("button", { name: "Continue" }));
	});

	it("scrolls a long URL inside the dock with the consent actions pinned", () => {
		const longURL = `https://console.anthropic.com/oauth/authorize?${"scope=org%3Acreate_api_key&".repeat(40)}`;
		render(
			<ElicitationDock
				activity={activity({ inputMode: "url", url: longURL, message: "Sign in" })}
				onResolve={vi.fn()}
			/>,
		);

		expect(screen.getByTestId("elicitation-dock")).toHaveClass("max-h-[min(65vh,32rem)]", "flex-col");
		const scrollBody = screen.getByTestId("elicitation-scroll-body");
		expect(scrollBody).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");
		expect(scrollBody).toContainElement(screen.getByText(longURL));
		for (const name of ["Cancel", "Decline", "Open console.anthropic.com"]) {
			expect(scrollBody).not.toContainElement(screen.getByRole("button", { name }));
		}
	});

	it("keeps an open failure beside the actions when a long URL scrolls", async () => {
		const user = userEvent.setup();
		vi.spyOn(aoBridge.app, "openExternal").mockRejectedValue(new Error("refused"));
		const onResolve = vi.fn();
		const longURL = `https://console.anthropic.com/oauth/authorize?${"scope=org%3Acreate_api_key&".repeat(40)}`;
		render(<ElicitationDock activity={activity({ inputMode: "url", url: longURL, message: "Sign in" })} onResolve={onResolve} />);

		await user.click(screen.getByRole("button", { name: "Open console.anthropic.com" }));

		const error = await screen.findByRole("alert");
		expect(error).toHaveTextContent("The link could not be opened. Nothing was approved.");
		expect(screen.getByTestId("elicitation-scroll-body")).not.toContainElement(error);
		expect(onResolve).not.toHaveBeenCalled();
	});

	it("persists predefined selection, Other text, and multi-question step across session switches and clears on resolution", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const sessionA = { sessionId: "session-a", incarnation: "inc-a" };
		const sessionB = { sessionId: "session-b", incarnation: "inc-b" };
		const reqA = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "act-a", requestId: "req-a" };
		const reqB = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "act-b", requestId: "req-b" };

		const firstMount = render(
			<ElicitationDock key="a" activity={reqA} harness="claude-code" draftScope={sessionA} onResolve={vi.fn()} />,
		);

		// Pick a predefined option on question 1 and advance to question 2.
		await user.click(screen.getByRole("radio", { name: "Bridge" }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Language");

		// Type custom Other text on question 2 without submitting.
		const otherInput = screen.getByLabelText("Other language");
		await user.type(otherInput, "Rust");
		expect(otherInput).toHaveValue("Rust");

		// Switch to session B: session B must not see session A's answers or step.
		firstMount.unmount();
		const sessionBMount = render(
			<ElicitationDock key="b" activity={reqB} harness="claude-code" draftScope={sessionB} onResolve={vi.fn()} />,
		);
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Approach");
		expect(screen.getByRole("radio", { name: "Bridge" })).not.toBeChecked();
		sessionBMount.unmount();

		// Switch back to session A: question 2 and Other text are restored, and Back preserves question 1's choice.
		const onResolveA = vi.fn().mockResolvedValue(undefined);
		const returnedMount = render(
			<ElicitationDock key="a-return" activity={reqA} harness="claude-code" draftScope={sessionA} onResolve={onResolveA} />,
		);
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Language");
		expect(screen.getByLabelText("Other language")).toHaveValue("Rust");

		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("radio", { name: "Bridge" })).toBeChecked();

		// Resolve the request: draft must be cleared so a subsequent mount starts clean.
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolveA).toHaveBeenCalledWith("req-a", "accept", {
			question_0: "Bridge",
			question_1_custom: "Rust",
		});
		returnedMount.unmount();

		render(
			<ElicitationDock key="a-after-resolve" activity={reqA} harness="claude-code" draftScope={sessionA} onResolve={vi.fn()} />,
		);
		expect(screen.getByTestId("elicitation-question")).toHaveTextContent("Approach");
		expect(screen.getByRole("radio", { name: "Bridge" })).not.toBeChecked();
	});

	it("preserves elicitation draft when resolution fails and clears on cancel", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-fail", incarnation: "inc-fail" };
		const req = {
			...activity({
				inputMode: "form",
				schema: {
					type: "object",
					properties: {
						note: { type: "string", title: "Other" },
					},
				},
			}),
			id: "act-fail",
			requestId: "req-fail",
		};

		const failingResolve = vi.fn().mockRejectedValue(new Error("network down"));
		const mount = render(
			<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={failingResolve} />,
		);
		await user.type(screen.getByLabelText("Other"), "keep me");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("network down");
		mount.unmount();

		const cancelResolve = vi.fn().mockResolvedValue(undefined);
		const remount = render(
			<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={cancelResolve} />,
		);
		expect(screen.getByLabelText("Other")).toHaveValue("keep me");

		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(cancelResolve).toHaveBeenCalledWith("req-fail", "cancel", undefined);
		remount.unmount();

		render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />);
		expect(screen.getByLabelText("Other")).toHaveValue("");
	});

	it("keeps concurrent request drafts isolated (A -> B -> resolve B -> return to A) and preserves schema defaults", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-concurrent", incarnation: "inc-concurrent" };
		const schemaWithDefault = {
			...claudeQuestions,
			properties: {
				...claudeQuestions.properties,
				question_0: {
					...claudeQuestions.properties.question_0,
					default: "Native",
				},
			},
		};
		const reqA = { ...activity({ inputMode: "form", schema: schemaWithDefault }), id: "act-a", requestId: "req-a" };
		const reqB = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "act-b", requestId: "req-b" };

		const mountA = render(
			<ElicitationDock key="a" activity={reqA} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />,
		);
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.type(screen.getByLabelText("Other language"), "Zig");
		mountA.unmount();

		const resolveB = vi.fn().mockResolvedValue(undefined);
		const mountB = render(
			<ElicitationDock key="b" activity={reqB} harness="claude-code" draftScope={scope} onResolve={resolveB} />,
		);
		await user.click(screen.getByRole("radio", { name: "Bridge" }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await user.click(screen.getByRole("radio", { name: /Go/ }));
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(resolveB).toHaveBeenCalledWith("req-b", "accept", { question_0: "Bridge", question_1: "Go" });
		mountB.unmount();

		// Returning to A restores its step and Other text, and keeps question_0's schema default ("Native").
		const resolveA = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock key="a-back" activity={reqA} harness="claude-code" draftScope={scope} onResolve={resolveA} />);
		expect(screen.getByLabelText("Other language")).toHaveValue("Zig");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(resolveA).toHaveBeenCalledWith("req-a", "accept", {
			question_0: "Native",
			question_1_custom: "Zig",
		});
	});

	it("shows a local-save warning when draft persistence fails", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-storage-err", incarnation: "inc-storage-err" };
		const req = {
			...activity({
				inputMode: "form",
				schema: { type: "object", properties: { note: { type: "string", title: "Other" } } },
			}),
			id: "act-err",
			requestId: "req-err",
		};
		const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
			throw new Error("quota exceeded");
		});
		try {
			render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />);
			await user.type(screen.getByLabelText("Other"), "unsaved");
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"Could not save draft locally. Your answers stay here until storage recovers.",
			);
		} finally {
			setItemSpy.mockRestore();
		}
	});

	it("keeps an intentionally skipped defaulted question cleared across remount", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-skip-default", incarnation: "inc-skip-default" };
		const schemaWithDefault = {
			...optionalClaudeQuestions,
			properties: {
				...optionalClaudeQuestions.properties,
				question_0: {
					...optionalClaudeQuestions.properties.question_0,
					default: "Native",
				},
			},
		};
		const req = { ...activity({ inputMode: "form", schema: schemaWithDefault }), id: "act-skip", requestId: "req-skip" };

		const first = render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: "Skip" }));
		first.unmount();

		const onResolve = vi.fn().mockResolvedValue(undefined);
		render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={onResolve} />);
		await user.click(screen.getByRole("radio", { name: /Go/ }));
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onResolve).toHaveBeenCalledWith("req-skip", "accept", { question_1: "Go" });
	});

	it("does not rewrite a cleared draft when the request is resolved elsewhere while mounted", () => {
		localStorage.clear();
		vi.useFakeTimers();
		try {
			const scope = { sessionId: "session-resolved-elsewhere", incarnation: "inc-resolved-elsewhere" };
			const req = {
				...activity({
					inputMode: "form",
					schema: { type: "object", properties: { note: { type: "string", title: "Other" } } },
				}),
				id: "act-elsewhere",
				requestId: "req-elsewhere",
			};

			const view = render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />);
			fireEvent.change(screen.getByLabelText("Other"), { target: { value: "stale answer" } });

			clearChatElicitationDraft(scope, "req-elsewhere");
			view.rerender(
				<ElicitationDock
					activity={{ ...req, status: "completed" }}
					harness="claude-code"
					draftScope={scope}
					onResolve={vi.fn()}
				/>,
			);

			act(() => {
				vi.advanceTimersByTime(300);
			});
			expect(readChatElicitationDraft(scope, "req-elsewhere")).toBeUndefined();

			view.unmount();
			expect(readChatElicitationDraft(scope, "req-elsewhere")).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("prefers newer in-memory answers and step over an older stored draft after a failed save", async () => {
		localStorage.clear();
		const user = userEvent.setup();
		const scope = { sessionId: "session-failed-later-save", incarnation: "inc-failed-later-save" };
		const req = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "act-failed-later-save", requestId: "req-failed-later-save" };

		const first = render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={vi.fn()} />);
		await user.click(screen.getByRole("radio", { name: "Bridge" }));
		await waitFor(() => {
			expect(readChatElicitationDraft(scope, "req-failed-later-save")?.values).toEqual({ question_0: "Bridge" });
		});

		const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
			throw new Error("quota exceeded");
		});
		try {
			await user.click(screen.getByRole("button", { name: "Next" }));
			await user.type(screen.getByLabelText("Other language"), "Rust");
			expect(await screen.findByRole("alert")).toHaveTextContent(
				"Could not save draft locally. Your answers stay here until storage recovers.",
			);
			first.unmount();
			setItemSpy.mockRestore();

			// Returning after switching sessions must restore the newer in-memory step and answer, not the older stored draft.
			const onResolve = vi.fn().mockResolvedValue(undefined);
			render(<ElicitationDock activity={req} harness="claude-code" draftScope={scope} onResolve={onResolve} />);
			expect(screen.getByLabelText("Other language")).toHaveValue("Rust");
			await waitFor(() => {
				expect(readChatElicitationDraft(scope, "req-failed-later-save")).toMatchObject({
					values: { question_0: "Bridge", question_1_custom: "Rust" },
					activeQuestion: 1,
				});
			});
			await user.click(screen.getByRole("button", { name: "Continue" }));
			expect(onResolve).toHaveBeenCalledWith("req-failed-later-save", "accept", {
				question_0: "Bridge",
				question_1_custom: "Rust",
			});
		} finally {
			setItemSpy.mockRestore();
		}
	});

	it("announces the saved draft step when nothing is in memory", () => {
		localStorage.clear();
		const scope = { sessionId: "session-announce", incarnation: "inc-announce" };
		const req = { ...activity({ inputMode: "form", schema: claudeQuestions }), id: "act-announce", requestId: "req-announce" };
		forgetQuestionDraft(req.id);
		writeChatElicitationDraft(scope, {
			requestId: req.requestId,
			values: { question_0: "Bridge" },
			activeQuestion: 1,
		});
		expect(questionAnnouncement(req, "claude-code", scope)).toBe("Language");
	});
});

describe("Review question card", () => {
	const pr = (number: number) => ({ sessionId: `ao-${number}`, url: `https://github.com/acme/app/pull/${number}`, number, title: `Change ${number}`, draft: false, additions: 48, deletions: 6 });
	const question = (offer: Record<string, unknown> = {}) => activity({
		inputMode: "form",
		message: "The date filter PR is ready. Want it reviewed, and by which agent?",
		schema: {
			type: "object",
			properties: { question_0: { type: "string", oneOf: [{ const: "No review", title: "No review" }] } },
			_meta: { "ao/review": { projectId: "app", remember: false, harness: "claude-code", prs: [pr(7)], ...offer } },
		},
	});
	const show = (ui: ReactElement) => render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ChatHostId.Provider value="remote-1">{ui}</ChatHostId.Provider></QueryClientProvider>,
	);
	const card = (offer: Record<string, unknown>, onResolve: () => void) => show(<ReviewQuestionCard activity={question(offer)} offer={reviewOffer(question(offer))!} onResolve={onResolve} />);
	const press = async (name: string) => {
		const button = screen.getByRole("button", { name });
		await vi.waitFor(() => expect(button).toBeEnabled());
		await userEvent.click(button);
	};
	const trigger = (number: number, reviewer: Record<string, unknown>) => [expect.stringContaining("/reviews/trigger"), { params: { path: { sessionId: `ao-${number}` } }, body: { ...reviewer, prUrl: pr(number).url, rejectReviewedHead: true } }];
	const triggers = () => host.POST.mock.calls.filter(([path]) => path.endsWith("/reviews/trigger"));
	const codex = { harness: "codex", agentConfig: { model: "gpt-6.3-astra", effort: "high" } };
	let config: Record<string, unknown>;

	beforeEach(() => {
		config = { reviewers: [codex] };
		host.GET.mockReset().mockImplementation(async (path: string) => ({ data: path === "/api/v1/projects/{id}" ? { project: { config } } : { agents: [] } }));
		host.POST.mockReset().mockResolvedValue({ data: {} });
		host.PATCH.mockReset().mockResolvedValue({ data: {} });
	});

	it.each([
		["the project's reviewer", {}, codex],
		["the reviewer the offer names", { reviewerHarness: "claude-code", reviewerConfig: { model: "claude-opus-5-6" } }, { harness: "claude-code", agentConfig: { model: "claude-opus-5-6" } }],
	])("starts one review of the PR by %s, as shown, on the chat's computer", async (_name, offer, reviewer) => {
		const onResolve = vi.fn();
		card(offer, onResolve);
		expect(triggers()).toHaveLength(0);
		await press("Review");
		expect(triggers()).toEqual([trigger(7, reviewer)]);
		expect(host.id).toBe("remote-1");
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { question_0: expect.stringMatching(/^Review started with .* for #7$/), prs: [pr(7).url], offered: [pr(7).url], reviewer });
	});

	it("starts nothing on No review, and keeps the question open when the review is refused", async () => {
		const onResolve = vi.fn();
		host.POST.mockImplementation(async (path: string) => (path.endsWith("/reviews/trigger") ? { error: { message: "Codex is not signed in" } } : { data: {} }));
		card({}, onResolve);
		await press("Review");
		expect(await screen.findByRole("alert")).toHaveTextContent("Codex is not signed in");
		expect(onResolve).not.toHaveBeenCalled();
		await press("No review");
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { question_0: "No review", prs: [pr(7).url], offered: [pr(7).url] });
		expect(triggers()).toHaveLength(1);
	});

	it("reviews only the ticked PRs with one agent, and retries only the one that was refused, also after a reload", async () => {
		const onResolve = vi.fn();
		let signedIn = false;
		host.POST.mockImplementation(async (path: string, { params }: { params: { path: { sessionId: string } } }) => (path.endsWith("/reviews/trigger") && params.path.sessionId === "ao-8" && !signedIn ? { error: { message: "Busy" } } : { data: {} }));
		const three = { prs: [pr(7), pr(8), pr(9)] };
		const { unmount } = card(three, onResolve);
		expect(screen.getByRole("button", { name: "Review all 3" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("checkbox", { name: "Change 9" }));
		await press("Review 2");
		expect(await screen.findByRole("alert")).toHaveTextContent("#8: Busy");
		expect(onResolve).not.toHaveBeenCalled();
		signedIn = true;
		unmount();
		config = { reviewers: [{ harness: "claude-code" }] };
		card(three, onResolve);
		expect(screen.getByRole("checkbox", { name: "Change 7" })).toBeDisabled();
		expect(screen.getByRole("button", { name: /reviewer agent/i })).toBeDisabled();
		await userEvent.click(screen.getByRole("checkbox", { name: "Change 9" }));
		await press("Review 2");
		expect(triggers()).toEqual([trigger(7, codex), trigger(8, codex), trigger(8, codex)]);
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", {
			question_0: expect.stringMatching(/^Review started with Codex.* for #7, #8$/), prs: [pr(7).url, pr(8).url], offered: three.prs.map(({ url }) => url), reviewer: codex,
		});
		expect(startedReviews("request-1")).toBeUndefined();
	});

	it.each([
		["Remember for all", { reviewer: codex, ask: true, prUrls: [pr(7).url] }, { remember: true, reviewer: codex }],
		["Skip for now", { ask: false }, { remember: false }],
	])("%s is saved for the project and starts no review itself", async (name, body, content) => {
		const onResolve = vi.fn();
		card({ remember: true }, onResolve);
		await press(name);
		expect(host.PATCH.mock.calls).toEqual([["/api/v1/projects/{id}/reviews", { params: { path: { id: "app" } }, body }]]);
		expect(triggers()).toHaveLength(0);
		expect(onResolve).toHaveBeenCalledExactlyOnceWith("request-1", "accept", { question_0: expect.any(String), prs: [pr(7).url], offered: [pr(7).url], ...content });
	});

	it("is a card in every chat, and says afterwards what came of it", () => {
		expect(asksInTimeline(question(), "codex", false)).toBe(true);
		show(<ElicitationHistory activity={{ ...question(), status: "resolved", inputResponse: { action: "accept", content: { question_0: "Review started with Codex for #7" } } }} />);
		expect(screen.getByRole("link", { name: "#7" })).toHaveAttribute("href", pr(7).url);
		expect(screen.getByText(/^Change 7/)).toBeInTheDocument();
		expect(screen.getByRole("group", { name: "Review started with Codex for #7" })).toBeInTheDocument();
		expect(screen.queryByText("No review")).toBeNull();
	});

	it("can undo a skip for as long as the question is off", async () => {
		config = { reviewQuestionOff: true };
		const slowRefetch = new Promise(() => {});
		host.PATCH.mockResolvedValue({ data: { project: { config: {} } } });
		show(<ElicitationHistory activity={{ ...question({ remember: true }), status: "resolved", inputResponse: { action: "accept", content: { question_0: "I won’t ask again", remember: false } } }} />);
		const undo = await screen.findByRole("button", { name: "Undo" });
		host.GET.mockReturnValue(slowRefetch);
		await userEvent.click(undo);
		expect(host.PATCH.mock.calls).toEqual([["/api/v1/projects/{id}/reviews", { params: { path: { id: "app" } }, body: { ask: true } }]]);
		expect(await screen.findByText("I’ll ask about reviews again")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
	});
});
