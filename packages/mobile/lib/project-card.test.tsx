import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import type { HostedProjectRow } from "./hostedRows";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		ActivityIndicator: host("ActivityIndicator"),
		Platform: { OS: "ios" },
		Pressable: host("Pressable"),
		StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("react-native-svg", () => ({ default: "Svg", Path: "Path", Rect: "Rect" }));
vi.mock("./icons", async () => {
	const React = await import("react");
	return { Feather: (props: object) => React.createElement("Feather", props) };
});
vi.mock("./orchestrator-icon", async () => {
	const React = await import("react");
	return { OrchestratorIcon: (props: object) => React.createElement("OrchestratorIcon", props) };
});
vi.mock("./AppSymbol", async () => {
	const React = await import("react");
	return { AppSymbol: (props: object) => React.createElement("AppSymbol", props) };
});
vi.mock("./chat/LatticeCometLoader", () => ({ LatticeCometLoader: "LatticeCometLoader" }));
vi.mock("./ProjectIcon", () => ({ ProjectIcon: "ProjectIcon" }));
vi.mock("./ui", async () => {
	const React = await import("react");
	return { Dot: (props: object) => React.createElement("Dot", props) };
});
vi.mock("./ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888" });
	return { useTheme: () => theme, useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});

import { MachineAvatar, MachineIdentity } from "./MachineIdentity";
import { ProjectIcon } from "./ProjectIcon";
import { ProjectCard } from "./project-card";

function projectRow(): HostedProjectRow {
	return {
		project: {
			id: "project-1",
			name: "AO Mobile",
			hostId: "host-1",
			hostName: "Build Laptop",
			hostAppearance: { symbol: "laptop" },
		},
		link: null,
		workers: [],
		section: "not-running",
		action: "start",
		detail: "Start one to coordinate work for this project",
		activityAt: null,
		urgency: 0,
	} as unknown as HostedProjectRow;
}

describe("ProjectCard", () => {
	const render = (row: HostedProjectRow, onOpenProject = () => {}) => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ProjectCard row={row} onOpenProject={onOpenProject} />); });
		return renderer.root;
	};
	const hosts = (name: string) => (node: { type: unknown; props: { testID?: string } }) => (node.type as unknown) === "View" && node.props.testID === name;

	it("leads with the project's icon, and names its machine under the project", () => {
		const root = render(projectRow());
		expect(root.findByType(ProjectIcon).props).toMatchObject({ hostId: "host-1", projectId: "project-1", name: "AO Mobile" });
		const machine = root.find(hosts("project-machine-identity"));
		expect(machine.findByType(MachineAvatar).props.appearance).toEqual({ symbol: "laptop" });
		expect(machine.findAllByType("Text" as never).map((node) => node.props.children)).toContain("Build Laptop");
	});

	// The board's marks at the row's end: the lattice for working workers, the ring for the rest.
	it("counts working workers by the lattice and the rest by the ring", () => {
		const row = { ...projectRow(), workers: [
			{ id: "w1", status: "working", activity: "active" },
			{ id: "w2", status: "working", activity: "active" },
			{ id: "w3", status: "pr_open", activity: "idle" },
		] } as unknown as HostedProjectRow;
		const root = render(row);
		const working = root.find(hosts("project-working"));
		expect(working.findAllByType("LatticeCometLoader" as never)).toHaveLength(1);
		expect(working.findByType("Text" as never).props.children).toBe(2);
		expect(root.find(hosts("project-idle")).findByType("Text" as never).props.children).toBe(1);
	});

	// Workers waiting on you count as active, with the working ones, by the lattice.
	it("counts workers needing you with the working ones", () => {
		const row = { ...projectRow(), workers: [
			{ id: "w1", status: "needs_input", activity: "waiting_input" },
			{ id: "w2", status: "working", activity: "active" },
			{ id: "w3", status: "pr_open", activity: "idle" },
		] } as unknown as HostedProjectRow;
		const root = render(row);
		expect(root.find(hosts("project-working")).findByType("Text" as never).props.children).toBe(2);
		expect(root.find(hosts("project-idle")).findByType("Text" as never).props.children).toBe(1);
		expect(root.findAll(hosts("project-needs-you"))).toHaveLength(0);
	});

	it("shows only the ring when nothing is working, and nothing without workers", () => {
		const idle = render({ ...projectRow(), workers: [{ id: "w3", status: "pr_open", activity: "idle" }] } as unknown as HostedProjectRow);
		expect(idle.findAll(hosts("project-working"))).toHaveLength(0);
		expect(idle.findAll(hosts("project-idle"))).toHaveLength(1);
		const empty = render(projectRow());
		expect(empty.findAll(hosts("project-working"))).toHaveLength(0);
		expect(empty.findAll(hosts("project-idle"))).toHaveLength(0);
	});

	// No orchestrator button on the row: the project's page holds the orchestrator.
	it("opens the project from anywhere on the row, with no orchestrator button", () => {
		const onOpenProject = vi.fn();
		const root = render(projectRow(), onOpenProject);
		const pressables = root.findAllByType("Pressable" as never);
		expect(pressables).toHaveLength(1);
		act(() => pressables[0].props.onPress());
		expect(onOpenProject).toHaveBeenCalledTimes(1);
		expect(pressables[0].props.accessibilityLabel).toBe("AO Mobile, Build Laptop machine, No workers");
	});

	// When it last changed, over the machine at the row's end, as a worker row dates itself.
	it("dates the row by its last activity", () => {
		const root = render({ ...projectRow(), activityAt: new Date(Date.now() - 5 * 60_000).toISOString() } as HostedProjectRow);
		expect(root.findAll(hosts("project-updated"))).toHaveLength(0);
		const dated = root.findAll((node) => (node.type as unknown) === "Text" && node.props.testID === "project-updated");
		expect(dated[0]?.props.children).toBe("5m");
	});

	// A shared project names who shared it where the machine would sit.
	it("shows who shared a shared project in place of its machine", () => {
		let renderer!: ReactTestRenderer;
		act(() => {
			renderer = create(<ProjectCard row={projectRow()} shared={{ lines: ["Shared by Ben Ito"] }} onOpenProject={() => {}} />);
		});
		expect(renderer.root.findAllByProps({ testID: "project-machine-identity" })).toHaveLength(0);
		const by = renderer.root.findAll((node) => (node.type as unknown) === "Text" && node.props.testID === "shared-project-by");
		expect(by[0]?.props.children).toBe("Shared by Ben Ito");
	});

	it("shows the routed machine rather than the default machine in a project header", async () => {
		const projectCard = await import("./project-card") as typeof import("./project-card") & {
			ProjectMachineIndicator?: (props: {
				hostId: string | undefined;
				hosts: Array<{ hostId: string; name: string; appearance: { symbol: "server" | "laptop" } }>;
			}) => React.ReactNode;
		};
		expect(projectCard.ProjectMachineIndicator).toBeTypeOf("function");
		if (!projectCard.ProjectMachineIndicator) return;
		const ProjectMachineIndicator = projectCard.ProjectMachineIndicator;
		let renderer!: ReactTestRenderer;

		act(() => {
			renderer = create(
				<ProjectMachineIndicator
					hostId="host-dev"
					hosts={[
						{ hostId: "host-mac", name: "Mac", appearance: { symbol: "server" } },
						{ hostId: "host-dev", name: "Development Laptop", appearance: { symbol: "laptop" } },
					]}
				/>,
			);
		});

		const identity = renderer.root.findByType(MachineIdentity);
		expect(identity.props.name).toBe("Development Laptop");
		expect(identity.props.appearance).toEqual({ symbol: "laptop" });
	});
});
