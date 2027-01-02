import { describe, expect, it } from "vitest";
import { AGENT_OPTIONS, agentLabel, getAgentIdentity } from "./agents";

describe("agent identities", () => {
	it("keeps OpenCode 2 a distinct worker option under the OpenCode name", () => {
		expect(AGENT_OPTIONS).toContain("opencode-v2");
		expect(agentLabel("opencode")).toBe("OpenCode");
		expect(agentLabel("opencode-v2")).toBe("OpenCode");
		expect(getAgentIdentity("opencode-v2")).toMatchObject({
			id: "opencode-v2",
			label: "OpenCode",
			logoKey: "opencode-v2",
		});
	});
});
