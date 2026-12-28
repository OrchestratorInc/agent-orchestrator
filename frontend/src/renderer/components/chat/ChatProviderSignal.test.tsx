import { render as rtlRender, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { ActivityRow, OriginMessage, SteerMessage } from "./ChatTimelineItems";
import { ChatImageSourceProvider } from "./chat-image-source";
import { ChatLinkProvider } from "./ChatMarkdown";
import type { ConversationActivity, ConversationMessage } from "../../types/conversation";
import { aoBridge } from "../../lib/bridge";
import { TooltipProvider } from "../ui/tooltip";

const fetchOutput = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useConversation", async (original) => ({ ...(await original<object>()), fetchActivityOutput: fetchOutput }));

function render(ui: ReactElement) {
	return rtlRender(
		<TooltipProvider>
			<ChatLinkProvider onSessionLinkOpen={vi.fn()}>{ui}</ChatLinkProvider>
		</TooltipProvider>,
	);
}

// One test file per new provider signal the daemon started serving. What each covers
// is the claim the row makes, not its markup: an MCP call must not read as a command
// that ran in the worktree, an auto-review must not read as something the user
// approved, and a reasoning row must not be blank when the provider sent prose.

function activity(overrides: Partial<ConversationActivity>): ConversationActivity {
	return {
		kind: "activity",
		id: "act-1",
		sequence: 1,
		revision: 0,
		activityKind: "command",
		status: "completed",
		summary: "summary",
		createdAt: new Date().toISOString(),
		...overrides,
	};
}

describe("reasoning", () => {
	it("renders the streamed summary as prose", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "reasoning",
					summary: "Reasoning",
					// The field the provider actually fills. An earlier build read one that
					// does not exist, which is why these rows arrived blank.
					detail: { text: "**Reading the worktree**\n\nStatus first, then the diff." },
				})}
			/>,
		);
		expect(screen.getByText("Reading the worktree")).toBeInTheDocument();
		expect(screen.getByText(/Status first, then the diff/)).toBeInTheDocument();
	});

	it("says it is still thinking while the summary streams", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "reasoning",
					status: "running",
					detail: { text: "Weighing two approaches" },
				})}
			/>,
		);
		expect(screen.getByText("Thinking")).toBeInTheDocument();
		expect(screen.getByLabelText("still thinking")).toBeInTheDocument();
	});

	it("says so when the summary was cut at the storage cap", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "reasoning",
					detail: { text: "A long chain of thought", textTruncated: true },
				})}
			/>,
		);
		expect(screen.getByText(/longer than Orchestrator stores/i)).toBeInTheDocument();
	});

	// The default install sends the item with no body. A labelled empty row teaches
	// nothing, so the surface explains the emptiness once instead.
	it("renders nothing for a reasoning item with no body", () => {
		const { container } = render(
			<ActivityRow activity={activity({ activityKind: "reasoning", detail: {} })} />,
		);
		expect(container).toBeEmptyDOMElement();
	});
});

