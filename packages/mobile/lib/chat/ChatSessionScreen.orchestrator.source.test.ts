import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const screen = readFileSync(new URL("./ChatSessionScreen.tsx", import.meta.url), "utf8");

describe("an orchestrator's chat", () => {
	// It coordinates rather than edits; desktop's inspector shows an orchestrator no files either.
	it("shows no changes chip over the composer", () => {
		expect(screen).toContain('const orchestratorChat = "projectName" in session;');
		expect(screen).toContain("() => !orchestratorChat && changeSummary?.files ? { ...changeSummary, onOpen: filesNavigation.openChanges } : undefined,");
	});

	it("counts its workers in the agents pill instead", () => {
		expect(screen).toContain("<AgentsPill active={crewNeedsYou + crewWorking} idle={agents.length - 1 - crewNeedsYou - crewWorking} onPress={() => setSwitcherOpen(true)} />");
	});

	// Its header is its project's: the project's icon, and the machine under the title.
	it("leads its header with the project's icon and names its machine under the title", () => {
		expect(screen).toContain("leading={headerProject !== undefined ? <ProjectIcon hostId={currentHostId} projectId={session.projectId} name={headerProject} size={22} /> : undefined}");
		expect(screen).toContain("subtitle={headerProject !== undefined && headerHost ? headerHost.name : projectName}");
	});

	// The orchestrator's card goes back to its chat from a worker's; the toolbar has close and New.
	it("sends the orchestrator's card to its chat, and offers no Home", () => {
		expect(screen).not.toContain("onHome=");
		expect(screen).toContain('router.dismissTo({ pathname: "/session/[id]", params: { id: crewLink.id, projectId: session.projectId, hostId: currentHostId } });');
	});

});
