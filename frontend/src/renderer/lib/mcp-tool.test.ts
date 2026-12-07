// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationActivity } from "../types/conversation";
import {
	aoToolView,
	computerUseStep,
	getReplToolActivity,
	getReplToolIconKind,
	isShownAORender,
	mcpResultTexts,
	mcpToolArguments,
	mcpToolName,
	replExecutableText,
	replTitle,
	summarizeCanvasRun,
} from "./mcp-tool";

describe("computerUseStep", () => {
	it("names a timeline step the way the chat names the call", () => {
		expect(computerUseStep("press_key", { key: "return", modifiers: ["cmd"] }, false)).toEqual({ label: "Pressed ⌘Return" });
		expect(computerUseStep("run_steps", { app: "Notes", steps: [{}, {}] }, false).label).toBe("Took 2 actions in Notes");
		expect(computerUseStep("type_text", { text: "x" }, true, "not focused (COMPUTER_USE_CALL_FAILED) [request h/1]")).toEqual({
			label: "Couldn't type",
			error: "Not focused",
		});
	});

	it("falls back to the tool's name", () => {
		expect(computerUseStep("get_desktop_state", undefined, false).label).toBe("Get desktop state");
	});
});

// The shapes below are copied from rows the two harnesses recorded in a dev app.

function activity(overrides: Partial<ConversationActivity> = {}): ConversationActivity {
	return {
		kind: "activity",
		id: "a1",
		sequence: 1,
		revision: 1,
		createdAt: "2026-11-08T00:00:00Z",
		activityKind: "mcp_tool",
		status: "completed",
		summary: "",
		...overrides,
	};
}

/** Claude Code over ACP: internal name as the title, arguments under `input`. */
function claude(tool: string, input: unknown, content: string[], status: ConversationActivity["status"] = "completed") {
	return activity({
		status,
		summary: `mcp__ao__${tool}`,
		detail: {
			protocol: "acp",
			toolKind: "other",
			providerToolName: `mcp__ao__${tool}`,
			input,
			content: content.map((text) => ({ type: "content", content: { type: "text", text } })),
		} as ConversationActivity["detail"],
	});
}

/** Codex: server and tool sent apart, the MCP result under `result`. A tool error still arrives completed. */
function codex(tool: string, args: unknown, texts: string[]) {
	return activity({
		summary: `Called ao/${tool}`,
		detail: {
			server: "ao",
			toolName: tool,
			arguments: args,
			result: { content: texts.map((text) => ({ type: "text", text })), structuredContent: null, _meta: null },
		},
	});
}

const REPORT = JSON.stringify({
	width: 720,
	contentHeight: 87,
	consoleMessages: [
		{ level: "error", text: "test error" },
		{ level: "warning", text: "Electron Security Warning (Insecure Content-Security-Policy)" },
	],
	note: "The check ran without network access, as your sandbox has none. Remote resources did not load.",
});
const CLEAN_REPORT = JSON.stringify({ width: 720, contentHeight: 87, consoleMessages: [] });

describe("mcpToolName", () => {
	it("reads Claude Code's internal name and Codex's summary the same way", () => {
		expect(mcpToolName(claude("html_preview", {}, []))).toEqual({ server: "ao", tool: "html_preview" });
		expect(mcpToolName(codex("html_preview", {}, []))).toEqual({ server: "ao", tool: "html_preview" });
		expect(mcpToolName(activity({ summary: "Called linear/create_issue" }))).toEqual({
			server: "linear",
			tool: "create_issue",
		});
		expect(mcpToolName(activity({ summary: "mcp__claude_ai_Claude_Docs__guide" }))).toEqual({
			server: "claude_ai_Claude_Docs",
			tool: "guide",
		});
	});

	it("leaves a built-in tool with its own name and no server", () => {
		expect(mcpToolName(activity({ summary: "ToolSearch", detail: { providerToolName: "ToolSearch" } }))).toEqual({
			tool: "ToolSearch",
			server: undefined,
		});
	});
});

describe("mcpToolArguments", () => {
	it("reads Codex's arguments and Claude Code's input", () => {
		expect(mcpToolArguments(codex("html_render", { title: "A" }, []))).toEqual({ title: "A" });
		expect(mcpToolArguments(claude("html_render", { title: "B" }, []))).toEqual({ title: "B" });
	});
});