describe("MCP tool call", () => {
	it("names a fetched page's site in a link chip", () => {
		const { container } = render(
			<ActivityRow activity={activity({ activityKind: "mcp_tool", summary: "Fetch", detail: { providerToolName: "WebFetch", toolKind: "fetch", input: { url: "https://docs.anthropic.com/en/api" } } })} />,
		);
		const chip = container.querySelector('[data-step-chip="site"]');
		expect(chip).toHaveTextContent("docs.anthropic.com");
		// The row is the button: the chip is drawn inside it, not a second link.
		expect(chip?.closest("a")).toBeNull();
	});

	const call = activity({
		activityKind: "mcp_tool",
		summary: "search_issues",
		detail: {
			server: "github",
			toolName: "search_issues",
			arguments: { repo: "aoagents/ao", state: "open" },
			result: { total: 2 },
			success: true,
		},
	});

	it("names the server and the tool, not a shell command", () => {
		render(<ActivityRow activity={call} />);
		expect(screen.getByText("Search issues")).toBeInTheDocument();
		// The distinction the kind exists to draw: nothing ran in the worktree, a
		// tool server answered. The row shows the humanized tool, primary target, and server chip.
		expect(screen.getByText("aoagents/ao")).toBeInTheDocument();
		expect(screen.getByText("GitHub")).toBeInTheDocument();
	});

	it("shows the arguments and the answer when opened", async () => {
		render(<ActivityRow activity={call} />);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("Arguments")).toBeInTheDocument();
		expect(screen.getByText("Result")).toBeInTheDocument();
		expect(screen.getByText(/"aoagents\/ao"/)).toBeInTheDocument();
	});

	it("reports a failed call as failed", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					status: "failed",
					detail: { server: "github", toolName: "search_issues", error: "rate limited" },
				})}
			/>,
		);
		expect(screen.getByText("failed")).toBeInTheDocument();
	});

	it("surfaces the tool's error text", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					status: "failed",
					detail: { toolName: "query", error: "connection refused" },
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("connection refused")).toBeInTheDocument();
	});

	it("shows a long failed browser result and reads the whole of it on request", async () => {
		const whole = `first line\n${"x".repeat(13_232)}\nBrowserEngineError: ref is stale`;
		fetchOutput.mockResolvedValueOnce(whole);
		render(
			<ChatImageSourceProvider sessionId="s1">
				<ActivityRow
					activity={activity({
						activityKind: "mcp_tool",
						status: "failed",
						sequence: 7,
						detail: { server: "ao", toolName: "browser_run", output: "first line\n…\nref is stale", outputBytes: whole.length, outputSource: "tool" },
					})}
				/>
			</ChatImageSourceProvider>,
		);
		expect(screen.getByText("failed")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button"));
		expect(screen.queryByText(/larger than Orchestrator stores/i)).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show the whole output (13 KB)" }));
		expect(await screen.findByText((_, node) => node?.tagName === "PRE" && node.textContent === whole)).toBeInTheDocument();
		expect(fetchOutput).toHaveBeenCalledWith("s1", undefined, 7, "act-1");
	});

	// A payload the daemon could not store arrives as a stand-in. Printing it as the
	// tool's answer would be a small lie with a confusing shape.
	it("says a payload was too large rather than printing the stand-in", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					detail: {
						toolName: "dump",
						result: { truncated: true, bytes: 2_097_152, note: "exceeded the cap" },
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText(/larger than Orchestrator stores/i)).toBeInTheDocument();
		expect(screen.getByText(/2\.0 MB/)).toBeInTheDocument();
	});

	// An object past the cap keeps its short fields: they are shown, under a note
	// that its long text was left out, without the stand-in's own fields.
	it("shows the fields a payload past the cap kept", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					detail: {
						toolName: "canvas_put_frames",
						result: { frames: [{ id: "home-screen", width: 390 }], truncated: true, bytes: 40_960, note: "long text fields were not stored" },
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText(/its long text was left out/i)).toBeInTheDocument();
		expect(screen.getByText(/home-screen/)).toBeInTheDocument();
		expect(screen.queryByText(/long text fields were not stored/)).not.toBeInTheDocument();
	});

	it("shows the latest progress line while a long call runs", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "mcp_tool",
					status: "running",
					detail: { toolName: "crawl", progress: "page 1\npage 2\npage 3" },
				})}
			/>,
		);
		expect(screen.getByText("page 3")).toBeInTheDocument();
		expect(screen.getByLabelText("running")).toBeInTheDocument();
	});
});

