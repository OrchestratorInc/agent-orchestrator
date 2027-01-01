import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ComposerSuggestMenu } from "./ComposerSuggestMenu";

describe("ComposerSuggestMenu", () => {
	it("marks each file row with its file type's icon, like the Files panel", () => {
		render(
			<ComposerSuggestMenu
				id="mention"
				kind="file"
				highlighted={0}
				onPick={() => {}}
				items={[
					{ value: "src/Button.tsx", label: "Button.tsx", detail: "src" },
					{ value: "src/index.ts", label: "index.ts", detail: "src" },
				]}
			/>,
		);
		const [tsx, ts] = screen.getAllByRole("option").map((row) => row.querySelector("svg"));
		expect(tsx).not.toBeNull();
		expect(ts).not.toBeNull();
		// The old generic icons drew .tsx and .ts the same; the file-type set does not.
		expect(tsx!.innerHTML).not.toBe(ts!.innerHTML);
	});

	it("marks rows that open a level and draws no return glyph", () => {
		render(
			<ComposerSuggestMenu
				id="slash"
				kind="skill"
				highlighted={0}
				onPick={() => {}}
				items={[
					{ value: "\u0000open:skills", label: "Skills", opens: ["skills"], icon: { kind: "group", group: "skills" } },
					{ value: "review", label: "review" },
				]}
			/>,
		);
		const [group, skill] = screen.getAllByRole("option");
		expect(group.getAttribute("aria-expanded")).toBe("false");
		expect(skill.hasAttribute("aria-expanded")).toBe(false);
		// A group row has its icon and the chevron; a plain row only its icon.
		expect(group.querySelectorAll("svg")).toHaveLength(2);
		expect(skill.querySelectorAll("svg")).toHaveLength(1);
	});

	it("draws an orchestrator's session as its bot, in the bot's colour, like a picked bot", () => {
		render(
			<ComposerSuggestMenu
				id="mention"
				kind="file"
				highlighted={0}
				onPick={() => {}}
				items={[
					{ value: "ao://sessions/web/orch-1", label: "Bo", reference: { kind: "session", href: "ao://sessions/web/orch-1", title: "Bo", provider: "claude-code", look: "green" } },
					{ value: "bot:docs", label: "Dee", mention: { kind: "bot", id: "docs", name: "Dee", look: "green" } },
					{ value: "ao://sessions/web/w-1", label: "Fix login", reference: { kind: "session", href: "ao://sessions/web/w-1", title: "Fix login", provider: "codex" } },
				]}
			/>,
		);
		const [orchestrator, bot, worker] = screen.getAllByRole("option").map((row) => row.querySelector("[data-bot-color]")?.getAttribute("data-bot-color"));
		expect(orchestrator).toBe("green");
		expect(orchestrator).toBe(bot);
		expect(worker).toBeUndefined();
	});
});