describe("mcpResultTexts", () => {
	it("drops Claude Code's saved-image line and unfences its error text", () => {
		const call = claude("html_preview", {}, [
			"[Image: source: /Users/x/.claude/projects/p/tool-results/mcp-ao-blob-1.png]",
			"```\ninvalid render: the page is empty (RENDER_INVALID)\n```",
		]);
		expect(mcpResultTexts(call)).toEqual(["invalid render: the page is empty (RENDER_INVALID)"]);
	});
});

describe("aoToolView: pages", () => {
	it("names a clean preview and nothing else", () => {
		const view = aoToolView(claude("html_preview", { html: "<p>x</p>" }, [CLEAN_REPORT]));
		expect(view).toMatchObject({ label: "Previewed the page", state: "completed" });
		expect(view?.note).toBeUndefined();
		expect(view?.lines).toBeUndefined();
	});

	it("counts console errors, lists them, and leaves out sizes, warnings and the note to the agent", () => {
		const view = aoToolView(codex("html_preview", { width: 720 }, [REPORT]));
		expect(view).toMatchObject({ label: "Previewed the page", note: "1 console error" });
		expect(view?.lines).toEqual([{ tone: "error", text: "test error" }]);
		expect(JSON.stringify(view)).not.toMatch(/720|87|sandbox|Electron/);
	});

	it("treats a Codex preview that came back without its report as failed", () => {
		const view = aoToolView(codex("html_preview", {}, ["UnknownVizError (RENDER_CHECK_FAILED) [request host/abc-000927]"]));
		expect(view).toMatchObject({ label: "Couldn't preview the page", state: "failed", error: "UnknownVizError" });
	});

	it("hides a shown page and keeps a failed one, in both harnesses", () => {
		const shown = "Shown above your reply (render 75b1). Do not describe the page; add only what it does not say.";
		expect(isShownAORender(claude("html_render", {}, [shown]))).toBe(true);
		expect(isShownAORender(codex("html_render", {}, [shown]))).toBe(true);

		const claudeFailed = claude("html_render", { html: "" }, ["```\ninvalid render: the page is empty (RENDER_INVALID) [request h/x-1]\n```"], "failed");
		const codexFailed = codex("html_render", { html: "" }, ["invalid render: the page is empty (RENDER_INVALID) [request h/x-2]"]);
		for (const call of [claudeFailed, codexFailed]) {
			expect(isShownAORender(call)).toBe(false);
			expect(aoToolView(call)).toMatchObject({
				label: "Couldn't show the page",
				state: "failed",
				error: "Invalid render: the page is empty",
			});
		}
	});

	it("says what is happening while a page call runs", () => {
		expect(aoToolView(claude("html_preview", {}, [], "running"))?.label).toBe("Previewing the page");
		const rendering = claude("html_render", {}, [], "running");
		expect(aoToolView(rendering)?.label).toBe("Showing the page");
		expect(isShownAORender(rendering)).toBe(false);
	});

	it("hides a posted media call once shown and surfaces failures", () => {
		const posted = "Shown above your reply (media m1.mp4). Do not describe the video; add only what it does not say.";
		expect(isShownAORender(claude("media_post", { path: "/tmp/demo.mp4" }, [posted]))).toBe(true);
		expect(isShownAORender(codex("media_post", { path: "/tmp/demo.mp4" }, [posted]))).toBe(true);

		const running = claude("media_post", { path: "/tmp/demo.mp4" }, [], "running");
		expect(aoToolView(running)?.label).toBe("Posting media");
		expect(isShownAORender(running)).toBe(false);

		const failed = claude("media_post", { path: "/tmp/bad.txt" }, ["invalid media: unsupported format (MEDIA_INVALID) [request h/x-1]"], "failed");
		expect(isShownAORender(failed)).toBe(false);
		expect(aoToolView(failed)).toMatchObject({
			label: "Couldn't post media",
			state: "failed",
			error: "Invalid media: unsupported format",
		});
	});
});