describe("auto review", () => {
	const review = activity({
		activityKind: "auto_review",
		summary: "curl -s https://proxy.golang.org/…",
		detail: {
			reviewId: "rev-1",
			actionType: "command",
			status: "approved",
			command: "curl -s https://proxy.golang.org/",
			riskLevel: "low",
			rationale: "Read-only request to an allow-listed host.",
			decisionSource: "agent",
			durationMs: 812,
		},
	});

	it("reads as a decision taken for the user, not one they made", async () => {
		render(<ActivityRow activity={review} />);
		expect(screen.getByText("Auto-approved")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { expanded: false }));
		expect(screen.getByText(/You were not asked/)).toBeInTheDocument();
	});

	it("makes the rationale reachable", async () => {
		render(<ActivityRow activity={review} />);
		await userEvent.click(screen.getByRole("button", { expanded: false }));
		expect(screen.getByText("Read-only request to an allow-listed host.")).toBeInTheDocument();
	});

	it("carries the provider's own word for who decided", async () => {
		render(<ActivityRow activity={review} />);
		await userEvent.click(screen.getByRole("button", { expanded: false }));
		// "agent" means a model made the call, which is materially different from a
		// policy rule matching — so it is not flattened to "automatically".
		expect(screen.getByText("agent · 812ms")).toBeInTheDocument();
	});

	it("shows the risk the provider assessed", () => {
		render(<ActivityRow activity={review} />);
		expect(screen.getByTitle("Risk assessed as low")).toHaveTextContent("low risk");
	});

	it("names what it allowed while closed", () => {
		render(<ActivityRow activity={review} />);
		expect(screen.getByRole("button")).toHaveTextContent("curl -s https://proxy.golang.org/…");
	});

	it("opens onto the command it allowed", async () => {
		render(<ActivityRow activity={review} />);
		expect(screen.queryByText("curl -s https://proxy.golang.org/")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("curl -s https://proxy.golang.org/")).toBeInTheDocument();
	});

	it("shows the command it allowed as typed, not read as Markdown", async () => {
		const command = "echo '**done**' > /Users/me/notes_v2_final.md";
		render(<ActivityRow activity={activity({ activityKind: "auto_review", summary: command, detail: { status: "approved", command } })} />);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText(command).textContent).toBe(command);
	});

	it("shows a long, multi-line command whole, wrapped rather than cut", async () => {
		const command = "cd frontend\nnpm run build -- --mode production";
		render(<ActivityRow activity={activity({ activityKind: "auto_review", summary: "cd frontend", detail: { status: "approved", command } })} />);
		await userEvent.click(screen.getByRole("button"));
		const body = screen.getByText((_, element) => element?.tagName === "P" && element.textContent === command);
		expect(body).toHaveClass("whitespace-pre-wrap", "break-all");
		expect(body).not.toHaveClass("truncate");
	});

	it("calls a denial a denial", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "auto_review",
					summary: "rm -rf /",
					detail: { status: "denied", rationale: "Destructive and outside the worktree." },
				})}
			/>,
		);
		expect(screen.getByText("Auto-declined")).toBeInTheDocument();
	});

	// An auto-review's `files` are bare paths, while a file_change's are objects. Same
	// key on the wire, different shape, discriminated only by the kind.
	it("lists the paths an action was allowed to touch", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "auto_review",
					summary: "changes to 2 file(s)",
					detail: { status: "approved", files: ["src/a.ts", "src/b.ts"] },
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("src/a.ts").closest("[data-step-file-chip]")).toHaveAttribute("data-step-file-chip", "file");
		expect(screen.getByText("src/b.ts").closest("[data-step-file-chip]")).toHaveAttribute("data-step-file-chip", "file");
	});
});

describe("system events", () => {
	it("draws nothing when the provider rerouted the model", () => {
		const { container } = render(
			<ActivityRow
				activity={activity({
					activityKind: "system",
					summary: "Model rerouted",
					detail: {
						event: "model.rerouted",
						fromModel: "gpt-5.6-terra",
						toModel: "gpt-5.6-terra-mini",
						reason: "at capacity",
					},
				})}
			/>,
		);
		expect(container).toBeEmptyDOMElement();
	});

	it("records where the provider demanded credentials", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "system",
					status: "failed",
					summary: "The provider needs you to sign in again",
					detail: { event: "auth.reauth_required", reason: "refresh token rejected" },
				})}
			/>,
		);
		expect(screen.getByText(/asked you to sign in again/i)).toBeInTheDocument();
		expect(screen.getByText("refresh token rejected")).toBeInTheDocument();
	});
});

