import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { Platform: { OS: "ios" }, Pressable: host("Pressable"), StyleSheet: { create: (styles: object) => styles }, Text: host("Text"), View: host("View") };
});
vi.mock("@expo/ui/community/menu", async () => {
	const React = await import("react");
	return { MenuView: React.forwardRef(({ children, ...props }: { children?: React.ReactNode }, _ref) => React.createElement("MenuView", props, children)) };
});
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./haptics", () => ({ haptics: { select: () => {} } }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({ textTertiary: "#999", textSecondary: "#666", textPrimary: "#111" }), useThemeState: () => ({ scheme: "light" }) }));

import { WorkerProjectTitle, workerBoardTitle } from "./WorkerProjectTitle";

const projects = [
	{ id: "ao", name: "AO", hostId: "mac", hostName: "Mac" },
	{ id: "web", name: "Web", hostId: "mac", hostName: "Mac" },
];

function render(projectId: string, list = projects, onSelectProject = vi.fn()) {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(createElement(WorkerProjectTitle, { projects: list, environmentId: "all", projectId, onSelectProject })); });
	return renderer.root;
}

describe("WorkerProjectTitle", () => {
	it("titles the board All, or the chosen project", () => {
		expect(workerBoardTitle([{ id: "all", label: "All projects" }, { id: "mac:ao", label: "AO" }], "all")).toBe("All");
		expect(workerBoardTitle([{ id: "all", label: "All projects" }, { id: "mac:ao", label: "AO" }], "mac:ao")).toBe("AO");
	});

	// The title is the filter: a menu of the projects, the current one checked.
	it("opens a menu of the projects with All first, the current one on", () => {
		const root = render("all");
		const menu = root.findByType("MenuView" as never);
		expect(menu.props.actions.map((action: { title: string; state: string }) => [action.title, action.state])).toEqual([["All", "on"], ["AO", "off"], ["Web", "off"]]);
		expect(root.findAllByType("Text" as never).find((node) => (node.type as unknown) === "Text")?.props.children).toBe("All");
		expect(root.findAllByType("AppSymbol" as never).map((node) => node.props.name)).toEqual(["chevronDown"]);
	});

	it("chooses another project, and nothing for the one in force", () => {
		const onSelectProject = vi.fn();
		const root = render("all", projects, onSelectProject);
		const menu = root.findByType("MenuView" as never);
		const id = menu.props.actions[1].id;
		act(() => menu.props.onPressAction({ nativeEvent: { event: "all" } }));
		expect(onSelectProject).not.toHaveBeenCalled();
		act(() => menu.props.onPressAction({ nativeEvent: { event: id } }));
		expect(onSelectProject).toHaveBeenCalledWith(id);
	});

	// With one project there is nothing to choose: the title stands alone, with no chevron.
	it("is a plain title with one project", () => {
		const root = render("all", [projects[0]]);
		expect(root.findAllByType("MenuView" as never)).toHaveLength(0);
		expect(root.findAllByType("AppSymbol" as never)).toHaveLength(0);
	});
});