describe("aoToolView: computer use", () => {
	it.each([
		["launch_app", { name: "Calculator" }, "Opened Calculator"],
		["launch_app", { name: "/Applications/Xcode.app" }, "Opened Xcode"],
		["launch_app", { bundle_id: "com.apple.calculator" }, "Opened com.apple.calculator"],
		["list_windows", { app: "Calculator" }, "Looked at Calculator windows"],
		["list_windows", {}, "Looked at open windows"],
		["get_window_state", { pid: 1, window_id: 2 }, "Looked at a window"],
		["bring_to_front", { pid: 1 }, "Brought an app to the front"],
		["click", { element_token: "s00000001:5" }, "Clicked"],
		["click", { x: 1, y: 2, button: "right" }, "Right-clicked"],
		["click", { x: 1, y: 2, count: 2 }, "Double-clicked"],
		["click", { x: 1, y: 2, modifier: ["cmd"] }, "⌘-clicked"],
		["type_text", { text: "12" }, 'Typed "12"'],
		["press_key", { key: "return" }, "Pressed Return"],
		["press_key", { key: "s", modifiers: ["cmd", "shift"] }, "Pressed ⌘⇧S"],
	])("%s %j reads %s", (tool, input, label) => {
		expect(aoToolView(claude(tool, input, ["✅ Performed AXPress on [5] AXButton \"\".\n\nwindow_id=1634 pid=92562"]))?.label).toBe(label);
	});

	it("never opens onto the agent's accessibility tree", () => {
		const view = aoToolView(claude("get_window_state", { pid: 1, window_id: 2 }, ["window_id=1634 pid=92562 size=460x816\n- [0] AXWindow"]));
		expect(view?.text).toBeUndefined();
		expect(view?.lines).toBeUndefined();
	});

	it("shows the whole of a typed text only when the label had to cut it", () => {
		const long = "The quick brown fox jumps over the lazy dog, twice over";
		const view = aoToolView(claude("type_text", { text: long }, []));
		expect(view?.label).toBe('Typed "The quick brown fox jumps over the lazy…"');
		expect(view?.text).toBe(long);
		expect(aoToolView(claude("type_text", { text: "12" }, []))?.text).toBeUndefined();
	});

	it("keeps a tool's name as written when stripping the code and request from its error", () => {
		const call = claude(
			"type_text",
			{ pid: 1, text: "12" },
			["type_text needs the element_token of the field to type into. (COMPUTER_USE_TEXT_TARGET_REQUIRED) [request h/2z80-001806]"],
			"failed",
		);
		expect(aoToolView(call)).toMatchObject({
			label: "Couldn't type",
			error: "type_text needs the element_token of the field to type into.",
		});
	});

	it("lists run_steps in plain words and says where a batch stopped", () => {
		const steps = [
			{ click: { name: "All Clear", role: "button" } },
			{ tool: "press_key", args: { key: "s", modifiers: ["cmd"] } },
			{ type_text: { text: "hello" } },
		];
		const done = aoToolView(claude("run_steps", { app: "Calculator", steps }, ["run_steps: 3/3 steps ok\n1. click ok"]));
		expect(done).toMatchObject({ label: "Took 3 actions in Calculator", state: "completed" });
		expect(done?.lines?.map((line) => line.text)).toEqual(['1. Clicked "All Clear"', "2. Pressed ⌘S", '3. Typed "hello"']);

		const stopped = aoToolView(claude("run_steps", { app: "Calculator", steps }, ["run_steps: 1/3 steps ok\n1. click ok\n2. press_key failed"]));
		expect(stopped).toMatchObject({ label: "Stopped in Calculator at step 2 of 3", state: "failed" });
		expect(stopped?.lines?.[1]).toEqual({ tone: "error", text: "2. Pressed ⌘S" });
	});

	it("leaves an ao tool this build does not know to the generic row", () => {
		expect(aoToolView(claude("zoom", {}, []))).toBeUndefined();
		expect(aoToolView(activity({ summary: "Called linear/create_issue" }))).toBeUndefined();
	});
});

