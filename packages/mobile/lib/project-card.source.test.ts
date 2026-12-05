import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const card = readFileSync(new URL("./project-card.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/project/[id].tsx", import.meta.url), "utf8");
const projects = readFileSync(new URL("../app/(tabs)/(projects)/projects.tsx", import.meta.url), "utf8");

describe("project row", () => {
	// Matches a worker row: flat, with no divider, not a filled card with initials.
	it("is a flat row without a divider, as a worker row is", () => {
		expect(card).toContain("divider={false}");
		expect(card).toMatch(/body:\s*\{\s*minHeight:\s*64,\s*paddingLeft:\s*space\.lg/);
		expect(card).toMatch(/row:\s*\{\s*backgroundColor:\s*t\.bgBase\s*\}/);
		expect(card).not.toContain("projectInitials");
	});

	// One list, no section headers; projects needing you still sort first.
	it("lists projects in one list without section headers", () => {
		// Only "Shared with you" keeps a header, below the person's own projects.
		expect(projects.match(/<ListSectionHeader /g) ?? []).toHaveLength(1);
		expect(projects).toContain("hostedProjectSections(cloud ? [...hostStates, cloud] : hostStates).flatMap((section) => section.data)");
		expect(projects).toContain("<LatticeActiveContext.Provider value={focused}>");
	});

	// The project's page holds the orchestrator; the row itself only opens the project.
	it("has no orchestrator button on the row, while the project page keeps its own", () => {
		const rowSource = card.slice(card.indexOf("export function ProjectCard"), card.indexOf("export function projectWorkerCounts"));
		expect(rowSource).not.toContain("OrchestratorPill");
		expect(card).toContain("trailing={<OrchestratorPill row={row} busy={busy} onPress={onPress} />}");
		expect(card).toContain("if (live) return <OrchestratorIcon size={GLYPH_SIZE} color={color} />;");
	});

	it("keeps counts as quiet marks rather than chips", () => {
		expect(card).toContain("projectWorkerCounts(row.workers)");
		expect(card).not.toContain("<Chip");
		expect(card).not.toContain('<Feather name="folder"');
	});

	// The project page is skipped: a row opens its orchestrator's chat, whose
	// agents pill reaches the project's workers.
	it("opens the project's orchestrator chat from the row", () => {
		expect(card).toContain("onPress={() => onOpenProject(row)}");
		expect(projects).toContain("onOpenProject={openOrchestrator}");
		expect(projects).toContain("busy={busyProjects.has(item.key)}");
		expect(projects).not.toContain('pathname: "/project/[id]"');
	});
});

describe("project page", () => {
	it("puts the orchestrator on top of the project's workers", () => {
		expect(page).toContain("ListHeaderComponent={");
		expect(page).toContain("<ProjectPageHeader");
		expect(card).toContain("styles.stats");
	});

	// The native header carries the project's name, and so does the back-history
	// menu of a session opened from here.
	it("titles the native header with the project's name", () => {
		expect(page).toContain('const title = row?.project.name ?? "Project";');
		expect(page).toContain("navigation.setOptions({ title })");
	});

	// Navigating to a tab from a pushed page stacks a second board over the first;
	// going back down to the one beneath does not.
	it("returns to the Projects board beneath it rather than pushing another", () => {
		expect(page).toContain('useBoardTabBeneath("(projects)");');
		expect(page).toContain('onPress={() => router.dismissTo("/projects")}');
		expect(page).not.toContain('router.navigate("/projects")');
	});

	// Reuses the board rather than copying it, so the two cannot drift.
	it("lists workers with the Workers board, archive included", () => {
		expect(page).toContain("<WorkerBoardList");
		expect(page).toContain("projectDetailSessions(");
	});

	// Each platform's own create action, scoped to this project, at the bottom
	// right: on iOS the compose button the board's tab bar sets apart, as a bottom
	// toolbar's trailing item; on Android Material's FAB, clear of the gesture
	// bar with the list scrolling out from under it.
	it("starts a task in this project from a bottom-right compose button on iOS and a FAB on Android", () => {
		expect(page).toContain('const bottomCompose = Platform.OS === "ios" && offerNewTask ? (');
		expect(page).toMatch(/<Stack\.Toolbar placement="bottom">\s*<Stack\.Toolbar\.Spacer \/>/);
		expect(page).toContain('<Stack.Toolbar.Button icon="square.and.pencil" accessibilityLabel="New task" onPress={startTask}>New task</Stack.Toolbar.Button>');
		expect(page).not.toContain('toolbarIcon("add")');
		expect(page).toContain('<AddFab expanded={fab.expanded} label="New task" onPress={startTask} bottomInset={insets.bottom} testID="project-spawn-worker" />');
		expect(page).toContain('params: { projectId: id, hostId: routeHostId }');
	});

	// One way to start a task at a time: "No workers yet" has its own Start
	// task, so the compose button and the FAB wait for a worker to show.
	it("leaves the compose button and the FAB out while No workers yet offers Start task", () => {
		// Unknown until the list reports, so an empty project never flashes the compose button.
		expect(page).toContain("const [noWorkersShown, setNoWorkersShown] = useState<boolean | null>(null);");
		expect(page).toContain("const offerNewTask = canStartTask && noWorkersShown === false;");
		expect(page).toContain("onEmptyChange={setNoWorkersShown}");
		expect(page).toContain('{offerNewTask ? <AddFab expanded={fab.expanded} label="New task"');
		expect(page).toContain('action={<Button title="Start task" icon="plus" onPress={startTask} />}');
	});
});