describe("steer message", () => {
	it("shows the user's own words and says they landed mid-turn", () => {
		render(
			<SteerMessage
				sessionId="ao-1"
				activity={activity({
					activityKind: "system",
					summary: "Skip the integration tests",
					detail: { event: "steer", text: "Skip the integration tests", origin: "human" },
				})}
			/>,
		);
		expect(screen.getByText("Skip the integration tests")).toBeInTheDocument();
		expect(screen.getByText(/Steered/i)).toBeInTheDocument();
	});

	it("draws a steered chat excerpt as its quote, without the placeholder message", () => {
		render(
			<SteerMessage
				sessionId="ao-1"
				activity={activity({
					activityKind: "system",
					summary: "Use the attached 1 chat excerpt(s) as context",
					detail: {
						event: "steer",
						text: "Use the attached 1 chat excerpt(s) as context",
						origin: "human",
						content: [{
							type: "excerpt",
							excerpt: { reference: { id: "ex-1", messageId: "m-1", revision: 0 }, selectedText: "Split across two pastes" },
						}],
					},
				})}
			/>,
		);
		expect(screen.queryByText(/Use the attached/)).not.toBeInTheDocument();
		expect(screen.queryByText("excerpt")).not.toBeInTheDocument();
		expect(screen.getByText("“Split across two pastes”")).toBeInTheDocument();
	});

	it("keeps an automation steer's annotation and comment", async () => {
		const user = userEvent.setup();
		render(
			<SteerMessage
				sessionId="target-1"
				activity={activity({
					activityKind: "system",
					summary: "[from worker-1] look at this",
					detail: {
						event: "steer",
						text: "[from worker-1] look at this",
						origin: "human",
						senderSessionId: "worker-1",
						content: [{
							type: "excerpt",
							excerpt: { reference: { id: "ex-1", messageId: "m-1", revision: 0, comment: "Why twice?" }, selectedText: "Split across two pastes" },
						}],
					},
				})}
			/>,
		);
		await user.click(screen.getByRole("button"));
		expect(screen.getByText("look at this")).toBeInTheDocument();
		expect(screen.getByText("“Split across two pastes”")).toBeInTheDocument();
		expect(screen.getByText("Why twice?")).toBeInTheDocument();
	});

	it("renders a CLI steer as an attributed automation disclosure with a session link", async () => {
		const user = userEvent.setup();
		render(
			<SteerMessage
				sessionId="target-1"
				activity={activity({
					activityKind: "system",
					summary: "[from worker-1] focus on the API",
					detail: {
						event: "steer",
						text: "[from worker-1] focus on the API",
						origin: "human",
						senderSessionId: "worker-1",
						senderProjectId: "project-1",
						senderDisplayName: "Backend worker",
					},
				})}
			/>,
		);
		expect(screen.getByRole("link", { name: "Backend worker" })).toHaveAttribute(
			"href",
			"ao://sessions/project-1/worker-1",
		);
		expect(screen.queryByText("focus on the API")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button"));
		expect(screen.getByText("focus on the API")).toBeInTheDocument();
	});

	it("renders an idle automation message with the same sender disclosure and link", async () => {
		const user = userEvent.setup();
		const message: ConversationMessage = {
			kind: "message",
			id: "message-1",
			sequence: 1,
			revision: 0,
			role: "user",
			origin: "automation",
			text: "[from worker-1] use the simpler approach",
			streaming: false,
			senderSessionId: "worker-1",
			senderProjectId: "project-1",
			senderDisplayName: "Backend worker",
			createdAt: new Date().toISOString(),
		};
		render(<OriginMessage message={message} />);

		expect(screen.getByRole("link", { name: "Backend worker" })).toHaveAttribute(
			"href",
			"ao://sessions/project-1/worker-1",
		);
		expect(screen.queryByText("use the simpler approach")).not.toBeInTheDocument();
		await user.click(screen.getByRole("button"));
		expect(screen.getByText("use the simpler approach")).toBeInTheDocument();
		expect(screen.queryByText("[from worker-1] use the simpler approach")).not.toBeInTheDocument();
	});

	it("keeps long attributed steers consistent with automation reports", async () => {
		const user = userEvent.setup();
		const body = `${"A long steering report. ".repeat(30)}See ao://sessions/project-2/worker-2`;
		render(
			<SteerMessage
				sessionId="target-1"
				activity={activity({
					activityKind: "system",
					summary: `[from worker-2] ${body}`,
					detail: {
						event: "steer",
						text: `[from worker-2] ${body}`,
						origin: "human",
						senderSessionId: "worker-2",
						senderProjectId: "project-1",
						senderDisplayName: "A very long backend worker display name that should truncate",
					},
				})}
			/>,
		);

		const label = screen.getByText(/A very long backend worker/);
		expect(label.closest(".cursor-chat-origin-message")).toContainElement(label);
		const toggle = screen.getByRole("button");
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		await user.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByRole("link", { name: "ao://sessions/project-2/worker-2" })).toHaveAttribute(
			"href",
			"ao://sessions/project-2/worker-2",
		);
	});

	it("loads an automation steer's image only once its disclosure is opened", async () => {
		const user = userEvent.setup();
		const steer = (body: string) => (
			<SteerMessage
				sessionId="target-1"
				activity={activity({
					activityKind: "system",
					summary: `[from worker-2] ${body}`,
					detail: { event: "steer", text: `[from worker-2] ${body}`, origin: "human", senderSessionId: "worker-2", senderProjectId: "project-1" },
				})}
			/>
		);
		const pixel = 'img[src="https://example.org/pixel.png"]';
		const short = render(steer("![status](https://example.org/pixel.png) all green"));
		expect(document.querySelector(pixel)).toBeNull();
		short.unmount();

		render(steer(`![status](https://example.org/pixel.png) ${"A long steering report. ".repeat(30)}`));
		expect(document.querySelector(pixel)).toBeNull();
		await user.click(screen.getByRole("button"));
		expect(document.querySelector(pixel)).not.toBeNull();
	});
});