describe("aoToolView: browser_run narration", () => {
	it("strips strings and block/line comments in replExecutableText", () => {
		const raw = [
			"// page.click('#commented')",
			"/* tabs[0].goto('https://x.test') */",
			'const a = "page.goto(\\"escaped\\")";',
			"const b = 'gmail.search()';",
			"const c = `openTab()`;",
			"console.log(a, b, c);",
		].join("\n");
		const stripped = replExecutableText(raw);
		expect(stripped).not.toContain("page.click");
		expect(stripped).not.toContain("tabs[0]");
		expect(stripped).not.toContain("page.goto");
		expect(stripped).not.toContain("gmail.search");
		expect(stripped).not.toContain("openTab");
		expect(stripped).toContain("console.log(a, b, c);");
	});

	it("derives Aside-parity icon kinds, activities, and fallback titles", () => {
		expect(getReplToolIconKind({ code: "await page.click('#buy')" })).toBe("click");
		expect(getReplToolIconKind({ code: "await openTab('https://a.test')" })).toBe("tab");
		expect(getReplToolIconKind({ code: "const s = await snapshot(page)" })).toBe("screenshot");
		expect(getReplToolIconKind({ title: "Type email", code: "await page.fill('#e', 'x')" })).toBe("type");
		expect(getReplToolIconKind({ title: "Scroll results", code: "await page.mouse.wheel(0, 500)" })).toBe("scroll");
		expect(getReplToolIconKind({ code: "await page.goto('https://a.test')" })).toBe("browser");
		expect(getReplToolIconKind({ code: "const x = 'page.click()'; console.log(x);" })).toBe("code");
		expect(getReplToolIconKind({ code: "await gmail.search('invoice')" })).toBe("email");

		expect(getReplToolActivity({ code: "await page.goto('https://a.test')" })).toEqual({
			target: "the web",
			action: "browse",
		});
		expect(getReplToolActivity({ code: "console.log(1 + 2)" })).toEqual({
			target: "code",
			action: "other",
		});
		expect(getReplToolActivity({ code: "", reset: true })).toEqual({
			target: "browser session",
			action: "reset",
		});
		expect(getReplToolActivity({ code: "await gmail.search('q')" })).toEqual({
			target: "Gmail",
			action: "search",
		});
		expect(getReplToolActivity({ code: "await slack.chat.postMessage({})" })).toEqual({
			target: "Slack",
			action: "send",
		});
		expect(getReplToolActivity({ code: "await notion.createPage({})" })).toEqual({
			target: "Notion",
			action: "create",
		});
		expect(getReplToolActivity({ code: "await gmail.list(); await slack.conversations.list();" })).toEqual({
			target: "Gmail and Slack",
			action: "other",
		});
		expect(
			getReplToolActivity({ code: "await gmail.list(); await slack.list(); await notion.list();" }),
		).toEqual({
			target: "apps",
			action: "other",
		});

		expect(replTitle("await page.goto('https://a.test')")).toBe("Browse the web");
		expect(replTitle("console.log(1 + 1)")).toBe("Run code");
		expect(replTitle("", { reset: true })).toBe("Reset browser session");
		expect(replTitle("await gmail.search('receipts')")).toBe("Search Gmail");
		expect(replTitle("await slack.chat.postMessage({})")).toBe("Send via Slack");
	});

	it("uses sanitized single-line title when provided, falls back to replTitle, and exposes script on expand", () => {
		const withTitle = aoToolView(
			claude(
				"browser_run",
				{
					title: "  Searching\nshowtimes\ton BookMyShow  ",
					code: "  await page.goto('https://bms.test');\nconst s = await snapshot(page);  ",
				},
				["<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>\n- title: \"BMS\"\n<<<END UNTRUSTED EXTERNAL CONTENT>>>"],
			),
		);
		expect(withTitle).toEqual({
			label: "Searching showtimes on BookMyShow",
			state: "completed",
			text: "await page.goto('https://bms.test');\nconst s = await snapshot(page);",
		});

		// Truncates titles longer than 120 chars to a single line with ellipsis
		const longTitle = "A".repeat(130);
		const truncated = aoToolView(claude("browser_run", { title: longTitle, code: "console.log(1)" }, []));
		expect(truncated?.label).toBe(`${"A".repeat(119)}…`);

		// Falls back to replTitle when title is omitted or blank; reset-only has no text body
		expect(aoToolView(claude("browser_run", { title: "   ", code: "await page.click('#go')" }, [], "running"))).toEqual({
			label: "Browse the web",
			state: "running",
			text: "await page.click('#go')",
		});
		expect(aoToolView(codex("browser_run", { reset: true }, ["Browser JS session reset."]))).toEqual({
			label: "Reset browser session",
			state: "completed",
		});
	});

	it("strips untrusted content fences from browser_run error text on failure", () => {
		const failed = aoToolView(
			claude(
				"browser_run",
				{ title: "Submitting order", code: "await page.click('e99')" },
				[
					"<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>\nstep 1 done\n<<<END UNTRUSTED EXTERNAL CONTENT>>>",
					'BrowserEngineError: Ref "e99" is stale (STALE_REFERENCE) [request host/abc-12]',
				],
				"failed",
			),
		);
		expect(failed).toEqual({
			label: "Submitting order",
			state: "failed",
			error: 'Step 1 done\nBrowserEngineError: Ref "e99" is stale',
			text: "await page.click('e99')",
		});
		expect(failed?.error).not.toContain("UNTRUSTED EXTERNAL CONTENT");
	});
});

