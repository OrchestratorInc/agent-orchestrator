import { expect, it, vi } from "vitest";
import { boardFixture } from "./boardFixture";
import { CLOUD_HOST_ID } from "./cloud/mapping";
import { createHostedRowsCache, hostedProjectSections, sessionMachineIdentity } from "./hostedRows";
import { rows } from "./syntheticRows";

vi.mock("./experiments/store", () => ({ setExperimentsEnabled: vi.fn(), setExperiment: vi.fn() }));
vi.mock("./orchestratorMode", () => ({ setOrchestratorMode: vi.fn() }));
vi.mock("./orchestrator/intro", () => ({ claimOrchestratorIntro: vi.fn() }));

it("matches the machine identities on both boards", () => {
	const board = boardFixture();
	const hosts = board.cloud ? [...board.hostStates, board.cloud] : board.hostStates;
	const hosted = createHostedRowsCache()(hosts.map((host) => ({ ...host, rows: host.sessions })));
	const projects = hostedProjectSections(hosts).flatMap((section) => section.data);
	const cloudCount = rows.filter((row) => row.hostId === CLOUD_HOST_ID).length;
	expect(Boolean(board.cloud)).toBe(cloudCount > 0);
	expect(projects).toHaveLength(new Set(rows.map((row) => JSON.stringify([row.hostId, row.projectId]))).size);
	expect(board.allSessions).toHaveLength(rows.length);
	expect(board.allSessions.filter((row) => sessionMachineIdentity(row)?.appearance.symbol === "cloud")).toHaveLength(cloudCount);
	for (const worker of board.allSessions) {
		const match = hosted.find((item) => item.hostId === worker.hostId && item.id === worker.id);
		const project = projects.find(({ project }) => project.hostId === worker.hostId && project.id === worker.projectId)?.project;
		expect(worker.hostName).toBe(match?.hostName);
		expect(worker.hostName).toBe(project?.hostName);
		expect(worker.hostAppearance).toEqual(match?.hostAppearance);
		expect(worker.hostAppearance).toEqual(project?.hostAppearance);
		expect(worker.parentSessionId).toBe(project?.identity?.orchestratorId);
	}
});

it("keeps a custom machine name on both tabs and omits unavailable Cloud", () => {
	const saved = rows.slice();
	try {
		rows.splice(0, rows.length, { ...saved[0]!, hostId: "lab-local", hostName: "Laptop" });
		const board = boardFixture();
		expect(board.cloud).toBeNull();
		expect(board.hostStates[0]?.name).toBe("Laptop");
		expect(board.allSessions[0]?.hostName).toBe("Laptop");
		expect(board.allOrchestrators[0]?.hostName).toBe("Laptop");
		const project = hostedProjectSections(board.hostStates)[0]?.data[0]?.project;
		expect(project?.hostName).toBe("Laptop");
		expect(project?.hostAppearance?.symbol).toBe("laptop");
		expect(board.allSessions[0]?.hostAppearance?.symbol).toBe("laptop");
	} finally {
		rows.splice(0, rows.length, ...saved);
	}
});