describe("provider error", () => {
	const envelope = JSON.stringify({
		error: {
			message: "Reconnecting... [1/5] ",
			codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
			additionalDetails:
				"stream disconnected before completion: You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing",
		},
		threadId: "019feb6c-42f9-7411-b296-fc694ae7c69e",
		turnId: "019ffd9d-714c-7d31-932f-4e7c10cf5a82",
		willRetry: true,
	});
	// What AO persists: the Codex envelope, prefixed, in summary and detail.error.
	const stored = `provider error: ${envelope.length > 400 ? `${envelope.slice(0, 400)}…` : envelope}`;

	it("unwraps the truncated prefixed payload AO actually stores", () => {
		expect(envelope.length).toBeGreaterThan(400);
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: stored,
					detail: { error: stored },
				})}
			/>,
		);
		expect(screen.getByText("Reconnecting... [1/5]")).toBeInTheDocument();
		expect(screen.getByText(/You have no credits remaining/i)).toBeInTheDocument();
		expect(
			screen.getByRole("link", {
				name: "https://platform.openai.com/settings/organization/billing",
			}),
		).toHaveAttribute("href", "https://platform.openai.com/settings/organization/billing");
		// The raw envelope must not paint as the row label — that is what overflowed the column.
		expect(screen.queryByText(/codexErrorInfo/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/provider error:/i)).not.toBeInTheDocument();
	});

	it("reads normalized opaque text without a JSON dump", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: "Reconnecting... [1/5]\n\nYou have no credits remaining. Add credits at https://platform.openai.com/settings/organization/billing",
					detail: {
						error: "Reconnecting... [1/5]\n\nYou have no credits remaining. Add credits at https://platform.openai.com/settings/organization/billing",
					},
				})}
			/>,
		);
		expect(screen.getByText(/Reconnecting\.\.\. \[1\/5\]/)).toBeInTheDocument();
		expect(screen.getByText(/You have no credits remaining/i)).toBeInTheDocument();
		expect(
			screen.getByRole("link", {
				name: "https://platform.openai.com/settings/organization/billing",
			}),
		).toHaveAttribute("href", "https://platform.openai.com/settings/organization/billing");
		expect(screen.queryByText(/codexErrorInfo/i)).not.toBeInTheDocument();
	});

	it("renders an arbitrary provider web URL as its site's chip and opens it externally", async () => {
		const user = userEvent.setup();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: "Custom provider request failed",
					detail: {
						message: "Custom provider request failed",
						error: "Review the provider account at http://billing.example.test/renew.",
					},
				})}
			/>,
		);

		const link = screen.getByRole("link", { name: "http://billing.example.test/renew" });
		// The chip shows the site; the whole address is its tooltip, so two pages on one site tell apart.
		expect(link).toHaveTextContent("billing.example.test");
		expect(link).toHaveAttribute("title", "http://billing.example.test/renew");
		expect(link).toHaveAttribute("href", "http://billing.example.test/renew");
		await user.click(link);
		expect(openExternal).toHaveBeenCalledWith("http://billing.example.test/renew");
		openExternal.mockRestore();
	});

	it("renders a separate provider action URL as its site's chip", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: "Request failed",
					detail: {
						message: "Request failed",
						error: "You have no credits remaining.",
						actionUrl: "https://platform.openai.com/settings/organization/billing",
					},
				})}
			/>,
		);

		expect(screen.getByText(/You have no credits remaining/i)).toBeInTheDocument();
		expect(
			screen.getByRole("link", {
				name: "https://platform.openai.com/settings/organization/billing",
			}),
		).toHaveAttribute("href", "https://platform.openai.com/settings/organization/billing");
	});

	it("leaves non-web provider destinations as inert text", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: "Request failed",
					detail: {
						message: "Request failed",
						error: "Run javascript:alert('owned') to continue.",
						actionUrl: "file:///tmp/provider-help.html",
					},
				})}
			/>,
		);

		expect(screen.getByText(/javascript:alert/)).toBeInTheDocument();
		expect(screen.getByText("file:///tmp/provider-help.html")).toBeInTheDocument();
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
	});

	it("keeps plain-language errors readable without a JSON dump", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: "stream disconnected before completion: You have no credits remaining",
				})}
			/>,
		);
		expect(screen.getByText(/no credits remaining/i)).toBeInTheDocument();
	});

	it("stays inside the chat column instead of widening it", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: stored,
				})}
			/>,
		);
		const row = screen.getByText("Reconnecting... [1/5]").closest("div.min-w-0.max-w-full");
		expect(row?.className).toMatch(/overflow-hidden/);
	});

	it("does not mark historical reconnect rows as live alerts", () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "error",
					status: "failed",
					summary: stored,
				})}
			/>,
		);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});