describe("canvas calls", () => {
	const canvasJSON = JSON.stringify({ canvas: { revision: 2, frames: [{ id: "hero", title: "Kindred — Hero", x: 0, y: 0, width: 1440, height: 900, revision: 2 }] }, ids: ["hero"] });
	const draw = claude("canvas_put_frames", { frames: [{ title: "Kindred — Hero", width: 1440, height: 900, html: "<p>x</p>" }] }, ["Written: hero.", canvasJSON]);
	const edit = claude("canvas_edit_frame", { id: "hero", edits: [{ find: "a", replace: "b" }] }, ["Edited hero: 1 change(s)."]);
	const check = claude("canvas_screenshot", { id: "hero" }, ['{"id":"hero","title":"Kindred — Hero","width":1440,"frameHeight":900,"contentHeight":900,"consoleMessages":[{"level":"error","text":"x is not defined"}]}']);

	it("says what happened to which frame", () => {
		expect(aoToolView(draw)?.label).toBe("Drew “Kindred — Hero”");
		expect(aoToolView(claude("canvas_read", {}, ['{"revision":0,"frames":[]}']))?.label).toBe("Looked at the canvas");
		expect(aoToolView(edit)?.label).toBe("Edited “hero”");
		expect(aoToolView(claude("canvas_resolve_comments", { ids: ["c1", "c2"] }, []))?.label).toBe("Resolved 2 comments");
		expect(aoToolView(claude("canvas_put_frames", { frames: [{ id: "hero", x: 10 }] }, [], "running"))?.label).toBe("Arranging “hero”");
		// AO keeps no arguments past its cap; the answer still names the frame.
		expect(aoToolView(claude("canvas_put_frames", { bytes: 14676, truncated: true }, ["Written: hero.", canvasJSON]))?.label).toBe("Drew “Kindred — Hero”");
		expect(aoToolView(claude("canvas_put_frames", { bytes: 14676, truncated: true }, ["boom"], "failed"))?.label).toBe("Couldn't draw a frame");
	});

	it("opens only onto errors", () => {
		const view = aoToolView(check);
		expect(view).toMatchObject({ label: "Checked “Kindred — Hero”", note: "1 console error" });
		expect(view?.lines).toEqual([{ tone: "error", text: "x is not defined" }]);
		const failed = aoToolView(claude("canvas_edit_frame", { id: "hero", edits: [] }, ["edits[0].find is not in the page"], "failed"));
		expect(failed).toMatchObject({ label: "Couldn't edit “hero”", state: "failed", error: "edits[0].find is not in the page" });
	});

	it("sums up a run of canvas calls in one line", () => {
		const load = activity({ summary: "ToolSearch", detail: { toolName: "ToolSearch", input: { query: "select:mcp__ao__canvas_read,mcp__ao__canvas_put_frames" } } as ConversationActivity["detail"] });
		const read = claude("canvas_read", {}, ['{"revision":0,"frames":[]}']);
		expect(summarizeCanvasRun([load, read, draw, check])).toBe("Drew and checked “Kindred — Hero”");
		expect(summarizeCanvasRun([edit, claude("canvas_screenshot", { id: "hero" }, [])])).toBe("Edited and checked “hero”");
		expect(summarizeCanvasRun([read])).toBe("Looked at the canvas");
		expect(summarizeCanvasRun([read, claude("html_preview", {}, [])])).toBeUndefined();
	});
});
