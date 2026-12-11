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

	it("colors each top-level row's icon and keeps rows inside a level muted", () => {
		render(
			<ComposerSuggestMenu
				id="slash"
				kind="skill"
				highlighted={0}
				onPick={() => {}}
				items={[
					{ value: "\u0000open:skills", label: "Skills", opens: ["skills"], icon: { kind: "group", group: "skills" } },
					{ value: "\u0000feature:browser", label: "Browser", icon: { kind: "feature", id: "browser" } },
					{ value: "\u0000feature:artifact", label: "Create artifact", icon: { kind: "feature", id: "artifact" } },
					{ value: "\u0000open:artifacts", label: "Artifacts", opens: ["artifacts"], icon: { kind: "group", group: "artifacts" } },
					{ value: "\u0000open:skills\u0000ce", label: "Ce", opens: ["skills", "ce"], icon: { kind: "group", group: "plugin" } },
					{ value: "review", label: "review", icon: { kind: "skill" } },
				]}
			/>,
		);
		const glyph = (row: HTMLElement) => row.querySelector("span[aria-hidden]")!.className;
		const [skills, browser, createArtifact, artifacts, plugin, skill] = screen.getAllByRole("option");
		expect(glyph(skills)).toContain("[&_svg]:text-(--account-color-violet)!");
		expect(glyph(browser)).toContain("[&_svg]:text-(--account-color-teal)!");
		// One thing keeps one color: creating an artifact and the Artifacts group match.
		expect(glyph(createArtifact)).toContain("[&_svg]:text-(--account-color-orange)!");
		expect(glyph(artifacts)).toContain("[&_svg]:text-(--account-color-orange)!");
		expect(glyph(plugin)).not.toContain("--account-color");
		expect(glyph(skill)).not.toContain("--account-color");
	});
});