describe("command terminal input", () => {
	it("shows what the agent typed apart from what the command printed", async () => {
		render(
			<ActivityRow
				activity={activity({
					summary: "go test ./...",
					detail: {
						output: "running tests\n",
						outputSource: "stream",
						// One unprintable byte. Stripping it would leave an empty box where the
						// interesting thing happened.
						terminalInput: "\u0003",
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		expect(screen.getByText("Agent typed")).toBeInTheDocument();
		expect(screen.getByText("^C")).toBeInTheDocument();
	});

	it("strips escape sequences out of command output", async () => {
		const { container } = render(
			<ActivityRow
				activity={activity({
					summary: "go test ./...",
					detail: {
						output: "\u001b[32mok\u001b[0m  pkg/a\ndownloading  10%\rdownloading 100%\n",
						outputSource: "aggregate",
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button"));
		const pre = container.querySelector("pre");
		expect(pre?.textContent).toBe("ok  pkg/a\ndownloading 100%\n");
	});
});

describe("file changes", () => {
	const edit = activity({
		activityKind: "file_change",
		summary: "Edited 2 files",
		detail: {
			files: [
				{
					path: "src/a.ts",
					status: "modified",
					additions: 2,
					deletions: 1,
					patch: "@@ -1 +1,2 @@\n-old\n+new\n+more\n",
				},
				{ path: "src/gone.ts", status: "deleted", additions: 0, deletions: 40 },
			],
		},
	});

	it("shows a status per file, which no client could read before", async () => {
		render(<ActivityRow activity={edit} />);
		await userEvent.click(screen.getByRole("button", { name: /Edited 2 files/ }));
		expect(screen.getByText("modified")).toBeInTheDocument();
		expect(screen.getByText("deleted")).toBeInTheDocument();
	});

	it("opens a file's own patch", async () => {
		render(<ActivityRow activity={edit} />);
		await userEvent.click(screen.getByRole("button", { name: /Edited 2 files/ }));
		await userEvent.click(screen.getByRole("button", { name: /src\/a\.ts/ }));
		// The card numbers the lines from the hunk's range instead of printing it.
		const card = document.querySelector('[data-chat-file-card="edit"]');
		expect(card).toHaveTextContent("src/a.ts");
		expect(card?.querySelectorAll("[data-tool-diff-row]").length).toBeGreaterThan(0);
		expect(screen.queryByText(/@@ -1 \+1,2 @@/)).not.toBeInTheDocument();
	});

	it("opens a single-file edit straight onto its patch without listing the file again", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edited 1 file",
					detail: {
						files: [
							{
								path: "src/FAQ.tsx",
								status: "modified",
								additions: 1,
								deletions: 1,
								patch: "@@ -1 +1 @@\n-old\n+new\n",
							},
						],
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /Edited/ }));
		// Straight onto the file's card, not a one-item "Edited FAQ.tsx" list.
		const card = document.querySelector('[data-chat-file-card="edit"]');
		expect(card).toHaveTextContent("src/FAQ.tsx");
		// The number, the screen-reader word for the side, then the line.
		expect(card?.querySelector('[data-kind="del"]')).toHaveTextContent("1Removed old");
		expect(card?.querySelector('[data-kind="add"]')).toHaveTextContent("1Added new");
		expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
	});

	// A file with no patch is not a button: a control that does nothing when pressed
	// is worse than plain text.
	it("does not offer to open a file that carries no patch", async () => {
		render(<ActivityRow activity={edit} />);
		await userEvent.click(screen.getByRole("button", { name: /Edited 2 files/ }));
		expect(screen.queryByRole("button", { name: /src\/gone\.ts/ })).not.toBeInTheDocument();
	});

	it("says a patch stops early rather than presenting it as the whole change", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edited 1 file",
					detail: {
						files: [
							{
								path: "src/big.ts",
								status: "added",
								additions: 900,
								deletions: 0,
								patch: "line\n".repeat(3),
								patchTruncated: true,
							},
						],
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /Created/ }));
		expect(screen.getByText(/longer than Orchestrator stores/i)).toBeInTheDocument();
	});

	// Rows written by earlier builds carry no status. The file is still drawn, as a
	// modification, rather than being dropped for lacking a field.
	it("draws a file whose status predates the daemon normalizing it", async () => {
		render(
			<ActivityRow
				activity={activity({
					activityKind: "file_change",
					summary: "Edited 2 files",
					detail: {
						files: [
							{ path: "src/legacy.ts", additions: 3, deletions: 1 },
							{ path: "src/other.ts", status: "added", additions: 1, deletions: 0 },
						],
					},
				})}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /Edited 2 files/ }));
		expect(screen.getByText("legacy.ts")).toBeInTheDocument();
		expect(screen.getByText("modified")).toBeInTheDocument();
	});

	it("shows an edited file's whole path in a tooltip on its chip", async () => {
		const user = userEvent.setup();
		render(<ActivityRow activity={edit} />);
		await user.click(screen.getByRole("button", { name: /Edited 2 files/ }));
		await user.hover(screen.getByText("a.ts"));
		// The chip shows the base name; the tooltip tells same-named files apart.
		expect(await screen.findByRole("tooltip")).toHaveTextContent("src/a.ts");
	});
});
